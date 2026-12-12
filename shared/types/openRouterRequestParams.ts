/**
 * User-defined OpenRouter request parameters: JSON merged into the request
 * bodies Callboard (or a harness it runs) sends to OpenRouter. See
 * plans/openrouter-request-params.md.
 *
 * The shape is keyed by model slug, with `"*"` for every model:
 *
 * ```json
 * { "*": { "provider": { "zdr": true } }, "anthropic/claude-sonnet-4.6": { "provider": { "order": ["anthropic"] } } }
 * ```
 *
 * A request for a slug gets `"*"` deep-merged with that slug's entry (the
 * slug's wins). The slug key matches the model exactly, case-insensitively:
 * `x:nitro` and `x@preset/y` are their own keys, never filled in from `x`.
 *
 * The same validator runs on save (backend), inline in Settings (frontend) and
 * on the stored value at run time, so a hand-edited file can't smuggle in what
 * a save would have refused. Messages name the slug and key path, never a
 * value: the JSON may hold anything, and none of it belongs in a log line or
 * an error response.
 */

/** Model slug (or `"*"`) → object merged into that model's OpenRouter request bodies. */
export type OpenRouterRequestParams = Record<string, Record<string, unknown>>;

/** The entry that applies to every model. */
export const OPENROUTER_PARAMS_WILDCARD = "*";

/**
 * Top-level request keys the user can't set: Callboard or the harness owns
 * them, and overriding one would break the request (content, tools,
 * streaming), contradict a setting Callboard manages per chat (reasoning
 * effort, token budget), or drop what a caller relies on (`usage` for cost).
 *
 * Checked against real bodies: the Claude Code CLI sends `context_management`,
 * `max_tokens`, `messages`, `metadata`, `model`, `output_config`, `stream`,
 * `system`, `thinking` and `tools`, and merges `CLAUDE_CODE_EXTRA_BODY` over
 * them shallowly, so an extra `metadata` would replace its own outright.
 *
 * Deliberately allowed: `provider`, `models`, `plugins`, `route`,
 * `transforms`, `session_id`, `user`, `service_tier`, `preset` and sampling
 * parameters. New OpenRouter features stay usable without a release.
 */
export const OPENROUTER_PROTECTED_PARAM_KEYS: ReadonlySet<string> = new Set([
  // Content and identity
  "model",
  "messages",
  "input",
  "system",
  "instructions",
  "prompt",
  "metadata",
  // Tools
  "tools",
  "tool_choice",
  "functions",
  "function_call",
  "parallel_tool_calls",
  // Transport and conversation state
  "stream",
  "stream_options",
  "store",
  "previous_response_id",
  // Token budget
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  // Reasoning, managed per chat
  "reasoning",
  "reasoning_effort",
  "thinking",
  "output_config",
  // Harness-managed request features
  "context_management",
  "anthropic_beta",
  "betas",
  "cache_control",
  // Callboard reads usage/cost from it
  "usage",
]);

