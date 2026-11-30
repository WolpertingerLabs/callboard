/**
 * Sandbox desktop deliverables: files saved to `~/outbox` inside a Sandbox
 * desktop, copied to this machine while the session runs and once more when
 * it ends, so they survive the container.
 *
 * **Layout** (every directory 0700, every file 0600):
 *
 *     <dataDir>/sandbox-deliverables/
 *       <owner key>/                 w-<hash of workspaceId> | f-<hash of folder> | none
 *         <chat>/                    the chat id (or c-<hash> if it is not a plain id)
 *           <session id>/            one per sandbox session (a UUID)
 *             manifest.json          what was delivered, refused, and how the session ended
 *             files/<name>           the delivered bytes
 *
 * The owner key follows CLAUDE.md's workspace keying: deliverables are owned
 * by a workspace when the chat has one, else by its folder — never parsed
 * back, always hashed, so neither a workspace id nor a path ever becomes a
 * path component. Below it, the chat (deliverables are a chat's, and serving
 * is scoped to the chat: {@link deliverablePathForChat}), then the session:
 * each managed session is a fresh container, so two sessions both producing
 * `report.pdf` never collide, and limits are per session.
 *
 * **Collisions.** A file that changes after it was delivered is stored again
 * under a new name, `report (2).pdf`, `report (3).pdf`, …; a delivered file is
 * never overwritten, so a card or a path already in the chat keeps showing
 * what it showed. Outbox names cannot contain a space or a parenthesis, so a
 * version name never collides with a real one. Every version counts against
 * the session's limits.
 *
 * **Trust.** Names and bytes come from the sandbox and are untrusted. Names
 * are accepted only in the outbox's plain-name form, re-checked here; bytes
 * are written to a fresh temp file (`O_EXCL | O_NOFOLLOW`) in our own 0700
 * directory, then published with `link` (which fails rather than replace),
 * and the temp name is removed. Every directory on the way is checked to be a
 * real directory owned by us, not a symlink. Nothing is written anywhere near
 * the project tree.
 */
import { createHash, randomUUID } from "node:crypto";
import { MAX_OUTBOX_ENTRIES, OUTBOX_NAME } from "@wolpertingerlabs/computer-use";
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SandboxDeliveredFile, SandboxDeliveryRefusal, SandboxSessionDeliveries } from "shared/types/index.js";
import { SANDBOX_OUTBOX_LIMITS } from "shared/types/index.js";
import { descriptiveMimeForPath, mediaTypeForPath } from "../utils/media-types.js";
import { createLogger } from "../utils/logger.js";
import type { DeliverySource } from "./sandbox-lineage.js";

const log = createLogger("sandbox-deliverables");

/** The outbox's plain-name rule, the driver host's own (re-checked on our side). */
export { OUTBOX_NAME };
/** A stored name: an outbox name, or one with ` (n)` before its extension. */
const STORED_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}( \([1-9][0-9]{0,4}\)[A-Za-z0-9._-]{0,127})?$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLAIN_ID = /^[A-Za-z0-9_-]{1,160}$/;
const OWNER_KEY = /^(?:[wf]-[0-9a-f]{32}|none)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_VERSIONS = 1000;
/**
 * The most refusals a session's manifest keeps; past it the oldest go. One
 * listing holds at most {@link MAX_OUTBOX_ENTRIES} names, so the latest
 * listing's refusals always fit, while names rotated on every poll cannot
 * grow the manifest without bound.
 */
const MAX_REFUSALS = MAX_OUTBOX_ENTRIES;
/**
 * The most a manifest written here may take on disk. Refusals beyond what
 * fits are dropped (oldest first) and only counted ({@link Manifest.refusedOmitted}):
 * delivered files are never dropped, since reading them back depends on
 * their records, and the session limits already bound how many there are.
 */
const MAX_MANIFEST_BYTES = 256 * 1024;
/**
 * The most this reads of a manifest. Larger than {@link MAX_MANIFEST_BYTES}
 * on purpose: a manifest an older Callboard wrote (pretty-printed, refusals
 * unbounded) is still read, its file records kept and its refusals trimmed.
 */
const MAX_MANIFEST_READ_BYTES = 32 * 1024 * 1024;
/** Endpoint mode, no complete baseline: why nothing was copied (the session's `problem`). */
const NO_BASELINE = "the shared outbox could not be listed in full when the session opened, so nothing in it was copied";
/** Endpoint mode, a baseline taken only after the session opened: what it may have held back. */
const LATE_BASELINE =
  "the shared outbox could not be listed when the session opened; files already in it when it first could be were not copied, and this session's own may be among them";
/** In a deleted chat's directory whose files were kept for a surviving reader. */
const TOMBSTONE = ".deleted";

const hash = (kind: string, value: string) => createHash("sha256").update(`${kind}\0${value}`).digest("hex").slice(0, 32);

/** Where a chat's work lives, as captured when its sandbox started. `workspaceId` is opaque. */
export interface DeliveryOwner {
  workspaceId?: string;
  folder?: string;
}

/** The workspace-or-folder directory name. Hashed: never a raw id or path. */
export function ownerKey(owner: DeliveryOwner): string {
  if (owner.workspaceId) return `w-${hash("workspace", owner.workspaceId)}`;
  if (owner.folder && isAbsolute(owner.folder)) return `f-${hash("folder", resolve(owner.folder))}`;
  return "none";
}
/** The chat's directory name: the id itself when it is a plain id, else a hash of it. */
export function chatSegment(chatId: string): string {
  return PLAIN_ID.test(chatId) && !/^c-[0-9a-f]{32}$/.test(chatId) ? chatId : `c-${hash("chat", chatId)}`;
}

export const deliverablesRoot = (dataDir: string) => join(dataDir, "sandbox-deliverables");

/**
 * Whether `realPath` (already symlink-resolved) is a delivered file of one
 * of `chatIds` — the chat a card is shown in and the chats its history was
 * copied from (sandbox-lineage.ts):
 * `<root>/<owner key>/<chat>/<session>/files/<stored name>`. For
 * `/api/files/serve`, which serves the deliverables root only with `chat=`
 * naming such a chat: a card shows a chat's own deliverables, never
 * another's. Not access control — `chat=` is the caller's, and a signed-in
 * caller can fetch any path. Returns `"outside"` for a path not under the
 * root at all.
 */
