# API configuration profiles, selectable per chat

Let a user keep several named API setups per provider (e.g. "Regular" and
"HIPAA" for OpenRouter-routed Claude Code), pick one per chat when it starts,
and have that chat keep using it on every later turn, resume, fork and
auto-continue.

The motivating case is a HIPAA OpenRouter workspace: its own base URL and key,
prompt caching off (HIPAA workspaces answer 403 to `cache_control`), possibly
its own default models. The user wants to switch between it and the regular
setup quickly, per chat. Once a chat is on HIPAA, nothing it sends should
reach the regular endpoint: not its turns, its title, its branch name, its
permission review or its compression summary.

## Ground rules

1. **No profiles means no change.** No migration, no new metadata keys, the
   same env for every session. The top-level `AgentSettings` fields stay where
   they are and act as an implicit, undeletable **Default** profile for each
   provider.
2. **A profile is a full snapshot of one provider's fields, not a sparse
   overlay.** A field missing from the HIPAA profile means "not set". It does
   not fall back to Default's value. Otherwise a HIPAA profile with no `apiKey`
   would quietly send Default's key.
3. **Resolution returns an object shaped like `AgentSettings`.** Downstream
   code keeps reading `s.apiKey`, `s.codexBaseUrl` and so on. What changes is
   where that object comes from, and the type system makes every caller say
   so (§3).
4. **Fail closed.** A chat whose stamped profile no longer exists refuses to
   run. It does not fall back to Default, which could send PHI to the wrong
   endpoint.

---

## 1. Field lists per provider

`ApiProfileProvider = "claude-code" | "codex" | "pi" | "openrouter"`. The lists
live in `shared/types/agentSettings.ts` as `API_PROFILE_FIELDS`, typed
`satisfies Record<ApiProfileProvider, readonly (keyof AgentSettings)[]>`.

### Claude Code: **in**
`apiBaseUrl`, `apiKey`, `authToken`, `model`, `defaultOpusModel`,
`defaultSonnetModel`, `defaultHaikuModel`, `subagentModel`,
`disablePromptCaching`, `claudeCodeUseOpenRouter`,
`claudeCodeOpenRouterApiKey`, `claudeCodeOpenRouterBaseUrl`,
`claudeCodeOpenRouterModel`, `claudeCodeOpenRouterOpusModel`,
`claudeCodeOpenRouterSonnetModel`, `claudeCodeOpenRouterHaikuModel`,
`claudeCodeOpenRouterSubagentModel`, `claudeCodeSubscriptionViaOpenRouter`.

So a profile holds all three credential modes (native, via OpenRouter,
subscription via OpenRouter) and the mode switch itself. One profile is one
complete "how Claude Code reaches a model".

**Out:**
- `pathToClaudeCodeExecutable` describes the machine, not an API. It is
  resolved outside any chat (About page, login prompt, status card,
  `claude-binary.ts` caches), and writing it is gated to LAN clients. A
  per-profile binary would also need that gate on every profile write.
- `claudeProjectHooks` is a security policy, read live on each spawn
  (`claude.ts:2313`). A profile must not be a way to loosen it.

### Codex: **in**
`codexAuthMode`, `codexApiKey`, `codexBaseUrl`, `codexModel`,
`codexUseOpenRouter`, `codexOpenRouterApiKey`, `codexOpenRouterBaseUrl`,
`codexOpenRouterModel`, `codexSubscriptionViaOpenRouter`.

**Out:**
- `codexHome`. Session discovery (`sessionParser.ts` `resolveCodexHome()`)
  reads one global home, and resuming a thread needs its rollout under the
  same `CODEX_HOME`. A per-profile home would hide that profile's chats from
  the list and break resume when a chat switches profile. It also holds the
  ChatGPT login (`auth.json`), so there is one subscription login per install.
  That is a stated limitation (open question 4).
- `codexPathOverride` is the binary: the same machine-level, LAN-gated
  reasoning as Claude Code's. The sandbox probe cache is also keyed per binary.
- `codexSandboxMode` is a security cap on every Codex chat
  (`codexUnconfinedToolsBlocker`, `resolveCodexPolicy`). A profile must not be
  able to widen it.
- No prompt-cache field. Codex sends no `cache_control`: the Responses API
  caches automatically, and there is nothing to switch off.

### pi: **in**
`piProviderId`, `piModel`, `piApiKey`, `piBaseUrl`, and a **new**
`piDisablePromptCaching`.

### OpenRouter credential: **in**
`openRouterApiKey`, `openRouterBaseUrl`, `openRouterUtilityCompletions`,
`openRouterUtilityHaikuModel`, `openRouterUtilitySonnetModel`,
`openRouterUtilityOpusModel`, `openRouterVoiceModel`, `openRouterTtsModel`,
`openRouterTtsVoice`.

**Out:** `modelAliases` and the deprecated `openRouterModelAliases`. Aliases
are a single cross-harness registry, and per-profile aliases would make a
model name mean different things in different chats.

### Splitting `disablePromptCaching`
Claude Code keeps `disablePromptCaching`. pi gets `piDisablePromptCaching`.
To keep behaviour unchanged without a migration, Default's pi value is
resolved once, in `resolveEffectiveSettings`, as
`piDisablePromptCaching ?? disablePromptCaching`. It is written into the
effective object, so `buildPiExtras` only ever reads `piDisablePromptCaching`.
Named pi profiles always store an explicit boolean. The Claude Code tab's
checkbox writes `disablePromptCaching` and the pi tab's writes
`piDisablePromptCaching`; today they share one control
(`ApiSettings.tsx:1679`). Update the doc-comment at
`agentSettings.ts:120-127`.

### Making the field lists hard to get wrong
- A compile-time exhaustiveness check in `agentSettings.ts` puts every
  `keyof AgentSettings` in exactly one place: one provider's profile list, or
  `GLOBAL_SETTING_FIELDS`. A new API field then fails `tsc` until someone
  decides where it belongs.
- A unit test checks that each `SECRET_SETTING_FIELDS` entry is in at most one
  provider list, and that the lists don't overlap.

## 2. Data model

```ts
// shared/types/agentSettings.ts
export interface ApiProfile<P extends ApiProfileProvider = ApiProfileProvider> {
  id: string;                 // "prof_<base36>", opaque, immutable; "default" is reserved
  name: string;               // unique per provider, case-insensitive, 1–60 chars
  fields: Pick<AgentSettings, ApiProfileField<P>>;
  /** Harness profiles only (claude-code, codex, pi). See §5. */
  openRouterProfileId?: string; // absent ⇒ "none" (named profiles); "active"; "default"; or an OpenRouter profile id
  createdAt: number; updatedAt: number;
}

interface AgentSettings {
  …
  piDisablePromptCaching?: boolean;
  /** Named profiles per provider. Absent/empty ⇒ only Default exists. */
  apiProfiles?: { [P in ApiProfileProvider]?: ApiProfile<P>[] };
  /** The profile used when nothing names one. Absent / "default" ⇒ top-level fields. */
  activeApiProfiles?: Partial<Record<ApiProfileProvider, string>>;
}
```

