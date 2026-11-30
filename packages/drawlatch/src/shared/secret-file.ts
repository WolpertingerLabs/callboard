/**
 * Secret-bearing files and directories: the one place their modes are decided.
 *
 * Everything under the config dir that holds a credential (.env, the two
 * configs, private keys, the vault and its key, the sessions store, the
 * event-stream token, the audit log) is 0600, and every directory holding
 * them is 0700. Public keys (`*.pub.pem`) are the only exception.
 *
 * - **Writes** (`writeSecretFile`): a fresh temp file next to the target,
 *   fchmod'ed to exactly 0600 (open()'s mode is umask-filtered, and the rename
 *   keeps the temp file's inode, so an old file's loose mode never carries
 *   over), then renamed over it. A 0644 file rewritten here ends 0600.
 * - **Repair** (`repairSecretModes`, run by the daemon at startup over
 *   `secret-inventory.ts`): group and other bits are stripped and each repair
 *   is logged by path, never by contents. Links are never followed (lstat
 *   first, then fchmod through an O_NOFOLLOW descriptor checked against it)
 *   and are skipped with a warning; anything owned by another user is
 *   reported loudly and left alone.
 *
 * `secret-file.guard.test.ts` fails if a new writer spells out 0600/0700 for
 * itself instead of using this module.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Owner read/write only. */
export const SECRET_FILE_MODE = 0o600;
/** Owner only. */
export const SECRET_DIR_MODE = 0o700;

// Undefined on Windows, whatever the typings say. Read when used, not at
// load, so a host's partial `fs` mock without `constants` can still import us.
const noFollow = (): number => ('O_NOFOLLOW' in fs.constants ? fs.constants.O_NOFOLLOW : 0);
const nonBlock = (): number => ('O_NONBLOCK' in fs.constants ? fs.constants.O_NONBLOCK : 0);

/** Create `dir` (and missing parents) 0700; a directory this call creates is chmod'ed exactly. */
export function ensureSecretDir(dir: string): void {
  const first = fs.mkdirSync(dir, { recursive: true, mode: SECRET_DIR_MODE });
  if (first === undefined) return;
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    chmodNoFollow(p, SECRET_DIR_MODE);
    if (p === path.resolve(first) || p === path.dirname(p)) break;
  }
}

/** Directories already warned about (the in-place fallback below). */
const nonAtomicWarned = new Set<string>();

/**
 * Replace `file` atomically with `data`, mode exactly 0600: write a temp file
 * next to it, fchmod and fsync it, then rename it over the target, so a reader
 * (or a crash) never sees a partial file.
 *
 * - A symlinked `file` is written through: the link's real target is
 *   replaced (temp file in the target's directory), the link is kept. A
 *   dangling link is created through, 0600.
 * - Any failure removes the temp file and leaves the old content in place.
 * - If the temp file can't be created because the directory isn't writable
 *   (EACCES/EPERM) while the file is, it falls back to writing the file in
 *   place with a one-time warning (not atomic, still fchmod'ed to 0600), so a
 *   setup that used to work keeps working.
 */
