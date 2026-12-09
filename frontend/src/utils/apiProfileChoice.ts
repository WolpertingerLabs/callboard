/**
 * Which API profile the New Chat panel starts on for a provider — the same
 * order as its other choices: the space's default, else this browser's last
 * pick, else the provider's active profile (Settings → API).
 *
 * A remembered or space-default id that no longer exists (the profile was
 * deleted) is never sent: the panel falls back to the active profile and says
 * so, rather than starting a chat that the server would refuse — or worse, one
 * the user believes is on a profile it is not.
 */
import type { ApiProfilesListing, ApiProfileProvider, ApiProfileSummary } from "shared/types/index.js";

export interface ApiProfileChoice {
  /** The profile id to show and send. */
  id: string;
  /** Why the panel is not showing what was remembered, when that is the case. */
  notice?: string;
}

export function apiProfileProviderOf(provider: string): ApiProfileProvider {
  return provider === "codex" || provider === "pi" ? provider : "claude-code";
}

export function chooseApiProfile(input: {
  listing: ApiProfilesListing;
  provider: string;
  /** The target space's `defaults.apiProfileId`, when it names one (and the space's provider is this one). */
  spaceDefault?: string;
  /** This browser's last pick for the provider. */
  remembered?: string;
}): ApiProfileChoice {
  const key = apiProfileProviderOf(input.provider);
  const profiles: ApiProfileSummary[] = input.listing.profiles[key] ?? [];
  const exists = (id: string | undefined): id is string => !!id && profiles.some((p) => p.id === id);
  const active = exists(input.listing.active[key]) ? input.listing.active[key] : "default";
  const activeName = profiles.find((p) => p.id === active)?.name ?? "Default";
  // The first that still exists wins; a stale one earlier in the order is
  // skipped and reported, so the panel never silently changes what it shows.
  let stale: string | undefined;
  for (const [candidate, what] of [
    [input.spaceDefault, "This space's default API profile"],
    [input.remembered, "The API profile you used last"],
  ] as const) {
    if (exists(candidate)) {
      const name = profiles.find((p) => p.id === candidate)?.name ?? candidate;
      return stale ? { id: candidate, notice: `${stale} no longer exists, so this chat uses ${name}.` } : { id: candidate };
    }
    if (candidate && !stale) stale = what;
  }
  return stale ? { id: active, notice: `${stale} no longer exists, so this chat uses ${activeName} (the active profile).` } : { id: active };
}

/** Whether a provider has anything to pick between (Default alone means no picker). */
export function hasProfileChoice(listing: ApiProfilesListing | null, provider: string): boolean {
  return (listing?.profiles[apiProfileProviderOf(provider)]?.length ?? 0) > 1;
}