export function deliverablePathForChat(
  dataDir: string,
  realPath: string,
  chats: string | readonly (string | DeliverySource)[] | undefined | (() => readonly (string | DeliverySource)[]),
): "outside" | "allowed" | "refused" {
  const root = deliverablesRoot(dataDir);
  let rootReal: string;
  try {
    rootReal = existsSync(root) ? realpathSync(root) : resolve(root);
  } catch {
    rootReal = resolve(root);
  }
  const inside = (base: string) => {
    const rel = relative(base, realPath);
    return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) ? rel : undefined;
  };
  const rel = inside(rootReal) ?? inside(resolve(root));
  if (rel === undefined) return "outside";
  // Resolved only for a path under the root: every other path never pays for the lineage walk.
  const list = typeof chats === "function" ? chats() : typeof chats === "string" ? [chats] : (chats ?? []);
  // Each allowed chat's directory name, with the copy point a read-through chat is limited to.
  const allowed = new Map<string, number | undefined>();
  for (const entry of list) {
    const source = typeof entry === "string" ? { chatId: entry } : entry;
    if (typeof source?.chatId !== "string" || !source.chatId) continue;
    const segment = chatSegment(source.chatId);
    if (!allowed.has(segment)) allowed.set(segment, source.until);
    else {
      // Reached more than once: the widest window wins (no `until` is everything).
      const previous = allowed.get(segment);
      allowed.set(segment, previous === undefined || source.until === undefined ? undefined : Math.max(previous, source.until));
    }
  }
  if (!allowed.size) return "refused";
  const parts = rel.split(sep);
  if (parts.length !== 5) return "refused";
  const [key, chat, session, files, name] = parts;
  if (!OWNER_KEY.test(key) || !allowed.has(chat) || !SESSION_ID.test(session) || files !== "files" || !STORED_NAME.test(name)) return "refused";
  // Read through to a chat this one was copied from: only files delivered by the copy point, from its manifest.
  const until = allowed.get(chat);
  if (until !== undefined) {
    const root = inside(rootReal) !== undefined ? rootReal : resolve(deliverablesRoot(dataDir));
    try {
      // One descriptor for the size check and the read.
      const fd = openSync(join(root, key, chat, session, "manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
      let raw: string;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_MANIFEST_READ_BYTES) return "refused";
        raw = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const manifest = JSON.parse(raw) as {
        files?: { storedName?: unknown; deliveredAt?: unknown }[];
      };
      const file = (Array.isArray(manifest.files) ? manifest.files : []).find((f) => f?.storedName === name);
      if (!file || typeof file.deliveredAt !== "number" || file.deliveredAt > until) return "refused";
    } catch {
      return "refused";
    }
  }
  return "allowed";
}

export interface OutboxListing {
  name: string;
  size: number;
  sha256: string | null;
  mtimeMs: number;
}
/** What a sync needs of a driver host: the package's `RemoteDriver` outbox calls. */
export interface OutboxSource {
  listOutbox(signal?: AbortSignal): Promise<OutboxListing[]>;
  downloadOutboxFile(
    name: string,
    signal?: AbortSignal,
    options?: { expectedSha256?: string },
  ): Promise<{ name: string; size: number; sha256: string; data: Buffer }>;
}

export interface DeliveryContext extends DeliveryOwner {
  sessionId: string;
  chatId: string;
  mode: "managed" | "endpoint";
  source: OutboxSource;
}

export interface DeliveryLimits {
  fileBytes: number;
  sessionBytes: number;
  sessionFiles: number;
}

export interface SandboxDeliveriesOptions {
  dataDir: string;
  limits?: Partial<DeliveryLimits>;
  /** Live polling: starts at `min`, doubles while nothing changes, up to `max` (default 3s → 30s). */
  pollMs?: { min: number; max: number };
  /** At the end, how long files still being written (`sha256: null`) are waited for (default 5s). */
  settleMs?: number;
  /** How often the outbox is re-listed while settling (default 500ms). */
  settleIntervalMs?: number;
  /**
   * Every chat's deliverables together may use at most this much disk
   * (Settings → Sandbox desktop; default {@link DEFAULT_QUOTA_BYTES}). Past
   * it, new files are refused (`storage-full`) and reported; nothing already
   * delivered is ever deleted to make room. Deleting chats frees it.
   */
  quotaBytes?: () => number;
}
export const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;

interface StoredFile {
  name: string;
  storedName: string;
  size: number;
  sha256: string;
  mtimeMs: number;
  deliveredAt: number;
}
/** A session's manifest.json. Exported for its serialization tests. */
export interface Manifest {
  version: 1;
  sessionId: string;
  chatId: string;
  mode: "managed" | "endpoint";
  state: "live" | "complete" | "incomplete";
  startedAt: number;
  endedAt?: number;
  files: StoredFile[];
  refused: SandboxDeliveryRefusal[];
  /** Refusals dropped to keep the manifest bounded: a count, so the record stays fixed-size however many there were. */
  refusedOmitted?: number;
  problem?: string;
  lost?: "discarded" | "expired" | "gone" | "not-kept";
}

/** The chat was deleted mid-sync: stop, write nothing. */
class ChatDeletedError extends Error {
  readonly code = "chat_deleted";
}

/** The final copy did not account for every listed file. `message` says what is missing, in words. */
export class DeliveryIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryIncompleteError";
  }
}

/** What a session's sync ended with: for cu_stop and the logs. */
export interface DeliveryReport {
  sessionId: string;
  state: "live" | "complete" | "incomplete";
  files: SandboxDeliveredFile[];
  refused: SandboxDeliveryRefusal[];
  /** More files were refused than `refused` lists. */
  refusedOmitted?: number;
  problem?: string;
}

interface Live {
  context: DeliveryContext;
  dir: string;
  manifest: Manifest;
  /** A manifest exists on disk (one was read, or written). */
  persisted: boolean;
  /**
   * The names never delivered to this session: in endpoint mode, every name
   * the shared outbox listed when the session opened, whatever happens to it
   * afterwards (still being written, finished, changed, removed and
   * recreated). Undefined until a complete listing has been taken: until
   * then nothing at all is delivered. Managed mode: empty (a fresh container).
   */
  baseline?: Set<string>;
  /** Endpoint mode: the baseline was taken by a later pass, not at the start, and held something back. */
  lateBaseline: boolean;
  /** Endpoint mode: what kind of failure is keeping the baseline missing, as last logged. */
  baselineProblem?: "unlisted" | "at-cap";
  timer?: ReturnType<typeof setTimeout>;
  interval: number;
  running?: Promise<PassResult>;
  stopped: boolean;
  unsupported: boolean;
  ended?: Promise<DeliveryReport>;
}

