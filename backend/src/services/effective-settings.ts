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
 * A settings file that exists but cannot be read fails closed: the store's
 * fallback is "no endpoint, no key", which would run the work on the ambient
 * env or the subscription login. `chat` and `new-chat` always throw
 * {@link SettingsUnreadableError}; `background` throws too unless its caller
 * says `ifUnreadable: "defaults"`, which only work that sends no content to a
 * provider may say (status cards, catalog listings).
 *
 * Otherwise every scope resolves to the stored settings unchanged; the scopes exist
 * so profile selection lands in one function. `settings-access.test.ts` keeps
 * new files from reading the global settings around this door.
 */
import type { AgentSettings } from "shared/types/index.js";
import { getAgentSettings } from "./agent-settings.js";
import { unreadableSettingsError } from "./settings-read-state.js";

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
   */
  | { kind: "background"; ifUnreadable?: "refuse" | "defaults" }
  /**
   * A chat about to be created on `provider` (undefined ⇒ claude-code), or an
   * automation definition (cron action, trigger, job step) that will create one.
   */
  | { kind: "new-chat"; provider: string | undefined }
  /** An existing chat: every turn, resume and utility call made on its behalf. */
  | { kind: "chat"; provider: string | undefined; meta: ChatSettingsMeta };

/**
 * Resolve the settings `scope` runs with. Reads the settings file once (or uses
 * `base`, for a caller that already holds a fresh read) — resolve once per unit
 * of work and pass the result down, rather than re-resolving per helper.
 */
export function resolveEffectiveSettings(scope: SettingsScope, base: AgentSettings = getAgentSettings()): EffectiveSettings {
  const error = unreadableSettingsError(base);
  if (error !== undefined && !(scope.kind === "background" && scope.ifUnreadable === "defaults")) throw new SettingsUnreadableError(error);
  return base as EffectiveSettings;
}

/**
 * The settings file exists but could not be read, so there is no telling which
 * endpoint and credentials this work should use. Thrown rather than run on the
 * ambient env; nothing has been sent when it is.
 */
export class SettingsUnreadableError extends Error {
  readonly code = "SETTINGS_UNREADABLE";
  constructor(readonly readError: string) {
    super(
      `Callboard's settings file (agent-settings.json) could not be read (${readError}), so nothing was sent to a model provider. Fix or restore the file, then retry.`,
    );
    this.name = "SettingsUnreadableError";
  }
}

/**
 * Brand an already-built settings object without reading anything. For tests,
 * which construct settings literals and call the helpers directly — production
 * code goes through {@link resolveEffectiveSettings}.
 */
export function effectiveSettingsForTest(settings: AgentSettings): EffectiveSettings {
  return settings as EffectiveSettings;
}
