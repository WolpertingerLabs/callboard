/** Ask the installed CLI to merge config layers; never guess TOML precedence. */
import { sanitizeInheritedAgentEnv } from "../agents/agentEnvPolicy.js";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { effectiveProvenance, type EffectiveSettings } from "./effective-settings.js";
import { createHash } from "node:crypto";
import { getApiEnvOverrides, getCodexExecutablePath, OPENROUTER_CODEX_BASE_URL } from "./agent-settings.js";
import { isCodexRoutedThroughOpenRouter, isCodexSubscriptionRoutedThroughOpenRouter } from "../agents/adapters/codex/codexAuth.js";
const require = createRequire(import.meta.url);

/** Presence only, never transport details, environment, or credentials. */
export type CodexUiAliasPresence = { "callboard-ui": boolean; callboard_ui: boolean };

export interface CodexExecutionRoute {
  /**
   * The model and reasoning semantics the run speaks. `"codex"` is native
   * OpenAI semantics. A subscription routed through OpenRouter
   * ({@link subscriptionViaOpenRouter}) keeps the probe's route, because
   * OpenRouter forwards its Responses requests unchanged — `"codex"` for a
   * native config, `"unknown"` when the probe could not tell; {@link endpoint}
   * is what says the traffic goes via OpenRouter.
   */
  route: "codex" | "openrouter" | "unknown";
  endpoint?: string;
  /** Model pinned by the effective CLI config, when the user set one. */
  model?: string;
  /**
   * The model the CLI runs when neither Callboard nor its config names one
   * (`model/list` → `isDefault`). Asked for only when `model` is absent. Left
   * undefined by CLIs that cannot answer; never guessed from the catalog order.
   */
  defaultModel?: string;
  injectedOpenRouter: boolean;
  /**
   * The ChatGPT subscription is sent via OpenRouter (see
   * `isCodexSubscriptionRoutedThroughOpenRouter`): native route and models,
   * OpenRouter endpoint, no direct-UI. Absent otherwise.
   */
  subscriptionViaOpenRouter?: boolean;
  /** Native direct-UI support, with the effective user list preserved. */
  directUiNamespaces?: string[];
  directUiCodeModeEnabled?: boolean;
  /** No effective config for the identities being split/overridden. */
  directUiPolicy?: "unconfigured";
  uiAliasPresence?: CodexUiAliasPresence;
  /** Names of every MCP server the effective config defines (names only — never transports). Undefined when unreadable. */
  mcpServerNames?: string[];
  /**
   * The effective config's `developer_instructions` (the user's own, from
   * CODEX_HOME / profile / project layers as the CLI merges them): the text,
   * `null` when the config was read and sets none, undefined when unreadable.
   * Read so a Callboard addition can be appended to it rather than replace it.
   */
  developerInstructions?: string | null;
  /**
   * The effective `[sandbox_workspace_write]` settings (network, extra
   * writable roots, `/tmp` and `$TMPDIR` exclusions): `null` when the config
   * was read and sets none, undefined when unreadable. A Callboard permission
   * profile replaces the legacy tier, and Codex ignores these legacy keys
   * under a profile (measured on 0.172.0 and 0.177.3), so they are carried into the
   * profile instead (codex/optionsAdapter.ts).
   */
  sandboxWorkspaceWrite?: CodexSandboxWorkspaceWrite | null;
  /**
   * Why the probe could not read the effective config, when it couldn't — for
   * an actionable refusal ({@link describeCodexProbeFailure}). The message is
   * always {@link sanitizeProbeMessage}'s output: fixed text plus, for config
   * errors, only the file path, line:column and setting key. Codex quotes
   * config values in its errors (a wrong-typed `env`, an unknown provider
   * name), and those may be secrets.
   */
  probeFailure?: CodexProbeFailure;
}

/** The user's effective `[sandbox_workspace_write]`, as far as Callboard carries it. */
export interface CodexSandboxWorkspaceWrite {
  networkAccess?: boolean;
  writableRoots?: string[];
  excludeSlashTmp?: boolean;
  excludeTmpdirEnvVar?: boolean;
}

