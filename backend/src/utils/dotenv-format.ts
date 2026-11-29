/**
 * The one way callboard writes a `.env` file, and the checks it applies when it
 * reads one back.
 *
 * Every writer goes through {@link setEnvAssignments}: one line per key, every
 * value encoded by {@link formatEnvValue}, and every encoding proved by parsing
 * it back with dotenv itself before it is written. A value that cannot be
 * written as exactly one line that parses back to itself is refused — it never
 * reaches the file. That is what stops a value from carrying a second
 * assignment along with it.
 *
 * Pure: no imports from `paths.ts`, so `paths.ts` and `env-writer.ts` can both
 * use it without a cycle.
 */
import dotenv from "dotenv";

/** What dotenv (and a shell) accepts as a variable name, minus `.` and `-`, which we never write. */
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Written unquoted: nothing dotenv trims, treats as a comment or as a quote. */
const BARE_VALUE_PATTERN = /^[A-Za-z0-9_./+=@:,-]*$/;

/**
 * Characters no `.env` value written by callboard may contain: every C0/C1
 * control (CR, LF, NUL, tab, ESC, DEL …) and the Unicode line and paragraph
 * separators.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_VALUE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export class EnvValueError extends Error {}

export function isValidEnvKey(key: string): boolean {
  return ENV_KEY_PATTERN.test(key);
}

/**
 * Encode `value` as the right-hand side of a single dotenv line, or throw
 * {@link EnvValueError}. Never returns text that spans lines or parses back to
 * anything other than `value`.
 */
export function formatEnvValue(value: string): string {
  if (typeof value !== "string") throw new EnvValueError("A .env value must be a string.");
  if (FORBIDDEN_VALUE_CHARS.test(value)) throw new EnvValueError("A .env value may not contain control characters or line breaks.");
  // A lone surrogate survives the in-memory check below but becomes U+FFFD on
  // disk, so it would not read back as written.
  if (LONE_SURROGATE.test(value)) throw new EnvValueError("A .env value must be well-formed Unicode.");

  let encoded: string;
  if (BARE_VALUE_PATTERN.test(value)) {
    encoded = value;
  } else if (!value.includes("'")) {
    // dotenv does no escape processing inside single quotes.
    encoded = `'${value}'`;
  } else if (!value.includes('"') && !value.includes("\\")) {
    // Inside double quotes dotenv expands `\n` and `\r`, so no backslashes at all.
    encoded = `"${value}"`;
  } else if (!value.includes("`")) {
    encoded = `\`${value}\``;
  } else {
    throw new EnvValueError("A .env value may not contain all three of ' \" and `.");
  }

  // The proof: whatever the rules above decided, dotenv must read back one key
  // with exactly this value.
  const parsed = dotenv.parse(`K=${encoded}\n`);
  if (Object.keys(parsed).length !== 1 || parsed.K !== value) {
    throw new EnvValueError("This value cannot be stored in a .env file.");
  }
  return encoded;
}

/** `KEY=<encoded value>`, or throw {@link EnvValueError}. */
export function formatEnvLine(key: string, value: string): string {
  if (!isValidEnvKey(key)) throw new EnvValueError(`Invalid .env key: ${JSON.stringify(key)}`);
  return `${key}=${formatEnvValue(value)}`;
}

/**
 * dotenv's own line grammar (dotenv 17 `lib/main.js`, `LINE`), so that the
 * assignments counted here are exactly the ones `dotenv.parse` applies —
 * including multi-line quoted values, `export KEY=` and `KEY: value`.
 */
const DOTENV_LINE =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * Every assignment in `src`, in order, duplicates included — what
 * `dotenv.parse` sees before "last one wins" collapses it to an object.
 */
export function parseEnvAssignments(src: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const lines = src.replace(/\r\n?/g, "\n");
  for (const match of lines.matchAll(DOTENV_LINE)) {
    // Re-parse the single match with dotenv so quoting and escapes are its own.
    const one = dotenv.parse(match[0]);
    out.push({ key: match[1], value: one[match[1]] ?? "" });
  }
  return out;
}

/** The key a physical line assigns, when it is an assignment line at all. */
const LINE_KEY = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:\s)/;

/**
 * Rewrite `.env` text: each key in `updates` ends up as exactly one line
 * (the first existing line for it, else appended before trailing blank lines),
 * every other line assigning it is dropped, and every key in `keysToRemove`
 * is dropped entirely. Other lines are kept byte for byte.
 *
 * Throws {@link EnvValueError} before touching anything if any key or value
 * is unsafe.
 */
