/**
 * Where a caller alias becomes a filesystem path. Every caller-derived path in
 * drawlatch (key directories under keys/callers, the per-caller audit log
 * directories, a co-located callboard's callers directory) is built here:
 *
 * - the alias must be a string of at most MAX_CALLER_ALIAS_CHARS that matches
 *   CALLER_ALIAS_REGEX, so it is one plain path segment;
 * - the result must not be a symlink, live or dangling;
 * - if it exists, its resolved parent must be the resolved root. A symlinked
 *   root is accepted: only the per-caller entry is checked.
 *
 * Writes into a caller directory go through `writeNewFile` (O_EXCL|O_NOFOLLOW)
 * or `replaceFile` (a new temp file renamed into place, which replaces a
 * symlink rather than following it).
 *
 * Node has no openat(), so a narrow race remains between checking the
 * directory and opening a file in it. Anyone able to win it can already write
 * into the config dir.
 *
 * Errors are `UnsafeCallerPathError` and never include a path.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { CALLER_ALIAS_REGEX } from './config.js';

export const MAX_CALLER_ALIAS_CHARS = 128;

export class UnsafeCallerPathError extends Error {
  constructor(reason: string) {
    super(`Invalid caller path: ${reason}`);
    this.name = 'UnsafeCallerPathError';
  }
}

/** drawlatch's caller alias rule: one plain path segment. */
export function isValidCallerAlias(alias: unknown): alias is string {
  return (
    typeof alias === 'string' &&
    alias.length <= MAX_CALLER_ALIAS_CHARS &&
    CALLER_ALIAS_REGEX.test(alias)
  );
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * `<root>/<alias>`, refused if the alias is not a valid caller alias, the
 * entry is a symlink (dangling or not), or it resolves anywhere but directly
 * under `root`. A missing entry is returned as is.
 */
export function callerChildPath(root: string, alias: unknown): string {
  if (!isValidCallerAlias(alias)) {
    throw new UnsafeCallerPathError('alias is not a valid caller alias');
  }
  const p = path.join(root, alias);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(p);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return p;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new UnsafeCallerPathError(`caller directory for "${alias}" is a symlink`);
  }
  if (path.dirname(fs.realpathSync(p)) !== fs.realpathSync(root)) {
    throw new UnsafeCallerPathError(`caller directory for "${alias}" is outside its root`);
  }
  return p;
}

/**
 * Create `<root>/<alias>` (0700) if needed and return it, refusing anything
 * `callerChildPath` refuses. Checked again after mkdir, so a symlink planted
 * before the mkdir is refused rather than reused.
 */
export function ensureCallerDir(root: string, alias: unknown): string {
  const p = callerChildPath(root, alias);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(p, { mode: 0o700 });
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') throw err;
  }
  const checked = callerChildPath(root, alias);
  if (!fs.lstatSync(checked).isDirectory()) {
    throw new UnsafeCallerPathError(
      `caller directory for "${path.basename(checked)}" is not a directory`,
    );
  }
  return checked;
}

/**
 * Create `file` with `data` and `mode`. Fails with EEXIST if anything is at
 * `file` already, symlinks (dangling ones too) included.
 */
export function writeNewFile(file: string, data: string | Buffer, mode: number): void {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, mode);
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw err;
  }
  fs.closeSync(fd);
}

/**
 * Atomically replace `<dir>/<name>`: write a new temp file in `dir`, then
 * rename it over `name`. A symlink at `name` is replaced, not written through.
 */
export function replaceFile(dir: string, name: string, data: string | Buffer, mode: number): void {
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  writeNewFile(tmp, data, mode);
  try {
    fs.renameSync(tmp, path.join(dir, name));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Remove `<root>/<alias>` recursively. Returns false if it was absent. Refuses
 * anything `callerChildPath` refuses, so a symlink is never followed.
 */
export function removeCallerDir(root: string, alias: unknown): boolean {
  const p = callerChildPath(root, alias);
  if (!fs.existsSync(p)) return false;
  fs.rmSync(p, { recursive: true, force: true });
  return true;
}