/** `[sandbox_workspace_write]` from config/read's effective config; `null` when absent or not a table. */
export function codexSandboxWorkspaceWrite(config: unknown): CodexSandboxWorkspaceWrite | null {
  const table = (config as { sandbox_workspace_write?: unknown } | null)?.sandbox_workspace_write;
  if (!table || typeof table !== "object" || Array.isArray(table)) return null;
  const t = table as Record<string, unknown>;
  const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
  const roots = Array.isArray(t.writable_roots) ? t.writable_roots.filter((r): r is string => typeof r === "string" && r.length > 0) : undefined;
  const out: CodexSandboxWorkspaceWrite = {
    ...(bool(t.network_access) !== undefined && { networkAccess: bool(t.network_access) }),
    ...(roots && roots.length > 0 && { writableRoots: roots }),
    ...(bool(t.exclude_slash_tmp) !== undefined && { excludeSlashTmp: bool(t.exclude_slash_tmp) }),
    ...(bool(t.exclude_tmpdir_env_var) !== undefined && { excludeTmpdirEnvVar: bool(t.exclude_tmpdir_env_var) }),
  };
  return out;
}

/** What went wrong reading the Codex config. */
export interface CodexProbeFailure {
  kind: "timeout" | "config" | "executable" | "protocol";
  message: string;
}

/** Collapse whitespace and drop control characters. */
function flatten(message: unknown): string {
  const text = typeof message === "string" ? message : "";
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const controls = /[\u0000-\u001f\u007f]+/g;
  return text.slice(0, 4096).replace(controls, " ").replace(/\s+/g, " ").trim();
}

/**
 * Codex config problems, recognised by phrase and reported in callboard's own
 * words, so nothing of the CLI's sentence (which quotes values) survives.
 * Each pattern also matches its own output, so sanitising twice is a no-op.
 */
