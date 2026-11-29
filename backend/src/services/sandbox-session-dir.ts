/**
 * Removing a managed sandbox's session directory
 * (`<dataDir>/sandbox-desktop/sessions/<sessionId>/`) without ever following a
 * link a file writer could plant, and never recursively.
 *
 * **What a session directory holds.** Exactly what sandbox-containers.ts
 * writes there: `token` (writeToken, `wx`), `session.json` (writeMeta and
 * patchMeta), and the `session.json.<pid>.tmp` those two rename into place.
 * No subdirectories: nothing else writes there (the container gets `token`
 * as a read-only bind mount). Only those names are unlinked; anything else
 * is left where it is and reported.
 *
 * **How.** Each component under the (resolved) data directory is opened with
 * `O_NOFOLLOW | O_DIRECTORY`, through the previous component's descriptor
 * (`/proc/self/fd/<fd>/<name>`, Linux's `openat` for Node), so a component
 * replaced by a symlink is refused, and one swapped after it was opened
 * changes nothing: every unlink and the final `rmdir` go through the pinned
 * descriptors. Each opened directory's real path must also be the expected
 * one. Without `/proc` (macOS), the same checks run on paths (`lstat`,
 * `realpath`, then `O_NOFOLLOW` opens compared by device and inode); a parent
 * swapped in the instant between that check and an unlink could then
 * redirect the unlink of one of the known names, never anything else, and
 * never a directory tree.
 */
