/**
 * Reading pi's own session files — the read half of Decision 1.
 *
 * Callboard does **not** keep a shadow transcript for pi, unlike the retired Cline adapter. The
 * plan's reasoning holds up: `parseSessionEntries(content)` is synchronous and
 * takes a string, which is exactly the shape `SessionProvider`'s synchronous
 * methods need, and the format is versioned with a migrator
 * (`CURRENT_SESSION_VERSION = 3`). One store, no drift between what pi resumes
 * from and what callboard renders.
 *
 * ## `SessionManager.list()` is async, so it is not used
 *
 * The obvious API for discovery is `SessionManager.list(cwd, sessionDir)`, which
 * returns `SessionInfo[]` complete with `firstMessage` and `allMessagesText`.
 * It returns a **`Promise`**, and every `SessionProvider` method is synchronous.
 * There is no awaiting it from inside `discoverSessions()`.
 *
 * So this module re-derives the same two fields from the sync primitives:
 * `readFileSync` + `parseSessionEntries`. {@link derivePreview} is
 * `SessionInfo.firstMessage`; {@link deriveSearchText} is `allMessagesText`.
 * The cost is real and is discussed on {@link deriveSearchText}.
 *
 * ## Entry types this must survive
 *
 * A pi session is an append-only **tree**: every entry carries `id` and
 * `parentId`, and the live conversation is the path from the current leaf back
 * to the root. Eleven entry types exist as of pi 1.5, unchanged through 1.10 (`message`,
 * `thinking_level_change`, `model_change`, `usage`, `compaction`,
 * `branch_summary`, `custom`, `custom_message`, `context_edit`, `label`,
 * `session_info`), and pi injects several of its own into any session
 * callboard writes — the spike watched `model_change` and
 * `thinking_level_change` appear in a hand-written file after one resume. A
 * parser that switches exhaustively on today's list will break on a pi that adds
 * another, so unknown types are skipped rather than treated as an error — which
 * is exactly how the two 1.x additions were survived before they were listed.
 *
 * The two 1.x additions are both deliberately rendered as nothing:
 *
 * - **`usage`** is spend outside a turn, e.g. `kind: "cache_warm"` from pi's
 *   cache warmer. Not a message, and callboard pins warming off
 *   (`optionsAdapter.createPiSettingsManager`), so none should appear.
 * - **`context_edit`** omits (`replacement: null`) or replaces a target entry's
 *   content in the *model's* context — pi writes omissions itself when it
 *   recovers from a failed or overflowing response. The transcript is the
 *   record of what happened, not of what the model is shown next, so the
 *   original entry still renders; pi's own HTML export makes the same call.
 *   Callboard never issues an edit of its own. The one thing an omission
 *   does change is how a failed attempt with nothing after it is read: an
 *   omission says pi *tried* to recover from it (see
 *   {@link findTerminalErrorEntries}).
 *
 * @see plans/pi-adapter.md (Decision 1)
 * @see plans/pi-spike-findings.md (§5 — the format, round-tripped)
 */
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync, type Stats } from "node:fs";
import { open, opendir, stat as statAsync, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionEntries, type FileEntry, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ParsedMessage } from "shared/types/index.js";
import { attachmentPreviewText } from "shared/types/index.js";
import { createLogger } from "../../../utils/logger.js";
import { mapLimit, type ScanBudget } from "../../../utils/discovery-scan.js";
import { storeBase64Image } from "../../../services/image-storage.js";
import { resolvePiSessionsRoot } from "./paths.js";
import { formatProviderError } from "shared/types/providerError.js";

const log = createLogger("pi-session-parser");

/** One session file on disk, as discovery sees it. */
export interface PiSessionFile {
  sessionId: string;
  filePath: string;
  stat: Stats;
}

/** Header + entries of one session file. */
export interface PiSessionContents {
  header: SessionHeader | null;
  entries: SessionEntry[];
}

/**
 * Read and parse one session file.
 *
 * Never throws: a session directory can contain a half-written file (pi flushes
 * lazily — nothing lands on disk until the first assistant message), a file from
 * a future version, or plain garbage. A chat list that 500s because one file is
 * malformed is worse than one that omits it.
 */
