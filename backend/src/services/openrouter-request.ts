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
import { errorKind, isPossibleApiKey, plainApiBase, resolveOpenRouterApiUrl } from "./openrouter-endpoint.js";

/** A failed request in our own words or the provider's: the message is safe to show and to log. */
export class OpenRouterRequestError extends Error {
  override name = "OpenRouterRequestError";
}

/** The URL for `path`, and the key to send there. Throws, naming the setting but never its value, when either can't be used. */
export function openRouterTarget(path: string, settings: EffectiveSettings, apiKey: string): { url: string; apiKey: string } {
  if (!isPossibleApiKey(apiKey)) {
    throw new OpenRouterRequestError(
      "The saved OpenRouter API key contains a space, a line break or another character a key can't have. Save it again in Settings → API → OpenRouter.",
    );
  }
  if (plainApiBase(resolveOpenRouterApiUrl("", settings)) === null) {
    throw new OpenRouterRequestError(
      "The saved OpenRouter base URL can't be used: it must be a plain http(s) address, without a user name, password, ? or #. Change it in Settings → API → OpenRouter.",
    );
  }
  return { url: resolveOpenRouterApiUrl(path, settings), apiKey };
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
