/**
 * Which API profile a session started on someone's behalf runs on, when it
 * names none: a start_chat_session child, an agent tool's session, a fork onto
 * another engine, a job step. And the rule they share: content of a chat on a
 * named profile never leaves that profile implicitly. A destination on the
 * caller's own engine inherits the caller's profile; one whose profile would
 * be picked for it (another engine's active profile) is refused until the
 * caller names a profile. Kept apart from the modules that call it so it can
 * be tested on its own.
 */
import {
  API_PROFILE_PROVIDERS,
  DEFAULT_API_PROFILE_ID,
  apiProfileProviderForHarness,
  type ApiProfileRef,
  type CronAction,
  type JobDefinitionPayload,
  type JobRun,
} from "shared/types/index.js";
import {
  ApiProfileContainedError,
  ApiProfileHandoffError,
  ApiProfileMissingError,
  apiProfileRefusal,
  resolveApiProfileSelection,
  type EffectiveSettings,
} from "./effective-settings.js";
import { currentApiProfilesListing, handoffAllowed, hasNamedHarnessProfiles, isContainedProfile, resolveApiProfileRefNow } from "./api-profiles.js";
import { chatFileService } from "./chat-file-service.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { assertReasoningEffort } from "./reasoning-capabilities.js";

const engine = (provider: string | undefined) => provider || "claude-code";

/** Whether `apiProfileId` (absent ⇒ Default) is a named profile. */
export function isNamedApiProfile(apiProfileId: string | undefined): boolean {
  return Boolean(apiProfileId) && apiProfileId !== DEFAULT_API_PROFILE_ID;
}

/** The display name of a source's profile, for refusal messages. */
function sourceProfileLabel(provider: string | undefined, apiProfileId: string): string {
  const harness = apiProfileProviderForHarness(provider);
  return (harness && currentApiProfilesListing().profiles[harness].find((p) => p.id === apiProfileId)?.name) || apiProfileId;
}

/**
 * The refusal for content leaving a chat on a named profile for `destination`
 * (a phrase: "a session on codex") whose profile nobody chose.
 */
export function implicitHandoffError(source: { provider: string | undefined; apiProfileId: string }, destination: string): ApiProfileHandoffError {
  return new ApiProfileHandoffError(
    `This chat runs on the API profile "${sourceProfileLabel(source.provider, source.apiProfileId)}", and ${destination} would run on a profile nobody chose for it, ` +
      "so its content was not sent. Pass `apiProfile` (a profile name or id of the destination's engine; list_api_profiles names them) to choose where it runs.",
  );
}

/**
 * Refuse ({@link ApiProfileContainedError}) content leaving a chat on a
 * contained profile, on an agent's initiative, for a profile that profile
 * doesn't allow (see `ApiProfileContentPolicy`). `target.profileId` is the
 * destination's resolved id. A source on Default, or off any engine with
 * profiles, passes.
 */
export function assertHandoffAllowed(
  source: ContentSource | undefined,
  target: { provider: string | undefined; profileId: string },
  destination: string,
): void {
  if (!source) return;
  const to = apiProfileProviderForHarness(engine(target.provider));
  if (!to) return;
  const from = apiProfileProviderForHarness(engine(source.provider));
  if (from && isNamedApiProfile(source.apiProfileId) && !handoffAllowed({ provider: from, id: source.apiProfileId! }, { provider: to, id: target.profileId })) {
    throw new ApiProfileContainedError(sourceProfileLabel(source.provider, source.apiProfileId!), destination);
  }
  // Content that reached this chat from a contained profile stays bound by
  // that profile's policy too, however many hops away: HIPAA → X (open) →
  // Default is refused at the second hop.
  const origin = source.contentOrigin;
  if (origin && !handoffAllowed(origin, { provider: to, id: target.profileId })) {
    throw new ApiProfileContainedError(sourceProfileLabel(origin.provider, origin.id), destination);
  }
}

/** Where a chat's content may go on an agent's initiative: its engine, its profile, and the contained profile its content came from, if any. */
export interface ContentSource {
  provider: string | undefined;
  apiProfileId: string | undefined;
  contentOrigin?: ApiProfileRef;
}