export function readPiSession(filePath: string): PiSessionContents {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    log.warn(`Could not read pi session ${filePath}: ${(err as Error).message}`);
    return { header: null, entries: [] };
  }

  let parsed: FileEntry[];
  try {
    parsed = parseSessionEntries(raw);
  } catch (err) {
    log.warn(`Could not parse pi session ${filePath}: ${(err as Error).message}`);
    return { header: null, entries: [] };
  }

  const header = (parsed.find((e) => e.type === "session") as SessionHeader | undefined) ?? null;
  const entries = parsed.filter((e): e is SessionEntry => e.type !== "session");
  return { header, entries };
}

/**
 * `cwd` per session file, keyed by path and validated by mtime and size.
 *
 * Discovery needs every file's `cwd` (the ignore list is applied before
 * pagination) and it lives in the header, not the filename. It used to be
 * read by parsing the **whole file**, synchronously, twice per listed file, on
 * every chat-list request. The header is the first `session` line, so the
 * async reader below stops there, and an unchanged file is not read again.
 */
const cwdMemo = new Map<string, { mtimeMs: number; size: number; cwd: string }>();

/** Drop the `cwd` memo. Test seam. */
export function clearPiCwdMemo(): void {
  cwdMemo.clear();
}

/**
 * How far into a file the header is looked for. pi writes the `session` header
 * as the first line, so a real file finds it in the first few hundred bytes.
 * Without a cap, a file whose first line never ends (or a header pushed far
 * down) would be read to its end for every listing. Past the cap the file is
 * treated as having no usable header — `cwd` is `""`, as for a file with none.
 */
export const PI_HEADER_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const HEADER_CHUNK_BYTES = 64 * 1024;

/**
 * Incremental search for the first `session` line, fed raw byte chunks.
 *
 * Linear in the bytes fed: each chunk is searched for a newline once, and a
 * line that spans chunks is kept as a list of byte slices and joined once,
 * when it ends. (The first version re-joined and re-split the carried-over
 * line on every chunk, which was quadratic in the length of a long line.)
 * Lines are decoded only when complete, so a multi-byte character split
 * across chunks decodes correctly. Same rule as `parseSessionEntries`: blank
 * and malformed lines are skipped.
 */
class PiHeaderScanner {
  /** The header's `cwd` once found (or `""` once the search gave up); undefined while searching. */
  cwd: string | undefined;
  private parts: Buffer[] = [];
  private scanned = 0;

  /** Feed the next chunk (the caller may reuse its buffer). Returns true once the search is over. */
  feed(chunk: Buffer): boolean {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl === -1) {
        if (start < chunk.length) this.parts.push(Buffer.from(chunk.subarray(start)));
        break;
      }
      const line = this.parts.length ? Buffer.concat([...this.parts, chunk.subarray(start, nl)]) : chunk.subarray(start, nl);
      this.parts = [];
      if (this.line(line)) return true;
      start = nl + 1;
    }
    this.scanned += chunk.length;
    if (this.scanned >= PI_HEADER_SCAN_MAX_BYTES) {
      this.cwd = "";
      this.parts = [];
      return true;
    }
    return false;
  }

  /** End of file: the unterminated last line, if any, is a line too. */
  end(): void {
    if (this.cwd !== undefined) return;
    if (this.parts.length && this.line(Buffer.concat(this.parts))) return;
    this.cwd = "";
  }

  private line(bytes: Buffer): boolean {
    const text = bytes.toString("utf8");
    if (!text.trim()) return false;
    let entry: { type?: unknown; cwd?: unknown };
    try {
      entry = JSON.parse(text);
    } catch {
      return false;
    }
    if (!entry || entry.type !== "session") return false;
    this.cwd = (entry.cwd as string | undefined) ?? "";
    return true;
  }
}

/**
 * The `cwd` a session was started in, or `""` when the header is missing (or
 * not within {@link PI_HEADER_SCAN_MAX_BYTES}). Reads only up to the header,
 * with the same scanner as {@link readPiSessionCwdAsync}, so the listing and
 * resolution agree.
 */
