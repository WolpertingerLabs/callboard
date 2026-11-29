/**
 * One wording for a provider (API) failure, shared by the live path, the
 * transcript parsers and the frontend.
 *
 * A pi or Codex turn that fails at the provider reaches the chat twice: live, as
 * the run's error (`result.reason` → `errorDetail` → the `message_error` SSE
 * frame), and on every later load, as the `session_error` row the engine's
 * transcript parser builds from what the engine wrote to disk. Both go through
 * {@link formatProviderError}, so the two say the same thing — and the
 * frontend's "is this error already in the transcript?" check has the same text
 * on both sides. The frontend also runs Claude Code's own `<synthetic>`
 * "API Error: 500 {json}" lines through it, so all three engines read alike.
 *
 * What it does to the raw text, and nothing more:
 *
 * - **Unwraps a JSON error body.** pi records an OpenRouter failure as
 *   `403: {"message":"Key limit exceeded …","code":403,"metadata":{…}}`; Codex
 *   forwards OpenAI's `{"type":"error","status":400,"error":{"message":…}}`;
 *   Claude Code writes `API Error: 500 {"type":"error","error":{…}}`. The
 *   provider's own `message` is what a person can act on, so it becomes
 *   `403 Key limit exceeded …`, followed by the provider's `remedy_hint` when
 *   it sent one. A body pi cut off (`… [truncated N chars]`, which OpenRouter's
 *   large 402s always are) no longer parses as JSON, so the leading `message`
 *   and `remedy_hint` strings are read out of it directly.
 * - **Drops an HTML error page.** A Cloudflare refusal reaches Codex as
 *   `unexpected status 403 Forbidden: body{font-family:…}.container{…}…, url: …,
 *   cf-ray: …` — a stylesheet, cut off mid-rule. The status line, URL and ray id
 *   are kept; the markup is replaced by a note saying it was omitted. Only a
 *   real document/tag, or a stylesheet straight after that status line, counts
 *   as a page: ordinary text with braces in it ("Invalid request body {…}") is
 *   left alone.
 * - **Masks anything key-shaped.** Providers do not put credentials in error
 *   messages, but this text is rendered in the chat, stored on job runs and
 *   logged, so a key that ever did slip into one must not travel further. The
 *   rest of the provider's message — including any links it gives — is kept as
 *   written.
 *
 * Pure, linear-time (input is capped before any pattern runs) and idempotent:
 * formatting an already-formatted message returns it unchanged, which is what
 * lets the frontend compare the two copies.
 */

/** What the run reports when the provider said nothing usable. */
export const PROVIDER_ERROR_FALLBACK = "The model provider returned an error response.";

/** Longest message kept. A provider body is not a transcript. */
const MAX_LENGTH = 2000;

/**
 * Longest input any pattern sees. Well past {@link MAX_LENGTH}, so nothing
 * that could reach the output is lost, and small enough that no pattern can
 * cost anything on the event loop whatever a provider sends.
 */
const MAX_INPUT = 8192;

export function formatProviderError(raw: string | undefined | null): string {
  const text = typeof raw === "string" ? raw.slice(0, MAX_INPUT).trim() : "";
  if (!text) return PROVIDER_ERROR_FALLBACK;
  const unwrapped = unwrapJsonError(text) ?? text;
  const out = maskSecrets(omitHtmlBody(unwrapped)).trim();
  if (!out) return PROVIDER_ERROR_FALLBACK;
  return out.length > MAX_LENGTH ? `${out.slice(0, MAX_LENGTH - 1)}…` : out;
}

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** An HTTP status, never some other numeric code (JSON-RPC's `-32000`, an app's `1001`). */
function httpStatus(v: unknown): string | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{3}$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 100 && n <= 599 ? String(n) : undefined;
}

/**
 * `[lead]<status>: {json}`, `[lead]<status> {json}` or a bare `{json}` →
 * `[lead]<status> <message>[\n<remedy>]`, or `null` when the text isn't a JSON
 * error body a message can be read out of.
 *
 * `lead` is short text before the status — Claude Code's `API Error: ` or
 * `Failed to authenticate. API Error: `.
 */