/** A chat's recorded `contentOrigin`, when well formed. */
export function chatContentOrigin(meta: Readonly<Record<string, unknown>> | undefined): ApiProfileRef | undefined {
  const raw = meta?.contentOrigin as Partial<ApiProfileRef> | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return undefined;
  const provider = apiProfileProviderForHarness(raw.provider);
  return provider ? { provider, id: raw.id } : undefined;
}

/**
 * The `contentOrigin` a chat started from `source` on an agent's initiative
 * records: the source's own origin if it has one, else the source's profile
 * when that profile is contained, else none (content from an open profile or
 * Default carries no lineage).
 */
export function contentOriginFor(source: ContentSource | undefined): ApiProfileRef | undefined {
  if (!source) return undefined;
  if (source.contentOrigin) return source.contentOrigin;
  const provider = apiProfileProviderForHarness(engine(source.provider));
  if (!provider || !isNamedApiProfile(source.apiProfileId)) return undefined;
  return isContainedProfile(provider, source.apiProfileId!) ? { provider, id: source.apiProfileId! } : undefined;
}

/** The contained profiles a chat's content is bound by: its own (if contained) and its origin. */
function governingProfiles(target: ContentSource): ApiProfileRef[] {
  const out: ApiProfileRef[] = [];
  const provider = apiProfileProviderForHarness(engine(target.provider));
  if (provider && isNamedApiProfile(target.apiProfileId) && isContainedProfile(provider, target.apiProfileId!))
    out.push({ provider, id: target.apiProfileId! });
  if (target.contentOrigin && !out.some((r) => r.provider === target.contentOrigin!.provider && r.id === target.contentOrigin!.id))
    out.push(target.contentOrigin);
  return out;
}

/**
 * The `contentOrigin` a chat currently carries, read live from its record
 * (a read earlier in the same turn may have just set it), else `fallback`
 * (what the turn started with).
 */
export function liveContentOrigin(chatId: string | undefined, fallback?: ApiProfileRef): ApiProfileRef | undefined {
  const stored = chatId ? chatContentOrigin(parseChatMetadata(chatFileService.getChat(chatId)?.metadata)) : undefined;
  return stored ?? fallback;
}

/**
 * Reading taints the reader. When an agent in `readerChatId` reads a chat whose
 * content is bound to a contained profile, from a chat that is not on that
 * profile itself, the reader takes that binding as its own `contentOrigin`
 * (persisted), so the content can't leave by a later hand-off from the reader
 * either. One chat carries one origin: a reader already bound to a different
 * one is refused. Call only after `readRefusal` allowed the read. Returns the
 * refusal message, or `undefined` when the read may go ahead.
 */
export function taintReaderOnRead(readerChatId: string | undefined, reader: ContentSource | undefined, target: ContentSource): string | undefined {
  const binding = contentOriginFor(target);
  if (!binding) return undefined;
  const readerProvider = apiProfileProviderForHarness(engine(reader?.provider));
  if (readerProvider === binding.provider && reader?.apiProfileId === binding.id) return undefined; // on the binding profile itself
  const current = liveContentOrigin(readerChatId, reader?.contentOrigin);
  if (current) {
    if (current.provider === binding.provider && current.id === binding.id) return undefined;
    return (
      `That chat's content is bound to the API profile "${sourceProfileLabel(binding.provider, binding.id)}", and this chat already carries content bound to ` +
      `"${sourceProfileLabel(current.provider, current.id)}", so it can't read it too. Ask the user to open it.`
    );
  }
  if (!readerChatId || !chatFileService.updateChatMetadata(readerChatId, { contentOrigin: binding })) {
    return "This chat has no stored record yet to carry the read content's API-profile binding, so it can't read that chat. Try again once it has started.";
  }
  return undefined;
}

/**
 * Whether the agent in a chat may read some content, or why not: the read
 * side of contentPolicy (`readRefusal`), then the taint a permitted read
 * leaves on the reader (`taintReaderOnRead`). For the tool specs, which know
 * their chat's engine, profile and id.
 */