**Per-chat persistence** goes in chat metadata (the JSON string in
`Chat.metadata`), as `apiProfileId?: string`. It names a profile of the chat's
own provider. It is stamped only when the resolved id is not `"default"`, and
an unstamped chat means Default. So chats from before this feature, and every
chat of a user with no profiles, are untouched. The rules:

- Unstamped resolves to **Default**, not to the active profile. A pre-feature
  chat was made with the top-level settings and resumes with them, even after
  the user makes HIPAA active.
- A stamp whose profile no longer exists is refused with
  `ApiProfileMissingError`: "This chat's API profile was deleted. Pick a
  profile for it in the chat's model menu." Nothing falls back.
- No wire change. `metadata` is already an opaque string on the wire, and
  `shared/types/stream.ts` is not touched.

## 3. Effective-settings resolution

`backend/src/services/api-profiles.ts` (new):

```ts
declare const EFFECTIVE: unique symbol;
export type EffectiveSettings = AgentSettings & { readonly [EFFECTIVE]: EffectiveProvenance };
export interface EffectiveProvenance { profiles: Record<ApiProfileProvider, string /* id or "default" */> }

export type SettingsScope =
  | { kind: "background" }                                              // themes, catalogs, status cards
  | { kind: "new-chat"; provider: InternalProviderKind; profile?: string; inheritFrom?: ChatMeta }
  | { kind: "chat"; provider: InternalProviderKind; meta: ChatMeta };   // turns, resumes, chat-scoped utility

export function resolveEffectiveSettings(scope: SettingsScope, base = getAgentSettings()): EffectiveSettings;
export function resolveApiProfileId(provider, idOrName, base): string;  // name lookup, case-insensitive; throws on unknown
```

How resolution works, given one `getAgentSettings()` read:
1. Start from `base` with the load-time migrations already applied. They run
   on the base only. Profiles never go through
   `migrateOpenRouterRoutingModels` or `repairAliasNames…`, because a profile's
   `model` beside `claudeCodeUseOpenRouter: true` is deliberate, not legacy
   (pitfall test, §9).
2. For every provider, apply its **active** profile (background), or the chat's
   stamped or requested profile for the chat's own provider (`chat` /
   `new-chat`). Applying a profile means: for every field in
   `API_PROFILE_FIELDS[p]`, `out[field] = profile.fields[field]`, with
   absent copied as absent.
3. Pick the OpenRouter fields according to the harness profile's
   `openRouterProfileId` (§5).
4. Write in the resolved `piDisablePromptCaching`.
5. Brand the result and record provenance, so log lines can say which profile
   is in use.

### Unreadable settings fail closed

A settings file that exists but cannot be read (garbage, `chmod 000`, a torn
in-place write) makes the store fall back to `{ proxyMode: "local" }`: no
endpoint, no key, so the ambient env or the subscription login. With profiles
that is a HIPAA chat on the default credentials. So `resolveEffectiveSettings`
throws `SettingsUnreadableError` on that fallback (recognised by identity,
`settings-read-state.ts`, so no second read): always for `chat` and
`new-chat`, and for `background` unless the caller passes
`ifUnreadable: "defaults"`. Only content-free work says that: status cards
(`system-info`, `engine-status`) and catalog/model listings
(`openrouter-models`, `openrouter-listing-cache`, `sdk-info`, `codex-models`).
Voice, read aloud and theme generation send content and refuse. Only a missing path is "absent": a dangling symlink (an unmounted synced
folder) or an EACCES on the data dir is unreadable. Writes refuse too
(`loadSettingsForWrite`; the routes answer 503 `SETTINGS_UNREADABLE`). The one
exception is a deliberate Settings → API save (`PUT /api/agent-settings`,
`createThroughDanglingLink`) through a dangling symlink: nothing is stored
there, and that save creates the target. Incidental writers (favorites, the
default caller, the model-alias tool) refuse even then, so a click or an agent
cannot quietly make the file readable again. `GET /api/agent-settings` carries
`settingsFile` so Settings → API shows a banner instead of blank fields. The
read error is reduced to its structure (`describeSettingsReadError`): V8's
`JSON.parse` message can quote the characters around the bad token, a key's
tail, and it reaches 503 bodies, logs and an agent's tool result. PR 2's
profiles file must do the same. PR 2's
profile store must keep the same property: a profiles file that cannot be read
refuses, never resolves to Default.

### Why a brand and required parameters
Every helper that reads profile fields stops taking `settings?: AgentSettings`
with a silent `?? loadSettings()` fallback. Instead it requires
`EffectiveSettings`:
`getApiEnvOverrides`, `isClaudeCodeRoutedThroughOpenRouter`,
`isClaudeCodeSubscriptionRoutedThroughOpenRouter`,
`isCodexSubscriptionRoutedThroughOpenRouter`, `subscriptionRoutingKey`,
`isCodexRoutedThroughOpenRouter`, `getCodexAuthState`-style helpers in
`codexAuth.ts`, `resolveCodexExecutionRoute`, `resolveReasoningTarget`,
`resolveJobSessionModel`, `assertReasoningEffort`/`assertStoredReasoningEffort`,
`resolveOpenRouterEndpoint`, `openrouter-completion.ts` entry points,
`quickCompletion` and the `generate*` helpers, `runChatModelCompletion`,
`cachedCodexCatalogWarning`, `resolveVoiceModel`/`resolveReadAloudModel`.

A raw `getAgentSettings()` result doesn't carry the brand, so a call site that
forgets to choose a scope fails `tsc`. The only way to get the brand is
`resolveEffectiveSettings`. As a second guard, an architecture test
(`settings-access.test.ts`) greps `backend/src` for `getAgentSettings(` and
fails for any file not on an allowlist of global-only readers (proxy, auth,
favourites, archive, callbacks, interrupted-runs, binary resolution, alias
tools, `sessionParser` for `codexHome`).

## 4. Call-site inventory

Found with `grep getAgentSettings|getApiEnvOverrides|readAgentSettings` and
the `settings?`-defaulting helpers.

