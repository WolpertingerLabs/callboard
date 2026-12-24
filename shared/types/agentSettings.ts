import type { ModelAlias } from "./modelAlias.js";
import type { OpenRouterRequestParams } from "./openRouterRequestParams.js";

export interface AgentSettings {
  /** @deprecated Use localMcpConfigDir / remoteMcpConfigDir instead. Kept as fallback. */
  mcpConfigDir?: string;

  /** Absolute path to the .drawlatch.local/ directory for local mode */
  localMcpConfigDir?: string;

  /** Absolute path to the .drawlatch.remote/ directory for remote mode */
  remoteMcpConfigDir?: string;

  /** Proxy mode: 'local' runs a callboard-managed drawlatch daemon, 'remote' connects to an external one */
  proxyMode?: "local" | "remote";

  // ── Default enrolled caller for regular (non-agent) sessions ──────
  // Regular, human-operated sessions have no agent to grant them a drawlatch
  // caller, so they borrow a configured "default" caller instead. These fields
  // hold the chosen caller alias per proxy mode. Semantics:
  //   - undefined  → not configured; fall back to the built-in "default" caller
  //                  if it is still enrolled (legacy / out-of-box behavior).
  //   - ""         → explicitly no default; regular sessions get NO proxy access.
  //   - "<alias>"  → use that enrolled caller for regular sessions in this mode.

  /** Default caller alias for regular sessions in local proxy mode. */
  defaultCallerLocal?: string;

  /** Default caller alias for regular sessions in remote proxy mode. */
  defaultCallerRemote?: string;

  /** URL of the remote MCP secure proxy server (used in 'remote' mode only) */
  remoteServerUrl?: string;

  /** Enable cloudflared tunnel for webhook event ingestion (local mode only) */
  tunnelEnabled?: boolean;

  // ── Remote access (reaching callboard's web UI from another device) ─
  // Callboard has no tunnel of its own: remote access is a VPN or private
  // network (e.g. Tailscale) pointed at the daemon port, with a login password.

  /**
   * Optional allowlist of IPs / CIDRs permitted to reach callboard from a
   * non-LAN address (including through a loopback reverse proxy such as
   * `tailscale serve`). Empty or absent ⇒ no restriction (anyone who can reach
   * the port can reach the login page). Loopback and private-LAN clients that
   * connect directly are ALWAYS allowed and are never gated by this list;
   * Tailscale's ranges are not LAN. See backend/src/utils/ip-allowlist.ts.
   */
  remoteAccessIpAllowlist?: string[];

  /**
   * May Settings → API offer a button that runs `npm install -g <engine CLI>`
   * on this machine? Absent or `true` ⇒ yes, for loopback and LAN clients only.
   *
   * The capability switch for the one and only place Callboard executes a
   * command on a user's request. Three things narrow it before this flag is even
   * read — the package must be in the closed allowlist in
   * `backend/src/services/engine-install-recipes.ts`, the client must be on the
   * LAN (a request arriving through a proxy, or from a public or tailnet
   * address, never qualifies whatever this is set to), and npm's global prefix
   * must be writable — so this exists for the operator who wants none of it
   * regardless: setting it to `false` removes the button everywhere and leaves
   * the copy-and-paste command that was always the fallback.
   *
   * Default-on rather than default-off because the gate that matters is the
   * client scope, and a locally-reachable Callboard already runs whatever a chat
   * asks it to.
   *
   * ## What this does not defend against, said plainly
   *
   * `PUT /api/agent-settings` is not gated by client location — any logged-in
   * session (API keys are refused that route outright), including one arriving
   * from off the LAN, can set this back to `true`. That
   * is harmless today only because such a client still fails the
   * `isDirectLocalClient` check and is refused anyway, so flipping the flag buys
   * them nothing. But it does mean this switch governs *the operator's own local
   * browsers*, and is not a second barrier against a remote attacker. The client
   * check is the barrier; this is a policy control layered on top of it. If the
   * scope gate were ever relaxed, this flag would have to be gated at the same
   * time or it would be decorative.
   *
   * Written to only on an explicit boolean — a non-boolean value leaves the
   * stored setting untouched rather than clearing it, because clearing it means
   * reverting to the permissive default. See `routes/agent-settings.ts`.
   *
   * @see plans/engine-availability-and-install.md — Phase 3
   */
  allowEngineInstalls?: boolean;

  // ── Claude Agent SDK API / auth / model overrides ─────────────────
  // Each field maps to a single environment variable that the Agent SDK
  // consumes. When set, the value is injected into the SDK subprocess env;
  // when empty/undefined, the surrounding process.env takes over (which is
  // usually the subscription-based login flow).

  /** ANTHROPIC_BASE_URL — override the API endpoint (proxy / gateway). */
  apiBaseUrl?: string;

  /** ANTHROPIC_API_KEY — raw API key sent as X-Api-Key. */
  apiKey?: string;

  /** ANTHROPIC_AUTH_TOKEN — Bearer token (mutually exclusive with apiKey in practice). */
  authToken?: string;

  /** ANTHROPIC_MODEL — primary model alias or full ID for the session. */
  model?: string;

  /** ANTHROPIC_DEFAULT_OPUS_MODEL — model the `opus` alias resolves to. */
  defaultOpusModel?: string;

  /** ANTHROPIC_DEFAULT_SONNET_MODEL — model the `sonnet` alias resolves to. */
  defaultSonnetModel?: string;

  /** ANTHROPIC_DEFAULT_HAIKU_MODEL — model the `haiku` alias resolves to. */
  defaultHaikuModel?: string;

  /** CLAUDE_CODE_SUBAGENT_MODEL — model used by spawned subagents. */
  subagentModel?: string;

  /**
   * DISABLE_PROMPT_CACHING: send no `cache_control` directives. Applies in
   * every Claude Code credential mode. Absent or `false` injects nothing, so a
   * value exported in the daemon's own environment still applies.
   *
   * This used to cover pi as well. pi now has its own
   * {@link piDisablePromptCaching}; while that is unset, pi's Default profile
   * still follows this field, so nobody's pi chats changed.
   */
  disablePromptCaching?: boolean;