export function readPiSessionCwd(filePath: string): string {
  let st: Stats;
  try {
    st = statSync(filePath);
  } catch (err) {
    log.warn(`Could not read pi session ${filePath}: ${(err as Error).message}`);
    return "";
  }
  const memo = cwdMemo.get(filePath);
  if (memo && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.cwd;
  const scanner = new PiHeaderScanner();
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const chunk = Buffer.alloc(HEADER_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, position);
      if (bytesRead === 0) {
        scanner.end();
        break;
      }
      position += bytesRead;
      if (scanner.feed(chunk.subarray(0, bytesRead))) break;
    }
  } catch (err) {
    log.warn(`Could not read pi session ${filePath}: ${(err as Error).message}`);
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const cwd = scanner.cwd ?? "";
  cwdMemo.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, cwd });
  return cwd;
}

/**
 * {@link readPiSessionCwd} without blocking: reads the file in chunks only as
 * far as its first `session` line (bounded by {@link PI_HEADER_SCAN_MAX_BYTES}).
 * `stat` is the one discovery already holds.
 */
export async function readPiSessionCwdAsync(filePath: string, stat: Stats): Promise<string> {
  const memo = cwdMemo.get(filePath);
  if (memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size) return memo.cwd;
  const scanner = new PiHeaderScanner();
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const chunk = Buffer.alloc(HEADER_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) {
        scanner.end();
        break;
      }
      position += bytesRead;
      if (scanner.feed(chunk.subarray(0, bytesRead))) break;
    }
  } catch (err) {
    log.warn(`Could not read pi session ${filePath}: ${(err as Error).message}`);
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
  const cwd = scanner.cwd ?? "";
  cwdMemo.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, cwd });
  return cwd;
}

/**
 * Every session file under the root, newest first.
 *
 * Reads **only the directory**, never a file: the session id comes from the
 * filename (`<ISO>_<id>.jsonl`) and the timestamps from `stat`. `discoverSessions`
 * is called on every chat-list render, so opening N files here would be the
 * difference between a listing and a scan.
 */
export function listPiSessions(root: string = resolvePiSessionsRoot()): PiSessionFile[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    // No pi chats yet — an absent directory is the normal state, not an error.
    return [];
  }

  const files: PiSessionFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const filePath = join(root, name);
    let stat: Stats;
    try {
      stat = statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    files.push({ sessionId: sessionIdFromFileName(name), filePath, stat });
  }

  return files.sort(
    (a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime() || a.sessionId.localeCompare(b.sessionId) || a.filePath.localeCompare(b.filePath),
  );
}

/**
 * {@link listPiSessions} without blocking, bounded by `budget` (a walk that hits
 * it returns what it has and the caller reports `partial`). Same entries, same
 * order: names ending `.jsonl` whose `stat` (following links, as `statSync`
 * does) is a regular file.
 */
