/**
 * Settings → API edits one profile per provider at a time: the Default
 * profile (the top-level settings) or a named one. The page keeps its single
 * flat form; this module moves a provider's slice of it between the two.
 *
 * Pure, so the masked-key round trip can be tested without the page: a named
 * profile's slice is loaded from that profile's own (masked) fields and saved
 * back to that profile's route, where the masks resolve against that profile
 * only, while the flat save never carries a named profile's values into the
 * Default fields.
 */
import { API_PROFILE_FIELDS, API_PROFILE_PROVIDERS, DEFAULT_API_PROFILE_ID, type AgentSettings, type ApiProfileProvider } from "shared/types/index.js";
import { formFromSettings, sameFormValue, settingsFromForm, type ApiSettingsForm } from "../apiSettingsForm";

/** Which profile each provider's tab is editing. */
export type ProfileTargets = Record<ApiProfileProvider, string>;

export const DEFAULT_PROFILE_TARGETS: ProfileTargets = { "claude-code": "default", codex: "default", pi: "default", openrouter: "default" };

/** The form keys a provider's profile holds (they share their names with the settings fields). */
export function profileFormKeys(provider: ApiProfileProvider): (keyof ApiSettingsForm)[] {
  return [...API_PROFILE_FIELDS[provider]] as (keyof ApiSettingsForm)[];
}

/**
 * The settings as `provider`'s tab should show them when editing `target`.
 * Default: the stored settings. A named profile: its own fields replace ALL of
 * the provider's — a field it leaves unset shows empty, never Default's value,
 * because that is what its chats run with.
 */
export function settingsForTarget(settings: AgentSettings, provider: ApiProfileProvider, target: string): AgentSettings {
  if (target === DEFAULT_API_PROFILE_ID) return settings;
  const profile = settings.apiProfiles?.[provider]?.find((p) => p.id === target);
  const out: Record<string, unknown> = { ...settings };
  for (const field of API_PROFILE_FIELDS[provider]) {
    const value = (profile?.fields as Record<string, unknown> | undefined)?.[field];
    if (value === undefined) delete out[field];
    else out[field] = value;
  }
  // A named pi profile has its own switch; never the shared one's.
  if (provider === "pi") out.piDisablePromptCaching = (profile?.fields as Record<string, unknown> | undefined)?.piDisablePromptCaching === true;
  return out as AgentSettings;
}

/** `form` with `provider`'s slice replaced by `target`'s values. Every other field is left as the user has it. */
export function loadTarget(form: ApiSettingsForm, settings: AgentSettings, provider: ApiProfileProvider, target: string): ApiSettingsForm {
  const shown = formFromSettings(settingsForTarget(settings, provider, target));
  const next = { ...form } as Record<string, unknown>;
  for (const key of profileFormKeys(provider)) next[key] = shown[key];
  return next as unknown as ApiSettingsForm;
}

/** Whether `provider`'s slice differs from what `target` has saved. */
export function sliceDirty(form: ApiSettingsForm, settings: AgentSettings, provider: ApiProfileProvider, target: string): boolean {
  const saved = formFromSettings(settingsForTarget(settings, provider, target));
  return profileFormKeys(provider).some((key) => !sameFormValue(key, form[key], saved[key]));
}

export interface ProfileSave {
  provider: ApiProfileProvider;
  id: string;
  fields: Partial<AgentSettings>;
}

/**
 * What a provider's slice of the form held when it was last loaded from the
 * server, and for which profile. Save compares against it.
 */
export interface SliceBaseline {
  target: string;
  values: Record<string, unknown>;
}

export type SliceBaselines = Partial<Record<ApiProfileProvider, SliceBaseline>>;

/** `provider`'s slice of `form`, as a baseline for `target`. */
export function baselineOf(form: ApiSettingsForm, provider: ApiProfileProvider, target: string): SliceBaseline {
  const values: Record<string, unknown> = {};
  for (const key of profileFormKeys(provider)) values[key] = form[key];
  return { target, values };
}

/** Baselines for every provider's slice of `form`, each for its tab's target. */
export function baselinesOf(form: ApiSettingsForm, targets: ProfileTargets): SliceBaselines {
  const out: SliceBaselines = {};
  for (const provider of API_PROFILE_PROVIDERS) out[provider] = baselineOf(form, provider, targets[provider]);
  return out;
}

