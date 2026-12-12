import type { CodexSandboxWorkspaceWrite, CodexUiAliasPresence } from "../../../services/codex-execution-route.js";
import { CODEX_PROFILE_NAME, recordUnprotectedCodexChat } from "../../../services/codex-sandbox-probe.js";
import { pinsFor, planSwapSafeWritables } from "./writableLocations.js";
import { CALLBOARD_UI_NAMESPACE, CALLBOARD_UI_SERVER, CALLBOARD_UI_TOOLS } from "shared/types/callboard-ui-tools.js";
/**
 * Options translation: Claude-SDK-shaped {@link AgentQueryRequest.options} →
 * Codex `@openai/codex-sdk` construction inputs ({@link CodexOptions} +
 * {@link ThreadOptions} + the resume thread id).
 *
 * `claude.ts:sendMessage` builds one loose `Record<string, unknown>` every
 * provider consumes. The Codex adapter reads the same shape — the fields with a
 * Codex equivalent map across (`cwd` → `workingDirectory` + `skipGitRepoCheck`,
 * `systemPrompt` → a temp `model_instructions_file`, `model`, `resume` →
 * `resumeThread`), DefaultPermissions decide the sandbox tier, approval
 * policy, network, web search and the shell feature flags (see
 * {@link resolveCodexPolicy}), and Codex-specific
 * settings ride in via the `codex` sub-object ({@link CodexOptionsExtras}) that
 * claude.ts populates for Codex chats (auth mode, api key/base url, model,
 * explicit sandbox override, permissions).
 *
 * **Subscription vs api-key construction.** Default (subscription) mode passes
 * **no `apiKey`** so the Codex CLI falls back to `$CODEX_HOME/auth.json` (the
 * stored ChatGPT login). api-key mode passes the key via `CodexOptions.apiKey`
 * (the SDK turns it into `CODEX_API_KEY`, not `OPENAI_API_KEY` — spike §2.2) and
 * the optional base url via `CodexOptions.baseUrl`. Either way the full process
 * environment (carrying `CODEX_HOME`, injected by `getApiEnvOverrides`) is
 * forwarded as a COMPLETE env so the CLI locates `auth.json`/`sessions/` — see
 * {@link buildCodexEnv} for why a complete env is required, not a partial one.
 *
 * The `prompt` is NOT read here — the port carries it on `AgentQueryRequest` and
 * {@link CodexAgentQuery} drains it lazily. `sessionId` likewise: a `resume`
 * value selects `resumeThread`, its absence a fresh `startThread`.
 *
 * @see plans/codex-adapter-job.md (Step 5 options-perms)
 * @see plans/codex-spike-findings.md (§2 option→flag mapping, §2.3 env)
 */
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { CodexOptions, ModelReasoningEffort, SandboxMode, ThreadOptions } from "@openai/codex-sdk";
import type { DefaultPermissions, EffortLevel } from "shared/types/index.js";
import { codexAllowsUnconfinedTools, codexUnconfinedToolsBlocker, resolveCodexPolicy, type CodexPolicy } from "./permissionAdapter.js";
import { CODEX_TOOL_IDENTITY_NOTE, isCodexToolServerHandle, type CodexMcpServerConfig, type CodexToolServerHandle } from "./toolAdapter.js";
import { OPENROUTER_CODEX_BASE_URL } from "../../../services/agent-settings.js";
import { createLogger } from "../../../utils/logger.js";

const log = createLogger("codex-adapter");

/**
 * Provider id for "subscription via OpenRouter". Deliberately NOT
 * `"openrouter"`: the CLI merges inline-table overrides recursively (see the
 * `configOverrides` note below), so a user whose own config.toml defines
 * `[model_providers.openrouter]` with an `env_key` would have that key merged
 * into our block — and it would replace the ChatGPT bearer with the OpenRouter
 * key, silently turning this into the other OpenRouter mode.
 */
export const CODEX_OPENROUTER_SUBSCRIPTION_PROVIDER = "openrouter_subscription";

/**
 * Sub-object on the options Record carrying Codex-specific configuration. Set
 * by claude.ts when routing a call to the Codex adapter (the wiring that
 * populates it lands in the wire-e2e slice — read defensively here). Mirrors the
 * `openRouter` extras pattern.
 */
