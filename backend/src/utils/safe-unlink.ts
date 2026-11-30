/**
 * Removing files Callboard wrote itself, by exact name, from a directory under
 * the data directory, without following a link anything else could plant and
 * never recursively. The synchronous counterpart of `removeSessionDir`
 * (services/sandbox-session-dir.ts), with the same rules, for the stores whose
 * services are synchronous (canvases, uploads).
 *
 * - The caller names the directory as components under the data directory
 *   (`["canvas", id, "snapshots"]`) and the file as one exact name. Neither may
 *   be empty, `.`, `..` or contain a separator.
 * - Every directory component is opened with `O_NOFOLLOW | O_DIRECTORY`, and
 *   its real path must be the data directory's real path joined with the
 *   components: a component that is a symlink, or anything but a directory,
 *   refuses the whole operation.
 * - On Linux the unlink goes through the pinned descriptor
 *   (`/proc/self/fd/<fd>/<name>`), so a directory swapped after the check
 *   changes nothing. Elsewhere the same checks run on the path, and a swap in
 *   the instant between check and unlink could redirect the unlink of that one
 *   exact name, never anything else and never a tree.
 * - The file itself is `lstat`ed: only a regular file is unlinked. A symlink,
 *   directory or anything else of that name is left and reported.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

let procFd: boolean | undefined;
const hasProcFd = () => (procFd ??= process.platform === "linux" && existsSync("/proc/self/fd"));
/** Tests only: force the path-based checks (as on macOS), or restore the default with undefined. */
export function setSafeUnlinkProcFdForTests(value: boolean | undefined): void {
  procFd = value;
}

export type SafeUnlinkOutcome = "removed" | "absent" | "refused";

/** A single path component Callboard could have written: no separator, not `.`/`..`, no NUL. */
export function isPlainName(name: string): boolean {
  return typeof name === "string" && name.length > 0 && name.length <= 255 && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

interface PinnedDir {
  fd: number;
  /** Where to address entries in it: the descriptor's `/proc` path, or the checked real path. */
  via: string;
}

/**
 * Open `<dataDir>/<...components>` as a directory, checking each component is
 * a real directory at its expected real path. Undefined when one does not
 * exist; throws a refusal (with `refused: true`) otherwise.
 */
function pinDir(dataDir: string, components: readonly string[]): PinnedDir | undefined {
  if (!components.every(isPlainName)) throw refusal("not a plain directory name");
  let root: string;
  try {
    root = realpathSync(dataDir);
  } catch {
    return undefined;
  }
  const expected = join(root, ...components);
  let fd: number;
  try {
    fd = openSync(expected, DIR_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP" || code === "ENOTDIR") throw refusal(`${components.join("/")} is a symlink or not a directory`);
    throw error;
  }
  try {
    if (hasProcFd()) {
      const via = `/proc/self/fd/${fd}`;
      // The descriptor's real path covers every component, symlinks above the
      // last one included: O_NOFOLLOW only guards the last.
      if (realpathSync(via) !== expected) throw refusal(`${components.join("/")} is not at ${expected}`);
      return { fd, via };
    }
    if (realpathSync(expected) !== expected) throw refusal(`${components.join("/")} is not at ${expected}`);
    const before = lstatSync(expected);
    const after = fstatSync(fd);
    if (before.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) throw refusal(`${components.join("/")} changed while it was checked`);
    return { fd, via: expected };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function refusal(message: string): Error {
  return Object.assign(new Error(message), { refused: true });
}

function isRefusal(error: unknown): boolean {
  return (error as { refused?: boolean })?.refused === true;
}

/**
 * Unlink the regular file `name` in `<dataDir>/<...dir>`. `"absent"` when the
 * file or a directory on the way does not exist; `"refused"` when a component
 * is a symlink or not where it should be, or the file is not a regular file.
 */
export function unlinkKnownFile(dataDir: string, dir: readonly string[], name: string): SafeUnlinkOutcome {
  if (!isPlainName(name)) return "refused";
  let pinned: PinnedDir | undefined;
  try {
    pinned = pinDir(dataDir, dir);
  } catch (error) {
    if (isRefusal(error)) return "refused";
    throw error;
  }
  if (!pinned) return "absent";
  try {
    const target = `${pinned.via}/${name}`;
    let stat;
    try {
      stat = lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
    if (!stat.isFile()) return "refused";
    try {
      unlinkSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
    return "removed";
  } finally {
    closeSync(pinned.fd);
  }
}

/**
 * `rmdir` the (empty) directory `name` in `<dataDir>/<...dir>`, through the
 * pinned parent. Never recursive: a directory with anything left in it stays.
 */
export function removeEmptyDir(dataDir: string, dir: readonly string[], name: string): SafeUnlinkOutcome | "not-empty" {
  if (!isPlainName(name)) return "refused";
  let pinned: PinnedDir | undefined;
  try {
    pinned = pinDir(dataDir, dir);
  } catch (error) {
    if (isRefusal(error)) return "refused";
    throw error;
  }
  if (!pinned) return "absent";
  try {
    const target = `${pinned.via}/${name}`;
    let stat;
    try {
      stat = lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
    if (!stat.isDirectory()) return "refused";
    try {
      rmdirSync(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return "absent";
      if (code === "ENOTEMPTY" || code === "EEXIST") return "not-empty";
      if (code === "ENOTDIR") return "refused";
      throw error;
    }
    return "removed";
  } finally {
    closeSync(pinned.fd);
  }
}

/** Space a file of `size` bytes takes on disk, counted in 4 KiB blocks, so a store of many tiny files is not free. */
export function diskBytes(size: number): number {
  return Math.max(4096, Math.ceil(size / 4096) * 4096);
}
