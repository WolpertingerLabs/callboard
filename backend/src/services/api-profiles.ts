/**
 * Named API configuration profiles: lookup and the writes behind the profile
 * routes. Resolution — which profile a piece of work runs with, and what its
 * settings then are — lives in effective-settings.ts.
 *
 * A provider's Default profile is the top-level settings fields, addressed by
 * the reserved id `"default"`; named profiles are stored under `apiProfiles`.
 * See plans/api-config-profiles.md.
 */
import { randomBytes } from "node:crypto";
import {
  API_PROFILE_FIELDS,
  API_PROFILE_PROVIDERS,
  DEFAULT_API_PROFILE_ID,
  OPENROUTER_LINK_NONE,
  defaultApiProfileLabel,
  type AgentSettings,
  type ApiProfile,
  type ApiProfileProvider,
  type ApiProfileSummary,
  type ApiProfilesListing,
  type ApiProfileContentPolicy,
  type ApiProfileRef,
  type HarnessApiProfileProvider,
  type OpenRouterProfileLink,
} from "shared";
import { getAgentSettings, updateAgentSettingsWith } from "./agent-settings.js";

export const API_PROFILE_NAME_MAX = 60;

/** What a generated profile id looks like (`prof_<hex>`); no name may look like one. */
const PROFILE_ID_SHAPE = /^prof_/i;

const PROVIDER_LABELS: Record<ApiProfileProvider, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "pi", openrouter: "OpenRouter" };

export function apiProfileProviderLabel(provider: ApiProfileProvider): string {
  return PROVIDER_LABELS[provider];
}

export function isApiProfileProvider(value: unknown): value is ApiProfileProvider {
  return typeof value === "string" && (API_PROFILE_PROVIDERS as readonly string[]).includes(value);
}

/**
 * A profile a chat, a request or an automation named does not exist (deleted,
 * mistyped, or from another install). Never answered by falling back to
 * another profile: a chat on a deleted "HIPAA" profile must not quietly run on
 * the regular endpoint.
 */
export class ApiProfileMissingError extends Error {
  readonly code = "api_profile_missing";
  constructor(
    readonly provider: ApiProfileProvider,
    readonly profileRef: string,
    context: "chat" | "request" = "request",
  ) {
    super(
      context === "chat"
        ? `This chat's ${PROVIDER_LABELS[provider]} API profile no longer exists (it was deleted). Pick a profile for this chat, then send again.`
        : `There is no ${PROVIDER_LABELS[provider]} API profile "${profileRef}". Check Settings → API → ${PROVIDER_LABELS[provider]} for its name.`,
    );
    this.name = "ApiProfileMissingError";
  }
}

/** A profile write the caller must fix (bad name, unknown profile, …). `status` is the HTTP status to answer with. */
export class ApiProfileWriteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "ApiProfileWriteError";
  }
}

export function listApiProfiles<P extends ApiProfileProvider>(settings: AgentSettings, provider: P): ApiProfile<P>[] {
  return (settings.apiProfiles?.[provider] ?? []) as ApiProfile<P>[];
}

export function findApiProfile<P extends ApiProfileProvider>(settings: AgentSettings, provider: P, id: string): ApiProfile<P> | undefined {
  return listApiProfiles(settings, provider).find((p) => p.id === id);
}

/** The active profile id for `provider`: `"default"` when none is set. A stale id is returned as is; resolution fails it closed. */
export function activeApiProfileId(settings: AgentSettings, provider: ApiProfileProvider): string {
  return settings.activeApiProfiles?.[provider] || DEFAULT_API_PROFILE_ID;
}

/**
 * The id `ref` names among `provider`'s profiles: an id, a name (compared
 * case-insensitively), `"default"`, or the Default profile's display name.
 * Throws {@link ApiProfileMissingError} when it names none.
 */
export function resolveApiProfileRef(settings: AgentSettings, provider: ApiProfileProvider, ref: string): string {
  const wanted = ref.trim();
  if (!wanted || wanted === DEFAULT_API_PROFILE_ID) return DEFAULT_API_PROFILE_ID;
  const profiles = listApiProfiles(settings, provider);
  const byId = profiles.find((p) => p.id === wanted);
  if (byId) return byId.id;
  const lower = wanted.toLowerCase();
  const byName = profiles.find((p) => p.name.trim().toLowerCase() === lower);
  if (byName) return byName.id;
  if (defaultApiProfileLabel(settings, provider).toLowerCase() === lower) return DEFAULT_API_PROFILE_ID;
  throw new ApiProfileMissingError(provider, wanted);
}