export interface CodexOptionsExtras {
  /** Verified native CLI capability and its existing direct-only list; absent = legacy route. */
  directUiNamespaces?: string[];
  /** Required config/read proof; a namespace list alone never authorizes a split. */
  directUiPolicy?: "unconfigured";
  /** Effective reserved-name presence, also required for unsplit/alternate routes. */
  uiAliasPresence?: CodexUiAliasPresence;
  /** Preserve the boolean shorthand when adding a nested code_mode setting. */
  directUiCodeModeEnabled?: boolean;
  /** Subscription (ChatGPT login) vs raw API key. Default subscription — no key passed. */
  authMode?: "subscription" | "api-key";
  /**
   * A user-supplied `codex` binary to run instead of the bundled one
   * (→ `CodexOptions.codexPathOverride`).
   *
   * Resolved by `getCodexExecutablePath()` in `agent-settings.ts` **before** it
   * reaches here, so this field only ever carries a path that was `stat`ed and
   * found executable. A rejected override arrives as `undefined` and the SDK
   * resolves its own bundled binary, exactly as it did before this field
   * existed — see the setting's doc-comment for why a broken path degrades
   * rather than failing every chat.
   *
   * Nothing else about the run changes: the SDK's exec layer substitutes the
   * executable and keeps every flag, and `CODEX_HOME` still rides in via
   * {@link ClaudeShapedOptions.env}, so an overridden binary reads the same
   * `auth.json` and writes to the same sessions tree.
   */
  pathOverride?: string;
  /** OPENAI/Codex API key — only consumed in api-key mode (→ CodexOptions.apiKey → CODEX_API_KEY). */
  apiKey?: string;
  /** Base URL override — api-key mode only (→ CodexOptions.baseUrl → --config openai_base_url). */
  baseUrl?: string;
  /**
   * Route the native Codex harness through OpenRouter. When true, a custom
   * `[model_providers.openrouter]` block (base_url https://openrouter.ai/api/v1,
   * wire_api "responses") is injected into the Codex config and `model_provider`
   * is set to "openrouter". Takes precedence over {@link authMode}; the key rides
   * in via OPENROUTER_API_KEY (the block's env_key), set by getApiEnvOverrides.
   */
  useOpenRouter?: boolean;
  /**
   * Endpoint override for {@link useOpenRouter} mode — becomes the injected
   * `[model_providers.openrouter]` block's `base_url`. Omitted/blank ⇒
   * {@link OPENROUTER_CODEX_BASE_URL}. Distinct from {@link baseUrl}, which only
   * applies in api-key mode.
   */
  openRouterBaseUrl?: string;
  /**
   * Keep the ChatGPT login but send it via OpenRouter. Injects the
   * {@link CODEX_OPENROUTER_SUBSCRIPTION_PROVIDER} block: `requires_openai_auth`
   * (the login's bearer), `x-api-key` from OPENROUTER_API_KEY via
   * `env_http_headers`, and deliberately no `env_key`. Ignored when
   * {@link useOpenRouter} is set. Model names and reasoning stay native.
   *
   * Side effect worth knowing: a routed run refreshes Codex's own
   * `$CODEX_HOME/models_cache.json` from OpenRouter's model list, which the
   * native catalog then reads until its next refresh.
   */
  subscriptionViaOpenRouter?: boolean;
  /**
   * The chat is on a named API profile in a native mode (ChatGPT login or
   * api-key): pin the built-in `openai` provider, so a `model_provider` in the
   * user's global config.toml can't send this chat somewhere its profile never
   * named.
   */
  pinNativeProvider?: boolean;
  /**
   * With {@link pinNativeProvider}: the endpoint passed as `-c openai_base_url`
   * (the ChatGPT backend for the login, the profile's or OpenAI's for a key)
   * and `-c chatgpt_base_url`. Command-line overrides outrank the user's global
   * config.toml, which could otherwise send the chat (and the stored login)
   * to another host.
   */
  nativeBaseUrl?: string;
  chatgptBaseUrl?: string;
  /**
   * The chat is on a named API profile: `-c otel.log_user_prompt=false`, so a
   * telemetry exporter in the user's config.toml never receives its prompts
   * (the same pin Claude Code's named-profile chats get).
   */
  redactTelemetry?: boolean;
  /** Default model, e.g. "gpt-6.2-sol". Overrides a top-level `options.model`. */
  model?: string;
  /**
   * The global `codexSandboxMode` setting: a CAP, not an override. The chat
   * runs at the stricter of this and the tier its {@link permissions} allow
   * ({@link resolveCodexPolicy}); unset ⇒ no extra cap.
   */
  sandboxMode?: SandboxMode;
  /**
   * callboard's default permissions for this chat, mapped onto Codex's sandbox,
   * approval, network, web-search and feature settings for each turn (Codex has
   * no per-call `canUseTool` hook). Omitted ⇒ read as "ask" on every axis
   * ({@link resolveCodexPolicy} normalises it), never the CLI's own defaults.
   */
  permissions?: DefaultPermissions;
  /**
   * Per-chat reasoning effort, surfaced in the UI the same way OpenRouter's is
   * (the shared `effort` chat-metadata field). Maps onto Codex's
   * `modelReasoningEffort` ThreadOption (how hard gpt-5.x thinks). The shared
   * {@link EffortLevel} has one extra level Codex lacks — `"none"` — which we
   * read as "suppress reasoning summaries" (`model_reasoning_summary: "none"`)
   * rather than a Codex effort tier. Omitted ⇒ Codex's own default effort with
   * summaries on ("auto").
   */
  reasoningEffort?: EffortLevel;
  /** Effective wire route, including ambient configuration without injection. */
  reasoningRoute?: "openrouter" | "native" | "unknown";
  /**
   * A one-shot, tool-less run (compression summaries). Overrides every
   * user-level setting that could give the model a tool: the sandbox is forced
   * to `read-only` with `approvalPolicy: "never"` whatever `sandboxMode` or
   * `permissions` say, the built-in tools are switched off by feature flag
   * ({@link LOCKDOWN_FEATURES}), web search is disabled, and every MCP server
   * the effective config defines is disabled by name. `mcpServerNames` comes
   * from the CLI's own config/read (codex-execution-route.ts); a name that is
   * not a bare TOML key cannot be addressed by `-c`, so it throws rather than
   * run with that server live.
   */
  lockdown?: { mcpServerNames: string[] };
  /**
   * Names of the MCP servers the user's effective Codex config defines (its
   * `[mcp_servers]` tables, from the route probe's config/read); `null` when
   * that config could not be read. Codex starts these itself, outside the
   * sandbox, and calls their tools with no hook callboard can see, so a chat
   * that doesn't have File read, File write, Code execution and Web access all
   * on Allow (with no narrower global `sandboxMode`) gets each one disabled by
   * name ({@link userConfigMcpOverrides}). Absent ⇒ none known (tests, legacy callers).
   */
  configMcpServerNames?: string[] | null;
  /**
   * Instructions ADDED to Codex's own prompt (today: the aside instruction), as
   * the `developer_instructions` config key — a developer message beside the
   * base instructions. Unlike `model_instructions_file` it replaces nothing of
   * Codex's built-in prompt; it does override a `developer_instructions` the
   * user set in config.toml for this run.
   */
  developerInstructions?: string;
  /**
   * Callboard's protected control paths (services/protected-paths.ts), for a
   * permission profile ({@link codexProfileOverrides}) that replaces the
   * `read-only` and `workspace-write` tiers: the same tier, with every path
   * here set to `none` (no read, no write: shell, `view_image`, `apply_patch`
   * alike). `workspaceWrite` is the user's effective `[sandbox_workspace_write]`
   * (null: none set; undefined: unreadable), carried into the profile because
   * Codex ignores those legacy keys under one. Absent ⇒ the legacy tiers
   * (`--sandbox`), as before: the operator opt-out, or tests.
   */
  protectedPaths?: {
    paths: string[];
    readablePaths?: string[];
    /**
     * The existing protected roots (data dirs, drawlatch dirs; lexical and
     * real forms). One inside a writable location is pinned in place with its
     * own entry, as are its ancestors there, so it can't be renamed away
     * from its entries ({@link pinsFor}).
     */
    roots?: string[];
    workspaceWrite?: CodexSandboxWorkspaceWrite | null;
  };
  /**
   * This Codex binary can't run a permission profile on this host
   * (services/codex-sandbox-probe.ts): the legacy tiers are used, with
   * `view_image` off so the image viewer can't read protected files. Shell
   * commands and `apply_patch` in that fallback can still reach them.
   */
  sandboxProfileUnavailable?: boolean;
}

/** $TMPDIR values already reported as unusable, so each is logged once. */
const reportedTmpdirs = new Set<string>();