  /**
   * Absolute path to a `claude` binary to run instead of the one Callboard would
   * find for itself.
   *
   * Highest-priority input to `services/claude-binary.ts`'s
   * `resolveClaudeBinary()`, ahead of `$CLAUDE_BINARY`, `which claude`, the four
   * well-known install directories, and the Agent SDK's own bundled
   * per-platform binary. It is checked before it is used — a path that does not
   * exist, is not a file, or carries no execute bit for the user running the
   * daemon is **rejected**, logged, and reported on the Claude Code status card,
   * and resolution falls through as if the field were blank. Silently handing an
   * unspawnable path to the SDK would break every chat; silently ignoring a
   * broken one without saying so would be worse.
   *
   * There used to be a second resolver — `utils/paths.ts`'s
   * `getClaudeBinaryPath()`, which ignored this field and answered for the About
   * page's CLI version and the login prompt — so the two could name different
   * binaries and the status card carried an extra row saying so. They are one
   * resolver now, and this field feeds all of them.
   */
  pathToClaudeCodeExecutable?: string;

  // ── Claude Code → OpenRouter endpoint routing ─────────────────────
  // Run the NATIVE Claude Code harness but point it at OpenRouter's
  // Anthropic-compatible gateway (https://openrouter.ai/api). This is what
  // replaced the standalone OpenRouter harness: the credentials, not the engine.

  /**
   * When true, route the native Claude Code harness through OpenRouter. Hard-codes
   * ANTHROPIC_BASE_URL to OpenRouter's gateway, sends claudeCodeOpenRouterApiKey as
   * ANTHROPIC_AUTH_TOKEN, and forces ANTHROPIC_API_KEY empty. Overrides the manual
   * apiBaseUrl/apiKey/authToken fields above. Model fields then hold OpenRouter slugs.
   */
  claudeCodeUseOpenRouter?: boolean;

  /** Dedicated OpenRouter API key for Claude-Code-via-OpenRouter (→ ANTHROPIC_AUTH_TOKEN). */
  claudeCodeOpenRouterApiKey?: string;

  /**
   * Override the OpenRouter Anthropic-gateway endpoint used when
   * {@link claudeCodeUseOpenRouter} is on (→ ANTHROPIC_BASE_URL). Set, it always
   * wins — including when the routing credentials come from the ambient
   * environment rather than {@link claudeCodeOpenRouterApiKey}. Blank/unset ⇒ the
   * default `https://openrouter.ai/api` with a stored key, or whatever endpoint
   * the environment already chose when the key is the environment's. Exists so users can point the native
   * Claude Code harness at OpenRouter's regional endpoints (US/EU) or any future
   * variant without a code change. Must include the Anthropic-compatible `/api`
   * path (NO `/v1` suffix) — this is a full base URL, not just a host.
   */
  claudeCodeOpenRouterBaseUrl?: string;

  // ── Claude Code → OpenRouter model overrides ──────────────────────
  // Parallel to the five generic model fields above, but only consulted while
  // {@link claudeCodeUseOpenRouter} is on. The two sets are deliberately
  // SEPARATE: a native session wants Anthropic aliases/ids ("opus",
  // "claude-opus-4-7") while a routed session wants OpenRouter slugs
  // ("anthropic/claude-opus-4.8"), and a single shared field meant flipping the
  // toggle left the other mode pointing at a model its endpoint can't resolve.
  // Each mode now keeps its own values, so toggling is lossless in both
  // directions. Blank fields still fall back to the live-catalog role defaults
  // (see getApiEnvOverrides), so leaving all five empty remains the easy path.

  /** ANTHROPIC_MODEL while routing through OpenRouter. */
  claudeCodeOpenRouterModel?: string;

  /** ANTHROPIC_DEFAULT_OPUS_MODEL while routing through OpenRouter. */
  claudeCodeOpenRouterOpusModel?: string;

  /** ANTHROPIC_DEFAULT_SONNET_MODEL while routing through OpenRouter. */
  claudeCodeOpenRouterSonnetModel?: string;

  /** ANTHROPIC_DEFAULT_HAIKU_MODEL while routing through OpenRouter. */
  claudeCodeOpenRouterHaikuModel?: string;

  /** CLAUDE_CODE_SUBAGENT_MODEL while routing through OpenRouter. */
  claudeCodeOpenRouterSubagentModel?: string;

  /**
   * "Route subscription through OpenRouter" — keep the claude.ai login and send
   * its requests via OpenRouter's Anthropic-compatible gateway. Distinct from
   * {@link claudeCodeUseOpenRouter}, which replaces the login with an
   * OpenRouter key: here OpenRouter only forwards the subscription.
   *
   * When in effect, ANTHROPIC_BASE_URL is set to `https://openrouter.ai/api`,
   * the account-wide {@link openRouterApiKey} rides as an `x-api-key` header
   * (ANTHROPIC_CUSTOM_HEADERS), and ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY are
   * forced empty so the OAuth login authenticates. The NATIVE model fields
   * (`model`, `defaultOpusModel`, …) apply, not the OpenRouter ones. Anthropic
   * models bill the plan; other providers' slugs bill OpenRouter credits.
   *
   * Inert (no effect) when {@link claudeCodeUseOpenRouter} is on, when
   * {@link apiKey} or {@link authToken} is set (the login is not in use then),
   * or when {@link openRouterApiKey} is blank. Overrides {@link apiBaseUrl}.
   */
  claudeCodeSubscriptionViaOpenRouter?: boolean;

  /**
   * Extra JSON merged into Claude Code's requests while {@link claudeCodeUseOpenRouter}
   * is on (→ `CLAUDE_CODE_EXTRA_BODY`): provider routing, `zdr`, … Keyed by
   * model slug or `"*"`; see `shared/types/openRouterRequestParams.ts`.
   *
   * Claude Code takes one blob per process, applied to every request it makes
   * (main loop, background Haiku calls, subagents), so it is `"*"` merged with
   * the chat's main model's entry. Never sent in any other credential mode,
   * including "subscription via OpenRouter".
   */
  claudeCodeOpenRouterRequestParams?: OpenRouterRequestParams;