export function makeReadAdmitter(
  caller: () => { provider: string | undefined; apiProfileId: string | undefined } | undefined,
  chatId: () => string | undefined,
  fallbackOrigin?: ApiProfileRef,
): (target: ContentSource) => string | undefined {
  return (target) => {
    const c = caller();
    // taintReaderOnRead reads the caller's live origin itself, and only for a
    // governed target: nothing is looked up per row for ungoverned ones.
    return readRefusal(c, target) ?? taintReaderOnRead(chatId(), c && { ...c, contentOrigin: fallbackOrigin }, target);
  };
}

/**
 * The read-side policy for one tool call over many chats (search rows, tree
 * nodes): `undefined` when no chat can be governed at all (no named harness
 * profile exists, and no chat carries a `contentOrigin`; an origin naming a
 * deleted profile still governs), so callers skip the filter entirely.
 * Otherwise a lookup of each chat's lineage from ONE snapshot of the stored
 * records, built on first use, never a per-row `getChat` (which, for a chat
 * filed under a later session or with no record, scans the directory).
 */
export function readPolicyScope(): ((chatId: string) => ContentSource) | undefined {
  // The settings read first: with a named profile the scope is on, and the
  // records are only read if a row is actually looked up.
  let chats = hasNamedHarnessProfiles() ? undefined : chatFileService.getAllChats();
  if (chats && !chats.some((c) => typeof c.metadata === "string" && c.metadata.includes('"contentOrigin"'))) return undefined;
  let index: Map<string, string | null | undefined> | undefined;
  return (chatId) => {
    if (!index) {
      index = new Map();
      chats ??= chatFileService.getAllChats();
      for (const c of chats) {
        index.set(c.id, c.metadata);
        if (c.session_id && !index.has(c.session_id)) index.set(c.session_id, c.metadata);
      }
    }
    return contentSourceOfMeta(parseChatMetadata(index.get(chatId)));
  };
}

/** A chat's content lineage, from its metadata: engine, profile and contentOrigin. */
export function contentSourceOfMeta(meta: Readonly<Record<string, unknown>>): ContentSource {
  return {
    provider: typeof meta.provider === "string" ? meta.provider : undefined,
    apiProfileId: typeof meta.apiProfileId === "string" ? meta.apiProfileId : undefined,
    contentOrigin: chatContentOrigin(meta),
  };
}

/**
 * Why a tool on `caller`'s chat may not read `target`'s content (its
 * transcript, title, pending tool input), or `undefined`. The read side of
 * `contentPolicy`: a chat on a contained profile, or carrying a contained
 * `contentOrigin`, is readable only from a chat on that profile or one it
 * allows. A caller whose profile is unknown counts as Default. User reads
 * through the UI don't go through this.
 */
export function readRefusal(caller: { provider: string | undefined; apiProfileId: string | undefined } | undefined, target: ContentSource): string | undefined {
  const governing = governingProfiles(target);
  if (governing.length === 0) return undefined;
  const callerProvider = apiProfileProviderForHarness(engine(caller?.provider));
  const callerId = caller?.provider !== undefined && caller.apiProfileId ? caller.apiProfileId : DEFAULT_API_PROFILE_ID;
  for (const g of governing) {
    if (callerProvider && handoffAllowed(g, { provider: callerProvider, id: callerId })) continue;
    return (
      `That chat's content is kept on the API profile "${sourceProfileLabel(g.provider, g.id)}", and this chat is not on it or a profile it allows, ` +
      "so it can't be read from here. Ask the user to open it."
    );
  }
  return undefined;
}

/**
 * Why a job definition written from a chat on a contained profile may not be
 * saved, or `undefined`: a profile named in `defaults` or on a step that the
 * chat's profile doesn't allow. Steps naming none are fine: spawned from that
 * chat they inherit its profile, and spawned by the user it's the user's call.
 */