const CONFIG_PROBLEMS: readonly [RegExp, string][] = [
  [/invalid type|has the wrong type/i, "a value has the wrong type"],
  [/unknown variant|invalid value|isn't one Codex accepts/i, "a value isn't one Codex accepts"],
  [/unknown field|setting Codex doesn't know/i, "it has a setting Codex doesn't know"],
  [/missing field|required setting is missing/i, "a required setting is missing"],
  [/duplicate key|defined twice/i, "a setting is defined twice"],
  [/model provider\b.*\bnot found|model provider isn't defined/i, "the configured model provider isn't defined"],
  [/unclosed|expected `?[\]}=]|invalid (?:table|key|string|number|escape)|parse|isn't valid TOML/i, "the file isn't valid TOML"],
];
/** `/path/to/config.toml:12:3` — the path can't hold whitespace, a quote of any style, or a colon. */
const CONFIG_LOCATION = /((?:\/|~\/|[A-Za-z]:\\)[^\s"'`\u2018\u2019\u201c\u201d\u00ab\u00bb:]*\.toml):(\d{1,6}):(\d{1,6})/;
/** A trailing `in <key.path>` (bare TOML key segments only, optionally backticked). */
const CONFIG_KEY = /\bin `?([A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,7})`?\s*$/;
const ERRNO = /\b(E[A-Z0-9]{2,15})\b/;
const OWN_EXIT = /^exited (?:with code -?\d{1,5}|on SIG[A-Z0-9]{1,10}) before reading the config$/;
const OWN_PROTOCOL = new Set(["the reply was too large", "config/read returned no configuration", "mcp_servers is not a table"]);

/**
 * The only text a probe failure may carry into logs or the chat. Config
 * errors are rebuilt from {@link CONFIG_PROBLEMS} plus their structural parts
 * (file path, line:column, setting key): every value the CLI quoted, in any
 * quote style, is dropped with the rest of its sentence. Anything that can't
 * be parsed gets a fixed message with no CLI text at all.
 */
export function sanitizeProbeMessage(kind: CodexProbeFailure["kind"], raw: unknown): string {
  const text = flatten(raw);
  switch (kind) {
    case "timeout":
      return "no answer within 5 seconds";
    case "executable": {
      if (OWN_EXIT.test(text)) return text;
      const errno = ERRNO.exec(text)?.[1];
      return errno ? `could not start (${errno})` : "could not start";
    }
    case "protocol":
      return OWN_PROTOCOL.has(text) ? text : "an unexpected reply";
    case "config": {
      const problem = CONFIG_PROBLEMS.find(([pattern]) => pattern.test(text))?.[1] ?? "the config is invalid";
      const location = CONFIG_LOCATION.exec(text);
      const key = CONFIG_KEY.exec(text)?.[1];
      return `${problem}${location ? ` at ${location[1]}:${location[2]}:${location[3]}` : ""}${key ? ` in \`${key}\`` : ""}`;
    }
    default:
      return "";
  }
}

const PROBE_FAILURE_WHAT: Readonly<Record<CodexProbeFailure["kind"], string>> = {
  timeout: "the Codex config probe timed out",
  config: "the Codex config could not be read",
  executable: "the Codex executable failed",
  protocol: "the Codex app-server gave an unexpected reply",
};

/** A short sentence fragment naming what failed, e.g. "the Codex config probe timed out". Sanitises again, whoever built the failure. */
export function describeCodexProbeFailure(failure: CodexProbeFailure | undefined): string {
  if (!failure || !Object.hasOwn(PROBE_FAILURE_WHAT, failure.kind)) return "the Codex config probe failed";
  const message = sanitizeProbeMessage(failure.kind, failure.message);
  return message ? `${PROBE_FAILURE_WHAT[failure.kind]} (${message})` : PROBE_FAILURE_WHAT[failure.kind];
}
interface RouteConfig {
  model_provider?: unknown;
  openai_base_url?: unknown;
  model?: unknown;
  model_providers?: Record<string, { base_url?: unknown }>;
}
const string = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** Strip URL credentials/query tokens before anything is returned or cached. */
export function safeApiRoot(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** Only the active provider matters. CLI openai_base_url overrides env for the
 * built-in provider; neither overrides a custom provider's own base_url. */
export function routeFromCodexConfig(config: RouteConfig, env: NodeJS.ProcessEnv): Omit<CodexExecutionRoute, "injectedOpenRouter"> {
  const provider = string(config.model_provider) ?? "openai";
  const base =
    provider === "openai"
      ? (string(config.openai_base_url) ?? string(env.OPENAI_BASE_URL) ?? "https://api.openai.com/v1")
      : string(config.model_providers?.[provider]?.base_url);
  const endpoint = safeApiRoot(base);
  const host = endpoint ? new URL(endpoint).hostname : undefined;
  const route = host === "openrouter.ai" ? "openrouter" : provider === "openai" && host === "api.openai.com" ? "codex" : "unknown";
  return { route, endpoint, model: string(config.model) };
}

/** Config/read, unlike readiness regexes, handles comments, inactive tables,
 * quoting, project layers, profiles and future syntax in the CLI itself.
 * No thread is started; `model/list` is only asked which model is the CLI's
 * default when config names none. We never read auth.json, inspect credential
 * fields or log raw config/stderr; only the route/model projection leaves here.
 * Do not cache completed reads: project/config changes must affect validation
 * immediately. Concurrent identical reads share work only while in flight. */
const inFlight = new Map<string, Promise<Omit<CodexExecutionRoute, "injectedOpenRouter">>>();
export async function resolveCodexExecutionRoute(settings: EffectiveSettings, cwd?: string): Promise<CodexExecutionRoute> {
  const injectedOpenRouter = isCodexRoutedThroughOpenRouter(settings);
  // The probe below reads the user's NATIVE config (our provider block is not
  // injected into it), so config/read and model/list never reach OpenRouter.
  const subscriptionViaOpenRouter = !injectedOpenRouter && isCodexSubscriptionRoutedThroughOpenRouter(settings);
  const env = { ...sanitizeInheritedAgentEnv(process.env), ...getApiEnvOverrides(settings, { sendsNoContent: true }) };
  const override = getCodexExecutablePath(settings);
  let command = override;
  let prefix: string[] = [];
  if (!command) {
    try {
      prefix = [join(dirname(require.resolve("@openai/codex/package.json")), "bin", "codex.js")];
      command = process.execPath;
    } catch {
      command = "codex";
    }
  }
  const baseUrlOverride = settings.codexAuthMode === "api-key" ? settings.codexBaseUrl?.trim() : undefined;
  // Match the SDK's baseUrl translation exactly (a CLI config override, not
  // merely an environment variable; unchanged from SDK 0.153.4 to 0.177.3). No API key is needed for config/read.
  const args = [...prefix, "app-server", ...(baseUrlOverride ? ["--config", `openai_base_url=${JSON.stringify(baseUrlOverride)}`] : [])];
  // Two chats on different API profiles never share a probe, even while one is
  // in flight: the key carries the Codex profile and a digest of the
  // credentials the probe runs with (never the credentials themselves).
  const credentials = createHash("sha256")
    .update(JSON.stringify([env.OPENAI_API_KEY, env.OPENROUTER_API_KEY, settings.codexOpenRouterBaseUrl, settings.codexAuthMode]))
    .digest("hex");
  const profile = effectiveProvenance(settings);
  const codexProfile = profile?.harness === "codex" ? profile.profileId : (settings.activeApiProfiles?.codex ?? "default");
  const key = JSON.stringify([
    command,
    env.CODEX_HOME,
    cwd,
    baseUrlOverride,
    env.OPENAI_BASE_URL,
    injectedOpenRouter,
    subscriptionViaOpenRouter,
    codexProfile,
    credentials,
  ]);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = new Promise((resolve) => {
      const child = spawn(command!, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
      let buffer = "";
      let finished = false;
      // Held while `model/list` runs; a CLI that cannot answer it still yields the route.
      let cliUserAgent: unknown;
      let resolvedRoute: Omit<CodexExecutionRoute, "injectedOpenRouter"> | undefined;
      // Why the config could not be read; recorded on the route when it wasn't.
      let failure: CodexProbeFailure | undefined;
      const fail = (kind: CodexProbeFailure["kind"], message: unknown) => {
        failure ??= { kind, message: sanitizeProbeMessage(kind, message) };
        finish();
      };
      const finish = (
        route: Omit<CodexExecutionRoute, "injectedOpenRouter"> = resolvedRoute ?? { route: "unknown", ...(failure && { probeFailure: failure }) },
      ) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        child.kill();
        resolve(route);
      };
      const timeout = setTimeout(() => fail("timeout", "no answer within 5 seconds"), 5000);
      const send = (value: unknown) => {
        if (!finished) child.stdin.write(JSON.stringify(value) + "\n");
      };
      // A broken pipe means the child is going; its exit (or the timeout) says more.
      child.stdin.on("error", () => {});
      child.on("error", (error) => fail("executable", error.message));
      child.on("exit", (code, signal) => fail("executable", `exited ${signal ? `on ${signal}` : `with code ${code}`} before reading the config`));
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        if (buffer.length > 4 * 1024 * 1024) return fail("protocol", "the reply was too large");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const response = JSON.parse(line);
            if (response.id === 1) {
              if (response.error) return fail("protocol", response.error?.message);
              cliUserAgent = response.result?.userAgent;
              send({ method: "initialized", params: {} });
              send({ id: 2, method: "config/read", params: { includeLayers: false, ...(cwd ? { cwd } : {}) } });
            } else if (response.id === 2) {
              if (response.error) return fail("config", response.error?.message);
              if (!response.result?.config) return fail("protocol", "config/read returned no configuration");
              resolvedRoute = routeFromCodexConfig(response.result.config, env);
              const uiAliasPresence = codexUiAliasPresence(response.result.config);
              if (uiAliasPresence) resolvedRoute.uiAliasPresence = uiAliasPresence;
              const mcpServerNames = codexMcpServerNames(response.result.config);
              if (mcpServerNames) resolvedRoute.mcpServerNames = mcpServerNames;
              else resolvedRoute.probeFailure = { kind: "config", message: "mcp_servers is not a table" };
              resolvedRoute.developerInstructions = codexDeveloperInstructions(response.result.config);
              resolvedRoute.sandboxWorkspaceWrite = codexSandboxWorkspaceWrite(response.result.config);
              if (resolvedRoute.route === "codex") {
                const namespaces = directUiNamespacesFromConfig(cliUserAgent, response.result.config);
                if (namespaces && canSplitCodexUiTools(response.result.config)) {
                  resolvedRoute.directUiNamespaces = namespaces;
                  resolvedRoute.directUiPolicy = "unconfigured";
                  const codeMode = response.result.config.features?.code_mode;
                  if (typeof codeMode === "boolean") resolvedRoute.directUiCodeModeEnabled = codeMode;
                }
              }
              // Only the CLI knows which model it runs unconfigured; the debug
              // catalog carries no default marker. Ask in the same session.
              if (injectedOpenRouter || resolvedRoute.route === "unknown" || resolvedRoute.model) return finish(resolvedRoute);
              send({ id: 3, method: "model/list", params: {} });
            } else if (response.id === 3) {
              const entries: unknown = response.result?.data;
              const chosen = Array.isArray(entries)
                ? (entries as Array<{ isDefault?: unknown; model?: unknown; id?: unknown }>).find((entry) => entry?.isDefault === true)
                : undefined;
              const defaultModel = string(chosen?.model) ?? string(chosen?.id);
              return finish({ ...resolvedRoute!, ...(defaultModel ? { defaultModel } : {}) });
            }
          } catch {
            /* Ignore non-protocol output; never log potentially sensitive data. */
          }
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "callboard-config", version: "1" }, capabilities: { experimentalApi: true } } });
    });
    inFlight.set(key, pending);
    void pending.finally(() => inFlight.delete(key));
  }
  const resolved = await pending;
  if (injectedOpenRouter) {
    // Still inspect effective alias presence for injected alternate routes. Do
    // not leak native route/model/default or direct-only capability into them.
    const endpoint = safeApiRoot(settings.codexOpenRouterBaseUrl?.trim() || OPENROUTER_CODEX_BASE_URL);
    return {
      route: endpoint ? "openrouter" : "unknown",
      endpoint,
      injectedOpenRouter,
      ...(resolved.uiAliasPresence && { uiAliasPresence: resolved.uiAliasPresence }),
      ...(resolved.mcpServerNames && { mcpServerNames: resolved.mcpServerNames }),
      ...(resolved.probeFailure && { probeFailure: resolved.probeFailure }),
      // The user's developer_instructions apply on any provider route.
      ...(resolved.developerInstructions !== undefined && { developerInstructions: resolved.developerInstructions }),
      // The sandbox settings apply on any provider route too.
      ...(resolved.sandboxWorkspaceWrite !== undefined && { sandboxWorkspaceWrite: resolved.sandboxWorkspaceWrite }),
    };
  }
  if (subscriptionViaOpenRouter) {
    // OpenRouter passes the subscription's Responses requests through
    // unchanged, so the reasoning semantics are whatever the user's own config
    // already implies: a native probe ("codex") stays native, and its
    // model/default stay valid. The probe's route is kept as-is otherwise — an
    // "unknown" probe (timeout, no CLI, a config naming a non-OpenAI provider and
    // model like `llama3`) must not be promoted to "codex" and checked against
    // the native catalog. Only the endpoint is ours.
    //
    // Profiles cannot move our provider: verified on codex-cli 0.153.4 that a
    // legacy `profile = "…"` / `[profiles.*]` in config.toml is a hard config
    // error (no run at all), that `<name>.config.toml` profiles load only with
    // `--profile` (Callboard never passes it), and that even with `--profile`
    // the CLI's `-c model_provider=…` override still wins. Same for the full
    // OpenRouter mode's `openrouter` provider.
    //
    // The direct-UI split is withheld: namespace tools are unverified through
    // OpenRouter, and the endpoint is no longer OpenAI's.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { directUiNamespaces, directUiCodeModeEnabled, directUiPolicy, ...rest } = resolved;
    return { ...rest, endpoint: safeApiRoot(OPENROUTER_CODEX_BASE_URL), injectedOpenRouter: false, subscriptionViaOpenRouter: true };
  }
  return { ...resolved, injectedOpenRouter };
}

/** The effective `developer_instructions`, or `null` when the config sets none (or only blank text). */
export function codexDeveloperInstructions(config: unknown): string | null {
  const value = (config as { developer_instructions?: unknown } | null)?.developer_instructions;
  return typeof value === "string" && value.trim() ? value : null;
}

/** Config/read is already our read-only CLI config probe, not an execution
 * transport. Older/unknown binaries and alternate provider routes stay legacy.
 * Never replace a user list we could not read or whose shape we do not know. */
export function directUiNamespacesFromConfig(userAgent: unknown, config: unknown): string[] | undefined {
  const match = typeof userAgent === "string" ? /(?:codex_sdk_ts|codex_cli_rs|callboard-config)\/(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(userAgent) : null;
  if (!match || Number(match[1]) !== 0 || Number(match[2]) < 153 || (Number(match[2]) === 153 && Number(match[3]) < 4)) return undefined;
  if (!config || typeof config !== "object") return undefined;
  const features = (config as { features?: Record<string, unknown> }).features;
  const codeMode = features?.code_mode;
  if (codeMode !== undefined && typeof codeMode !== "boolean" && (!codeMode || typeof codeMode !== "object" || Array.isArray(codeMode))) return undefined;
  // The caller carries a boolean form forward as an explicit enabled leaf.
  if (typeof codeMode === "boolean") return [];
  const list = (codeMode as { direct_only_tool_namespaces?: unknown } | undefined)?.direct_only_tool_namespaces;
  if (list === undefined) return [];
  return Array.isArray(list) && list.every((value) => typeof value === "string") ? [...list] : undefined;
}

/** A namespace split must not escape server-scoped policy. Deliberately do
 * not enumerate/copy policy leaves: enabled/allow/deny lists, default/per-tool
 * approvals and future/unknown fields all remain on the original identity.
 * Any existing entry for an affected identity therefore keeps the run unsplit.
 * Only this non-sensitive proof leaves config/read, never transport/auth data.
 */
export function canSplitCodexUiTools(config: unknown): boolean {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  if (!object(config)) return false;
  const affected = ["callboard-tools", "callboard_tools", "callboard-ui", "callboard_ui"];
  const noAffectedServer = (servers: unknown): boolean => {
    if (servers === undefined) return true;
    if (!object(servers)) return false;
    return !affected.some((name) => Object.hasOwn(servers, name));
  };
  if (!noAffectedServer(config.mcp_servers)) return false;
  // Plugin-provided servers have their own policy tables. Do not assume an
  // affected identity is unconfigured just because the top-level map is empty.
  if (config.plugins !== undefined) {
    if (!object(config.plugins)) return false;
    for (const plugin of Object.values(config.plugins)) {
      if (!object(plugin) || !noAffectedServer(plugin.mcp_servers)) return false;
    }
  }
  if (config.features !== undefined) {
    if (!object(config.features)) return false;
    const mode = config.features.code_mode;
    if (mode !== undefined && typeof mode !== "boolean") {
      if (!object(mode)) return false;
      // Namespace exclusions are also identity-scoped. Their interaction with
      // a renamed namespace is not proven; do not reinterpret that policy.
      const excluded = mode.excluded_tool_namespaces;
      if (excluded !== undefined && (!Array.isArray(excluded) || excluded.length > 0)) return false;
    }
  }
  return true;
}

/** The effective config's MCP server names, for disabling them all. Undefined when the shape is unknown. */
export function codexMcpServerNames(config: unknown): string[] | undefined {
  if (!config || typeof config !== "object" || Array.isArray(config)) return undefined;
  const servers = (config as { mcp_servers?: unknown }).mcp_servers;
  if (servers === undefined || servers === null) return [];
  if (typeof servers !== "object" || Array.isArray(servers)) return undefined;
  return Object.keys(servers);
}

/** config/read's effective map tells us whether an enabled-only override has
 * a transport to inherit. Undefined is unknown, NOT evidence of absence. */
export function codexUiAliasPresence(config: unknown): CodexUiAliasPresence | undefined {
  if (!config || typeof config !== "object" || Array.isArray(config)) return undefined;
  const servers = (config as { mcp_servers?: unknown }).mcp_servers;
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) return undefined;
  return {
    "callboard-ui": !!servers && Object.hasOwn(servers, "callboard-ui"),
    callboard_ui: !!servers && Object.hasOwn(servers, "callboard_ui"),
  };
}