export function writeSecretFile(file: string, data: string | Buffer): void {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    if (isSymlink(file)) {
      writeSecretFileInPlace(file, data);
      return;
    }
  }
  const dir = path.dirname(target);
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let fd: number;
  try {
    fd = fs.openSync(
      tmp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow(),
      SECRET_FILE_MODE,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === 'EACCES' || code === 'EPERM') && fs.existsSync(target)) {
      if (!nonAtomicWarned.has(dir)) {
        nonAtomicWarned.add(dir);
        console.warn(
          `[config] ${dir} is not writable, so ${path.basename(target)} is written in place (not atomic).`,
        );
      }
      writeSecretFileInPlace(target, data);
      return;
    }
    throw err;
  }
  try {
    try {
      fs.fchmodSync(fd, SECRET_FILE_MODE);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8');
      for (let off = 0; off < buf.length; ) {
        off += fs.writeSync(fd, buf, off, buf.length - off);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Write `data` into `file` in place (following links), fchmod'ed to 0600. Not atomic. */
export function writeSecretFileInPlace(file: string, data: string | Buffer): void {
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC,
    SECRET_FILE_MODE,
  );
  try {
    fs.fchmodSync(fd, SECRET_FILE_MODE);
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

// ── Startup repair ──────────────────────────────────────────────────────────

/**
 * One inventory item. A `tree` is walked without following links: its
 * directories are checked as `dir`, its files as `file`, except names matching
 * `publicFiles`.
 */
export interface SecretPathEntry {
  path: string;
  kind: 'file' | 'dir' | 'tree';
  publicFiles?: RegExp;
}

export interface SecretRepairLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SecretRepairReport {
  repaired: string[];
  symlinks: string[];
  foreign: string[];
  failed: string[];
}

const TREE_ENTRY_LIMIT = 20_000;

/** Tighten every inventory entry with group or other bits. Never throws. */
export function repairSecretModes(
  entries: readonly SecretPathEntry[],
  log: SecretRepairLog,
  options: { uid?: number } = {},
): SecretRepairReport {
  const report: SecretRepairReport = { repaired: [], symlinks: [], foreign: [], failed: [] };
  // Root is exempt from the ownership check: it may run a service account's daemon.
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const seen = new Set<string>();

  const check = (p: string, kind: 'file' | 'dir', st: fs.Stats): boolean => {
    if (seen.has(p)) return true;
    seen.add(p);
    if (uid !== undefined && uid !== 0 && st.uid !== uid) {
      report.foreign.push(p);
      log.error(
        `SECURITY: ${p} is owned by uid ${st.uid}, not this daemon's uid ${uid}. It holds credentials; another account controls it. Its mode was not changed. Fix its ownership.`,
      );
      return false;
    }
    if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) return true;
    const mode = st.mode & 0o777;
    if ((mode & 0o077) === 0) return true;
    const next = mode & ~0o077;
    try {
      chmodNoFollow(p, next, st);
      report.repaired.push(p);
      log.warn(
        `Tightened ${kind === 'dir' ? 'directory' : 'file'} ${p} from ${octal(mode)} to ${octal(next)} (it holds credentials).`,
      );
    } catch (err) {
      report.failed.push(p);
      log.error(`Could not tighten ${p} (${octal(mode)}): ${describe(err)}. Make it owner-only.`);
    }
    return true;
  };

  const symlink = (p: string): void => {
    if (seen.has(p)) return;
    seen.add(p);
    report.symlinks.push(p);
    log.warn(
      `${p} is a symlink; its permissions were not checked (links are never followed). Check what it points at is owner-only.`,
    );
  };

  for (const entry of entries) {
    const st = lstatOrNull(entry.path, report, log);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      symlink(entry.path);
      continue;
    }
    if (entry.kind !== 'tree') {
      check(entry.path, entry.kind, st);
      continue;
    }
    if (!st.isDirectory()) continue;
    let budget = TREE_ENTRY_LIMIT;
    const walk = (dir: string, dirStat: fs.Stats): void => {
      if (!check(dir, 'dir', dirStat)) return;
      let names: string[];
      try {
        names = fs.readdirSync(dir);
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
        else if (cst.isFile() && !entry.publicFiles?.test(name)) check(child, 'file', cst);
      }
    };
    walk(entry.path, st);
    if (budget < 0) log.warn(`${entry.path}: stopped checking after ${TREE_ENTRY_LIMIT} entries.`);
  }
  return report;
}

function lstatOrNull(p: string, report: SecretRepairReport, log: SecretRepairLog): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    report.failed.push(p);
    log.error(`Could not check ${p}: ${describe(err)}`);
    return null;
  }
}

/**
 * chmod `p` without following a link: fchmod an O_NOFOLLOW descriptor
 * (non-blocking, so a FIFO can't hang us), after checking it is the inode
 * `expected` described. A file the owner may not read is chmod'ed by path
 * once lstat has shown it is not a link.
 */
function chmodNoFollow(p: string, mode: number, expected?: fs.Stats): void {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | noFollow() | nonBlock());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EACCES') throw err;
    if (fs.lstatSync(p).isSymbolicLink()) {
      throw Object.assign(new Error('became a symlink'), { code: 'ELOOP' });
    }
    fs.chmodSync(p, mode);
    return;
  }
  try {
    if (expected) {
      const now = fs.fstatSync(fd);
      if (now.ino !== expected.ino || now.dev !== expected.dev) {
        throw Object.assign(new Error('replaced while checking'), { code: 'ESTALE' });
      }
    }
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) return (err as NodeJS.ErrnoException).code ?? err.message;
  return String(err);
}

const octal = (mode: number): string => `0${mode.toString(8).padStart(3, '0')}`;