  // ── OpenRouter (a service, not a harness) ─────────────────────────
  // OpenRouter stopped being a selectable agent harness; the credential below
  // stayed, because the utility completions (chat titles, branch names, themes)
  // still need it. Settings → API's OpenRouter tab
  // is therefore a credential page, not a provider page.

  /**
   * OPENROUTER_API_KEY — the account-wide OpenRouter credential.
   *
   * One consumer, outside any harness: utility completions, when
   * {@link openRouterUtilityCompletions} is on (see
   * services/openrouter-completion.ts). (The retired ACP harness also used it
   * as a fallback key.)
   *
   * Note this is NOT the key used to run a native harness on OpenRouter
   * credentials — those modes each carry their own (`claudeCodeOpenRouterApiKey`,
   * `codexOpenRouterApiKey`), so a user can scope keys per use. It IS the key
   * the "route subscription through OpenRouter" modes send
   * ({@link claudeCodeSubscriptionViaOpenRouter},
   * {@link codexSubscriptionViaOpenRouter}), along with voice input and read aloud.
   */
  openRouterApiKey?: string;

  /**
   * OPENROUTER_BASE_URL — override the OpenRouter API endpoint this key talks
   * to (proxy, regional mirror). Read by the model catalog and the utility
   * completion client through one shared resolver, so the two cannot disagree
   * about where the key belongs. Blank ⇒ `https://openrouter.ai/api/v1`.
   */
  openRouterBaseUrl?: string;

  /**
   * Use OpenRouter for utility completions — the one-shot calls that generate
   * chat titles, git branch names and themes. Off (or absent) ⇒ they run on the
   * Claude Code SDK, which needs no extra configuration.
   *
   * Explicit opt-in on purpose. The old behavior was "an OpenRouter key exists,
   * so use it", which silently moved every title/branch/theme call onto a
   * metered account the moment a key was saved for something else entirely.
   * Existing key-holders are migrated to `true` on load exactly once, so the
   * upgrade changes nobody's behavior — see migrateOpenRouterUtilityCompletions.
   */
  openRouterUtilityCompletions?: boolean;

  // ── OpenRouter utility completion models ──────────────────────────
  // One slug per tier the utility callers ask for: titles and branch names run
  // on haiku, theme generation on sonnet. Blank ⇒ `~anthropic/claude-<tier>-
  // latest`, OpenRouter's own server-resolved aliases, so the cheap tier stays
  // cheap without anyone maintaining a version number here. Naming matches the
  // `claudeCodeOpenRouter*Model` convention above.

  /** Model for haiku-tier utility completions (chat titles, branch names). */
  openRouterUtilityHaikuModel?: string;

  /** Model for sonnet-tier utility completions (theme generation). */
  openRouterUtilitySonnetModel?: string;

  /** Model for opus-tier utility completions. No caller asks for this tier today. */
  openRouterUtilityOpusModel?: string;

  /**
   * Model for composer voice input (`POST /api/voice/transcribe`), billed to
   * {@link openRouterApiKey}. Either a dedicated speech-to-text slug (served by
   * OpenRouter's `/audio/transcriptions`) or an audio-input chat model (sent a
   * strict verbatim-transcription prompt). Blank ⇒ `DEFAULT_VOICE_MODEL` from
   * `shared/types/voice.ts`.
   */
  openRouterVoiceModel?: string;

  /**
   * Model for message read-aloud (`POST /api/voice/speech`), billed to
   * {@link openRouterApiKey}. An OpenRouter speech slug served by
   * `/audio/speech`; it must be able to answer mp3. Blank ⇒
   * `DEFAULT_READ_ALOUD_MODEL` from `shared/types/readAloud.ts`.
   */
  openRouterTtsModel?: string;

  /**
   * Voice for read aloud, sent verbatim as `voice`. Voices are model-specific,
   * so Settings clears this when the model changes. Blank ⇒ the model's default:
   * `DEFAULT_READ_ALOUD_VOICE` for the default model, else the model's first
   * listed voice, else no `voice` at all (provider default).
   */
  openRouterTtsVoice?: string;

  /**
   * Extra JSON merged into the OpenRouter chat-completions requests Callboard
   * makes itself with this credential: utility completions (titles, branch
   * names, themes) and voice input on an audio-input chat model. Not the
   * `/audio/*` endpoints. Keyed by model slug or `"*"`; see
   * `shared/types/openRouterRequestParams.ts`.
   */
  openRouterRequestParams?: OpenRouterRequestParams;

  /**
   * @deprecated Superseded by the cross-harness {@link modelAliases} registry.
   * Retained for backward compatibility: on load, each `{name → slug}` entry is
   * folded into the `openrouter` target of a matching {@link ModelAlias} (see
   * migrateModelAliases). Still accepted on write and merged in, but new code
   * should read/write `modelAliases`.
   *
   * User-defined model aliases — maps a custom name (e.g. "low coder") to a
   * real OpenRouter model slug (e.g. "deepseek/deepseek-chat").
   */
  openRouterModelAliases?: Record<string, string>;

  /**
   * Cross-harness model aliases. One named alias resolves to a different
   * concrete model per provider — an Anthropic alias/ID for claude-code, an OR
   * slug for openrouter, a Codex slug for codex — so `model: "planner"` works on
   * any harness. Accepted anywhere a model is configured (new chats, per-chat
   * overrides, provider defaults, cron/trigger actions, job steps, MCP tools)
   * and resolved to the per-provider target when the session starts. Lookup is
   * case-insensitive; an alias shadows a real model id of the same name. Targets
   * must be real model ids, never other aliases (one-hop, cycle-free). See
   * {@link ModelAlias} and resolveModelAlias.
   */
  modelAliases?: ModelAlias[];