interface PassResult {
  changed: boolean;
  /** Names listed but not delivered: still changing, a download that failed, a race. */
  missing: Map<string, string>;
  listed: number;
}

export class SandboxDeliveries {
  readonly root: string;
  readonly limits: DeliveryLimits;
  private readonly live = new Map<string, Live>();
  /** Sessions that ended recently, so cu_stop can report after the close it did not wait for. */
  private readonly ended = new Map<string, { at: number; report: Promise<DeliveryReport> }>();
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Chats deleted while this process runs: nothing more is ever written for them. */
  private readonly deletedChats = new Set<string>();
  /** Their directory names, for the disk guards (a path names the chat by segment). */
  private readonly deletedSegments = new Set<string>();
  /** A deleted chat's in-flight passes, which {@link deleteFiles} waits for before removing anything. */
  private readonly settling = new Map<string, Promise<unknown>>();
  /** Bytes every manifest under the root accounts for: scanned once, then kept exactly (adds on store, subtracts on delete). */
  private usedBytes?: number;
  private usageScan?: Promise<number>;
  /** Bytes of downloads in flight, reserved against the quota before they start. */
  private reservedBytes = 0;

  constructor(private readonly options: SandboxDeliveriesOptions) {
    this.root = deliverablesRoot(options.dataDir);
    this.limits = { ...SANDBOX_OUTBOX_LIMITS, ...options.limits };
  }

  /** The session's directory: owner key, chat, session. */
  sessionDir(context: Pick<DeliveryContext, "sessionId" | "chatId" | "workspaceId" | "folder">): string {
    if (!SESSION_ID.test(context.sessionId)) throw new Error("Invalid session id");
    return join(this.root, ownerKey(context), chatSegment(context.chatId), context.sessionId);
  }

  /**
   * Begin syncing a live session. Endpoint mode first records every name the
   * shared outbox already lists, and never delivers any of them to this
   * session. That keeps out the files earlier sessions and other chats left
   * there, but only by name: a file someone else's process saves under a name
   * first listed after the baseline (a lingering earlier session finishing
   * a hidden temp file and renaming it, say) cannot be told apart from this
   * session's own, and is delivered. Resolves once that baseline is taken
   * (bounded by `signal`); polling then runs in the background.
   *
   * Fails closed: if the listing fails or may be cut short (the host lists
   * at most {@link MAX_OUTBOX_ENTRIES} names), nothing is delivered and each
   * pass tries the baseline again. A baseline taken by a later pass holds
   * back whatever is there by then, and the session ends incomplete.
   */
  async start(context: DeliveryContext, signal?: AbortSignal): Promise<void> {
    if (this.live.has(context.sessionId)) return;
    const live = await this.attach(context, "live");
    if (context.mode === "endpoint") {
      try {
        this.takeBaseline(live, await context.source.listOutbox(signal ?? AbortSignal.timeout(5_000)), false);
      } catch (error) {
        live.unsupported = isUnsupported(error);
        if (live.unsupported) log.debug(`Session ${context.sessionId}: the driver host has no outbox; not syncing`);
        else this.baselineMissing(live, "unlisted", `the outbox could not be listed (${message(error)})`);
      }
    }
    if (!live.unsupported) this.schedule(live, this.pollMin());
  }

  /** Record a complete listing as the baseline. False (none recorded) if the listing may be cut short. */
  private takeBaseline(live: Live, entries: OutboxListing[], late: boolean): boolean {
    if (entries.length >= MAX_OUTBOX_ENTRIES) {
      this.baselineMissing(live, "at-cap", `the outbox lists ${entries.length} files, the most a driver host lists at once, so there may be more`);
      return false;
    }
    // Every listed name, valid or not, finished or not: none of them is this session's.
    live.baseline = new Set(entries.map((entry) => entry.name));
    live.lateBaseline = late && live.baseline.size > 0;
    if (live.baselineProblem) log.info(`Session ${live.context.sessionId}: the shared outbox was listed; syncing from now on`);
    delete live.baselineProblem;
    if (live.baseline.size)
      log.debug(`Session ${live.context.sessionId}: ${live.baseline.size} name(s) already in the shared outbox are never delivered to this session`);
    return true;
  }

  /** No baseline yet: say why (once per kind of failure, however its message varies), and deliver nothing. */
  private baselineMissing(live: Live, kind: NonNullable<Live["baselineProblem"]>, why: string) {
    if (live.baselineProblem !== kind)
      log.warn(`Session ${live.context.sessionId}: not syncing the shared outbox until it can be listed in full: ${why}; retrying`);
    live.baselineProblem = kind;
  }

  private pollMin() {
    return this.options.pollMs?.min ?? 3_000;
  }
  private pollMax() {
    return this.options.pollMs?.max ?? 30_000;
  }

  private async attach(context: DeliveryContext, state: "live" | "complete" | "incomplete"): Promise<Live> {
    const existing = this.live.get(context.sessionId);
    if (existing) return existing;
    const dir = this.sessionDir(context);
    const stored = await this.readManifest(dir, context);
    const manifest: Manifest = stored ?? {
      version: 1,
      sessionId: context.sessionId,
      chatId: context.chatId,
      mode: context.mode,
      state,
      startedAt: Date.now(),
      files: [],
      refused: [],
    };
    manifest.state = "live";
    delete manifest.endedAt;
    const live: Live = {
      context,
      dir,
      manifest,
      persisted: !!stored,
      // Endpoint: none until a complete listing (start, or a later pass) — nothing is delivered before it.
      baseline: context.mode === "endpoint" ? undefined : new Set(),
      lateBaseline: false,
      interval: this.pollMin(),
      stopped: false,
      unsupported: false,
    };
    this.live.set(context.sessionId, live);
    return live;
  }