export function setEnvAssignments(content: string, updates: Record<string, string>, keysToRemove: readonly string[] = []): string {
  const formatted = new Map<string, string>();
  for (const [key, value] of Object.entries(updates)) formatted.set(key, formatEnvLine(key, value));
  for (const key of keysToRemove) if (!isValidEnvKey(key)) throw new EnvValueError(`Invalid .env key: ${JSON.stringify(key)}`);

  const remove = new Set(keysToRemove);
  const written = new Set<string>();
  const result: string[] = [];
  for (const line of content.split("\n")) {
    const key = LINE_KEY.exec(line)?.[1];
    if (key !== undefined && remove.has(key)) continue;
    if (key !== undefined && formatted.has(key)) {
      if (!written.has(key)) {
        result.push(formatted.get(key)!);
        written.add(key);
      }
      continue;
    }
    result.push(line);
  }

  for (const [key, line] of formatted) {
    if (written.has(key)) continue;
    let insertIdx = result.length;
    while (insertIdx > 0 && result[insertIdx - 1].trim() === "") insertIdx--;
    result.splice(insertIdx, 0, line);
  }

  return result.join("\n");
}

// ── Reading back ─────────────────────────────────────────────────────

/**
 * Keys that decide who can log in. If one of these is assigned more than once
 * in a file with values that disagree, nothing callboard writes produced that
 * file: every writer leaves one line per key. It is either a hand edit or an
 * injected assignment (an older `PUT /api/instance-name` wrote values raw), and
 * "last one wins" would let the injected one decide the password. The loader
 * drops the whole group from that file instead, and says so.
 */
// SESSION_COOKIE_NAME is not here: it is process-environment only (read while
// modules load, before any .env is applied).
export const AUTH_ENV_KEY_GROUPS: readonly (readonly string[])[] = [["AUTH_PASSWORD_HASH", "AUTH_PASSWORD_SALT"]];

export interface CheckedEnv {
  /** What to apply: `dotenv.parse` of the file, minus anything refused below. */
  parsed: Record<string, string>;
  /** One line per problem, for the startup log. */
  warnings: string[];
  /** Auth keys dropped because their assignments disagree. */
  droppedAuthKeys: string[];
}

/**
 * Parse a `.env` file's text the way dotenv does, then refuse what callboard
 * would never have written:
 *
 * - an auth key ({@link AUTH_ENV_KEY_GROUPS}) assigned more than once with
 *   different values drops its whole group, so login falls back to "no
 *   password configured" for this file rather than to whichever line is last;
 * - any other key assigned more than once with different values is warned
 *   about (dotenv's last-one-wins still applies);
 * - `validate[key]` returning false removes that key, with a warning.
 */
export function checkEnvContent(src: string, label: string, validate: Record<string, (value: string) => boolean> = {}): CheckedEnv {
  const parsed = dotenv.parse(src);
  const warnings: string[] = [];
  const droppedAuthKeys: string[] = [];

  const values = new Map<string, Set<string>>();
  for (const { key, value } of parseEnvAssignments(src)) {
    if (!values.has(key)) values.set(key, new Set());
    values.get(key)!.add(value);
  }
  const conflicting = new Set([...values].filter(([, v]) => v.size > 1).map(([k]) => k));

  for (const group of AUTH_ENV_KEY_GROUPS) {
    if (!group.some((k) => conflicting.has(k))) continue;
    for (const key of group) {
      if (key in parsed) {
        delete parsed[key];
        droppedAuthKeys.push(key);
      }
    }
    warnings.push(
      `${label}: ${group.join("/")} is assigned more than once with different values — ignoring ${group.length > 1 ? "them" : "it"} from this file. Remove the extra lines, or run \`callboard set-password\`.`,
    );
  }
  for (const key of conflicting) {
    if (AUTH_ENV_KEY_GROUPS.some((g) => g.includes(key))) continue;
    warnings.push(`${label}: ${key} is assigned more than once with different values; the last one is used.`);
  }

  for (const [key, ok] of Object.entries(validate)) {
    if (key in parsed && !ok(parsed[key])) {
      delete parsed[key];
      warnings.push(`${label}: ignoring invalid ${key}.`);
    }
  }

  return { parsed, warnings, droppedAuthKeys };
}