/** Keys that would reach an object's prototype if a careless merge assigned them. Refused at every depth. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const NOT_AN_OBJECT = 'Must be a JSON object keyed by model slug or "*", e.g. {"*": {"provider": {"zdr": true}}}.';

/** Serialized size cap for one field. It becomes an env var for Claude Code; well under Linux's per-string limit. */
export const OPENROUTER_PARAMS_MAX_BYTES = 16 * 1024;
export const OPENROUTER_PARAMS_MAX_DEPTH = 10;
export const OPENROUTER_PARAMS_MAX_ENTRIES = 100;
export const OPENROUTER_PARAMS_MAX_SLUG_LENGTH = 200;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `a.b.c` / `a["x y"]` — readable key paths for error messages. Never a value. */
function pathOf(slug: string, keys: string[]): string {
  return `[${JSON.stringify(slug)}]` + keys.map((k) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`)).join("");
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Walk a value: depth, prototype keys, JSON-only types. Pushes errors; returns nothing. */
function checkValue(value: unknown, slug: string, keys: string[], depth: number, errors: string[]): void {
  if (errors.length >= 20) return;
  if (depth > OPENROUTER_PARAMS_MAX_DEPTH) {
    errors.push(`${pathOf(slug, keys)} is nested deeper than ${OPENROUTER_PARAMS_MAX_DEPTH} levels.`);
    return;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) errors.push(`${pathOf(slug, keys)} is not a finite number.`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => checkValue(item, slug, [...keys, String(i)], depth + 1, errors));
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        errors.push(`${pathOf(slug, [...keys, key])} is not allowed.`);
        continue;
      }
      checkValue(value[key], slug, [...keys, key], depth + 1, errors);
    }
    return;
  }
  errors.push(`${pathOf(slug, keys)} is not a JSON value.`);
}

/**
 * Validate and normalize a stored or submitted VALUE: a plain object, or
 * `null`/`undefined` for "none". `value` is the normalized params (slug keys
 * trimmed, empty entries dropped), or `undefined` when there is nothing to
 * apply. Any error means the whole value is refused.
 *
 * Anything else, a string included, is invalid: a stored value is never parsed
 * from text, so a hand-edited JSON string fails closed rather than being
 * applied while Settings shows nothing. Text from the editor goes through
 * {@link validateOpenRouterRequestParamsText}.
 */
export function validateOpenRouterRequestParams(input: unknown): { value: OpenRouterRequestParams | undefined; errors: string[] } {
  if (input === undefined || input === null) return { value: undefined, errors: [] };
  const parsed = input;
  if (!isPlainObject(parsed)) {
    return { value: undefined, errors: [NOT_AN_OBJECT] };
  }
  const errors: string[] = [];
  const out: OpenRouterRequestParams = {};
  const seen = new Map<string, string>();
  const entries = Object.entries(parsed);
  if (entries.length > OPENROUTER_PARAMS_MAX_ENTRIES) errors.push(`At most ${OPENROUTER_PARAMS_MAX_ENTRIES} model entries.`);
  for (const [rawSlug, entry] of entries) {
    const slug = rawSlug.trim();
    if (PROTOTYPE_KEYS.has(slug)) {
      errors.push(`${JSON.stringify(slug)} is not allowed as a model slug.`);
      continue;
    }
    if (!slug) {
      errors.push('A model slug is empty. Use "*" for every model.');
      continue;
    }
    if (slug.length > OPENROUTER_PARAMS_MAX_SLUG_LENGTH || /[\s\p{Cc}]/u.test(slug)) {
      errors.push(`Model slug ${JSON.stringify(slug.slice(0, 60))} is not a valid slug (no spaces, at most ${OPENROUTER_PARAMS_MAX_SLUG_LENGTH} characters).`);
      continue;
    }
    const folded = slug.toLowerCase();
    if (seen.has(folded)) {
      errors.push(`Model slug ${JSON.stringify(slug)} appears twice (slugs match case-insensitively).`);
      continue;
    }
    seen.set(folded, slug);
    if (!isPlainObject(entry)) {
      errors.push(`${pathOf(slug, [])} must be an object of request parameters.`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (OPENROUTER_PROTECTED_PARAM_KEYS.has(key)) errors.push(`${pathOf(slug, [key])} is set by Callboard and can't be overridden.`);
    }
    checkValue(entry, slug, [], 1, errors);
    if (Object.keys(entry).length > 0) out[slug] = entry;
  }
  if (errors.length === 0 && utf8Length(JSON.stringify(out)) > OPENROUTER_PARAMS_MAX_BYTES) {
    errors.push(`Too large: at most ${OPENROUTER_PARAMS_MAX_BYTES / 1024} KiB of JSON.`);
  }
  if (errors.length > 0) return { value: undefined, errors };
  return { value: Object.keys(out).length > 0 ? out : undefined, errors: [] };
}

/**
 * Where the first JSON syntax error in `text` is, as a 1-based line and
 * column, for a text `JSON.parse` refused. A small scanner of its own rather
 * than the engine's message, which quotes the input around the bad token.
 */
