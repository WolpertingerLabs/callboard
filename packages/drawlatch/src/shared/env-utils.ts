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
  getEnvFilePath,
  writeFileAtomic,
  type RemoteServerConfig,
  type CallerConfig,
} from './config.js';

// ── Caller prefix helpers ────────────────────────────────────────────────────

/** Convert caller alias to env var prefix: "default" → "DEFAULT", "my-agent" → "MY_AGENT" */
export function callerToPrefix(callerAlias: string): string {
  return callerAlias.toUpperCase().replace(/-/g, '_');
}

/** Get prefixed env var name: ("default", "GITHUB_TOKEN") → "DEFAULT_GITHUB_TOKEN" */
export function prefixedEnvVar(callerAlias: string, secretName: string): string {
  return `${callerToPrefix(callerAlias)}_${secretName}`;
}

// ── .env file I/O ────────────────────────────────────────────────────────────
//
// The daemon loads .env with dotenv at startup, so dotenv's grammar is the only
// one that matters. The reader is `dotenv.parse`, and the writer only ever
// emits a file that `dotenv.parse` reads back as exactly the map it meant to
// write. Anything it can't represent is rejected before anything is written.
//
// Comments and blank lines are not preserved: a rewrite emits one line per key.

/** Keys dotenv can read back (its `[\w.-]+`), minus anything else. */
const ENV_KEY_REGEX = /^[\w.-]+$/;

/**
 * Control characters a value may not contain: all C0 controls except
 * newline and tab, plus DEL. dotenv turns CR into LF, and process.env can't
 * hold NUL.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_VALUE_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/;

/**
 * Throw if `value` contains a character that can't be stored in .env.
 * `label` names the value in the error (never the value itself).
 */
export function assertEnvValueStorable(label: string, value: string): void {
  if (FORBIDDEN_VALUE_CHARS.test(value)) {
    throw new Error(
      `${label} contains a control character (only newline and tab are allowed). ` +
        `Encode binary material, for example as base64.`,
    );
  }
  if (serializeEnvValue('K', value) === undefined) {
    throw new Error(
      `${label} can't be stored in .env: a multiline value may not contain all three ` +
        `quote characters (' " \`). Encode it, for example as base64, or keep it in ` +
        `the vault and reference it as \${vault:name}.`,
    );
  }
}

/** True if `a` and `b` have the same keys with the same values. */
function sameMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => Object.hasOwn(b, k) && b[k] === a[k]);
}

/**
 * The first `KEY=…` line that dotenv parses back to exactly `{ [key]: value }`,
 * or undefined when none does. Double quotes are tried last and unescaped,
 * because dotenv expands `\n` and `\r` inside them and unescapes nothing else.
 */
function serializeEnvValue(key: string, value: string): string | undefined {
  const candidates = [value, `'${value}'`, `\`${value}\``, `"${value}"`];
  for (const candidate of candidates) {
    const line = `${key}=${candidate}`;
    if (sameMap(dotenv.parse(line), { [key]: value })) return line;
  }
  return undefined;
}

/**
 * Serialize a map to .env content that dotenv reads back exactly.
 * Throws (naming the key, never the value) if any entry can't be represented.
 */
export function serializeEnv(vars: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(vars)) {
    if (!ENV_KEY_REGEX.test(key)) {
      throw new Error(`Invalid .env key "${key}"`);
    }
    assertEnvValueStorable(`The value of ${key}`, value);
    const line = serializeEnvValue(key, value);
    if (line === undefined) throw new Error(`The value of ${key} can't be stored in .env.`);
    lines.push(line);
  }
  const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
  if (!sameMap(dotenv.parse(content), vars)) {
    throw new Error('Refusing to write .env: it would not read back as written.');
  }
  return content;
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
 * otherwise). Validates everything first: on any error nothing is written.
 * Does not touch process.env. Returns the keys set and the keys removed.
 */
export function writeEnvUpdates(
  updates: Record<string, string>,
  keysToRemove: string[] = [],
): { set: Record<string, string>; removed: string[] } {
  const envPath = getEnvFilePath();
  const vars = loadEnvFile();
  const set: Record<string, string> = {};
  const removed: string[] = [...keysToRemove];

  for (const key of keysToRemove) Reflect.deleteProperty(vars, key);
  for (const [key, value] of Object.entries(updates)) {
    if (value === '') {
      Reflect.deleteProperty(vars, key);
      removed.push(key);
    } else {
      vars[key] = value;
      set[key] = value;
    }
  }

  const content = serializeEnv(vars);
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
      // It's an env var reference — check if that var is set
      const varName = envMatch[1];
      return process.env[varName] !== undefined && process.env[varName] !== '';
    }
    // It's a literal value
    return mapping !== '';
  }

  // 2. Check prefixed env var (e.g., DEFAULT_GITHUB_TOKEN)
  const prefixed = prefixedEnvVar(callerAlias, secretName);
  return process.env[prefixed] !== undefined && process.env[prefixed] !== '';
}

/**
 * Regex for valid secret names: uppercase letters, digits, and underscores;
 * must start with a letter. Prevents injection of system env vars
 * (e.g., PATH, NODE_OPTIONS, LD_PRELOAD).
 */
export const SECRET_NAME_REGEX = /^[A-Z][A-Z0-9_]*$/;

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
