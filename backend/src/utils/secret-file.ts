/**
 * Secret-bearing files and directories: the one place their modes are decided.
 *
 * Every file that holds a credential (API keys, provider keys, password hash,
 * session tokens, private keys, grant store, seal key, trust list...) is 0600,
 * and every directory that holds them is 0700. Two halves:
 *
 * - **Writes** ({@link writeSecretFileSync}): a fresh temp file in the target's
 *   directory, fchmod'ed to exactly 0600 (open()'s mode is umask-filtered, and a
 *   rename keeps the temp file's inode, so the old file's mode never carries
 *   over), then renamed over the target. A 0644 file rewritten here ends 0600.
 *   {@link ensureSecretDirSync} creates directories 0700.
 * - **Repair** ({@link repairSecretModes}): run once at daemon startup over the
 *   inventory (`services/secret-inventory.ts`). Group and other bits are
 *   stripped from anything that has them. Each repair is logged by path, never
 *   by contents. A symlink is never followed (lstat first; the chmod goes
 *   through an O_NOFOLLOW descriptor checked against that lstat) and is
 *   skipped with a warning; an entry owned by another user is reported loudly
 *   and left alone.
 *
 * There is no opt-out: a group-shared data directory would share these
 * secrets with the group, which is the exposure this module exists to close.
 *
 * `secret-file.guard.test.ts` fails if a known secret writer stops using this
 * module, or if a new writer spells out 0600/0700 for itself instead.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "fs";
import path from "path";
import { fsyncDirSync } from "./atomic-write.js";

/** Owner read/write only. */
export const SECRET_FILE_MODE = 0o600;
/** Owner only. */
export const SECRET_DIR_MODE = 0o700;

/** Read when used, not at load: a test's partial `fs` mock may have no `constants`. */
const noFollow = (): number => fsConstants.O_NOFOLLOW ?? 0;

export interface SecretWriteOptions {
  /** fsync the temp file and the directory (default true). */
  fsync?: boolean;
  /** Best-effort owner and group for the new file (EPERM is ignored), e.g. the file it replaces. */
  owner?: { uid: number; gid: number };
  /**
   * Write through a symlink at `target` to its real file, keeping the link
   * (default false: a link at `target` is replaced, never followed). Only for
   * operator config an operator may keep linked, like the data dir's `.env`.
   */
  throughSymlink?: boolean;
}

/** Create `dir` (and any missing parents) 0700. A directory this call creates is chmod'ed exactly; an existing one is left to startup repair. */
export function ensureSecretDirSync(dir: string): void {
  const first = mkdirSync(dir, { recursive: true, mode: SECRET_DIR_MODE });
  if (first === undefined) return;
  // mkdir's mode is umask-filtered; every directory it created gets exactly 0700.
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    chmodNoFollow(p, SECRET_DIR_MODE);
    if (p === path.resolve(first) || p === path.dirname(p)) break;
  }
}

/**
 * Replace `target` with `data`, mode exactly 0600, via temp file + rename.
 *
 * A symlink at `target` is replaced, not followed, unless `throughSymlink`:
 * then its real file is replaced and the link is kept, and a link that points
 * at nothing yet is created through with a plain 0600 write. The parent
 * directory must exist.
 */
