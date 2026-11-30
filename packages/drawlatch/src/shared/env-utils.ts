/**
 * .env file and secret-status utilities.
 *
 * Shared by the remote server (tool handlers, admin API) and the drawlatch CLI.
 * All functions use getEnvFilePath() from shared/config for path resolution.
 */

import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  callerEnvPrefix,
  envKeyOwnership,
  envKeyTakenBy,
  getEnvFilePath,
  isCallerEnvShadowed,
  isEnvKeyBlockedFor,
  SECRET_NAME_REGEX,
  shadowedCallerAliases,
  writeFileAtomic,
  type RemoteServerConfig,
  type CallerConfig,
} from './config.js';

// ── Caller prefix helpers ────────────────────────────────────────────────────

/**
 * Convert caller alias to env var prefix: "default" → "DEFAULT", "my-agent" → "MY_AGENT".
 * Lossy: see "Caller alias collisions" in shared/config.ts.
 */
export const callerToPrefix = callerEnvPrefix;

/** Get prefixed env var name: ("default", "GITHUB_TOKEN") → "DEFAULT_GITHUB_TOKEN" */
export function prefixedEnvVar(callerAlias: string, secretName: string): string {
  return `${callerEnvPrefix(callerAlias)}_${secretName}`;
}

// ── .env file I/O ────────────────────────────────────────────────────────────
//
// The daemon loads .env with dotenv at startup, so dotenv's grammar is the only
// one that matters. The reader is `dotenv.parse`, and the writer only ever
// emits a file that `dotenv.parse` reads back as exactly the map it meant to
// write. Anything it can't represent is rejected before anything is written.
//
// Only the values being set in a call are validated. Every other entry is
// carried through as dotenv reads it today: its original text when that still
// parses back to the same value, otherwise an equivalent form. So a file an
// older drawlatch wrote (whose values may now read back with a CR, say) stays
// writable. Comments and blank lines are not preserved: a rewrite emits one
// line per key.

/** Keys dotenv can read back (its `[\w.-]+`), minus anything else. */
const ENV_KEY_REGEX = /^[\w.-]+$/;

/**
 * Control characters a value may not contain: all C0 controls except
 * newline and tab, plus DEL. dotenv turns CR into LF, and process.env can't
 * hold NUL.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_VALUE_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/;

/** A lone UTF-16 surrogate, which UTF-8 can't encode (it would become U+FFFD). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * dotenv 17's line grammar (`LINE` in dotenv/lib/main.js), used only to find
 * each key's original text. Nothing trusts it: a carried line is used only if
 * `dotenv.parse` reads it back as the same value, and the whole file is
 * re-parsed before it is written.
 */
const DOTENV_LINE =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * Throw if `value` can't be stored in .env. `label` names the value in the
 * error (never the value itself).
 */
export function assertEnvValueStorable(label: string, value: unknown): asserts value is string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string (got ${value === null ? 'null' : typeof value}).`);
  }
  if (FORBIDDEN_VALUE_CHARS.test(value)) {
    throw new Error(
      `${label} contains a control character (only newline and tab are allowed). ` +
        `Encode binary material, for example as base64.`,
    );
  }
  if (LONE_SURROGATE.test(value)) {
    throw new Error(`${label} is not well-formed Unicode (it contains a lone surrogate).`);
  }
  if (serializeEnvValue('K', value) === undefined) {
    throw new Error(
      `${label} can't be stored in .env: no form of it reads back exactly (a multiline ` +
        `value with all three quote characters (' " \`) and a literal \\n or \\r, for ` +
        `example). Encode it, for example as base64, or keep it in the vault and ` +
        `reference it as \${vault:name}.`,
    );
  }
}

/** True if `a` and `b` have the same keys with the same values. */
function sameMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => Object.hasOwn(b, k) && b[k] === a[k]);
}

/** True if `line` parses as exactly `{ [key]: value }`. */
function readsBackAs(line: string, key: string, value: string): boolean {
  return sameMap(dotenv.parse(line), { [key]: value });
}

/**
 * The first `KEY=…` line that dotenv parses back to exactly `{ [key]: value }`,
 * or undefined when none does. Double quotes are tried late, because dotenv
 * expands `\n` and `\r` inside them and unescapes nothing else; the last
 * quoted form uses that expansion to write CR and LF as escapes. A value that
 * starts with a quote character is written unquoted only as a last resort: an
 * unclosed-looking quote at the start of a line can swallow the lines after it.
 */
