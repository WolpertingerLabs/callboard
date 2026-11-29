/**
 * Protected roots stay where the daemon found them (#646 review B3).
 *
 * Every path-based protection (Claude Code's deny rules, the canUseTool and pi
 * gates, Codex's profile entries) names protected entries by path under a few
 * roots: the data dirs and the drawlatch dirs (protected-paths.ts
 * `protectedRoots`). A root renamed away would leave its moved copy (seal key
 * and chats included) outside all of them, so a session whose protection rests
 * on those paths must not start while a root is somewhere else.
 *
 * ## Moved, replaced or deleted
 *
 * On Linux the daemon holds an open directory fd for each root from the first
 * time it sees it. When the root's path no longer reaches that directory,
 * `fstat` on the fd tells the cases apart:
 *
 * - **nlink 0: deleted.** The directory is gone and can't leak (a dev reset,
 *   `rm -rf ~/.callboard-dev`, a restore that deletes before it copies). Logged
 *   at warn; the record is dropped and the path re-recorded when it reappears.
 * - **nlink > 0: moved or replaced.** It still exists somewhere. Refused, and
 *   the new location (from `/proc/self/fd/N`, the path only) is logged.
 *
 * The held fd also keeps the inode from being reused while the daemon runs, so
 * "deleted and recreated" always reads as deleted, whatever the filesystem.
 *
 * Elsewhere (macOS, Windows) there is no such fd answer to rely on: a root that
 * is missing, replaced or reached through a changed ancestor refuses, as before
 * (README). On every platform, an operator who has checked the layout can
 * re-record without a restart ({@link rebaselineProtectedRoots}, behind an
 * operator-only route).
 *
 * A root that didn't exist at boot is recorded the first time it is seen.
 */
import { closeSync, fstatSync, lstatSync, openSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createLogger } from "../utils/logger.js";
import { CONTROL_PATHS_UNPROTECTED, protectedRoots, type ProtectedEntryOptions } from "./protected-paths.js";

const log = createLogger("protected-root-identity");

/** Held-fd mode: Linux only (fstat nlink on a deleted directory, and `/proc/self/fd`). */
const FD_MODE = process.platform === "linux";

interface Identity {
  path: string;
  dev: number;
  ino: number;
  real: string;
}

interface RootRecord {
  root: Identity;
  /** Linux: an open fd on the directory itself. */
  fd?: number;
  /** Elsewhere: each ancestor's identity up to `/`. */
  ancestors?: Identity[];
}

function identityOf(path: string): Identity | null {
  try {
    const st = statSync(path);
    return { path, dev: st.dev, ino: st.ino, real: realpathSync.native(path) };
  } catch {
    return null;
  }
}

function ancestorsOf(path: string): Identity[] {
  const out: Identity[] = [];
  let cur = path;
  for (;;) {
    const parent = dirname(cur);
    if (parent === cur) break;
    try {
      const st = lstatSync(parent);
      out.push({ path: parent, dev: st.dev, ino: st.ino, real: parent });
    } catch {
      break;
    }
    cur = parent;
  }
  return out;
}

function openDir(path: string): number | undefined {
  try {
    return openSync(path, "r");
  } catch {
    return undefined;
  }
}

function record(path: string): RootRecord | null {
  if (FD_MODE) {
    const fd = openDir(path);
    if (fd !== undefined) {
      const st = fstatSync(fd);
      if (st.isDirectory()) {
        let real = path;
        try {
          real = realpathSync.native(path);
        } catch {
          /* raced away: the next check says what happened */
        }
        return { root: { path, dev: st.dev, ino: st.ino, real }, fd };
      }
      closeSync(fd);
    }
  }
  const root = identityOf(path);
  return root && { root, ancestors: ancestorsOf(path) };
}

function release(rec: RootRecord | null | undefined): void {
  if (rec?.fd !== undefined)
    try {
      closeSync(rec.fd);
    } catch {
      /* already closed */
    }
}

/** Recorded roots, by path. `null`: absent when last looked at. */
let records: Map<string, RootRecord | null> | undefined;

/** Record every protected root. Called once at daemon start (index.ts); a first check records lazily too. */
export function recordProtectedRoots(opts: ProtectedEntryOptions = {}): void {
  for (const rec of records?.values() ?? []) release(rec);
  records = new Map();
  for (const r of protectedRoots(opts)) records.set(r, record(r));
}

/**
 * Re-record every protected root as it is now, after the operator has checked
 * the layout: the operator-only "Re-record protected folders" action
 * (routes/engines.ts). Never reachable from an agent tool.
 */
export function rebaselineProtectedRoots(opts: ProtectedEntryOptions = {}): ProtectedRootStatus[] {
  recordProtectedRoots(opts);
  log.warn("Protected folders re-recorded by the operator: confined sessions start again from the current layout.");
  return protectedRootStatus(opts);
}

