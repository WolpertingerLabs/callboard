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

import type { ParsedMessage } from "./message.js";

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
 * `[lead]<status> <message>[ (request_id: …)][\n<remedy>]`, or `null` when the
 * text isn't a JSON error body a message can be read out of.
 *
 * The status is read only where a status goes: first, or straight after a
 * short lead ending in `:` or the word `status` — Claude Code's `API Error: `,
 * `Failed to authenticate. API Error: `, Codex's `unexpected status `. A number
 * elsewhere in prose ("at index 200 {…}") is not a status, and that text is
 * left alone.
 */
const PREFIXED_BODY = /^((?:[^{\n]{0,120}?(?::|\bstatus)\s+)?)(\d{3})\s*:?\s*(\{[\s\S]*)$/;

function unwrapJsonError(text: string): string | null {
  const prefixed = PREFIXED_BODY.exec(text);
  const lead = prefixed ? prefixed[1] : "";
  const body = prefixed ? prefixed[3] : text.startsWith("{") ? text : null;
  if (!body) return null;

  let message: string | undefined;
  let remedy: string | undefined;
  let requestId: string | undefined;
  let status = prefixed ? httpStatus(prefixed[2]) : undefined;
  const parsed = tryParse(body);
  if (isObject(parsed)) {
    const inner = isObject(parsed.error) ? parsed.error : undefined;
    message = str(inner?.message) ?? str(parsed.message);
    status ??= httpStatus(parsed.status) ?? httpStatus(parsed.code) ?? httpStatus(inner?.code);
    const metadata = isObject(inner?.metadata) ? inner.metadata : isObject(parsed.metadata) ? parsed.metadata : undefined;
    remedy = str(metadata?.remedy_hint);
    requestId = str(parsed.request_id) ?? str(inner?.request_id);
  } else if (parsed === undefined) {
    // Not JSON — most often a body pi cut off at 4000 chars. The provider's
    // `message` leads the body, so it is intact even when the tail is gone.
    message = str(leadingJsonString(body, "message"));
    remedy = str(leadingJsonString(body, "remedy_hint"));
    requestId = str(leadingJsonString(body, "request_id"));
  }
  if (!message) return null;
  // Kept: it is what a provider's support asks for (Anthropic's `req_…`).
  const withId = requestId && !message.includes(requestId) ? `${message} (request_id: ${requestId})` : message;
  const head = status && !withId.startsWith(status) ? `${lead}${status} ${withId}` : `${lead}${withId}`;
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

/** Codex wraps a reconnect's cause in `Reconnecting... n/m (…)`. */
const RECONNECT_WRAPPER = String.raw`(?:Reconnecting\.{3}\s*\d+\s*\/\s*\d+\s*\()?`;

/**
 * A page where the message should be: the text starts with markup, or with a
 * short status line (`502 Bad Gateway: `, `unexpected status 403 Forbidden: `)
 * followed by markup. A tag mentioned in prose ("Expected a <div> element")
 * is not a page.
 */
const LEAD_THEN_MARKUP = new RegExp(String.raw`^(` + RECONNECT_WRAPPER + String.raw`(?:[^<\n]{0,80}?:\s*)?)(<[\s\S]*)$`, "i");
const DOCUMENT_START = /^<(?:!doctype|html|head|body)\b/i;
const TAG = /<\/?[a-z][\w-]*(?:\s[^<>]*)?>/gi;

/** Shorter than this, markup without a document tag is a message that happens to use tags. */
const MIN_PAGE_LENGTH = 400;

/**
 * Markup that is a page: a document's opening tag, or a long run of markup
 * that is mostly tags. A short message made of a few tags
 * (`<p>hi</p><p>there</p>`) is still a message.
 */
function isPage(markup: string): boolean {
  if (DOCUMENT_START.test(markup)) return true;
  if (markup.length < MIN_PAGE_LENGTH) return false;
  const tags = markup.match(TAG) ?? [];
  return tags.length >= 3 && tags.join("").length * 2 >= markup.length;
}

/**
 * A stylesheet, only straight after Codex's `unexpected status NNN <reason>:`
 * line — the one place a page body is put where a message would be (also when
 * it is the cause in a `Reconnecting... n/m (…)` notice). A CSS rule there is
 * `selector{prop:value…`.
 */
const STATUS_THEN_STYLESHEET = new RegExp(
  String.raw`^(` + RECONNECT_WRAPPER + String.raw`unexpected status \d{3}\b[^:\n]{0,60}:\s*)[\w.#*@][\w.#*@:, >-]{0,80}\{[^{}]*:` + UNTIL_NEXT_FIELD,
  "i",
);

/** Up to the next `, url:` / `, cf-ray:` field, as a page in Codex's message ends there. */
const NEXT_FIELD = /,\s*(?:url|cf-ray)\s*:/i;

function omitHtmlBody(text: string): string {
  const css = text.replace(STATUS_THEN_STYLESHEET, `$1${HTML_OMITTED}`);
  if (css !== text) return css;
  const lead = LEAD_THEN_MARKUP.exec(text);
  if (!lead) return text;
  const rest = lead[2];
  const field = NEXT_FIELD.exec(rest);
  const markup = field ? rest.slice(0, field.index) : rest;
  if (!isPage(markup)) return text;
  return `${lead[1]}${HTML_OMITTED}${field ? rest.slice(field.index) : ""}`;
}

const REDACTED = "[redacted]";

/**
 * Credential shapes, in the order they are applied. Each replacement leaves a
 * marker the pattern itself cannot match, so masking twice changes nothing.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // OpenAI / OpenRouter / Anthropic style keys: sk-…, sk-or-v1-…, sk-ant-…
  [/\bsk-[A-Za-z0-9_-]{12,}/g, `sk-${REDACTED}`],
  // JWTs (OAuth access tokens, ID tokens), wherever they appear.
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g, `eyJ${REDACTED}`],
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

// ── Provider errors in a transcript ─────────────────────────────────

/** The model name the Claude Code CLI writes lines under when it, not the API, wrote them. */
const SYNTHETIC_MODEL = "<synthetic>";

/**
 * The openings of the CLI's API-error lines, as written under `<synthetic>`.
 * Taken from real transcripts: `API Error: 500 …`, `Failed to authenticate.
 * API Error: 403 …`, `Failed to authenticate: OAuth session expired …`,
 * `Invalid API key · …`, plus the other leads the CLI's own API-error check
 * recognises (`Please run /login · API Error…`, gateway refusals, AWS / Google
 * Cloud / Microsoft Foundry authentication). Anything else the CLI writes under that name (the
 * "No response requested." ack, or a line this build has not seen) renders as
 * ordinary text, as before.
 */
const SYNTHETIC_API_ERROR = new RegExp(
  "^(?:" +
    [
      String.raw`API Error\b`,
      String.raw`Failed to authenticate\b`,
      String.raw`Invalid API key\b`,
      // The CLI's own API-error leads, as its "is this an API error line" check lists them.
      String.raw`Please run /login · API Error\b`,
      String.raw`Gateway refused the request\b`,
      String.raw`AWS authentication failed\b`,
      String.raw`AWS (?:SSO )?credentials expired or invalid\b`,
      String.raw`Google Cloud authentication failed\b`,
      String.raw`Google Cloud credentials expired or invalid\b`,
      String.raw`Microsoft Foundry authentication failed\b`,
    ].join("|") +
    ")",
);

export function isSyntheticApiError(message: ParsedMessage): boolean {
  return message.role === "assistant" && message.type === "text" && message.model === SYNTHETIC_MODEL && SYNTHETIC_API_ERROR.test(message.content.trimStart());
}

/** A transcript row that already shows a provider error. */
function isPersistedErrorRow(message: ParsedMessage): boolean {
  return (message.type === "system" && message.subtype === "session_error") || isSyntheticApiError(message);
}

function lastLine(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

/**
 * Whether the refetched transcript already shows the run error `content`, so
 * the live `session_error` row should not be added on top.
 *
 * Only rows **after the last user text message** count: those belong to the
 * turn that just failed. An error persisted by an earlier turn sits before the
 * prompt that started this one, so it can never hide this run's error.
 *
 * Within the turn a row matches when its text is the live error's, or when the
 * two end on the same line. The second covers the one place the wordings
 * legitimately differ — Codex's model-not-found guidance, which the live run
 * builds with context (the CLI version) the transcript parser does not have,
 * but whose closing "OpenAI said: …" line is the same in both.
 */
export function isStreamErrorPersisted(messages: readonly ParsedMessage[], content: string | undefined): boolean {
  const live = (content ?? "").trim();
  let turnStart = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && m.type === "text") {
      turnStart = i + 1;
      break;
    }
  }
  const liveLast = lastLine(live);
  for (let i = turnStart; i < messages.length; i++) {
    const m = messages[i];
    if (!isPersistedErrorRow(m)) continue;
    // Formatted, as it is displayed: a no-op for the parsers' rows (already
    // formatted), and what a Claude Code `<synthetic>` line renders as.
    const persisted = formatProviderError(m.content).trim();
    if (persisted === live) return true;
    if (liveLast && lastLine(persisted) === liveLast) return true;
  }
  return false;
}
