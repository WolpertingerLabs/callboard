/**
 * Local-client guard for the all-caller event stream (`GET /events/stream`).
 *
 * The stream carries every ingested event for every caller, so a loopback
 * socket is not enough: a DNS-rebinding web page also connects from loopback.
 * A request must pass, in order:
 *
 *   1. a direct loopback connection with no forwarding header
 *      ({@link isDirectLoopbackClient} in server.ts),
 *   2. a Host that is a loopback name or address with the port the connection
 *      actually reached,
 *   3. no foreign Origin and no cross-site / same-site `Sec-Fetch-Site`,
 *   4. `Authorization: Bearer <token>`, where the token is the random value the
 *      daemon writes at each start to `<config dir>/events-stream.token`
 *      (mode 0600). Local clients (`drawlatch watch`) read it from there.
 *
 * The token is issued only once the daemon is listening, so a second start
 * that fails to bind (port in use) leaves the running daemon's token alone.
 *
 * The daemon refuses to issue a token (and the stream answers 503) when the
 * config dir is group- or world-writable or owned by another user, since
 * someone else could then replace the file. It also removes a token file left
 * by an earlier start, so a stale token can't be used. Parent directories of
 * the config dir are not checked.
 */
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';

import { getConfigDir } from '../shared/config.js';

export const LOCAL_STREAM_TOKEN_FILE = 'events-stream.token';

export function getLocalStreamTokenPath(dir: string = getConfigDir()): string {
  return path.join(dir, LOCAL_STREAM_TOKEN_FILE);
}

/**
 * Why `dir` is unsafe to hold the token, or null if it is safe. Follows a
 * symlinked config dir to the real directory and checks that one.
 */
