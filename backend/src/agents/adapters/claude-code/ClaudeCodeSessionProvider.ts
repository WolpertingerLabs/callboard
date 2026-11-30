/**
 * Claude Code session provider — concrete {@link SessionProvider} backed by
 * the Claude Agent SDK's session logs in ~/.claude/projects/.
 *
 * Wraps the existing discovery, parsing, and search functions from
 * routes/chats.ts, utils/session-log.ts, utils/paths.ts, and
 * utils/chat-search.ts. Phase 2 of the session-abstraction migration
 * will update callers to go through this provider instead of importing
 * those functions directly.
 *
 * @see plans/agent-abstraction-layer.md
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync, type Dir, type Dirent } from "fs";
import { opendir, stat } from "fs/promises";
import { basename, dirname, join } from "path";
import { randomUUID } from "node:crypto";
import type {
  SessionProvider,
  DiscoverResult,
  DiscoveredSession,
  ResolvedSession,
  SubagentFile,
  SessionSearchFilters,
  SessionSearchResponse,
} from "../../ports/SessionProvider.js";
import { readJsonlFile, getFirstUserMessage, isConversationEntry, parseMessages, parseSubagentMessages, buildSubagentMap } from "./sessionParser.js";
import type { HandoffTurn } from "../../handoff.js";
import { compressionAckText, compressionSummaryText, isoPlus } from "../../compression.js";
import {
  CLAUDE_PROJECTS_DIR,
  folderToProjectDir,
  getIgnoredProjectDirPrefixes,
  isIgnoredProjectDir,
  listClaudeProjectDirs,
  projectDirToFolder,
} from "../../../utils/paths.js";
import { searchChats } from "../../../utils/chat-search.js";
import { resolveWorktreeToMainRepoCached } from "../../../utils/git.js";
import { createLogger } from "../../../utils/logger.js";
import { createYielder, DEFAULT_SCAN_LIMITS, mapLimit, ScanBudget, SingleFlight, type ScanLimits } from "../../../utils/discovery-scan.js";
import type { ParsedMessage } from "shared/types/index.js";

const log = createLogger("claude-session-provider");

// ── Transcript listing ────────────────────────────────────────────────
//
// Discovery used to be `execFileSync("find", …)` plus a `statSync` per file,
// with a `readdirSync` fallback: every GET /api/chats and /api/chats/search
// held the event loop for the whole walk (~2 s for 20k transcripts under eight
// concurrent requests, warm page cache; up to `find`'s 30 s timeout, or
// unbounded in the fallback, on a slow tree). It is now an async walk (see
// `utils/discovery-scan.ts`) that is:
//
//  - **shared**: concurrent callers await one walk ({@link SingleFlight});
//  - **memoized**, and validated the way Codex's rollout listing is: by the
//    mtime of the root and of every project directory, which change exactly
//    when a transcript is created, removed or renamed. A file appended to
//    changes neither, so the memo also expires after {@link LISTING_TTL_MS},
//    which bounds how stale `updatedAt` ordering can be; and a listing is only
//    reused once every directory's mtime is older than {@link LISTING_SETTLE_MS}
//    (a write in the same timestamp tick as the walk leaves the mtime as the
//    walk saw it — see the note on Codex's `RolloutListingMemo`);
//  - **bounded** by a {@link ScanBudget}: a walk that reads too many entries or
//    runs too long stops and reports `partial`, rather than running unbounded.
//
// Same shape as before: `<root>/<dir>/<id>.jsonl`, regular files only (not
// symlinks — `find -type f` without `-L`), project dirs that are real
// directories and not ignored, sorted by mtime DESC then filename then path.
// Without `find`, there is no prune glob to keep in step with
// `isIgnoredProjectDir` any more: the JS matcher is the only one.

/** One transcript, as the walk saw it. */
interface ClaudeTranscript {
  filePath: string;
  sessionId: string;
  projectDir: string;
  mtimeMs: number;
  birthtime: Date;
  mtime: Date;
}

interface ClaudeListing {
  key: string;
  root: string;
  walkedAt: number;
  /** Root and every scanned project dir, with the mtime it had before it was read. */
  directories: Map<string, number>;
  transcripts: ClaudeTranscript[];
  /** Why the listing is not the whole corpus; empty when it is. */
  incomplete: string[];
  /** sessionId → path, or null when two project dirs hold that id. Built on first use. */
  byId?: Map<string, string | null>;
  /**
   * Project dir → decoded folder and its main repo, filled as pages are built.
   * Decoding is sync filesystem probing (see `projectDirToFolder`); memoizing
   * it on the listing means concurrent and repeated full drains pay for it
   * once per listing rather than once per caller.
   */
  folders: Map<string, { folder: string; displayFolder: string }>;
}

const LISTING_TTL_MS = 1500;
const LISTING_SETTLE_MS = 1100;
/** Directories read, and files stat'ed, at once. libuv queues the rest. */
const DIR_CONCURRENCY = 16;
const STAT_CONCURRENCY = 32;

let claudeListing: ClaudeListing | null = null;
const listingFlight = new SingleFlight<ClaudeListing>();
let claudeWalks = 0;

/** Drop the memoized listing. Test seam. */
export function clearClaudeDiscoveryCache(): void {
  claudeListing = null;
}

/** Walks started since the process began. Test seam, for single-flight and memo assertions. */
export function claudeDiscoveryWalkCount(): number {
  return claudeWalks;
}

function listingKey(limits: ScanLimits): string {
  return JSON.stringify([CLAUDE_PROJECTS_DIR, getIgnoredProjectDirPrefixes(), limits.maxEntries, limits.maxMs]);
}