/** The display name of profile `id`, or `undefined` when it does not exist. */
export function apiProfileName(settings: AgentSettings, provider: ApiProfileProvider, id: string): string | undefined {
  if (id === DEFAULT_API_PROFILE_ID) return defaultApiProfileLabel(settings, provider);
  return findApiProfile(settings, provider, id)?.name;
}

/** The secret-free listing: Default first, then the named profiles. */
export function apiProfilesListing(settings: AgentSettings): ApiProfilesListing {
  const profiles = {} as ApiProfilesListing["profiles"];
  const active = {} as ApiProfilesListing["active"];
  for (const provider of API_PROFILE_PROVIDERS) {
    const named: ApiProfileSummary[] = listApiProfiles(settings, provider).map((p) => ({
      id: p.id,
      name: p.name,
      ...(provider !== "openrouter" && {
        openRouterProfileId: p.openRouterProfileId ?? OPENROUTER_LINK_NONE,
        contentPolicy: p.contentPolicy ?? "contained",
        // Entries naming a deleted profile are dropped from the listing.
        allowedHandoffProfiles: (p.allowedHandoffProfiles ?? []).filter(
          (r) => r.id === DEFAULT_API_PROFILE_ID || findApiProfile(settings, r.provider, r.id) !== undefined,
        ),
      }),
    }));
    const dflt: ApiProfileSummary = {
      id: DEFAULT_API_PROFILE_ID,
      name: defaultApiProfileLabel(settings, provider),
      ...(provider !== "openrouter" && { contentPolicy: "open" }),
    };
    profiles[provider] = [dflt, ...named];
    const current = activeApiProfileId(settings, provider);
    active[provider] = current === DEFAULT_API_PROFILE_ID || findApiProfile(settings, provider, current) ? current : DEFAULT_API_PROFILE_ID;
  }
  return { profiles, active };
}

/**
 * Whether any Claude Code, Codex or pi profile other than Default exists.
 * Reads the stored settings. (An unreadable file reads as none; every caller
 * resolves settings next, and that refuses it.)
 */
export function hasNamedHarnessProfiles(settings: AgentSettings = getAgentSettings()): boolean {
  return (["claude-code", "codex", "pi"] as const).some((provider) => listApiProfiles(settings, provider).length > 0);
}

/** The listing, from the stored settings. For callers that hold no settings read. */
export function currentApiProfilesListing(): ApiProfilesListing {
  return apiProfilesListing(getAgentSettings());
}

/** {@link resolveApiProfileRef} against the stored settings. */
export function resolveApiProfileRefNow(provider: ApiProfileProvider, ref: string): string {
  return resolveApiProfileRef(getAgentSettings(), provider, ref);
}

// ── Writes ──────────────────────────────────────────────────────────

/** Default's fields for `provider`, as a profile would hold them. */
export function defaultProfileFields<P extends ApiProfileProvider>(settings: AgentSettings, provider: P): ApiProfile<P>["fields"] {
  const fields: Record<string, unknown> = {};
  for (const field of API_PROFILE_FIELDS[provider]) {
    const value = settings[field];
    // A copy: object-valued fields (request parameters) must never be shared between profiles.
    if (value !== undefined) fields[field] = structuredClone(value);
  }
  // pi's Default follows the old shared switch until it has its own value.
  if (provider === "pi" && settings.piDisablePromptCaching === undefined && settings.disablePromptCaching !== undefined) {
    fields.piDisablePromptCaching = settings.disablePromptCaching;
  }
  return fields as ApiProfile<P>["fields"];
}

