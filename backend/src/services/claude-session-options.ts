/**
 * Session option builders for `sendMessage`: the plugin descriptors, the
 * plugin-embedded MCP server configs, and the plugin hook callbacks handed to
 * every provider query. Pure reads of plugin/app-plugin/custom-skill state —
 * nothing here touches a session.
 *
 * Moved out of claude.ts verbatim; claude.ts re-exports the names its existing
 * importers (and tests) know it by.
 */
import { execFile } from "child_process";
import { accessSync, constants as fsConstants, statSync } from "fs";
import { resolve, isAbsolute, delimiter as pathDelimiter, join as pathJoin } from "path";
import type { McpServerConfig, SpaceAgentScope } from "shared/types/index.js";
import type {
  HookEvent,
  HookCallbackMatcher,
  HookCallback,
  HookInput,
  HookJSONOutput,
  PermissionResult,
  SdkPluginConfig,
} from "../agents/adapters/claude-code/types.js";
import { getPluginsForDirectory, type Plugin } from "./plugins.js";
import { getEnabledAppPlugins, getEnabledMcpServers } from "./app-plugins.js";
import { customSkillsService, CUSTOM_SKILLS_PLUGIN_NAME } from "./custom-skills-service.js";
import { appPluginInScope, scopedAppPlugins } from "./space-agent-scope.js";
import { sanitizeInheritedAgentEnv } from "../agents/agentEnvPolicy.js";
import { hooklessPluginDir } from "./app-plugin-hookless.js";
import { pluginHookSources } from "./app-plugin-hook-sources.js";
import { pluginProtectionProblem } from "./plugin-protection.js";
import { createLogger } from "../utils/logger.js";

// Same module label as claude.ts so these lines read exactly as before the move.
const log = createLogger("claude");

/** An SDK plugin descriptor. `name` is not in the SDK's type but has always been sent. */
export type PluginDescriptor = SdkPluginConfig & { name: string };

/** A plugin-embedded MCP server in the shape handed to the SDK: stdio, or HTTP/SSE by URL. */
export type PluginMcpServerConfig =
  | { command: string | undefined; args: string[]; env?: Record<string, string> }
  | { type: "sse" | "http"; url: string | undefined; headers?: Record<string, string>; env?: Record<string, string> };

/**
 * Build plugin configuration for Claude SDK from active plugin IDs.
 * Merges per-directory plugins with enabled app-wide plugins.
 * Per-directory plugins take precedence over app-wide plugins with the same name.
 */
export function buildPluginOptions(folder: string, activePluginIds?: string[], scope?: SpaceAgentScope): PluginDescriptor[] {
  const sdkPlugins: PluginDescriptor[] = [];
  const includedNames = new Set<string>();

  // Per-directory plugins (existing behavior)
  if (activePluginIds && activePluginIds.length > 0) {
    try {
      const plugins = getPluginsForDirectory(folder);
      const activePlugins = plugins.filter((p: Plugin) => activePluginIds.includes(p.id));

      for (const plugin of activePlugins) {
        sdkPlugins.push({
          type: "local",
          path: plugin.manifest.source,
          name: plugin.manifest.name,
        });
        includedNames.add(plugin.manifest.name);
      }
    } catch (error) {
      log.warn(`Failed to build per-directory plugin options: ${error}`);
    }
  }

  // App-wide plugins (always included if enabled in settings)
  try {
    // A space's agent scope is an allowlist over the app-wide set: a plugin it
    // does not name stays off in that space's chats (per-directory plugins the
    // user ticked for this chat are an explicit choice and are not filtered).
    const appPlugins = scopedAppPlugins(scope);
    for (const appPlugin of appPlugins) {
      // Deduplicate: per-directory plugins take precedence
      if (!includedNames.has(appPlugin.manifest.name)) {
        // A folder whose protection can't be built (plugin-protection.ts) is
        // left out: an agent might be able to change what it runs.
        const problem = pluginProtectionProblem(appPlugin.pluginPath);
        if (problem) {
          logOnce(
            `${appPlugin.pluginPath}|unprotectable`,
            `Plugin ${appPlugin.manifest.name} is left out of the session: its folder can't be protected from agent writes (${problem})`,
          );
          continue;
        }
        // Callboard runs an app plugin's hooks itself (buildHookOptions,
        // buildPermissionRequestGate); the CLI gets the plugin without them.
        const path = hooklessPluginDir(appPlugin.pluginPath);
        if (path === null) continue;
        sdkPlugins.push({
          type: "local",
          path,
          name: appPlugin.manifest.name,
        });
        includedNames.add(appPlugin.manifest.name);
      }
    }
  } catch (error) {
    log.warn(`Failed to build app-wide plugin options: ${error}`);
  }

  // Callboard custom skills — a synthetic plugin, so the Claude Code SDK loads
  // them through the same path as any other local plugin: this descriptor goes
  // into `options.plugins` below, the CLI loads the directory, and the skills
  // surface as `callboard:<name>`. Null when no custom skills exist.
  //
  // This is the only consumer of the descriptor. pi reaches the same skills by
  // a different door — `customSkillsService.getSkillsDir()` into pi's
  // `additionalSkillPaths` (agents/adapters/pi/optionsAdapter.ts) — because it
  // has no plugin concept at all.
  try {
    const customSkillsDir = customSkillsService.getPluginDir(scope?.skills);
    if (customSkillsDir && !includedNames.has(CUSTOM_SKILLS_PLUGIN_NAME)) {
      sdkPlugins.push({
        type: "local",
        path: customSkillsDir,
        name: CUSTOM_SKILLS_PLUGIN_NAME,
      });
      includedNames.add(CUSTOM_SKILLS_PLUGIN_NAME);
    }
  } catch (error) {
    log.warn(`Failed to build custom-skills plugin options: ${error}`);
  }

  return sdkPlugins;
}