  // ── Codex (alternative provider, subscription-auth) ───────────────
  // Populated when the user enables the OpenAI Codex provider in
  // Settings → API. Codex wraps the `codex` Rust CLI via @openai/codex-sdk
  // and authenticates either against a ChatGPT subscription (the primary
  // path on a personal machine — credentials live in $CODEX_HOME/auth.json,
  // written by `codex login --device-auth`) or a raw OpenAI API key.

  /**
   * Codex auth mode. "subscription" (default) uses ChatGPT-login credentials
   * stored in $CODEX_HOME/auth.json — no key needed. "api-key" uses
   * codexApiKey / codexBaseUrl instead.
   */
  codexAuthMode?: "subscription" | "api-key";

  /** OPENAI_API_KEY — only used when codexAuthMode === "api-key". */
  codexApiKey?: string;

  /** OPENAI_BASE_URL — override the OpenAI API endpoint, api-key mode only. */
  codexBaseUrl?: string;

  /** Default Codex model for new chats, e.g. "gpt-5.5". */
  codexModel?: string;

  /**
   * CODEX_HOME — directory where the Codex CLI stores auth.json and the
   * sessions/ rollout tree. Defaults to ~/.codex when unset. Always injected
   * into the SDK subprocess env so callboard controls the auth/session location.
   */
  codexHome?: string;

  /**
   * Absolute path to a `codex` binary to run instead of the one bundled with
   * `@openai/codex-sdk` (→ the SDK's `CodexOptions.codexPathOverride`).
   *
   * The SDK has always accepted this; Callboard never passed it, so every chat
   * ran the platform binary nested inside Callboard's own `node_modules`. That
   * copy is fine — it just never reaches the user's `PATH`, which is why
   * Settings → API offers `npm i -g @openai/codex` so `codex login` exists as a
   * command. With this field set, that same global install also becomes the
   * binary chats run, and the status card says which of the two is in effect.
   *
   * Checked before use, exactly like {@link pathToClaudeCodeExecutable}: a
   * missing, non-file or non-executable path is rejected, logged, reported on
   * the card, and chats fall back to the bundled binary. Unlike the Claude Code
   * field there is **no PATH lookup** behind it — an override or the bundled
   * copy, nothing else. Probing `PATH` here would silently change which binary
   * ran for everyone who followed the login recipe, which that recipe explicitly
   * promises it will not do.
   *
   * Only the executable path moves. `CODEX_HOME`, auth and config still come
   * from {@link codexHome} and the rest of this block, so an overridden binary
   * reads the same credentials the bundled one did.
   *
   * One thing that does change, and it is the SDK's behaviour rather than
   * Callboard's: when handed a `codexPathOverride` the SDK stops prepending its
   * own bundled helper directories to the child's `PATH` (verified against
   * `@openai/codex-sdk`'s exec layer, which sets `pathDirs` to `[]` on this
   * branch). Those directories carry the `rg` and `bwrap` that ship beside the
   * bundled binary. A real global install brings its own — which is why the SDK
   * does this — but a bare binary copied out of a tarball may not, and the
   * symptom would be a sandbox or search feature failing inside chats rather
   * than anything Callboard can see. Stated in the UI for that reason.
   */
  codexPathOverride?: string;

  /** Codex sandbox mode, mapped onto the CLI's `--sandbox` flag. */
  codexSandboxMode?: "read-only" | "workspace-write" | "danger-full-access";

  /**
   * When Claude Code chats may run the executable configuration a folder brings
   * with it: the hooks and `statusLine` in its `.claude/settings.json` and
   * `settings.local.json`, the credential helpers there (`apiKeyHelper` and the
   * like), and the stdio servers in `.mcp.json`.
   *
   * Whatever the mode, a chat whose Code execution is not Allow never runs them.
   * With Allow:
   * - `"trusted"` (the default, also what an absent value means): only in a
   *   folder the operator has trusted (`backend/src/services/repo-config-trust.ts`).
   * - `"always"`: in every folder, the behaviour before this setting existed.
   * - `"never"`: in no folder.
   *
   * Withholding them also turns off the operator's own `~/.claude` hooks for
   * that session: Claude Code's only switch for settings hooks covers every tier.
   */
  claudeProjectHooks?: "trusted" | "always" | "never";

  // ── Codex → OpenRouter endpoint routing ───────────────────────────
  // Run the NATIVE Codex harness against OpenRouter via a custom config.toml
  // model provider (wire_api="responses"). Takes precedence over codexAuthMode.

  /**
   * When true, route the native Codex harness through OpenRouter. Injects a
   * `[model_providers.openrouter]` block (base_url https://openrouter.ai/api/v1,
   * wire_api "responses") into the Codex config and exposes codexOpenRouterApiKey
   * as OPENROUTER_API_KEY. Overrides codexBaseUrl/codexApiKey. codexModel then
   * holds an OpenRouter slug. Non-OpenAI models may not support the Responses wire API.
   */
  codexUseOpenRouter?: boolean;

  /** Dedicated OpenRouter API key for Codex-via-OpenRouter (→ OPENROUTER_API_KEY). */
  codexOpenRouterApiKey?: string;

  /**
   * Override the OpenRouter endpoint used when {@link codexUseOpenRouter} is on
   * (→ the injected `[model_providers.openrouter]` block's `base_url`).
   * Blank/unset ⇒ the default `https://openrouter.ai/api/v1`, or — when the
   * routing is credentialed by an ambient OpenRouter setup rather than
   * {@link codexOpenRouterApiKey} — that setup's own endpoint, left untouched.
   * Lets users target OpenRouter's regional endpoints (US/EU) without a code change. Must include
   * the OpenAI-compatible `/api/v1` path — note this differs from
   * {@link claudeCodeOpenRouterBaseUrl}, which takes the bare `/api` Anthropic
   * gateway path.
   */
  codexOpenRouterBaseUrl?: string;

  /**
   * Default model for new Codex chats while {@link codexUseOpenRouter} is on.
   * Separate from {@link codexModel} for the same reason the Claude Code pair is
   * split: native Codex wants a bare CLI slug ("gpt-5.5") and the routed harness
   * wants an OpenRouter slug ("openai/gpt-5.5-codex"), so sharing one field made
   * toggling lossy. Blank ⇒ the harness's own default.
   */
  codexOpenRouterModel?: string;

