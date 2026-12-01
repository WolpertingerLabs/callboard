/**
 * A background daemon's two files: its PID file and its log.
 *
 * Shared by `bin/drawlatch.js`, callboard's `bin/callboard.js` and callboard's
 * managed drawlatch daemon, so the rules live in one place.
 *
 * **PID file.** A PID alone names whatever process holds that number now, not
 * the daemon that wrote it: after a crash the number can be reused by an
 * unrelated process. So the file records who the daemon is, and nothing is
 * signalled unless the live process still matches:
 *
 * ```
 * <pid>
 * {"v":1,"start":"…","boot":"…","entry":"…","marker":"…"}
 * ```
 *
 * The first line is the bare PID, so an older CLI still reads it. `start` is
 * the process's start time (Linux: `/proc/<pid>/stat` field 22, with the boot
 * id; macOS and others: `ps -o lstart=`), `entry` the server script in its
 * argv, and `marker` an argv element naming the daemon's data dir, so two
 * daemons from one install (dev and prod, say) are told apart. A live PID
 * whose start time differs is stale: the file is removed and nothing is
 * signalled. A file in the old one-line format, or one whose start time can't
 * be read here, is checked by command line and by start time against the
 * file's own mtime (the daemon was running when the file was written, so a
 * process that started later can't be it); if that can't establish who it is,
 * the caller refuses to signal and says how to stop it by hand.
 *
 * **Log.** Opened owner-only (dir 0700, file 0600) without following a link,
 * and rotated by size with a fixed number of kept files: `<log>.1` … `<log>.N`
 * are renamed up one, and only `<log>.N` is ever unlinked. At open, an
 * oversized log is renamed aside. While the daemon runs,
 * {@link startLogSizeWatch} copies its own stdout log aside and truncates it
 * (the descriptor is shared with the daemon, so it can't be renamed out from
 * under it). Reads for display are bounded to the file's tail.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  ensureSecretDir,
  SECRET_DIR_MODE,
  SECRET_FILE_MODE,
  writeSecretFile,
} from './secret-file.js';

// ── PID file ──────────────────────────────────────────────────────────────

/** Who the daemon is: what its argv must contain. */
export interface DaemonIdentity {
  /** The server script, as passed to node. */
  entry: string;
  /** An argv element naming this daemon's data dir, e.g. `--callboard-daemon=/home/u/.callboard`. */
  marker: string;
  /**
   * The data dir a process with environment `env` would use (absolute), for
   * old PID files, whose daemons carry no marker. Read from
   * `/proc/<pid>/environ` where that is readable (Linux, same user).
   */
  dataDirOf?: (env: Record<string, string | undefined>) => string;
}

interface PidRecord {
  pid: number;
  start?: string;
  boot?: string;
  entry?: string;
  marker?: string;
}

export type PidFileState =
  /**
   * Not running: no PID file, or one naming a dead process, or one naming a
   * process shown not to be this daemon (`stale`). Removed, unless the read
   * was read-only and the process is alive (`kept`).
   */
  | { state: 'absent'; pid?: number; stale?: string; kept?: boolean }
  /** The daemon this file names is running. */
  | { state: 'running'; pid: number; record: PidRecord; mtimeMs: number }
  /** A live process holds the PID, but it couldn't be established that it is the daemon. */
  | {
      state: 'unverified';
      pid: number;
      reason: string;
      /** The command line seen, if it could be read. */
      command?: string;
      record: PidRecord;
      mtimeMs: number;
    };

export interface ReadPidOptions {
  /**
   * Never remove the file unless its process is dead (for `status` and other
   * reads that act on nothing). Default false: a stale file is removed too.
   */
  readOnly?: boolean;
}

/**
 * Slack for the old-format start-time check. The PID file is written right
 * after the spawn, so a little slack covers the write itself; more absorbs a
 * forward wall-clock step (an NTP correction, a resumed VM) between then and
 * now, which makes the daemon look younger than its file. Past it, the check
 * fails safe: "unverified", nothing signalled, nothing removed.
 *
 * Wide only where the old daemon's environment is also checked (Linux,
 * `/proc/<pid>/environ`), which tells two data dirs' daemons apart on its
 * own; elsewhere the start time carries that alone, so it stays tight.
 */
