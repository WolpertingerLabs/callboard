/**
 * Which API profiles a resolved settings object came from. A leaf module, so
 * the settings store (`agent-settings.ts`) can read it without importing
 * `effective-settings.ts` — see the cycle note in anthropic-role-models.ts.
 * Written only by `resolveApiProfileSelection`.
 */
import type { ApiProfileProvider, HarnessApiProfileProvider } from "shared/types/index.js";

export interface ApiProfileProvenance {
  /** The scope's own harness, when it has one with profiles. */
  harness: HarnessApiProfileProvider | undefined;
  /** The harness's profile id; `"default"` for Default (and for no harness). */
  profileId: string;
  /** The harness profile's display name ("Default", or Default's label, for Default). */
  profileName: string;
  /** Whether the harness profile is a named one with `contentPolicy: "contained"` (absent ⇒ contained). Default never is. */
  contained: boolean;
  /** Where the OpenRouter fields came from: an OpenRouter profile id, `"default"`, or `"none"` (cleared). */
  openRouterProfileId: string;
  /** The providers whose fields came from a named profile (or, for OpenRouter, were cleared) rather than the top-level settings. */
  namedProviders: readonly ApiProfileProvider[];
}

/** Keyed weakly by the resolved object: a copy (`{...s}`) has no provenance. */
const provenance = new WeakMap<object, ApiProfileProvenance>();

export function recordProvenance(settings: object, resolved: ApiProfileProvenance): void {
  provenance.set(settings, resolved);
}

/** What `settings` was resolved for, when it came straight from resolveEffectiveSettings. */
export function effectiveProvenance(settings: object): ApiProfileProvenance | undefined {
  return provenance.get(settings);
}