function serializeEnvValue(key: string, value: string): string | undefined {
  const escaped = value.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  const quoted = [`'${value}'`, `\`${value}\``, `"${value}"`, `"${escaped}"`];
  const candidates = /^['"`]/.test(value) ? [...quoted, value] : [value, ...quoted];
  for (const candidate of candidates) {
    const line = `${key}=${candidate}`;
    if (readsBackAs(line, key, value)) return line;
  }
  return undefined;
}

/** The line for a value being set now: validated, then serialized. */
function newEntryLine(key: string, value: string): string {
  if (!ENV_KEY_REGEX.test(key)) throw new Error(`Invalid .env key "${key}"`);
  assertEnvValueStorable(`The value of ${key}`, value);
  const line = serializeEnvValue(key, value);
  if (line === undefined) throw new Error(`The value of ${key} can't be stored in .env.`);
  return line;
}

/**
 * The line for an entry already in the file: its original text if that still
 * reads back as the same value on its own, otherwise any form that does.
 */
function carriedEntryLine(key: string, value: string, original: string | undefined): string {
  if (original !== undefined && readsBackAs(original, key, value)) return original;
  const line = serializeEnvValue(key, value);
  if (line === undefined) {
    throw new Error(
      `The existing .env entry ${key} can't be rewritten so that it reads back the same. ` +
        `Fix or remove it in the file by hand.`,
    );
  }
  return line;
}

/** Each key's last `KEY=<value as written>` in `content` (dotenv: last wins). */
function originalEntryLines(content: string): Map<string, string> {
  const lines = new Map<string, string>();
  for (const m of content.replace(/\r\n?/g, '\n').matchAll(DOTENV_LINE)) {
    lines.set(m[1], `${m[1]}=${(m.at(2) ?? '').trim()}`);
  }
  return lines;
}

/** Join `lines` into a file and check that it reads back as exactly `vars`. */
function assembleEnv(vars: Record<string, string>, lines: string[]): string {
  const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
  if (!sameMap(dotenv.parse(content), vars)) {
    throw new Error('Refusing to write .env: it would not read back as written.');
  }
  return content;
}

/**
 * Serialize a map to .env content that dotenv reads back exactly, validating
 * every entry. Throws (naming the key, never the value) if any entry can't be
 * represented.
 */
export function serializeEnv(vars: Record<string, string>): string {
  return assembleEnv(
    vars,
    Object.entries(vars).map(([key, value]) => newEntryLine(key, value)),
  );
}

/** Load all vars from the .env file into a map (does NOT set process.env). */
export function loadEnvFile(): Record<string, string> {
  const envPath = getEnvFilePath();
  if (!fs.existsSync(envPath)) return {};
  return dotenv.parse(fs.readFileSync(envPath, 'utf-8'));
}

/**
 * Apply `updates` (empty string = delete) and `keysToRemove` to the .env
 * file and replace it atomically (0600 for a new file, the existing mode
 * otherwise). Validates the values being set first; entries already in the
 * file are carried through unchanged. On any error nothing is written. Does
 * not touch process.env. Returns the keys set and the keys removed.
 */
export function writeEnvUpdates(
  updates: Record<string, string>,
  keysToRemove: string[] = [],
): { set: Record<string, string>; removed: string[] } {
  const envPath = getEnvFilePath();
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : '';
  const vars = dotenv.parse(existing);
  const set: Record<string, string> = {};
  const removed: string[] = [...keysToRemove];

  for (const key of keysToRemove) Reflect.deleteProperty(vars, key);
  for (const [key, value] of Object.entries(updates)) {
    if (value === '') {
      Reflect.deleteProperty(vars, key);
      removed.push(key);
    } else {
      // Validates (and type-checks) before anything is applied.
      newEntryLine(key, value);
      vars[key] = value;
      set[key] = value;
    }
  }

  // First with carried entries' original text; if a hand-edited line then
  // runs into a neighbour (an unclosed quote, say) and the file doesn't read
  // back as intended, once more with every carried entry in the standard form.
  // If that fails too, assembleEnv throws and nothing is written.
  const originals = originalEntryLines(existing);
  const build = (keepOriginals: boolean) =>
    Object.entries(vars).map(([key, value]) =>
      Object.hasOwn(set, key)
        ? newEntryLine(key, value)
        : carriedEntryLine(key, value, keepOriginals ? originals.get(key) : undefined),
    );
  let content: string;
  try {
    content = assembleEnv(vars, build(true));
  } catch {
    content = assembleEnv(vars, build(false));
  }
  fs.mkdirSync(path.dirname(envPath), { recursive: true, mode: 0o700 });
  writeFileAtomic(envPath, content);
  return { set, removed };
}

/**
 * Write key-value pairs to .env. Empty string = delete.
 * Also updates process.env, once the file has been written.
 */
export function setEnvVars(updates: Record<string, string>): void {
  const { set, removed } = writeEnvUpdates(updates);
  for (const key of removed) Reflect.deleteProperty(process.env, key);
  for (const [key, value] of Object.entries(set)) process.env[key] = value;
}

// ── Secret status checks ─────────────────────────────────────────────────────

/**
 * Check if a secret is set for a caller.
 * Resolution: caller env mapping → prefixed env var.
 * Bare env var fallback intentionally removed to prevent cross-caller leakage.
 */
export function isSecretSetForCaller(
  secretName: string,
  callerAlias: string,
  callerEnv?: Record<string, string>,
): boolean {
  // 1. Check caller's env mapping (e.g., "GITHUB_TOKEN": "${DEFAULT_GITHUB_TOKEN}")
  if (callerEnv && secretName in callerEnv) {
    const mapping = callerEnv[secretName];
    const envMatch = /^\$\{(.+)\}$/.exec(mapping);
    if (envMatch) {
      // A shadowed caller (see shared/config.ts) resolves no env references:
      // the var it names may be the other caller's.
      if (isCallerEnvShadowed(callerAlias)) return false;
      // It's an env var reference — check if that var is set
      const varName = envMatch[1];
      if (isEnvKeyBlockedFor(callerAlias, varName)) return false;
      return process.env[varName] !== undefined && process.env[varName] !== '';
    }
    // It's a literal value
    return mapping !== '';
  }

  // 2. Check prefixed env var (e.g., DEFAULT_GITHUB_TOKEN), unless the prefix is another caller's
  if (isCallerEnvShadowed(callerAlias)) return false;
  const prefixed = prefixedEnvVar(callerAlias, secretName);
  if (isEnvKeyBlockedFor(callerAlias, prefixed)) return false;
  return process.env[prefixed] !== undefined && process.env[prefixed] !== '';
}

/** Valid secret names (defined in shared/config.ts, which also uses it). */
export { SECRET_NAME_REGEX } from './config.js';

/**
 * Set secrets for a caller with prefixed env vars.
 * Updates .env file, process.env, and caller's env mapping in config.
 * Returns boolean status per secret name.
 */
export function setCallerSecrets(
  secrets: Record<string, string>,
  callerAlias: string,
  config: RemoteServerConfig,
): { config: RemoteServerConfig; status: Record<string, boolean> } {
  const caller = config.callers[callerAlias] as CallerConfig | undefined;
  if (!caller) {
    throw new Error(`Unknown caller: ${callerAlias}`);
  }
  // Never write through a prefix another caller owns (see shared/config.ts).
  const owner = shadowedCallerAliases(config.callers).get(callerAlias);
  if (owner !== undefined) {
    throw new Error(
      `Caller "${callerAlias}" can't set secrets: its secret prefix ` +
        `${callerEnvPrefix(callerAlias)}_ belongs to caller "${owner}" (the aliases differ only ` +
        `in letter case or "-" versus "_"). Delete or rename one of them.`,
    );
  }

  const envUpdates: Record<string, string> = {};
  const status: Record<string, boolean> = {};

  // Validate every name and value first, so a bad entry fails the whole call
  // before the caller's env mapping or the .env file is touched.
  for (const [secretName, value] of Object.entries(secrets)) {
    if (!SECRET_NAME_REGEX.test(secretName)) {
      throw new Error(
        `Invalid secret name "${secretName}": must match ${SECRET_NAME_REGEX} ` +
          `(uppercase letters, digits, underscores; must start with a letter)`,
      );
    }
    if (value !== '') assertEnvValueStorable(`Secret "${secretName}"`, value);
  }

  // Never create, change or delete a full env key another caller owns or
  // could resolve (see "Env key claims" in shared/config.ts). Deleting only
  // checks ownership, so a caller can always drop a key it wrote. The other
  // caller isn't named: the agent path reaches this too.
  const { owners } = envKeyOwnership(config);
  for (const [secretName, value] of Object.entries(secrets)) {
    const key = prefixedEnvVar(callerAlias, secretName);
    const owner = owners.get(key);
    const taken =
      value === ''
        ? owner !== undefined && owner !== callerAlias
        : envKeyTakenBy(config, callerAlias, key, owners) !== undefined;
    if (taken) {
      throw new Error(
        `Secret "${secretName}" can't be set or deleted for caller "${callerAlias}": its env ` +
          `var ${key} is already used by another caller, so the two would share it. ` +
          'Nothing was changed.',
      );
    }
  }

  // The caller's new env mapping; applied only once .env has been written.
  let callerEnv: Record<string, string> = { ...caller.env };

  for (const [secretName, value] of Object.entries(secrets)) {
    const prefixed = prefixedEnvVar(callerAlias, secretName);

    if (value === '') {
      // Delete: remove from .env and caller env mapping
      envUpdates[prefixed] = '';
      const { [secretName]: _removed, ...rest } = callerEnv;
      callerEnv = rest;
      status[secretName] = false;
    } else {
      // Set: write prefixed env var and update caller env mapping
      envUpdates[prefixed] = value;
      callerEnv[secretName] = `\${${prefixed}}`;
      status[secretName] = true;
    }
  }

  // Write to .env file and set process.env
  setEnvVars(envUpdates);
  caller.env = callerEnv;

  return { config, status };
}