export function legacyStartSlackMs(platform: NodeJS.Platform = process.platform): number {
  return platform === 'linux' ? 15 * 60 * 1000 : 60 * 1000;
}

/** Whole-string PID: digits only, above 1, a safe integer. */
export function parsePid(raw: string): number | null {
  if (!/^[0-9]{1,10}$/.test(raw)) return null;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

/** Record `pid` as `identity`'s daemon, start time included, in a 0600 file. */
export function writePidFile(file: string, pid: number, identity: DaemonIdentity): void {
  const start = processStartToken(pid);
  const record = {
    v: 1,
    ...(start ? { start: start.start, ...(start.boot ? { boot: start.boot } : {}) } : {}),
    entry: identity.entry,
    marker: identity.marker,
  };
  writeSecretFile(file, `${pid}\n${JSON.stringify(record)}\n`);
}

/**
 * Read and verify the PID file. Removes it when it names a dead process and,
 * unless `readOnly`, when it is unreadable or names a live process shown not
 * to be the daemon. A process that may be the daemon is never "stale".
 */
export function readPidFile(
  file: string,
  identity: DaemonIdentity,
  options: ReadPidOptions = {},
): PidFileState {
  const { readOnly = false } = options;
  let raw: string;
  let mtimeMs: number;
  try {
    raw = fs.readFileSync(file, 'utf-8');
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return { state: 'absent' };
  }
  const record = parseRecord(raw);
  if (!record) {
    if (!readOnly) removePidFile(file);
    return { state: 'absent', stale: 'the PID file is not a PID', kept: readOnly };
  }
  const verdict = verifyProcess(record, mtimeMs, identity);
  if (verdict.state === 'dead') {
    removePidFile(file);
    return { state: 'absent', pid: record.pid };
  }
  if (verdict.state === 'stale') {
    if (!readOnly) removePidFile(file);
    return { state: 'absent', pid: record.pid, stale: verdict.reason, kept: readOnly };
  }
  if (verdict.state === 'unverified') {
    return {
      state: 'unverified',
      pid: record.pid,
      reason: verdict.reason,
      ...(verdict.command ? { command: verdict.command } : {}),
      record,
      mtimeMs,
    };
  }
  return { state: 'running', pid: record.pid, record, mtimeMs };
}

/**
 * Whether the process a `running` state named is still that same process:
 * false once it has exited or its PID has been taken by another process.
 */
export function isSameDaemon(
  running: Extract<PidFileState, { state: 'running' }>,
  identity: DaemonIdentity,
): boolean {
  return verifyProcess(running.record, running.mtimeMs, identity).state === 'match';
}

/**
 * Send `signal` to a `running` daemon after checking, once more, that it is
 * still the same process. Returns false (and sends nothing) otherwise.
 */
export function signalDaemon(
  running: Extract<PidFileState, { state: 'running' }>,
  identity: DaemonIdentity,
  signal: NodeJS.Signals,
): boolean {
  if (!isSameDaemon(running, identity)) return false;
  try {
    process.kill(running.pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** What to tell the user when a PID can't be verified. `startCommand`: e.g. `callboard start`. */
export function unverifiedAdvice(pid: number, pidFile: string, startCommand?: string): string[] {
  const then = startCommand ? `, then run: ${startCommand}` : '';
  return [
    `Check what it is: ps -p ${pid} -o pid,lstart,command`,
    `If it is the daemon, stop it with: kill ${pid}${then}`,
    `If it is not, remove the stale PID file: rm ${pidFile}${then}`,
  ];
}

export function removePidFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already gone
  }
}

function parseRecord(raw: string): PidRecord | null {
  const [first = '', second = ''] = raw.split('\n');
  const pid = parsePid(first.trim());
  if (pid === null) return null;
  const record: PidRecord = { pid };
  if (second.trim()) {
    try {
      const data = JSON.parse(second) as Record<string, unknown>;
      for (const key of ['start', 'boot', 'entry', 'marker'] as const) {
        const value = data[key];
        if (typeof value === 'string' && value) record[key] = value;
      }
    } catch {
      // Unparseable identity: checked like an old one-line file.
    }
  }
  return record;
}

type Verdict =
  | { state: 'match' }
  | { state: 'dead' }
  | { state: 'stale'; reason: string }
  | { state: 'unverified'; reason: string; command?: string };

/** The last three path components of the entry: `backend/dist/index.js`, `dist/remote/server.js`. */
function entryTail(entry: string): string {
  return entry.split(/[\\/]/).slice(-3).join('/');
}

function verifyProcess(record: PidRecord, mtimeMs: number, identity: DaemonIdentity): Verdict {
  if (!isAlive(record.pid)) return { state: 'dead' };

  // Recorded start time: decisive either way when it can be read here.
  if (record.start) {
    const now = processStartToken(record.pid);
    if (now) {
      if (now.start !== record.start || (record.boot && now.boot && now.boot !== record.boot)) {
        return { state: 'stale', reason: `PID ${record.pid} now belongs to a different process` };
      }
      return { state: 'match' };
    }
    if (!isAlive(record.pid)) return { state: 'dead' };
  }

  // No usable start time: check the command line, then when it started.
  const cmd = processCommandLine(record.pid);
  if (cmd === null) {
    if (!isAlive(record.pid)) return { state: 'dead' };
    return { state: 'unverified', reason: `could not read the command line of PID ${record.pid}` };
  }
  const args = Array.isArray(cmd) ? cmd : cmd.split(' ');
  const command = Array.isArray(cmd) ? cmd.join(' ') : cmd;
  const has = (arg: string): boolean =>
    Array.isArray(cmd) ? cmd.includes(arg) : ` ${cmd} `.includes(` ${arg} `);
  const markerPrefix = identity.marker.slice(0, identity.marker.indexOf('=') + 1);
  const markers = args.filter((a) => markerPrefix && a.startsWith(markerPrefix));
  const unverified = (reason: string): Verdict => ({ state: 'unverified', reason, command });
  const slack = legacyStartSlackMs();

  if (!has(record.entry ?? identity.entry) && !has(identity.entry)) {
    // The same daemon run from another install (a moved global prefix, a
    // different Node) may still be the one this file names: never "stale".
    const tail = entryTail(identity.entry);
    if (markers.length > 0 || args.some((a) => a.replace(/\\/g, '/').endsWith(`/${tail}`))) {
      if (markers.length > 0 && !markers.includes(identity.marker)) {
        return { state: 'stale', reason: `PID ${record.pid} is a daemon for another data dir` };
      }
      // Unless it started after the file was written: then the PID was
      // reused (after a reboot, say) and this file names nothing alive.
      const startedAt = processStartedAtMs(record.pid);
      if (startedAt !== null && startedAt > mtimeMs + slack) {
        return {
          state: 'stale',
          reason: `PID ${record.pid} started after its PID file was written`,
        };
      }
      return unverified(`PID ${record.pid} runs this daemon from a different install`);
    }
    return { state: 'stale', reason: `PID ${record.pid} is not this daemon` };
  }
  // A new-format record names its marker; an old one ran without any, so one
  // naming another data dir is that other daemon.
  if (record.marker ? !has(record.marker) : markers.some((m) => m !== identity.marker)) {
    if (markers.length > 0) {
      return { state: 'stale', reason: `PID ${record.pid} is a daemon for another data dir` };
    }
    return unverified(`PID ${record.pid} runs this daemon without its data-dir marker`);
  }
  // An old daemon has no marker: on Linux, check the data dir its environment
  // resolves to (dev and prod, or two HOMEs, share one install). The wide
  // Linux slack relies on this check, so an unreadable environment fails safe.
  if (markers.length === 0 && identity.dataDirOf && process.platform === 'linux') {
    const env = processEnvironment(record.pid);
    if (!env) {
      if (!isAlive(record.pid)) return { state: 'dead' };
      return unverified(`could not read the environment of PID ${record.pid}`);
    }
    if (!sameDir(identity.dataDirOf(env), identity.dataDirOf(process.env))) {
      return unverified(`PID ${record.pid} was started for another data dir`);
    }
  }
  const startedAt = processStartedAtMs(record.pid);
  if (startedAt === null) {
    return unverified(`could not read when PID ${record.pid} started`);
  }
  if (startedAt > mtimeMs + slack) {
    return unverified(`PID ${record.pid} started after its PID file was written`);
  }
  return { state: 'match' };
}

/** Same path, or (where both resolve) the same real directory: a symlink spelled differently. */
function sameDir(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/** `/proc/<pid>/environ` as a map, or null where it can't be read. */
function processEnvironment(pid: number): Record<string, string> | null {
  try {
    const env: Record<string, string> = {};
    for (const entry of fs.readFileSync(`/proc/${pid}/environ`, 'utf-8').split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Fields after the `(comm)` of /proc/<pid>/stat; comm may hold spaces and parens. */
function procStatFields(pid: number): string[] | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch {
    return null;
  }
}

/** A token that changes whenever the PID is reused, or null where none can be read. */
export function processStartToken(pid: number): { start: string; boot?: string } | null {
  if (process.platform === 'linux') {
    // Fields start at 3 (state); starttime is field 22, in clock ticks since boot.
    const start = procStatFields(pid)?.[22 - 3];
    if (!start || !/^\d+$/.test(start)) return null;
    let boot: string | undefined;
    try {
      boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim() || undefined;
    } catch {
      // No boot id: the start time alone.
    }
    return { start, ...(boot ? { boot } : {}) };
  }
  if (process.platform === 'win32') return null;
  const out = ps(pid, 'lstart=');
  return out ? { start: out } : null;
}

/** argv as a list (Linux), or the space-joined command line (`ps`), or null. */
function processCommandLine(pid: number): string[] | string | null {
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
      if (raw) return raw.replace(/\0$/, '').split('\0');
    } catch {
      // Fall through to ps.
    }
  }
  if (process.platform === 'win32') return null;
  return ps(pid, 'command=');
}

/** Wall-clock start of `pid` in ms, to about a second, or null. */
function processStartedAtMs(pid: number): number | null {
  if (process.platform === 'linux') {
    const ticks = Number(procStatFields(pid)?.[22 - 3]);
    try {
      const uptime = Number(fs.readFileSync('/proc/uptime', 'utf-8').split(' ')[0]);
      // USER_HZ is 100 on every Linux architecture Node supports.
      if (Number.isFinite(ticks) && Number.isFinite(uptime)) {
        return Date.now() - (uptime - ticks / 100) * 1000;
      }
    } catch {
      // Fall through to ps.
    }
  }
  if (process.platform === 'win32') return null;
  const etime = ps(pid, 'etime=');
  const m = etime?.match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, d = '0', h = '0', min, s] = m;
  const elapsed = ((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s);
  return Date.now() - elapsed * 1000;
}

function ps(pid: number, format: string): string | null {
  try {
    const out = execFileSync('ps', ['-ww', '-o', format, '-p', String(pid)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      // A fixed locale and zone, so a recorded start time compares equal later.
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

// ── Log ───────────────────────────────────────────────────────────────────

/** A log rotates at this size... */
export const LOG_MAX_BYTES = 10 * 1024 * 1024;
/** ...keeping this many old logs (`<log>.1` … `<log>.N`). */
export const LOG_KEEP = 5;

export interface LogRotation {
  maxBytes?: number;
  keep?: number;
}

const noFollow = (): number => ('O_NOFOLLOW' in fs.constants ? fs.constants.O_NOFOLLOW : 0);

/**
 * Open a daemon's log for appending: the dir 0700, the file 0600 (both
 * tightened if they already exist), never through a symlink. An oversized log
 * is rotated first. Returns the descriptor for the daemon's stdout/stderr.
 */
export function openDaemonLog(file: string, rotation: LogRotation = {}): number {
  const dir = path.dirname(file);
  ensureSecretDir(dir);
  tightenOwned(dir, SECRET_DIR_MODE, fs.constants.O_RDONLY);
  try {
    const st = fs.lstatSync(file);
    if (st.isFile() && st.size >= (rotation.maxBytes ?? LOG_MAX_BYTES)) {
      tightenOwned(file, SECRET_FILE_MODE, fs.constants.O_RDONLY);
      shiftRotated(file, rotation.keep ?? LOG_KEEP);
      fs.renameSync(file, `${file}.1`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow(),
    SECRET_FILE_MODE,
  );
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    if ((st.mode & 0o777) !== SECRET_FILE_MODE) fs.fchmodSync(fd, SECRET_FILE_MODE);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  return fd;
}

/** The names a log rotates through, oldest last. Only these are ever unlinked. */
export function rotatedLogNames(file: string, keep: number = LOG_KEEP): string[] {
  return Array.from({ length: keep }, (_, i) => `${file}.${i + 1}`);
}

/** Make room for a new `<log>.1`: drop `<log>.N`, rename each `<log>.i` to `<log>.i+1`. */
function shiftRotated(file: string, keep: number): void {
  const names = rotatedLogNames(file, Math.max(1, keep));
  ignoreMissing(() => fs.unlinkSync(names[names.length - 1]));
  for (let i = names.length - 2; i >= 0; i--) {
    ignoreMissing(() => fs.renameSync(names[i], names[i + 1]));
  }
}

/**
 * Bound the log this process writes to through `fd` (its stdout, by
 * default). Every `intervalMs` it checks the size; past `maxBytes` it copies
 * the log to `<log>.1` (shifting older ones) and truncates it in place, since
 * the descriptor is shared and a rename would leave the daemon writing to the
 * renamed file. Does nothing unless `fd` really is `file`, and stops if the
 * file at that path is ever replaced. Returns a stop function.
 *
 * Line-safe for this process's own (synchronous) writes. Another process
 * writing to the same file could lose a line written between the copy and the
 * truncate, so daemons don't hand fd 1/2 to children (guard tests in both
 * packages).
 */
export function startLogSizeWatch(
  file: string,
  options: LogRotation & { fd?: number; intervalMs?: number } = {},
): () => void {
  const { fd = 1, intervalMs = 60_000 } = options;
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const keep = options.keep ?? LOG_KEEP;
  const sameFile = (): boolean => {
    try {
      const a = fs.fstatSync(fd);
      const b = fs.lstatSync(file);
      return b.isFile() && a.ino === b.ino && a.dev === b.dev;
    } catch {
      return false;
    }
  };
  if (!sameFile()) return () => undefined;
  const check = (): void => {
    try {
      if (!sameFile()) {
        clearInterval(timer);
        return;
      }
      if (fs.fstatSync(fd).size < maxBytes) return;
      rotateInPlace(file, fd, keep);
    } catch {
      // Best effort: a failed rotation is retried at the next check.
    }
  };
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Copy `file` to `<file>.1` (0600) and truncate it through `fd`. */
export function rotateInPlace(file: string, fd: number, keep: number = LOG_KEEP): void {
  shiftRotated(file, keep);
  const dest = `${file}.1`;
  const out = fs.openSync(
    dest,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow(),
    SECRET_FILE_MODE,
  );
  try {
    fs.fchmodSync(out, SECRET_FILE_MODE);
    const src = fs.openSync(file, fs.constants.O_RDONLY | noFollow());
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let pos = 0;
      for (;;) {
        const n = fs.readSync(src, buf, 0, buf.length, pos);
        if (n === 0) break;
        fs.writeSync(out, buf, 0, n);
        pos += n;
      }
    } finally {
      fs.closeSync(src);
    }
  } finally {
    fs.closeSync(out);
  }
  fs.ftruncateSync(fd, 0);
}

/** Default bound for {@link readLogTail}. */
export const LOG_TAIL_MAX_BYTES = 1024 * 1024;

/**
 * The last `lines` lines of `file`, reading at most `maxBytes` from its end
 * (a line cut by that bound is dropped). Never reads the whole file.
 */
export function readLogTail(
  file: string,
  lines: number,
  maxBytes: number = LOG_TAIL_MAX_BYTES,
): string[] {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow());
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    let all = buf.subarray(0, read).toString('utf-8').split('\n');
    if (start > 0) all = all.slice(1);
    if (all.length > 0 && all[all.length - 1] === '') all.pop();
    return lines > 0 ? all.slice(-lines) : [];
  } finally {
    fs.closeSync(fd);
  }
}

function tightenOwned(p: string, mode: number, flags: number): void {
  let fd: number;
  try {
    fd = fs.openSync(p, flags | noFollow());
  } catch {
    return;
  }
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid) return;
    if ((st.mode & 0o777 & ~mode) !== 0) fs.fchmodSync(fd, st.mode & 0o777 & mode);
  } finally {
    fs.closeSync(fd);
  }
}

function ignoreMissing(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