| Call site | Today | Becomes |
|---|---|---|
| `claude.ts:2054` sendMessage `agentSettings` | global | `resolveEffectiveSettings({kind:"chat"…})` for resumes, or `new-chat` (then stamped). One object for the whole turn. |
| `claude.ts:1302`, `:1339` `resolveCodexExecutionRoute(getAgentSettings(), …)` | global | the same effective object (resolved before these lines, by moving the resolve up) |
| `claude.ts:2253` env `getApiEnvOverrides(agentSettings)` | already threaded | unchanged, now effective |
| `claude.ts:2800` `generateChatTitle(titleSource)` | global | chat scope (§5), resolved when the title is generated (`liveApiSettingsResolver`) |
| `claude.ts:2313` `claudeProjectHooks` | live global | **unchanged** (global field) |
| `provider-session-options.ts` `buildCodexExtras` / `buildPiExtras` | `ctx.agentSettings` | type becomes `EffectiveSettings`; pi reads `piDisablePromptCaching` |
| `codex-execution-route.ts:225` env | param | `EffectiveSettings`. Any memo of the probe result must include the profile id in its key (currently not cached, per `:217`; add a test that keeps it so). |
| `reasoning-capabilities.ts:27` default param | global | required |
| `job-reasoning-validation.ts:60` | global | takes effective (the route and `assertReasoningEffort` callers pass the new-chat scope) |
| `job-session-model.ts:28` default param | global | required |
| `chat-model-completion.ts:104` | global | from caller; `chat-summary.ts` and compression (`chats.ts:2262`) pass the chat scope |
| `quick-completion.ts:228` `getApiEnvOverrides()` | global | from caller (§5) |
| `openrouter-completion.ts:88,99,181` | global | from caller |
| `openrouter-endpoint.ts:31` | global | required |
| `voice-transcription.ts:124`, `read-aloud.ts:308`, `openrouter-voice-models.ts:59`, `openrouter-speech-models.ts:122` | global | chat scope when the request carries a `chatId`, else background. PR 1 accepts an optional `chatId` on `POST /api/voice/transcribe` and `/speech` (unknown → 404 `CHAT_NOT_FOUND`, non-string → 400 `INVALID_CHAT_ID`, never a silent background fallback). The frontend does not send it yet: **PR 3** passes the chat's id from the read-aloud button and the composer's dictation. The model-list routes stay background. |
| `openrouter-models.ts:238` catalog | global | background. The cache key gets the endpoint and a key fingerprint, so switching the active OpenRouter profile doesn't serve the old catalog. |
| `sdk-info.ts:97` | global | background; refreshed when the active Claude Code profile, or its contents, change |
| `codex-models.ts:225`, `:370` | global | `?profile=` → new-chat scope; cache keyed by profile id |
| `codexAuth.ts:51,124` | global | required param. `codexConfigured` in system-info reports the active profile, and the new-chat panel asks about the selected one (§7). |
| `engine-status.ts:693`, `system-info.ts:209` | global | background, plus the active profile's name on the card |
| `routes/folders.ts:134-147` hook scan env | global | background (it detects hook config, nothing is sent) |
| `routes/pi.ts:51` model list `piBaseUrl` | global | `?profile=` → new-chat scope |
| `routes/git.ts:221` `generateBranchName` (branch preview) | global | new-chat scope from the request's `provider`/`apiProfile` |
| `routes/stream.ts:210` `assertReasoningEffort`; `:244` branch-name generation | global | new-chat scope |
| `routes/chats.ts:1598` fork effort check; `:2262` compression | global | chat scope (fork: the target provider's scope, §6) |
| `routes/themes.ts:122`, `agent-tools.ts:922` `generateThemeCSS` | global | background |
| `permission-review.ts:258` `quickCompletion` | global | chat scope (§5), resolved **per review** from the live chat record (`PermissionReviewHooks.getApiSettings`), not frozen at turn start: a run can last hours, and a rotated key, utility routing turned off or (PR 2) a mid-run profile switch must apply to the next review, as the review-chain settings already do. The turn's own spawn env stays on the turn-start object. |
| `claude-auth-status.ts` | env | background |
| **Global only, no change:** `auth.ts`, `index.ts`, `proxy-singleton.ts`, `local-daemon.ts`, `protected-paths.ts`, `card-archive-unpin.ts`, `engine-install.ts`, `claude-binary.ts`, `model-alias-tools.ts`, `session-callbacks.ts`, `interrupted-runs.ts` (resumes go through sendMessage), `mcp-tool-registry.ts:1448` (proxyMode), `sessionParser.ts` (`codexHome`), the favourites routes. These form the §3 allowlist. |

## 5. OpenRouter link and chat-scoped utility calls

A chat's content reaches a model outside its own turns in several places:
title, title-from-transcript (regenerate), branch name, permission review,
compression summary, read aloud and voice. Each of these resolves settings in
the **chat** scope.

Harness profiles carry `openRouterProfileId`, which picks the OpenRouter
fields in the chat's effective settings:
- **"active"**: the active OpenRouter profile. This is today's behaviour,
  and what Default harness profiles always use. (Absent on a *named* profile
  means **"none"**, per decision 1.)
- **"default"**, or **an id**: that OpenRouter profile. This is how the HIPAA
  Claude Code profile points at a HIPAA OpenRouter credential.
- **"none"**: every OpenRouter field in the effective object is cleared. That
  keeps utility completions off OpenRouter and makes voice and read-aloud in
  that chat answer "no OpenRouter key". A profile in subscription-via-OpenRouter
  mode (Claude Code or Codex) with no linked credential is **refused**
  (`ApiProfileConfigError`), not run on the login directly: that would change
  where its content goes (§12).

How `quickCompletion` picks a backend for a chat on a **named** harness profile
when the effective `openRouterUtilityCompletions` is off: it runs on the
**chat's own harness and profile**.
- claude-code: today's SDK path, with the chat's env.
- codex / pi: `runChatModelCompletion`, which already supports both. It gets a
  short timeout; title and branch name fall back to their existing non-model
  defaults, and permission review fails over to the human.

It never falls back to the Claude Code SDK on the *active* Claude Code profile,
which would send a HIPAA pi chat's title to the regular endpoint. Chats on
Default run exactly as today.

## 6. Per-chat selection, inheritance and every chat creator

`sendMessage` gains `apiProfile?: string` (an id or a name), resolved against
the chat's provider by `resolveApiProfileId`, which returns 400/throws for an
unknown one.
- **New chat:** explicit → else inherited (below) → else that provider's active
  profile. Stamped in `initialMetadata` when not `"default"`.
- **Existing chat:** the stamp. `apiProfile` on an existing chat **switches**
  it. Model and effort already work this way: the switch is persisted by
  `chat-turn.ts`, and the effort for the chat's model is re-validated under the
  new profile.
- `chat-context.ts` `chatContextFingerprint` adds `apiProfileId`, so a switch
  during preflight raises `ChatContextChangedError`.

Every place that creates or continues a chat:

| Creator | Behaviour |
|---|---|
| `POST /api/chats/new/message` (`stream.ts`) | accepts `apiProfile`; swagger documented |
| `POST /:id/message` → `chat-turn.ts` | accepts `apiProfile` (switch) |
| Fork / aside / rerun / supersede (`continuationMeta`, `continuationSendOptions`) | same harness: carry `apiProfileId`. Handoff to another harness: `req.body.apiProfile` or the target's active profile, never the source's id; from a source on a named profile `apiProfile` is required (400 `api_profile_handoff_refused`). |
| Compression | chat scope |
| `start_chat_session` (`callboard-tools.ts:770`, schema in `mcp-tool-registry.ts:159`) | optional `apiProfile` (id or name). When absent and the child is on the **same provider** as the parent: inherit the parent's profile, so a HIPAA chat's children stay on HIPAA. Otherwise the target's active profile, **except** from a parent on a named profile: then refused (`api_profile_handoff_refused`) until `apiProfile` is given (§12). The result reports `apiProfile: {id,name}` and `apiProfileSource: "explicit"\|"inherited"\|"active"`, in the same style as `modelSource`. |
| `continue_chat` | **never changes a chat's profile**: `apiProfile` is refused (`api_profile_switch_refused`); switching is a session-authenticated UI action (`POST /:id/message`). Refused (`api_profile_handoff_refused`) when the caller and target chats are on different profiles and either is a named one (§12). |
| agent tools (`talk_to_agent`, `deploy_agent`) | optional `apiProfile`, same rule as `start_chat_session` (inherit on the same engine; another engine from a named-profile caller needs it). Cron jobs and triggers an agent saves from a named-profile chat are stamped with that chat's engine and profile; `generate_theme` (active profile, no chat) is refused there. Unchanged callers on Default get the active profile, as before. |
| Jobs (`JobSessionFields`, `JobDefinition.defaults`) | optional `apiProfile`, **stored as the id** (§12). Resolution: step → the spawning chat's profile when same provider (recorded on the run at `spawn_job`; it outranks the job default, so a HIPAA chat's inputs stay on HIPAA) → job defaults (same provider only, like `model`) → active, **except** a step on another engine than a named-profile spawner with no profile named: the step fails (`ApiProfileHandoffError`). Unknown at spawn time fails the step with a clear message. |
| Cron and trigger `CronAction` (`agentFeatures.ts`; `automation-schema.ts` `ACTION_KEYS`; `cron-scheduler.ts:173`, `trigger-dispatcher.ts:286`, `trigger-debounce.ts:140`, `agent-cron-jobs.ts:166`, `agent-executor.ts:109`) | optional `apiProfile`, accepted as a name or id, **stored as the id** (§12) |
| interrupted-run auto-continue, session callbacks | resume via the stamp; no change needed (test it) |
| New MCP tool `list_api_profiles` | read-only `{provider: [{id, name, active}]}`, no secrets |