/**
 * Build MCP server configuration for Claude SDK from enabled plugin-embedded MCP servers.
 */
function resolveEnvReferences(env: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    // Resolve ${VAR_NAME} references from process.env
    const match = value.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
    if (match) {
      resolved[key] = process.env[match[1]] || "";
    } else {
      resolved[key] = value;
    }
  }
  return resolved;
}

/**
 * Resolve ${CLAUDE_PLUGIN_ROOT} and relative paths in MCP server command/args.
 *
 * Two base directories, because the two substitutions mean different things:
 *   - `${CLAUDE_PLUGIN_ROOT}` is by definition the PLUGIN root, so it expands to
 *     `pluginPath` when we know it.
 *   - A bare relative path in a .mcp.json is relative to that file, so it
 *     resolves against `mcpJsonDir`.
 * They coincide for the common layout (.mcp.json sits at the plugin root) and
 * each falls back to the other when only one is known.
 *
 * `args` and `command` are NOT interchangeable, and neither is unconditionally
 * a path.
 *
 * For `command` the rule is execvp(3)'s own: a command containing a path
 * separator is a path; a bare name is looked up on PATH and must pass through
 * untouched. Getting that wrong is what this function used to do —
 * `"command": "node"` was rewritten to `<plugin-dir>/node`, which does not
 * exist, so the server died with ENOENT and took its tools out of the session.
 *
 * For `args`, most are paths, but flags and package specs are not: `npx -y
 * @scope/pkg` was being rewritten to `<plugin-dir>/-y <plugin-dir>/@scope/pkg`.
 * Anything that cannot be a relative path — a leading `-`, a leading `@` (npm
 * scope), or a URL — is left alone; everything else keeps being anchored to the
 * base dir, so bare relative paths like `dist/server.js` still resolve.
 *
 * Together these break every .mcp.json using a bare interpreter (node, npx,
 * python3, uvx, bun, deno), which is the overwhelming majority of them.
 */
export function resolveServerPaths(server: McpServerConfig, pluginPath?: string): { command?: string; args?: string[] } {
  const pluginRoot = pluginPath || server.mcpJsonDir;
  const relativeBase = server.mcpJsonDir || pluginPath;
  if (!pluginRoot || !relativeBase) return { command: server.command, args: server.args };

  const substitute = (value: string): string => value.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginRoot);

  // A flag, an npm scope, or a URL is never a relative path — anchoring one
  // produces nonsense like `<plugin-dir>/-y`.
  const isNotAPath = (value: string): boolean => value.startsWith("-") || value.startsWith("@") || value.includes("://");

  const resolveArg = (value: string): string => {
    const replaced = substitute(value);
    if (isNotAPath(replaced)) return replaced;
    return isAbsolute(replaced) ? replaced : resolve(relativeBase, replaced);
  };

  // Commands are program names unless they look like a path.
  const resolveCommand = (value: string): string => {
    const replaced = substitute(value);
    // No separator → bare program name → leave it for PATH lookup.
    if (!replaced.includes("/")) return replaced;
    return isAbsolute(replaced) ? replaced : resolve(relativeBase, replaced);
  };

  return {
    command: server.command ? resolveCommand(server.command) : server.command,
    args: server.args?.map(resolveArg),
  };
}

/**
 * Is `command` something we can actually exec — an executable file at a path, or
 * a bare name present on PATH?
 *
 * Purely advisory. A stdio server that fails to spawn is already isolated by the
 * SDK (its siblings and the in-process servers stay connected), but the failure
 * is invisible from callboard's side: the CLI reports `status: "failed"` on its
 * init message, which callboard does not consume, so the only evidence is the
 * absence of tools the log has already claimed to inject. This turns that into a
 * named warning at build time.
 */