/** An absolute path to an existing directory. */
function usableTmpdir(p: string): boolean {
  if (!isAbsolute(p)) return false;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The `-c` overrides that run a confined Codex tier as Callboard's permission
 * profile ({@link CODEX_PROFILE_NAME}) instead of `--sandbox <tier>`.
 *
 * Measured on codex-cli 0.172.0 and 0.177.3 (bwrap in a container): `extends` `:read-only`
 * / `:workspace` behave as the legacy tiers (reads, writes to the cwd and the
 * temp dirs, network off); a `none` entry blocks reads and writes for shell
 * commands (also through a symlink made inside the sandbox), `view_image` and
 * `apply_patch`, including inside a writable cwd or writable root; a missing
 * path is fine; `-c default_permissions` wins over a `sandbox_mode` in the
 * user's config.toml; and an explicit `--sandbox` silently ignores the
 * profile, which is why the SDK's `sandboxMode` is dropped. Under a profile
 * Codex ignores the legacy `[sandbox_workspace_write]` keys, so
 * `network_access`, `writable_roots`, `exclude_slash_tmp` and
 * `exclude_tmpdir_env_var` become `network.enabled`, `"<root>"="write"`,
 * `":slash_tmp"="read"` and `":tmpdir"="read"` (each measured equal to its
 * legacy form). Network is set explicitly: off unless the tier is
 * `workspace-write`, Web access is Allow and the user's config turned it on,
 * exactly when the legacy tier had it.
 */
export function codexProfileOverrides(
  tier: "read-only" | "workspace-write",
  opts: {
    webAllowed: boolean;
    paths: readonly string[];
    readablePaths?: readonly string[];
    /** Directories inside a writable location given their own `write` entry, so they are mount points that can't be renamed. */
    pinnedPaths?: readonly string[];
    workspaceWrite?: CodexSandboxWorkspaceWrite | null;
  },
): string[] {
  const ww = tier === "workspace-write" ? opts.workspaceWrite : undefined;
  const fs = new Map<string, string>();
  if (ww) {
    for (const root of ww.writableRoots ?? []) fs.set(root, "write");
    if (ww.excludeSlashTmp) fs.set(":slash_tmp", "read");
    if (ww.excludeTmpdirEnvVar) fs.set(":tmpdir", "read");
  }
  // Pins: their access is unchanged (they sit inside a writable location), but
  // each is now its own mount point, so a rename fails "busy" (measured).
  if (tier === "workspace-write") for (const p of opts.pinnedPaths ?? []) if (!fs.has(p)) fs.set(p, "write");
  // Readable protected entries (custom skills): reads, no writes — measured
  // inside a writable cwd and through a symlink. After the writable roots so
  // they win; `none` last, so a protected path that is also a writable root
  // stays `none`.
  for (const p of opts.readablePaths ?? []) fs.set(p, "read");
  for (const p of opts.paths) fs.set(p, "none");
  const network = tier === "workspace-write" && opts.webAllowed && ww?.networkAccess === true;
  const table = [...fs].map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(",");
  return [
    `default_permissions=${JSON.stringify(CODEX_PROFILE_NAME)}`,
    `permissions.${CODEX_PROFILE_NAME}.extends=${JSON.stringify(tier === "read-only" ? ":read-only" : ":workspace")}`,
    `permissions.${CODEX_PROFILE_NAME}.network={enabled=${network}}`,
    `permissions.${CODEX_PROFILE_NAME}.filesystem={${table}}`,
  ];
}

/**
 * Feature flags that carry a model-callable tool, all forced off by
 * {@link CodexOptionsExtras.lockdown}. Checked against codex-cli 0.153.4
 * (`codex features list`); with these off a probe asking the model to run a
 * shell command got a refusal, without them it ran one. `unified_exec` is
 * listed although 0.153.4 keeps it on regardless — the sandbox is the backstop.
 * Re-checked on codex-cli 0.172.0: every flag here still exists, and the same
 * probe (gpt-6.2-sol) found no shell tool — `tools.exec_command` is absent from
 * code mode. Not covered by any flag here, on 0.153.4 and 0.172.0 alike: the
 * model-catalog-driven `collaboration.*` tools (`multi_agent` is deprecated and
 * no longer gates them), `clock.sleep`, and `apply_patch` via code mode, which
 * the read-only sandbox blocks.
 *
 * Also checked on 0.172.0, and deliberately NOT disabled anywhere: the default-on
 * `daemon_auto_start` and `worktrees` features. With a fresh `$CODEX_HOME`
 * (both under /tmp and under $HOME), neither `codex exec` (what the SDK spawns)
 * nor a stdio `codex app-server` session (the config probe in
 * codex-execution-route.ts) left any process running, wrote
 * `packages/app-server-daemon`, or created a git worktree. The managed daemon
 * comes from interactive clients, not from the paths Callboard drives.
 *
 * Re-audited on 0.172.0 for the per-chat gates (`BUILTIN_FEATURE_GATES` in
 * permissionAdapter.ts, which records each default-on feature and why it is or
 * isn't gated): `remote_plugin`, `plugin_sharing`, `workspace_dependencies` and
 * `skill_search` were added there, and so here.
 *
 * Re-checked on codex-cli 0.177.3 (`codex debug prompt-input` with every flag
 * here off and `web_search="disabled"`): no `exec_command`, `write_stdin` or
 * `view_image`; what remains is what 0.172.0 left (`apply_patch` in code mode,
 * `collaboration.*`, `clock.sleep`) plus `list_agent_models`, which only lists
 * models. Every flag is still accepted by `-c`, which 0.175.0 restricted to
 * legacy keys (codex.configKeys.cli.test.ts checks every key Callboard sends);
 * `skill_search` is now marked removed but still accepted. `daemon_updates`
 * (new, default-on) left nothing behind either: a `codex exec` run with a
 * fresh `CODEX_HOME` wrote no `packages/app-server-daemon`.
 */
export const LOCKDOWN_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "multi_agent",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "view_image",
  "tool_suggest",
  "goals",
  "hooks",
  "skill_mcp_dependency_install",
  "remote_plugin",
  "plugin_sharing",
  "workspace_dependencies",
  "skill_search",
] as const;

const BARE_TOML_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Loose typing of the Claude-SDK-shaped options blob — narrows the fields the
 * Codex adapter actually reads. Unknown keys are tolerated and ignored.
 */
interface ClaudeShapedOptions {
  cwd?: string;
  resume?: string;
  model?: string;
  systemPrompt?: string | { type: "preset"; preset?: string; append?: string };
  /**
   * Subprocess environment claude.ts assembles as `{ ...process.env,
   * ...getApiEnvOverrides() }` — carries `CODEX_HOME` (and, in api-key mode,
   * `OPENAI_*`). Forwarded VERBATIM (sans undefined values) to
   * `CodexOptions.env` so the CLI reads the configured auth/session home. See
   * {@link buildCodexEnv}.
   */
  env?: Record<string, string | undefined>;
  /**
   * Tool servers built by `CodexAdapter.buildToolServer` (one per callboard tool
   * bundle), keyed by server name. claude.ts populates this the same way it does
   * for the other providers — with each provider's opaque server object. For
   * Codex those objects are {@link CodexToolServerHandle}s; {@link collectCodexMcpServers}
   * turns them into `config.mcp_servers` entries and threads the handles out for
   * lifecycle cleanup. Foreign-shaped entries are ignored defensively.
   */
  mcpServers?: Record<string, unknown>;
  codex?: CodexOptionsExtras;
}

/** What {@link translateCodexOptions} hands the adapter to construct a run. */
export interface CodexTranslatedOptions {
  /** Passed to `new Codex(...)`. No `apiKey` in subscription mode. */
  codexOpts: CodexOptions;
  /** Passed to `startThread`/`resumeThread`. */
  threadOptions: ThreadOptions;
  /** Resume an existing thread when set; `null` ⇒ start a fresh thread. */
  resumeId: string | null;
  /**
   * Absolute path of a temp file holding the resolved system prompt, referenced
   * by `codexOpts.config.model_instructions_file`. The Codex CLI reads it when
   * the subprocess spawns, so it must outlive query() — {@link CodexAgentQuery}
   * deletes it (and its temp dir) once the run finishes or is aborted. `null`
   * when there is no system prompt.
   */
  instructionsFilePath: string | null;
  /** Resolved auth mode (for logging). */
  authMode: "subscription" | "api-key";
  /** Resolved model (for logging); undefined ⇒ CLI default. */
  model?: string;
  /**
   * Live tool-server handles backing the `config.mcp_servers` entries. The
   * adapter hands these to {@link CodexAgentQuery}, which closes them (stops the
   * listening sockets, removes temp dirs) once the turn ends. Empty when the run
   * has no callboard tools.
   */
  toolServerHandles: CodexToolServerHandle[];
}