export async function listPiSessionsAsync(budget: ScanBudget, root: string = resolvePiSessionsRoot()): Promise<PiSessionFile[]> {
  const names: string[] = [];
  let handle;
  try {
    handle = await opendir(root, { bufferSize: 128 });
  } catch {
    return [];
  }
  try {
    for (;;) {
      const entry = await handle.read();
      if (!entry || !budget.take()) break;
      names.push(entry.name);
    }
  } finally {
    await handle.close().catch(() => {});
  }

  const files = (
    await mapLimit(
      names.filter((name) => name.endsWith(".jsonl")),
      32,
      async (name): Promise<PiSessionFile | undefined> => {
        const filePath = join(root, name);
        try {
          const st = await statAsync(filePath);
          return st.isFile() ? { sessionId: sessionIdFromFileName(name), filePath, stat: st } : undefined;
        } catch {
          return undefined;
        }
      },
      () => budget.overtime,
    )
  ).filter((f): f is PiSessionFile => f !== undefined);

  return files.sort(
    (a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime() || a.sessionId.localeCompare(b.sessionId) || a.filePath.localeCompare(b.filePath),
  );
}

/**
 * `<ISO>_<id>.jsonl` → `<id>`; `<id>.jsonl` → `<id>`.
 *
 * Splits on the **first** underscore, because a callboard chat id is a UUID and
 * pi ids are hex — neither contains one, but a user-chosen id might, and the
 * timestamp prefix never does.
 */
export function sessionIdFromFileName(name: string): string {
  const base = name.replace(/\.jsonl$/, "");
  const underscore = base.indexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

// ── Projection into callboard's neutral format ──────────────────────

/**
 * Project a session file into {@link ParsedMessage}s.
 *
 * Entries are taken in **file order** rather than by walking the tree from the
 * leaf. That is a deliberate divergence from `buildSessionContext()`, which pi
 * uses to build what the *model* sees: it follows one branch and drops entries
 * that a compaction summarized away. Callboard is rendering a *transcript* —
 * everything that happened, including branches the user navigated away from and
 * turns that were later compacted. Hiding them would make the UI disagree with
 * the file the user can open.
 */
export function parsePiSession(filePath: string): ParsedMessage[] {
  const { header, entries } = readPiSession(filePath);
  const out: ParsedMessage[] = [];
  // Namespaces {@link entryGenerationKey}. A chat's messages are the
  // concatenation of *several* session files (`PiSessionProvider.getMessages`
  // walks every session id on the chat, and a fork adds one), and pi's entry ids
  // are only unique within a file.
  const sessionId = header?.id ?? filePath;
  const terminalErrors = findTerminalErrorEntries(entries);
  for (const entry of entries) out.push(...projectEntry(entry, sessionId, terminalErrors));
  return out;
}

/**
 * Ids of the `stopReason: "error"` entries that ended their turn — the ones
 * that get a `session_error` row.
 *
 * Not every error entry did. pi writes a failed attempt to the file before it
 * tries to recover from it, so a turn that recovered still carries its failed
 * attempts. The rule:
 *
 * 1. **Another assistant entry follows it before the next user entry** → the
 *    turn went on, so this attempt was not the end. That covers every
 *    recovery that worked: an auto-retry, and an overflow that pi compacted
 *    and retried.
 * 2. **Nothing follows it in its turn** → it ended the turn, with one
 *    exception. pi marks an attempt it is recovering from with a
 *    `context_edit` whose `replacement` is `null`
 *    (`AgentSession._omitRecoveryAttempt`), and writes it *before* the
 *    recovery runs. An omission therefore means "pi tried to recover", not
 *    "pi recovered":
 *    - an omitted **retryable** error (a 5xx, a rate limit — what
 *      `_prepareRetry` retries) with nothing after it is a run stopped during
 *      the retry backoff. Silent, like the live run, which clears the error of
 *      a run the user stopped;
 *    - an omitted **context overflow** with nothing after it is a recovery
 *      compaction that failed (summariser down, key out of credit). The turn
 *      ended on that error and the live run reported it, so it gets a row.
 *
 *    pi's own classifiers make that call, so the parser agrees with the
 *    session about what was retried. One case reads differently live and on
 *    reload: a run stopped *during* the overflow compaction. pi records
 *    nothing for the stop, so the file is the failed-compaction shape and the
 *    overflow shows on reload, where the live run showed the stop.
 */
function findTerminalErrorEntries(entries: SessionEntry[]): Set<string> {
  const omitted = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "context_edit" && entry.replacement === null) omitted.add(entry.targetId);
  }
  const terminal = new Set<string>();
  let pending: string | undefined;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as PiAgentMessage;
    if (message?.role === "user") {
      pending = undefined;
    } else if (message?.role === "assistant") {
      if (pending) terminal.delete(pending);
      pending = undefined;
      if (message.stopReason === "error" && !(omitted.has(entry.id) && wasRetried(message))) {
        terminal.add(entry.id);
        pending = entry.id;
      }
    }
  }
  return terminal;
}

/**
 * Whether pi's auto-retry would have retried this failed attempt — the same
 * test as `AgentSession._isRetryableError`: an overflow is recovered by
 * compaction, never retried; anything else is retried when pi-ai calls it
 * transient. The pi-ai classifiers are the ones the session itself used.
 */
function wasRetried(message: PiAgentMessage): boolean {
  const asAssistant = message as unknown as Parameters<typeof isRetryableAssistantError>[0];
  try {
    return !isContextOverflow(asAssistant) && isRetryableAssistantError(asAssistant);
  } catch {
    // A shape the classifiers can't read is not one pi retried.
    return false;
  }
}