  private schedule(live: Live, ms: number) {
    if (live.stopped) return;
    clearTimeout(live.timer);
    live.timer = setTimeout(() => {
      void this.runPass(live, AbortSignal.timeout(Math.max(30_000, ms))).then(
        (result) => {
          live.interval = result.changed || result.missing.size ? this.pollMin() : Math.min(this.pollMax(), live.interval * 2);
          this.schedule(live, live.interval);
        },
        (error) => {
          if (isUnsupported(error)) {
            live.unsupported = true;
            log.debug(`Session ${live.context.sessionId}: the driver host has no outbox; not syncing`);
            return;
          }
          log.debug(`Session ${live.context.sessionId}: outbox sync failed (${message(error)}); retrying`);
          live.interval = Math.min(this.pollMax(), live.interval * 2);
          this.schedule(live, live.interval);
        },
      );
    }, ms);
    live.timer.unref?.();
  }

  /** One pass at a time per session: a pass already running is joined, not doubled. */
  private runPass(live: Live, signal: AbortSignal): Promise<PassResult> {
    const previous = live.running;
    const next = (async () => {
      if (previous) await previous.catch(() => {});
      return this.pass(live, signal);
    })();
    live.running = next;
    return next.finally(() => {
      if (live.running === next) live.running = undefined;
    });
  }