const PREFIXED_BODY = /^([^{\n]{0,120}?)\b(\d{3})\s*:?\s*(\{[\s\S]*)$/;

function unwrapJsonError(text: string): string | null {
  const prefixed = PREFIXED_BODY.exec(text);
  const lead = prefixed ? prefixed[1] : "";
  const body = prefixed ? prefixed[3] : text.startsWith("{") ? text : null;
  if (!body) return null;

  let message: string | undefined;
  let remedy: string | undefined;
  let status = prefixed ? httpStatus(prefixed[2]) : undefined;
  const parsed = tryParse(body);
  if (isObject(parsed)) {
    const inner = isObject(parsed.error) ? parsed.error : undefined;
    message = str(inner?.message) ?? str(parsed.message);
    status ??= httpStatus(parsed.status) ?? httpStatus(parsed.code) ?? httpStatus(inner?.code);
    const metadata = isObject(inner?.metadata) ? inner.metadata : isObject(parsed.metadata) ? parsed.metadata : undefined;
    remedy = str(metadata?.remedy_hint);
  } else if (parsed === undefined) {
    // Not JSON — most often a body pi cut off at 4000 chars. The provider's
    // `message` leads the body, so it is intact even when the tail is gone.
    message = str(leadingJsonString(body, "message"));
    remedy = str(leadingJsonString(body, "remedy_hint"));
  }
  if (!message) return null;
  const head = status && !message.startsWith(status) ? `${lead}${status} ${message}` : `${lead}${message}`;
  return remedy && !head.includes(remedy) ? `${head}\n${remedy}` : head;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The first `"<key>": "<string>"` value in `text`, decoded, or `undefined`. */
function leadingJsonString(text: string, key: string): string | undefined {
  const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (!match) return undefined;
  const decoded = tryParse(`"${match[1]}"`);
  return typeof decoded === "string" ? decoded : undefined;
}

const HTML_OMITTED = "(HTML error page omitted)";

/** Up to the next `, url:` / `, cf-ray:` field, or the end — what follows a page in Codex's message. */
const UNTIL_NEXT_FIELD = String.raw`[\s\S]*?(?=,\s*(?:url|cf-ray)\s*:|$)`;

/** A real document or tag, wherever it starts. */
const HTML_DOCUMENT = new RegExp(String.raw`<(?:!doctype|html|head|body|title|style|div|h1|center)\b` + UNTIL_NEXT_FIELD, "i");

/**
 * A stylesheet, only straight after Codex's `unexpected status NNN <reason>:`
 * line — the one place a page body is put where a message would be (also when
 * it is the cause in a `Reconnecting... n/m (…)` notice). A CSS rule there is
 * `selector{prop:value…`.
 */
const STATUS_THEN_STYLESHEET = new RegExp(
  String.raw`^((?:Reconnecting\.{3}\s*\d+\s*\/\s*\d+\s*\()?unexpected status \d{3}\b[^:\n]{0,60}:\s*)[\w.#*@][\w.#*@:, >-]{0,80}\{[^{}]*:` + UNTIL_NEXT_FIELD,
  "i",
);

function omitHtmlBody(text: string): string {
  const css = text.replace(STATUS_THEN_STYLESHEET, `$1${HTML_OMITTED}`);
  return css !== text ? css : text.replace(HTML_DOCUMENT, HTML_OMITTED);
}

const REDACTED = "[redacted]";

/**
 * Credential shapes, in the order they are applied. Each replacement leaves a
 * marker the pattern itself cannot match, so masking twice changes nothing.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // OpenAI / OpenRouter / Anthropic style keys: sk-…, sk-or-v1-…, sk-ant-…
  [/\bsk-[A-Za-z0-9_-]{12,}/g, `sk-${REDACTED}`],
  // Google API keys.
  [/\bAIza[0-9A-Za-z_-]{35,}/g, `AIza${REDACTED}`],
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Keys passed in a query string.
  [/([?&](?:api[_-]?key|key|token|access_token|auth)=)[^&\s"']+/gi, `$1${REDACTED}`],
  // Credential-named JSON string values: `"key": "…"`, `"api_key": "…"`, `"token": "…"`, …
  [
    /("(?:key|api[_-]?key|apikey|token|access[_-]?token|secret|password|x-api-key|x-goog-api-key|authorization)"\s*:\s*")(?!\[redacted\]")[^"]+"/gi,
    `$1${REDACTED}"`,
  ],
  // Header-style `x-api-key: …` / `authorization=…` echoed back outside JSON.
  [/((?:api[_-]?key|x-api-key|authorization)"?\s*[:=]\s*"?)(?!\[redacted\])[^\s",}]{8,}/gi, `$1${REDACTED}`],
];

export function maskSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
