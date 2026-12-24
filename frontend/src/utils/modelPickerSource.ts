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

/** {@link ActiveProfileRoutes} from `/system-info`: both unset until it has answered, which is not the same as "native". */
export function activeProfileRoutes(info: ActiveProfileRoutes | null | undefined): ActiveProfileRoutes {
  return info ? { claudeCodeUseOpenRouter: Boolean(info.claudeCodeUseOpenRouter), codexUseOpenRouter: Boolean(info.codexUseOpenRouter) } : {};
}

/** Whether the engine's active profile runs on OpenRouter; undefined when not known (always for pi). */
function activeRoute(provider: string, routes: ActiveProfileRoutes): boolean | undefined {
  return provider === "codex" ? routes.codexUseOpenRouter : provider === "claude-code" ? routes.claudeCodeUseOpenRouter : undefined;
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
  return { openRouter: row?.usesOpenRouter ?? Boolean(activeRoute(provider, fallback)), ...(row?.piProviderId && { piProviderId: row.piProviderId }) };
}

/**
 * The profile whose models a picker may offer: `id` once the profile listing
 * has settled (a failed one included, when the active profile's route decides),
 * `null` while it is loading and the profile, or its route, is only a guess.
 *
 * One case needs no waiting: no named profile was picked or pinned (`id` is
 * `""` or Default) and `/system-info` says the engine runs on its own models.
 * Its list belongs to no key, so nothing of another profile's can show, and a
 * slow or hanging listing doesn't cost those users their picker.
 */
export function settledApiProfile(status: ApiProfilesStatus, id: string, provider: string, routes: ActiveProfileRoutes): string | null {
  if (status !== "loading") return id;
  return (id === "" || id === "default") && activeRoute(provider, routes) === false ? id : null;
}