## 7. Routes and secret handling

The highest-risk part. **Invariant: a masked value is only ever compared with
the stored secret of the same field, of the same profile, of the same
provider.**

- `GET /api/agent-settings` returns `apiProfiles` with each profile's secret
  fields masked (`redactSecrets` recurses using
  `SECRET_SETTING_FIELDS ∩ API_PROFILE_FIELDS[p]`), plus `activeApiProfiles`.
- `GET /api/agent-settings/profiles` is a secret-free summary
  (`{profiles: {p: [{id,name}]}, active}`) for the new-chat picker and the MCP
  tool.
- `PUT /api/agent-settings` (the Default profile) **ignores**
  `apiProfiles`/`activeApiProfiles`. It already destructures a whitelist; add
  a test so that stays true. Otherwise a client echoing the masked GET blob
  back could overwrite profiles.
- `POST /api/agent-settings/profiles/:provider` takes
  `{name, copyFrom?: "default" | <id>}`. The copy is done **server-side**,
  secrets included, so "duplicate from current" never round-trips a mask. A
  create body that carries `fields` with any masked value is refused with 400.
- `PUT /api/agent-settings/profiles/:provider/:id` takes
  `{name?, fields?, openRouterProfileId?}`.
  - A field outside `API_PROFILE_FIELDS[provider]` is refused with 400 (e.g.
    `codexHome` in a codex profile).
  - A secret field that equals the exact mask of **this profile's** stored
    value means "keep". Any other masked value is refused with 400. This
    includes the mask of another profile's key, and of Default's.
  - The OpenRouter line-break check applies to every OpenRouter key field, per
    profile.
  - The per-field normalisers (`normalize`, `normalizeBool`, the codex enums)
    are pulled out of the main PUT into `agent-settings-normalize.ts` and shared,
    so both routes accept exactly the same values.
- `PUT /api/agent-settings/profiles/:provider/active` takes `{id}`.
- `DELETE /api/agent-settings/profiles/:provider/:id`. Deleting the active
  profile resets active to Default. A deleted id referenced by an
  `openRouterProfileId` reads as "none", not "active", so it fails closed.
- Every write route is `requireSessionAuth`, the same as the main PUT.
  Mutations go through one synchronous `updateApiProfiles(mutator)` in
  `agent-settings.ts` (read, change, atomic save), so two tabs can't interleave
  a read-modify-write within the process.
- **Cache invalidation:** a write that changes the active profile, or the
  contents of an active profile, runs the same refreshes the main PUT does
  (`apiFieldsTouched` → SDK info, `codexFieldsTouched` → codex models). That
  logic is factored into a helper taking `(provider, before, after)`.

## 8. UI (frontend PR)

**Settings → API.** At the top of each provider tab (Claude Code, Codex, pi,
OpenRouter), an `ApiProfileBar` component in a new
`frontend/src/pages/settings/apiProfiles/` directory. It has:
- an "Editing: [Default ▾ / HIPAA / …]" select
- Active / Make active
- New (blank), Duplicate, Rename, Delete (with a confirm that says chats on it
  will refuse to run until switched)

The existing form (`ApiSettingsForm`, `apiSettingsForm.ts`) stays one flat
state. Choosing a profile loads that profile's fields into the provider's slice
of the form. Save then writes each provider's slice to its target, using the
main PUT for Default and the profile PUT for a named profile, with
`splitFormByTarget()` in `apiSettingsForm.ts` (unit tested). Each tab holds a
single target, so slices never mix.

The controls that write immediately need retargeting: the credential-mode
segmented control and `SubscriptionViaOpenRouterCheckbox`. They go through one
`writeProviderFields(target, patch)`.

Harness profile editors get an "OpenRouter credential" select (Active / Default
/ named / None) next to the subscription-routing checkbox. The engine status
card names the active profile. `ApiSettings.tsx` keeps only the wiring; the new
UI lives in its own components.

**New chat** (`NewChatPanel.tsx`, `ProviderConfigPicker.tsx`). A profile
select is shown only when the selected provider has at least one named
profile. It is seeded in this order:
1. the space default (`SpaceDefaults.apiProfileId`, paired with `provider` the
   way `model` is)
2. the last choice in this browser (`localStorage` `defaultApiProfiles:
   Partial<Record<provider,id>>`, read and written by
   `getDefaultApiProfile`/`saveDefaultApiProfile` in `utils/localStorage.ts`,
   validated against the live list on read)
3. the settings-active profile

It joins the existing `touchedRef`/`persistChoices` flow exactly the way
`model` does, and is sent as `apiProfile` in `ChatRouteState` → the
`/new/message` body. The model placeholder ("Default (…)") and
`codexConfigured` follow the selected profile.

**Existing chat.** The composer's model menu (`ProviderConfigPicker`) shows the
chat's profile and can switch it (`apiProfile` on the next message). A chat on
a deleted profile shows the refusal with a picker.

**Jobs, cron and triggers editors:** an optional profile select.

## 9. Tests

Backend tests import `shared/dist`, so run `npm run build:shared` first.

**Secrets** (`routes/agent-settings.profiles.test.ts`):
1. GET masks every secret in every profile. The serialised body contains no raw
   key (search the JSON for each raw value).
2. PUT on profile A with A's exact mask keeps A's key.
3. PUT on A with **B's** mask, where A's key differs, gives 400 and leaves A
   unchanged. Same when A has no key.
4. A and B keys sharing their last four characters (identical masks): PUT on A
   with that mask keeps **A's** value, and B's never moves.
5. Create with masked `fields` gives 400. Duplicate copies raw secrets
   server-side and returns them masked; Default is unchanged afterwards.
6. A main PUT carrying `apiProfiles`/`activeApiProfiles` leaves both unchanged.
   A main PUT with a profile's mask in a top-level field gives 400.