  /** List, and fetch every finished file that is new or changed (and not in the baseline), within the limits. */
  private async pass(live: Live, signal: AbortSignal): Promise<PassResult> {
    if (this.deletedChats.has(live.context.chatId)) throw new ChatDeletedError();
    let entries: OutboxListing[];
    try {
      entries = await live.context.source.listOutbox(signal);
    } catch (error) {
      if (!live.baseline && !isUnsupported(error) && !signal.aborted)
        this.baselineMissing(live, "unlisted", `the outbox could not be listed (${message(error)})`);
      throw error;
    }
    // Fail closed: no complete baseline, nothing delivered (the caller retries).
    if (!live.baseline && !this.takeBaseline(live, entries, true)) throw new DeliveryIncompleteError(NO_BASELINE);
    const baseline = live.baseline!;
    const { manifest } = live;
    const missing = new Map<string, string>();
    let changed = false;
    const refuse = (entry: OutboxListing, reason: SandboxDeliveryRefusal["reason"]) => {
      // Stable: the same file stays refused for the reason it was first refused for.
      const at = manifest.refused.findIndex((r) => r.name === entry.name);
      const previous = at === -1 ? undefined : manifest.refused[at];
      if (previous && previous.size === entry.size) {
        // Seen again: move it to the newest end, so the cap below only ever drops names this listing no longer has.
        // (Order alone is not worth a write: the next change, or the final copy, records it.)
        if (at !== manifest.refused.length - 1) manifest.refused.push(...manifest.refused.splice(at, 1));
        return;
      }
      manifest.refused = manifest.refused.filter((r) => r.name !== entry.name);
      manifest.refused.push({ name: entry.name, size: entry.size, reason });
      // Bounded: the oldest go first (DS-04 / M-22). This listing's refusals all sit at the newest end, and
      // one listing has at most MAX_OUTBOX_ENTRIES names, so they always fit.
      if (manifest.refused.length > MAX_REFUSALS) omitRefusals(manifest, manifest.refused.length - MAX_REFUSALS);
      changed = true;
      log.info(`Session ${manifest.sessionId}: not delivering ${JSON.stringify(entry.name)} (${entry.size} bytes): ${reason}`);
    };
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!OUTBOX_NAME.test(entry.name) || !Number.isSafeInteger(entry.size) || entry.size < 0) continue;
      // Endpoint: a name the shared outbox already held when the session opened is never this session's,
      // even once it settles, changes, or is replaced: the listing cannot prove who wrote it.
      if (baseline.has(entry.name)) continue;
      if (entry.size > this.limits.fileBytes) {
        refuse(entry, "too-large");
        continue;
      }
      if (entry.sha256 === null || !SHA256.test(entry.sha256)) {
        missing.set(entry.name, "still being written");
        continue;
      }
      const latest = latestVersion(manifest, entry.name);
      if (latest?.sha256 === entry.sha256) continue;
      if (manifest.files.length >= this.limits.sessionFiles) {
        refuse(entry, "file-count");
        continue;
      }
      if (totalBytes(manifest) + entry.size > this.limits.sessionBytes) {
        refuse(entry, "session-total");
        continue;
      }
      // Reserved synchronously (no await between the check and the
      // reservation), so concurrent passes cannot each pass the check and
      // overrun the quota together; released on every way out below.
      await this.usageBytes();
      if (!this.reserve(entry.size)) {
        refuse(entry, "storage-full");
        continue;
      }
      let reservation = entry.size;
      try {
        let file;
        try {
          file = await live.context.source.downloadOutboxFile(entry.name, signal, { expectedSha256: entry.sha256 });
        } catch (error) {
          if (signal.aborted) throw error;
          if (isUnsupported(error)) throw error;
          missing.set(entry.name, (error as { code?: string }).code === "stale_frame" ? "still being written" : message(error));
          continue;
        }
        // The client checked the digest against the header and the listing; check what we write.
        const digest = createHash("sha256").update(file.data).digest("hex");
        if (digest !== entry.sha256 || file.data.length > this.limits.fileBytes) {
          missing.set(entry.name, "arrived with the wrong digest");
          continue;
        }
        if (totalBytes(manifest) + file.data.length > this.limits.sessionBytes) {
          refuse({ ...entry, size: file.data.length }, "session-total");
          continue;
        }
        // The listing's size is the host's word: reserve what actually arrived.
        this.release(reservation);
        reservation = 0;
        if (!this.reserve(file.data.length)) {
          refuse({ ...entry, size: file.data.length }, "storage-full");
          continue;
        }
        reservation = file.data.length;
        if (this.deletedChats.has(live.context.chatId)) throw new ChatDeletedError();
        const storedName = await this.store(live.dir, entry.name, file.data);
        // Deleted while it was being written: take back what was just published.
        if (this.deletedChats.has(live.context.chatId)) {
          await unlink(join(live.dir, "files", storedName)).catch(() => {});
          throw new ChatDeletedError();
        }
        // Stored: the reservation becomes usage.
        this.release(reservation);
        reservation = 0;
        this.addUsage(file.data.length);
        manifest.files.push({ name: entry.name, storedName, size: file.data.length, sha256: digest, mtimeMs: entry.mtimeMs, deliveredAt: Date.now() });
        manifest.refused = manifest.refused.filter((r) => r.name !== entry.name);
        changed = true;
        log.info(`Session ${manifest.sessionId}: delivered ${JSON.stringify(entry.name)} (${file.data.length} bytes) as ${JSON.stringify(storedName)}`);
      } finally {
        this.release(reservation);
      }
    }
    if (changed) {
      if (this.deletedChats.has(live.context.chatId)) throw new ChatDeletedError();
      await this.writeManifest(live.dir, manifest);
      live.persisted = true;
    }
    this.notify(manifest.sessionId);
    return { changed, missing, listed: entries.length };
  }

  /**
   * The final copy, when a session ends: stop polling, wait for a running
   * pass, copy what is left, give files still being written a short settle
   * window, then verify every listed file was delivered with its digest (or
   * refused by a limit, which is reported, not retried). Throws
   * {@link DeliveryIncompleteError} if any is missing; the manifest records
   * either outcome. Safe to call again (a retry): it resumes from the manifest.
   */
  async drain(context: DeliveryContext, signal: AbortSignal): Promise<DeliveryReport> {
    if (this.deletedChats.has(context.chatId)) {
      // Its chat is gone, and its deliverables with it: nothing to copy, nothing to keep.
      this.forgetSession(context.sessionId);
      return { sessionId: context.sessionId, state: "complete", files: [], refused: [] };
    }
    const live = await this.attach(context, "live");
    live.stopped = true;
    clearTimeout(live.timer);
    let resolveEnded!: (report: DeliveryReport) => void;
    const ended = new Promise<DeliveryReport>((r) => (resolveEnded = r));
    live.ended = ended;
    this.ended.set(context.sessionId, { at: Date.now(), report: ended });
    this.trimEnded();
    this.notify(context.sessionId);
    let failure: Error | undefined;
    try {
      if (live.running) await live.running.catch(() => {});
      const settleUntil = Date.now() + (this.options.settleMs ?? 5_000);
      let result: PassResult;
      for (;;) {
        result = await this.runPass(live, signal);
        const onlyWriting = [...result.missing.values()].every((why) => why === "still being written");
        if (!result.missing.size || !onlyWriting || Date.now() >= settleUntil) break;
        await delay(this.options.settleIntervalMs ?? 500, undefined, { signal });
      }
      const problems = [...(live.lateBaseline ? [LATE_BASELINE] : []), ...(result.missing.size ? [describeMissing(result.missing)] : [])];
      if (problems.length) failure = new DeliveryIncompleteError(problems.join("; "));
    } catch (error) {
      if (error instanceof ChatDeletedError) {
        this.live.delete(context.sessionId);
        const report: DeliveryReport = { sessionId: context.sessionId, state: "complete", files: [], refused: [] };
        resolveEnded(report);
        this.notify(context.sessionId);
        return report;
      }
      failure =
        error instanceof DeliveryIncompleteError
          ? error
          : new DeliveryIncompleteError(
              signal.aborted
                ? "the final copy timed out"
                : isUnsupported(error)
                  ? "the driver host does not serve an outbox"
                  : !live.baseline
                    ? NO_BASELINE
                    : `the outbox could not be read (${message(error)})`,
            );
      // A host with no outbox at all has nothing to lose.
      if (isUnsupported(error) && !signal.aborted) failure = undefined;
    }
    const { manifest } = live;
    manifest.state = failure ? "incomplete" : "complete";
    manifest.endedAt = Date.now();
    if (failure) manifest.problem = failure.message;
    else delete manifest.problem;
    try {
      // A session that never used its outbox leaves nothing on disk.
      if (!this.deletedChats.has(context.chatId) && (failure || live.persisted || manifest.files.length || manifest.refused.length))
        await this.writeManifest(live.dir, manifest);
    } catch (error) {
      log.warn(`Session ${manifest.sessionId}: could not record the final copy (${message(error)})`);
    }
    this.live.delete(context.sessionId);
    const report = this.reportOf(live.dir, manifest);
    resolveEnded(report);
    this.notify(manifest.sessionId);
    if (failure) {
      log.warn(`Session ${manifest.sessionId}: not every outbox file was delivered: ${failure.message}`);
      throw failure;
    }
    return report;
  }

  /** A kept container went away without a complete copy: record that in its manifest. */
  async markLost(
    context: Pick<DeliveryContext, "sessionId" | "chatId" | "workspaceId" | "folder">,
    lost: "discarded" | "expired" | "gone" | "not-kept",
  ): Promise<void> {
    const dir = this.sessionDir(context);
    const manifest = await this.readManifest(dir, context);
    if (!manifest || manifest.state === "complete" || this.deletedChats.has(context.chatId)) return;
    manifest.lost = lost;
    manifest.state = "incomplete";
    await this.writeManifest(dir, manifest).catch((error) => log.warn(`Session ${context.sessionId}: could not record the loss (${message(error)})`));
  }

  /** The current or last report of a session this process synced, waiting up to `timeoutMs` for its end. */
  async whenEnded(sessionId: string, timeoutMs: number): Promise<DeliveryReport | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (!this.ended.has(sessionId) && this.live.has(sessionId) && Date.now() < deadline) await this.waitForChange(sessionId, deadline - Date.now());
    const ended = this.ended.get(sessionId);
    if (!ended) return this.liveReport(sessionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolveTimeout) => (timer = setTimeout(() => resolveTimeout(undefined), Math.max(0, deadline - Date.now()))));
    try {
      return (await Promise.race([ended.report, timeout])) ?? this.liveReport(sessionId);
    } finally {
      clearTimeout(timer);
    }
  }
  private waitForChange(sessionId: string, ms: number): Promise<void> {
    return new Promise<void>((resolveWait) => {
      const set = this.waiters.get(sessionId) ?? new Set();
      this.waiters.set(sessionId, set);
      const done = () => {
        set.delete(done);
        if (!set.size) this.waiters.delete(sessionId);
        clearTimeout(timer);
        resolveWait();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      set.add(done);
    });
  }
  private liveReport(sessionId: string): DeliveryReport | undefined {
    const live = this.live.get(sessionId);
    return live ? this.reportOf(live.dir, live.manifest) : undefined;
  }
  private notify(sessionId: string) {
    for (const done of [...(this.waiters.get(sessionId) ?? [])]) done();
  }
  private trimEnded() {
    for (const [id, { at }] of this.ended) if (this.ended.size > 64 || Date.now() - at > 10 * 60_000) this.ended.delete(id);
  }

  /** Stop syncing a session and drop it, writing nothing more (its chat is gone). */
  forgetSession(sessionId: string): void {
    const live = this.live.get(sessionId);
    if (live) {
      live.stopped = true;
      clearTimeout(live.timer);
      this.live.delete(sessionId);
    }
    this.notify(sessionId);
  }

  /**
   * A chat was deleted. From now on nothing is written for it: its live
   * syncs stop, and any pass already running is waited for (a pass checks
   * after every write and takes back a file published after the deletion).
   * Then, unless `keepFiles` (a surviving chat still shows them:
   * sandbox-lineage.ts `sourcesKeptAlive`), its directory is removed under
   * every owner key.
   */
  async deleteForChat(chatId: string, options: { keepFiles?: boolean } = {}): Promise<void> {
    this.deletedChats.add(chatId);
    this.deletedSegments.add(chatSegment(chatId));
    const running: Promise<unknown>[] = [];
    for (const [sessionId, live] of this.live)
      if (live.context.chatId === chatId) {
        if (live.running) running.push(live.running.catch(() => {}));
        if (live.ended) running.push(live.ended.catch(() => {}));
        this.forgetSession(sessionId);
      }
    const settled = Promise.all(running);
    this.settling.set(chatId, settled);
    await settled;
    if (!options.keepFiles) await this.deleteFiles(chatId);
  }

  /** Whether a chat has a deliverables directory under any owner key. Disk only, synchronous. */
  hasFiles(chatId: string): boolean {
    const chat = chatSegment(chatId);
    try {
      return readdirSync(this.root).some((key) => OWNER_KEY.test(key) && existsSync(join(this.root, key, chat)));
    } catch {
      return false;
    }
  }

  /**
   * Record, on disk, that a chat was deleted while its files were kept (a
   * surviving chat still shows them): a `.deleted` file in its directory
   * under every owner key. It is what lets a later sweep remove them once
   * nothing shows them any more — by any path (a detach, a restart) — and
   * only ever for a chat known to be deleted. Synchronous, exclusive create,
   * never through a link.
   */
  markDeleted(chatId: string): void {
    const chat = chatSegment(chatId);
    let keys: string[];
    try {
      keys = readdirSync(this.root).filter((key) => OWNER_KEY.test(key));
    } catch {
      return;
    }
    for (const key of keys) {
      const dir = join(this.root, key, chat);
      if (!existsSync(dir)) continue;
      try {
        writeFileSync(join(dir, TOMBSTONE), `${JSON.stringify({ chatId, at: Date.now() })}\n`, { mode: 0o600, flag: "wx" }); // O_CREAT|O_EXCL: fails on anything already there, a link included
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") log.warn(`Could not record a deleted chat's kept deliverables: ${message(error)}`);
      }
    }
  }

  /** Chats deleted with their files kept ({@link markDeleted}), from disk. */
  async tombstoned(): Promise<string[]> {
    const out = new Set<string>();
    for (const key of await readdir(this.root).catch(() => [] as string[])) {
      if (!OWNER_KEY.test(key)) continue;
      for (const chat of await readdir(join(this.root, key)).catch(() => [] as string[]))
        try {
          const path = join(this.root, key, chat, TOMBSTONE);
          if (!(await lstat(path)).isFile()) continue;
          const { chatId } = JSON.parse(await readFile(path, "utf8")) as { chatId?: unknown };
          if (typeof chatId === "string" && chatSegment(chatId) === chat) out.add(chatId);
        } catch {
          /* No tombstone: a chat that may still exist, never swept. */
        }
    }
    return [...out];
  }

  /** Remove a chat's deliverables directory under every owner key. */
  async deleteFiles(chatId: string): Promise<void> {
    await this.settling.get(chatId);
    const chat = chatSegment(chatId);
    for (const key of await readdir(this.root).catch(() => [] as string[])) {
      if (!OWNER_KEY.test(key)) continue;
      const dir = join(this.root, key, chat);
      const bytes = await this.bytesIn(dir);
      try {
        await rm(dir, { recursive: true, force: true });
        if (this.usedBytes !== undefined) this.usedBytes = Math.max(0, this.usedBytes - bytes);
      } catch {
        // Partly removed: count again from disk next time.
        this.usedBytes = undefined;
        this.usageScan = undefined;
      }
    }
  }

  private quota(): number {
    return this.options.quotaBytes?.() ?? DEFAULT_QUOTA_BYTES;
  }
  /** Reserve bytes against the quota, synchronously. False (nothing reserved) if they do not fit. Needs {@link usageBytes} resolved first. */
  private reserve(bytes: number): boolean {
    if ((this.usedBytes ?? 0) + this.reservedBytes + bytes > this.quota()) return false;
    this.reservedBytes += bytes;
    return true;
  }
  private release(bytes: number) {
    this.reservedBytes = Math.max(0, this.reservedBytes - bytes);
  }
  private addUsage(bytes: number) {
    if (this.usedBytes !== undefined) this.usedBytes += bytes;
  }
  /** Bytes a chat directory's manifests account for. */
  private async bytesIn(chatDir: string): Promise<number> {
    let total = 0;
    for (const session of await readdir(chatDir).catch(() => [] as string[])) {
      if (!SESSION_ID.test(session)) continue;
      try {
        const value = JSON.parse(await readFile(join(chatDir, session, "manifest.json"), "utf8")) as { files?: { size?: unknown }[] };
        for (const file of Array.isArray(value.files) ? value.files : []) if (Number.isSafeInteger(file?.size)) total += Number(file.size);
      } catch {
        /* No manifest: nothing accounted. */
      }
    }
    return total;
  }
  /** Bytes all deliverables use, from their manifests (every version counts). Scanned once; every pass awaits that same scan. */
  async usageBytes(): Promise<number> {
    if (this.usedBytes !== undefined) return this.usedBytes;
    const scan = (this.usageScan ??= (async () => {
      let total = 0;
      for (const key of await readdir(this.root).catch(() => [] as string[])) {
        if (!OWNER_KEY.test(key)) continue;
        for (const chat of await readdir(join(this.root, key)).catch(() => [] as string[])) total += await this.bytesIn(join(this.root, key, chat));
      }
      return total;
    })());
    const total = await scan;
    if (this.usageScan === scan) {
      this.usedBytes ??= total;
      this.usageScan = undefined;
    }
    return this.usedBytes ?? total;
  }

  /** Whether this process is syncing a session now. */
  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /**
   * Every session's deliveries for one chat, newest first. The chat's
   * directory is looked up under its current owner key first and then under
   * any other (a chat that gained a workspace record after its session).
   */
  async forChat(chatId: string, owner: DeliveryOwner): Promise<SandboxSessionDeliveries[]> {
    const chat = chatSegment(chatId);
    const keys = new Set<string>([ownerKey(owner)]);
    for (const key of await readdir(this.root).catch(() => [] as string[])) if (OWNER_KEY.test(key)) keys.add(key);
    const sessions: SandboxSessionDeliveries[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const chatDir = join(this.root, key, chat);
      for (const session of await readdir(chatDir).catch(() => [] as string[])) {
        if (!SESSION_ID.test(session) || seen.has(session)) continue;
        const dir = join(chatDir, session);
        const live = this.live.get(session);
        const manifest = live && live.dir === dir ? live.manifest : await this.readManifest(dir, { sessionId: session, chatId });
        if (!manifest) continue;
        seen.add(session);
        const report = this.reportOf(dir, manifest);
        // "live" on disk but not syncing here: the daemon that synced it stopped before its final copy.
        const stale = report.state === "live" && !(live && live.dir === dir);
        sessions.push({
          sessionId: session,
          mode: manifest.mode,
          state: stale ? "incomplete" : report.state,
          ...(stale && !manifest.problem ? { problem: "Callboard stopped before the final copy" } : {}),
          startedAt: manifest.startedAt,
          ...(manifest.endedAt ? { endedAt: manifest.endedAt } : {}),
          files: report.files,
          refused: report.refused,
          ...(report.refusedOmitted ? { refusedOmitted: report.refusedOmitted } : {}),
          ...(manifest.problem ? { problem: manifest.problem } : {}),
          ...(manifest.lost ? { lost: manifest.lost } : {}),
        });
      }
    }
    return sessions.sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * What a chat shows: its own sessions, and the files of the chats its
   * history was copied from (`sources`, sandbox-lineage.ts) delivered by
   * the time it was copied. Another chat's refusals and problems are its
   * own, and stay there.
   */
  async forSources(sources: readonly DeliverySource[], owner: DeliveryOwner): Promise<SandboxSessionDeliveries[]> {
    const [self, ...others] = sources;
    const sessions = self ? await this.forChat(self.chatId, owner) : [];
    const seen = new Set(sessions.map((s) => s.sessionId));
    for (const source of others)
      for (const session of await this.forChat(source.chatId, owner)) {
        if (seen.has(session.sessionId)) continue;
        const files = session.files.filter((file) => source.until === undefined || file.deliveredAt <= source.until);
        if (!files.length) continue;
        seen.add(session.sessionId);
        // Another chat's refusals (listed or only counted) stay with it.
        const { refusedOmitted: _omitted, ...rest } = session;
        sessions.push({
          ...rest,
          state: session.state === "live" ? "incomplete" : session.state,
          files,
          refused: [],
          fromChatId: source.chatId,
        } as SandboxSessionDeliveries);
      }
    return sessions.sort((a, b) => b.startedAt - a.startedAt);
  }

  private reportOf(dir: string, manifest: Manifest): DeliveryReport {
    return {
      sessionId: manifest.sessionId,
      state: manifest.state,
      files: manifest.files.map((file) => {
        const path = join(dir, "files", file.storedName);
        const media = mediaTypeForPath(file.storedName);
        return {
          sessionId: manifest.sessionId,
          name: file.name,
          storedName: file.storedName,
          path,
          size: file.size,
          sha256: file.sha256,
          deliveredAt: file.deliveredAt,
          mediaType: media && media.category !== "captions" ? media.category : "file",
          mimeType: media && media.category !== "captions" ? media.mime : descriptiveMimeForPath(file.storedName),
        };
      }),
      refused: manifest.refused.map((r) => ({ ...r })),
      ...(manifest.refusedOmitted ? { refusedOmitted: manifest.refusedOmitted } : {}),
      ...(manifest.problem ? { problem: manifest.problem } : {}),
    };
  }

  /** Stop every live sync (daemon shutdown); a drain still running finishes on its own. */
  dispose(): void {
    for (const live of this.live.values()) {
      live.stopped = true;
      clearTimeout(live.timer);
    }
  }

  // ── disk ────────────────────────────────────────────────────────────────

  /** Make `dir` (under the root) and every directory above it, each a real 0700 directory owned by us. */
  private async ensureDir(dir: string): Promise<void> {
    const rel = relative(this.root, dir);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Refusing a directory outside the deliverables root");
    this.refuseDeleted(rel);
    let current = this.root;
    await mkdir(this.options.dataDir, { recursive: true, mode: 0o700 });
    for (const part of ["", ...(rel ? rel.split(sep) : [])]) {
      current = part ? join(current, part) : current;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== process.getuid()))
        throw new Error(`Refusing ${current}: not a directory of ours`);
      if ((stat.mode & 0o777) !== 0o700) await chmod(current, 0o700);
    }
  }

  /** Write `data` as a new file named `name` (or its next free version) in `<dir>/files`. Returns the stored name. */
  private async store(dir: string, name: string, data: Buffer): Promise<string> {
    if (!OUTBOX_NAME.test(name)) throw new Error("Invalid outbox name");
    const files = join(dir, "files");
    await this.ensureDir(files);
    const temp = join(files, `.incoming-${randomUUID()}`);
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let n = 1; n <= MAX_VERSIONS; n++) {
        const candidate = n === 1 ? name : versionName(name, n);
        const target = join(files, candidate);
        try {
          await link(temp, target);
          return candidate;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST") continue;
          if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "ENOSYS") throw error;
          // A filesystem without hard links: only this process writes here, so check, then rename.
          if (
            await lstat(target).then(
              () => true,
              () => false,
            )
          )
            continue;
          await rename(temp, target);
          return candidate;
        }
      }
      throw new Error(`Too many versions of ${name}`);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  /** A path under the root (relative) whose chat was deleted: never (re)created or written. */
  private refuseDeleted(rel: string) {
    const chat = rel.split(sep)[1];
    if (chat && this.deletedSegments.has(chat)) throw new ChatDeletedError();
  }

  private async writeManifest(dir: string, manifest: Manifest): Promise<void> {
    if (this.deletedChats.has(manifest.chatId)) throw new ChatDeletedError();
    await this.ensureDir(dir);
    const temp = join(dir, `.manifest-${randomUUID()}`);
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(serializeManifest(manifest));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, join(dir, "manifest.json"));
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  private async readManifest(dir: string, expected: { sessionId: string; chatId: string }): Promise<Manifest | undefined> {
    let raw: string;
    try {
      const path = join(dir, "manifest.json");
      const stat = await lstat(path);
      if (!stat.isFile()) return undefined;
      if (stat.size > MAX_MANIFEST_READ_BYTES) {
        log.warn(`${path} is ${stat.size} bytes, more than a manifest can be; not read`);
        return undefined;
      }
      raw = await readFile(path, "utf8");
    } catch {
      return undefined;
    }
    return parseManifest(raw, expected);
  }
}