/** Forget what was recorded (tests). */
export function resetProtectedRootRecords(): void {
  for (const rec of records?.values() ?? []) release(rec);
  records = undefined;
}

export type RootCheck = { ok: true } | { ok: false; reason: string };

function changed(was: Identity, now: Identity | null, what: string): string | undefined {
  if (!now) return `${what} ${was.path} is missing`;
  if (now.dev !== was.dev || now.ino !== was.ino) return `${what} ${was.path} has been replaced (it is no longer the directory the daemon started with)`;
  if (now.real !== was.real) return `${what} ${was.path} now resolves to ${now.real}, not ${was.real}`;
  return undefined;
}

/** Where a held directory is now, from `/proc/self/fd` (path only), or undefined. */
function whereNow(fd: number): string | undefined {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return undefined;
  }
}

type Verdict = { kind: "ok" } | { kind: "absent" } | { kind: "deleted" } | { kind: "moved"; detail: string };

/** One root against its record. Doesn't change any state. */
function judge(r: string, was: RootRecord): Verdict {
  const now = identityOf(r);
  if (was.fd !== undefined) {
    const held = fstatSync(was.fd);
    if (now && now.dev === held.dev && now.ino === held.ino) return { kind: "ok" };
    if (held.nlink === 0) return { kind: "deleted" };
    const where = whereNow(was.fd);
    return {
      kind: "moved",
      detail: now
        ? `protected folder ${r} has been replaced${where ? ` (the original is now at ${where})` : ""}`
        : `protected folder ${r} has been moved${where ? ` to ${where}` : ""}`,
    };
  }
  const rootChange = changed(was.root, now, "protected folder");
  if (rootChange) return { kind: "moved", detail: rootChange };
  for (const a of was.ancestors ?? []) {
    let cur: Identity | null = null;
    try {
      const st = lstatSync(a.path);
      cur = { path: a.path, dev: st.dev, ino: st.ino, real: a.path };
    } catch {
      /* missing */
    }
    const ancestorChange = changed(a, cur, `the folder holding protected folder ${r},`);
    if (ancestorChange) return { kind: "moved", detail: ancestorChange };
  }
  return { kind: "ok" };
}

/**
 * Whether every protected root is still the one recorded. New roots are
 * recorded on first sight; a deleted one (Linux) is dropped and re-recorded
 * when it reappears. Always ok under the operator opt-out.
 */
export function verifyProtectedRoots(opts: ProtectedEntryOptions = {}): RootCheck {
  if (CONTROL_PATHS_UNPROTECTED) return { ok: true };
  if (!records) recordProtectedRoots(opts);
  for (const r of protectedRoots(opts)) {
    const was = records!.get(r);
    if (!was) {
      // Not seen before, or absent until now: record it if it's there.
      const now = record(r);
      if (now || was === undefined) records!.set(r, now);
      continue;
    }
    const v = judge(r, was);
    if (v.kind === "ok") continue;
    if (v.kind === "deleted") {
      log.warn(
        `Protected folder ${r} was deleted (not moved) since it was recorded; it is recorded again ${identityOf(r) ? "as it is now" : "when it reappears"}.`,
      );
      release(was);
      records!.set(r, record(r));
      continue;
    }
    return fail(v.kind === "moved" ? v.detail : `protected folder ${r} changed`);
  }
  return { ok: true };
}

/** What the operator sees: each root, and whether it is where it was recorded. Doesn't change any state. */
export interface ProtectedRootStatus {
  path: string;
  state: "in-place" | "absent" | "deleted" | "moved";
  detail?: string;
}

export function protectedRootStatus(opts: ProtectedEntryOptions = {}): ProtectedRootStatus[] {
  if (!records) recordProtectedRoots(opts);
  return protectedRoots(opts).map((r) => {
    const was = records!.get(r);
    if (!was) return { path: r, state: identityOf(r) ? "in-place" : "absent" };
    const v = judge(r, was);
    return v.kind === "ok"
      ? { path: r, state: "in-place" }
      : v.kind === "deleted"
        ? { path: r, state: "deleted" }
        : v.kind === "moved"
          ? { path: r, state: "moved", detail: v.detail }
          : { path: r, state: "absent" };
  });
}

function fail(detail: string): RootCheck {
  const reason =
    `Callboard's control files have moved since they were recorded: ${detail}. ` +
    `An agent may have renamed them away from their protection, so sessions whose protection depends on these paths (Claude Code and pi on any permission level, Codex on a confined tier) won't start. ` +
    `Put the folder back, or check the layout and use "Re-record protected folders" under Settings → API.`;
  log.error(reason);
  return { ok: false, reason };
}