7. A field outside the provider's list, a line break in an OpenRouter key, a
   duplicate name or an unknown provider each give 400. API-key auth on a write
   route gives 401/403.

**Resolution** (`api-profiles.test.ts`, table-driven over providers):
- Zero profiles: `resolveEffectiveSettings({kind:"background"})` deep-equals
  base (plus the resolved `piDisablePromptCaching`), and `getApiEnvOverrides`
  output is identical to today's.
- Each provider's profile fields reach their consumer:
  - claude-code → `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` /
    `DISABLE_PROMPT_CACHING`
  - codex → `buildCodexExtras` `apiKey`/`baseUrl`/`openRouterBaseUrl` and env
    `OPENROUTER_API_KEY`
  - pi → `buildPiExtras` `providerId`/`apiKey`/`baseUrl`/`disablePromptCaching`
  - openrouter → the utility, voice and read-aloud endpoint and key
- A field absent from the profile is **not** inherited from Default.
- The pitfall: a profile with `claudeCodeUseOpenRouter` and a native `model` is
  not migrated.
- `openRouterProfileId` absent / "default" / id / "none" / deleted id → the
  expected OpenRouter fields.
- pi prompt-cache fallback: legacy shared `true` → pi `true` with no
  migration; explicit `piDisablePromptCaching:false` wins.

**Per chat** (`claude.api-profile.test.ts`, with the SDK `query` mocked as in
existing `claude.*.test.ts`):
- A new chat with `apiProfile` is stamped; one without a profile and with no
  profiles defined is not.
- Resume after the active profile changes still uses the stamp.
- A deleted stamp refuses, with no SDK call.
- Switching via `POST /:id/message` persists the new stamp.
- Fork and aside on the same harness carry the stamp; a handoff doesn't.
- `start_chat_session` inherits on the same provider and not across
  providers, and reports the source.
- Job steps and cron actions pass `apiProfile` through.
- Chat-scoped title, branch, review and compression use the chat's profile,
  and a named-profile pi chat never reaches the Claude Code SDK on the active
  profile. PR 1 pins this only through the compiler; PR 2 asserts it: with a
  non-default profile stamped on the chat, the reviewer (`ReviewOptions.settings`),
  `generateChatTitle`, `generateChatTitleFromTranscript` and the compression
  summary each receive *that chat's* resolved object (its profile's endpoint
  and key), not the active profile's (#698 review, nit 7).
- A profile switch mid-run reaches the next permission review (extends
  `claude.liveApiSettings.test.ts`).

**Guards:**
- the `settings-access.test.ts` allowlist
- the field-classification compile check
- `stream.test.ts` wire snapshot unchanged

**Frontend:**
- `splitFormByTarget` unit test
- `ApiProfileBar` create, duplicate, rename, delete and make-active against
  mocked API
- `NewChatPanel` seeds the profile from space → last choice → active, persists
  it on create, and drops a stale stored id
- `ApiSettings.save.test.tsx` covers a named-profile save going to the profile
  route

## 10. PR split

The work is split into three stacked PRs, each merged with `git merge`, never
rebased.

1. **`refactor/effective-settings`: plumbing only, no behaviour change.**
   Adds the `EffectiveSettings` brand, `resolveEffectiveSettings` (with no
   profiles yet, it is base plus branding), the required parameters, every call
   site in §4 choosing its scope, the chat-scoped utility plumbing, and the
   `settings-access` guard test. The existing suite must pass untouched.

   Done on its own, it is a large but mechanical diff that a reviewer can check
   as a pure refactor. It is also the part where a missed call site would
   otherwise hide inside a feature diff.
2. **`feat/api-profiles-backend`: data model, resolution, routes, stamping,
   MCP, jobs and cron, tests.** Shared types plus the backend. With no profiles
   it does nothing, and it can be used and tested through the API alone. This
   is where the secret-handling review effort goes.
3. **`feat/api-profiles-ui`: Settings → API management, the new-chat picker
   with last-choice and space default, the per-chat switch, and the jobs and
   cron editors.** Frontend only, apart from the `SpaceDefaults` field, which
   lands in PR 2 so the backend validates it.

It could be done as two PRs by folding 1 into 2. I'd rather not: PR 2's
reviewer should be judging semantics and secrets, not scanning 30 files of
signature changes.

## 11. Decisions (answered 2026-12-08)