export function isCommandLaunchable(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const isExecutableFile = (candidate: string): boolean => {
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  // Anything with a separator is a path, per the same rule resolveServerPaths uses.
  if (command.includes("/")) return isExecutableFile(command);

  const pathEntries = (env.PATH || "").split(pathDelimiter).filter(Boolean);
  return pathEntries.some((dir) => isExecutableFile(pathJoin(dir, command)));
}

/**
 * The enabled third-party MCP servers for a session.
 *
 * No allow-list entry: enabling a server is consent to having it, not to its
 * tools running past the chat's policy. They used to be pre-approved with
 * `mcp__<name>__*`, which the SDK applies before `canUseTool` runs, so a chat
 * that denied `codeExecution` still ran them unasked. A server picks its own
 * tool names, so nothing can be inferred from them: every call reaches
 * `canUseTool` and is gated at `codeExecution` (`categorizeClaudeTool`).
 */
export function buildMcpServerOptions(
  scope?: SpaceAgentScope,
): { mcpServers: Record<string, PluginMcpServerConfig>; resolvedEnvVars: Record<string, string> } | undefined {
  try {
    // Same allowlist as buildPluginOptions: a plugin the space's scope leaves
    // out contributes no MCP servers either (e.g. Slack off in "Personal").
    const mcpServers = getEnabledMcpServers().filter((server) => appPluginInScope(scope, server.sourcePluginId));
    if (mcpServers.length === 0) return undefined;

    // Build a map of plugin ID → plugin path for resolving MCP server paths
    const appPlugins = getEnabledAppPlugins();
    const pluginPathMap = new Map<string, string>();
    // A plugin whose folder can't be protected starts no servers (plugin-protection.ts).
    const unprotectable = new Set<string>();
    for (const plugin of appPlugins) {
      pluginPathMap.set(plugin.id, plugin.pluginPath);
      if (pluginProtectionProblem(plugin.pluginPath)) unprotectable.add(plugin.id);
    }

    const serverConfig: Record<string, PluginMcpServerConfig> = {};
    // Collect all resolved env vars so they can be propagated to the CLI subprocess.
    // Plugins loaded by the CLI re-read .mcp.json and resolve ${VAR} templates from
    // process.env, so we must ensure these vars are present in the subprocess environment.
    const resolvedEnvVars: Record<string, string> = {};

    for (const server of mcpServers) {
      if (server.sourcePluginId && unprotectable.has(server.sourcePluginId)) {
        logOnce(
          `${server.sourcePluginId}|${server.name}|unprotectable`,
          `MCP server "${server.name}" (plugin ${server.sourcePluginId}) is not started: its plugin folder can't be protected from agent writes`,
        );
        continue;
      }
      const resolvedEnv = server.env ? resolveEnvReferences(server.env) : undefined;
      if (resolvedEnv) {
        Object.assign(resolvedEnvVars, resolvedEnv);
      }
      if (server.type === "stdio") {
        const pluginPath = pluginPathMap.get(server.sourcePluginId);
        const { command, args } = resolveServerPaths(server, pluginPath);
        if (command && !isCommandLaunchable(command)) {
          log.warn(
            `MCP server "${server.name}" (plugin ${server.sourcePluginId}) has an unlaunchable command "${command}" — ` +
              `it will fail to start and its mcp__${server.name}__* tools will be absent from the session`,
          );
        }
        serverConfig[server.name] = {
          command,
          args: args || [],
          ...(resolvedEnv && { env: resolvedEnv }),
        };
      } else {
        // HTTP/SSE type
        serverConfig[server.name] = {
          type: server.type,
          url: server.url,
          ...(server.headers && { headers: server.headers }),
          ...(resolvedEnv && { env: resolvedEnv }),
        };
      }
    }

    if (Object.keys(serverConfig).length === 0) return undefined;

    return { mcpServers: serverConfig, resolvedEnvVars };
  } catch (error) {
    log.warn(`Failed to build MCP server options: ${error}`);
    return undefined;
  }
}

/**
 * `CALLBOARD_*` variables a hook command may still see. Empty: nothing a hook
 * needs is a callboard variable. A hook gets the plugin and project paths below.
 */
const HOOK_ENV_CALLBOARD_ALLOWLIST: ReadonlySet<string> = new Set<string>();

/**
 * The environment a plugin hook command runs with: the same filtered daemon
 * environment the agent's own CLI inherits (`sanitizeInheritedAgentEnv`, so no
 * callboard or drawlatch secrets), minus every `CALLBOARD_*` variable not on
 * {@link HOOK_ENV_CALLBOARD_ALLOWLIST} (so a callboard variable added later is
 * out of hooks by default), plus the two variables Claude Code gives a plugin
 * hook. Nothing is added on top: no API overrides and no resolved MCP server
 * env, so a hook never sees more than the agent itself could.
 */
export function hookEnv(pluginPath: string, cwd: string): NodeJS.ProcessEnv {
  const env = sanitizeInheritedAgentEnv(process.env);
  for (const key of Object.keys(env)) {
    if (key.startsWith("CALLBOARD_") && !HOOK_ENV_CALLBOARD_ALLOWLIST.has(key)) delete env[key];
  }
  delete env.CLAUDECODE;
  return { ...env, CLAUDE_PLUGIN_ROOT: pluginPath, CLAUDE_PROJECT_DIR: cwd };
}

/** Where a plugin hook comes from, for log lines and errors (never the command text). */
interface HookSource {
  plugin: string;
  event: string;
}

/**
 * What exit code 2 means, as in Claude Code: block the action the event
 * guards, with stderr as the reason.
 */
function blockingOutput(event: string, stderr: string): HookJSONOutput {
  const reason = stderr.trim() || "Blocked by a plugin hook";
  if (event === "PreToolUse") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
  }
  return { decision: "block", reason };
}