async function listingIsCurrent(memo: ClaudeListing, key: string, now: number): Promise<boolean> {
  if (memo.key !== key || now < memo.walkedAt || now - memo.walkedAt > LISTING_TTL_MS) return false;
  for (const mtimeMs of memo.directories.values()) if (memo.walkedAt - mtimeMs <= LISTING_SETTLE_MS) return false;
  const dirs = [...memo.directories];
  let changed = false;
  await mapLimit(
    dirs,
    STAT_CONCURRENCY,
    async ([dir, mtimeMs]) => {
      try {
        if ((await stat(dir)).mtimeMs !== mtimeMs) changed = true;
      } catch {
        changed = true;
      }
    },
    () => changed,
  );
  return !changed;
}

/** The current listing: the memo when it is still valid, else one (shared) walk. */
async function getClaudeListing(limits: ScanLimits): Promise<ClaudeListing> {
  const key = listingKey(limits);
  return listingFlight.run(key, async () => {
    const memo = claudeListing;
    if (memo && (await listingIsCurrent(memo, key, Date.now()))) return memo;
    const fresh = await walkClaudeProjects(key, limits);
    claudeListing = fresh;
    return fresh;
  });
}

/** Read a directory's entries through `opendir`, charging each to the budget. */
async function readEntries(dir: string, budget: ScanBudget): Promise<Dirent[]> {
  const entries: Dirent[] = [];
  const handle = await opendir(dir, { bufferSize: 128 });
  try {
    for (;;) {
      const entry = await handle.read();
      if (!entry) break;
      if (!budget.take()) break;
      entries.push(entry);
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return entries;
}

/** One project dir's progress through the rounds of a walk. */
interface DirRead {
  name: string;
  mtimeMs: number;
  /** Entries taken so far, in read order. Appended one at a time: a spread of a large round overflows the argument limit. */
  entries: Dirent[];
  /** Names already taken, so no round can take one twice. */
  names: Set<string>;
  /** Kept open between rounds, so a round resumes where the last stopped (see {@link MAX_OPEN_DIR_HANDLES}). */
  handle?: Dir;
  done: boolean;
  failed: boolean;
}

/**
 * Take up to `share` new entries from `state`'s directory, charging each to
 * the budget.
 *
 * A round resumes the handle the previous round left open. Without one (first
 * round, or the open-handle cap was reached) it reopens the directory and reads
 * from the start, skipping by NAME every entry already taken — never by
 * position: a file created or deleted between rounds shifts positions, and a
 * positional skip then takes some entries twice and misses others. The name
 * set also guards the open-handle path, since readdir makes no promise about
 * entries added or removed while a directory is being read.
 */
async function readDirRound(dirPath: string, state: DirRead, share: number, budget: ScanBudget, handles: { open: number }): Promise<void> {
  let handle = state.handle;
  state.handle = undefined;
  if (handle) handles.open--;
  else handle = await opendir(dirPath, { bufferSize: 128 });
  let taken = 0;
  let complete = false;
  try {
    for (;;) {
      if (taken >= share) break;
      const entry = await handle.read();
      if (!entry) {
        complete = true;
        break;
      }
      if (state.names.has(entry.name)) continue;
      if (!budget.take()) break;
      state.names.add(entry.name);
      state.entries.push(entry);
      taken++;
    }
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  state.done = complete;
  if (!complete && handles.open < walkTuning.maxOpenDirHandles) {
    state.handle = handle;
    handles.open++;
  } else {
    await handle.close().catch(() => {});
  }
}

/**
 * Directory handles a walk keeps open between rounds. Past this, a dir that
 * needs another round is closed and reread from the start (skipping by name).
 */
const MAX_OPEN_DIR_HANDLES = 64;

/** Test seams for the round structure of a walk. */
const walkTuning: { maxOpenDirHandles: number; afterRound?: (round: number) => void | Promise<void> } = { maxOpenDirHandles: MAX_OPEN_DIR_HANDLES };

/** Test seam: cap open handles (0 forces every later round to reopen) and observe the gap between rounds. */
export function setClaudeWalkTuningForTest(tuning: { maxOpenDirHandles?: number; afterRound?: (round: number) => void | Promise<void> } = {}): void {
  walkTuning.maxOpenDirHandles = tuning.maxOpenDirHandles ?? MAX_OPEN_DIR_HANDLES;
  walkTuning.afterRound = tuning.afterRound;
}

/** The smallest per-directory share of the entry budget in a round. */
const MIN_DIR_SHARE = 16;
/** Rounds of redistribution before a walk gives up on the dirs still unread. */
const MAX_SHARE_ROUNDS = 12;

async function walkClaudeProjects(key: string, limits: ScanLimits): Promise<ClaudeListing> {
  claudeWalks++;
  const root = CLAUDE_PROJECTS_DIR;
  const walkedAt = Date.now();
  const budget = new ScanBudget(limits);
  const directories = new Map<string, number>();
  const incomplete: string[] = [];
  const empty = (): ClaudeListing => ({ key, root, walkedAt, directories, transcripts: [], incomplete, folders: new Map() });

  try {
    directories.set(root, (await stat(root)).mtimeMs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete.push(`could not read the projects directory: ${(error as Error).message}`);
    return empty();
  }

  let rootEntries: Dirent[];
  try {
    rootEntries = await readEntries(root, budget);
  } catch (error) {
    incomplete.push(`could not read the projects directory: ${(error as Error).message}`);
    return empty();
  }
  const projectDirs = rootEntries.filter((e) => e.isDirectory() && !isIgnoredProjectDir(e.name)).map((e) => e.name);

  // Each project dir's mtime: the memo's validation key, and the walk order —
  // newest first, so a walk cut short by its budget keeps the recent end.
  let unreadable = 0;
  const dated = (
    await mapLimit(projectDirs, STAT_CONCURRENCY, async (name) => {
      try {
        return { name, mtimeMs: (await stat(join(root, name))).mtimeMs };
      } catch {
        unreadable++;
        return undefined;
      }
    })
  ).filter((d): d is { name: string; mtimeMs: number } => d !== undefined);
  dated.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));

  // The entry budget is shared FAIRLY between project dirs, so that a few dirs
  // stuffed with entries (junk files, or simply many transcripts) cannot use it
  // up before the rest are read. Each round gives every dir not yet fully read
  // an equal share of what is left; a dir that ends within its share is done,
  // and whatever it did not use goes to the dirs that need more next round.
  // Only when the whole budget is spent is the listing partial, and then every
  // dir has had at least an equal share of it.
  const states: DirRead[] = dated.map((d) => ({ ...d, entries: [], names: new Set(), done: false, failed: false }));
  const handles = { open: 0 };
  let pending = states;
  try {
    for (let round = 0; pending.length > 0 && round < MAX_SHARE_ROUNDS; round++) {
      if (budget.exhausted) break;
      if (round > 0) await walkTuning.afterRound?.(round);
      const share = Math.max(MIN_DIR_SHARE, Math.floor(budget.remainingEntries / pending.length));
      await mapLimit(
        pending,
        DIR_CONCURRENCY,
        async (state) => {
          const dirPath = join(root, state.name);
          try {
            await readDirRound(dirPath, state, share, budget, handles);
          } catch {
            unreadable++;
            state.failed = true;
            return;
          }
          // Recorded only once read, so a dir the budget skipped is not claimed as validated.
          directories.set(dirPath, state.mtimeMs);
        },
        () => budget.overtime,
      );
      pending = pending.filter((st) => !st.done && !st.failed);
    }
  } finally {
    // A walk that stopped (budget, time, round cap) leaves handles open.
    await Promise.all(states.map((st) => st.handle?.close().catch(() => {})));
    for (const st of states) st.handle = undefined;
  }
  if (pending.length > 0 && !budget.exhausted) budget.reason ??= `stopped with ${pending.length} project directories not fully read`;

  const candidates: { projectDir: string; filePath: string; sessionId: string }[] = [];
  for (const state of states) {
    const dirPath = join(root, state.name);
    for (const entry of state.entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const sessionId = entry.name.replace(".jsonl", "");
      if (!sessionId) continue;
      candidates.push({ projectDir: state.name, filePath: join(dirPath, entry.name), sessionId });
    }
  }

  const transcripts = (
    await mapLimit(
      candidates,
      STAT_CONCURRENCY,
      async (c): Promise<ClaudeTranscript | undefined> => {
        try {
          const st = await stat(c.filePath);
          return { ...c, mtimeMs: st.mtimeMs, birthtime: st.birthtime, mtime: st.mtime };
        } catch {
          return undefined; // Removed between the listing and the stat.
        }
      },
      () => budget.overtime,
    )
  ).filter((t): t is ClaudeTranscript => t !== undefined);

  if (budget.reason) {
    incomplete.push(budget.reason);
    log.warn(`Claude transcript discovery ${budget.reason}; listing ${transcripts.length} transcripts`);
  }
  if (unreadable) incomplete.push(`skipped ${unreadable} unreadable project director${unreadable === 1 ? "y" : "ies"}`);

  transcripts.sort((a, b) => b.mtimeMs - a.mtimeMs || basename(a.filePath).localeCompare(basename(b.filePath)) || a.filePath.localeCompare(b.filePath));
  return { key, root, walkedAt, directories, transcripts, incomplete, folders: new Map() };
}

/**
 * Where the last listing put `sessionId`, or undefined when it does not know
 * (no listing yet, not in it, or in more than one project dir). A hint only:
 * callers confirm it exists before using it.
 *
 * Which copy wins when one id exists in two project dirs: the listing knows
 * only the dirs it read, so if the second copy appeared after the walk (or sits
 * in a dir a partial walk never reached) the hint returns the listed copy,
 * where the probe it short-circuits would have returned whichever came first
 * in `readdir` order. Both choices are arbitrary, and both are the same session
 * id: the path is `<dir>/<sessionId>.jsonl` and is confirmed to exist, so the
 * hint can never resolve to another session's file. When the listing itself
 * saw both copies it gives no hint (`null`) and the probe decides, as before.
 */
function listedPathOf(sessionId: string): string | undefined {
  const memo = claudeListing;
  if (!memo || memo.root !== CLAUDE_PROJECTS_DIR) return undefined;
  if (!memo.byId) {
    const byId = new Map<string, string | null>();
    for (const t of memo.transcripts) byId.set(t.sessionId, byId.has(t.sessionId) ? null : t.filePath);
    memo.byId = byId;
  }
  return memo.byId.get(sessionId) ?? undefined;
}

export class ClaudeCodeSessionProvider implements SessionProvider {
  readonly kind = "claude-code" as const;
  readonly eligibleDiscoveryPages = true;
  private readonly scanLimits: ScanLimits;

  constructor(opts: { scanLimits?: ScanLimits } = {}) {
    this.scanLimits = opts.scanLimits ?? DEFAULT_SCAN_LIMITS;
  }

  // ── Private direct-lookup helpers (no provider dispatch) ───────────

  /**
   * Find the session JSONL file directly on disk.
   * This must NOT call the shared findSessionLogPath utility, which
   * dispatches through all providers and would cause infinite recursion.
   */
  private _findLogPath(sessionId: string): string | null {
    // The listing knows where most sessions live; one stat confirms it instead
    // of probing every project dir. `basename(dirname())` re-checks the ignore
    // list, which may have changed since the walk.
    const listed = listedPathOf(sessionId);
    if (listed && !isIgnoredProjectDir(basename(dirname(listed))) && existsSync(listed)) return listed;
    for (const dir of listClaudeProjectDirs()) {
      const candidate = join(CLAUDE_PROJECTS_DIR, dir, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  /**
   * Find all subagent JSONL files directly on disk.
   * Same rationale as _findLogPath — avoids provider-dispatch recursion.
   */
  private _findSubagentFiles(sessionId: string): SubagentFile[] {
    const results: SubagentFile[] = [];
    for (const dir of listClaudeProjectDirs()) {
      const subagentsDir = join(CLAUDE_PROJECTS_DIR, dir, sessionId, "subagents");
      if (!existsSync(subagentsDir)) continue;
      try {
        for (const file of readdirSync(subagentsDir)) {
          if (!file.startsWith("agent-") || !file.endsWith(".jsonl")) continue;
          const agentId = file.replace("agent-", "").replace(".jsonl", "");
          results.push({ agentId, filePath: join(subagentsDir, file) });
        }
      } catch {
        continue;
      }
    }
    return results;
  }

  // ── Discovery ───────────────────────────────────────────────────────

  /**
   * Every transcript under `~/.claude/projects/<dir>/<id>.jsonl`, newest first,
   * paginated. The walk is async and shared (see {@link getClaudeListing}); only
   * the page is decoded into folders (memoized on the listing), with the loop
   * given back as it goes.
   */
  async discoverSessions(opts: { limit: number; offset: number }): Promise<DiscoverResult> {
    let listing: ClaudeListing;
    try {
      listing = await getClaudeListing(this.scanLimits);
    } catch (error) {
      log.error(`Error in session discovery: ${error}`);
      return { sessions: [], total: 0, partial: true, warnings: [`transcript discovery failed: ${String(error)}`] };
    }

    const page = listing.transcripts.slice(opts.offset, opts.offset + opts.limit);
    const sessions: DiscoveredSession[] = [];
    // Path decoding and worktree resolution are sync and memoized per project
    // dir; on a cold cache over a full drain they are the remaining loop time.
    const maybeYield = createYielder();
    for (const t of page) {
      const pause = maybeYield();
      if (pause) await pause;
      let decoded = listing.folders.get(t.projectDir);
      if (!decoded) {
        const folder = projectDirToFolder(t.projectDir);
        decoded = { folder, displayFolder: resolveWorktreeToMainRepoCached(folder).mainRepoPath };
        listing.folders.set(t.projectDir, decoded);
      }
      sessions.push({
        sessionId: t.sessionId,
        folder: decoded.folder,
        displayFolder: decoded.displayFolder,
        filePath: t.filePath,
        createdAt: t.birthtime,
        updatedAt: t.mtime,
      });
    }

    return {
      sessions,
      total: listing.transcripts.length,
      ...(listing.incomplete.length > 0 && { partial: true, warnings: listing.incomplete.map((w) => `transcript discovery ${w}`) }),
    };
  }

  // ── Session resolution ──────────────────────────────────────────────

  resolveSession(sessionId: string): ResolvedSession | null {
    const logPath = this._findLogPath(sessionId);
    if (!logPath) return null;

    // Derive folder from the log path's parent directory name
    const projectDir = join(logPath, "..").split("/").pop();
    if (!projectDir) return null;

    const folder = projectDirToFolder(projectDir);
    const { mainRepoPath } = resolveWorktreeToMainRepoCached(folder);

    return { logPath, folder, displayFolder: mainRepoPath };
  }

  // ── Subagent files ──────────────────────────────────────────────────

  findSubagentFiles(sessionId: string): SubagentFile[] {
    return this._findSubagentFiles(sessionId);
  }

  // ── Message parsing ─────────────────────────────────────────────────

  parseSessionMessages(sessionIds: string[]): ParsedMessage[] {
    // Load all JSONL files for the given sessions, tagging entries with
    // their session ID so parseMessages() can detect session transitions
    const allRaw: any[] = [];
    for (const sid of sessionIds) {
      const logPath = this._findLogPath(sid);
      if (logPath) {
        const entries = readJsonlFile(logPath);
        for (const entry of entries) entry._sessionId = sid;
        allRaw.push(...entries);
      }
    }

    if (allRaw.length === 0) return [];

    // Build agentId -> description map from parent Task tool_use blocks
    const agentDescMap = buildSubagentMap(allRaw);

    // Parse parent messages
    const parentMessages = parseMessages(allRaw);

    // Find and parse subagent messages
    const subagentMessages: ParsedMessage[] = [];
    for (const sid of sessionIds) {
      const subagentFiles = this._findSubagentFiles(sid);
      for (const { agentId, filePath } of subagentFiles) {
        const subRaw = readJsonlFile(filePath);
        if (subRaw.length === 0) continue;

        const description = agentDescMap.get(agentId);
        const slug = subRaw[0]?.slug;
        const displayName = description || slug || `Agent ${agentId}`;

        subagentMessages.push(...parseSubagentMessages(subRaw, displayName));
      }
    }

    // Merge parent + subagent messages and sort by timestamp
    const allMessages = [...parentMessages, ...subagentMessages];
    if (subagentMessages.length > 0) {
      allMessages.sort((a, b) => {
        if (!a.timestamp || !b.timestamp) return 0;
        return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
      });
    }

    return allMessages;
  }

  // ── Preview ─────────────────────────────────────────────────────────

  getSessionPreview(logPath: string, maxLength?: number): string | null {
    return getFirstUserMessage(logPath, maxLength);
  }

  // ── Search ──────────────────────────────────────────────────────────

  searchSessions(filters: SessionSearchFilters): SessionSearchResponse {
    return searchChats(filters);
  }

  // ── Forking ─────────────────────────────────────────────────────────

  /**
   * Fork a session at a message timestamp by writing a truncated copy of
   * the session JSONL under a new session ID. The Claude Agent SDK resumes
   * sessions by reading `<projectDir>/<sessionId>.jsonl`, so a truncated
   * copy with rewritten per-line `sessionId` fields is a fully resumable
   * session in its own right.
   */
  forkSession(sessionIds: string[], cutoffTimestamp: string, newSessionId: string): { logPath: string } | null {
    const source = this._gatherLines(sessionIds);
    if (!source) return null;
    const copied = truncateLinesAt(source.lines, cutoffTimestamp);
    if (!copied) return null;
    return this._writeSessionLines(source, copied, newSessionId);
  }

  /**
   * Fork to just before a user prompt — see {@link SessionProvider.forkSessionBefore}.
   * The prompt's own line, everything after it in the file (whatever its
   * stamp), and the bookkeeping lines the CLI writes for it right before it
   * are left out.
   */
  forkSessionBefore(sessionIds: string[], prompt: { timestamp: string; text?: string }, newSessionId: string): { logPath: string } | null {
    const source = this._gatherLines(sessionIds);
    if (!source) return null;
    const copied = truncateLinesBefore(source.lines, prompt);
    if (!copied) return null;
    return this._writeSessionLines(source, copied, newSessionId);
  }

  // ── Compression ─────────────────────────────────────────────────────

  /**
   * Write a compressed copy of a session — see {@link SessionProvider.compressSession}.
   *
   * `"after"` is a fork at the cutoff plus a summary exchange appended to the
   * chain: a user line carrying the summary and a short assistant
   * acknowledgement, so the next real user message still follows an assistant
   * turn.
   *
   * `"before"` is the shape the CLI itself writes when it compacts: a
   * `compact_boundary` system line with a null `parentUuid` (the CLI's chain
   * walk stops there, so nothing before it is ever sent again), an
   * `isCompactSummary` user line carrying the summary, then the kept lines
   * verbatim. The first kept line is re-chained onto the summary; a
   * tool_result whose tool_use was summarised away is dropped (the API rejects
   * a tool_result with no matching tool_use), and a line left with no content
   * by that is dropped with its children re-chained past it.
   */
  compressSession(
    sessionIds: string[],
    opts: { cutoffTimestamp: string; direction: "before" | "after"; summary: string; newSessionId: string },
  ): { logPath: string } | null {
    const source = this._gatherLines(sessionIds);
    if (!source) return null;
    const lines =
      opts.direction === "after"
        ? compressAfterLines(source.lines, opts.cutoffTimestamp, opts.summary)
        : compressBeforeLines(source.lines, opts.cutoffTimestamp, opts.summary);
    if (!lines) return null;
    return this._writeSessionLines(source, lines, opts.newSessionId);
  }

  /**
   * Raw lines from all of a chat's session files, in order (multi-session
   * chats concatenate chronologically, matching parseSessionMessages).
   */
  private _gatherLines(sessionIds: string[]): { lines: any[]; destDir: string; foundSessionIds: string[] } | null {
    const lines: any[] = [];
    let destDir: string | null = null;
    const foundSessionIds: string[] = [];
    for (const sid of sessionIds) {
      const logPath = this._findLogPath(sid);
      if (!logPath) continue;
      destDir = dirname(logPath);
      foundSessionIds.push(sid);
      lines.push(...readJsonlFile(logPath));
    }
    if (!destDir || lines.length === 0) return null;
    return { lines, destDir, foundSessionIds };
  }

  /**
   * Write `lines` as a new session, every line re-keyed to `newSessionId`, and
   * copy the subagent transcripts they reference.
   */
  private _writeSessionLines(source: { destDir: string; foundSessionIds: string[] }, lines: any[], newSessionId: string): { logPath: string } {
    const { destDir, foundSessionIds } = source;
    const destPath = join(destDir, `${newSessionId}.jsonl`);
    writeFileSync(destPath, lines.map((l) => JSON.stringify({ ...l, sessionId: newSessionId })).join("\n") + "\n");

    // Copy subagent transcripts referenced by the copied lines so Task
    // bubbles in the new chat still expand. Display-only — the SDK
    // doesn't read these on resume.
    const referencedAgents = new Set<string>();
    for (const line of lines) {
      if (line.toolUseResult?.agentId) referencedAgents.add(line.toolUseResult.agentId);
    }
    if (referencedAgents.size > 0) {
      const destSubagentsDir = join(destDir, newSessionId, "subagents");
      for (const sid of foundSessionIds) {
        for (const { agentId, filePath } of this._findSubagentFiles(sid)) {
          if (!referencedAgents.has(agentId)) continue;
          try {
            mkdirSync(destSubagentsDir, { recursive: true });
            copyFileSync(filePath, join(destSubagentsDir, `agent-${agentId}.jsonl`));
          } catch (error) {
            log.error(`Failed to copy subagent file for fork: ${error}`);
          }
        }
      }
    }

    return { logPath: destPath };
  }

  // ── Seeding (cross-harness handoff) ─────────────────────────────────

  /**
   * Write a fresh session JSONL whose history is `turns`, so the SDK can
   * resume it as an ordinary session. Same mechanism {@link forkSession}
   * relies on — the SDK reads `<projectDir>/<sessionId>.jsonl` and does not
   * care whether the CLI or callboard wrote it — but built from neutral turns
   * rather than copied raw lines, so it works for history that originated in
   * another harness.
   *
   * The project directory is derived from `folder` via the SDK's own
   * (unambiguous) forward encoding, and created when absent: a handoff into a
   * folder Claude Code has never run in is the normal case, not an error.
   */
  seedSession(turns: HandoffTurn[], opts: { folder: string; newSessionId: string }): { logPath: string } | null {
    if (turns.length === 0) return null;
    const { folder, newSessionId } = opts;

    const destDir = join(CLAUDE_PROJECTS_DIR, folderToProjectDir(folder));
    try {
      mkdirSync(destDir, { recursive: true });
    } catch (error) {
      log.error(`Failed to create project dir for seeded session: ${error}`);
      return null;
    }

    // Each turn becomes one JSONL line in the SDK's own shape. `parentUuid`
    // chains the lines: the SDK walks that chain to reconstruct the thread, so
    // a flat list with null parents would resume as a single orphaned message.
    let prevUuid: string | null = null;
    const lines = turns.map((turn) => {
      const uuid = randomUUID();
      const line = {
        parentUuid: prevUuid,
        isSidechain: false,
        userType: "external",
        cwd: folder,
        sessionId: newSessionId,
        version: "1.0.0",
        type: turn.role,
        message: turn.role === "user" ? { role: "user", content: userContent(turn) } : { role: "assistant", content: [{ type: "text", text: turn.text }] },
        uuid,
        timestamp: turn.timestamp || new Date().toISOString(),
      };
      prevUuid = uuid;
      return line;
    });

    const logPath = join(destDir, `${newSessionId}.jsonl`);
    try {
      writeFileSync(logPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    } catch (error) {
      log.error(`Failed to write seeded session ${logPath}: ${error}`);
      return null;
    }
    return { logPath };
  }

  // ── Deletion ────────────────────────────────────────────────────────

  deleteSessionFiles(sessionId: string): void {
    // Delete the JSONL session log
    const logPath = this._findLogPath(sessionId);
    if (logPath && existsSync(logPath)) {
      unlinkSync(logPath);
    }

    // Delete subagent files
    const subagentFiles = this._findSubagentFiles(sessionId);
    for (const sub of subagentFiles) {
      try {
        unlinkSync(sub.filePath);
      } catch {
        // Ignore — file may have already been removed
      }
    }
  }
}

/**
 * Content for a seeded user message. A plain string when there is nothing but
 * text (the shape the SDK itself writes for a typed prompt), or a block array
 * when images ride along — Claude takes image bytes inline as a base64
 * `source`, so the handoff's raw base64 goes straight in.
 */
function userContent(turn: HandoffTurn): unknown {
  if (!turn.images?.length) return turn.text;
  return [
    ...(turn.text ? [{ type: "text", text: turn.text }] : []),
    ...turn.images.map((img) => ({
      type: "image",
      source: { type: "base64", media_type: img.mimeType, data: img.base64 },
    })),
  ];
}

// ── Line surgery (fork / compress) ──────────────────────────────────

function lineMs(line: any): number {
  return line?.timestamp ? new Date(line.timestamp).getTime() : NaN;
}

/** tool_use ids a conversation line opens and tool_result ids it closes. */
function toolIdsOf(line: any): { uses: string[]; results: string[] } {
  const uses: string[] = [];
  const results: string[] = [];
  if (!isConversationEntry(line)) return { uses, results };
  const content = line.message?.content;
  if (!Array.isArray(content)) return { uses, results };
  for (const block of content) {
    if (block?.type === "tool_use" && block.id) uses.push(block.id);
    else if (block?.type === "tool_result" && block.tool_use_id) results.push(block.tool_use_id);
  }
  return { uses, results };
}

/**
 * Everything up to and including the last line at or before the cutoff,
 * extended so no tool_use is left without its tool_result. Null when no line
 * falls at or before the cutoff.
 */
function truncateLinesAt(lines: any[], cutoffTimestamp: string): any[] | null {
  const cutoffMs = new Date(cutoffTimestamp).getTime();
  if (isNaN(cutoffMs)) return null;

  // Positional cutoff: everything up to and including the last line
  // whose timestamp is at or before the fork point. Untimestamped lines
  // (summary, queue-operation) ride along with their neighbors.
  let cutoffIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const ts = lineMs(lines[i]);
    if (!isNaN(ts) && ts <= cutoffMs) cutoffIdx = i;
  }
  if (cutoffIdx === -1) return null;
  const copied = lines.slice(0, cutoffIdx + 1);

  return closeToolUses(copied, lines.slice(cutoffIdx + 1), cutoffTimestamp);
}

/**
 * Leave no tool_use in `copied` without its tool_result: first by pulling in
 * the consecutive resolving lines from `following` (the cutoff line may carry
 * tool_use blocks whose results sit just past it), then with a synthetic
 * interrupted tool_result for anything still open — what the SDK itself writes
 * when a user interrupts a running tool. Mutates and returns `copied`.
 */
function closeToolUses(copied: any[], following: any[], stamp: string): any[] {
  // Only conversation lines take part: an api-request-blob can repeat
  // tool_use blocks after their results, and would leave them "unresolved"
  // (the blobs are still copied, just not scanned).
  const unresolved = new Set<string>();
  const scanLine = (line: any) => {
    const { uses, results } = toolIdsOf(line);
    for (const id of uses) unresolved.add(id);
    for (const id of results) unresolved.delete(id);
  };
  for (const line of copied) scanLine(line);
  for (let j = 0; unresolved.size > 0 && j < following.length; j++) {
    const resolves = toolIdsOf(following[j]).results.some((id) => unresolved.has(id));
    if (!resolves) break;
    copied.push(following[j]);
    scanLine(following[j]);
  }

  let prevUuid: string | null = lastUuid(copied);
  for (const toolUseId of unresolved) {
    const uuid = randomUUID();
    copied.push({
      parentUuid: prevUuid,
      isSidechain: false,
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUseId, content: "[Request interrupted by user]", is_error: true }],
      },
      uuid,
      timestamp: stamp,
    });
    prevUuid = uuid;
  }
  return copied;
}

/**
 * Whether the line right before a prompt is that prompt's own bookkeeping, and
 * goes with it: its queue entry (enqueue/dequeue are written just before the
 * prompt line), or the file-history snapshot the CLI takes FOR it — named by
 * `messageId`. A snapshot for an earlier prompt (an `isSnapshotUpdate` of the
 * previous turn can sit there too) belongs to the kept history.
 */
function isPromptBookkeeping(line: any, promptUuid: unknown): boolean {
  if (line?.type === "queue-operation") return true;
  return line?.type === "file-history-snapshot" && typeof promptUuid === "string" && line.messageId === promptUuid;
}

/**
 * Whether a raw line is a prompt the user typed: a main-thread user turn that
 * is not meta, a compaction summary or only tool results. Sidechain lines (a
 * subagent's prompts) are never the chat's prompt.
 */
function isPromptLine(line: any): boolean {
  if (!isConversationEntry(line) || line.type !== "user" || line.isMeta || line.isCompactSummary || line.isSidechain) return false;
  const content = line.message?.content;
  if (typeof content === "string") return content.length > 0;
  return Array.isArray(content) && content.some((b: any) => b?.type === "text" || b?.type === "image");
}

/** A prompt line's text as the parser renders it: a string as-is, the non-empty text blocks joined. */
function promptLineText(line: any): string {
  const content = line.message?.content;
  if (typeof content === "string") return content;
  return (content as any[])
    .filter((b) => b?.type === "text" && b.text)
    .map((b) => b.text)
    .filter((t: string) => t.trim())
    .join("\n\n");
}

/**
 * Everything strictly before the prompt stamped `prompt.timestamp`, cut by
 * POSITION: the prompt's line and every line after it go, whatever their
 * stamps. (The CLI stamps the attachment lines that follow a prompt 1–2 ms
 * before it, so a timestamp cutoff "just before the prompt" lands on them and
 * keeps the prompt — the resumed CLI then answers it with "No response
 * requested.") The prompt's own bookkeeping right before it goes with it.
 *
 * The prompt is the prompt line in that millisecond whose text is
 * `prompt.text`, when given and one matches; otherwise the first prompt line in
 * it. Null when there is no such line or nothing conversational precedes it.
 */
function truncateLinesBefore(lines: any[], prompt: { timestamp: string; text?: string }): any[] | null {
  const promptMs = new Date(prompt.timestamp).getTime();
  if (isNaN(promptMs)) return null;
  const candidates: number[] = [];
  lines.forEach((l, i) => {
    if (isPromptLine(l) && lineMs(l) === promptMs) candidates.push(i);
  });
  if (candidates.length === 0) return null;
  const matching = prompt.text === undefined ? undefined : candidates.find((i) => promptLineText(lines[i]) === prompt.text);
  const promptIdx = matching ?? candidates[0]!;
  let end = promptIdx;
  while (end > 0 && isPromptBookkeeping(lines[end - 1], lines[promptIdx].uuid)) end--;
  const copied = lines.slice(0, end);
  if (!copied.some(isConversationEntry)) return null;
  // Nothing after the cut is pulled in: past it is the prompt's own turn.
  return closeToolUses(copied, [], new Date(promptMs - 1).toISOString());
}

/** The uuid of the last line that has one — the leaf a new line chains onto. */
function lastUuid(lines: any[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) if (typeof lines[i]?.uuid === "string") return lines[i].uuid;
  return null;
}

/** `cwd`/`version`/`gitBranch` off the nearest line that has them, for synthetic lines. */
function envelopeFrom(lines: any[]): Record<string, unknown> {
  const line = lines.find((l) => isConversationEntry(l) && l.cwd) ?? lines.find((l) => l.cwd);
  return {
    isSidechain: false,
    userType: "external",
    ...(line?.cwd && { cwd: line.cwd }),
    ...(line?.version && { version: line.version }),
    ...(line?.gitBranch && { gitBranch: line.gitBranch }),
  };
}

/** A hand-written assistant text line, in the minimal shape seedSession writes. */
function assistantTextLine(envelope: Record<string, unknown>, parentUuid: string | null, text: string, timestamp: string): any {
  return {
    parentUuid,
    ...envelope,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    uuid: randomUUID(),
    timestamp,
  };
}

/** Max timestamp across lines, as ISO; falls back to the cutoff. */
function latestTimestamp(lines: any[], fallback: string): string {
  let best = NaN;
  for (const line of lines) {
    const ms = lineMs(line);
    if (!isNaN(ms) && (isNaN(best) || ms > best)) best = ms;
  }
  return isNaN(best) ? fallback : new Date(best).toISOString();
}

/** Fork at the cutoff, then append the summary exchange. Null when nothing is after the cutoff. */
function compressAfterLines(lines: any[], cutoffTimestamp: string, summary: string): any[] | null {
  const copied = truncateLinesAt(lines, cutoffTimestamp);
  if (!copied) return null;
  // Nothing past what the fork kept is nothing to compress.
  const lastKeptMs = new Date(latestTimestamp(copied, cutoffTimestamp)).getTime();
  const hasLater = lines.some((l) => isConversationEntry(l) && lineMs(l) > lastKeptMs);
  if (!hasLater) return null;

  const envelope = envelopeFrom(copied);
  const at = isoPlus(latestTimestamp(copied, cutoffTimestamp), 1);
  const summaryLine = {
    parentUuid: lastUuid(copied),
    ...envelope,
    type: "user",
    message: { role: "user", content: compressionSummaryText("after", summary) },
    uuid: randomUUID(),
    timestamp: at,
  };
  const ack = assistantTextLine(envelope, summaryLine.uuid, compressionAckText("after"), isoPlus(at, 1));
  return [...copied, summaryLine, ack];
}

/**
 * Summary + the cutoff message onward. Null when there is nothing before the
 * cutoff to summarise, or nothing at/after it to keep.
 */
function compressBeforeLines(lines: any[], cutoffTimestamp: string, summary: string): any[] | null {
  const cutoffMs = new Date(cutoffTimestamp).getTime();
  if (isNaN(cutoffMs)) return null;

  // The first conversation line at or after the cutoff…
  let start = lines.findIndex((l) => isConversationEntry(l) && lineMs(l) >= cutoffMs);
  if (start === -1) return null;
  // …snapped back to the start of its API message. The CLI writes one line per
  // content block, all sharing `message.id`; keeping a tail of a message would
  // split a thinking block from the text it signed, or a text block from the
  // tool_use the same response made.
  const messageId = (l: any) => (l?.type === "assistant" ? l.message?.id : undefined);
  for (let j = start - 1; j >= 0; j--) {
    if (!isConversationEntry(lines[j])) continue;
    if (messageId(lines[j]) && messageId(lines[j]) === messageId(lines[start])) start = j;
    else break;
  }
  const earlier = lines.slice(0, start);
  if (!earlier.some(isConversationEntry)) return null;

  // tool_use ids the kept part opens; a tool_result naming any other id
  // answers a call that is now inside the summary.
  const kept = lines.slice(start);
  const keptUses = new Set(kept.flatMap((l) => toolIdsOf(l).uses));

  const envelope = envelopeFrom(kept);
  const summaryAt = latestTimestamp(earlier, isoPlus(cutoffTimestamp, -1));
  const boundary = {
    parentUuid: null,
    logicalParentUuid: lastUuid(earlier),
    ...envelope,
    type: "system",
    subtype: "compact_boundary",
    content: "Earlier messages compressed",
    isMeta: false,
    level: "info",
    compactMetadata: { trigger: "manual" },
    uuid: randomUUID(),
    timestamp: summaryAt,
  };
  const summaryLine = {
    parentUuid: boundary.uuid,
    ...envelope,
    type: "user",
    isCompactSummary: true,
    message: { role: "user", content: compressionSummaryText("before", summary) },
    uuid: randomUUID(),
    timestamp: summaryAt,
  };
  // Orphan tool_results out first: whether the kept part opens with a user
  // turn (and so needs an ack) is decided by what survives.
  // Dropped line uuid → the uuid its children should chain onto instead.
  const remap = new Map<string, string | null>();
  const filtered: any[] = [];
  for (const raw of kept) {
    if (isConversationEntry(raw) && Array.isArray(raw.message?.content)) {
      const content = raw.message.content.filter((b: any) => !(b?.type === "tool_result" && b.tool_use_id && !keptUses.has(b.tool_use_id)));
      if (content.length !== raw.message.content.length) {
        if (content.length === 0) {
          if (typeof raw.uuid === "string") remap.set(raw.uuid, raw.parentUuid ?? null);
          continue;
        }
        const line = { ...raw, message: { ...raw.message, content } };
        // The structured result belongs to the block just removed.
        delete line.toolUseResult;
        filtered.push(line);
        continue;
      }
    }
    filtered.push(raw);
  }
  const firstKept = filtered.find(isConversationEntry);
  if (!firstKept) return null;

  const header: any[] = [boundary, summaryLine];
  // A kept part that opens with a user turn gets an ack between it and the
  // summary, so the history still alternates.
  if (firstKept.type === "user") header.push(assistantTextLine(envelope, summaryLine.uuid, compressionAckText("before"), summaryAt));
  const tail = header[header.length - 1].uuid as string;

  const keptUuids = new Set<string>();
  const out: any[] = [];
  let sawConversation = false;
  for (let line of filtered) {
    let parent: string | null = line.parentUuid ?? null;
    const seen = new Set<string>();
    while (parent && remap.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = remap.get(parent) ?? null;
    }
    // The first conversation line always chains onto the summary; anything
    // else whose parent was summarised away (or dropped) does too.
    if (!sawConversation && isConversationEntry(line)) parent = tail;
    else if (line.parentUuid && (!parent || !keptUuids.has(parent))) parent = tail;
    if (isConversationEntry(line)) sawConversation = true;

    if (parent !== (line.parentUuid ?? null)) line = { ...line, parentUuid: parent };
    if (typeof line.uuid === "string") keptUuids.add(line.uuid);
    out.push(line);
  }
  return [...header, ...out];
}