function projectEntry(entry: SessionEntry, sessionId: string, terminalErrors: ReadonlySet<string>): ParsedMessage[] {
  const timestamp = entry.timestamp;

  switch (entry.type) {
    case "message": {
      const out = projectMessage(entry.message as PiAgentMessage, timestamp, entryGenerationKey(sessionId, entry.id));
      // The run's provider error, where the live run put it: after whatever the
      // failed generation managed to write. Same text as the live error (see
      // `providerError.ts`), so the frontend's live bubble and this row are
      // recognisably one error. A system row: it is not something the model
      // said, and nothing that rebuilds model context reads system rows.
      if (terminalErrors.has(entry.id)) {
        out.push({
          role: "system",
          type: "system",
          subtype: "session_error",
          content: formatProviderError((entry.message as PiAgentMessage).errorMessage),
          timestamp,
        });
      }
      return out;
    }

    // Both carry the usage of the LLM call that *wrote the summary* —
    // `CompactionEntry.usage` / `BranchSummaryEntry.usage`, documented in pi as
    // "Usage from the LLM call(s) that generated this summary". Those were real
    // billed calls: a chat that auto-compacted three times spent three times,
    // and dropping them made "Total cost" quietly short in the one place a user
    // opens to find out what a chat cost. They are projected onto the boundary
    // marker itself rather than a synthetic assistant message, because the
    // summary is not something the assistant said to the user.
    case "compaction":
      // The boundary itself, so the UI can show where history was summarized —
      // the same shape `AgentEvent.compaction_boundary` carries at run time.
      return [
        {
          role: "system",
          type: "system",
          subtype: "compact_boundary",
          content: entry.summary ?? "",
          timestamp,
          ...summaryMetrics(entry.usage, entryGenerationKey(sessionId, entry.id)),
        },
      ];

    case "branch_summary":
      return [
        {
          role: "system",
          type: "system",
          subtype: "compact_boundary",
          content: entry.summary ?? "",
          timestamp,
          ...summaryMetrics(entry.usage, entryGenerationKey(sessionId, entry.id)),
        },
      ];

    case "custom_message": {
      // Extension-injected context. `display: false` means pi hides it in its own
      // UI; callboard honours that rather than surfacing plumbing.
      if (!entry.display) return [];
      const text = extractText(entry.content);
      return text ? [{ role: "user", type: "text", content: text, timestamp }] : [];
    }

    // Tree/plumbing entries with nothing to render. Listed rather than left to
    // the default so adding a case is a deliberate act. `usage` is spend
    // outside a turn (`kind: "cache_warm"`, …) and `context_edit` edits the
    // model's context, not the record — see the header's "Entry types".
    case "thinking_level_change":
    case "model_change":
    case "custom":
    case "label":
    case "session_info":
    case "usage":
    case "context_edit":
      return [];

    default:
      // A pi that adds another entry type renders nothing rather than throwing.
      return [];
  }
}

/** The message shapes that appear inside a `message` entry. */
interface PiAgentMessage {
  role?: string;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  model?: string;
  customType?: string;
  display?: boolean;
  /**
   * `AssistantMessage.responseModel` — the model the provider actually served.
   *
   * Preferred over {@link PiAgentMessage.model}, which is the alias the *request*
   * asked for. The Model column and its filter are a diagnostic, and "what I
   * asked for" and "what answered" differ exactly when a user most needs to
   * know — a provider silently substituting, or an alias resolving elsewhere
   * than expected. Falls back to `model` for an entry written before pi recorded
   * the served name.
   */
  responseModel?: string;
  /** `AssistantMessage.usage` — see {@link projectUsage}. */
  usage?: PiSessionUsage;
  /** `AssistantMessage.stopReason` — see {@link normalizeStopReason}. */
  stopReason?: string;
  /** The provider's own response id, when the provider returned one. */
  responseId?: string;
  /** `AssistantMessage.errorMessage` — the provider's failure, on a `stopReason: "error"` entry. */
  errorMessage?: string;
}

/**
 * pi's `Usage`, as it sits in the session file.
 *
 * Mirrors `@earendil-works/pi-ai`'s `Usage` rather than importing it: this
 * module reads *files on disk*, which may have been written by a different pi
 * version than the one currently installed, so every field is optional here even
 * where the SDK type requires it.
 */
interface PiSessionUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  /** A **breakdown object** (`{input, output, cacheRead, cacheWrite, total}`), not a scalar. */
  cost?: { total?: number } | number;
}

/**
 * The responses debug panel's row-grouping identity for one pi entry.
 *
 * A pi session entry IS one generation: one `AssistantMessage` per API call,
 * appended with its own tree-node `id`. So unlike the retired ACP and Cline adapters this is not a
 * positional counter — it is the file's own identifier for the generation, and
 * the panel's rows land one-per-API-call rather than one-per-turn.
 */