export function jsonErrorLocation(text: string): { line: number; column: number } {
  const offset = jsonErrorOffset(text);
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

/** The offset of the first syntax error, or `text.length` if it ends early. */
function jsonErrorOffset(text: string): number {
  let i = 0;
  const fail = (at: number): never => {
    throw at;
  };
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i++;
  };
  const literal = (word: string) => {
    for (const ch of word) {
      if (text[i] !== ch) fail(i);
      i++;
    }
  };
  const string = () => {
    i++; // opening quote
    for (;;) {
      if (i >= text.length) fail(i);
      const ch = text[i];
      if (ch === '"') {
        i++;
        return;
      }
      if (ch < " ") fail(i);
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === "u") {
          // At the first character that is not a hex digit, as the engine reports it.
          for (let k = i + 2; k < i + 6; k++) if (!/[0-9a-fA-F]/.test(text[k] ?? "")) fail(k);
          i += 6;
        } else if (next !== undefined && '"\\/bfnrt'.includes(next)) i += 2;
        else fail(i + 1);
      } else i++;
    }
  };
  const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
  const digits = () => {
    if (!isDigit(text[i])) fail(i);
    while (isDigit(text[i])) i++;
  };
  // Fails at the offending character itself (`-.5` at the ".", `0.x` at the "x").
  const number = () => {
    if (text[i] === "-") i++;
    if (text[i] === "0") i++;
    else digits();
    if (text[i] === ".") {
      i++;
      digits();
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      digits();
    }
  };
  const value = (depth: number): void => {
    if (depth > 1000) fail(i);
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++;
      ws();
      if (text[i] === "}") {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail(i);
        string();
        ws();
        if (text[i] !== ":") fail(i);
        i++;
        value(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return;
        }
        fail(i);
      }
    }
    if (ch === "[") {
      i++;
      ws();
      if (text[i] === "]") {
        i++;
        return;
      }
      for (;;) {
        value(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return;
        }
        fail(i);
      }
    }
    if (ch === '"') return string();
    if (ch === "t") return literal("true");
    if (ch === "f") return literal("false");
    if (ch === "n") return literal("null");
    if (ch === "-" || isDigit(ch)) return number();
    fail(i);
  };
  try {
    value(0);
    ws();
    return i < text.length ? i : text.length;
  } catch (at) {
    return typeof at === "number" ? at : 0;
  }
}

/**
 * {@link validateOpenRouterRequestParams} for the Settings editor's TEXT:
 * blank means "none", otherwise it must parse as JSON (errors give a line and
 * column, never any of the text) and then validate as a value.
 */
export function validateOpenRouterRequestParamsText(text: string): { value: OpenRouterRequestParams | undefined; errors: string[] } {
  if (!text.trim()) return { value: undefined, errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never the engine's message: V8 quotes the text around the bad token.
    const { line, column } = jsonErrorLocation(text);
    return { value: undefined, errors: [`Not valid JSON (line ${line}, column ${column}).`] };
  }
  // `null` typed into the editor is not "none": only blank text is.
  if (parsed === null) return { value: undefined, errors: [NOT_AN_OBJECT] };
  return validateOpenRouterRequestParams(parsed);
}

/** A structural copy built from own enumerable keys only: no prototype is ever written through. */
function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) if (!PROTOTYPE_KEYS.has(key)) out[key] = cloneJson(value[key]);
    return out;
  }
  return value;
}

/**
 * Deep merge: plain objects merge recursively, everything else (arrays,
 * primitives, `null`) in `over` replaces. Neither input is mutated.
 */
export function deepMergeJson(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = cloneJson(base) as Record<string, unknown>;
  for (const key of Object.keys(over)) {
    if (PROTOTYPE_KEYS.has(key)) continue;
    const next = over[key];
    const current = out[key];
    out[key] = isPlainObject(current) && isPlainObject(next) ? deepMergeJson(current, next) : cloneJson(next);
  }
  return out;
}

/** The entry for `slug`, matched case-insensitively, or undefined. */
function entryFor(params: OpenRouterRequestParams, slug: string): Record<string, unknown> | undefined {
  const folded = slug.trim().toLowerCase();
  if (!folded) return undefined;
  for (const key of Object.keys(params)) {
    if (key !== OPENROUTER_PARAMS_WILDCARD && key.trim().toLowerCase() === folded) return params[key];
  }
  return undefined;
}

/** The settings fields that hold request parameters, as named in errors. */
export type OpenRouterRequestParamsField = "claudeCodeOpenRouterRequestParams" | "piOpenRouterRequestParams" | "openRouterRequestParams";