export function jobDefinitionContainmentRefusal(
  caller: ContentSource | undefined,
  def: Pick<JobDefinitionPayload, "defaults" | "steps">,
): ApiProfileContainedError | undefined {
  // A chat on Default can still carry a contained origin (its policy may allow
  // Default): the origin's policy applies at save too, not only at step start.
  if (!caller || (!isNamedApiProfile(caller.apiProfileId) && !caller.contentOrigin)) return undefined;
  const defaultProvider = def.defaults?.provider;
  const named: { provider: string | undefined; ref: string; where: string }[] = [];
  if (typeof def.defaults?.apiProfile === "string" && def.defaults.apiProfile.trim())
    named.push({ provider: defaultProvider, ref: def.defaults.apiProfile, where: "the job's default profile" });
  for (const step of def.steps ?? []) {
    const st = step as unknown as Record<string, unknown>;
    const nodes = [st, ...(Array.isArray(st.branches) ? (st.branches as Record<string, unknown>[]) : [])];
    for (const node of nodes) {
      if (typeof node.apiProfile === "string" && node.apiProfile.trim()) {
        named.push({ provider: (node.provider as string | undefined) ?? defaultProvider, ref: node.apiProfile, where: `job step "${String(node.id)}"` });
      }
    }
  }
  for (const { provider, ref, where } of named) {
    let profileId: string;
    try {
      profileId = pinApiProfileRef(provider, ref);
    } catch {
      continue; // an unknown profile is the definition's own validation error
    }
    try {
      assertHandoffAllowed(caller, { provider, profileId }, where);
    } catch (err) {
      if (err instanceof ApiProfileContainedError) return err;
      throw err;
    }
  }
  return undefined;
}

export type ChildProfileChoice =
  | { ok: true; id: string; name: string; source: "explicit" | "inherited" | "active"; settings: EffectiveSettings }
  | { ok: false; error: string; message: string };

/**
 * The API profile a chat started for a caller runs on (start_chat_session, the
 * agent tools). Explicit wins; else a child on the caller's own engine
 * inherits the caller's profile; else, when the caller is on a named profile,
 * refused (it would land on the engine's active profile, which nobody chose
 * for this content); else the engine's active profile. Returned resolved, with
 * the settings the child's preflight (effort check) uses.
 */
export function childApiProfile(
  requested: string | undefined,
  childProvider: string | undefined,
  callerProvider: string | undefined,
  callerProfileId: string | undefined,
  callerOrigin?: ApiProfileRef,
): ChildProfileChoice {
  const sameEngine = callerProvider !== undefined && engine(callerProvider) === engine(childProvider);
  const explicit = requested?.trim() ? requested.trim() : undefined;
  const inherited = explicit === undefined && sameEngine && callerProfileId ? callerProfileId : undefined;
  try {
    if (explicit === undefined && !sameEngine && isNamedApiProfile(callerProfileId)) {
      throw implicitHandoffError({ provider: callerProvider, apiProfileId: callerProfileId! }, `a session on ${engine(childProvider)}`);
    }
    const profile = explicit ?? inherited;
    const selection = resolveApiProfileSelection({ kind: "new-chat", provider: childProvider, ...(profile && { profile }) });
    // A contained caller's content may only go to its own profile or one it allows.
    assertHandoffAllowed(
      { provider: callerProvider, apiProfileId: callerProfileId, contentOrigin: callerOrigin },
      { provider: childProvider, profileId: selection.profileId },
      `a session on ${engine(childProvider)}`,
    );
    return {
      ok: true,
      id: selection.profileId,
      name: selection.profileName,
      source: explicit !== undefined ? "explicit" : inherited ? "inherited" : "active",
      settings: selection.settings,
    };
  } catch (err) {
    const refusal = apiProfileRefusal(err);
    if (refusal) return { ok: false, error: refusal.code, message: refusal.message };
    throw err;
  }
}

/**
 * Why a caller may not continue a target chat, profile-wise, or `undefined`.
 * Continuing sends the caller's message (its content) to the target's profile
 * and hands the target's reply back, so the two must be on the same profile
 * whenever either is on a named one. A caller whose profile is unknown may
 * only continue chats on Default.
 */