function entryGenerationKey(sessionId: string, entryId: string): string {
  return `pi:${sessionId}/${entryId}`;
}

/**
 * pi's `StopReason` → the vocabulary `ParsedMessage.stopReason` is documented in.
 *
 * pi reports a **model** stop reason — the same closed concept Anthropic's
 * `stop_reason` names, spelled differently — so the three that correspond are
 * renamed rather than passed through. That is a translation, not an
 * interpretation: `stop`/`length`/`toolUse` and `end_turn`/`max_tokens`/
 * `tool_use` are the same three facts, and leaving pi's spelling in place would
 * split the panel's Stop filter and colour-coding across engines for no reason.
 *
 *     pi          →  ParsedMessage.stopReason
 *     "stop"      →  "end_turn"
 *     "length"    →  "max_tokens"
 *     "toolUse"   →  "tool_use"
 *     "error"     →  "error"      (no Anthropic counterpart — verbatim)
 *     "aborted"   →  "aborted"    (no Anthropic counterpart — verbatim)
 *     "pending"   →  "pending"    (a partial write; verbatim, and honest)
 *     "deferred"  →  "deferred"   (pi 1.x: the answer is fetched later; verbatim)
 *
 * Anything pi adds later falls through verbatim rather than being guessed at.
 *
 * Contrast the retired Cline adapter, whose finish reason was deliberately NOT
 * translated: it reported why the agent *loop* ended, which is a different fact from why the model
 * stopped. pi's is the model's.
 */
function normalizeStopReason(stopReason: string): string {
  switch (stopReason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "toolUse":
      return "tool_use";
    default:
      return stopReason;
  }
}

/**
 * pi's `Usage` → `ParsedMessage.usage`, or undefined when the entry has none.
 *
 * Cache counts are surfaced as their own columns rather than folded into
 * `input_tokens`: pi bills them separately, `cost.total` already accounts for
 * them, and inflating the input figure would make it disagree with the cost
 * beside it. `reasoning` is a **subset** of `output` per pi's own doc-comment,
 * so it rides along as a breakdown and is never added on.
 *
 * A field pi did not write stays undefined rather than defaulting to 0 — the
 * debug panel renders the two differently, and a manufactured zero in a
 * diagnostics table reads as a measurement.
 */
function projectUsage(usage: PiSessionUsage | undefined): ParsedMessage["usage"] | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const projected: NonNullable<ParsedMessage["usage"]> = {};
  const input = count(usage.input);
  const output = count(usage.output);
  const cacheRead = count(usage.cacheRead);
  const cacheWrite = count(usage.cacheWrite);
  const reasoning = count(usage.reasoning);
  if (input !== undefined) projected.input_tokens = input;
  if (output !== undefined) projected.output_tokens = output;
  if (cacheRead !== undefined) projected.cache_read_input_tokens = cacheRead;
  if (cacheWrite !== undefined) projected.cache_creation_input_tokens = cacheWrite;
  if (reasoning !== undefined) projected.reasoning_tokens = reasoning;
  // An entry whose `usage` object held nothing usable is no usage at all: the
  // panel's row filter is `usage` being present, and an empty object would
  // conjure a row of dashes for a generation we know nothing about.
  return Object.keys(projected).length > 0 ? projected : undefined;
}

/**
 * The panel-visible metrics of a compaction / branch-summary entry.
 *
 * Same projection as a generation's, minus the things a summary call has none
 * of: pi records no `stopReason`, `responseId` or model for these, so those
 * columns stay blank rather than borrowing the chat's. `generationKey` is the
 * entry's own id, exactly as for a generation — a compaction *is* one API call.
 */
function summaryMetrics(usage: PiSessionUsage | undefined, generationKey: string): Partial<ParsedMessage> {
  const projected = projectUsage(usage);
  const costUsd = projectCost(usage);
  if (!projected && costUsd === undefined) return {};
  return {
    ...(projected && { usage: projected }),
    ...(costUsd !== undefined && { costUsd }),
    generationKey,
  };
}

/**
 * pi's `cost` breakdown → a scalar USD figure, when it has one.
 *
 * `total`, which pi 1.x fills with the provider-billed amount when the provider
 * reports one (`totalFromProvider: true` — OpenRouter) and the catalog estimate
 * otherwise. Same field, same reasoning as `messageAdapter.translateUsage`.
 */
