/**
 * Where a drawlatch caller alias (or a connection alias under it) becomes a
 * filesystem path. Every such path in the backend is built here:
 *
 * - a caller alias must match drawlatch's own `CALLER_ALIAS_REGEX`;
 * - a connection alias (event source) must be one plain path segment;
 * - the result must not be a symlink (even a dangling one), and if it exists
 *   its resolved parent must be the resolved root.
 *
 * Failures throw `InvalidCallerAliasError`.
 */
import { lstatSync, realpathSync } from "fs";
import type { Stats } from "fs";
import { dirname, join } from "path";
import { CALLER_ALIAS_REGEX } from "@wolpertingerlabs/drawlatch/remote/caller-bootstrap";

export class InvalidCallerAliasError extends Error {
  constructor(message = "Invalid caller alias") {
    super(message);
    this.name = "InvalidCallerAliasError";
  }
}

/** drawlatch's caller-alias rule. */
export function isValidCallerAlias(alias: unknown): alias is string {
  return typeof alias === "string" && CALLER_ALIAS_REGEX.test(alias);
}

/** One plain path segment: non-empty, not `.`/`..`, no separators or NUL. */
export function isSafePathSegment(segment: unknown): segment is string {
  return typeof segment === "string" && segment !== "" && segment !== "." && segment !== ".." && !/[/\\\0]/.test(segment);
}

/**
 * `join(root, segment)`, refused if it is a symlink (dangling or not, as the
 * agent guard does) or otherwise resolves anywhere but directly under `root`.
 */
function containedChild(root: string, segment: string, what: string): string {
  const path = join(root, segment);
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return path;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new InvalidCallerAliasError(`${what} path for "${segment}" is a symlink; refusing to follow it`);
  }
  if (dirname(realpathSync(path)) !== realpathSync(root)) {
    throw new InvalidCallerAliasError(`${what} path for "${segment}" resolves outside ${root}`);
  }
  return path;
}

/** `{root}/{callerAlias}`, for any per-caller directory root. */
export function callerChildDir(root: string, callerAlias: unknown): string {
  if (!isValidCallerAlias(callerAlias)) throw new InvalidCallerAliasError();
  return containedChild(root, callerAlias, "Caller");
}

/** `{configDir}/keys/callers/{alias}` — a caller's key directory. */
export function callerKeysDir(configDir: string, alias: unknown): string {
  return callerChildDir(join(configDir, "keys", "callers"), alias);
}

/** `{callerDir}/{source}` — a connection's directory under a caller's. */
export function connectionChildDir(callerDir: string, source: unknown): string {
  if (!isSafePathSegment(source)) throw new InvalidCallerAliasError("Invalid connection alias");
  return containedChild(callerDir, source, "Connection");
}