function checkName(settings: AgentSettings, provider: ApiProfileProvider, raw: unknown, exceptId?: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new ApiProfileWriteError("A profile needs a name.");
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!name) throw new ApiProfileWriteError("A profile needs a name.");
  if (name.length > API_PROFILE_NAME_MAX) throw new ApiProfileWriteError(`A profile name can be at most ${API_PROFILE_NAME_MAX} characters.`);
  const lower = name.toLowerCase();
  if (lower === DEFAULT_API_PROFILE_ID || lower === defaultApiProfileLabel(settings, provider).toLowerCase()) {
    throw new ApiProfileWriteError(`"${name}" is the name of the Default profile. Pick another name.`, 409);
  }
  // Refs are looked up by id first, so a name shaped like an id could be
  // shadowed by (or shadow) a real profile's id. Ids are "prof_<hex>".
  if (PROFILE_ID_SHAPE.test(name)) throw new ApiProfileWriteError(`"${name}" looks like a profile id. Pick a name that doesn't start with "prof_".`);
  if (listApiProfiles(settings, provider).some((p) => p.id !== exceptId && p.name.trim().toLowerCase() === lower)) {
    throw new ApiProfileWriteError(`There is already a ${PROVIDER_LABELS[provider]} profile named "${name}".`, 409);
  }
  return name;
}

function checkContentPolicy(provider: ApiProfileProvider, value: unknown): ApiProfileContentPolicy {
  if (provider === "openrouter") throw new ApiProfileWriteError("OpenRouter profiles have no content policy; set it on the engine's profile.");
  if (value !== "contained" && value !== "open") throw new ApiProfileWriteError('contentPolicy must be "contained" or "open".');
  return value;
}

function checkHandoffList(settings: AgentSettings, provider: ApiProfileProvider, selfId: string, value: unknown): ApiProfileRef[] {
  if (provider === "openrouter") throw new ApiProfileWriteError("OpenRouter profiles have no hand-off list; set it on the engine's profile.");
  if (!Array.isArray(value)) throw new ApiProfileWriteError("allowedHandoffProfiles must be a list of { provider, id }.");
  const out: ApiProfileRef[] = [];
  for (const entry of value) {
    const ref = entry as Partial<ApiProfileRef> | null;
    const target = ref && typeof ref === "object" ? ref.provider : undefined;
    if (!ref || !isHarnessProvider(target) || typeof ref.id !== "string") {
      throw new ApiProfileWriteError('Each entry of allowedHandoffProfiles must be { provider: "claude-code" | "codex" | "pi", id }.');
    }
    if (ref.id !== DEFAULT_API_PROFILE_ID && !findApiProfile(settings, target, ref.id)) {
      throw new ApiProfileWriteError(`allowedHandoffProfiles names a ${PROVIDER_LABELS[target]} profile that does not exist.`, 404);
    }
    if (target === provider && ref.id === selfId) continue; // the profile itself is always allowed
    if (!out.some((r) => r.provider === target && r.id === ref.id)) out.push({ provider: target, id: ref.id });
  }
  return out;
}

const isHarnessProvider = (value: unknown): value is HarnessApiProfileProvider => value === "claude-code" || value === "codex" || value === "pi";

/**
 * Whether content may leave a chat on `provider`'s profile `id` for `target`
 * on an agent's initiative. Default is open; a named profile is contained
 * unless set to "open" (absent ⇒ contained), and a contained one allows only
 * itself and its `allowedHandoffProfiles` (entries naming a deleted profile
 * allow nothing). A profile that no longer exists is treated as contained
 * with no list: its chats can't run anyway.
 */
/** Whether `provider`'s named profile `id` is contained (absent policy ⇒ contained; a deleted profile counts as contained). Default never is. */
export function isContainedProfile(provider: HarnessApiProfileProvider, id: string): boolean {
  if (id === DEFAULT_API_PROFILE_ID) return false;
  return findApiProfile(getAgentSettings(), provider, id)?.contentPolicy !== "open";
}

export function handoffAllowed(
  source: { provider: HarnessApiProfileProvider; id: string },
  target: { provider: HarnessApiProfileProvider; id: string },
): boolean {
  if (source.id === DEFAULT_API_PROFILE_ID) return true;
  if (source.provider === target.provider && source.id === target.id) return true;
  const profile = findApiProfile(getAgentSettings(), source.provider, source.id);
  if (profile?.contentPolicy === "open") return true;
  return (profile?.allowedHandoffProfiles ?? []).some((r) => r.provider === target.provider && r.id === target.id);
}

function checkLink(settings: AgentSettings, provider: ApiProfileProvider, link: unknown): OpenRouterProfileLink {
  if (provider === "openrouter") throw new ApiProfileWriteError("OpenRouter profiles do not link another OpenRouter profile.");
  if (link === "none" || link === "active" || link === DEFAULT_API_PROFILE_ID) return link;
  if (typeof link === "string" && findApiProfile(settings, "openrouter", link)) return link;
  throw new ApiProfileWriteError('openRouterProfileId must be "none", "active", "default" or the id of an OpenRouter profile.');
}