  /**
   * "Route subscription through OpenRouter" for Codex — keep the ChatGPT login
   * (`$CODEX_HOME/auth.json`, so `requires_openai_auth`) and send its requests
   * via OpenRouter, authenticated with the account-wide {@link openRouterApiKey}
   * as an `x-api-key` header. Native model fields ({@link codexModel}) apply.
   *
   * Only in effect in subscription auth mode, with {@link codexUseOpenRouter}
   * off and {@link openRouterApiKey} set.
   *
   * **Experimental:** as of 2026-11 OpenRouter forwards these requests but
   * OpenAI answers 403, so routed Codex chats fail.
   */
  codexSubscriptionViaOpenRouter?: boolean;

  // ── pi ─────────────────────────────────────────────────────────────
  // Settings → API. pi embeds its agent runtime **in the backend
  // process**, so there is no binary to configure and no login: credentials are
  // config fields handed to the runtime per session and never written to the
  // user's own `~/.pi/agent/auth.json`.

  /**
   * Which pi provider backs new pi chats — `"openrouter"`, `"anthropic"`,
   * `"google"`, `"openai"`, …
   *
   * Blank defaults to `"openrouter"`: pi is the agent underneath OpenRouter's
   * Ori, and its bundled catalog carries 307 OpenRouter models offline. The full
   * list is served by `GET /api/pi/providers`, read from the installed package
   * rather than from a table here — a hardcoded list would drift on every bump.
   */
  piProviderId?: string;

  /** Default model id for new pi chats. Blank ⇒ pi's own default. */
  piModel?: string;

  /**
   * API key for {@link piProviderId}.
   *
   * Injected into the session's `ModelRuntime` at run time, never persisted to
   * pi's auth file. Blank means pi falls back to its own environment lookup
   * (`OPENROUTER_API_KEY`, …) — and note the explicit key **wins** over the
   * environment when both are present, so a shell variable cannot silently take
   * over a chat configured with a different key.
   */
  piApiKey?: string;

  /**
   * Base URL override, for an OpenAI-compatible or self-hosted endpoint.
   *
   * There is deliberately no `piUseOpenRouter` toggle: OpenRouter
   * is a first-class value of {@link piProviderId}, not a mode.
   */
  piBaseUrl?: string;

  /**
   * Send pi's requests with no prompt-cache directives (`cacheRetention:
   * "none"`). Unset ⇒ pi's Default profile follows {@link disablePromptCaching},
   * which used to govern both harnesses. Named pi profiles always store their
   * own value.
   */
  piDisablePromptCaching?: boolean;

  /**
   * Extra JSON merged into pi's request bodies when the session's model is on
   * the `openrouter` provider (whatever {@link piBaseUrl} is), through pi's
   * `before_provider_request` hook. Keyed by model slug or `"*"`, matched
   * against each request's own model; see
   * `shared/types/openRouterRequestParams.ts`.
   */
  piOpenRouterRequestParams?: OpenRouterRequestParams;

  // No `piThinkingLevel` here, despite the plan listing one. Reasoning effort is
  // per-chat for every harness — it rides on `ProviderRunConfig.effort` and is
  // persisted to chat metadata by `routes/stream.ts` — and no other provider
  // keeps a settings-level default. Adding one only for pi would ship a field
  // nothing reads.

  // ── Chat list behaviour ───────────────────────────────────────────

  /**
   * Clear a chat's pin when the card it belongs to is archived. Absent or
   * `true` ⇒ yes.
   *
   * Default-on rather than default-off because the two states it reconciles
   * contradict each other in the one place both are visible. A pin lifts a chat
   * out of the sidebar list into the Pinned section at the very top; archiving
   * dims that chat, or removes it from the list entirely. Left alone, archiving
   * the work a pinned chat belongs to leaves the pinned row exactly where it
   * was — the most prominent seat in the sidebar, now greyed out, and the one
   * row the archive gesture visibly failed to clear.
   *
   * Worth knowing when reading the above: with the sidebar's default filters
   * this changes nothing *immediately*. `cardLifecycle=unarchived` drops every
   * chat on an archived card, pinned ones included — the pinned append
   * re-applies the scope (see `appendableRow` in routes/chats.ts) — so the rows
   * leave the list either way. What the setting decides is the state they are
   * found in later: with the sidebar's Archived toggle on, during a search, or
   * after the card is reopened.
   *
   * Enforced server-side in `patchCardFields`, the single write that flips a
   * card's lifecycle, so the sidebar, bulk archive and any future MCP
   * lifecycle setter all obey it. It fires on the *transition* into archived
   * (closed or hidden) and in that direction only: unarchiving does not restore
   * the pins, because the pin is a cleared boolean and not a remembered one.
   * The full argument, including why `hidden` counts as archiving, is in
   * `backend/src/services/card-archive-unpin.ts`.
   *
   * Like {@link allowEngineInstalls}, this is written only on an explicit
   * boolean — a non-boolean value leaves the stored setting untouched rather
   * than clearing it, because clearing it means reverting to the default-on
   * behaviour the user turned off. See `routes/agent-settings.ts`.
   */
  unpinChatsOnArchive?: boolean;

  // ── Favorites (New Chat launchpad) ────────────────────────────────
  // Which custom skills and job definitions get a seat on the new-chat
  // welcome screen. Both are ordered lists of ids, and the order is the
  // display order — so this is also where a future drag-to-reorder lands
  // without a schema change.
  //
  // Stored here, server-side, rather than in the browser alongside the New
  // Chat panel's other preferences, for two reasons. The things being
  // favorited are server-owned (`~/.callboard/custom-skills/`, job
  // definitions), so a browser-local list would be a set of references into
  // state it cannot see; and Callboard is routinely reached from more than one
  // device through remote access, where a per-browser list would silently
  // start empty on the phone.
  //
  // Entries are NOT validated against the live skill/job lists on write. A
  // favorite naming something that no longer exists is normal — rename a skill
  // and the stale entry outlives it — so readers filter against the live list
  // and render what resolves. Pruning here instead would make a transient read
  // failure (a job file briefly unreadable) permanently destroy the favorite.