/** A hook command that failed: `reason` says how, never with the command text. */
class HookFailure extends Error {
  constructor(
    label: string,
    readonly reason: string,
  ) {
    super(`Plugin hook ${label} ${reason}`);
  }
}

/** What a hook command that did not fail produced: a JSON object (`{}` for none), or exit 2's stderr. */
type HookRun = { output: Record<string, unknown> } | { exit2: string };

/** How long a hook command may run, in seconds, when neither its entry nor its matcher says. */
const DEFAULT_HOOK_TIMEOUT_S = 60;
/**
 * Added to the longest hook timeout to give the SDK's own matcher timeout.
 * Our kill must fire first: the SDK's timeout blocks the call whatever
 * `onFailure` says, so with equal timers an explicit `"continue"` would block
 * or not depending on which timer won.
 */
const SDK_MATCHER_TIMEOUT_MARGIN_S = 5;

/**
 * Run one hook command in the chat's folder, with `payload` as JSON on stdin.
 *
 * - Exit 0: a JSON object on stdout is the hook's output; empty or plain-text
 *   stdout is no decision (`{}`), as in Claude Code.
 * - Exit 2: `{ exit2: stderr }`, the event's blocking answer.
 * - Every other outcome rejects with a {@link HookFailure}: another exit code,
 *   a spawn error, a timeout, an abort, stdout over the buffer, or stdout that
 *   starts like JSON but isn't a JSON object.
 *
 * A command that exits without reading its input closes the pipe under our
 * write; that EPIPE is contained, and the exit code alone decides.
 */
function runHookCommand(
  command: string,
  pluginPath: string,
  cwd: string,
  label: string,
  hookTimeout: number | undefined,
  payload: unknown,
  signal: AbortSignal,
): Promise<HookRun> {
  return new Promise<HookRun>((resolvePromise, rejectPromise) => {
    // The exec callback and the abort listener can both fire: settle once.
    let settled = false;
    const succeed = (run: HookRun) => {
      if (settled) return;
      settled = true;
      resolvePromise(run);
    };
    const fail = (reason: string) => {
      if (settled) return;
      settled = true;
      log.warn(`Plugin hook ${label} failed: ${reason}`);
      rejectPromise(new HookFailure(label, reason));
    };

    if (signal.aborted) {
      fail("was aborted");
      return;
    }
    const timeout = hookTimeoutSeconds(hookTimeout, undefined) * 1000;
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile("bash", ["-c", command], { cwd, env: hookEnv(pluginPath, cwd), timeout }, (error, stdout, stderr) => {
        if (error) {
          const code = (error as { code?: unknown }).code;
          if (code === 2) {
            succeed({ exit2: String(stderr) });
            return;
          }
          if (signal.aborted) fail("was aborted");
          // Checked before `killed`: execFile kills a command whose output overflows, too.
          else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fail("produced more output than callboard reads");
          else if ((error as { killed?: boolean }).killed) fail(`timed out or was killed (${(error as { signal?: string }).signal ?? "no signal"})`);
          else if (typeof code === "number") fail(`exited with code ${code}`);
          else fail(`could not run (${typeof code === "string" ? code : error.message})`);
          return;
        }
        const out = String(stdout).trim();
        if (!out.startsWith("{")) {
          succeed({ output: {} });
          return;
        }
        let result: unknown;
        try {
          result = JSON.parse(out);
        } catch {
          fail("returned malformed output");
          return;
        }
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          fail("returned malformed output");
          return;
        }
        succeed({ output: result as Record<string, unknown> });
      });
    } catch (error) {
      // execFile throws synchronously for some bad options (a NUL byte in the env).
      fail(`could not run (${(error as { code?: string }).code ?? (error as Error).message})`);
      return;
    }

    signal.addEventListener(
      "abort",
      () => {
        child.kill();
        fail("was aborted");
      },
      { once: true },
    );

    if (child.stdin) {
      // A hook that exits without reading its input (`touch marker`, `exit 0`)
      // closes the pipe under this write. Without a listener that EPIPE is an
      // uncaught exception in the daemon; the exit itself is handled above.
      child.stdin.on("error", (err) => log.debug(`Hook stdin closed early: ${label} — ${err.message}`));
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    }
  });
}

/**
 * Create a HookCallback that runs a shell command in the chat's folder
 * ({@link runHookCommand}). Exit 2 resolves to the event's blocking answer
 * (`blockingOutput`); every failure rejects, and the SDK applies the
 * matcher's `onFailure`. For PreToolUse that is always set, `"block"` unless
 * the plugin says `"continue"` ({@link effectiveOnFailure}), and the SDK also
 * blocks on output that fails its own validation. A PreToolUse `"ask"`
 * stashes its reason for canUseTool.
 */