function projectCost(usage: PiSessionUsage | undefined): number | undefined {
  const cost = typeof usage?.cost === "number" ? usage.cost : usage?.cost?.total;
  return typeof cost === "number" && Number.isFinite(cost) ? cost : undefined;
}

function projectMessage(message: PiAgentMessage, timestamp: string, generationKey: string): ParsedMessage[] {
  switch (message?.role) {
    case "user": {
      const text = extractText(message.content);
      // A turn sent with only images has no text, and used to be dropped: the
      // user's message was missing from the transcript for good.
      const imageIds = internImages(message.content);
      if (!text && imageIds.length === 0) return [];
      return [{ role: "user", type: "text", content: text, timestamp, ...(imageIds.length > 0 && { imageIds }) }];
    }

    case "assistant": {
      const out: ParsedMessage[] = [];
      // Identity, on every block; measurements, on exactly one.
      //
      // Populating these at all is what makes pi visible in the responses debug
      // panel: its whole row filter is `role === "assistant" && usage`, and
      // before this the parser projected nothing but text, so a pi chat's panel
      // was empty — not sparse, empty.
      //
      // But the panel is not the only reader. `MessageBubble` renders
      // `MessageMetadata` for thinking, tool_use *and* text blocks, and unlike
      // the panel it does no grouping — so a figure stamped on every block is
      // printed once per bubble. An entry with `cost.total = 0.0626` producing
      // thinking + prose + two tool calls showed `Cost: $0.0626` four times, and
      // a user adding up a chat's per-message costs got ~4× the real spend.
      // (The Claude Code parser's `meta`, cited as precedent for spreading,
      // carries no `costUsd` — the Agent SDK reports none — and the retired acp
      // and cline parsers stamped theirs on exactly one message. There was no precedent.)
      //
      // So `model` and `generationKey` ride on every block, being identity, and
      // `usage` / `costUsd` / `stopReason` / `requestId` go on the entry's
      // **last** block only, being measurements of the call as a whole. The
      // panel's canonical-entry picker prefers the block carrying `stopReason`,
      // so it still lands on the row that has the numbers.
      const identity = {
        // What answered, not what was asked for — see {@link PiAgentMessage.responseModel}.
        ...((message.responseModel || message.model) && { model: message.responseModel || message.model }),
        generationKey,
      };
      const usage = projectUsage(message.usage);
      const costUsd = projectCost(message.usage);
      const metrics = {
        ...(usage && { usage }),
        ...(costUsd !== undefined && { costUsd }),
        ...(message.stopReason && { stopReason: normalizeStopReason(message.stopReason) }),
        // The provider's own id — a real one, quotable to that provider's
        // support — when the provider returned one. Never synthesized.
        ...(message.responseId && { requestId: message.responseId }),
      };
      // Order within the message is preserved: reasoning, prose and tool calls
      // interleave, and re-grouping them would misrepresent the turn.
      for (const block of asBlocks(message.content)) {
        const type = (block as { type?: string }).type;
        if (type === "thinking") {
          const thinking = String((block as { thinking?: unknown }).thinking ?? "");
          if (thinking) out.push({ role: "assistant", type: "thinking", content: thinking, timestamp, ...identity });
        } else if (type === "text") {
          const text = String((block as { text?: unknown }).text ?? "");
          if (text) out.push({ role: "assistant", type: "text", content: text, timestamp, ...identity });
        } else if (type === "toolCall") {
          const call = block as { id?: string; name?: string; arguments?: unknown };
          out.push({
            role: "assistant",
            type: "tool_use",
            content: renderJson(call.arguments),
            toolName: call.name || "tool",
            ...(call.id && { toolUseId: call.id }),
            timestamp,
            ...identity,
          });
        }
      }
      // An entry with no renderable block (an empty reply, a `pending` partial)
      // has nowhere to put them and produces no row — unchanged, and correct:
      // an empty bubble minted to carry a number would be worse than the gap.
      if (out.length > 0) Object.assign(out[out.length - 1], metrics);
      // A stopped turn. Its `stopReason` rides on the last block, and a stop
      // that lands mid-tool or before any output leaves an entry with no
      // block at all, so the stop would vanish from the transcript. The same
      // `interrupted` boundary the Claude Code and Codex parsers emit, for
      // every aborted entry, empty or not — labelled neutrally, because pi
      // records the same abort for a job cancel, a teardown or a run replaced
      // by a newer message as for a user's Stop.
      if (message.stopReason === "aborted") out.push({ role: "system", type: "system", content: "Interrupted", subtype: "interrupted", timestamp });
      return out;
    }

    case "toolResult":
      return [
        {
          // Claude-shaped convention the other parsers follow: a tool result is
          // carried on a user-role message. `handoff.ts` depends on it.
          role: "user",
          type: "tool_result",
          content: extractText(message.content),
          ...(message.toolName && { toolName: message.toolName }),
          ...(message.toolCallId && { toolUseId: message.toolCallId }),
          ...(message.isError && { subtype: "error" }),
          timestamp,
        },
      ];

    default: {
      // `bashExecution`, `custom` and anything pi adds later. A user-run bash
      // command is real conversation content, so render its text if it has any.
      const text = extractText(message?.content);
      return text ? [{ role: "system", type: "system", content: text, timestamp }] : [];
    }
  }
}