export function configDirProblem(dir: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch (err) {
    return `cannot stat config dir: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!st.isDirectory()) return 'config dir is not a directory';
  // POSIX permission bits and owners don't apply on Windows.
  if (process.platform === 'win32') return null;
  if ((st.mode & 0o022) !== 0) {
    return `config dir is group- or world-writable (mode ${(st.mode & 0o777).toString(8)})`;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) {
    return `config dir is owned by uid ${st.uid}, not ${uid}`;
  }
  return null;
}

export type IssueResult = { ok: true; token: string } | { ok: false; reason: string };

/**
 * Generate a fresh token and atomically write it to the token file (0600).
 * The temp file is created with O_EXCL and renamed over the target, so a
 * symlink planted at the target is replaced, never written through.
 */
export function issueLocalStreamToken(dir: string = getConfigDir()): IssueResult {
  const problem = configDirProblem(dir);
  if (problem) return { ok: false, reason: problem };

  const token = randomBytes(32).toString('base64url');
  const file = getLocalStreamTokenPath(dir);
  const tmp = path.join(
    dir,
    `.${LOCAL_STREAM_TOKEN_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const { O_CREAT, O_EXCL, O_WRONLY } = fs.constants;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, O_CREAT | O_EXCL | O_WRONLY, 0o600);
    fs.writeSync(fd, `${token}\n`);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already failing */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* may not exist */
    }
    return {
      ok: false,
      reason: `cannot write token file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, token };
}

/**
 * Remove the token file by exact name. `unlink` never follows a symlink, so a
 * link planted at the path is removed rather than its target. Errors (no file,
 * a directory in its place) are ignored.
 */
export function removeLocalStreamToken(dir: string = getConfigDir()): void {
  try {
    fs.unlinkSync(getLocalStreamTokenPath(dir));
  } catch {
    /* nothing to remove */
  }
}

/**
 * Issue the token once `server` is listening, and return a getter for it
 * (null until then, and null if it couldn't be issued). If the server never
 * starts listening (EADDRINUSE, EACCES), the token file is never touched.
 * When the config dir is unsafe, a token file from an earlier start is
 * removed and the reason is logged.
 */
export function issueLocalStreamTokenOnListen(
  server: Server,
  dir: string = getConfigDir(),
  log: (message: string) => void = (m) => console.error(m),
): () => string | null {
  let token: string | null = null;
  server.once('listening', () => {
    const issued = issueLocalStreamToken(dir);
    if (issued.ok) {
      token = issued.token;
      return;
    }
    if (configDirProblem(dir) !== null) removeLocalStreamToken(dir);
    log(
      `[remote] Event stream disabled: ${issued.reason}. ` +
        'Fix the config dir (chmod go-w, owned by this user) and restart.',
    );
  });
  return () => token;
}

/**
 * Log helper for refused stream requests: at most one line per reason per
 * window, with a count of the lines it held back.
 */
export function createRefusalLogger(
  log: (message: string) => void = (m) => console.warn(m),
  windowMs = 60_000,
  now: () => number = Date.now,
): (reason: string) => void {
  const state = new Map<string, { last: number; suppressed: number }>();
  return (reason) => {
    const t = now();
    const entry = state.get(reason);
    if (entry && t - entry.last < windowMs) {
      entry.suppressed++;
      return;
    }
    const held = entry?.suppressed ?? 0;
    state.set(reason, { last: t, suppressed: 0 });
    log(
      `[remote] Refused /events/stream request (${reason} check)` +
        (held > 0 ? `; ${held} more refused for this reason in the last minute` : ''),
    );
  };
}

/** Read the token a running daemon wrote, or null if there is none. */
export function readLocalStreamToken(dir: string = getConfigDir()): string | null {
  try {
    const value = fs.readFileSync(getLocalStreamTokenPath(dir), 'utf8').trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** The token from an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ ]+([^\s]+)[ ]*$/i.exec(header);
  return match ? match[1] : null;
}

/** Constant-time comparison (hashing first makes the lengths equal). */
export function tokensMatch(expected: string, presented: string): boolean {
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(presented, 'utf8').digest();
  return timingSafeEqual(a, b);
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * True when a Host header names this machine by a loopback name or address
 * and carries the port the connection reached. A port may be omitted only
 * when that port is 80. Any other name (including a rebinding attacker's
 * domain that resolves to 127.0.0.1) is refused.
 */
export function isLoopbackHostHeader(host: string | undefined, localPort: number): boolean {
  if (typeof host !== 'string' || host.length === 0) return false;
  const value = host.toLowerCase();
  let name: string;
  let port: string | undefined;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return false;
    name = value.slice(0, end + 1);
    const rest = value.slice(end + 1);
    if (rest === '') port = undefined;
    else if (rest.startsWith(':')) port = rest.slice(1);
    else return false;
  } else {
    const parts = value.split(':');
    if (parts.length > 2) return false;
    name = parts[0];
    port = parts[1];
  }
  if (!LOOPBACK_HOSTNAMES.has(name)) return false;
  if (port === undefined) return localPort === 80;
  if (!/^[0-9]{1,5}$/.test(port)) return false;
  return Number(port) === localPort;
}

/** True for an Origin that is exactly `http://<loopback name>:<localPort>`. */
export function isLoopbackOrigin(origin: string, localPort: number): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.origin !== origin.toLowerCase()) return false;
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) return false;
  const port = url.port === '' ? 80 : Number(url.port);
  return port === localPort;
}

export interface LocalRequestHeaders {
  host?: string;
  origin?: string;
  'sec-fetch-site'?: string;
}

/**
 * Why the request's browser-facing headers rule it out, or null if they pass:
 * a non-loopback Host, a foreign Origin, or a `Sec-Fetch-Site` other than
 * `same-origin` / `none`. (`same-site` is refused too: another port on
 * localhost is the same site.)
 */
export function localHeaderProblem(
  headers: LocalRequestHeaders,
  localPort: number | undefined,
): string | null {
  if (localPort === undefined) return 'unknown local port';
  if (!isLoopbackHostHeader(headers.host, localPort)) return 'host';
  if (headers.origin !== undefined && !isLoopbackOrigin(headers.origin, localPort)) {
    return 'origin';
  }
  const site = headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return 'sec-fetch-site';
  return null;
}