  /** Custom skill names, in display order. Invoked as `callboard:<name>`. */
  favoriteSkills?: string[];

  /** Job definition ids, in display order. */
  favoriteJobs?: string[];

  /**
   * Sidebar folder names the user starred in "Move to folder". A starred
   * folder sorts first there and stays offered even when no chat names it —
   * otherwise a folder exists only because a chat does (see
   * `shared/types/sidebarFolder.ts`). Matched case-insensitively, by
   * `sameSidebarFolder`; written only through the `folders` side of
   * `PATCH /api/agent-settings/favorites`.
   */
  starredSidebarFolders?: string[];

  // ── Session completion callbacks ("phone home") loop-safety ───────
  // Bounds on the onComplete feature (start_chat_session, continue_chat), which
  // automatically re-invokes a parent chat when the session it is waiting on
  // finishes.

  /**
   * Max callback-chain depth. A re-invoked parent that spawns another
   * onComplete child increments depth; once a new child would exceed this, it
   * still runs but does not register a callback. Guards against runaway
   * parent↔child recursion. Default: 10.
   */
  maxCallbackChainDepth?: number;

  /**
   * Max number of outstanding (undelivered) completion callbacks across the
   * whole instance. New onComplete registrations beyond this are skipped (the
   * session still starts / the message is still sent). Caps fan-out breadth.
   * Default: 25.
   */
  maxPendingCallbacks?: number;

  // ── Interrupted chats ─────────────────────────────────────────────
  // A Callboard restart, crash or power loss cuts off every chat run that was
  // going. At boot those chats are flagged for the user to Continue or
  // Dismiss (services/interrupted-runs.ts); these settings let the daemon
  // continue them on its own instead.

  /**
   * Continue chats a restart cut off, automatically, shortly after startup.
   * Each run is auto-continued at most once, so a crash loop cannot keep
   * restarting it. Absent ⇒ off.
   */
  autoContinueInterruptedChats?: boolean;

  /**
   * Only auto-continue chats cut off within this many hours; older ones wait
   * for the user. 0 ⇒ never. Absent ⇒ {@link DEFAULT_AUTO_CONTINUE_MAX_AGE_HOURS}.
   */
  autoContinueInterruptedMaxAgeHours?: number;

  // ── API configuration profiles ────────────────────────────────────
  // Named alternatives to a provider's API fields (endpoint, credentials,
  // prompt caching, default models), chosen per chat. The provider fields above
  // stay where they are and are that provider's implicit **Default** profile,
  // so a user with no profiles has nothing here at all. See
  // plans/api-config-profiles.md and backend/src/services/effective-settings.ts.

  /** Named profiles per provider, in creation order. Absent/empty ⇒ only Default. */
  apiProfiles?: ApiProfiles;

  /**
   * The profile a chat on each provider uses when it names none, and what
   * background work (status cards, catalogs, theme generation) runs with.
   * Absent or {@link DEFAULT_API_PROFILE_ID} ⇒ Default. Written only through
   * the profile routes.
   */
  activeApiProfiles?: Partial<Record<ApiProfileProvider, string>>;

  /** Display names for each provider's Default profile. Blank ⇒ "Default". */
  defaultApiProfileLabels?: Partial<Record<ApiProfileProvider, string>>;
}

/** Default for {@link AgentSettings.autoContinueInterruptedMaxAgeHours}. */
export const DEFAULT_AUTO_CONTINUE_MAX_AGE_HOURS = 6;

/**
 * The {@link AgentSettings} fields that hold a credential. `GET /api/agent-settings`
 * returns each one masked (see {@link maskSecret}) to every caller, and
 * `PUT /api/agent-settings` reads a masked value sent back as "keep what is
 * stored". A new credential field must be added here, or it goes out raw.
 */
export const SECRET_SETTING_FIELDS = [
  "apiKey",
  "authToken",
  "claudeCodeOpenRouterApiKey",
  "openRouterApiKey",
  "codexApiKey",
  "codexOpenRouterApiKey",
  "piApiKey",
] as const satisfies readonly (keyof AgentSettings)[];

export type SecretSettingField = (typeof SECRET_SETTING_FIELDS)[number];

export const SECRET_MASK_PREFIX = "••••";

/**
 * `••••` plus the last four characters — the same shape devboard shows — so a
 * user can tell which key is saved without the response carrying it. Values
 * shorter than 12 characters show the prefix alone: four characters of an
 * eight-character secret is half of it.
 */
export function maskSecret(value: string): string {
  return SECRET_MASK_PREFIX + (value.length >= 12 ? value.slice(-4) : "");
}

/**
 * Whether a value contains the mask character anywhere. No real credential
 * does, so such a value is a mask or what is left of one — backspaced into,
 * typed onto, or padded with a space — and must never be stored as the key.
 * The PUT keeps the stored secret only for the exact mask of it, and refuses
 * every other value this matches.
 */
export function isMaskedSecret(value: string): boolean {
  return value.includes("•");
}

export interface KeyAliasInfo {
  /** Directory name under keys/callers/ */
  alias: string;
  /** Whether signing.pub.pem exists in the alias directory */
  hasSigningPub: boolean;
  /** Whether exchange.pub.pem exists in the alias directory */
  hasExchangePub: boolean;
}

/** An agent bound to an enrolled caller (the minimal identity the UI shows). */
export interface EnrolledCallerAgent {
  alias: string;
  name: string;
  emoji?: string;
  /**
   * Mirrors `AgentConfig.enabled` — absent means enabled, matching that field.
   * A disabled agent runs no sessions at all, so a caller reachable only
   * through one is a credential nothing can actually use.
   */
  enabled?: boolean;
}

/**
 * An enrolled drawlatch caller credential stored on this callboard, enriched
 * with the agents that use it and the fingerprint that identifies the keypair.
 * Surfaced in the Proxy Settings "Enrolled callers" management panel.
 */