/** A manifest from disk, or undefined if it is not one of ours for this session. Every stored name is re-checked. */
function parseManifest(raw: string, expected: { sessionId: string; chatId: string }): Manifest | undefined {
  let value: Partial<Manifest>;
  try {
    value = JSON.parse(raw) as Partial<Manifest>;
  } catch {
    return undefined;
  }
  if (!value || value.version !== 1 || value.sessionId !== expected.sessionId || value.chatId !== expected.chatId) return undefined;
  const files = (Array.isArray(value.files) ? value.files : []).filter(
    (f): f is StoredFile =>
      !!f &&
      typeof f.name === "string" &&
      OUTBOX_NAME.test(f.name) &&
      typeof f.storedName === "string" &&
      STORED_NAME.test(f.storedName) &&
      Number.isSafeInteger(f.size) &&
      typeof f.sha256 === "string" &&
      SHA256.test(f.sha256),
  );
  const refused = (Array.isArray(value.refused) ? value.refused : [])
    .filter(
      (r): r is SandboxDeliveryRefusal =>
        !!r &&
        typeof r.name === "string" &&
        OUTBOX_NAME.test(r.name) &&
        Number.isSafeInteger(r.size) &&
        ["too-large", "session-total", "file-count", "storage-full"].includes(r.reason),
    )
    // Only the fields a refusal has, whatever else an older or edited manifest put there.
    .map((r) => ({ name: r.name, size: r.size, reason: r.reason }));
  const omitted = Number.isSafeInteger(value.refusedOmitted) && Number(value.refusedOmitted) > 0 ? Number(value.refusedOmitted) : 0;
  return {
    version: 1,
    sessionId: expected.sessionId,
    chatId: expected.chatId,
    mode: value.mode === "endpoint" ? "endpoint" : "managed",
    state: value.state === "complete" || value.state === "incomplete" ? value.state : "live",
    startedAt: Number.isFinite(value.startedAt) ? Number(value.startedAt) : 0,
    ...(Number.isFinite(value.endedAt) ? { endedAt: Number(value.endedAt) } : {}),
    files: files.map((f) => ({ ...f, mtimeMs: Number.isFinite(f.mtimeMs) ? f.mtimeMs : 0, deliveredAt: Number.isFinite(f.deliveredAt) ? f.deliveredAt : 0 })),
    // A manifest written before refusals were bounded keeps only its newest; the rest are counted.
    refused: refused.slice(-MAX_REFUSALS),
    ...(omitted + Math.max(0, refused.length - MAX_REFUSALS) ? { refusedOmitted: omitted + Math.max(0, refused.length - MAX_REFUSALS) } : {}),
    ...(typeof value.problem === "string" ? { problem: value.problem.slice(0, 500) } : {}),
    ...(value.lost === "discarded" || value.lost === "expired" || value.lost === "gone" || value.lost === "not-kept" ? { lost: value.lost } : {}),
  };
}