function createCommandHookCallback(
  command: string,
  pluginPath: string,
  cwd: string,
  source: HookSource,
  hookTimeout?: number,
  hookAskOverride?: { reason: string },
): HookCallback {
  const label = `${source.plugin}/${source.event}`;
  return async (input: HookInput, toolUseId: string | undefined, { signal }: { signal: AbortSignal }) => {
    const run = await runHookCommand(command, pluginPath, cwd, label, hookTimeout, { ...input, tool_use_id: toolUseId }, signal);
    if ("exit2" in run) return blockingOutput(source.event, run.exit2);
    const output = run.output as HookJSONOutput & { hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown } };
    // When a hook returns permissionDecision "ask", stash the reason
    // so canUseTool can skip auto-approval and prompt the user.
    if (hookAskOverride && output.hookSpecificOutput?.permissionDecision === "ask") {
      const reason = output.hookSpecificOutput.permissionDecisionReason;
      hookAskOverride.reason = typeof reason === "string" && reason ? reason : "Hook requested user approval";
    }
    return output;
  };
}

/** The events whose hooks guard a call: a failure there blocks unless the matcher says `"continue"`. */
const BLOCK_BY_DEFAULT_EVENTS: ReadonlySet<string> = new Set(["PreToolUse", "PermissionRequest"]);

/**
 * A matcher's `onFailure`, as callboard applies it. An explicit `"continue"`
 * or `"block"` is kept and an unrecognised value is `"block"` (as the SDK's
 * own check). Absent, PreToolUse and PermissionRequest hooks block; every
 * other event keeps the SDK's default (warn and go on).
 *
 * Exported for tests.
 */
export function effectiveOnFailure(event: string, value: unknown, label: string): "continue" | "block" | undefined {
  if (value === "continue" || value === "block") return value;
  if (value !== undefined) {
    log.warn(`Plugin hook matcher ${label} has an unrecognised onFailure ${JSON.stringify(value)}; treating it as "block"`);
    return "block";
  }
  return BLOCK_BY_DEFAULT_EVENTS.has(event) ? "block" : undefined;
}

/** One hook of a matcher: a command callboard runs, or one it can't run (a guard that always fails). */
type HookEntry = { command: string; timeout: number } | { unsupported: string; type: string };

/** One matcher from any of a plugin's hook sources, its hooks normalised. */
interface PluginMatcher {
  plugin: ReturnType<typeof scopedAppPlugins>[number];
  pluginName: string;
  event: string;
  matcher: unknown;
  onFailure: unknown;
  entries: HookEntry[];
}

/** Log lines already written about hooks callboard can't run, so each is written once per daemon. */
const loggedUnsupported = new Set<string>();

function logOnce(key: string, message: string): void {
  if (loggedUnsupported.has(key)) return;
  loggedUnsupported.add(key);
  log.warn(message);
}

/**
 * A hook's timeout in seconds: its entry's, else its matcher's, else the
 * default. A value that isn't a positive finite number counts as unset:
 * `execFile` reads a timeout of 0 as "never", which would let a hook hold a
 * call (or a permission decision) open for as long as it likes.
 *
 * Exported for tests.
 */