export interface EnrolledCaller {
  /** Caller alias (directory name under keys/callers/). */
  alias: string;
  /** Proxy mode whose key store this caller lives in. */
  mode: "local" | "remote";
  /**
   * Fingerprint of the caller keypair, recomputed from the stored public keys.
   * Identifies which credential an alias holds (e.g. to tell stale callers from
   * different callboards apart). Null if the public keys can't be read/parsed.
   */
  fingerprint: string | null;
  /** Agents currently bound to this caller in this mode. */
  agents: EnrolledCallerAgent[];
  /** False when one or more agents reference it — deletion is blocked. */
  canDelete: boolean;
  /**
   * True when this caller is the default for regular (non-agent) sessions in
   * this mode. At most one caller per mode is the default; when none is, regular
   * sessions have no drawlatch/MCP-proxy access.
   */
  isDefault: boolean;
}

// ── API configuration profiles ──────────────────────────────────────

/** The providers that have API profiles: the three harnesses, and the account-wide OpenRouter credential. */
export const API_PROFILE_PROVIDERS = ["claude-code", "codex", "pi", "openrouter"] as const;
export type ApiProfileProvider = (typeof API_PROFILE_PROVIDERS)[number];

/** The harness providers, whose profiles can link an OpenRouter profile. */
export type HarnessApiProfileProvider = Exclude<ApiProfileProvider, "openrouter">;

/** The reserved id of each provider's Default profile: the top-level settings fields. */
export const DEFAULT_API_PROFILE_ID = "default";

/**
 * The fields a profile of each provider holds. A profile holds all of them: a
 * field it leaves unset is unset for its chats, never filled in from Default.
 *
 * Deliberately left out, and global for every profile (see
 * plans/api-config-profiles.md §1): the binary paths (`pathToClaudeCodeExecutable`,
 * `codexPathOverride`), which describe the machine; `codexHome`, because session
 * discovery and resume read one Codex home; and the security caps
 * `codexSandboxMode` and `claudeProjectHooks`, which a profile must not loosen.
 */
export const API_PROFILE_FIELDS = {
  "claude-code": [
    "apiBaseUrl",
    "apiKey",
    "authToken",
    "model",
    "defaultOpusModel",
    "defaultSonnetModel",
    "defaultHaikuModel",
    "subagentModel",
    "disablePromptCaching",
    "claudeCodeUseOpenRouter",
    "claudeCodeOpenRouterApiKey",
    "claudeCodeOpenRouterBaseUrl",
    "claudeCodeOpenRouterModel",
    "claudeCodeOpenRouterOpusModel",
    "claudeCodeOpenRouterSonnetModel",
    "claudeCodeOpenRouterHaikuModel",
    "claudeCodeOpenRouterSubagentModel",
    "claudeCodeSubscriptionViaOpenRouter",
    "claudeCodeOpenRouterRequestParams",
  ],
  codex: [
    "codexAuthMode",
    "codexApiKey",
    "codexBaseUrl",
    "codexModel",
    "codexUseOpenRouter",
    "codexOpenRouterApiKey",
    "codexOpenRouterBaseUrl",
    "codexOpenRouterModel",
    "codexSubscriptionViaOpenRouter",
  ],
  pi: ["piProviderId", "piModel", "piApiKey", "piBaseUrl", "piDisablePromptCaching", "piOpenRouterRequestParams"],
  openrouter: [
    "openRouterApiKey",
    "openRouterBaseUrl",
    "openRouterUtilityCompletions",
    "openRouterUtilityHaikuModel",
    "openRouterUtilitySonnetModel",
    "openRouterUtilityOpusModel",
    "openRouterVoiceModel",
    "openRouterTtsModel",
    "openRouterTtsVoice",
    "openRouterRequestParams",
  ],
} as const satisfies Record<ApiProfileProvider, readonly (keyof AgentSettings)[]>;

export type ApiProfileField<P extends ApiProfileProvider = ApiProfileProvider> = (typeof API_PROFILE_FIELDS)[P][number];

/**
 * Every settings field that is NOT a profile field: global for every chat. With
 * {@link API_PROFILE_FIELDS} this accounts for every key of {@link AgentSettings}
 * — the check below fails to compile when a new field is in neither list, so
 * adding a field means deciding whether it can differ per chat.
 */
export const GLOBAL_SETTING_FIELDS = [
  "mcpConfigDir",
  "localMcpConfigDir",
  "remoteMcpConfigDir",
  "proxyMode",
  "defaultCallerLocal",
  "defaultCallerRemote",
  "remoteServerUrl",
  "tunnelEnabled",
  "remoteAccessIpAllowlist",
  "allowEngineInstalls",
  "pathToClaudeCodeExecutable",
  "openRouterModelAliases",
  "modelAliases",
  "codexHome",
  "codexPathOverride",
  "codexSandboxMode",
  "claudeProjectHooks",
  "unpinChatsOnArchive",
  "favoriteSkills",
  "favoriteJobs",
  "starredSidebarFolders",
  "maxCallbackChainDepth",
  "maxPendingCallbacks",
  "autoContinueInterruptedChats",
  "autoContinueInterruptedMaxAgeHours",
  "apiProfiles",
  "activeApiProfiles",
  "defaultApiProfileLabels",
] as const satisfies readonly (keyof AgentSettings)[];

type UnclassifiedSettingField = Exclude<keyof AgentSettings, ApiProfileField | (typeof GLOBAL_SETTING_FIELDS)[number]>;
/** Compile-time: every AgentSettings field is a profile field or a global one. The error names the field that is neither. */
export const SETTING_FIELDS_CLASSIFIED: [UnclassifiedSettingField] extends [never] ? true : UnclassifiedSettingField = true;