export function continueAcrossProfilesRefusal(caller: ContentSource | undefined, target: ContentSource): string | undefined {
  // Lineage first: content bound by a contained origin stays among chats bound by the same one.
  const key = (c: ContentSource | undefined) => {
    const g = c ? (c.contentOrigin ?? governingProfiles(c)[0]) : undefined;
    return g ? `${g.provider}:${g.id}` : "";
  };
  if ((caller?.contentOrigin || target.contentOrigin) && key(caller) !== key(target)) {
    return "The two chats' content is bound to different API profiles (one of them came from a contained profile), so continuing across them from here is refused. Ask the user to continue it.";
  }
  const callerNamed = caller !== undefined && isNamedApiProfile(caller.apiProfileId);
  const targetNamed = isNamedApiProfile(target.apiProfileId);
  if (!callerNamed && !targetNamed) return undefined;
  const same =
    caller?.provider !== undefined &&
    engine(caller.provider) === engine(target.provider) &&
    (caller.apiProfileId || DEFAULT_API_PROFILE_ID) === (target.apiProfileId || DEFAULT_API_PROFILE_ID);
  if (same) return undefined;
  if (callerNamed) {
    return (
      `This chat runs on the API profile "${sourceProfileLabel(caller!.provider, caller!.apiProfileId!)}" and the target chat runs on a different one, ` +
      "so continuing it from here would send this chat's content off its profile. Ask the user to continue it."
    );
  }
  return (
    `The target chat runs on the API profile "${sourceProfileLabel(target.provider, target.apiProfileId!)}", which this chat is not on, ` +
    "so continuing it from here would move content between profiles. Ask the user to continue it."
  );
}

/**
 * Which API profile a step session runs on, by name or id, or `undefined` for
 * the provider's active profile. In order: the step's own; a NAMED spawning
 * chat's when the step is on its engine (so a HIPAA chat's inputs stay on
 * HIPAA even when the job names another default); the job default when the
 * step is on the job's default provider (profiles belong to one provider,
 * like model ids); a Default spawning chat's on its engine. Throws {@link ApiProfileHandoffError} when the run was spawned from a
 * chat on a named profile and a step on another engine names no profile.
 */
export function resolveJobSessionApiProfile(
  step: { provider?: string; apiProfile?: string },
  defaults: { provider?: string; apiProfile?: string },
  spawned: JobRun["spawnApiProfile"],
  provider: string,
): string | undefined {
  if (step.apiProfile?.trim()) return step.apiProfile.trim();
  const sameEngine = spawned !== undefined && engine(spawned.provider) === engine(provider);
  // A named spawner keeps its inputs on its profile, over the job's default;
  // a Default spawner doesn't outrank the job author's explicit choice.
  if (sameEngine && isNamedApiProfile(spawned!.apiProfileId)) return spawned!.apiProfileId;
  if (defaults.apiProfile?.trim() && provider === engine(defaults.provider)) return defaults.apiProfile.trim();
  if (sameEngine) return spawned!.apiProfileId;
  if (spawned && isNamedApiProfile(spawned.apiProfileId)) throw implicitHandoffError(spawned, `this job step on ${engine(provider)}`);
  return undefined;
}

// ── Saving definitions ──────────────────────────────────────────────

/**
 * The settings a saved definition's effort check runs under: the new chat the
 * step or action will start, on its engine and profile. `undefined` when that
 * profile does not exist or cannot run as configured: the check is skipped
 * rather than failing the save, and the session start refuses it instead
 * ("checked when the step starts"). Other errors (an unreadable settings
 * file) still throw.
 */
export function effortCheckSettings(provider: string | undefined, apiProfile: unknown): EffectiveSettings | undefined {
  const profile = typeof apiProfile === "string" && apiProfile.trim() ? apiProfile.trim() : undefined;
  try {
    return resolveApiProfileSelection({ kind: "new-chat", provider, ...(profile && { profile }) }).settings;
  } catch (err) {
    if (apiProfileRefusal(err)) return undefined;
    throw err;
  }
}

/**
 * The id `ref` names among `provider`'s profiles, for storing in a definition
 * (cron or trigger action, job step), so renaming a profile, or deleting one
 * and reusing its name, never re-targets an automation. Throws
 * {@link ApiProfileMissingError} for an unknown one. An engine without
 * profiles keeps `ref` as given (the session start then refuses it).
 */
export function pinApiProfileRef(provider: string | undefined, ref: string): string {
  const harness = apiProfileProviderForHarness(provider);
  return harness ? resolveApiProfileRefNow(harness, ref) : ref.trim();
}

/**
 * A cron or trigger action as the REST routes save it: `apiProfile` must be a
 * string, is stored as the profile's id (an unknown one is refused: there is
 * no id to store), and the effort is checked under that profile
 * ({@link effortCheckSettings}: a profile that cannot run skips the check).
 */
