/**
 * What every request that sends content to OpenRouter shares: a key and an
 * endpoint checked before they are used, and failures described without
 * `fetch`'s own words. `fetch` quotes what it was given in some errors (a header
 * value it can't send, a URL it won't open), and a JSON parse error quotes the
 * body, so none of that text may reach a log line or an HTTP response.
 *
 * The provider's explanation of a refusal is another matter: callers read it
 * from the response themselves and show it.
 */
import { OpenRouterRequestParamsError } from "shared";
import type { EffectiveSettings } from "./effective-settings.js";
import { errorKind, plainApiBase, resolveOpenRouterApiUrl } from "./openrouter-endpoint.js";

/** A failed request in our own words or the provider's: the message is safe to show and to log. */
export class OpenRouterRequestError extends Error {
  override name = "OpenRouterRequestError";
}

/** Whether `fetch` would open `url`: it refuses non-URLs, other schemes and credentials, quoting them. A query is fine. */
function isSendableUrl(url: string): boolean {
  try {
    const { protocol, username, password } = new URL(url);
    return ["http:", "https:"].includes(protocol) && !username && !password;
  } catch {
    return false;
  }
}

/**
 * The URL for `path`, once it and the key are known to be sendable. Refuses only
 * what `fetch` itself would, so a gateway set up in an unusual way keeps working
 * (the model lists are stricter: {@link plainApiBase}, `isPossibleApiKey`).
 * Throws naming the setting, never its value.
 */
export function openRouterSendUrl(path: string, settings: EffectiveSettings, apiKey: string): string {
  if (/[^\t\x20-\x7e\x80-\xff]/.test(apiKey)) {
    throw new OpenRouterRequestError(
      "The saved OpenRouter API key contains a line break or another character that can't be sent. Save it again in Settings → API → OpenRouter.",
    );
  }
  const url = resolveOpenRouterApiUrl(path, settings);
  if (!isSendableUrl(url)) {
    throw new OpenRouterRequestError(
      "The saved OpenRouter base URL can't be used: it must be an http(s) address without a user name or password. Change it in Settings → API → OpenRouter.",
    );
  }
  return url;
}

/**
 * The host to ask, without a key, about a model saved in `settings`: the one it
 * will be sent to. Undefined ⇒ the account-wide host, for a base URL the model
 * lists can't be fetched from (one with a query).
 */
export function modelLookupBase(settings: EffectiveSettings): string | undefined {
  return plainApiBase(resolveOpenRouterApiUrl("", settings)) ?? undefined;
}

/**
 * `err`, thrown by `fetch` or while reading its response, as an error that
 * quotes nothing. Aborts pass through under their own names, which decide
 * whether an attempt is repeated.
 */
export function withoutFetchText(err: unknown, what: string): unknown {
  const name = (err as { name?: string } | null)?.name;
  return name === "AbortError" || name === "TimeoutError" ? err : new OpenRouterRequestError(`${what} (${errorKind(err)})`);
}

/** `fetch`, whose failure to get any response is reported by kind. */
export async function openRouterFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    throw withoutFetchText(err, "OpenRouter could not be reached");
  }
}

/** The message of an error that was written to be shown (capped), else only its kind. */
export function openRouterErrorText(err: unknown): string {
  if (err instanceof OpenRouterRequestError || err instanceof OpenRouterRequestParamsError) return err.message.slice(0, 300);
  return errorKind(err);
}
