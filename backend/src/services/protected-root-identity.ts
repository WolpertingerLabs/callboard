/**
 * Protected roots stay where the daemon found them (#646 review B3).
 *
 * Every path-based protection (Claude Code's deny rules, the canUseTool and pi
 * gates, Codex's profile entries) names protected entries by path under a few
 * roots: the data dirs and the drawlatch dirs (protected-paths.ts
 * `protectedRoots`). A chat that can write the folder holding a root could
 * rename the root away: the next spawn would then protect an empty location
 * (Codex's missing-entry collapse would even deny just that) while the moved
 * copy, seal key and chats included, is open. Codex's profile pins each root
 * in place, but that can't stop another process, and the other engines have
 * no such pin at all.
 *
 * So the daemon records each root's identity (device, inode and realpath, and
 * those of every ancestor up to `/`) when it starts, and every confined spawn
 * first checks nothing has changed: {@link verifyProtectedRoots}. A root that
 * was there and is now missing, replaced or reached through a changed
 * ancestor refuses the spawn, loudly: it never legitimately happens while the
 * daemon runs. A root that didn't exist at boot (`~/.callboard-dev` on most
 * machines) is recorded the first time it is seen, and checked from then on.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createLogger } from "../utils/logger.js";
import { CONTROL_PATHS_UNPROTECTED, protectedRoots, type ProtectedEntryOptions } from "./protected-paths.js";

const log = createLogger("protected-root-identity");

/** One directory's identity. */
interface Identity {
  path: string;
  dev: number;
  ino: number;
  real: string;
}

/** A root as recorded: its own identity, and each ancestor's up to `/`. */
interface RootRecord {
  root: Identity;
  ancestors: Identity[];
}

function identityOf(path: string): Identity | null {
  try {
    // stat, not lstat: a root reached through a symlink is identified by what
    // it points at; the realpath catches the link itself being re-pointed.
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
    // lstat for ancestors: a component swapped for a symlink shows as a new inode.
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

function record(path: string): RootRecord | null {
  const root = identityOf(path);
  return root && { root, ancestors: ancestorsOf(path) };
}

/** Recorded roots, by path. `null`: the root didn't exist when it was first looked at. */
let records: Map<string, RootRecord | null> | undefined;

/**
 * Record every protected root's identity. Called once at daemon start
 * (index.ts); {@link verifyProtectedRoots} also records lazily if nothing has
 * been recorded yet (tests, tools that never boot the server).
 */
export function recordProtectedRoots(opts: ProtectedEntryOptions = {}): void {
  records = new Map();
  for (const r of protectedRoots(opts)) records.set(r, record(r));
}

/** Forget what was recorded (tests). */
export function resetProtectedRootRecords(): void {
  records = undefined;
}

export type RootCheck = { ok: true } | { ok: false; reason: string };

/** Compare one recorded identity with what is at its path now. */
function changed(was: Identity, now: Identity | null, what: string): string | undefined {
  if (!now) return `${what} ${was.path} is missing`;
  if (now.dev !== was.dev || now.ino !== was.ino) return `${what} ${was.path} has been replaced (it is no longer the directory the daemon started with)`;
  if (now.real !== was.real) return `${what} ${was.path} now resolves to ${now.real}, not ${was.real}`;
  return undefined;
}

/**
 * Whether every protected root (and each recorded ancestor) is still the one
 * the daemon recorded. New roots (from a settings change, or one that didn't
 * exist before) are recorded on first sight. Always ok under the operator
 * opt-out.
 */
export function verifyProtectedRoots(opts: ProtectedEntryOptions = {}): RootCheck {
  if (CONTROL_PATHS_UNPROTECTED) return { ok: true };
  if (!records) recordProtectedRoots(opts);
  for (const r of protectedRoots(opts)) {
    const was = records!.get(r);
    if (was === undefined || was === null) {
      // Not seen before, or absent until now: record it if it's there, and
      // check it from now on.
      const now = record(r);
      if (now || was === undefined) records!.set(r, now);
      continue;
    }
    const rootChange = changed(was.root, identityOf(r), "protected folder");
    if (rootChange) return fail(rootChange);
    for (const a of was.ancestors) {
      let now: Identity | null = null;
      try {
        const st = lstatSync(a.path);
        now = { path: a.path, dev: st.dev, ino: st.ino, real: a.path };
      } catch {
        /* missing */
      }
      const ancestorChange = changed(a, now, `the folder holding protected folder ${r},`);
      if (ancestorChange) return fail(ancestorChange);
    }
  }
  return { ok: true };
}

function fail(detail: string): RootCheck {
  const reason =
    `Callboard's control files have moved since the daemon started: ${detail}. ` +
    `An agent may have renamed them away from their protection, so no confined session starts until this is checked. ` +
    `Put the folder back (or check what moved it) and restart Callboard.`;
  log.error(reason);
  return { ok: false, reason };
}