function withProfiles<P extends ApiProfileProvider>(settings: AgentSettings, provider: P, profiles: ApiProfile<P>[]): AgentSettings {
  const all = { ...(settings.apiProfiles ?? {}) } as Record<string, unknown>;
  if (profiles.length > 0) all[provider] = profiles;
  else delete all[provider];
  const next: AgentSettings = { ...settings, apiProfiles: all as AgentSettings["apiProfiles"] };
  if (Object.keys(all).length === 0) delete next.apiProfiles;
  return next;
}

function newProfileId(): string {
  return `prof_${randomBytes(6).toString("hex")}`;
}

/**
 * Create a profile. `copyFrom` (`"default"` or a profile id) copies that
 * profile's fields, secrets included — here, server-side, so a duplicate never
 * round-trips a masked key through the browser. Without it the profile starts
 * blank. A harness profile's OpenRouter link starts at `"none"` unless copied
 * from a named profile that has one.
 */
/** The OpenRouter profile a Default harness profile resolves to: the active one ("default" when it is Default or stale). */
function defaultOpenRouterLink(settings: AgentSettings): OpenRouterProfileLink {
  const active = activeApiProfileId(settings, "openrouter");
  return active !== DEFAULT_API_PROFILE_ID && findApiProfile(settings, "openrouter", active) ? active : DEFAULT_API_PROFILE_ID;
}

export function createApiProfile<P extends ApiProfileProvider>(provider: P, input: { name: unknown; copyFrom?: unknown }): ApiProfile<P> {
  let created!: ApiProfile<P>;
  updateAgentSettingsWith((settings) => {
    const name = checkName(settings, provider, input.name);
    let fields: ApiProfile<P>["fields"] = {};
    let link: OpenRouterProfileLink | undefined = provider === "openrouter" ? undefined : OPENROUTER_LINK_NONE;
    // Every new named harness profile starts contained (a copy keeps its source's policy).
    let policy: Pick<ApiProfile, "contentPolicy" | "allowedHandoffProfiles"> =
      provider === "openrouter" ? {} : { contentPolicy: "contained", allowedHandoffProfiles: [] };
    if (input.copyFrom !== undefined && input.copyFrom !== null && input.copyFrom !== "") {
      if (typeof input.copyFrom !== "string") throw new ApiProfileWriteError("copyFrom must be a profile id.");
      if (input.copyFrom === DEFAULT_API_PROFILE_ID) {
        fields = defaultProfileFields(settings, provider);
        // Default uses the active OpenRouter profile; the copy links the one
        // that is active now, by id (not "active", so it can't drift later), so
        // it resolves exactly as Default does: same subscription routing,
        // utility completions, voice and read aloud.
        if (provider !== "openrouter") link = defaultOpenRouterLink(settings);
      } else {
        const source = findApiProfile(settings, provider, input.copyFrom);
        if (!source) throw new ApiProfileWriteError(`There is no ${PROVIDER_LABELS[provider]} profile to copy with that id.`, 404);
        fields = structuredClone(source.fields);
        if (provider !== "openrouter") {
          link = source.openRouterProfileId ?? OPENROUTER_LINK_NONE;
          policy = { contentPolicy: source.contentPolicy ?? "contained", allowedHandoffProfiles: [...(source.allowedHandoffProfiles ?? [])] };
        }
      }
    }
    const now = new Date().toISOString();
    created = { id: newProfileId(), name, fields, ...(link && { openRouterProfileId: link }), ...policy, createdAt: now, updatedAt: now };
    return withProfiles(settings, provider, [...listApiProfiles(settings, provider), created]);
  });
  return created;
}

/**
 * Change a profile's name, fields or OpenRouter link. `fields` must already be
 * normalized and have its masks resolved against THIS profile (the route does
 * that); each key present replaces that field, and `undefined` clears it.
 */
