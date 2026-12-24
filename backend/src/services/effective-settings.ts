/**
 * The settings a piece of work actually runs with — the one door through which
 * code that sends anything to a model provider gets its endpoint, credentials,
 * prompt-cache switch and default models.
 *
 * Why a door, rather than `getAgentSettings()` everywhere: those fields are
 * about to become selectable per chat (named API profiles, see
 * plans/api-config-profiles.md). A chat on a "HIPAA" profile must run *every*
 * call made on its behalf — its turns, its resume, its title, its branch name,
 * its permission review, its compression summary — with that profile's
 * settings. A single call site that read the global settings directly would
 * quietly send that chat's content to the regular endpoint.
 *
 * So the helpers that read those fields (`getApiEnvOverrides`, the
 * OpenRouter-routing predicates, the Codex route probe, reasoning resolution,
 * the utility completions…) take an {@link EffectiveSettings} and nothing
 * else. A plain {@link AgentSettings} — what `getAgentSettings()` returns —
 * does not carry the brand, so a call site that forgets to say which work it
 * is doing fails to compile instead of silently picking the global settings.
 *
 * Every caller names its {@link SettingsScope}:
 * - `background`: work not done for any one chat (status cards, catalogs, the
 *   theme generator).
 * - `new-chat`: a chat about to be created on `provider` (or a definition that
 *   will create one: cron actions, triggers, job steps).
 * - `chat`: an existing chat, identified by its parsed metadata.
 *
 * ## API profiles
 *
 * A provider's API fields can come from a named profile (plans/api-config-profiles.md).
 * Resolution, for one read of the stored settings:
 *
 * 1. The scope's own harness runs on the chat's stamped profile (`chat`), the
 *    profile the request named (`new-chat`), or else that provider's active
 *    one. A profile that does not exist throws {@link ApiProfileMissingError}
 *    — never a fallback to Default, which could send a chat's content to an
 *    endpoint the user moved it off.
 * 2. Every other harness, and every harness for `background`, uses its active
 *    profile.
 * 3. A profile replaces ALL of its provider's fields: a field it leaves blank is
 *    blank, not Default's value.
 * 4. The OpenRouter fields come from the active OpenRouter profile, except for
 *    a chat (or new chat) on a NAMED harness profile, which uses the
 *    OpenRouter profile that profile links — `"none"` (the default) clears
 *    them, so that chat's title, review, voice and read aloud never reach the
 *    account-wide OpenRouter key.
 * 5. pi's Default prompt-cache switch follows the old shared
 *    `disablePromptCaching` until `piDisablePromptCaching` is set.
 *
 * With no profiles defined, steps 1–4 change nothing: every scope resolves to
 * the stored settings (plus the resolved pi switch). `settings-access.test.ts`
 * keeps new files from reading the global settings around this door.
 *
 * ## Unreadable settings
 *
 * A settings file that exists but cannot be read fails closed: the store's
 * fallback is "no endpoint, no key", which would run the work on the ambient
 * env or the subscription login. `chat` and `new-chat` always throw
 * {@link SettingsUnreadableError}; `background` throws too unless its caller
 * says `ifUnreadable: "defaults"`, which only work that sends no content to a
 * provider may say (status cards, catalog listings).
 */
import {
  API_PROFILE_FIELDS,
  DEFAULT_API_PROFILE_ID,
  OPENROUTER_LINK_ACTIVE,
  OPENROUTER_LINK_NONE,
  OpenRouterRequestParamsError,
  apiProfileProviderForHarness,
  type AgentSettings,
  type ApiProfileProvider,
  type HarnessApiProfileProvider,
} from "shared/types/index.js";
import { assertNamedHarnessProfileUsable, getAgentSettings } from "./agent-settings.js";
import { SettingsUnreadableError, unreadableSettingsError } from "./settings-read-state.js";
import { ApiProfileMissingError, activeApiProfileId, apiProfileName, findApiProfile, resolveApiProfileRef } from "./api-profiles.js";
import { createLogger } from "../utils/logger.js";
import { recordProvenance, type ApiProfileProvenance } from "./settings-provenance.js";

export { ApiProfileMissingError } from "./api-profiles.js";
export { ApiProfileConfigError, ApiProfileContainedError, ApiProfileHandoffError } from "./api-profile-errors.js";
import { ApiProfileConfigError, ApiProfileContainedError, ApiProfileHandoffError } from "./api-profile-errors.js";