/** Drop the `count` oldest refusals, counting them instead. */
function omitRefusals(manifest: Manifest, count: number): void {
  if (count <= 0) return;
  const dropped = manifest.refused.splice(0, count).length;
  manifest.refusedOmitted = Math.min(Number.MAX_SAFE_INTEGER, (manifest.refusedOmitted ?? 0) + dropped);
}

/**
 * A manifest as written: compact JSON, at most {@link MAX_MANIFEST_BYTES}.
 * Past that, the oldest refusals go (counted) until it fits; file records are
 * never dropped. Trims `manifest` itself, so what is kept in memory is what
 * is on disk.
 */
export function serializeManifest(manifest: Manifest): string {
  let text = `${JSON.stringify(manifest)}\n`;
  while (Buffer.byteLength(text) > MAX_MANIFEST_BYTES && manifest.refused.length) {
    // Drop about as many as the excess takes, at their average size, at least one.
    const over = Buffer.byteLength(text) - MAX_MANIFEST_BYTES;
    const each = Buffer.byteLength(JSON.stringify(manifest.refused)) / manifest.refused.length;
    omitRefusals(manifest, Math.min(manifest.refused.length, Math.max(1, Math.ceil(over / each))));
    text = `${JSON.stringify(manifest)}\n`;
  }
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES)
    log.warn(`Session ${manifest.sessionId}: its manifest's ${manifest.files.length} file records alone take ${Buffer.byteLength(text)} bytes`);
  return text;
}
export const MANIFEST_LIMITS = Object.freeze({ bytes: MAX_MANIFEST_BYTES, readBytes: MAX_MANIFEST_READ_BYTES, refusals: MAX_REFUSALS });