export function hookTimeoutSeconds(entry: unknown, matcher: unknown): number {
  const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  return valid(entry) ? entry : valid(matcher) ? matcher : DEFAULT_HOOK_TIMEOUT_S;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Every hook matcher of the plugins in scope, from every source
 * (app-plugin-hook-sources.ts), each hook either a command to run or one
 * callboard can't run.
 *
 * A PreToolUse or PermissionRequest hook callboard can't run (a type other
 * than `command`, an unreadable entry or matcher, hooks `modules`, a source
 * that can't be read) is kept as a guard that always fails: it blocks every
 * matching call unless its matcher says `"onFailure": "continue"`. Where the
 * matcher can't be read, the guard covers every tool. Hooks for other events
 * that can't run are dropped. Each is logged once.
 */
function* pluginMatchers(scope: SpaceAgentScope | undefined): Generator<PluginMatcher> {
  for (const plugin of scopedAppPlugins(scope)) {
    const pluginName = plugin.manifest?.name ?? plugin.id;
    const failingGuards = function* (where: string, reason: string, type: string): Generator<PluginMatcher> {
      for (const event of BLOCK_BY_DEFAULT_EVENTS) {
        logOnce(
          `${pluginName}|${where}|${event}|${reason}`,
          `Plugin hook ${pluginName}/${event} (${where}, every tool): ${reason}, so every tool call is blocked`,
        );
        yield { plugin, pluginName, event, matcher: undefined, onFailure: undefined, entries: [{ unsupported: reason, type }] };
      }
    };
    // A folder that can't be protected (plugin-protection.ts): none of its hooks run, and its guards fail.
    const problem = pluginProtectionProblem(plugin.pluginPath);
    if (problem) {
      yield* failingGuards("the plugin folder", `its folder can't be protected from agent writes (${problem})`, "unprotectable");
      continue;
    }
    for (const source of pluginHookSources(plugin)) {
      if (source.unusable) {
        yield* failingGuards(source.where, source.unusable, "unreadable");
        continue;
      }
      if (!isPlainObject(source.hooks)) {
        yield* failingGuards(source.where, `the hooks in ${source.where} are not an object`, "unreadable");
        continue;
      }
      for (const [event, matchers] of Object.entries(source.hooks)) {
        const guard = BLOCK_BY_DEFAULT_EVENTS.has(event);
        const where = `${source.where}, ${event}`;
        if (!Array.isArray(matchers)) {
          if (guard) {
            logOnce(
              `${pluginName}|${where}|list`,
              `Plugin hook ${pluginName}/${event} (${source.where}): its matchers are not a list, so every tool call is blocked`,
            );
            yield {
              plugin,
              pluginName,
              event,
              matcher: undefined,
              onFailure: undefined,
              entries: [{ unsupported: "its matchers can't be read", type: "unreadable" }],
            };
          } else logOnce(`${pluginName}|${where}|list`, `Plugin hook ${pluginName}/${event} (${source.where}): its matchers are not a list; dropped`);
          continue;
        }
        for (const [i, raw] of (matchers as unknown[]).entries()) {
          // One malformed matcher must not drop every other plugin's hooks.
          if (!isPlainObject(raw) || !Array.isArray(raw.hooks)) {
            if (guard) {
              logOnce(
                `${pluginName}|${where}|${i}`,
                `Plugin hook ${pluginName}/${event} (${source.where}, matcher #${i + 1}): the matcher can't be read, so every tool call is blocked`,
              );
              yield {
                plugin,
                pluginName,
                event,
                matcher: undefined,
                onFailure: undefined,
                entries: [{ unsupported: "a hook matcher can't be read", type: "unreadable" }],
              };
            } else logOnce(`${pluginName}|${where}|${i}`, `Skipping a malformed hook matcher in ${pluginName}/${event} (${source.where})`);
            continue;
          }
          // A matcher the CLI can't use would make the SDK refuse the session
          // (not a string) or never call the hook (an invalid regex): a guard's
          // hooks run for every tool instead; another event's are dropped.
          const why = unusableMatcher(raw.matcher);
          let matcher: unknown = raw.matcher;
          if (why) {
            const shown = JSON.stringify(raw.matcher)?.slice(0, 80) ?? String(raw.matcher);
            if (!guard) {
              logOnce(
                `${pluginName}|${where}|${i}|matcher`,
                `Plugin hook ${pluginName}/${event} (${source.where}): matcher ${shown} ${why}; its hooks are dropped`,
              );
              continue;
            }
            logOnce(
              `${pluginName}|${where}|${i}|matcher`,
              `Plugin hook ${pluginName}/${event} (${source.where}): matcher ${shown} ${why}, so its hooks run for every tool`,
            );
            matcher = undefined;
          }
          const matcherText = JSON.stringify(matcher ?? "*");
          const continues = guard && raw.onFailure === "continue";
          const entries: HookEntry[] = [];
          for (const [j, entry] of (raw.hooks as unknown[]).entries()) {
            const e = isPlainObject(entry) ? entry : undefined;
            if (e && e.type === "command" && typeof e.command === "string" && e.command) {
              entries.push({ command: e.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, plugin.pluginPath), timeout: hookTimeoutSeconds(e.timeout, raw.timeout) });
              continue;
            }
            const type = !e ? "unreadable" : typeof e.type === "string" ? e.type : JSON.stringify(e.type ?? null);
            const reason = !e
              ? "the hook entry can't be read"
              : e.type === "command"
                ? "the command hook has no command"
                : `hook type ${type} is not supported`;
            const key = `${pluginName}|${where}|${i}|${j}`;
            const head = `Plugin hook ${pluginName}/${event} (${source.where}, matcher ${matcherText}, type ${type})`;
            if (!guard) {
              logOnce(key, `${head}: ${reason}; dropped`);
              continue;
            }
            logOnce(
              key,
              continues
                ? `${head}: ${reason}; its matcher's onFailure is "continue", so matching tool calls go ahead`
                : `${head}: ${reason}, so matching tool calls are blocked`,
            );
            entries.push({ unsupported: reason, type });
          }
          if (entries.length > 0) yield { plugin, pluginName, event, matcher, onFailure: raw.onFailure, entries };
        }
      }
    }
  }
}

/**
 * Why a hook matcher can't be used as the CLI would use it, or `undefined`
 * when it can: absent, or a string the CLI reads as names or as a valid
 * regular expression ({@link hookMatcherSelects}).
 */
function unusableMatcher(matcher: unknown): string | undefined {
  if (matcher === undefined || matcher === null) return undefined;
  if (typeof matcher !== "string") return "is not a string";
  const m = matcher.trim();
  if (m === "" || m === "*" || /^[A-Za-z0-9_|]+$/.test(m)) return undefined;
  try {
    new RegExp(m);
    return undefined;
  } catch {
    return "is not a valid regular expression";
  }
}