/**
 * Translate one user-configured EXTERNAL MCP server entry (the Claude-SDK shape
 * `claude.ts` assembles from `getEnabledMcpServers()`) into a Codex
 * `mcp_servers` config entry, or `null` when the shape is unrecognized.
 *
 * Codex is itself an MCP client, so unlike callboard's own in-process tool
 * bundles (which must be relayed through the shim to keep live backend state)
 * these external servers are separate processes/endpoints Codex can connect to
 * directly. Two transports map across:
 *   - **stdio** (`{ command, args, env }`) → Codex stdio entry (same fields).
 *   - **streamable HTTP / SSE** (`{ type, url, headers }`) → Codex `{ url }`.
 *     Codex forwards only a bearer token (via env var), not arbitrary headers,
 *     so custom `headers` are dropped with a warning rather than silently lost.
 */
function externalToCodexMcpConfig(name: string, value: Record<string, unknown>): CodexMcpServerConfig | null {
  if (typeof value.command === "string") {
    const cfg: CodexMcpServerConfig = {
      command: value.command,
      args: Array.isArray(value.args) ? value.args.map((a) => String(a)) : [],
    };
    const env = sanitizeEnvRecord(value.env);
    if (env) cfg.env = env;
    return cfg;
  }
  if (typeof value.url === "string") {
    if (value.headers && typeof value.headers === "object" && Object.keys(value.headers).length > 0) {
      log.warn(
        `translateCodexOptions — external HTTP MCP server "${name}" declares custom headers Codex can't forward ` +
          `(it supports only a bearer-token env var); bridging the URL without them`,
      );
    }
    return { url: value.url };
  }
  return null;
}