import { constants, existsSync } from "node:fs";
import { lstat, open, readdir, realpath, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Every name a session directory can hold (see the file comment). */
export const isSessionDirEntry = (name: string) => name === "token" || name === "session.json" || /^session\.json\.\d+\.tmp$/.test(name);
export const SESSION_DIR_PARENTS = ["sandbox-desktop", "sessions"] as const;

const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
let procFd: boolean | undefined;
const hasProcFd = () => (procFd ??= process.platform === "linux" && existsSync("/proc/self/fd"));
/** Tests only: run the path-based checks (as on macOS) instead of `/proc/self/fd`, or restore the default with undefined. */
export function setProcFdForTests(value: boolean | undefined): void {
  procFd = value;
}

export type SessionDirRemoval =
  /** Gone: every entry unlinked and the directory removed. */
  | { outcome: "removed" }
  /** There was no such directory (or no sessions directory). */
  | { outcome: "absent" }
  /** The known entries are gone, but something else is left in it; it was left in place. */
  | { outcome: "leftovers"; leftovers: string[] }
  /** A component is a symlink, not a directory, or not where it should be: nothing was touched. */
  | { outcome: "refused"; reason: string };

class Refused extends Error {}

interface Pinned {
  handle: FileHandle;
  /** The path to address it by: its descriptor's `/proc` path, or its checked real path. */
  via: string;
  real: string;
}

/** Open `name` in `parent` as a directory, never through a symlink, and check it is where it should be. */
async function openChild(parent: Pinned, name: string): Promise<Pinned> {
  const expected = join(parent.real, name);
  if (hasProcFd()) {
    let handle: FileHandle;
    try {
      handle = await open(`${parent.via}/${name}`, DIR_FLAGS);
    } catch (error) {
      throw mapOpenError(error, name);
    }
    const via = `/proc/self/fd/${handle.fd}`;
    const real = await realpath(via).catch(() => "");
    if (real !== expected) {
      await handle.close();
      throw new Refused(`${name} is not at ${expected}`);
    }
    return { handle, via, real };
  }
  let before;
  try {
    before = await lstat(expected);
  } catch (error) {
    throw mapOpenError(error, name);
  }
  if (before.isSymbolicLink() || !before.isDirectory()) throw new Refused(`${name} is a symlink or not a directory`);
  if ((await realpath(expected).catch(() => "")) !== expected) throw new Refused(`${name} is not at ${expected}`);
  let handle: FileHandle;
  try {
    handle = await open(expected, DIR_FLAGS);
  } catch (error) {
    throw mapOpenError(error, name);
  }
  const after = await handle.stat();
  if (after.dev !== before.dev || after.ino !== before.ino) {
    await handle.close();
    throw new Refused(`${name} changed while it was checked`);
  }
  return { handle, via: expected, real: expected };
}

function mapOpenError(error: unknown, name: string): Error {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return Object.assign(new Error(`${name} does not exist`), { absent: true });
  if (code === "ELOOP" || code === "ENOTDIR" || code === "EMLINK") return new Refused(`${name} is a symlink or not a directory`);
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The data directory's `sandbox-desktop/sessions`, opened and checked: real
 * directories, no symlinks, at their expected real paths. Pass the handles
 * to `close` when done. Undefined if it does not exist; throws if refused.
 */
async function openSessionsDir(dataDir: string, opened: Pinned[]): Promise<Pinned | undefined> {
  let root: string;
  try {
    root = await realpath(dataDir);
  } catch {
    return undefined;
  }
  let current: Pinned;
  try {
    const handle = await open(root, DIR_FLAGS);
    current = { handle, via: hasProcFd() ? `/proc/self/fd/${handle.fd}` : root, real: root };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
  opened.push(current);
  for (const name of SESSION_DIR_PARENTS) {
    try {
      current = await openChild(current, name);
    } catch (error) {
      if ((error as { absent?: boolean }).absent) return undefined;
      throw error;
    }
    opened.push(current);
  }
  return current;
}

/**
 * Whether `sandbox-desktop/` and `sessions/` under the data directory are
 * real directories at their expected paths (or do not exist yet): what
 * listing session directories, reading their metadata and writing a token
 * require. A string says why not.
 */
export async function sessionsDirProblem(dataDir: string): Promise<string | undefined> {
  const opened: Pinned[] = [];
  try {
    await openSessionsDir(dataDir, opened);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "unusable";
  } finally {
    await Promise.all(opened.map((p) => p.handle.close().catch(() => {})));
  }
}

/** Remove one session directory: only its known entries (unlinked, never followed), then `rmdir`. Never recursive. */
export async function removeSessionDir(dataDir: string, sessionId: string): Promise<SessionDirRemoval> {
  if (!SESSION_ID.test(sessionId)) return { outcome: "refused", reason: "not a session id" };
  const opened: Pinned[] = [];
  try {
    const sessions = await openSessionsDir(dataDir, opened);
    if (!sessions) return { outcome: "absent" };
    let dir: Pinned;
    try {
      dir = await openChild(sessions, sessionId);
    } catch (error) {
      if ((error as { absent?: boolean }).absent) return { outcome: "absent" };
      throw error;
    }
    opened.push(dir);
    const leftovers: string[] = [];
    for (const entry of await readdir(dir.via, { withFileTypes: true })) {
      // A known name that is a directory is not one we wrote: left, like any unknown name. A symlink is unlinked, never followed.
      if (!isSessionDirEntry(entry.name) || entry.isDirectory()) {
        leftovers.push(entry.name);
        continue;
      }
      await unlink(`${dir.via}/${entry.name}`).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") leftovers.push(entry.name);
      });
    }
    if (leftovers.length) return { outcome: "leftovers", leftovers };
    try {
      // Through the pinned parent: an empty directory of that name in our sessions directory, or nothing.
      await rmdir(`${sessions.via}/${sessionId}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { outcome: "removed" };
      if (code === "ENOTEMPTY" || code === "EEXIST") return { outcome: "leftovers", leftovers: (await readdir(dir.via).catch(() => ["?"])).slice(0, 16) };
      if (code === "ENOTDIR") return { outcome: "refused", reason: `${sessionId} was replaced while it was removed` };
      throw error;
    }
    return { outcome: "removed" };
  } catch (error) {
    if (error instanceof Refused) return { outcome: "refused", reason: error.message };
    throw error;
  } finally {
    await Promise.all(opened.reverse().map((p) => p.handle.close().catch(() => {})));
  }
}