/** A HookCallback for a hook callboard can't run: it always fails, and the SDK applies the matcher's onFailure. */
function createFailingHookCallback(label: string, reason: string): HookCallback {
  return async () => {
    throw new HookFailure(label, `can't run: ${reason}`);
  };
}

export interface HookOptionsInput {
  /** The chat's space scope: only plugins it admits contribute hooks (as for descriptors and MCP servers). */
  scope?: SpaceAgentScope;
  /** The chat's folder: hook commands run there, and get it as `CLAUDE_PROJECT_DIR`. */
  cwd: string;
  /** Shared with canUseTool: a PreToolUse hook's "ask" stashes its reason here. */
  hookAskOverride?: { reason: string };
}

/**
 * Build SDK hooks from the hook configurations of the enabled app plugins in
 * the chat's space scope. Merges hooks across plugins by event type,
 * resolving ${CLAUDE_PLUGIN_ROOT} in commands.
 *
 * PermissionRequest is not among them: the CLI asks canUseTool and its
 * PermissionRequest hooks at once and takes the first answer, so a hook's deny
 * (or failure) would only count when callboard's policy was slower. Those
 * hooks run inside canUseTool instead ({@link buildPermissionRequestGate}).
 */
export function buildHookOptions(opts: HookOptionsInput): Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined {
  try {
    const mergedHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {};
    let hookCount = 0;

    for (const { plugin, pluginName, event, matcher, onFailure: rawOnFailure, entries } of pluginMatchers(opts.scope)) {
      if (event === "PermissionRequest") continue;
      const label = `${pluginName}/${event}`;
      const callbacks = entries.map((e) =>
        "command" in e
          ? createCommandHookCallback(e.command, plugin.pluginPath, opts.cwd, { plugin: pluginName, event }, e.timeout, opts.hookAskOverride)
          : createFailingHookCallback(label, e.unsupported),
      );
      hookCount += callbacks.length;
      const onFailure = effectiveOnFailure(event, rawOnFailure, label);
      const longest = Math.max(...entries.map((e) => ("command" in e ? e.timeout : DEFAULT_HOOK_TIMEOUT_S)));
      (mergedHooks[event as HookEvent] ??= []).push({
        matcher: matcher as string | undefined,
        hooks: callbacks,
        timeout: longest + SDK_MATCHER_TIMEOUT_MARGIN_S,
        ...(onFailure && { onFailure }),
      });
    }

    if (hookCount === 0) return undefined;
    log.info(`Built ${hookCount} hook callback(s) from enabled plugins`);
    return mergedHooks;
  } catch (error) {
    log.warn(`Failed to build hook options: ${error}`);
    return undefined;
  }
}

/**
 * Whether a hook matcher selects `toolName`, by Claude Code's rules (checked
 * against the bundled CLI's PreToolUse matching in claude.pluginHooks.sdk.test.ts):
 * absent, empty or `*` selects every tool; letters, digits, `_` and `|` are a
 * list of exact names; anything else is an unanchored regular expression.
 *
 * A matcher Claude Code could not use (not a string, or an invalid regular
 * expression) selects every tool here: these hooks can only deny, so running
 * one too many is the safe side.
 *
 * Exported for tests.
 */
export function hookMatcherSelects(matcher: unknown, toolName: string): boolean {
  if (matcher === undefined || matcher === null) return true;
  if (typeof matcher !== "string") return true;
  const m = matcher.trim();
  if (m === "" || m === "*") return true;
  if (/^[A-Za-z0-9_|]+$/.test(m)) return m.split("|").includes(toolName);
  try {
    return new RegExp(m).test(toolName);
  } catch {
    return true; // pluginMatchers has already logged it, and normalised it away
  }
}

/** A deny, as canUseTool returns it. */
type PermissionDeny = Extract<PermissionResult, { behavior: "deny" }>;

/**
 * What a PermissionRequest hook's JSON output means for the call: a deny,
 * nothing (`undefined`, including a hook's allow), or `"malformed"`.
 */
function permissionRequestVerdict(output: Record<string, unknown>, label: string): PermissionDeny | undefined | "malformed" {
  const { hookSpecificOutput: specific, decision, reason, stopReason } = output;
  if (output.continue !== undefined && typeof output.continue !== "boolean") return "malformed";
  if (decision !== undefined && decision !== "approve" && decision !== "block") return "malformed";
  let hookDecision: { behavior?: unknown; message?: unknown; interrupt?: unknown } | undefined;
  if (specific !== undefined) {
    if (!specific || typeof specific !== "object" || Array.isArray(specific)) return "malformed";
    const s = specific as { hookEventName?: unknown; decision?: unknown };
    if (s.hookEventName !== "PermissionRequest") return "malformed";
    if (s.decision !== undefined) {
      if (!s.decision || typeof s.decision !== "object" || Array.isArray(s.decision)) return "malformed";
      hookDecision = s.decision as typeof hookDecision;
      if (hookDecision!.behavior !== "allow" && hookDecision!.behavior !== "deny") return "malformed";
    }
  }
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const fallback = `Denied by plugin hook ${label}`;
  if (output.continue === false) return { behavior: "deny", message: text(stopReason) ?? text(reason) ?? fallback, interrupt: true };
  if (hookDecision?.behavior === "deny")
    return { behavior: "deny", message: text(hookDecision.message) ?? fallback, interrupt: hookDecision.interrupt === true };
  if (decision === "block") return { behavior: "deny", message: text(reason) ?? fallback, interrupt: false };
  return undefined;
}