/** `report.pdf` → `report (2).pdf`; `archive.tar.gz` → `archive (2).tar.gz`; `README` → `README (2)`. */
export function versionName(name: string, n: number): string {
  const dot = name.indexOf(".", 1);
  return dot === -1 ? `${name} (${n})` : `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}

function latestVersion(manifest: Manifest, name: string): StoredFile | undefined {
  for (let i = manifest.files.length - 1; i >= 0; i--) if (manifest.files[i].name === name) return manifest.files[i];
  return undefined;
}
const totalBytes = (manifest: Manifest) => manifest.files.reduce((sum, file) => sum + file.size, 0);

function describeMissing(missing: Map<string, string>): string {
  const names = [...missing.keys()];
  const writing = names.filter((name) => missing.get(name) === "still being written");
  const failed = names.filter((name) => missing.get(name) !== "still being written");
  const parts: string[] = [];
  const count = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  if (writing.length) parts.push(`${count(writing.length)} still being written`);
  if (failed.length) parts.push(`${count(failed.length)} could not be copied (${missing.get(failed[0])})`);
  return parts.join("; ");
}

const isUnsupported = (error: unknown) => (error as { code?: string } | undefined)?.code === "unsupported";
const message = (error: unknown) => (error instanceof Error ? error.message : "unknown error");
