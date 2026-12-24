/**
 * Where the account-wide OpenRouter key talks to.
 *
 * Two modules need this and neither owns the other: the model catalog
 * ({@link ./openrouter-models.ts}) fetches `/models`, and the utility completion
 * client ({@link ./openrouter-completion.ts}) posts to `/chat/completions`. They
 * must resolve the SAME base — a user who points `openRouterBaseUrl` at a
 * regional mirror or a proxy is saying "this key belongs to that host", and a
 * catalog fetched from one host while completions are billed against another is
 * a bug with no symptom until a model slug mysteriously 404s.
 *
 * This is deliberately NOT the same thing as
 * {@link ./agent-settings.ts}'s `OPENROUTER_ANTHROPIC_BASE_URL` /
 * `OPENROUTER_CODEX_BASE_URL`: those are fixed endpoints for routing a *native*
 * harness through OpenRouter, each with its own key and its own wire format.
 * This one is the OpenAI-compatible v1 API that the account-wide key uses.
 */
import type { EffectiveSettings } from "./effective-settings.js";

/** OpenRouter's OpenAI-compatible API root, used when nothing is configured. */
export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Resolve a full URL for `path` (leading slash included, e.g. `/models`)
 * against the configured OpenRouter base, or the default when blank. Trailing
 * slashes on the configured value are trimmed so `https://host/v1/` and
 * `https://host/v1` behave identically.
 */
export function resolveOpenRouterApiUrl(path: string, settings: EffectiveSettings): string {
  const configured = settings.openRouterBaseUrl?.trim();
  const base = (configured || OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, "");
  return `${base}${path}`;
}

/**
 * `value` as an API root we are willing to fetch from (trailing slashes
 * trimmed), or null: http(s) only, with no credentials, query or fragment, none
 * of which could be told apart from a mistake or a secret in the wrong field.
 * A bare trailing `?` or `#` counts: appending a path to it lands elsewhere.
 */
export function plainApiBase(value: string): string | null {
  const base = value.trim().replace(/\/+$/, "");
  if (/[?#]/.test(base)) return null;
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  } catch {
    return null;
  }
  return base;
}

/** Whether `key` could be an API key: printable ASCII only. `fetch` refuses anything else (a pasted line break) with an error quoting it. */
export function isPossibleApiKey(key: string): boolean {
  return /^[\x21-\x7e]+$/.test(key);
}

/** A URL for a log line: its origin only. A gateway may carry a token in the path. */
export function originForLog(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "an invalid URL";
  }
}

/** A listing failure described in our own words, or an HTTP status line: safe to log. */
export class ListingError extends Error {}

/** A listing failure for a log line. `fetch` quotes the URL in some errors, and a parse error the body, so only their kind is given. */
export function listingErrorForLog(err: unknown): string {
  return err instanceof ListingError ? err.message : errorKind(err);
}

/** An error's name and, when it has one, its cause's code (`TypeError ECONNREFUSED`): nothing it could quote. */
export function errorKind(err: unknown): string {
  const { name, cause } = (err ?? {}) as { name?: string; cause?: { code?: unknown } };
  const code = typeof cause?.code === "string" ? cause.code : undefined;
  return [name ?? "error", code].filter(Boolean).join(" ");
}