function asBlocks(content: unknown): unknown[] {
  return Array.isArray(content) ? content : [];
}

/** Join the text blocks of a pi content value. Tolerates the bare-string form. */
export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type?: string; text?: unknown } => !!b && typeof b === "object")
    .filter((b) => b.type === "text")
    .map((b) => String(b.text ?? ""))
    .join("");
}

/**
 * pi's `ImageContent` blocks (`{ type: "image", data, mimeType }`) interned
 * into the image store, as the Claude Code parser does. The store dedups by
 * hash, so an image the user uploaded comes back as its upload id.
 */
function internImages(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content as { type?: unknown; data?: unknown; mimeType?: unknown }[]) {
    if (block?.type !== "image" || typeof block.data !== "string" || !block.data || typeof block.mimeType !== "string") continue;
    const id = storeBase64Image(block.data, block.mimeType);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function renderJson(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ── The two fields `SessionInfo` would have given us ────────────────

/**
 * First user message — `SessionInfo.firstMessage`, re-derived.
 *
 * Stops at the first match instead of projecting the whole file, so a preview of
 * a long session costs one parse and a short scan rather than a full projection.
 */
export function derivePreview(filePath: string): string | null {
  const { entries } = readPiSession(filePath);
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as PiAgentMessage;
    if (message?.role !== "user") continue;
    const text = attachmentPreviewText(extractText(message.content).trim());
    if (text) return text;
  }
  return null;
}

/**
 * All conversational text in one string — `SessionInfo.allMessagesText`,
 * re-derived, for `grep` in {@link SessionProvider.searchSessions}.
 *
 * **This is the expensive one, and it is worth being explicit about.** Unlike
 * discovery (a `readdir`) and resolution (a filename compare), grep genuinely has
 * to open and parse every candidate file. A pi session is JSONL with the full
 * text of every turn plus tool arguments and results, so a busy chat is
 * comfortably in the hundreds of KB. `searchSessions` already narrows by folder
 * and date *before* reaching for this — see `PiSessionProvider.searchSessions`,
 * where the ordering of the filters is load-bearing rather than incidental — so
 * the full cost is only paid by a grep with no other filter.
 *
 * Measured on this branch, not estimated: a **1.69 MB** session of **2,601
 * entries** costs **6.8 ms** through this function (5.6 ms of that is
 * `readFileSync` + `parseSessionEntries`). So an unscoped grep over a
 * 200-session directory of that size is **~1.4 s**.
 *
 * That is acceptable for today's volumes and would not be at ten times the
 * count. It is worth stating plainly rather than discovering later: search is
 * the one operation in this provider that is linear in *bytes on disk* rather
 * than in *number of chats*.
 *
 * `SessionInfo` would not have helped even if it were reachable —
 * `SessionManager.list()` reads and parses every file too, it just does it
 * behind a `Promise`. If this becomes a problem the answer is an index, not a
 * different pi API.
 */
export function deriveSearchText(filePath: string): string {
  const { entries } = readPiSession(filePath);
  const parts: string[] = [];
  for (const entry of entries) {
    if (entry.type === "message") {
      const text = extractText((entry.message as PiAgentMessage)?.content);
      if (text) parts.push(text);
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      if (entry.summary) parts.push(entry.summary);
    }
  }
  return parts.join("\n");
}