/** Whether `provider`'s slice differs from what was loaded into it. No baseline reads as unchanged. */
export function sliceChanged(form: ApiSettingsForm, provider: ApiProfileProvider, baseline: SliceBaseline | undefined): boolean {
  if (!baseline) return false;
  return profileFormKeys(provider).some((key) => !sameFormValue(key, form[key], baseline.values[key]));
}

/** A named profile's slice was edited against a baseline loaded for a different profile — never written. */
export class StaleProfileSliceError extends Error {
  constructor(readonly provider: ApiProfileProvider) {
    super(`The ${provider} tab's fields were not loaded for the profile it is editing. Reload the page before saving.`);
    this.name = "StaleProfileSliceError";
  }
}

/**
 * The page's Save, split by target. `flat` is the existing full-snapshot body
 * of `PUT /api/agent-settings`, minus every field of a provider whose tab is
 * editing a named profile (so a named profile's values never land in Default).
 *
 * A named profile gets only the fields the user CHANGED since its slice was
 * loaded from the server for that exact profile. So a Save can never send a
 * blank key or endpoint the form did not load (a stale or failed load shows
 * empty fields; they compare equal to an empty baseline only if the baseline
 * was loaded for this profile — otherwise the slice is refused outright), and
 * it never overwrites what another tab saved to a field this one did not
 * touch. An untouched profile is not written at all.
 */
export function splitSave(
  form: ApiSettingsForm,
  targets: ProfileTargets,
  baselines: SliceBaselines,
): { flat: Partial<AgentSettings>; profiles: ProfileSave[] } {
  const all = settingsFromForm(form) as Record<string, unknown>;
  const flat = { ...all };
  const profiles: ProfileSave[] = [];
  for (const provider of API_PROFILE_PROVIDERS) {
    const target = targets[provider];
    if (target === DEFAULT_API_PROFILE_ID) continue;
    for (const key of API_PROFILE_FIELDS[provider]) delete flat[key];
    const baseline = baselines[provider];
    if (!baseline || baseline.target !== target) throw new StaleProfileSliceError(provider);
    const fields: Record<string, unknown> = {};
    for (const key of profileFormKeys(provider)) {
      // `undefined` is an invalid request-parameters draft in a field the routing hides: never sent.
      if (!sameFormValue(key, form[key], baseline.values[key]) && all[key] !== undefined) fields[key] = all[key];
    }
    if (Object.keys(fields).length > 0) profiles.push({ provider, id: target, fields: fields as Partial<AgentSettings> });
  }
  return { flat: flat as Partial<AgentSettings>, profiles };
}

/** The form as the server has it now: every tab's slice from its target, global fields as saved. */
export function formForTargets(settings: AgentSettings, targets: ProfileTargets): ApiSettingsForm {
  let form = formFromSettings(settings);
  for (const provider of API_PROFILE_PROVIDERS) {
    if (targets[provider] !== DEFAULT_API_PROFILE_ID) form = loadTarget(form, settings, provider, targets[provider]);
  }
  return form;
}

/**
 * The saved settings as chats on `target` see them — what this tab's status
 * notes ("selected, but not in effect", "no OpenRouter key") must judge, rather
 * than the Default fields. Mirrors the server's resolution
 * (backend/src/services/effective-settings.ts): the target's own fields, and
 * the OpenRouter fields its link names — for a named harness profile the
 * linked OpenRouter profile ("none" by default: none at all), for Default the
 * active OpenRouter profile.
 */
export function savedViewFor(settings: AgentSettings, provider: "claude-code" | "codex" | "pi", target: string): AgentSettings {
  const own = settingsForTarget(settings, provider, target);
  const activeOr = settings.activeApiProfiles?.openrouter ?? DEFAULT_API_PROFILE_ID;
  let link: string = activeOr;
  if (target !== DEFAULT_API_PROFILE_ID) {
    const named = settings.apiProfiles?.[provider]?.find((p) => p.id === target)?.openRouterProfileId ?? "none";
    link = named === "active" ? activeOr : named;
  }
  if (link === "none" || (link !== DEFAULT_API_PROFILE_ID && !settings.apiProfiles?.openrouter?.some((p) => p.id === link))) {
    const out: Record<string, unknown> = { ...own };
    for (const field of API_PROFILE_FIELDS.openrouter) delete out[field];
    return out as AgentSettings;
  }
  const orView = settingsForTarget(settings, "openrouter", link);
  const out: Record<string, unknown> = { ...own };
  for (const field of API_PROFILE_FIELDS.openrouter) {
    const value = (orView as Record<string, unknown>)[field];
    if (value === undefined) delete out[field];
    else out[field] = value;
  }
  return out as AgentSettings;
}