export function updateApiProfile<P extends ApiProfileProvider>(
  provider: P,
  id: string,
  patch: { name?: unknown; fields?: ApiProfile<P>["fields"]; openRouterProfileId?: unknown; contentPolicy?: unknown; allowedHandoffProfiles?: unknown },
): ApiProfile<P> {
  let updated!: ApiProfile<P>;
  updateAgentSettingsWith((settings) => {
    const profiles = listApiProfiles(settings, provider);
    const index = profiles.findIndex((p) => p.id === id);
    if (index < 0) throw new ApiProfileWriteError(`There is no ${PROVIDER_LABELS[provider]} profile with that id.`, 404);
    const current = profiles[index];
    const fields: Record<string, unknown> = { ...current.fields };
    for (const [key, value] of Object.entries(patch.fields ?? {})) {
      if (value === undefined) delete fields[key];
      else fields[key] = value;
    }
    updated = {
      ...current,
      ...(patch.name !== undefined && { name: checkName(settings, provider, patch.name, id) }),
      ...(patch.openRouterProfileId !== undefined && { openRouterProfileId: checkLink(settings, provider, patch.openRouterProfileId) }),
      ...(patch.contentPolicy !== undefined && { contentPolicy: checkContentPolicy(provider, patch.contentPolicy) }),
      ...(patch.allowedHandoffProfiles !== undefined && { allowedHandoffProfiles: checkHandoffList(settings, provider, id, patch.allowedHandoffProfiles) }),
      fields: fields as ApiProfile<P>["fields"],
      updatedAt: new Date().toISOString(),
    };
    const next = [...profiles];
    next[index] = updated;
    return withProfiles(settings, provider, next);
  });
  return updated;
}

/**
 * Delete a profile. When it was the active one, Default becomes active. Chats
 * on it are left as they are and refuse to run until switched; harness
 * profiles linking a deleted OpenRouter profile read the link as "none".
 */
export function deleteApiProfile(provider: ApiProfileProvider, id: string): { wasActive: boolean } {
  let wasActive = false;
  updateAgentSettingsWith((settings) => {
    const profiles = listApiProfiles(settings, provider);
    if (!profiles.some((p) => p.id === id)) throw new ApiProfileWriteError(`There is no ${PROVIDER_LABELS[provider]} profile with that id.`, 404);
    let next = withProfiles(
      settings,
      provider,
      profiles.filter((p) => p.id !== id),
    );
    if (next.activeApiProfiles?.[provider] === id) {
      wasActive = true;
      const active = { ...next.activeApiProfiles };
      delete active[provider];
      next = { ...next, activeApiProfiles: active };
      if (Object.keys(active).length === 0) delete next.activeApiProfiles;
    }
    return next;
  });
  return { wasActive };
}

/** Make `id` (or `"default"`) the active profile for `provider`. */
export function setActiveApiProfile(provider: ApiProfileProvider, id: string): void {
  updateAgentSettingsWith((settings) => {
    const active = { ...(settings.activeApiProfiles ?? {}) };
    if (id === DEFAULT_API_PROFILE_ID) delete active[provider];
    else if (findApiProfile(settings, provider, id)) active[provider] = id;
    else throw new ApiProfileWriteError(`There is no ${PROVIDER_LABELS[provider]} profile with that id.`, 404);
    const next: AgentSettings = { ...settings, activeApiProfiles: active };
    if (Object.keys(active).length === 0) delete next.activeApiProfiles;
    return next;
  });
}

/** Rename `provider`'s Default profile. Blank restores "Default". The id stays `"default"`. */
export function setDefaultApiProfileLabel(provider: ApiProfileProvider, label: unknown): string {
  let applied = "Default";
  updateAgentSettingsWith((settings) => {
    const labels = { ...(settings.defaultApiProfileLabels ?? {}) };
    if (label === undefined || label === null || (typeof label === "string" && !label.trim())) {
      delete labels[provider];
    } else {
      if (typeof label !== "string") throw new ApiProfileWriteError("label must be a string.");
      // eslint-disable-next-line no-control-regex
      const clean = label.replace(/[\u0000-\u001f\u007f]/g, "").trim();
      if (clean.length > API_PROFILE_NAME_MAX) throw new ApiProfileWriteError(`A profile name can be at most ${API_PROFILE_NAME_MAX} characters.`);
      if (listApiProfiles(settings, provider).some((p) => p.name.trim().toLowerCase() === clean.toLowerCase())) {
        throw new ApiProfileWriteError(`There is already a ${PROVIDER_LABELS[provider]} profile named "${clean}".`, 409);
      }
      labels[provider] = clean;
      applied = clean;
    }
    const next: AgentSettings = { ...settings, defaultApiProfileLabels: labels };
    if (Object.keys(labels).length === 0) delete next.defaultApiProfileLabels;
    return next;
  });
  return applied;
}
