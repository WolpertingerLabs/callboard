# User-defined OpenRouter request parameters

Status: **implemented** (see §9 for what changed from the plan). Branch `feat/openrouter-custom-json-params`.

Let the user set a JSON object that is merged into the request bodies Callboard (or a harness it runs) sends to OpenRouter. Examples: provider preferences (`{"provider": {"order": ["anthropic"], "allow_fallbacks": false}}`), `zdr`, `sort`, `max_price`, the `plugins` array (`pareto-router` with `min_coding_score`). The object is keyed by model slug, with `"*"` as a fallback.

## 0. Findings (verified)

| Path | Who builds the body | Hook available | Verdict |
|---|---|---|---|
| Utility completions (`openrouter-completion.ts` `runOpenRouterCompletion`): titles, branch names, themes, and a chat's review/summary when OpenRouter utility is on | Callboard (`JSON.stringify({model, messages, reasoning, usage})`) | direct merge | **yes** |
| Voice input, audio-input chat model (`voice-transcription.ts` `buildBody`, kind `chat` → `/chat/completions`) | Callboard | direct merge | **yes**: it sends the user's speech, so `zdr`/`data_collection` matter most here |
| Voice input, `/audio/transcriptions`; read aloud, `/audio/speech` (`read-aloud.ts`) | Callboard | direct merge | **no (v1)**: these are different endpoint schemas. OpenRouter documents `provider` only for Chat Completions, Responses and Messages. Read aloud also caches by `(url, model, voice, chunk)`, so the params would also need to go into that cache key. See open question 3. |
| `chat-model-completion.ts` (compression summaries on the chat's own harness) | The harness | inherited | **yes, for free**: it uses `getApiEnvOverrides` (Claude) and `buildPiExtras` (pi), the same builders `sendMessage` uses |
| `quick-completion.ts`, Claude Code SDK path | The Claude CLI | inherited via `getApiEnvOverrides` | **yes** when Claude Code is routed through OpenRouter |
| Model listings (`openrouter-models.ts`, speech/voice model lists) | GET requests, no body | n/a | no |
| **pi** with provider `openrouter` | pi-ai | `pi.on("before_provider_request", (e, ctx) => payload)`: `runner.js:1080` chains handlers, and a non-`undefined` return replaces the payload. `ctx.model` gives the provider and id. | **yes** |
| **Claude Code via OpenRouter** | the bundled CLI | `CLAUDE_CODE_EXTRA_BODY` env var (a JSON object; the CLI errors on anything else) | **yes, one blob per process** |
| **Codex via OpenRouter** | the Codex binary | `model_providers` only has `http_headers` / `query_params` | **no JSON**: use presets instead (§5) |

Other facts checked:
- **pi dialects.** Bundled OpenRouter models in pi 1.6.1 use either `anthropic-messages` (against `/api`) or `openai-completions` (against `/api/v1`) (`modelCatalog.ts` `pickOpenRouterTemplate`). OpenRouter's verbatim `MessagesRequest` schema includes `provider`, `models`, `plugins`, `session_id`, `user`, `service_tier`. Its provider-routing page says the `provider` object works "in the request body for the Responses API, Chat Completions, and the Messages API." So a top-level merge is correct on both dialects. `reasoning` is a Chat/Responses field; Messages uses `thinking` / `output_config`. Both are on the denylist (§2), so the difference doesn't matter.
- **pi-ai's typed `compat.openRouterRouting`.** It covers the `provider` object only, and it is set per model in `models.json`, not per session. The hook is the general route. It also runs after pi-ai builds the payload, so the user's `provider` deep-merges over anything `compat` put there.
- **`CLAUDE_CODE_EXTRA_BODY` in the bundled CLI** (`@anthropic-ai/claude-agent-sdk-linux-x64`, SDK 0.3.332; Bun bytecode, so the evidence is strings rather than source):
  - It is ignored with the warning "CLAUDE_CODE_EXTRA_BODY ignored: experimental betas are disabled by your organization's policy". `ANTHROPIC_BETAS` has the same gate. The gate is `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` (present in the binary's env table) or managed policy.
  - **Callboard never sets `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`** (no match in `backend/src`, `shared` or `frontend/src`).
  - The CLI rejects a non-object value ("must be a JSON object, but was given …") and a parse error ("Error parsing CLAUDE_CODE_EXTRA_BODY").
  - The `anthropic_beta` key inside the blob gets special handling, so it goes on the denylist.
  - The request-replay recorder refuses to record a request rather than write `CLAUDE_CODE_EXTRA_BODY`'s content into the session file. No action needed, but it confirms the CLI treats the blob as sensitive.
  - **Merge depth with the CLI's own body is not visible in bytecode.** Phase 2 will verify it with a capture server (§7).
- **OpenRouter's own Claude Code guide** says Claude Code "sends standard Anthropic Messages API payloads without OpenRouter's `provider` object", and recommends a preset in the model env vars (`ANTHROPIC_DEFAULT_SONNET_MODEL="@preset/claude-code"`). That is also our per-role escape hatch (§4.2).
- **Isolation gap today.** `isClaudeRouteVar` (`agent-settings.ts:971`) does **not** match `CLAUDE_CODE_EXTRA_BODY`: its `CLAUDE_*` regex requires a `BASE_URL`/`_TOKEN`/`API_KEY`/… suffix. So a named-profile chat currently inherits an ambient `CLAUDE_CODE_EXTRA_BODY` from the daemon env or from `~/.claude/settings.json` `env`. That blob can carry `provider` routing (`data_collection: "allow"`, `zdr: false`, `order: [...]`), which decides which upstream provider sees the content. It is a route variable in every sense that matters, so it gets fixed regardless (§4.2).
- **Model slugs with `@`.** I found no slug regex anywhere: Claude and Codex model fields are free text, and the pi OpenRouter synthesizer accepts any id. `resolveReasoningTarget` reports `unknown` for a slug it can't find, and doesn't reject it. Phase 2 adds tests to confirm `model@preset/x` and `@preset/x` survive every path; see §5.
- **Pareto router.** Its documented knob is `plugins: [{"id": "pareto-router", "min_coding_score": 0.4}]`, and the page says "You can't directly cap cost or latency per request." `provider.max_price` on a router is undocumented. It passes through (we don't validate OpenRouter semantics), but the UI example uses `plugins` for pareto, not `max_price`.

## 1. Settings fields: one per OpenRouter section

There is one field per place that has its own OpenRouter section in Settings → API and its own profile provider:

```ts
/** Model slug (or "*") → JSON object merged into that model's OpenRouter request bodies. */
export type OpenRouterRequestParams = Record<string, Record<string, unknown>>;

claudeCodeOpenRouterRequestParams?: OpenRouterRequestParams; // API_PROFILE_FIELDS["claude-code"]
piOpenRouterRequestParams?: OpenRouterRequestParams;         // API_PROFILE_FIELDS.pi
openRouterRequestParams?: OpenRouterRequestParams;           // API_PROFILE_FIELDS.openrouter (utility + voice chat-model)
```

Why per harness and not one shared field:
- Each harness already keeps its own OpenRouter credential, endpoint and models in its own profile provider. A shared field would have to be global (`GLOBAL_SETTING_FIELDS`). That would break the profile rule: a named profile replaces all of its provider's fields. A HIPAA profile that sets `zdr: true` must not be overridden by, or leak into, Default.
- The bodies differ. The Claude field is one blob per process (§4.2), while pi and utility are per request. The useful keys differ too: `plugins` makes sense for utility, but not for a Claude Code session where Haiku background calls share the blob.
- The cost is three textareas where one might do. A user who wants the same params everywhere pastes them three times.

All three are profile fields. Classifying them in `API_PROFILE_FIELDS` satisfies `SETTING_FIELDS_CLASSIFIED`. They are not secrets: they are not added to `SECRET_SETTING_FIELDS` and are not masked in GET responses. They are still never logged (§2.4).

Utility calls made on a chat's behalf already resolve the linked OpenRouter profile through `resolveEffectiveSettings({kind: "chat"})`, so they pick up that profile's `openRouterRequestParams` with no extra code. A harness profile with link `"none"` makes no OpenRouter utility calls at all.

`api-profiles.ts:167` (copying Default fields into a new profile) must `structuredClone` object-valued fields so that two profiles never share one object.

## 2. Shape, merge and validation (`shared/types/openRouterRequestParams.ts`)

Shared so the backend (save and run time) and the frontend (inline validation) use the same code.

### 2.1 Shape
- A top-level plain object. Its keys are `"*"` or a model slug: non-empty, trimmed, ≤ 200 chars, no whitespace or control chars. Its values are plain objects (arrays and primitives are rejected).
- Empty object or absent means off. An entry `{}` is allowed but does nothing.
- Caps: serialized size ≤ **16 KiB** for the whole field (an env var for Claude; well under Linux's 128 KiB per-string limit), nesting depth ≤ 10, ≤ 100 slug entries.
- `__proto__`, `constructor` and `prototype` are rejected **at any depth**, as slug keys and as body keys. Parsing uses `JSON.parse` (which creates own `__proto__` keys rather than setting the prototype), then a recursive check; merging builds `Object.create(null)`-free plain objects by copying own enumerable keys only.

### 2.2 Resolution for a slug
`resolveOpenRouterRequestParams(params, slug)` = `deepMerge(params["*"] ?? {}, params[slug] ?? {})`. The slug lookup is exact after trimming, and case-insensitive (OpenRouter slugs are lowercase, but users type them). There is no fuzzy matching: `anthropic/claude-sonnet-4.6:nitro` and `…@preset/x` are their own keys. See open question 4.

### 2.3 Merge into a body
`applyOpenRouterRequestParams(body, resolved)` = `deepMerge(body, stripProtected(resolved))`, so **the user wins on every key that isn't protected**.

Deep-merge rules:
- Plain objects merge recursively.
- Arrays and primitives replace.
- `null` replaces. It is sent as `null`, which lets the user unset a field the harness sends.

Protected keys can't be set at all, so the user can't clobber anything the harness owns.

**Denylist** (top-level keys of each entry):
- Content: `model`, `messages`, `input`, `system`, `instructions`, `prompt`
- Tools: `tools`, `tool_choice`, `functions`, `function_call`, `parallel_tool_calls`
- Transport: `stream`, `stream_options`, `store`, `previous_response_id`
- Token budget: `max_tokens`, `max_completion_tokens`, `max_output_tokens`
- Reasoning, which Callboard manages per chat and which the effort UI would otherwise contradict: `reasoning`, `reasoning_effort`, `thinking`, `output_config`
- Beta and cache headers that move into the body: `anthropic_beta`, `betas`, `cache_control`
- `usage`: utility and voice rely on `usage.include` for cost

Keys like `provider`, `models`, `plugins`, `route`, `transforms`, `sort`, `zdr`, `user`, `session_id`, `service_tier`, `temperature`, `top_p`, `metadata` and `preset` are allowed.

`max_tokens` is denied, not allowed. The Claude CLI and pi size it per call (compaction, Haiku calls), and a global override breaks those.

Phase 2 finalizes the list against captured bodies (§7): anything the Claude CLI or pi-ai sends by itself that isn't listed gets added, or gets a written reason why overriding it is fine.

**Reject, don't strip, on save.** A protected key is a 400 that names the slug and key path, e.g. `openRouterRequestParams["*"].messages is set by Callboard and can't be overridden.` At run time, a hand-edited file that slipped past validation is **stripped** defensively, with a one-time warning naming the key, not the value. An unparseable or invalid stored value is ignored (no params) with a warning. It does not fail the turn.

### 2.4 Never echo values
- Validation errors name the slug and key path only, never values.
- Logs say `custom OpenRouter params: applied (keys: provider, plugins)` at debug level, using key names only.
- The pi `before_provider_request` handler must not throw with the payload in its message. pi's runner puts the message in `emitError`.
- `CLAUDE_CODE_EXTRA_BODY` is in the env, so check that `claude.ts`'s `[SDK stderr]` logging and the existing env-dump diagnostics (if any) don't print it. The spawn-options notes print env **names** only (`repo-config` note) and stay that way.

## 3. Save paths (backend)

- **`PUT /api/agent-settings`** (`routes/agent-settings.ts`, destructured around line 287 and applied around 607):
  - Accept the three fields as an object, or as `null`/`""` to clear.
  - Run `validateOpenRouterRequestParams` up front, next to `validateModelAliases`, so bad input is a 400 before anything is written.
  - Store the normalized value: trimmed slug keys, and an entry with no keys dropped.
- **Profile routes** (`routes/api-profiles.ts` `normalizeProfileFields`):
  - Add a `"requestParams"` `FieldKind` for the three fields: same validator, same error text, and `null`/`""` clears.
  - Today everything that isn't boolean or `codexAuthMode` is treated as a string, so without this a profile would refuse the object (`must be a string`).
- `loadSettingsForWrite()` / `resolveEffectiveSettings` are unchanged. The fields ride along like any other profile field.

## 4. Per-harness implementation

### 4.1 Utility completions and voice (direct)
- `runOpenRouterCompletion` applies `resolveOpenRouterRequestParams(settings.openRouterRequestParams, req.model)` to its body object before `JSON.stringify`. It takes `EffectiveSettings` already.
- `voice-transcription.ts` does the same in `buildBody`, for `kind === "chat"` only.

### 4.2 Claude Code via OpenRouter (`CLAUDE_CODE_EXTRA_BODY`)

**When it is set.** Only when `isClaudeCodeRoutedThroughOpenRouter(s)` (key mode, stored or env-supplied key). Never in native mode, never against `apiBaseUrl`, never in "subscription via OpenRouter" (see open question 2). So OpenRouter params never go to Anthropic directly.

**Which model's entry.** The CLI takes one blob per process, and it goes on every Messages request: the main loop, Haiku background calls (titles, compaction, …) and subagents. The blob is `"*"` deep-merged with the **main model's** entry. The main model is:
1. the chat's per-chat `claudeCodeModel` (`claude.ts:2323`);
2. or, if that is a role alias (`opus`/`sonnet`/`haiku`/`opusplan`, optionally with `[1m]`), the routed role env value it maps to;
3. or `claudeCodeOpenRouterModel`;
4. or unresolvable, in which case only `"*"` is used.

This needs the model at env-build time. `getApiEnvOverrides(settings, { claudeModel? })` gains an optional second argument, and `claude.ts`, `chat-model-completion.ts` and `quick-completion.ts` pass what they already know.

**Hazard to document in the UI.** A slug entry also applies to that chat's Haiku and subagent requests. For example, `provider.order: ["openai"]` with `allow_fallbacks: false`, keyed on an OpenAI main model, will fail every Haiku call. Per-role routing belongs in **presets** in the role model fields (`ANTHROPIC_DEFAULT_HAIKU_MODEL = anthropic/claude-haiku-4.5@preset/x`), which is exactly what OpenRouter's Claude Code guide recommends. The help text says this.

**Default profile.** When routed and the resolved blob is non-empty, `env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(blob)` replaces any ambient value. When the user configured nothing, Default leaves the ambient env alone, as it does for every other variable. (For Default chats, a `CLAUDE_CODE_EXTRA_BODY` in `~/.claude/settings.json` `env` still outranks the process env. That is today's Default semantics for every variable and is not changed here.)

**Named profiles (isolation).**
- Add `CLAUDE_CODE_EXTRA_BODY` to `isClaudeRouteVar` explicitly, with a comment: it can choose the upstream provider and its data policy. Then:
  - `isolatedProfileEnv` blanks an ambient one in the process env;
  - `namedProfileClaudeFlagEnv` blanks it at **flag level** (`--settings`), beating `~/.claude/settings.json` and repo settings `env`;
  - and the profile's own value is set in both. `isolatedProfileEnv` computes it for the routed branch. `namedProfileClaudeFlagEnv` already copies every `isClaudeRouteVar` name from `getApiEnvOverrides`, so it falls out.
- Add `CLAUDE_CODE_EXTRA_BODY` to `CLAUDE_CODE_CREDENTIAL_VARS` (or a sibling list) so it is **always** set, to the value or `""`, even when absent from env and settings files.
- `apiProfileContributor` needs the main model for this. Change its argument from `() => EffectiveSettings` to `() => { settings, claudeModel }` (`claude.ts:2427`).
- `claude-route-vars.test.ts` stays green, since it only checks for uncovered names. Add a unit assertion that `isClaudeRouteVar("CLAUDE_CODE_EXTRA_BODY")` is true.

**Experimental betas.** If the user or their org sets `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` (env, settings file or managed policy), the CLI ignores the blob and prints a warning to stderr, which we already log. We do **not** override that switch: it is the user's or org's policy. The help text mentions it. See open question 5.

### 4.3 pi (`before_provider_request`)
- `buildPiExtras` passes `openRouterRequestParams: agentSettings.piOpenRouterRequestParams`, only when non-empty, on `PiAdapterOptions`.
- `PiAgentQuery.ts:213` composes the extension: `extension: composePiExtensions(buildPermissionExtension(ctx), buildOpenRouterParamsExtension(params))`. This is still one hidden inline extension factory, so `buildPiServicesOptions` is unchanged.
- The handler, `(event, ctx) => ctx.model?.provider === "openrouter" ? apply(event.payload, resolve(params, ctx.model.id)) : undefined`:
  - It keys on the **request's** model, so a mid-session model switch picks the right entry.
  - It returns `undefined` (payload unchanged) for non-OpenRouter providers or when nothing resolves.
  - It only touches the payload if it is a plain object.
- It applies whatever `piBaseUrl` is. With provider `openrouter`, a base-URL override is still an OpenRouter-shaped endpoint. See open question 6.
- `chat-model-completion` (compression summaries on pi) inherits it through `buildPiExtras`.

### 4.4 Codex via OpenRouter: presets, no JSON
- No field. The help text under the Codex OpenRouter model field reads: *"To set provider routing, price caps or other request options for Codex, create an OpenRouter preset and append it to the model: `openai/gpt-5.5@preset/my-routing` (or use `@preset/my-routing` alone)."* It links to `https://openrouter.ai/docs/features/presets`.
- The Claude and pi sections get a shorter version of the same preset tip, since presets are the per-role answer for Claude.

## 5. `@preset` slugs: verify, fix if rejected

Phase 2 adds tests and fixes whatever fails:
- Codex: `codexOpenRouterModel = "openai/gpt-5.5@preset/x"` reaches the CLI config unchanged (`-c model=…`, TOML-quoted). `resolveReasoningTarget` treats it as `unknown`, not as an error. The job reasoning validation (`job-reasoning-validation.ts`) doesn't reject a job step with that model and an effort. **Possible issue:** for an unknown OpenRouter slug it may say the effort is unsupported. If so, strip `@preset/…` before the catalog lookup and use the base slug's capabilities.
- Claude routed: the role and main model fields pass through to env verbatim. Check `latestAnthropicRoleModels` and any `anthropic/` prefix logic for whether they choke on it.
- pi: `pickOpenRouterTemplate` on `anthropic/claude-sonnet-4.6@preset/x` takes vendor `anthropic/` and isn't a variant, so it gets the Messages dialect. Fine. On `@preset/x`, the vendor is `@preset/` with no siblings, so it gets the catalog majority (`openai-completions`). Also fine, since presets work on both.
- Utility model fields and `OpenRouterModelSelector` / `PiModelSelector`: they must accept free text not in the catalog. To check.
- Model aliases (`validateModelAliases`): an `openrouter` target with `@preset` must be accepted.
- Base-slug stripping for reasoning capability (above) is the only expected code change.

## 6. UI

One component, `OpenRouterRequestParamsField` (`frontend/src/pages/settings/OpenRouterRequestParamsField.tsx`):
- A monospace `<textarea>` holding JSON text.
- Inline validation with the shared validator on change (debounced): a parse error with line and column, or validator errors. It is styled with existing `var(--…)` tokens (error text colour, border), with no hardcoded colours. Reuse whatever the page uses for field errors; add no new theme variable unless one is missing. If one is, it goes in both `:root` and light, plus `BUILTIN_PALETTE` and `THEME_VARIABLE_NAMES`.
- Placeholder example:
  ```json
  {
    "*": { "provider": { "data_collection": "deny", "zdr": true } },
    "anthropic/claude-sonnet-4.6": { "provider": { "order": ["anthropic"], "allow_fallbacks": false } }
  }
  ```
- Help: "Keys are model slugs, or `*` for every model. A slug's entry is merged over `*`. Merged into the request body; keys Callboard sets itself (model, messages, tools, max_tokens, reasoning, …) can't be overridden." It links to the OpenRouter provider-routing docs.

Placement in `ApiSettings.tsx`:
- **Claude Code** tab, shown only in the OpenRouter credential mode, after the model fields. It adds the one-blob caveat and the experimental-betas note.
- **pi** tab, shown when `piProviderId` is `openrouter` or blank (blank means openrouter).
- **OpenRouter** tab, under the utility completions block, labelled "Request parameters (utility completions and voice input)".
- **Codex** tab: preset help text only (§4.4).

Form plumbing:
- `ApiSettingsForm` gains three `string` fields, the JSON text: `JSON.stringify(v, null, 2)` from settings and `""` when unset.
- `settingsFromForm` parses them. Save is **blocked** while any visible one is invalid, with the error shown inline.
- `profileFormKeys` / `splitSave` / `loadTarget` follow `API_PROFILE_FIELDS`, so profiles get the field automatically. Confirm in `profileForm.ts` and its tests.
- Dirty checking compares the normalized JSON, so reformatting whitespace alone isn't a change. Or accept text comparison; decide in phase 2, but it's minor.

## 7. Tests

Shared (`shared/types/openRouterRequestParams.test.ts`):
- validation accepts and rejects:
  - non-objects and array entries;
  - empty and whitespace slugs;
  - prototype keys at depth (via `JSON.parse` input);
  - denylisted keys, with the path in the error and no value in it;
  - size, depth and entry-count caps;
- resolution: `*` only, slug only, both (deep merge, slug wins), case-insensitive slug, missing slug;
- merge: user wins on non-protected keys, arrays replace, `null` replaces, protected keys stripped at run time, input not mutated.

Backend:
- `openrouter-completion.test.ts`: the body sent through the mocked `fetch` contains the merged params, and `model`/`messages`/`usage`/`reasoning` are untouched. Voice `chat` kind is the same, and the `transcription` kind gets nothing.
- `agent-settings` env tests:
  - Default routed: `CLAUDE_CODE_EXTRA_BODY` is set to `*`+main-model JSON.
  - Native, or subscription via OpenRouter: never set.
  - Nothing configured: not set, and ambient is left alone.
  - The role-alias main model resolves to its routed slug.
- **Profile isolation** (`api-profiles` / `api-profile-spawn` tests):
  - A named profile with no params, run with `CLAUDE_CODE_EXTRA_BODY` in `process.env` **and** in a settings file `env`, gets `""` in both the process env and the flag-level `--settings` env.
  - A named profile with params gets its own value in both.
  - Default's params never appear in a named profile's env, and vice versa.
  - `isClaudeRouteVar("CLAUDE_CODE_EXTRA_BODY")` is true.
- pi:
  - The extension handler unit test: with an OpenRouter `ctx.model`, the payload is merged, keyed by `ctx.model.id`, `"*"` applies, and both the `openai-completions` and `anthropic-messages` payload shapes are covered.
  - A non-OpenRouter model returns `undefined`.
  - Composition with the permission extension still registers `tool_call`.
  - `buildPiExtras` passes the field through, and only when non-empty.
- Routes:
  - `PUT /api/agent-settings` with bad params is a 400, nothing is written, and the error has no value echo.
  - A good value round-trips through GET.
  - The profile `PUT` behaves the same, including clearing with `null`.
- `@preset` tests from §5.
- Frontend:
  - The field component: inline error, parse error, valid.
  - `apiSettingsForm` round-trip.
  - Save blocked while invalid.
  - `profileForm` includes the field per provider.

**Capture verification (manual, phase 2, recorded in the PR).** Run the bundled CLI with:
- `ANTHROPIC_BASE_URL` pointed at a local HTTP capture server;
- a throwaway `CLAUDE_CONFIG_DIR` and `HOME`;
- `CLAUDE_CODE_EXTRA_BODY='{"provider":{"order":["x"]},"metadata":{"a":1}}'`.

Then confirm:
1. the blob reaches the main and Haiku requests;
2. whether the CLI deep- or shallow-merges objects it also sends (`metadata`);
3. which top-level keys the CLI sends by itself. That list feeds the denylist.

Do the same for a pi session against a capture server for both dialects.

Run `npm run build:shared` after the shared types change. `shared/types/stream.ts` is untouched, so the wire snapshot test should be unaffected; run it anyway.

## 8. Open questions (my recommendation in bold)

1. **Field granularity.** Per harness, three fields as above, **recommended**. The alternative is one global field (simpler UI, but it breaks profile containment).
2. **Claude "subscription via OpenRouter".** Apply the Claude field there too? Requests do go to OpenRouter, but they are forwarded to Anthropic on the user's plan, so `provider` routing has nothing to choose. **Not in v1**: the field is only shown and applied in the OpenRouter-key mode.
3. **`/audio/transcriptions` and `/audio/speech`.** **Not in v1**: the schemas are undocumented for these params, and read aloud would need the params in its cache key. Easy to add later via the same helper.
4. **Slug matching.** **Exact, case-insensitive (recommended).** Alternatively, also fall back from `slug:variant` or `slug@preset/x` to the bare slug. That is cheap, but it surprises in both directions.
5. **`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`.** Leave it alone (**recommended**; it's a policy switch), or pin it to `""` at flag level when params are set. If an org's *managed* policy disables betas, pinning wouldn't help anyway.
6. **pi with provider `openrouter` but a custom `piBaseUrl`.** **Apply (recommended).** The provider id says "OpenRouter-shaped", and the user configured both.
7. **Denylist vs allowlist.** **A denylist (recommended)** keeps new OpenRouter features usable without a release. An allowlist of known OpenRouter keys (`provider`, `models`, `plugins`, `route`, `transforms`, `user`, `session_id`, `service_tier`, sampling params) would be safer but lag behind OpenRouter.
8. **Pareto/`max_price`.** OpenRouter documents only `plugins: [{id: "pareto-router", min_coding_score}]` for `openrouter/pareto-code`, and says you can't cap cost per request; `provider.max_price` on a router is undocumented. We pass it through either way. Do you want the UI example to show the pareto `plugins` form instead?

## 9. As implemented

Answers to §8: three per-harness fields; not in subscription-via-OpenRouter
mode (said in the UI); no audio endpoints; exact case-insensitive slug match
with no `:variant`/`@preset` fallback (the help says the key must match the
model field verbatim); `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` left alone;
pi applies on provider `openrouter` whatever `piBaseUrl` is; a denylist; the
pareto example uses `plugins`.

Changes from the plan, from the capture runs:

- **Denylist grew `metadata` and `context_management`.** The Claude CLI sends
  both and merges `CLAUDE_CODE_EXTRA_BODY` over its body **shallowly, blob
  wins**: an extra `metadata` replaced the CLI's own (its `user_id` vanished)
  and an extra `max_tokens` overrode the CLI's. Every key the CLI and pi-ai
  send by themselves is now protected.
- **`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` as an env var does not stop the
  blob** (captured: still sent). The CLI's warning names an organization
  policy, so the help text says "if your organization's Claude Code policy
  disables experimental betas" rather than naming the env var.
- **An empty `CLAUDE_CODE_EXTRA_BODY` is a no-op** (captured), so named
  profiles can always set it to `""`.
- **Default chats get the value at flag level too.** When routed through
  OpenRouter with parameters set, `apiProfileContributor` adds
  `env.CLAUDE_CODE_EXTRA_BODY` to the `--settings` layer (authoritative), so a
  settings-file `env` can't replace it; with no parameters, or not routed, a
  Default chat gets nothing and the user's own value stays theirs. The
  contributor reads the chat's model at spawn time, so a model switch picks
  the new model's entry. `quick-completion` and `chat-model-completion` load
  no settings sources, so the process env is authoritative there.
- **`@preset` slugs needed two fixes**: reasoning capability looked the full
  slug up in the catalog (unknown ⇒ every explicit effort refused), and pi's
  run path waited 5s every turn for a catalog entry that cannot exist and then
  priced the model at $0 with no reasoning. Both now use `openRouterBaseSlug`
  (the slug without `@preset/…`) for catalog lookups only.

Capture results (local capture server; throwaway `HOME`, `CLAUDE_CONFIG_DIR`,
`CALLBOARD_DATA_DIR`, `CODEX_HOME`; real code paths via
`runChatModelCompletion` / `runOpenRouterCompletion`):

| Path | Request carried |
|---|---|
| Utility completion | `provider` merged (`*` + slug); `model`, `messages`, `reasoning`, `usage` untouched |
| pi, `anthropic-messages` dialect | `provider` merged (`*` + slug) |
| pi, `openai-completions` dialect | `provider` merged (`*` + slug) |
| pi, `…@preset/x` model | `*` only (exact-match keys); resolved without the catalog wait |
| pi, no params (control) | no `provider` |
| Claude Code routed through OpenRouter | `provider` merged (`*` + main model) |
| Claude Code native, params set | no `provider` |

### Round 1 review fixes

- **pi compaction and branch summaries.** pi passes `before_provider_request`
  (as `onPayload`) only in the agent loop's config; compaction and branch
  summaries call the session's stream function without it. The params are now
  applied by wrapping the turn runtime's `streamSimple` (where
  `disablePiPromptCaching` hooks in), chaining an `onPayload` keyed on the
  model pi-ai passes for each request. `openRouterParams.compaction.test.ts`
  drives a real session against an HTTP server: loop, compaction and branch
  summary requests all carry the params, while a marker extension shows the
  summary requests bypass the hook.
- **Fail closed.** An invalid stored value (bad shape, a hand-edited
  protected key, a stricter future validator) throws
  `OpenRouterRequestParamsError` naming the field and key paths: the Claude
  env build (and so the spawn), the pi turn (`buildPiExtras`, and the
  request wrapper as a backstop), utility completions and voice. Callers that
  send no content (status cards, model listings, route probes, the hooks
  scan) pass `sendsNoContent` and get no `CLAUDE_CODE_EXTRA_BODY` at all.
- **No input in JSON errors.** Parse errors report `line N, column M` from a
  small scanner of our own; the engine's message quotes the input.
- **Hidden fields.** Only fields the current routing renders can block Save;
  an invalid draft in a hidden one is left out of the body (stored value
  kept) and replaced by the stored value on the post-save reload.
- **Accessibility.** The error is a polite live region updated once typing
  pauses (400 ms); `aria-invalid` is immediate; `aria-describedby` names the
  error and the help.
- Whitespace-only edits are not dirty; the placeholder is a one-line hint
  with the examples in the help; the help notes Anthropic rejects
  `temperature`/`top_k` with extended thinking.

### Round 2 review fixes

- **Each harness's value only refuses its own work.** `getApiEnvOverrides`
  takes the `harness` the env is for, and builds (and validates)
  `CLAUDE_CODE_EXTRA_BODY` only for Claude Code, which is also what an absent
  `harness` means, so a forgotten caller still fails closed. `claude.ts` and
  `chat-model-completion.ts` pass their provider, so Default Codex and pi
  chats, their summaries and job steps are no longer refused over an invalid
  Claude value. pi and utility values were already scoped to their own work;
  tests now pin all three directions.
- **Stored values are objects only.** `validateOpenRouterRequestParams`
  refuses anything that is not a plain object (a hand-edited JSON string fails
  closed instead of being parsed and applied); the editor's text goes through
  `validateOpenRouterRequestParamsText`. Settings renders any non-empty stored
  value, so a bad one shows its error and blocks Save until it is fixed or
  cleared, and clearing (or `{}`) is sent as a clear on Default and on named
  profiles. The PUT routes take an object, or `""`/`null` to clear.
- **The refusal is typed.** `OpenRouterRequestParamsError` carries
  `code: "openrouter_request_params_invalid"` and the setting's user-facing
  label ("OpenRouter request parameters (Claude Code)", with where to fix it);
  `apiProfileRefusal` recognises it, so the chat routes answer 409 with the
  code rather than 500.
- **Blocker regression tests.** `PiAdapter.openRouterParams.test.ts` goes
  through the real `getAgentProvider("pi")` → `PiAdapter` → `PiAgentQuery`
  path and makes pi auto-compact (a large reported prompt); the loop and the
  compaction request both carry the params. Removing the wrapper from
  `PiAgentQuery.buildRuntime`, or keying on the outer model, now fails tests.
- The field's `aria-describedby` points at a one-sentence description; the
  scanner reports malformed numbers and escapes at the offending character.