/**
 * Which OpenRouter credential a chat on a named harness profile uses — for
 * "subscription via OpenRouter", its utility completions (title, branch name,
 * review) and its voice input and read aloud:
 * - `"none"` (also what an absent value means): no OpenRouter credential at
 *   all. Those calls run on the chat's own harness profile, and subscription
 *   routing, voice and read aloud are unavailable in its chats.
 * - `"active"`: whichever OpenRouter profile is active.
 * - `"default"`: the OpenRouter Default profile.
 * - an OpenRouter profile id. A deleted one reads as `"none"`.
 *
 * Default harness profiles have no link: they use the active OpenRouter
 * profile, which is what every chat did before profiles.
 */
export type OpenRouterProfileLink = "none" | "active" | typeof DEFAULT_API_PROFILE_ID | (string & {});
export const OPENROUTER_LINK_NONE = "none";
export const OPENROUTER_LINK_ACTIVE = "active";

export interface ApiProfile<P extends ApiProfileProvider = ApiProfileProvider> {
  /** Opaque and immutable (`prof_…`). Never {@link DEFAULT_API_PROFILE_ID}. */
  id: string;
  /** Unique per provider, compared case-insensitively. */
  name: string;
  fields: Partial<Pick<AgentSettings, ApiProfileField<P>>>;
  /** Harness profiles only. See {@link OpenRouterProfileLink}. */
  openRouterProfileId?: OpenRouterProfileLink;
  /**
   * Harness profiles only. Whether a chat's agent may move content off this
   * profile on its own (MCP and agent tools: child chats, agent sessions, job
   * steps, saved automations). Absent ⇒ `"contained"`. See
   * {@link ApiProfileContentPolicy}.
   */
  contentPolicy?: ApiProfileContentPolicy;
  /**
   * Harness profiles only. With `contentPolicy: "contained"`: the other
   * profiles (any engine) an agent may still hand this profile's content to.
   * The profile itself is always allowed.
   */
  allowedHandoffProfiles?: ApiProfileRef[];
  createdAt: string;
  updatedAt: string;
}

/**
 * What an agent on a chat may do with that chat's content, by itself:
 * - `"contained"` (every new named profile): a session, job step or saved
 *   automation an MCP or agent tool starts from the chat runs on this same
 *   profile or one in `allowedHandoffProfiles`; naming any other is refused
 *   (`api_profile_contained`). Moving content elsewhere stays a user action
 *   (switch the chat, fork it, start a new chat). This guards against
 *   accidents and prompt-injection steering, not a determined agent: Bash,
 *   curl, proxy tools and notifications can still send content out.
 * - `"open"`: any profile may be named explicitly. Default is always open.
 */
export type ApiProfileContentPolicy = "contained" | "open";

/** One profile of one engine: what `allowedHandoffProfiles` lists. `id` may be {@link DEFAULT_API_PROFILE_ID}. */
export interface ApiProfileRef {
  provider: HarnessApiProfileProvider;
  id: string;
}

export type ApiProfiles = { [P in ApiProfileProvider]?: ApiProfile<P>[] };

/** One profile as the secret-free listing (`GET /api/agent-settings/profiles`) shows it. */
export interface ApiProfileSummary {
  id: string;
  name: string;
  /** Harness profiles only. */
  openRouterProfileId?: OpenRouterProfileLink;
  /** Harness profiles only: the profile's content policy (Default is always `"open"`). */
  contentPolicy?: ApiProfileContentPolicy;
  /** Harness profiles only, with `"contained"`: the profiles its content may be handed to. */
  allowedHandoffProfiles?: ApiProfileRef[];
  /**
   * Harness profiles, from `/api/agent-settings/profiles` only: whether chats on
   * this profile run on OpenRouter models, so a picker offers OpenRouter's list
   * rather than the engine's own. Absent on an older daemon.
   */
  usesOpenRouter?: boolean;
  /** pi profiles, likewise: the pi provider the profile runs on. */
  piProviderId?: string;
}

/** `GET /api/agent-settings/profiles`: what the new-chat picker and `list_api_profiles` read. No secrets. */
export interface ApiProfilesListing {
  /** Per provider, Default first (id {@link DEFAULT_API_PROFILE_ID}), then the named profiles. */
  profiles: Record<ApiProfileProvider, ApiProfileSummary[]>;
  /** The active profile id per provider ({@link DEFAULT_API_PROFILE_ID} when none is set). */
  active: Record<ApiProfileProvider, string>;
}

/** The display name of a provider's Default profile. */
export function defaultApiProfileLabel(settings: Pick<AgentSettings, "defaultApiProfileLabels">, provider: ApiProfileProvider): string {
  return settings.defaultApiProfileLabels?.[provider]?.trim() || "Default";
}

/** The profile provider a chat's harness uses, or `undefined` for one without profiles (`mock`). */
export function apiProfileProviderForHarness(provider: string | undefined): HarnessApiProfileProvider | undefined {
  if (provider === undefined || provider === "claude-code") return "claude-code";
  if (provider === "codex" || provider === "pi") return provider;
  return undefined;
}

/** The secret fields a profile of `provider` holds. */
export function apiProfileSecretFields(provider: ApiProfileProvider): SecretSettingField[] {
  return (SECRET_SETTING_FIELDS as readonly SecretSettingField[]).filter((field) => (API_PROFILE_FIELDS[provider] as readonly string[]).includes(field));
}

/**
 * `GET /api/agent-settings`: the stored settings (secrets masked), plus how the
 * settings file read. Response-only: `settingsFile` is never stored, and
 * `PUT` ignores it.
 */
export interface AgentSettingsResponse extends AgentSettings {
  /**
   * `unreadable`: the file exists but could not be read (unparseable,
   * permission denied, a dangling symlink). The other fields are then defaults,
   * not the stored values, and every save is refused (503 `SETTINGS_UNREADABLE`)
   * until the file is fixed, since saving would replace it with defaults. The
   * exception is a symlink whose target does not exist (`danglingLink`):
   * nothing is stored yet, and a deliberate save from Settings → API (`PUT`)
   * creates the target. Every other write (favorites, the default caller, the
   * model-alias tool) refuses there too.
   * Absent from daemons that predate it.
   */
  settingsFile?: { state: "absent" | "ok" | "unreadable"; error?: string; danglingLink?: boolean };
}