export function writeSecretFileSync(target: string, data: string | Buffer, options: SecretWriteOptions = {}): void {
  const { fsync = true, owner, throughSymlink = false } = options;
  let real = target;
  if (throughSymlink) {
    try {
      real = realpathSync(target);
    } catch (err) {
      if (codeOf(err) !== "ENOENT") throw err;
      if (isSymlink(target)) {
        writeSecretFileInPlaceSync(target, data);
        return;
      }
    }
  }
  const dir = path.dirname(real);
  const tmp = path.join(dir, `.${path.basename(real)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, data, { flag: "wx", mode: SECRET_FILE_MODE });
    const fd = openSync(tmp, fsConstants.O_RDWR | noFollow());
    try {
      fchmodSync(fd, SECRET_FILE_MODE);
      if (owner) {
        try {
          fchownSync(fd, owner.uid, owner.gid);
        } catch (err) {
          if (codeOf(err) !== "EPERM") throw err;
        }
      }
      if (fsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, real);
    if (fsync) fsyncDirSync(dir);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* never created, or already renamed */
    }
    throw err;
  }
}

/**
 * Write `data` into `file` in place (following links), then fchmod it to
 * 0600. Not atomic: only for files a rename must not replace (a hard-linked
 * file, a dangling symlink's first write).
 */
export function writeSecretFileInPlaceSync(file: string, data: string | Buffer): void {
  const fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, SECRET_FILE_MODE);
  try {
    fchmodSync(fd, SECRET_FILE_MODE);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

// ── Startup repair ──────────────────────────────────────────────────────────

/**
 * One inventory item. `tree` walks a directory without following links:
 * directories in it are treated as `dir`, files as `file`, except names
 * matching `publicFiles` (public keys stay readable).
 */
export interface SecretPathEntry {
  path: string;
  kind: "file" | "dir" | "tree";
  publicFiles?: RegExp;
}

export interface SecretRepairLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SecretRepairReport {
  /** Paths whose mode was tightened. */
  repaired: string[];
  /** Symlinks skipped, never followed. */
  symlinks: string[];
  /** Entries owned by another user: reported, left alone. */
  foreign: string[];
  /** Entries that could not be checked or repaired. */
  failed: string[];
}

/** Stop walking a tree after this many entries; a warning says so. */
const TREE_ENTRY_LIMIT = 20_000;

/**
 * Tighten every inventory entry that has group or other bits. Never throws:
 * a startup check must not stop the daemon over a file it could not inspect.
 */
export function repairSecretModes(entries: readonly SecretPathEntry[], log: SecretRepairLog, options: { uid?: number } = {}): SecretRepairReport {
  const report: SecretRepairReport = { repaired: [], symlinks: [], foreign: [], failed: [] };
  // Root is exempt from the ownership check: it may run a service account's daemon.
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const seen = new Set<string>();

  const check = (p: string, kind: "file" | "dir", st: Stats): void => {
    if (seen.has(p)) return;
    seen.add(p);
    if (uid !== undefined && uid !== 0 && st.uid !== uid) {
      report.foreign.push(p);
      log.error(
        `SECURITY: ${p} is owned by uid ${st.uid}, not this daemon's uid ${uid}. It holds credentials; another account controls it. Its mode was not changed. Fix its ownership.`,
      );
      return;
    }
    if (kind === "dir" ? !st.isDirectory() : !st.isFile()) return;
    const mode = st.mode & 0o777;
    if ((mode & 0o077) === 0) return;
    const next = mode & ~0o077;
    try {
      chmodNoFollow(p, next, st);
      report.repaired.push(p);
      log.warn(`Tightened ${kind === "dir" ? "directory" : "file"} ${p} from ${octal(mode)} to ${octal(next)} (it holds credentials).`);
    } catch (err) {
      report.failed.push(p);
      log.error(`Could not tighten ${p} (${octal(mode)}): ${describe(err)}. It holds credentials; make it owner-only.`);
    }
  };

  const symlink = (p: string): void => {
    if (seen.has(p)) return;
    seen.add(p);
    report.symlinks.push(p);
    log.warn(`${p} is a symlink; its permissions were not checked (links are never followed). Check what it points at is owner-only.`);
  };

  for (const entry of entries) {
    const st = lstatOrNull(entry.path, report, log);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      symlink(entry.path);
      continue;
    }
    if (entry.kind !== "tree") {
      check(entry.path, entry.kind, st);
      continue;
    }
    if (!st.isDirectory()) continue;
    let budget = TREE_ENTRY_LIMIT;
    const walk = (dir: string, dirStat: Stats): void => {
      check(dir, "dir", dirStat);
      if (report.foreign.includes(dir)) return;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch (err) {
        report.failed.push(dir);
        log.error(`Could not list ${dir}: ${describe(err)}`);
        return;
      }
      for (const name of names) {
        if (--budget < 0) return;
        const child = path.join(dir, name);
        const cst = lstatOrNull(child, report, log);
        if (!cst) continue;
        if (cst.isSymbolicLink()) symlink(child);
        else if (cst.isDirectory()) walk(child, cst);
        else if (cst.isFile() && !entry.publicFiles?.test(name)) check(child, "file", cst);
      }
    };
    walk(entry.path, st);
    if (budget < 0) log.warn(`${entry.path}: stopped checking after ${TREE_ENTRY_LIMIT} entries.`);
  }
  return report;
}

function lstatOrNull(p: string, report: SecretRepairReport, log: SecretRepairLog): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return null;
    report.failed.push(p);
    log.error(`Could not check ${p}: ${describe(err)}`);
    return null;
  }
}

/**
 * chmod `p` without following a link: open it O_NOFOLLOW (non-blocking, so a
 * FIFO can't hang us) and fchmod the descriptor, after checking it is the
 * same inode `expected` described. A file we may not open for reading is
 * chmod'ed by path once lstat has shown it is not a link.
 */
function chmodNoFollow(p: string, mode: number, expected?: Stats): void {
  let fd: number;
  try {
    fd = openSync(p, fsConstants.O_RDONLY | noFollow() | (fsConstants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (codeOf(err) !== "EACCES") throw err;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw Object.assign(new Error("became a symlink"), { code: "ELOOP" });
    fd = -1;
  }
  if (fd === -1) {
    // Owner without read permission: the path was just shown not to be a link.
    chmodSync(p, mode);
    return;
  }
  try {
    if (expected) {
      const now = fstatSync(fd);
      if (now.ino !== expected.ino || now.dev !== expected.dev) throw Object.assign(new Error("replaced while checking"), { code: "ESTALE" });
    }
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function describe(err: unknown): string {
  return codeOf(err) ?? (err instanceof Error ? err.message : String(err));
}

const octal = (mode: number) => `0${mode.toString(8).padStart(3, "0")}`;