/**
 * A stored request-parameters value that does not validate. Work that would
 * send content under it is refused rather than sent without the user's routing
 * constraints (a dropped `zdr: true` is not a safe default). The message names
 * the field and key paths, never a value.
 */
export class OpenRouterRequestParamsError extends Error {
  /** Stable, for clients to tell this configuration refusal from a fault. */
  readonly code = "openrouter_request_params_invalid";
  constructor(
    readonly field: OpenRouterRequestParamsField,
    readonly problems: string[],
  ) {
    const { label, where } = OPENROUTER_REQUEST_PARAMS_LABELS[field];
    super(`The saved ${label} are invalid, so nothing was sent: ${problems.join(" ")} Fix or clear them in ${where}.`);
    this.name = "OpenRouterRequestParamsError";
  }
}

/** How each field is named to the user, and where it is edited. */
export const OPENROUTER_REQUEST_PARAMS_LABELS: Record<OpenRouterRequestParamsField, { label: string; where: string }> = {
  claudeCodeOpenRouterRequestParams: { label: "OpenRouter request parameters (Claude Code)", where: "Settings → API → Claude" },
  piOpenRouterRequestParams: { label: "OpenRouter request parameters (pi)", where: "Settings → API → pi" },
  openRouterRequestParams: { label: "OpenRouter request parameters (utility completions and voice)", where: "Settings → API → OpenRouter" },
};

/**
 * The params that apply to a request for `slug`: `"*"` deep-merged with the
 * slug's own entry. With no slug, `"*"` alone. `undefined` when nothing
 * applies.
 *
 * Fails closed: a stored value that does not validate, a protected key in a
 * hand-edited file included, throws {@link OpenRouterRequestParamsError}. It is
 * never partly applied or dropped.
 */
export function resolveOpenRouterRequestParams(
  stored: unknown,
  slug: string | undefined,
  field: OpenRouterRequestParamsField,
): Record<string, unknown> | undefined {
  const { value, errors } = validateOpenRouterRequestParams(stored);
  if (errors.length > 0) throw new OpenRouterRequestParamsError(field, errors);
  if (!value) return undefined;
  const wildcard = value[OPENROUTER_PARAMS_WILDCARD] ?? {};
  const own = slug ? (entryFor(value, slug) ?? {}) : {};
  const merged = deepMergeJson(wildcard, own);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Throws {@link OpenRouterRequestParamsError} unless the stored value validates. */
export function assertOpenRouterRequestParamsValid(stored: unknown, field: OpenRouterRequestParamsField): void {
  const { errors } = validateOpenRouterRequestParams(stored);
  if (errors.length > 0) throw new OpenRouterRequestParamsError(field, errors);
}

/**
 * Merge resolved params over a request body. The user wins on every key they
 * set (protected keys never reach here: resolution refuses them; dropping them
 * again is belt and braces). Returns a new object; `body` is not
 * mutated.
 */
export function applyOpenRouterRequestParams<T extends Record<string, unknown>>(body: T, params: Record<string, unknown> | undefined): T {
  if (!params) return body;
  const safe: Record<string, unknown> = {};
  for (const key of Object.keys(params)) if (!OPENROUTER_PROTECTED_PARAM_KEYS.has(key)) safe[key] = params[key];
  return deepMergeJson(body, safe) as T;
}

/** The Settings textarea's text for a stored value: pretty JSON, or "" for none. */
export function formatOpenRouterRequestParams(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (isPlainObject(value) && Object.keys(value).length === 0) return "";
  // Anything else is shown as stored, an invalid non-object included (an array,
  // a hand-edited string), so the editor's validator flags it and Save stays
  // blocked until it is fixed or cleared, rather than the field looking empty.
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * The model an OpenRouter slug names, without an `@preset/<name>` suffix
 * (`vendor/model@preset/x` → `vendor/model`), for catalog lookups (prices,
 * context window, reasoning efforts): a preset is OpenRouter configuration,
 * not a different model. `undefined` for a bare `@preset/<name>`, which names
 * no model. Never used to match request-parameter keys, which are verbatim.
 */
export function openRouterBaseSlug(slug: string): string | undefined {
  const at = slug.indexOf("@preset/");
  if (at < 0) return slug.trim() || undefined;
  return slug.slice(0, at).trim() || undefined;
}