/**
 * A refusal to run work on an API profile: the profile is missing
 * ({@link ApiProfileMissingError}), misconfigured ({@link ApiProfileConfigError}),
 * or nobody chose one for content leaving a named-profile chat
 * ({@link ApiProfileHandoffError}), or its saved OpenRouter request parameters
 * don't validate (`OpenRouterRequestParamsError`, which refuses rather than
 * send without them). Each is a client-correctable condition with
 * a message safe to show (it never carries a credential) and a stable `code`.
 */
export function apiProfileRefusal(error: unknown): { message: string; code: string } | undefined {
  if (
    error instanceof ApiProfileMissingError ||
    error instanceof ApiProfileConfigError ||
    error instanceof ApiProfileHandoffError ||
    error instanceof ApiProfileContainedError ||
    // Invalid saved OpenRouter request parameters: also the user's to fix, and safe to show (paths, never values).
    error instanceof OpenRouterRequestParamsError
  ) {
    return { message: error.message, code: error.code };
  }
  return undefined;
}
export { effectiveProvenance, type ApiProfileProvenance } from "./settings-provenance.js";

const log = createLogger("effective-settings");

declare const EFFECTIVE_SETTINGS: unique symbol;

/**
 * {@link AgentSettings} as resolved for one scope of work. Same shape — code
 * reading `s.apiKey` is unchanged — plus a compile-time-only brand so that only
 * {@link resolveEffectiveSettings} can produce one.
 */
export type EffectiveSettings = AgentSettings & { readonly [EFFECTIVE_SETTINGS]: true };

/** Parsed chat metadata, as far as settings resolution is concerned. */
export type ChatSettingsMeta = Readonly<Record<string, unknown>>;

export type SettingsScope =
  /**
   * Work done for no particular chat: status cards, catalogs, theme generation.
   * `ifUnreadable` (default `"refuse"`): `"defaults"` lets work that sends no
   * content to a provider (a status card, a model listing) run on the store's
   * defaults when the settings file cannot be read, instead of throwing.
   * `openRouterProfile` (an id or a name) takes the OpenRouter fields from that
   * profile rather than the active one: Settings listing models for the profile
   * being edited. One that does not exist throws {@link ApiProfileMissingError}.
   */
  | { kind: "background"; ifUnreadable?: "refuse" | "defaults"; openRouterProfile?: string }
  /**
   * A chat about to be created on `provider` (undefined ⇒ claude-code), or an
   * automation definition (cron action, trigger, job step) that will create one.
   * `profile` is the profile it asked for — an id or a name; omitted ⇒ the
   * provider's active profile.
   */
  | { kind: "new-chat"; provider: string | undefined; profile?: string }
  /** An existing chat: every turn, resume and utility call made on its behalf. */
  | { kind: "chat"; provider: string | undefined; meta: ChatSettingsMeta };

export interface ApiProfileSelection extends ApiProfileProvenance {
  settings: EffectiveSettings;
  /** The display name of the harness's profile. */
  profileName: string;
}

const HARNESSES: readonly HarnessApiProfileProvider[] = ["claude-code", "codex", "pi"];

/** Replace every field of `provider` with the profile's (absent ⇒ unset, never Default's). */
function applyFields(out: Record<string, unknown>, provider: ApiProfileProvider, fields: Record<string, unknown> | undefined): void {
  for (const field of API_PROFILE_FIELDS[provider]) {
    const value = fields?.[field];
    if (value === undefined) delete out[field];
    else out[field] = value;
  }
}

const warnedStaleActive = new Set<string>();

/**
 * Resolve `scope` and report which profiles it used. Throws
 * {@link ApiProfileMissingError} when the scope's own harness names a profile
 * that does not exist (a stamped one, a requested one, or a stale active one).
 */