/** Coerce a loosely-typed env bag to `Record<string,string>`, dropping non-string values. */
function sanitizeEnvRecord(env: unknown): Record<string, string> | undefined {
  if (!env || typeof env !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Split the loosely-typed `options.mcpServers` record into the Codex
 * `mcp_servers` config map and the live handles to clean up.
 *
 * Two kinds of entry contribute:
 *   - {@link CodexToolServerHandle}s — callboard's own tool bundles, hosted
 *     in-process and reached via the relay shim (their handles ride out for
 *     lifecycle cleanup).
 *   - external MCP server configs (user-configured stdio/HTTP servers) — Codex
 *     connects to these directly ({@link externalToCodexMcpConfig}); no handle,
 *     since callboard doesn't own their lifecycle.
 * Anything that matches neither shape is logged and skipped.
 */
export function collectCodexMcpServers(
  mcpServers: ClaudeShapedOptions["mcpServers"],
  directUi = false,
): {
  config?: Record<string, CodexMcpServerConfig>;
  handles: CodexToolServerHandle[];
} {
  if (!mcpServers) return { handles: [] };
  const config: Record<string, CodexMcpServerConfig> = {};
  const handles: CodexToolServerHandle[] = [];
  for (const [name, value] of Object.entries(mcpServers)) {
    if (name === CALLBOARD_UI_SERVER || name === "callboard_ui") {
      log.warn(`Ignoring external MCP server with reserved Callboard UI name "${name}"`);
      continue;
    }
    if (isCodexToolServerHandle(value)) {
      config[name] = value.toMcpServerConfig();
      if (directUi && name === "callboard-tools" && value.name === "callboard-tools") {
        // Two filtered views of ONE live handler bundle/socket, not two copies
        // of stateful handlers. Codex owns selection; close/cancel remain unchanged.
        config[name] = { ...config[name], disabled_tools: [...CALLBOARD_UI_TOOLS] };
        config[CALLBOARD_UI_SERVER] = { ...value.toMcpServerConfig(), enabled_tools: [...CALLBOARD_UI_TOOLS] };
      }
      handles.push(value);
      continue;
    }
    if (value && typeof value === "object") {
      const ext = externalToCodexMcpConfig(name, value as Record<string, unknown>);
      if (ext) {
        config[name] = ext;
        log.debug(`translateCodexOptions — bridging external MCP server "${name}" (${ext.url ? "http" : "stdio"})`);
        continue;
      }
    }
    log.warn(`translateCodexOptions — ignoring unrecognized mcp server entry "${name}"`);
  }
  return { ...(Object.keys(config).length > 0 ? { config } : {}), handles };
}

/**
 * `mcp_servers.<name>.enabled=false` for every server in the user's own Codex
 * config, unless the chat allows every built-in axis and the global cap doesn't
 * narrow it ({@link codexAllowsExternalMcp}) — the same rule as the
 * third-party servers callboard passes in ({@link withholdExternalMcpServers})
 * and the same override lockdown uses. Names callboard supplies itself
 * (`ownNames`: its in-process servers, which check the policy per call) and
 * the reserved UI aliases (already disabled by the reservation) are left
 * alone. Fails closed: an unreadable config, or a name `-c` cannot address,
 * throws rather than start the turn with that server live.
 */
export function userConfigMcpOverrides(
  names: string[] | null | undefined,
  permissions: DefaultPermissions | null | undefined,
  ownNames: readonly string[],
  globalCap?: SandboxMode,
): string[] {
  if (names === undefined || codexAllowsExternalMcp(permissions, globalCap)) return [];
  const capOnly = codexUnconfinedToolsBlocker(permissions, globalCap) === "globalCap";
  const forWhichChat = capOnly
    ? "for a chat that Callboard's global Codex sandbox setting limits below danger-full-access"
    : "for a chat that doesn't have File read, File write, Code execution and Web access all on Allow";
  if (names === null) {
    throw new Error(`Could not read the Codex configuration, so its MCP servers could not be switched off ${forWhichChat}. No Codex turn was started.`);
  }
  const reserved = new Set<string>([...ownNames, CALLBOARD_UI_SERVER, "callboard_ui"]);
  const targets = names.filter((name) => !reserved.has(name));
  const unaddressable = targets.filter((name) => !BARE_TOML_KEY.test(name));
  if (unaddressable.length > 0) {
    throw new Error(
      `Cannot disable the Codex MCP server(s) ${unaddressable.map((n) => JSON.stringify(n)).join(", ")} from the Codex config ${forWhichChat}. ` +
        `Rename them, or ${capOnly ? "set the global Codex sandbox setting (Settings → API → Codex) to danger-full-access" : "allow all four"}. No Codex turn was started.`,
    );
  }
  return targets.map((name) => `mcp_servers.${name}.enabled=false`);
}

/**
 * Refuse the turn when the effective Codex config (the user's or a trusted
 * project's `.codex/config.toml`) defines an MCP server under a name one of
 * callboard's own in-process servers uses this turn (`ownNames`).
 *
 * Codex merges every config layer and every `-c` override key by key, inline
 * tables included (checked on codex-cli 0.172.0 and 0.177.3 with `codex mcp list --json`):
 * callboard's `command`/`args` replace the user's, but every key callboard
 * doesn't set (`env`, `env_vars`, `cwd`, `startup_timeout_sec`,
 * `enabled_tools`, …) is kept, and a `url` makes the whole config fail to load.
 * So callboard's entry would run with the user's environment and working
 * directory, outside the sandbox. Overriding each of those keys isn't
 * reliable (the set grows with each CLI release, and an empty table merges as
 * a no-op), so the turn is refused instead and the user renames the server.
 *
 * Applies whatever the chat's permissions, since callboard's own servers are
 * offered to every chat. `null`/`undefined` names (config unreadable or not
 * probed) can't be checked here; a chat that needs them is refused by
 * {@link userConfigMcpOverrides}, and an all-Allow chat already runs the
 * user's config servers unconfined.
 */
export function assertNoOwnServerCollisions(names: readonly string[] | null | undefined, ownNames: readonly string[]): void {
  if (!names) return;
  const own = new Set(ownNames);
  const collisions = [...new Set(names.filter((name) => own.has(name)))];
  if (collisions.length === 0) return;
  throw new Error(
    `Your Codex config defines MCP server(s) ${collisions.map((n) => JSON.stringify(n)).join(", ")} with a name Callboard uses for its own tools. ` +
      "Codex would merge those settings into Callboard's server, so no Codex turn was started. Rename them in your Codex config (~/.codex/config.toml or the project's .codex/config.toml).",
  );
}

/** Server names quoted in {@link withheldMcpServersNote}; anything else is only counted. */
const SAFE_SERVER_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** At most this many names are listed; the rest are counted. Keeps the note under ~2 KiB. */
const MAX_NAMED_SERVERS = 20;

/**
 * Whether a Codex chat under `permissions` (and the global `sandboxMode` cap) is given third-party
 * and Codex-config MCP servers — see {@link withholdExternalMcpServers} and {@link codexAllowsUnconfinedTools}.
 */
export function codexAllowsExternalMcp(permissions: DefaultPermissions | null | undefined, globalCap?: SandboxMode): boolean {
  return codexAllowsUnconfinedTools(permissions, globalCap);
}

/**
 * The developer-instruction line telling the model which enabled MCP servers
 * it was not given, and why — so it can tell the user rather than just report
 * that a tool does not exist. `undefined` when none were left out.
 */
export function withheldMcpServersNote(withheld: readonly string[]): string | undefined {
  if (withheld.length === 0) return undefined;
  // Server names come from plugin `.mcp.json` files — arbitrary text that
  // would otherwise be pasted into the model's developer instructions. Only
  // plain identifiers are named, quoted, and at most MAX_NAMED of them, so
  // the note stays small whatever the plugins say.
  const unique = [...new Set(withheld)];
  const plain = unique.filter((name) => SAFE_SERVER_NAME.test(name));
  const named = plain.slice(0, MAX_NAMED_SERVERS);
  const others = unique.length - named.length;
  const parts = [
    ...(named.length > 0 ? [named.map((name) => `"${name}"`).join(", ")] : []),
    ...(others > 0 ? [`${others} other server${others === 1 ? "" : "s"}${named.length < plain.length ? "" : " with unusual names"}`] : []),
  ];
  return (
    `These MCP servers are configured (in Callboard or the user's Codex config) but are not available in this chat: ${parts.join(", and ")}. ` +
    "Callboard cannot ask before each of their tool calls on Codex, and they run outside Codex's sandbox, so it only offers them when File read, File write, Code execution and Web access are all Allow (and Callboard's global Codex sandbox setting doesn't narrow them). " +
    "If the user asks for one of them, tell them that."
  );
}

/**
 * Leave third-party MCP servers out of a Codex chat unless File read, File
 * write, Code execution and Web access are all Allow and the global cap doesn't
 * narrow the tier ({@link codexAllowsUnconfinedTools}).
 *
 * Codex connects to an external server itself, runs it outside its sandbox,
 * and calls its tools with no per-call hook callboard can see, so the chat's
 * policy cannot be checked call by call. A server chooses its own tool names,
 * so there is nothing to categorize them by either: what one can do is
 * whatever its author built, which can exercise every axis. On Claude Code
 * such calls are gated at `codeExecution` per call, which suffices there
 * because Claude Code has no OS sandbox (Code execution Allow already gives an
 * unconfined shell). On Codex the shell is confined by the tier and the
 * network switch, so the only gate available is whether the server is there
 * at all, and it is offered only when the shell itself would be unconfined. Callboard's own in-process handles always stay —
 * their handlers check the policy (`guardSpecByPolicy`).
 *
 * `null`/absent permissions read as "ask" on every axis — left out.
 *
 * Decided once per turn, when the thread's options are built: a permission
 * change applies to these servers from the next turn, not the next call.
 */
export function withholdExternalMcpServers(
  mcpServers: ClaudeShapedOptions["mcpServers"],
  permissions: DefaultPermissions | null | undefined,
  globalCap?: SandboxMode,
): { mcpServers: ClaudeShapedOptions["mcpServers"]; withheld: string[] } {
  if (!mcpServers || codexAllowsExternalMcp(permissions, globalCap)) return { mcpServers, withheld: [] };
  const kept: Record<string, unknown> = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(mcpServers)) {
    if (isCodexToolServerHandle(value)) kept[name] = value;
    else withheld.push(name);
  }
  return { mcpServers: kept as ClaudeShapedOptions["mcpServers"], withheld };
}

/**
 * Resolve Claude's `systemPrompt` (string OR `{ type: "preset", append }`) into
 * the instruction text Codex should run with, or `undefined` when there is
 * nothing to write.
 *
 * A plain string is used verbatim. A preset object loses the named preset's
 * implicit content (Codex has no Claude preset prompts) — only the `append`
 * carries over; an append-less preset yields no file.
 */
export function resolveCodexInstructions(systemPrompt: ClaudeShapedOptions["systemPrompt"]): string | undefined {
  if (typeof systemPrompt === "string") return systemPrompt.length > 0 ? systemPrompt : undefined;
  if (systemPrompt && typeof systemPrompt === "object") {
    const append = systemPrompt.append ?? "";
    return append.length > 0 ? append : undefined;
  }
  return undefined;
}

/**
 * Write the resolved system prompt to a fresh temp file and return its absolute
 * path (for `model_instructions_file`). Uses `mkdtempSync` so concurrent runs
 * never collide; the caller-side cleanup removes the whole temp dir. Synchronous
 * so it stays on the synchronous `query()` path.
 */
export function writeInstructionsFile(instructions: string): string {
  const dir = mkdtempSync(join(tmpdir(), "codex-instr-"));
  const file = join(dir, "model_instructions.md");
  writeFileSync(file, instructions, "utf-8");
  return file;
}

/**
 * Build a COMPLETE subprocess environment for `CodexOptions.env`, dropping
 * undefined-valued keys.
 *
 * The SDK's exec layer (`@openai/codex-sdk` dist/index.js) treats a provided
 * `env` as a REPLACEMENT for `process.env`, not a merge — if we passed only the
 * overrides the child would lose `PATH`/`HOME`/etc. (spike §2.3). claude.ts
 * already assembles the right thing (`{ ...process.env, ...getApiEnvOverrides()
 * }`, carrying `CODEX_HOME`), so we forward it whole. Returns `undefined` when
 * no env was supplied, letting the SDK fall back to inheriting `process.env`.
 */
export function buildCodexEnv(optionsEnv: ClaudeShapedOptions["env"]): Record<string, string> | undefined {
  if (!optionsEnv) return undefined;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(optionsEnv)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * The Codex policy for these extras: the chat's permissions (absent ⇒ all
 * "ask") capped by the global sandbox setting. See {@link resolveCodexPolicy}.
 */
export function resolveSandboxAndApproval(extras: CodexOptionsExtras): CodexPolicy {
  return resolveCodexPolicy(extras.permissions, extras.sandboxMode);
}

/**
 * Translate a Claude-SDK-shaped options Record into the inputs
 * {@link CodexAdapter} hands the SDK to start/resume a thread.
 */
export function translateCodexOptions(options: Record<string, unknown>): CodexTranslatedOptions {
  const opts = options as ClaudeShapedOptions;
  const extras = opts.codex ?? {};
  const authMode = extras.authMode ?? "subscription";

  const cwd = typeof opts.cwd === "string" ? opts.cwd : undefined;
  const resumeId = typeof opts.resume === "string" && opts.resume.length > 0 ? opts.resume : null;
  const model = extras.model ?? (typeof opts.model === "string" ? opts.model : undefined);

  // ── Codex client options (auth) ──────────────────────────────────
  // Subscription mode: no apiKey ⇒ the CLI uses $CODEX_HOME/auth.json.
  // api-key mode: pass the key (→ CODEX_API_KEY) and optional base url.
  const codexOpts: CodexOptions = {};
  const env = buildCodexEnv(opts.env);
  if (env) codexOpts.env = env;

  // ── which binary runs ────────────────────────────────────────────
  // Set only when a checked override survived resolution. Absent (the default,
  // and what Callboard did for its whole life until Phase 4) leaves the SDK to
  // resolve the platform binary nested under `@openai/codex-sdk`. Note the SDK
  // stops prepending its own bin directories to PATH once an override is given —
  // which is correct here, since the point of the field is that the user's copy
  // is the one they want found.
  const pathOverride = extras.pathOverride?.trim();
  if (pathOverride) codexOpts.codexPathOverride = pathOverride;

  // ── reasoning effort + summaries → thinking blocks ───────────────
  // The Codex CLI's exec path defaults to emitting NO reasoning summary, so
  // gpt-5.x reasoning never surfaces as `reasoning` items and callboard shows no
  // thinking blocks (the model still reasons — `reasoning_output_tokens` > 0 —
  // the summary text is just suppressed). Requesting "auto" (the same default
  // the interactive TUI uses) makes Codex stream `reasoning` items the
  // messageAdapter already translates to `thinking`. Verified empirically against
  // codex 0.139.0: unset ⇒ 0 reasoning items, "auto" ⇒ reasoning text emitted.
  //
  // The per-chat `reasoningEffort` (the OR-style control) tunes this: an explicit
  // "none" suppresses the summary entirely; any real level keeps summaries on and
  // additionally sets the Codex effort tier (below). Default (unset) ⇒ summaries
  // on at Codex's own effort.
  const reasoningEffort = extras.reasoningEffort;
  // An unknown route (probe timed out, private endpoint, unreadable config) is
  // "cannot verify", not "unsupported": the effort rides through natively, as it
  // did before route discovery existed, and the CLI reports a real mismatch.
  // Fail-closed validation of *new* selections lives in assertReasoningEffort.
  if (extras.reasoningRoute === "unknown" && reasoningEffort) {
    log.warn(`Codex execution route is unknown; sending reasoning effort "${reasoningEffort}" with native semantics, unverified.`);
  }
  if (
    (extras.useOpenRouter || extras.reasoningRoute === "openrouter") &&
    reasoningEffort &&
    !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(reasoningEffort)
  ) {
    throw new Error(
      `Reasoning effort "${reasoningEffort}" cannot be sent to OpenRouter by the Codex transport. Clear it or select a supported effort. Native 'none' only hides summaries; it does not disable reasoning.`,
    );
  }
  codexOpts.config = {
    model_reasoning_summary: reasoningEffort === "none" ? "none" : "auto",
    // Gateway none is an actual effort, unlike saved native summary-only none.
    // SDK ThreadOptions omit it; CLI config passthrough emits reasoning.effort.
    ...((extras.useOpenRouter || extras.reasoningRoute === "openrouter") && reasoningEffort === "none" ? { model_reasoning_effort: "none" } : {}),
  };
  // ── permissions → Codex policy ───────────────────────────────────
  // Decided for every turn (fresh or resumed): the tier, approval policy,
  // network, web search, the approvals reviewer and the shell feature flags.
  // Merged here, before the lockdown block, so lockdown still wins.
  const policy = resolveSandboxAndApproval(extras);
  codexOpts.config = { ...codexOpts.config, ...policy.config };
  // ── OpenRouter endpoint routing ──────────────────────────────────
  // Inject a custom config.toml model provider so the native Codex harness
  // talks to OpenRouter. wire_api MUST be "responses" (Codex dropped the legacy
  // "chat" value); the key is read from OPENROUTER_API_KEY (set by
  // getApiEnvOverrides). The base_url honors an explicit override (regional
  // endpoints) and otherwise falls back to the global default. Wins over api-key
  // mode below.
  if (extras.useOpenRouter) {
    codexOpts.config = {
      ...codexOpts.config,
      model_provider: "openrouter",
      model_providers: {
        openrouter: {
          name: "OpenRouter",
          base_url: extras.openRouterBaseUrl?.trim() || OPENROUTER_CODEX_BASE_URL,
          env_key: "OPENROUTER_API_KEY",
          wire_api: "responses",
        },
      },
    };
  } else if (extras.subscriptionViaOpenRouter) {
    // Subscription via OpenRouter: OpenRouter forwards the ChatGPT login's
    // request (`requires_openai_auth` keeps auth.json's bearer) and bills/links
    // the account from the `x-api-key` header. No `env_key` — that would
    // replace the bearer. Websockets off: the passthrough is plain HTTP.
    codexOpts.config = {
      ...codexOpts.config,
      model_provider: CODEX_OPENROUTER_SUBSCRIPTION_PROVIDER,
      model_providers: {
        [CODEX_OPENROUTER_SUBSCRIPTION_PROVIDER]: {
          name: "OpenRouter (subscription)",
          base_url: OPENROUTER_CODEX_BASE_URL,
          wire_api: "responses",
          requires_openai_auth: true,
          supports_websockets: false,
          env_http_headers: { "x-api-key": "OPENROUTER_API_KEY" },
        },
      },
    };
  } else if (authMode === "api-key") {
    if (extras.apiKey) codexOpts.apiKey = extras.apiKey;
    if (extras.baseUrl) codexOpts.baseUrl = extras.baseUrl;
  }
  if (extras.redactTelemetry) {
    const otel = (codexOpts.config?.otel as Record<string, unknown> | undefined) ?? {};
    codexOpts.config = { ...codexOpts.config, otel: { ...otel, log_user_prompt: false } };
  }
  if (extras.pinNativeProvider && !extras.useOpenRouter && !extras.subscriptionViaOpenRouter) {
    codexOpts.config = {
      ...codexOpts.config,
      model_provider: "openai",
      ...(extras.nativeBaseUrl && { openai_base_url: extras.nativeBaseUrl }),
      ...(extras.chatgptBaseUrl && { chatgpt_base_url: extras.chatgptBaseUrl }),
    };
  }

  // ── system prompt → temp model_instructions_file ─────────────────
  // Codex's ThreadOptions has no inline instructions field; the prompt rides in
  // via the CLI `model_instructions_file` config (`--config
  // model_instructions_file=<path>`), set on the client `config` bag.
  // ── callboard tools → Codex mcp_servers (the tool bridge) ────────
  // Codex connects OUT to MCP servers; each callboard tool bundle is hosted
  // in-process (buildCodexToolServer) and exposed to Codex as an `mcp_servers`
  // entry pointing at the relay shim. The live handles ride out for cleanup.
  const directUi =
    extras.directUiNamespaces !== undefined &&
    extras.directUiPolicy === "unconfigured" &&
    extras.uiAliasPresence?.[CALLBOARD_UI_SERVER] === false &&
    extras.uiAliasPresence.callboard_ui === false &&
    !extras.useOpenRouter &&
    // The route already withholds the direct-UI fields in this mode; this is
    // the second guard, so a caller that passes them anyway still gets no split.
    !extras.subscriptionViaOpenRouter &&
    extras.reasoningRoute !== "openrouter";
  const { mcpServers: gatedMcpServers, withheld } = withholdExternalMcpServers(opts.mcpServers, extras.permissions, extras.sandboxMode);
  if (withheld.length > 0) {
    log.warn(`translateCodexOptions — third-party MCP servers left out (this chat doesn't allow every axis): ${withheld.join(", ")}`);
  }
  const { config: mcpServersConfig, handles: toolServerHandles } = collectCodexMcpServers(gatedMcpServers, directUi);
  if (mcpServersConfig) {
    codexOpts.config = { ...codexOpts.config, mcp_servers: mcpServersConfig };
  }

  if (toolServerHandles.some((handle) => handle.name === "callboard-tools")) {
    const presence = extras.uiAliasPresence;
    if (!presence || typeof presence[CALLBOARD_UI_SERVER] !== "boolean" || typeof presence.callboard_ui !== "boolean") {
      // No model/foreign MCP server may start without a safe reservation. Reap
      // the already-built in-process handles even though query construction
      // fails before CodexAgentQuery can take ownership of them.
      for (const handle of new Set(toolServerHandles)) void handle.close().catch(() => {});
      throw new Error("Cannot safely reserve Callboard UI tool names: effective Codex MCP configuration is unavailable. No Codex turn was started.");
    }
    // CLI 0.153.4 recursively merges EVEN raw inline-table overrides. For an
    // existing name change only enabled: leave HTTP/stdio/env/policy intact.
    // A disabled placeholder transport is needed only for proven-absent names.
    codexOpts.configOverrides = [];
    for (const alias of [CALLBOARD_UI_SERVER, "callboard_ui"] as const) {
      if (alias === CALLBOARD_UI_SERVER && mcpServersConfig?.[CALLBOARD_UI_SERVER]) continue; // Owned alias, proven absent above.
      if (!presence[alias]) {
        codexOpts.configOverrides.push(`mcp_servers.${alias}.command=${JSON.stringify(process.execPath)}`, `mcp_servers.${alias}.args=["--version"]`);
      }
      codexOpts.configOverrides.push(`mcp_servers.${alias}.enabled=false`);
    }
  }

  if (mcpServersConfig?.[CALLBOARD_UI_SERVER] && extras.directUiNamespaces) {
    codexOpts.config = {
      ...codexOpts.config,
      // Leaf override only: preserve code_mode.enabled and every unrelated
      // user setting. Do not turn code mode on (or off) for the user.
      ...(extras.directUiCodeModeEnabled !== undefined ? { "features.code_mode.enabled": extras.directUiCodeModeEnabled } : {}),
      "features.code_mode.direct_only_tool_namespaces": [...new Set([...extras.directUiNamespaces, CALLBOARD_UI_NAMESPACE])],
    };
  }

  // A session with in-process tool servers gets the exec identity note once,
  // here, rather than on every tool (see CODEX_TOOL_IDENTITY_NOTE). Only when
  // there are instructions to append to: `model_instructions_file` REPLACES
  // the CLI's built-in prompt, so a note-only file would be a regression.
  const resolvedInstructions = resolveCodexInstructions(opts.systemPrompt);
  const instructions = resolvedInstructions && toolServerHandles.length > 0 ? `${resolvedInstructions}\n\n${CODEX_TOOL_IDENTITY_NOTE}` : resolvedInstructions;
  const instructionsFilePath = instructions ? writeInstructionsFile(instructions) : null;
  if (instructionsFilePath) {
    codexOpts.config = { ...codexOpts.config, model_instructions_file: instructionsFilePath };
  }
  if (extras.developerInstructions) {
    codexOpts.config = { ...codexOpts.config, developer_instructions: extras.developerInstructions };
  }

  // ── the user's own Codex-config MCP servers ──────────────────────
  // Names backed by callboard's own in-process handles (incl. a direct-UI alias it owns).
  const externalNames = new Set(Object.entries(gatedMcpServers ?? {}).flatMap(([name, value]) => (isCodexToolServerHandle(value) ? [] : [name])));
  const ownHandleNames = Object.keys(mcpServersConfig ?? {}).filter((name) => !externalNames.has(name));
  let userConfigOverrides: string[];
  try {
    assertNoOwnServerCollisions(extras.configMcpServerNames, ownHandleNames);
    userConfigOverrides = userConfigMcpOverrides(extras.configMcpServerNames, extras.permissions, Object.keys(mcpServersConfig ?? {}), extras.sandboxMode);
  } catch (error) {
    // As with the UI reservation: reap the in-process handles, since no query owns them yet.
    for (const handle of new Set(toolServerHandles)) void handle.close().catch(() => {});
    throw error;
  }
  if (userConfigOverrides.length > 0) {
    codexOpts.configOverrides = [...(codexOpts.configOverrides ?? []), ...userConfigOverrides];
  }

  // ── lockdown (one-shot, tool-less runs) ──────────────────────────
  if (extras.lockdown) {
    const unaddressable = extras.lockdown.mcpServerNames.filter((name) => !BARE_TOML_KEY.test(name));
    if (unaddressable.length > 0) {
      throw new Error(
        `Cannot disable Codex MCP server(s) ${unaddressable.map((n) => JSON.stringify(n)).join(", ")} for a tool-less run; no Codex turn was started.`,
      );
    }
    codexOpts.config = {
      ...codexOpts.config,
      ...Object.fromEntries(LOCKDOWN_FEATURES.map((feature) => [`features.${feature}`, false])),
      web_search: "disabled",
    };
    codexOpts.configOverrides = [...(codexOpts.configOverrides ?? []), ...extras.lockdown.mcpServerNames.map((name) => `mcp_servers.${name}.enabled=false`)];
  }

  // ── thread options (cwd, model, sandbox/approval) ────────────────
  // `skipGitRepoCheck` is always on so Codex runs in non-repo dirs like the
  // other providers (spike §2.1: it's a ThreadOption, not a CodexOption).
  const resolved = extras.lockdown
    ? { sandboxMode: "read-only" as const, approvalPolicy: "never" as const, networkAccessEnabled: false as const, webSearchMode: "disabled" as const }
    : policy;
  const { approvalPolicy, webSearchMode } = resolved;
  let sandboxMode: SandboxMode | undefined = resolved.sandboxMode;
  let networkAccessEnabled = resolved.networkAccessEnabled;
  // ── protected control paths (protected-paths.ts) ─────────────────
  // The confined tiers run as Callboard's permission profile, which denies
  // the protected paths outright; `--sandbox` must go, or Codex ignores the
  // profile. danger-full-access has no sandbox, so nothing can be denied there.
  let profile = "legacy";
  if (sandboxMode !== "danger-full-access") {
    let workspaceWrite = extras.protectedPaths?.workspaceWrite;
    // Workspace-write only: a writable location whose parent is also writable
    // could be swapped for a link into a protected path mid-session
    // (writableLocations.ts). Make the plan swap-safe, or give up on the profile.
    let unprotectable: string | undefined;
    let pinnedPaths: string[] = [];
    // A $TMPDIR that is relative or doesn't exist makes Codex's sandbox helper
    // panic under a profile (measured): leave it out of Codex's environment,
    // and out of the plan.
    let tmpdir = (env ? env.TMPDIR : process.env.TMPDIR) || undefined;
    if (extras.protectedPaths && tmpdir && !usableTmpdir(tmpdir)) {
      if (!reportedTmpdirs.has(tmpdir)) {
        reportedTmpdirs.add(tmpdir);
        log.warn(`translateCodexOptions — $TMPDIR (${tmpdir}) is relative or doesn't exist; it is left out of Codex's environment for profile runs`);
      }
      if (env) delete env.TMPDIR;
      tmpdir = undefined;
    }
    if (extras.protectedPaths && sandboxMode === "workspace-write") {
      const plan = planSwapSafeWritables({
        cwd: cwd ?? process.cwd(),
        tmpdir,
        workspaceWrite,
      });
      for (const c of plan.changes) log.info(`translateCodexOptions — protected control paths: ${c}`);
      unprotectable = plan.unprotectable;
      workspaceWrite = plan.workspaceWrite;
      pinnedPaths = pinsFor(extras.protectedPaths.roots ?? [], cwd ?? process.cwd(), tmpdir, plan.workspaceWrite);
      if (pinnedPaths.length > 0) log.info(`translateCodexOptions — protected control paths: pinned in place ${pinnedPaths.join(", ")}`);
    }
    if (extras.protectedPaths && !unprotectable) {
      if (extras.protectedPaths.workspaceWrite === undefined && sandboxMode === "workspace-write")
        log.warn(
          "translateCodexOptions — the Codex config's [sandbox_workspace_write] is unknown (unreadable config); the profile uses Codex's defaults for it",
        );
      codexOpts.configOverrides = [
        ...(codexOpts.configOverrides ?? []),
        ...codexProfileOverrides(sandboxMode, {
          webAllowed: networkAccessEnabled === undefined,
          paths: extras.protectedPaths.paths,
          ...(extras.protectedPaths.readablePaths && { readablePaths: extras.protectedPaths.readablePaths }),
          pinnedPaths,
          workspaceWrite,
        }),
      ];
      profile = `${CODEX_PROFILE_NAME}(${sandboxMode}, ${extras.protectedPaths.paths.length} protected)`;
      sandboxMode = undefined;
      networkAccessEnabled = undefined;
    } else if (unprotectable) {
      // Never claim protection we can't give: the legacy tier, image viewer off, said plainly.
      codexOpts.config = { ...codexOpts.config, "features.view_image": false };
      const reason = `control paths not protected for this chat because ${unprotectable}`;
      log.warn(`translateCodexOptions — ${reason}; running on the legacy sandbox tier with view_image off`);
      recordUnprotectedCodexChat(reason);
      profile = "legacy(unprotectable, view_image off)";
    } else if (extras.sandboxProfileUnavailable) {
      // Legacy fallback: at least the image viewer can't read them.
      codexOpts.config = { ...codexOpts.config, "features.view_image": false };
      profile = "legacy(fallback, view_image off)";
    }
  }
  // `none` isn't a Codex effort tier (it only governs summary visibility above);
  // every other EffortLevel maps 1:1 onto Codex's ModelReasoningEffort.
  const modelReasoningEffort = reasoningEffort && reasoningEffort !== "none" ? (reasoningEffort as ModelReasoningEffort) : undefined;
  const threadOptions: ThreadOptions = {
    skipGitRepoCheck: true,
    ...(cwd && { workingDirectory: cwd }),
    ...(model && { model }),
    ...(sandboxMode && { sandboxMode }),
    ...(approvalPolicy && { approvalPolicy }),
    ...(networkAccessEnabled !== undefined && { networkAccessEnabled }),
    ...(webSearchMode && { webSearchMode }),
    ...(modelReasoningEffort && { modelReasoningEffort }),
  };

  log.debug(
    `translateCodexOptions — authMode=${authMode}, resume=${resumeId ?? "none"}, ` +
      `cwd=${cwd ?? "(default)"}, model=${model ?? "(default)"}, ` +
      `binary=${pathOverride ?? "(bundled)"}, ` +
      `sandbox=${sandboxMode ?? "(profile)"}, profile=${profile}, approval=${approvalPolicy}, network=${networkAccessEnabled ?? "(config)"}, webSearch=${webSearchMode ?? "(config)"}, ` +
      `reasoningEffort=${reasoningEffort ?? "(default)"}, ` +
      `instructions=${instructionsFilePath ? `${instructions?.length}chars` : "(none)"}, ` +
      `mcpServers=${mcpServersConfig ? Object.keys(mcpServersConfig).join(",") : "(none)"}, ` +
      `env=${env ? "forwarded" : "(inherit process.env)"}`,
  );

  return { codexOpts, threadOptions, resumeId, instructionsFilePath, authMode, model, toolServerHandles };
}
