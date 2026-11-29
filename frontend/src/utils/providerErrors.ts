/**
 * Provider (API) errors in the transcript.
 *
 * A turn that fails at the model provider reaches the chat two ways:
 *
 * - **live**, as the run's `message_error` frame, which `Chat.tsx` turns into a
 *   client-side `session_error` row after refetching the transcript;
 * - **persisted**, in the transcript itself: pi and Codex chats get a
 *   `session_error` row from their parser, and a Claude Code chat carries the
 *   CLI's own `<synthetic>` assistant line ("API Error: 403 …").
 *
 * {@link isStreamErrorPersisted} decides whether the live copy is needed, and
 * {@link isSyntheticApiError} lets the Claude Code line render like the other
 * two engines' error rows.
 */
import type { ParsedMessage } from "../api";
import { formatProviderError } from "shared/types/providerError.js";

/** The model name the Claude Code CLI writes lines under when it, not the API, wrote them. */
const SYNTHETIC_MODEL = "<synthetic>";

/**
 * The openings of the CLI's API-error lines, as written under `<synthetic>`.
 * Taken from real transcripts: `API Error: 500 …`, `Failed to authenticate.
 * API Error: 403 …`, `Failed to authenticate: OAuth session expired …`,
 * `Invalid API key · …`. Anything else the CLI writes under that name (the
 * "No response requested." ack, or a line this build has not seen) renders as
 * ordinary text, as before.
 */
const SYNTHETIC_API_ERROR = /^(?:API Error\b|Failed to authenticate\b|Invalid API key\b)/;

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

/** One run of an error message: plain text, or a link. */
export interface ErrorTextPart {
  text: string;
  /** Set on a link — always an absolute `http:` or `https:` URL. */
  href?: string;
}

/** `http(s)://…` up to whitespace or a character that can't end a bare URL in prose. */
const URL_RUN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
/** Punctuation a sentence puts after a URL, not part of it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

/**
 * Split error text into plain runs and links, so a provider's "manage it at
 * https://…" can be tapped. Text only — nothing is parsed as markdown or HTML —
 * and only absolute `http(s)` URLs become links; the rest stays as written.
 */
export function linkifyErrorText(text: string): ErrorTextPart[] {
  const parts: ErrorTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_RUN)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const trailing = TRAILING_PUNCTUATION.exec(raw)?.[0] ?? "";
    const candidate = raw.slice(0, raw.length - trailing.length);
    let href: string | undefined;
    try {
      const url = new URL(candidate);
      if (url.protocol === "http:" || url.protocol === "https:") href = url.href;
    } catch {
      href = undefined;
    }
    if (!href) continue;
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({ text: candidate, href });
    last = start + candidate.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