1. **OpenRouter link: yes.** Harness profiles carry `openRouterProfileId`. A
   *named* harness profile defaults it to **"none"** (so chat-scoped calls stay
   on the chat's own provider/profile, never the regular OpenRouter key); only
   Default harness profiles follow the active OpenRouter profile. Claude Code /
   Codex "subscription via OpenRouter" in a named profile uses the **linked**
   OpenRouter profile's key; with "none" that mode is inert and the profile
   editor and session start say so.
2. **Default is renamable**: `defaultApiProfileLabels?: Partial<Record<ApiProfileProvider, string>>`;
   the id stays `"default"`.
3. **Delete confirm shows an in-use count** when a cheap source exists (an
   existing chat-metadata index); deleting stays allowed and affected chats
   refuse with a clear error.
4. **One ChatGPT login / one `CODEX_HOME` per install.**
5. **Jobs (PR 2):** explicit profile on steps/defaults; a run spawned from a
   chat inherits that chat's profile for same-provider steps; otherwise the
   active profile.

## 12. Review hardening (PR 2, security review round 1)

The governing rule: **content and credentials of a chat on a named profile
never leave that profile implicitly.**

### A named profile never uses the daemon's environment

`getApiEnvOverrides` builds a different env for a chat (or new chat) whose own
harness is on a named profile (`isolatedProfileEnv` in `agent-settings.ts`).
Default chats, and background work, get exactly the env they got before.

- **Every** credential and endpoint variable of the chat's harness is set, to
  the profile's value or to `""`: `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`,
  `CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY` (and
  `CLAUDE_CODE_OAUTH_TOKEN` in the key, token and OpenRouter modes); for Codex
  `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_KEY`, `OPENROUTER_API_KEY`.
  An ambient `ANTHROPIC_API_KEY` can no longer ride along as `x-api-key`
  (pinned with the real CLI in `claude.apiProfiles.sdk.test.ts`).
- The endpoint is named outright: the profile's, OpenRouter's, or the vendor's
  (`https://api.anthropic.com`, `https://api.openai.com/v1`). A named Codex
  profile in a native mode also pins `model_provider = "openai"`, so a
  `model_provider` in the global `config.toml` can't redirect it.
- The env-detection doors (`detectClaudeCodeOpenRouterEnv`,
  `detectCodexOpenRouterEnv`) are skipped for fields from a named profile.
- **The other harnesses' credential variables are blanked**, so a tool call
  inside the chat (`codex exec`, `curl $ANTHROPIC_API_KEY`) can't reach the
  Default or active profile's account.
- A profile whose mode can't run without the environment is refused at
  resolution (`ApiProfileConfigError`, code `api_profile_misconfigured`), so a
  route, tool or switch refuses it before anything is saved or sent:
  OpenRouter routing with no key; subscription via OpenRouter with no linked
  OpenRouter credential (Claude Code and Codex); Codex api-key mode with no
  key; pi with no key (pi otherwise falls back to its own env lookup). Only
  where no sane default exists: a Claude Code key or token with no base URL
  runs on `https://api.anthropic.com`, and a Codex key with no base URL on
  `https://api.openai.com/v1`, each set explicitly so an ambient base URL
  still can't redirect it.

### Hand-offs

From a source on a named profile, a destination whose profile would be chosen
implicitly is refused (`ApiProfileHandoffError`, code
`api_profile_handoff_refused`, message tells the caller to pass `apiProfile`):
a `start_chat_session` child or agent-tool session on another engine, a fork
onto another engine, a job step on another engine. On the source's own engine
the destination inherits the source's profile, and for jobs the spawner's
profile outranks `defaults.apiProfile`. `continue_chat` never switches a
chat's profile, and refuses to cross between two chats on different profiles
when either is named.

### Voice and read aloud

`POST /api/voice/transcribe` (multipart fields) and `POST /api/voice/speech`
(JSON) take either `chatId` (an existing chat), or `provider` **and**
`apiProfile` (a chat not created yet: the new-chat composer's engine and
selected profile, a name or id). With neither, they run on the background
scope only while no named Claude Code, Codex or pi profile exists; once one
does, they answer **400 `API_PROFILE_SCOPE_REQUIRED`**, so a tab running an
older bundle fails closed. A chat or new chat whose profile is missing or
misconfigured is 409 with the profile error's code.

### Definitions store ids

Cron and trigger actions (`createCronJob`/`updateCronJob`,
`createTrigger`/`updateTrigger`) and job definitions (`defaults`, steps,
parallel branches; `createJob`/`updateJob`) accept a profile name or id and
store the **id**, so renaming a profile, or deleting one and reusing its name,
never re-targets an automation. The GET routes for cron jobs, triggers and
jobs add `apiProfileNames: { [id]: name }` for display. Profile names may not
look like ids (`prof_…`).

### Correctness review round 1

- **Duplicating Default** links the copy to the OpenRouter profile Default
  resolves to at copy time (the active one, or `"default"`), by id: never
  `"none"`, which would drop subscription-via-OpenRouter routing, utility
  completions, voice and read aloud, and never `"active"`, which could drift.
  A copy of Default resolves exactly as Default does
  (`api-profiles.duplicate-default.test.ts`).
- **Branch names** (`POST /api/git/generate-branch-name`) take the new chat's
  `apiProfile`, by the voice rule: required (400 `API_PROFILE_SCOPE_REQUIRED`)
  once a named Claude Code, Codex or pi profile exists; a missing or
  misconfigured profile is 409 with the profile error's code.
- **Save-time and import-time effort checks** (job definitions, cron and
  trigger routes, agent-archive import) run under the step's or action's
  profile (for a job step: its own, else the job default on the default
  provider; the spawning chat is not known yet). A profile that doesn't exist
  or can't run skips the check; the session start refuses it. Saving a cron or
  trigger action through the routes still needs a resolvable profile, since
  its id is what is stored (400 `api_profile_missing`); an imported archive is
  written as is and fails closed at run time.
- **Codex native children** listed from their rollouts carry their nearest
  stored ancestor's `apiProfileId`, so work later done on their behalf
  resolves that profile.
- **Utility completions for a named Codex or pi chat** run on the chat's own
  harness (`runChatModelCompletion`) and drop the Claude-Code-shaped `model`
  tier, `effort` and `tools`: the chat's configured model at its default
  effort, under a 2-minute timeout.
- Every plumbing line that carries a profile (fork/aside stamp, continuation
  and rerun, job step, `spawn_job` from chats and agents, sub-jobs, cron,
  run-now, triggers, debounced triggers, the preflight fingerprint, the
  utility path, the agent tools) has a test that fails when the line is
  removed; each was checked by removing it.

### Security review round 2

- **Claude Code's own settings files.** Claude Code applies the `env` and
  credential helpers of the user's `settings.json`, and of a trusted repo's
  `.claude/settings.json`, over its process env. So a named-profile chat also
  gets flag-level settings (`--settings`, which outranks both), from the
  `api-profile` spawn contributor (`api-profile-spawn.ts`, after the repo
  lockdown in `claude.ts`):
  - `env` with every credential, endpoint and model variable of the profile
    (`namedProfileClaudeFlagEnv`), blank ones as `""`;
  - every credential helper (`apiKeyHelper`, `awsCredentialExport`,
    `awsAuthRefresh`, `gcpAuthRefresh`, `otelHeadersHelper`,
    `proxyAuthHelper`) set to `""`. Checked on the real CLI that the flag
    value switches off a user-level helper.

  Utility completions (`quickCompletion`, `runChatModelCompletion`) load no
  settings files (`settingSources: []`), so they need nothing more.
- **The claude.ai login only goes to Anthropic.** A named Claude Code profile
  with a base URL other than `https://api.anthropic.com`, no key or token and
  no OpenRouter routing is refused (`ApiProfileConfigError`): the login would
  authenticate to that host. With a key or token, `CLAUDE_CODE_OAUTH_TOKEN`
  is blanked in the process env and at flag level.
- **Codex's global `config.toml`.** For a named Codex profile in a native
  mode, `-c openai_base_url` (the ChatGPT backend for the login, the profile's
  or OpenAI's endpoint for a key) and `-c chatgpt_base_url` are passed on the
  command line, which outranks `config.toml` (checked with the real binary).
- **Content policy** (`ApiProfile.contentPolicy`, `allowedHandoffProfiles`):
  - Every new named harness profile is `"contained"`. An absent policy on a
    named profile reads as contained, and Default is always `"open"`. A
    duplicate keeps its source's policy.
  - From a chat on a contained profile, every destination an agent starts or
    saves must be that profile or one in its `allowedHandoffProfiles` (any
    engine, `{ provider, id }`, Default allowed by id `"default"`). That
    covers `start_chat_session`, `deploy_agent` and `talk_to_agent`, the
    profiles named in a job definition it writes (`create_job`,
    `update_job`), and every step of a run it spawns, sub-jobs included,
    checked when the step starts. Its cron jobs and triggers are stamped with
    its own profile.
  - Naming anything else is refused with `api_profile_contained`.
  - User actions through session-authenticated routes are not affected:
    switching the chat, forking it, starting a new chat.
  - **This guards against accidents and prompt-injection steering, not a
    determined agent.** An agent with Bash can still `curl` content anywhere,
    and drawlatch proxy tools, `notify_user`, MCP servers and the residual
    reads below are outside it.
- **Job precedence:** only a *named* spawning chat outranks a job's
  `defaults.apiProfile` on its engine. A Default spawner no longer overrides
  the job author's choice.
- **Scope gates:** voice and read aloud take `provider` + `apiProfile` only for
  an engine with profiles. Executing a draft for a new chat
  (`POST /api/queue/:id/execute-now`) is refused with 409
  `API_PROFILE_SCOPE_REQUIRED` once named profiles exist, because drafts don't
  carry a profile yet (PR 3).
- **Job export** carries `apiProfileNames` (id → name) for the profiles the
  job references. An import whose profile id doesn't exist here names the
  profile it wanted.

### Stale tabs: `expectedApiProfile`

A tab opened before a chat was switched elsewhere would send its stale
explicit `apiProfile` and switch the chat back, sending its history to the old
profile. So every request that acts on an existing chat and accepts a profile
takes an optional `expectedApiProfile`: a profile id (`prof_…`) or `"default"`.
That is `POST /api/chats/:id/message` and `POST /api/chats/:id/fork`, which
includes asides and engine hand-offs. For an explicit switch it is the profile
being switched *from*.

- When it differs from the chat's stored profile (unstamped is `"default"`),
  the request is refused with 409
  `{ code: "api_profile_changed", currentApiProfile }` before anything
  happens: no metadata write, no starting mark, no session stop, no enqueue.
- A malformed value is 400 `INVALID_EXPECTED_API_PROFILE`.
- Omitted (older bundles): no check.
- Rerun, continue, compress and held messages take no profile and always run
  on the stored one, so they have nothing to check.
- Helper: `services/expected-api-profile.ts`.

### Security review round 3

- **Route variables by pattern, not by list.** A named-profile chat blanks
  (`""`) every variable that can choose where Claude Code sends a request or
  with which credential (`isClaudeRouteVar`), unless the profile sets it:
  - every `ANTHROPIC_*` except `ANTHROPIC_CONFIG_DIR`;
  - every `CLAUDE_CODE_USE_*` provider switch (Bedrock, Vertex, Foundry,
    Mantle, Anthropic on AWS or Google Cloud, Gateway, and any added later);
  - `AWS_BEARER_TOKEN_*`;
  - the `CLAUDE_*` base URLs, tokens and keys.

  The claude.ai login's variables are left alone only in the login's own
  modes. Blanking happens over every name present, in both places:
  - In the process env: the known lists plus every matching name in the
    daemon's env.
  - At flag level: the same, plus the names in the user's `settings.json` env
    and the project's `.claude/settings*.json` env (`settingsFileEnvNames`).

  Codex works the same way (`isCodexRouteVar`: `OPENAI_*`, `AZURE_OPENAI_*`,
  `OPENROUTER_*`, `CODEX_*` keys, tokens and base URLs). `claude-route-vars.test.ts`
  pulls the provider switches and endpoint and credential names out of the
  bundled CLI binary and fails on any the pattern doesn't cover, so an SDK bump
  that adds one fails CI.
- **pi** only reads credentials or endpoints from the environment for
  providers whose design needs it (Bedrock, Vertex, Azure). Those are refused
  for named pi profiles, and every other pi provider needs the profile's key.
- **Telemetry.** Every named profile pins `OTEL_LOG_USER_PROMPTS=0`,
  `OTEL_LOG_TOOL_DETAILS=0` and `OTEL_LOG_TOOL_CONTENT=0`, in the process env
  and at flag level. Named Codex profiles get `-c otel.log_user_prompt=false`.
  A contained profile also sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
  **By design, users lose prompt and tool-content telemetry in named-profile
  chats**, while usage metrics still flow. The user's `otelHeadersHelper` is
  switched off along with every other credential helper, so an exporter that
  needs it gets no auth headers in these chats.
- **Proxies.** `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and their lowercase
  forms are pinned at flag level to the daemon's own values (blank if unset).
  The machine's proxy still applies, but a settings-file proxy can't be
  swapped in.
- **Content lineage (`contentOrigin`).** A chat started by an agent-initiated
  hand-off from a chat bound to a contained profile records
  `metadata.contentOrigin: { provider, id }`: the source's own origin if it has
  one, else the source's profile. Every later agent-initiated hand-off from it
  must satisfy the origin's policy as well as its own profile's, so
  HIPAA → X (open, allowed by HIPAA) → Default is refused at the second hop.
  - Lineage travels through `start_chat_session`, `deploy_agent` /
    `talk_to_agent`, job runs (`spawnApiProfile.contentOrigin`, inherited by
    sub-jobs and stamped on step chats), and agent-saved cron and trigger
    actions (`action.contentOrigin`).
  - Forks (to the same engine or another one), asides, continuations and
    Codex native children keep it. A user's move to another engine doesn't
    unbind the agents in the new chat.
  - `continue_chat` stays within one lineage.
- **Reads.** The read side of the same policy (`readRefusal`): an MCP tool
  returns another chat's content only when that chat is not bound to a
  contained profile (its own, or its `contentOrigin`) or the caller is on that
  profile or one it allows.
  - `read_session_messages` refuses (`api_profile_contained`).
  - `search_chats` leaves such rows out (`withheld`).
  - `get_chat_tree` keeps the node but drops its title, quotes and status
    text (`contentWithheld`).
  - `list_pending_requests` leaves out such a child's pending tool input.
  - Reads in the UI are not affected.

### Round 4

- **Reading taints the reader.** When an agent reads a chat whose content is
  bound to a contained profile (its own or its `contentOrigin`) from a chat
  that is not on that profile itself, the reader takes that binding as its own
  `contentOrigin`, persisted (`taintReaderOnRead`). So the two-hop leak through
  a read (an allowed open profile reads HIPAA content, then hands it to
  Default) is refused the same way as the hand-off chain. One chat carries one
  origin: a reader already bound to a different one is refused. The tools read
  the origin live, so the binding applies within the same turn. This covers
  `read_session_messages`, `search_chats`, `get_chat_tree`,
  `list_pending_requests`, `list_job_runs` and `get_job_run`.
- **Job runs.** `list_job_runs` and `get_job_run` apply the read policy to a
  run's `spawnApiProfile` (with its `contentOrigin`). For a caller it refuses,
  the run's inputs, outputs, title, approval message and step details are
  withheld (`contentWithheld`); its structure and states stay.
- **Cost.** `search_chats` and `get_chat_tree` read each row's lineage from
  one snapshot of the stored records per call (`readPolicyScope`), never a
  per-row lookup. They skip the filter entirely when nothing can be governed:
  no named harness profile, and no chat carrying a `contentOrigin`.
- **An origin naming a deleted profile stays contained for good.** A deleted
  profile allows nothing, so those chats can't be read by any agent tool, and
  every agent hand-off from them is refused. This fails closed. Only the user
  can move such content (switching the chat's own profile doesn't clear its
  origin). PR 3 shows it as "content from a deleted profile".
- **Non-route toggles.** `CLAUDE_CODE_USE_POWERSHELL_TOOL`,
  `CLAUDE_CODE_USE_NATIVE_FILE_SEARCH` and `CLAUDE_CODE_USE_COWORK_PLUGINS`
  are exempt from the prefix blanking (`CLAUDE_ROUTE_VAR_EXCEPTIONS`).
  Everything else under the prefixes is still blanked, `CLAUDE_CODE_USE_CCR_V2`
  included. The CI guard checks each exemption is still a name the CLI reads.
- **Held messages and voice (`expectedApiProfile`).**
  - `POST /api/chats/:id/held` accepts `expectedApiProfile`. A mismatch is a
    409 `api_profile_changed` with `currentApiProfile`.
  - The chat's profile at hold time is recorded on the item
    (`apiProfileAtHold`). If the chat is on another profile when the turn
    comes, the item is not sent: it is handed back `failed` with
    `blockedReason: "api_profile_changed"` and `currentApiProfile`, and the
    UI offers Resend or Discard.
  - `POST /api/voice/transcribe` and `/speech` accept `expectedApiProfile`
    alongside `chatId`, with the same 409.

### Round 5

- **Held messages after a profile switch: Resume.**
  - A plain `POST /api/chats/:id/held/resume` never re-queues a message held
    on another profile than the chat is on now. An item already blocked
    (`blockedReason: "api_profile_changed"`) stays `failed`. Any other paused
    or failed item whose `apiProfileAtHold` differs from the chat's current
    profile is blocked there and then, rather than queued for the dispatcher
    to block one per resume.
  - Everything else is re-queued. The response reports
    `{ resumed, blocked, started }`. As before profiles, the idle handler runs
    whenever anything is queued, so Resume still kicks an idle chat. Blocked
    items stay `failed` and are never queued, so resuming again without a
    change re-blocks nothing and repeats no block cycle.
  - `acceptApiProfile: <id | "default">` is the UI's explicit "Resend on
    <profile>". It must equal the chat's current stored profile (otherwise
    409 `api_profile_changed` with `currentApiProfile`, and nothing changes).
    It re-stamps every held item's `apiProfileAtHold` to that profile, clears
    `blockedReason` / `currentApiProfile`, and resumes them all.
  - Whenever an item leaves `failed`, its `blockedReason` and
    `currentApiProfile` are cleared.
- **Job runs, by where their steps ran.** Besides the spawning chat's
  binding, a run's step is governed by its own step chat's lineage. That
  covers a run spawned from the UI, or by a Default chat on a job whose
  default names a contained profile. For a caller the read policy refuses:
  - that step's outputs, detail and approval message are withheld;
  - so are the run's outputs, which may carry them, and its title;
  - the run's inputs (the spawner's) stay.
- **Error codes.** The profile errors are lower case (`api_profile_missing`,
  `api_profile_misconfigured`, `api_profile_handoff_refused`,
  `api_profile_contained`, `api_profile_changed`). Shape errors follow the
  voice routes' upper-case style (`INVALID_EXPECTED_API_PROFILE`,
  `API_PROFILE_SCOPE_REQUIRED`). Clients match on both as given.

### SDK 0.3.346 / Claude Code 2.1.346 (PR #706, and its review)

- **`customHeadersHelper`** (Claude Code 2.1.341): a settings command whose
  JSON output becomes headers on model and gateway requests. A user-level one
  reached a named profile's endpoint. It's in `REPO_HELPER_KEYS`, so the flag
  tier sets it to `""` for every named-profile chat, and the repo lockdown pins
  it too (the CLI honours it from managed and user settings only, so that pin
  is defence in depth). Pinned with the real CLI, with a Default control.
- **Host-managed provider variables** (predate the PR). A daemon started by a
  host launcher can inherit `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` and
  `CLAUDE_CODE_HOST_CREDS_FILE`; the CLI then loads the file's
  `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` into its own env at startup, so
  a gateway profile's chat sent the host's token in place of its own.
  `isClaudeRouteVar` now blanks the family by pattern:
  `CLAUDE_CODE_PROVIDER_*`, `CLAUDE_CODE_HOST_{AUTH,CREDS,GATEWAY}_*`,
  `CLAUDE_CODE_SDK_HAS_*AUTH_REFRESH`, `CLAUDE_CODE_LAUNCHER_RUNS_*`. The other
  `CLAUDE_CODE_HOST_*` names are UI, sandbox-bridge and tmux toggles. Pinned
  with the real CLI and a Default control that does use the file.
- **mTLS identity** (predates the PR): `CLAUDE_CODE_CLIENT_CERT`, `_KEY` and
  `_KEY_PASSPHRASE` are blanked, so a profile's endpoint isn't shown the
  daemon's client certificate (pinned with a TLS stand-in that asks for one).
  Trust is kept: `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CERT_STORE`,
  `NODE_TLS_REJECT_UNAUTHORIZED` and `SSL_CERT_*` choose which servers the
  process believes, send nothing, and are machine policy like the proxies.
- **Credentials by file or descriptor and internal names**:
  `*_TOKEN_FILE`, `*_API_KEY_FILE_DESCRIPTOR`, `*_AUTH_FILE_DESCRIPTOR`,
  `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`. `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`
  is a login variable, kept in the login's own modes.
- **The route-variable scan** (`claude-route-vars.test.ts`). Since 2.1.339 the
  CLI is compiled ahead of time and its names sit in packed string tables, so
  the scan reads every prefix start to every route ending, with any number of
  prefixes inside a name. An endpoint ending (`*_BASE_URL`, `*_API_HOST`,
  `*_UNIX_SOCKET`) must be explained by a blanked prefixed name starting at
  most 64 characters back or by a reviewed name, and every reviewed name must
  still be found. Each detection shape lists one sample per rule branch, and the
  test fails if the rule stops blanking any of them. Every branch and scan
  behaviour was checked by removing it.

### Residuals

- **What a contained policy can't stop.**
  - An agent with Bash can still `curl` content anywhere.
  - Drawlatch proxy tools, `notify_user` and third-party MCP servers are
    outside the policy too.
  - **Transcript files** (`~/.claude/projects/**`, `$CODEX_HOME/sessions/**`,
    the pi session dir) are ordinary files: a chat with file-read access can
    read another chat's transcript with its file tools, whatever the MCP read
    tools refuse.
  - **Shared stores** (storage items, artifacts, canvases) record no owning
    chat. A contained chat's agent that saves content there makes it readable
    from any chat.
  - **Job templating carries step outputs between profiles.** A job whose
    step runs on a contained profile can pass that step's outputs into later
    steps on other profiles: through `{{steps.X.outputs…}}`, approval
    messages, or a `job` step's harvested sub-job outputs. Run containment
    checks only the spawner, not where earlier steps ran.
  - **Other files on disk.**
    - Attachments under `<data>/images/` are passed to sessions by path.
    - `sandbox-deliverables/` holds computer-use output.
    - Files a contained chat's agent writes in a working folder are there for
      any other chat using the same folder.

    All of these are readable by a chat with file-read access.

  The policy guards against accidents and injection steering, not a
  determined agent.
- **Same-user filesystem access** is OS territory. Anything running as the
  same user can read files or swap the per-spawn `--settings` file between
  its write and the spawn (see `protected-paths.ts`).
- **The route-variable guard** only finds names matching its patterns. A
  future switch named outside them (say `CLAUDE_CODE_ENABLE_X_PROVIDER`)
  wouldn't be caught; the prefix rule covers most such additions.
- **Managed (enterprise policy) Claude Code settings** outrank flag-level
  settings, so a managed `env` would still apply, and so would a managed
  `customHeadersHelper`: its headers reach a named profile's endpoint (the flag
  tier's `""` turns off only the user's). That is the machine admin's policy.
- **The route-variable scan in packed tables**: a new endpoint variable outside
  the rule's prefixes, glued within 64 characters after a blanked prefixed name,
  reads as part of that name and isn't reported.
- **pi's own tools** run in the daemon's process and inherit its environment,
  which callboard's env isolation does not reach (pi takes no subprocess env).
- **One login per install.** A Claude Code or Codex chat's tools can still run
  `claude` / `codex` with the machine's one subscription login
  (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`); that login is global by design (§11.4).
