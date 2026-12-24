/**
 * Whose OpenRouter key and host a model list is for. The one place a key is
 * paired with a base URL for a listing: both always come from the same resolved
 * settings and the same provider's fields, so a key can only be sent to the
 * endpoint it is configured for. See plans/openrouter-per-key-models.md.
 */
import type { OpenRouterSurface } from "shared/types/index.js";
import { OPENROUTER_ANTHROPIC_BASE_URL, OPENROUTER_CODEX_BASE_URL } from "./agent-settings.js";
import { ApiProfileConfigError, SettingsUnreadableError, resolveEffectiveSettings, type EffectiveSettings } from "./effective-settings.js";
import { OPENROUTER_DEFAULT_BASE_URL } from "./openrouter-endpoint.js";

export interface OpenRouterModelSource {
  /** The OpenAI-style API root (`…/v1`) whose `/models` lists the models. */
  baseUrl: string;
  /** Absent when callboard holds no key for this surface. */
  apiKey?: string;
}

/** The pi provider a settings object runs on. */
export function piProviderIdOf(settings: EffectiveSettings): string {
  return settings.piProviderId?.trim() || "openrouter";
}

/**
 * Claude Code's base URL is the Anthropic-style root (`https://openrouter.ai/api`),
 * to which the CLI appends `/v1/messages`; the model listing lives beside it.
 */
function claudeModelsRoot(baseUrl: string | undefined): string {
  const base = (baseUrl?.trim() || OPENROUTER_ANTHROPIC_BASE_URL).replace(/\/+$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

/**
 * The key and host `surface` uses under `settings`. No key is returned when:
 * - the engine isn't switched to its OpenRouter credential. That covers
 *   "subscription via OpenRouter", which runs native model names: neither the
 *   login token nor the linked key is used for a listing;
 * - pi runs on another provider: `piApiKey` is then that provider's key
 *   (Anthropic's, say), which must never be sent to OpenRouter;
 * - the credential is only in the daemon's environment, which may belong to
 *   another host and is never used for listings.
 */
export function openRouterModelSource(settings: EffectiveSettings, surface: OpenRouterSurface): OpenRouterModelSource {
  const source = (baseUrl: string | undefined, fallback: string, apiKey: string | undefined): OpenRouterModelSource => {
    const key = apiKey?.trim();
    return { baseUrl: baseUrl?.trim() || fallback, ...(key && { apiKey: key }) };
  };
  switch (surface) {
    case "claude-code":
      if (!settings.claudeCodeUseOpenRouter) return { baseUrl: OPENROUTER_DEFAULT_BASE_URL };
      return source(claudeModelsRoot(settings.claudeCodeOpenRouterBaseUrl), OPENROUTER_DEFAULT_BASE_URL, settings.claudeCodeOpenRouterApiKey);
    case "codex":
      if (!settings.codexUseOpenRouter) return { baseUrl: OPENROUTER_DEFAULT_BASE_URL };
      return source(settings.codexOpenRouterBaseUrl, OPENROUTER_CODEX_BASE_URL, settings.codexOpenRouterApiKey);
    case "pi":
      if (piProviderIdOf(settings) !== "openrouter") return { baseUrl: OPENROUTER_DEFAULT_BASE_URL };
      return source(settings.piBaseUrl, OPENROUTER_DEFAULT_BASE_URL, settings.piApiKey);
    case "openrouter":
      return source(settings.openRouterBaseUrl, OPENROUTER_DEFAULT_BASE_URL, settings.openRouterApiKey);
  }
}

/**
 * The source for a request naming a surface and, optionally, one of its
 * profiles (omitted ⇒ the active one).
 *
 * - A named profile that can't run yet (no key saved) has no key to list with.
 * - Unreadable settings ⇒ null: the configured host is unknown, so nothing is fetched.
 * - A profile that doesn't exist throws `ApiProfileMissingError`; it is never
 *   answered with another profile's list.
 *
 * `settings` are the ones the source was read from, when it was.
 */
export function resolveOpenRouterModelScope(
  surface: OpenRouterSurface,
  apiProfile?: string,
): { source: OpenRouterModelSource | null; settings?: EffectiveSettings } {
  try {
    const settings =
      surface === "openrouter"
        ? resolveEffectiveSettings({ kind: "background", ...(apiProfile && { openRouterProfile: apiProfile }) })
        : resolveEffectiveSettings({ kind: "new-chat", provider: surface, ...(apiProfile && { profile: apiProfile }) });
    return { source: openRouterModelSource(settings, surface), settings };
  } catch (err) {
    if (err instanceof ApiProfileConfigError) return { source: { baseUrl: OPENROUTER_DEFAULT_BASE_URL } };
    if (err instanceof SettingsUnreadableError) return { source: null };
    throw err;
  }
}

/** {@link resolveOpenRouterModelScope}'s source alone. */
export function resolveOpenRouterModelSource(surface: OpenRouterSurface, apiProfile?: string): OpenRouterModelSource | null {
  return resolveOpenRouterModelScope(surface, apiProfile).source;
}