export function resolveApiProfileSelection(scope: SettingsScope, base: AgentSettings = getAgentSettings()): ApiProfileSelection {
  const unreadable = unreadableSettingsError(base);
  if (unreadable !== undefined && !(scope.kind === "background" && scope.ifUnreadable === "defaults")) throw new SettingsUnreadableError(unreadable);
  const out: Record<string, unknown> = { ...base };
  if (base.piDisablePromptCaching === undefined && base.disablePromptCaching !== undefined) out.piDisablePromptCaching = base.disablePromptCaching;

  const harness = scope.kind === "background" ? undefined : apiProfileProviderForHarness(scope.provider);
  let profileId = DEFAULT_API_PROFILE_ID;
  if (harness && scope.kind === "chat") {
    const stamped = scope.meta.apiProfileId;
    profileId = typeof stamped === "string" && stamped ? stamped : DEFAULT_API_PROFILE_ID;
    if (profileId !== DEFAULT_API_PROFILE_ID && !findApiProfile(base, harness, profileId)) throw new ApiProfileMissingError(harness, profileId, "chat");
  } else if (harness && scope.kind === "new-chat") {
    profileId = scope.profile?.trim() ? resolveApiProfileRef(base, harness, scope.profile) : activeApiProfileId(base, harness);
    if (profileId !== DEFAULT_API_PROFILE_ID && !findApiProfile(base, harness, profileId)) throw new ApiProfileMissingError(harness, profileId);
  }

  const namedProviders: ApiProfileProvider[] = [];
  for (const provider of HARNESSES) {
    const id = provider === harness ? profileId : activeApiProfileId(base, provider);
    if (id === DEFAULT_API_PROFILE_ID) continue;
    const profile = findApiProfile(base, provider, id);
    if (profile) {
      applyFields(out, provider, profile.fields);
      namedProviders.push(provider);
    } else if (!warnedStaleActive.has(`${provider}:${id}`)) {
      // Only reachable by hand-editing: deleting the active profile resets it.
      warnedStaleActive.add(`${provider}:${id}`);
      log.warn(`The active ${provider} API profile ${id} does not exist; work that names no ${provider} profile uses Default`);
    }
  }

  let openRouterProfileId: string;
  if (harness && profileId !== DEFAULT_API_PROFILE_ID) {
    const link = findApiProfile(base, harness, profileId)?.openRouterProfileId ?? OPENROUTER_LINK_NONE;
    openRouterProfileId = link === OPENROUTER_LINK_ACTIVE ? activeApiProfileId(base, "openrouter") : link;
    // A link to a deleted profile fails closed.
    if (
      openRouterProfileId !== OPENROUTER_LINK_NONE &&
      openRouterProfileId !== DEFAULT_API_PROFILE_ID &&
      !findApiProfile(base, "openrouter", openRouterProfileId)
    ) {
      openRouterProfileId = OPENROUTER_LINK_NONE;
    }
  } else if (scope.kind === "background" && scope.openRouterProfile?.trim()) {
    openRouterProfileId = resolveApiProfileRef(base, "openrouter", scope.openRouterProfile);
  } else {
    openRouterProfileId = activeApiProfileId(base, "openrouter");
    if (openRouterProfileId !== DEFAULT_API_PROFILE_ID && !findApiProfile(base, "openrouter", openRouterProfileId))
      openRouterProfileId = DEFAULT_API_PROFILE_ID;
  }
  if (openRouterProfileId === OPENROUTER_LINK_NONE) {
    applyFields(out, "openrouter", undefined);
    namedProviders.push("openrouter");
  } else if (openRouterProfileId !== DEFAULT_API_PROFILE_ID) {
    applyFields(out, "openrouter", findApiProfile(base, "openrouter", openRouterProfileId)?.fields);
    namedProviders.push("openrouter");
  }

  const settings = out as AgentSettings as EffectiveSettings;
  const profileName = (harness && apiProfileName(base, harness, profileId)) || "Default";
  const contained = Boolean(harness && profileId !== DEFAULT_API_PROFILE_ID && findApiProfile(base, harness, profileId)?.contentPolicy !== "open");
  const resolved: ApiProfileProvenance = { harness, profileId, profileName, contained, openRouterProfileId, namedProviders };
  recordProvenance(settings, resolved);
  // A named profile that cannot run as configured refuses here, before any
  // route or tool acts on it, rather than at spawn after a switch was saved.
  if (harness && profileId !== DEFAULT_API_PROFILE_ID) assertNamedHarnessProfileUsable(settings, harness, profileName);
  return { settings, ...resolved };
}

/**
 * Resolve the settings `scope` runs with. Reads the settings file once (or uses
 * `base`, for a caller that already holds a fresh read) — resolve once per unit
 * of work and pass the result down, rather than re-resolving per helper.
 */
export function resolveEffectiveSettings(scope: SettingsScope, base: AgentSettings = getAgentSettings()): EffectiveSettings {
  return resolveApiProfileSelection(scope, base).settings;
}

export { SettingsUnreadableError };

/**
 * Brand an already-built settings object without reading anything. For tests,
 * which construct settings literals and call the helpers directly — production
 * code goes through {@link resolveEffectiveSettings}.
 */
export function effectiveSettingsForTest(settings: AgentSettings): EffectiveSettings {
  return settings as EffectiveSettings;
}
