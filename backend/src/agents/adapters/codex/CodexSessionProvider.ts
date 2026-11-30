/**
 * Codex session provider — concrete {@link SessionProvider} backed by the Codex
 * CLI's on-disk "rollout" logs.
 *
 * Layout (spike §5):
 *
 *     $CODEX_HOME/sessions/YYYY/MM/DD/
 *       rollout-<ISO-with-dashes>-<thread_id>.jsonl   # one JSONL per thread
 *
 * One rollout file == one thread; a resumed turn appends to the same file. The
 * trailing UUID in the filename is the `thread_id`, which callboard uses as the
 * session id (it equals the id from `thread.started` / passed to `resumeThread`).
 * Discovery walks the dated dir tree and parses the trailing UUID — it does NOT
 * assume a flat `sessions/*.jsonl` layout.
 *
 * Native subagents have their own rollouts, linked by verified session metadata.
 * Discovery returns direct children; transcripts are never inlined into parents.
 *
 * `$CODEX_HOME` resolution lives in {@link resolveCodexHome}, shared with the
 * write side so the read/write paths never diverge.
 *
 * @see plans/codex-adapter-job.md (Step 9 session-provider)
 * @see plans/codex-spike-findings.md §5 (rollout format)
 */
import { mkdirSync, opendirSync, lstatSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { lstat as lstatAsync, opendir as opendirAsync, stat as statAsync } from "node:fs/promises";
import { join } from "node:path";
import type { ParsedMessage } from "shared/types/index.js";
import { attachmentPreviewText } from "shared/types/index.js";
import type { HandoffTurn } from "../../handoff.js";
import type {
  DiscoverResult,
  ResolvedSession,
  SessionProvider,
  SessionSearchFilters,
  SessionSearchResponse,
  SubagentFile,
} from "../../ports/SessionProvider.js";
import { createLogger } from "../../../utils/logger.js";
import { createYielder, DEFAULT_SCAN_LIMITS, mapLimit, ScanBudget, SingleFlight } from "../../../utils/discovery-scan.js";
import { bundledPackageVersion } from "../../../utils/package-version.js";
import { isIgnoredProjectFolder } from "../../../utils/paths.js";
import { CONTENT_SEARCH_MAX_FILE_BYTES } from "../../../utils/content-search-budget.js";
import {
  EXPECTED_CODEX_CLI_VERSION,
  extractThreadIdFromFilename,
  parseCodexRollout,
  readCodexSessionMeta,
  readFirstUserPrompt,
  deriveCodexSearchText,
  resolveCodexSessionsRoot,
} from "./sessionParser.js";

const log = createLogger("codex-session-provider");

/** A rollout file discovered by walking the dated tree. */
interface RolloutEntry {
  threadId: string;
  filePath: string;
  stat: Stats;
}

/**
 * A thread id is a canonical UUID. Validate the shape before using a session id
 * to match files — defends the delete/resolve paths against a corrupted chat
 * record pairing `provider: "codex"` with a hostile id (the provider never
 * constructs a path FROM the id — it only suffix-matches discovered filenames —
 * but rejecting junk early keeps the surface tight).
 */
const THREAD_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function isValidThreadId(sessionId: string): boolean {
  return typeof sessionId === "string" && THREAD_ID_RE.test(sessionId);
}

let warnedSdkDrift = false;

/**
 * Memo for {@link CodexSessionProvider.listRollouts}.
 *
 * Every session lookup walks the whole dated tree — `resolveSession` is a
 * find over the listing — and a single request repeats that lookup several
 * times: the chat list calls `findChat` once per legacy row (8,400 of 9,000
 * records on a real device carry no `provider`, so each one asks every
 * provider), and one POST /message re-validates native ownership before and
 * after each awaited preflight. The tree is append-only and never pruned, so
 * each walk is a few milliseconds that grows for as long as Codex is used.
 *
 * The memo is validated by the **directory** mtimes of the tree (the root and
 * every `YYYY/MM/DD` level), which change exactly when a rollout is created,
 * removed or renamed and cost one `stat` per directory — ~20 stats against
 * ~400 file stats. That answers "is the set of files the same?" precisely, and
 * the per-file `stat` a lookup does afterwards (`resolveSession` callers
 * `statSync` the path; `readCodexSessionMeta` keys its own memo on the file's
 * stat) covers a file changing under a still-valid listing.
 *
 * Two things a directory mtime does not tell:
 *
 *  - **A file appended to.** The listing carries each file's stat for sort
 *    order and `updatedAt`, and an append changes neither the directory nor
 *    the set. {@link ROLLOUT_LISTING_TTL_MS} bounds how stale that ordering
 *    can be.
 *  - **A write in the same timestamp tick as the walk.** Directory mtimes come
 *    from the kernel's coarse clock (a jiffy — up to 10 ms) and are then stored
 *    at the filesystem's granularity, which is one whole second on ext4 with
 *    128-byte inodes, ext3 and HFS+. A file created right after the walk but
 *    inside the same tick leaves the mtime as the walk saw it. A listing is
 *    therefore only memoized once every directory's mtime is more than a
 *    second older than the walk ({@link ROLLOUT_LISTING_SETTLE_MS}); during a
 *    burst of rollout creation the walk simply runs each time, which is
 *    correct and no slower than before. In the steady state — no rollout
 *    created in the last second — the memo is what answers.
 */
interface RolloutListingMemo {
  root: string;
  walkedAt: number;
  directories: Map<string, bigint>;
  entries: RolloutEntry[];
}
const ROLLOUT_LISTING_TTL_MS = 2000;
const ROLLOUT_LISTING_SETTLE_MS = 1100;
let rolloutListing: RolloutListingMemo | null = null;

/** Drop the memoized rollout listing. Test seam — production never needs it. */
export function clearCodexRolloutListingCache(): void {
  rolloutListing = null;
}

function rolloutListingIsCurrent(memo: RolloutListingMemo, root: string, now: number): boolean {
  if (memo.root !== root || now - memo.walkedAt > ROLLOUT_LISTING_TTL_MS || now < memo.walkedAt) return false;
  for (const [dir, mtimeNs] of memo.directories) {
    try {
      if (statSync(dir, { bigint: true }).mtimeNs !== mtimeNs) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * The async twin of `CodexSessionProvider.listRollouts`, for discovery.
 *
 * `listRollouts` is synchronous because `resolveSession`, ownership evidence
 * and native-lineage discovery are, and on a memo hit it is ~20 `stat`s. A
 * cold walk is not: a directory read and an `lstat` per rollout, on the event
 * loop, on every chat-list request whose memo had expired. Discovery uses this
 * instead — same tree, same filters, same entry cap, same memo (which it also
 * fills, so the sync callers that follow hit it) — with async fs, bounded
 * concurrency, a time budget on top of the entry cap, and one walk shared by
 * concurrent callers.
 */
const rolloutWalkFlight = new SingleFlight<{ entries: RolloutEntry[]; incomplete: string | null }>();
/** The sync walk's entry cap, kept for the async one so both list the same subset. */
const ROLLOUT_MAX_ENTRIES = 20_000;
let rolloutWalks = 0;

/** Async walks started since the process began. Test seam. */
export function codexRolloutWalkCount(): number {
  return rolloutWalks;
}

async function rolloutListingIsCurrentAsync(memo: RolloutListingMemo, root: string, now: number): Promise<boolean> {
  if (memo.root !== root || now - memo.walkedAt > ROLLOUT_LISTING_TTL_MS || now < memo.walkedAt) return false;
  let changed = false;
  await mapLimit(
    [...memo.directories],
    32,
    async ([dir, mtimeNs]) => {
      try {
        if ((await statAsync(dir, { bigint: true })).mtimeNs !== mtimeNs) changed = true;
      } catch {
        changed = true;
      }
    },
    () => changed,
  );
  return !changed;
}

function listRolloutsAsync(maxMs: number): Promise<{ entries: RolloutEntry[]; incomplete: string | null }> {
  const root = resolveCodexSessionsRoot();
  return rolloutWalkFlight.run(JSON.stringify([root, maxMs]), async () => {
    const memo = rolloutListing;
    if (memo && (await rolloutListingIsCurrentAsync(memo, root, Date.now()))) return { entries: memo.entries, incomplete: null };
    rolloutWalks++;
    const now = Date.now();
    const budget = new ScanBudget({ maxEntries: ROLLOUT_MAX_ENTRIES, maxMs });
    let problem: string | null = null;
    const directories = new Map<string, bigint>();
    try {
      directories.set(root, (await lstatAsync(root, { bigint: true })).mtimeNs);
    } catch (error) {
      return { entries: [], incomplete: (error as NodeJS.ErrnoException).code === "ENOENT" ? null : `could not read the sessions root` };
    }

    const readNames = async (dir: string): Promise<string[]> => {
      const names: string[] = [];
      try {
        const handle = await opendirAsync(dir, { bufferSize: 32 });
        try {
          for (;;) {
            const entry = await handle.read();
            if (!entry) return names;
            if (!budget.take()) return names;
            names.push(entry.name);
          }
        } finally {
          await handle.close().catch(() => {
            problem ??= "a directory could not be closed";
          });
        }
      } catch {
        problem ??= "a directory could not be read";
        return names;
      }
    };
    const isDir = async (path: string): Promise<boolean> => {
      try {
        const st = await lstatAsync(path, { bigint: true });
        if (st.isSymbolicLink()) problem ??= "a dated directory is a symlink";
        if (st.isDirectory()) directories.set(path, st.mtimeNs);
        return st.isDirectory();
      } catch {
        problem ??= "a dated directory could not be read";
        return false;
      }
    };
    /** One dated level: the children of `parents` named by `pattern` that are real directories. Newest first, so a cut-short walk keeps the recent end. */
    const level = async (parents: string[], pattern: RegExp): Promise<string[]> => {
      const children = await mapLimit(parents, 16, async (parent) =>
        (await readNames(parent))
          .filter((name) => pattern.test(name))
          .sort()
          .reverse()
          .map((name) => join(parent, name)),
      );
      const paths = children.flat().filter((p): p is string => typeof p === "string");
      const ok = await mapLimit(paths, 32, isDir);
      return paths.filter((_, i) => ok[i]);
    };

    const days = await level(await level(await level([root], /^\d{4}$/), /^\d{2}$/), /^\d{2}$/);
    const perDay = await mapLimit(
      days,
      16,
      async (dPath) => {
        const files = (await readNames(dPath)).flatMap((file) => {
          const threadId = extractThreadIdFromFilename(file);
          return threadId ? [{ threadId, filePath: join(dPath, file) }] : [];
        });
        const stats = await mapLimit(files, 16, async ({ threadId, filePath }): Promise<RolloutEntry | undefined> => {
          let stat: Stats;
          try {
            stat = await lstatAsync(filePath);
          } catch {
            problem ??= "a rollout could not be read";
            return undefined;
          }
          if (!stat.isFile()) {
            problem ??= "a rollout is not a regular file";
            return undefined;
          }
          return { threadId, filePath, stat };
        });
        return stats.filter((e): e is RolloutEntry => e !== undefined);
      },
      () => budget.exhausted,
    );
    const entries = perDay.flatMap((d) => d ?? []);
    entries.sort((a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime() || a.threadId.localeCompare(b.threadId) || a.filePath.localeCompare(b.filePath));

    const incomplete = budget.reason ?? problem;
    // Same memo rule as the sync walk: only a complete walk of a settled tree.
    const settled = [...directories.values()].every((mtimeNs) => now - Number(mtimeNs / 1_000_000n) > ROLLOUT_LISTING_SETTLE_MS);
    if (!incomplete && settled) rolloutListing = { root, walkedAt: now, directories, entries };
    return { entries, incomplete };
  });
}

/**
 * Test seam: forget that the drift check has run, so the next construction
 * performs it again.
 *
 * The latch is process-wide and the check fires from a constructor, so without
 * this a suite can only ever observe the *first* provider built in the process —
 * which is how a check that never fired went unnoticed for four phases. Only
 * tests call it.
 */
export function resetCodexSdkDriftWarning(): void {
  warnedSdkDrift = false;
}

export class CodexSessionProvider implements SessionProvider {
  readonly kind = "codex" as const;
  discoveryIncomplete = false;
  /** Wall-clock budget for an async discovery walk (the entry cap is {@link ROLLOUT_MAX_ENTRIES}). */
  private readonly scanMaxMs: number;
  /**
   * Set by {@link nativeDiscoveryEvidence}: the last pass ran out of metadata
   * budget before reading every rollout, so its result is the newest subset
   * of the corpus, not the corpus. Header bytes on a real device (~75 MB)
   * exceed the 16 MB cold budget several times over; each pass memoizes what
   * it read, so a few passes — or the sidebar's unbudgeted walk — complete it.
   */
  nativeDiscoveryIncomplete = false;
  /** Rejected identity evidence is unknown classification, never an ordinary root. */
  nativeDiscoveryWarnings: string[] = [];
  nativeDiscoveryRejectedSessions = new Set<string>();
  nativeDiscoveryDeferredSessions = new Set<string>();

  ownershipEvidence() {
    // Release evidence gates a directory removal; it reads the tree as it is now.
    const entries = this.listRollouts({ fresh: true });
    return { complete: !this.discoveryIncomplete, sessions: entries.map((entry) => ({ ...entry, meta: readCodexSessionMeta(entry.filePath) })) };
  }

  /** Verified metadata-only corpus. One bounded walk, no previews or lifecycle replay.
   * Duplicate thread files are ambiguous: neither version supplies lineage.
   */
  nativeDiscoveryEvidence() {
    const entries = this.listRollouts();
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.threadId, (counts.get(entry.threadId) ?? 0) + 1);
    const budget = { remainingBytes: 16 * 1024 * 1024, exhausted: 0 };
    const rejected = new Map<string, string>();
    const deferred = new Set<string>();
    const evidence = entries.flatMap((entry) => {
      if (counts.get(entry.threadId) !== 1) {
        rejected.set(entry.threadId, `Ambiguous native rollout identity: ${entry.threadId}`);
        return [];
      }
      const exhaustedBefore = budget.exhausted;
      const meta = readCodexSessionMeta(entry.filePath, budget);
      if (budget.exhausted > exhaustedBefore) {
        deferred.add(entry.threadId);
        return []; // A retryable budget miss is not evidence of a bad identity.
      }
      if (!meta || meta.id !== entry.threadId) {
        rejected.set(entry.threadId, `Unverified native rollout identity: ${entry.threadId}`);
        return [];
      }
      if (isIgnoredProjectFolder(meta.cwd ?? "")) return [];
      return [{ ...entry, meta }];
    });
    const ambiguous = [...rejected.values()].filter((reason) => reason.startsWith("Ambiguous")).length;
    const unverified = rejected.size - ambiguous;
    this.nativeDiscoveryWarnings = [
      ...(ambiguous ? [`Ambiguous native rollout identities omitted: ${ambiguous}`] : []),
      ...(unverified ? [`Unverified native rollout identities omitted: ${unverified}`] : []),
    ];
    this.nativeDiscoveryRejectedSessions = new Set(rejected.keys());
    this.nativeDiscoveryDeferredSessions = deferred;
    this.nativeDiscoveryIncomplete = budget.exhausted > 0;
    if (budget.exhausted > 0)
      log.debug(`Native discovery read ${entries.length - budget.exhausted} of ${entries.length} rollouts before its metadata budget ran out.`);
    return evidence;
  }

  constructor(opts: { scanMaxMs?: number } = {}) {
    this.scanMaxMs = opts.scanMaxMs ?? DEFAULT_SCAN_LIMITS.maxMs;
    this.checkSdkVersionOnce();
  }

  /**
   * On boot, warn once if the installed `@openai/codex-sdk` differs from the
   * version this adapter targets (spike §1). The rollout format is undocumented
   * and version-dependent (spike risk #4) — a loud version mismatch makes a
   * future parse regression diagnosable instead of silent.
   *
   * ## This check did not work, on any machine, ever
   *
   * It read the version with `require("@openai/codex-sdk/package.json")`. That
   * package ships an `exports` map with no `"./package.json"` entry, so the
   * require throws `ERR_PACKAGE_PATH_NOT_EXPORTED` — **every** boot, straight
   * into the bare `catch` below, which was written for "SDK not resolvable
   * (tests / partial install)" and swallowed it as if that were what happened.
   * The warning it exists to emit had therefore never fired and could not.
   * Confirmed by execution across two independent sessions before it was
   * replaced.
   *
   * It was not, however, the *only* drift check, and an earlier version of this
   * comment said it was. {@link checkCliVersion} in `sessionParser.ts` compares
   * the same constant against each rollout's recorded
   * `session_meta.cli_version` and has always been live — real rollouts carry
   * the field. It is arguably the better-aimed of the two, since it tests the
   * file actually being decoded rather than the binary that might have written
   * one. This check's distinct value is that it speaks at boot, before any
   * mismatched rollout has been read.
   *
   * {@link bundledPackageVersion} resolves the manifest through
   * `require.resolve.paths()` instead, which does not consult the `exports` map
   * and works against the installed tree. Its `undefined` return now means what
   * this `catch` was documented to mean, so there is a real skip and a real
   * check rather than one branch pretending to be both.
   *
   * The status card carries the same drift as a rendered row
   * (`EngineStatus.drift`) — a boot log nobody is watching is not where you
   * learn that your transcripts may be rendering short.
   */
  private checkSdkVersionOnce(): void {
    if (warnedSdkDrift) return;
    warnedSdkDrift = true;
    const version = bundledPackageVersion("@openai/codex-sdk");
    if (!version) {
      log.debug("Could not read @openai/codex-sdk's version — skipping the rollout-format drift check.");
      return;
    }
    if (version !== EXPECTED_CODEX_CLI_VERSION) {
      log.warn(
        `@openai/codex-sdk@${version} differs from the version this provider targets ` +
          `(${EXPECTED_CODEX_CLI_VERSION}); session rollout format may have drifted.`,
      );
    }
  }

  // ── Tree walk ───────────────────────────────────────────────────────

  /**
   * Walk `$CODEX_HOME/sessions/YYYY/MM/DD` and return every rollout file with
   * its parsed thread id and stat. Tolerates a missing root, stray non-numeric
   * dirs, and unreadable files (each is skipped rather than throwing). Sorted
   * by mtime DESC so discovery/search get newest-first for free.
   */
  private listRollouts(opts: { fresh?: boolean } = {}): RolloutEntry[] {
    this.discoveryIncomplete = false;
    const root = resolveCodexSessionsRoot();
    const now = Date.now();
    if (!opts.fresh && rolloutListing && rolloutListingIsCurrent(rolloutListing, root, now)) return rolloutListing.entries;
    rolloutListing = null;
    /** Every directory the walk descended into, with the mtime it had — the memo's validation key. */
    const directories = new Map<string, bigint>();
    try {
      directories.set(root, lstatSync(root, { bigint: true }).mtimeNs);
    } catch (error) {
      this.discoveryIncomplete = (error as NodeJS.ErrnoException).code !== "ENOENT";
      return [];
    }
    const entries: RolloutEntry[] = [];

    // Three fixed levels of date dirs (YYYY/MM/DD), then files. Walking by
    // depth (rather than a recursive glob) keeps us robust to unrelated files
    // a user might drop under sessions/ and avoids descending arbitrarily deep.
    let remainingEntries = ROLLOUT_MAX_ENTRIES;
    const safeReaddir = (dir: string): string[] => {
      const names: string[] = [];
      if (remainingEntries <= 0) {
        this.discoveryIncomplete = true;
        return names;
      }
      let handle;
      try {
        handle = opendirSync(dir, { bufferSize: 32 });
        while (remainingEntries > 0) {
          const entry = handle.readSync();
          if (!entry) return names;
          names.push(entry.name);
          remainingEntries--;
        }
        this.discoveryIncomplete = true;
      } catch {
        this.discoveryIncomplete = true;
      } finally {
        try {
          handle?.closeSync();
        } catch {
          this.discoveryIncomplete = true;
        }
      }
      return names;
    };

    for (const yyyy of safeReaddir(root)) {
      if (!/^\d{4}$/.test(yyyy)) continue;
      const yPath = join(root, yyyy);
      if (!this.isRolloutDirectory(yPath, directories)) continue;
      for (const mm of safeReaddir(yPath)) {
        if (!/^\d{2}$/.test(mm)) continue;
        const mPath = join(yPath, mm);
        if (!this.isRolloutDirectory(mPath, directories)) continue;
        for (const dd of safeReaddir(mPath)) {
          if (!/^\d{2}$/.test(dd)) continue;
          const dPath = join(mPath, dd);
          if (!this.isRolloutDirectory(dPath, directories)) continue;
          for (const file of safeReaddir(dPath)) {
            const threadId = extractThreadIdFromFilename(file);
            if (!threadId) continue;
            const filePath = join(dPath, file);
            let stat: Stats;
            try {
              stat = lstatSync(filePath);
            } catch {
              this.discoveryIncomplete = true;
              continue;
            }
            if (!stat.isFile()) {
              this.discoveryIncomplete = true;
              continue;
            }
            entries.push({ threadId, filePath, stat });
          }
        }
      }
    }

    entries.sort((a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime() || a.threadId.localeCompare(b.threadId) || a.filePath.localeCompare(b.filePath));
    // Memoize only a complete walk of a settled tree (see the memo's note): an
    // incomplete listing must not be served again as if it were the corpus.
    const settled = [...directories.values()].every((mtimeNs) => now - Number(mtimeNs / 1_000_000n) > ROLLOUT_LISTING_SETTLE_MS);
    if (!this.discoveryIncomplete && settled) rolloutListing = { root, walkedAt: now, directories, entries };
    return entries;
  }

  private isRolloutDirectory(path: string, directories: Map<string, bigint>): boolean {
    try {
      const stat = lstatSync(path, { bigint: true });
      if (stat.isSymbolicLink()) this.discoveryIncomplete = true;
      if (stat.isDirectory()) directories.set(path, stat.mtimeNs);
      return stat.isDirectory();
    } catch {
      this.discoveryIncomplete = true;
      return false;
    }
  }

  /** Locate the rollout file for a thread id, or null when not on disk. */
  private findRollout(sessionId: string): RolloutEntry | null {
    if (!isValidThreadId(sessionId)) return null;
    const target = sessionId.toLowerCase();
    return this.listRollouts().find((e) => e.threadId.toLowerCase() === target) ?? null;
  }

  // ── Discovery ───────────────────────────────────────────────────────

  /**
   * Async: the walk is {@link listRolloutsAsync}; the per-rollout header reads
   * that follow are sync but memoized on the file's stat and bounded to line 1,
   * and the loop is given back every few milliseconds between them.
   */
  async discoverSessions(opts: { limit: number; offset: number }): Promise<DiscoverResult> {
    let walk: { entries: RolloutEntry[]; incomplete: string | null };
    try {
      walk = await listRolloutsAsync(this.scanMaxMs);
    } catch (err) {
      log.warn(`Failed to walk Codex sessions root: ${(err as Error).message}`);
      return { sessions: [], total: 0 };
    }
    this.discoveryIncomplete = walk.incomplete !== null;

    // Hide sessions whose working folder matches a configured ignore prefix —
    // same rule the other providers apply. Done before pagination so total
    // reflects only visible sessions.
    //
    // The cwd lives INSIDE the rollout (claude-code encodes it in the path), so
    // the ignore verdict can't be reached without opening every file and the
    // filter can't move after pagination without making `total` a lie about a
    // page the caller can't see. What used to be expensive was doing it twice —
    // once here and once in the page map — over a full-file read; the folder is
    // now carried through to the page instead, and `readCodexSessionMeta` reads
    // (and memoizes) only the head of the file.
    const visible: { entry: RolloutEntry; folder: string }[] = [];
    const maybeYield = createYielder();
    for (const entry of walk.entries) {
      const pause = maybeYield();
      if (pause) await pause;
      const folder = readCodexSessionMeta(entry.filePath)?.cwd ?? "";
      if (folder && isIgnoredProjectFolder(folder)) continue;
      visible.push({ entry, folder });
    }

    const total = visible.length;
    const sessions = visible.slice(opts.offset, opts.offset + opts.limit).map(({ entry, folder }) => ({
      sessionId: entry.threadId,
      folder,
      displayFolder: folder,
      filePath: entry.filePath,
      createdAt: entry.stat.birthtime,
      updatedAt: entry.stat.mtime,
    }));

    return { sessions, total, ...(walk.incomplete && { partial: true, warnings: [`rollout discovery ${walk.incomplete}`] }) };
  }

  /**
   * Synchronous discovery for the one caller that cannot await it,
   * `withNativeCodexChats` (the chat-tree builder, reached from sync code). It
   * uses the sync walk, so it is served from the memo {@link discoverSessions}
   * fills on every chat-list request and is capped at the same entry count.
   * Prefer `discoverSessions`.
   */
  discoverSessionsSync(opts: { limit: number; offset: number }): DiscoverResult {
    let entries: RolloutEntry[];
    try {
      entries = this.listRollouts();
    } catch (err) {
      log.warn(`Failed to walk Codex sessions root: ${(err as Error).message}`);
      return { sessions: [], total: 0 };
    }
    const visible: { entry: RolloutEntry; folder: string }[] = [];
    for (const entry of entries) {
      const folder = readCodexSessionMeta(entry.filePath)?.cwd ?? "";
      if (folder && isIgnoredProjectFolder(folder)) continue;
      visible.push({ entry, folder });
    }
    const sessions = visible.slice(opts.offset, opts.offset + opts.limit).map(({ entry, folder }) => ({
      sessionId: entry.threadId,
      folder,
      displayFolder: folder,
      filePath: entry.filePath,
      createdAt: entry.stat.birthtime,
      updatedAt: entry.stat.mtime,
    }));
    return { sessions, total: visible.length };
  }

  // ── Session resolution ──────────────────────────────────────────────

  resolveSession(sessionId: string): ResolvedSession | null {
    const entry = this.findRollout(sessionId);
    if (!entry) return null;
    const folder = readCodexSessionMeta(entry.filePath)?.cwd ?? "";
    return { logPath: entry.filePath, folder, displayFolder: folder };
  }

  // ── Subagent files ──────────────────────────────────────────────────

  findSubagentFiles(sessionId: string): SubagentFile[] {
    if (!isValidThreadId(sessionId)) return [];
    return this.listRollouts()
      .filter((entry) => {
        const meta = readCodexSessionMeta(entry.filePath);
        return meta?.id === entry.threadId && meta.nativeAgent?.parentThreadId === sessionId && !isIgnoredProjectFolder(meta.cwd ?? "");
      })
      .map((entry) => ({ agentId: entry.threadId, filePath: entry.filePath }));
  }

  // ── Message parsing ─────────────────────────────────────────────────

  parseSessionMessages(sessionIds: string[]): ParsedMessage[] {
    const all: ParsedMessage[] = [];
    for (const sid of sessionIds) {
      const entry = this.findRollout(sid);
      if (!entry) continue;
      all.push(...parseCodexRollout(entry.filePath));
    }
    return all;
  }

  // ── Preview ─────────────────────────────────────────────────────────

  getSessionPreview(logPath: string, maxLength = 100): string | null {
    // The raw prompt also feeds search, which should see inlined file
    // contents; only the preview drops the attachment blocks.
    const raw = readFirstUserPrompt(logPath);
    const prompt = raw && attachmentPreviewText(raw);
    if (!prompt) return null;
    return prompt.length > maxLength ? `${prompt.slice(0, maxLength)}…` : prompt;
  }

  // ── Search ──────────────────────────────────────────────────────────

  searchSessions(filters: SessionSearchFilters): SessionSearchResponse {
    // Codex rollouts carry no callboard-native metadata (agentAlias, triggered,
    // gitBranch) — those live on callboard's own chat records and are joined in
    // by routes/chats.ts. The provider supports `folder` (exact cwd match),
    // `grep` (substring over every genuine user/assistant message — the
    // same text content search reads, see deriveCodexSearchText), and date filters over the
    // rollout file's mtime.
    const { folder, grep, updatedAfter, updatedBefore, limit = 50 } = filters;

    let entries: RolloutEntry[];
    try {
      entries = this.listRollouts();
    } catch {
      return { chats: [], total: 0 };
    }

    const matches: SessionSearchResponse["chats"] = [];
    for (const entry of entries) {
      const cwd = readCodexSessionMeta(entry.filePath)?.cwd ?? "";

      if (cwd && isIgnoredProjectFolder(cwd)) continue;
      if (folder && cwd !== folder) continue;

      const updatedAt = entry.stat.mtime;
      if (updatedAfter && updatedAt < new Date(updatedAfter)) continue;
      if (updatedBefore && updatedAt > new Date(updatedBefore)) continue;

      if (grep) {
        // The worker's byte cap, so a caller here cannot slurp an outsized
        // rollout on the main thread. Over the cap (or unstat-able) is skipped,
        // as the worker skips it.
        let size: number;
        try {
          size = statSync(entry.filePath).size;
        } catch {
          continue;
        }
        if (size > CONTENT_SEARCH_MAX_FILE_BYTES) continue;
        if (!deriveCodexSearchText(entry.filePath).toLowerCase().includes(grep.toLowerCase())) continue;
      }

      matches.push({
        chatId: entry.threadId,
        sessionId: entry.threadId,
        folder: cwd,
        repoFolder: cwd,
        isWorktree: false,
        gitBranch: null,
        agentAlias: null,
        triggered: false,
        createdAt: entry.stat.birthtime.toISOString(),
        updatedAt: updatedAt.toISOString(),
      });
    }

    // listRollouts already sorts by mtime DESC; the filter loop preserves order.
    const total = matches.length;
    return { chats: matches.slice(0, limit), total };
  }

  // ── Seeding (cross-harness handoff) ─────────────────────────────────

  /**
   * Write a fresh rollout whose transcript is `turns`, so `resumeThread(id)`
   * picks it up as an ordinary thread.
   *
   * Verified against codex-cli 0.146.0: the CLI locates a thread by **scanning
   * the dated tree** for a filename ending in the thread id, and rehydrates
   * whatever `response_item` lines it finds. No row in `$CODEX_HOME/state_*.sqlite`
   * is required — that index backs the CLI's own history UI, not resume — so a
   * hand-written rollout resumes with full prior context.
   *
   * `newSessionId` must be a canonical UUID: it becomes the thread id, and the
   * filename regex the discovery walk uses anchors on that shape. A non-UUID id
   * would write a file that {@link findRollout} could never find again.
   */
  seedSession(turns: HandoffTurn[], opts: { folder: string; newSessionId: string }): { logPath: string } | null {
    if (turns.length === 0) return null;
    const { folder, newSessionId } = opts;
    if (!isValidThreadId(newSessionId)) {
      log.warn(`Refused seedSession for non-UUID thread id "${newSessionId}"`);
      return null;
    }

    const now = new Date();
    const iso = now.toISOString();
    // Filename encodes the timestamp with `:` → `-` (and the fractional
    // seconds dropped), matching what the CLI writes; the dated directory must
    // agree with it or discovery's three-level walk won't reach the file.
    const stamp = iso.slice(0, 19).replace(/:/g, "-");
    const dir = join(resolveCodexSessionsRoot(), String(now.getUTCFullYear()), pad2(now.getUTCMonth() + 1), pad2(now.getUTCDate()));
    const logPath = join(dir, `rollout-${stamp}-${newSessionId}.jsonl`);

    const lines: unknown[] = [
      {
        timestamp: iso,
        type: "session_meta",
        payload: {
          id: newSessionId,
          timestamp: iso,
          cwd: folder,
          originator: "callboard_handoff",
          cli_version: EXPECTED_CODEX_CLI_VERSION,
          source: "exec",
          thread_source: "user",
          model_provider: "openai",
        },
      },
    ];

    for (const turn of turns) {
      lines.push({
        timestamp: turn.timestamp || iso,
        type: "response_item",
        payload: {
          type: "message",
          role: turn.role,
          content: [
            // Codex distinguishes input vs output text blocks by role; using
            // the wrong one leaves the message unparsed on read-back.
            { type: turn.role === "user" ? "input_text" : "output_text", text: turn.text },
            // Codex takes image input as a data URI, which its own parser
            // (and callboard's) reads back into an image id.
            ...(turn.images ?? []).map((img) => ({ type: "input_image", image_url: `data:${img.mimeType};base64,${img.base64}` })),
          ],
        },
      });
    }

    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(logPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    } catch (err) {
      log.error(`Failed to write seeded Codex rollout ${logPath}: ${(err as Error).message}`);
      return null;
    }
    return { logPath };
  }

  // ── Deletion ────────────────────────────────────────────────────────

  deleteSessionFiles(sessionId: string): void {
    if (!isValidThreadId(sessionId)) {
      log.warn(`Refused deleteSessionFiles for unsafe sessionId="${sessionId}"`);
      return;
    }
    const entry = this.findRollout(sessionId);
    if (!entry) return;
    const meta = readCodexSessionMeta(entry.filePath);
    if (!meta || meta.id !== sessionId) throw new Error("Cannot verify matching Codex root ownership; refusing deletion.");
    if (meta.isNativeThread) throw new Error("Native Codex child is read-only; ask its parent thread to close it.");
    try {
      unlinkSync(entry.filePath);
    } catch (err) {
      log.warn(`Failed to remove Codex rollout ${entry.filePath}: ${(err as Error).message}`);
    }
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}