export async function prepareActionForSave(
  action: CronAction,
  cwd: string,
): Promise<{ ok: true; action: CronAction } | { ok: false; error: string; code?: string }> {
  if (action.apiProfile !== undefined && typeof action.apiProfile !== "string") return { ok: false, error: "action.apiProfile must be a string" };
  let pinned: CronAction;
  try {
    pinned = pinActionApiProfile(action);
  } catch (err) {
    if (err instanceof ApiProfileMissingError) return { ok: false, error: err.message, code: err.code };
    throw err;
  }
  const settings = effortCheckSettings(pinned.provider, pinned.apiProfile);
  if (settings) {
    try {
      await assertReasoningEffort({ ...pinned, cwd, settings });
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
  return { ok: true, action: pinned };
}

/** `action` with its `apiProfile` pinned to an id (see {@link pinApiProfileRef}). */
export function pinActionApiProfile<A extends Pick<CronAction, "provider" | "apiProfile">>(action: A): A {
  if (!action.apiProfile?.trim()) return action;
  return { ...action, apiProfile: pinApiProfileRef(action.provider, action.apiProfile) };
}

/**
 * `input` with every `apiProfile` (defaults, steps, parallel branches) pinned
 * to an id, resolved against the provider that field applies to. Unknown
 * profiles come back as validation errors.
 */
export function pinJobDefinitionApiProfiles<T extends Pick<JobDefinitionPayload, "defaults" | "steps">>(input: T): { input: T; errors: string[] } {
  const errors: string[] = [];
  const defaultProvider = input.defaults?.provider;
  const pin = (provider: unknown, ref: unknown, where: string): unknown => {
    if (typeof ref !== "string" || !ref.trim()) return ref;
    try {
      return pinApiProfileRef(typeof provider === "string" ? provider : defaultProvider, ref);
    } catch (err) {
      if (!(err instanceof ApiProfileMissingError)) throw err;
      errors.push(`${where}: ${err.message}`);
      return ref;
    }
  };
  const defaults = input.defaults?.apiProfile
    ? { ...input.defaults, apiProfile: pin(defaultProvider, input.defaults.apiProfile, "defaults.apiProfile") as string }
    : input.defaults;
  const steps = (input.steps ?? []).map((step) => {
    const s = step as unknown as Record<string, unknown>;
    let out = s;
    if (typeof s.apiProfile === "string") out = { ...out, apiProfile: pin(s.provider, s.apiProfile, `step "${String(s.id)}" apiProfile`) };
    if (Array.isArray(s.branches)) {
      out = {
        ...out,
        branches: (s.branches as Record<string, unknown>[]).map((b) =>
          typeof b.apiProfile === "string"
            ? { ...b, apiProfile: pin(b.provider, b.apiProfile, `step "${String(s.id)}" branch "${String(b.id)}" apiProfile`) }
            : b,
        ),
      };
    }
    return out as unknown as typeof step;
  });
  return { input: { ...input, ...(defaults && { defaults }), steps }, errors };
}

/** Every API profile reference (as stored: usually an id) in a job's defaults, steps and parallel branches. */
export function jobApiProfileRefs(def: Pick<JobDefinitionPayload, "defaults" | "steps">): string[] {
  const refs = new Set<string>();
  if (typeof def.defaults?.apiProfile === "string") refs.add(def.defaults.apiProfile);
  for (const step of def.steps ?? []) {
    const st = step as unknown as Record<string, unknown>;
    for (const node of [st, ...(Array.isArray(st.branches) ? (st.branches as Record<string, unknown>[]) : [])]) {
      if (typeof node.apiProfile === "string") refs.add(node.apiProfile);
    }
  }
  return [...refs];
}

/**
 * Every named profile's id → name, for showing a definition's pinned ids by
 * name on read. Secret-free. Default is not listed (its id is `"default"`).
 */
export function apiProfileNamesById(): Record<string, string> {
  const { profiles } = currentApiProfilesListing();
  const names: Record<string, string> = {};
  for (const provider of API_PROFILE_PROVIDERS) for (const p of profiles[provider]) if (p.id !== DEFAULT_API_PROFILE_ID) names[p.id] = p.name;
  return names;
}
