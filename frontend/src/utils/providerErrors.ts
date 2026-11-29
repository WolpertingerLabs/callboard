/**
 * Provider (API) errors in the transcript — the frontend's side.
 *
 * {@link isStreamErrorPersisted} and {@link isSyntheticApiError} live in
 * `shared/types/providerError.ts`, beside the formatter, so the backend's
 * round-trip tests can check a live error against the parser's row with the
 * same code the page uses. This module re-exports them and adds the link
 * splitting the error block renders with.
 */
export { isStreamErrorPersisted, isSyntheticApiError } from "shared/types/providerError.js";

/** One run of an error message: plain text, or a link. */
export interface ErrorTextPart {
  text: string;
  /** Set on a link — always an absolute `http:` or `https:` URL. */
  href?: string;
}

/** `http(s)://…` up to whitespace or a character that can't end a bare URL in prose. */
const URL_RUN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
/** Punctuation a sentence puts after a URL, not part of it. */
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}"]);
const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

const count = (text: string, ch: string) => text.split(ch).length - 1;

/**
 * `raw` minus the punctuation a sentence put after it. A closing bracket stays
 * when it closes one opened inside the URL (`…/wiki/Foo_(bar)`), and goes when
 * it closes the sentence's own (`(see https://…)`).
 */
function trimUrl(raw: string): string {
  // Bracket counts over the whole run, taken once and adjusted as characters
  // are trimmed — linear however long a run of `)` follows the URL.
  const open: Record<string, number> = { "(": count(raw, "("), "[": count(raw, "["), "{": count(raw, "{") };
  const close: Record<string, number> = { ")": count(raw, ")"), "]": count(raw, "]"), "}": count(raw, "}") };
  let end = raw.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(raw[end - 1])) {
    const ch = raw[end - 1];
    const opener = OPENER[ch];
    if (opener && open[opener] >= close[ch]) break;
    if (opener) close[ch]--;
    end--;
  }
  return raw.slice(0, end);
}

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
    const candidate = trimUrl(raw);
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
