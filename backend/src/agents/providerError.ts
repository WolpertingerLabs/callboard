/**
 * One wording for a provider (API) failure, shared by the live path and the
 * transcript parsers.
 *
 * A pi or Codex turn that fails at the provider reaches the chat twice: live, as
 * the run's error (`result.reason` → `errorDetail` → the `message_error` SSE
 * frame), and on every later load, as the `session_error` row the engine's
 * transcript parser builds from what the engine wrote to disk. Both go through
 * {@link formatProviderError}, so the two say the same thing — and the
 * frontend's "is this error already in the transcript?" check has the same text
 * on both sides.
 *
 * What it does to the raw text, and nothing more:
 *
 * - **Unwraps a JSON error body.** pi records an OpenRouter failure as
 *   `403: {"message":"Key limit exceeded …","code":403,"metadata":{…}}`; Codex
 *   forwards OpenAI's `{"type":"error","status":400,"error":{"message":…}}`.
 *   The provider's own `message` is what a person can act on, so it becomes
 *   `403 Key limit exceeded …`, followed by the provider's `remedy_hint` when it
 *   sent one. That is also the shape Claude Code's own `API Error: 403 …` line
 *   takes, which keeps the three engines reading alike.
 * - **Drops an HTML error page.** A Cloudflare refusal reaches Codex as
 *   `unexpected status 403 Forbidden: body{font-family:…}.container{…}…, url: …,
 *   cf-ray: …` — a stylesheet, cut off mid-rule. The status line, URL and ray id
 *   are kept; the markup is replaced by a note saying it was omitted.
 * - **Masks anything key-shaped.** Providers do not put credentials in error
 *   messages, but this text is rendered in the chat, stored on job runs and
 *   logged, so a key that ever did slip into one must not travel further. The
 *   rest of the provider's message — including any links it gives — is kept as
 *   written.
 *
 * Pure and idempotent: formatting an already-formatted message returns it
 * unchanged, which is what lets the frontend compare the two copies.
 */

/** What the run reports when the provider said nothing usable. */
export const PROVIDER_ERROR_FALLBACK = "The model provider returned an error response.";

/** Longest message kept. A provider body is not a transcript. */
const MAX_LENGTH = 2000;

export function formatProviderError(raw: string | undefined | null): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return PROVIDER_ERROR_FALLBACK;
  const unwrapped = unwrapJsonError(text) ?? text;
  const out = maskSecrets(omitHtmlBody(unwrapped)).trim();
  if (!out) return PROVIDER_ERROR_FALLBACK;
  return out.length > MAX_LENGTH ? `${out.slice(0, MAX_LENGTH - 1)}…` : out;
}

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * `<status>: {json}` or a bare `{json}` → `<status> <message>[\n<remedy>]`, or
 * `null` when the text isn't a JSON error body we can read a message out of.
 */
function unwrapJsonError(text: string): string | null {
  const prefixed = /^(\d{3})\s*:?\s*(\{[\s\S]*\})$/.exec(text);
  const body = prefixed ? prefixed[2] : text.startsWith("{") && text.endsWith("}") ? text : null;
  if (!body) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const inner = isObject(parsed.error) ? parsed.error : undefined;
  const message = str(inner?.message) ?? str(parsed.message);
  if (!message) return null;
  const statusValue = prefixed?.[1] ?? parsed.status ?? parsed.code ?? inner?.code;
  const status = typeof statusValue === "number" || (typeof statusValue === "string" && /^\d{3}$/.test(statusValue)) ? String(statusValue) : undefined;
  const metadata = isObject(inner?.metadata) ? inner.metadata : isObject(parsed.metadata) ? parsed.metadata : undefined;
  const remedy = str(metadata?.remedy_hint);
  const head = status && !message.startsWith(status) ? `${status} ${message}` : message;
  return remedy && !head.includes(remedy) ? `${head}\n${remedy}` : head;
}

/**
 * Markup where a message should be: from the first stylesheet rule or tag to
 * the next `, url:` / `, cf-ray:` field (or the end).
 */
const HTML_BODY = /(?:<!doctype\b|<html\b|<head\b|<body\b|\bbody\s*\{|\bhtml\s*\{|@keyframes\b|\.[\w-]+\s*\{[^}]*:)[\s\S]*?(?=,\s*(?:url|cf-ray)\s*:|$)/i;
const HTML_OMITTED = "(HTML error page omitted)";

function omitHtmlBody(text: string): string {
  return text.replace(HTML_BODY, HTML_OMITTED);
}

const REDACTED = "[redacted]";

/**
 * Credential shapes, in the order they are applied. Each replacement leaves a
 * marker the pattern itself cannot match, so masking twice changes nothing.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // OpenAI / OpenRouter / Anthropic style keys: sk-…, sk-or-v1-…, sk-ant-…
  [/\bsk-[A-Za-z0-9_-]{12,}/g, `sk-${REDACTED}`],
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Keys passed in a query string.
  [/([?&](?:api[_-]?key|key|token|access_token|auth)=)[^&\s"']+/gi, `$1${REDACTED}`],
  // `"api_key": "…"` / `x-api-key: …` echoed back in a body.
  [/((?:api[_-]?key|x-api-key|authorization)"?\s*[:=]\s*"?)(?!\[redacted\])[^\s",}]{8,}/gi, `$1${REDACTED}`],
];

export function maskSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
