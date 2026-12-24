/**
 * Which model list a picker offers for an engine and API profile: OpenRouter's
 * (of the key that profile holds) or the engine's own. The one place this is
 * decided, so every picker for a chat agrees with the profile it will run on.
 */
import type { ApiProfilesListing } from "shared/types/index.js";
import { apiProfileProviderOf } from "./apiProfileChoice";
import type { ApiProfilesStatus } from "../hooks/useApiProfiles";

export interface ModelPickerSource {
  /** Offer OpenRouter's models rather than the engine's own. */
  openRouter: boolean;
  /** The pi provider the profile runs on, when the daemon says. */
  piProviderId?: string;
}

/** What `/system-info` says about the *active* profile: all there is on a daemon whose listing has no `usesOpenRouter`. */
export interface ActiveProfileRoutes {
  claudeCodeUseOpenRouter?: boolean;
  codexUseOpenRouter?: boolean;
}

export function modelPickerSource(input: {
  listing: ApiProfilesListing | null;
  provider: string;
  /** The profile's id; `""` or `null` (not known yet) reads as the active one. */
  apiProfile: string | null;
  fallback: ActiveProfileRoutes;
}): ModelPickerSource {
  const { listing, fallback } = input;
  const provider = apiProfileProviderOf(input.provider);
  const id = input.apiProfile || listing?.active[provider];
  const row = listing?.profiles[provider]?.find((p) => p.id === id);
  // A deleted profile, on a daemon that says how each one is routed: ask for its
  // OpenRouter list, which the daemon refuses by saying the profile is gone,
  // rather than show the active profile's kind of list for it.
  const rows = listing?.profiles[provider];
  if (id && !row && rows?.some((p) => p.usesOpenRouter !== undefined)) return { openRouter: true, ...(provider === "pi" && { piProviderId: "openrouter" }) };
  const activeRoute = provider === "codex" ? fallback.codexUseOpenRouter : provider === "claude-code" ? fallback.claudeCodeUseOpenRouter : undefined;
  return { openRouter: row?.usesOpenRouter ?? Boolean(activeRoute), ...(row?.piProviderId && { piProviderId: row.piProviderId }) };
}

/**
 * `id` once it can be relied on: `null` while the profile listing is still
 * loading, when the profile shown is only provisional and its list must not
 * flash up before the real one's.
 */
export function settledApiProfile(status: ApiProfilesStatus, id: string): string | null {
  return status === "loading" ? null : id;
}