/**
 * Evaluates the chat's app-plugin PermissionRequest hooks for one tool call.
 * Resolves to a deny, or `undefined` (no hook denied; callboard's policy decides).
 */
export type PermissionRequestGate = (
  toolName: string,
  input: Record<string, unknown>,
  ctx: { signal: AbortSignal; suggestions?: readonly unknown[]; toolUseID?: string },
) => Promise<PermissionDeny | undefined>;

/**
 * The chat's app-plugin PermissionRequest hooks, as a check canUseTool runs
 * before its own policy (Claude Code chats only; `undefined` when no plugin
 * in scope has one). Every hook whose matcher selects the tool runs, in
 * parallel, with the same environment, folder, stdin handling and timeouts as
 * the SDK-run hooks, and the first deny in plugin order wins:
 *
 * - exit 2 denies, with stderr as the message;
 * - `hookSpecificOutput.decision.behavior: "deny"`, the legacy
 *   `decision: "block"`, and `continue: false` deny;
 * - a failure ({@link runHookCommand}), or output of the wrong shape, denies
 *   unless the matcher's `onFailure` is `"continue"`, when it is only logged.
 *
 * A hook's allow is no decision: hooks narrow what callboard's permissions
 * allow, never widen it (as H-01 treats PreToolUse allows).
 */
export function buildPermissionRequestGate(opts: { scope?: SpaceAgentScope; cwd: string }): PermissionRequestGate | undefined {
  const hooks: { label: string; pluginPath: string; matcher: unknown; entry: HookEntry; onFailure: "continue" | "block" }[] = [];
  try {
    for (const { plugin, pluginName, event, matcher, onFailure: rawOnFailure, entries } of pluginMatchers(opts.scope)) {
      if (event !== "PermissionRequest") continue;
      const label = `${pluginName}/${event}`;
      const onFailure = effectiveOnFailure(event, rawOnFailure, label) ?? "block";
      for (const entry of entries) hooks.push({ label, pluginPath: plugin.pluginPath, matcher, entry, onFailure });
    }
  } catch (error) {
    // Reading the plugins failed: callboard could not say which hooks exist, so
    // nothing can be admitted on their behalf.
    log.warn(`Failed to build PermissionRequest hooks: ${error}`);
    return async () => ({ behavior: "deny", message: "Plugin PermissionRequest hooks could not be loaded", interrupt: false });
  }
  if (hooks.length === 0) return undefined;
  log.info(`Built ${hooks.length} PermissionRequest hook(s) from enabled plugins`);

  return async (toolName, input, { signal, suggestions, toolUseID }) => {
    const payload = {
      hook_event_name: "PermissionRequest",
      cwd: opts.cwd,
      permission_mode: "default",
      tool_name: toolName,
      tool_input: input,
      ...(suggestions && { permission_suggestions: suggestions }),
      ...(toolUseID && { tool_use_id: toolUseID }),
    };
    const verdicts = await Promise.all(
      hooks
        .filter((h) => hookMatcherSelects(h.matcher, toolName))
        .map(async (h): Promise<PermissionDeny | undefined> => {
          const failed = (reason: string): PermissionDeny | undefined => {
            if (h.onFailure === "continue") {
              log.warn(`Plugin hook ${h.label} failed (${reason}); onFailure is "continue", so the call goes on to callboard's permissions`);
              return undefined;
            }
            return { behavior: "deny", message: `Plugin hook ${h.label} failed (${reason})`, interrupt: false };
          };
          if (!("command" in h.entry)) return failed(`can't run: ${h.entry.unsupported}`);
          let run: HookRun;
          try {
            run = await runHookCommand(h.entry.command, h.pluginPath, opts.cwd, h.label, h.entry.timeout, payload, signal);
          } catch (error) {
            return failed(error instanceof HookFailure ? error.reason : "could not run");
          }
          if ("exit2" in run) return { behavior: "deny", message: run.exit2.trim() || "Blocked by a plugin hook", interrupt: false };
          const verdict = permissionRequestVerdict(run.output, h.label);
          if (verdict === "malformed") {
            log.warn(`Plugin hook ${h.label} failed: returned output of the wrong shape`);
            return failed("returned output of the wrong shape");
          }
          return verdict;
        }),
    );
    return verdicts.find((v) => v !== undefined);
  };
}
