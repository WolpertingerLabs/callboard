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
import type { HookEvent, HookCallbackMatcher, HookCallback, HookInput, HookJSONOutput, SdkPluginConfig } from "../agents/adapters/claude-code/types.js";
import { getPluginsForDirectory, type Plugin } from "./plugins.js";
import { getEnabledAppPlugins, getEnabledMcpServers } from "./app-plugins.js";
import { customSkillsService, CUSTOM_SKILLS_PLUGIN_NAME } from "./custom-skills-service.js";
import { appPluginInScope, scopedAppPlugins } from "./space-agent-scope.js";
import { sanitizeInheritedAgentEnv } from "../agents/agentEnvPolicy.js";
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
        sdkPlugins.push({
          type: "local",
          path: appPlugin.pluginPath,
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
    for (const plugin of appPlugins) {
      pluginPathMap.set(plugin.id, plugin.pluginPath);
    }

    const serverConfig: Record<string, PluginMcpServerConfig> = {};
    // Collect all resolved env vars so they can be propagated to the CLI subprocess.
    // Plugins loaded by the CLI re-read .mcp.json and resolve ${VAR} templates from
    // process.env, so we must ensure these vars are present in the subprocess environment.
    const resolvedEnvVars: Record<string, string> = {};

    for (const server of mcpServers) {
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
  if (event === "PermissionRequest") {
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: reason } } };
  }
  return { decision: "block", reason };
}

/**
 * Create a HookCallback that executes a shell command in the chat's folder.
 * Receives HookInput as JSON on stdin; stdout may carry HookJSONOutput.
 *
 * - Exit 0: a JSON object on stdout is the hook's output; empty or plain-text
 *   stdout is no decision (`{}`), as in Claude Code.
 * - Exit 2: blocks (see `blockingOutput`).
 * - Anything else (another exit code, a spawn error, a timeout, an abort, or
 *   stdout that looks like JSON but isn't an object) throws. The SDK then
 *   applies the matcher's `onFailure`: by default a warning and the action
 *   goes ahead; with `"block"` the action is blocked.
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
    return new Promise<HookJSONOutput>((resolvePromise, rejectPromise) => {
      // The exec callback and the abort listener can both fire: settle once.
      let settled = false;
      const succeed = (output: HookJSONOutput) => {
        if (settled) return;
        settled = true;
        resolvePromise(output);
      };
      const fail = (reason: string) => {
        if (settled) return;
        settled = true;
        log.warn(`Plugin hook ${label} failed: ${reason}`);
        rejectPromise(new Error(`Plugin hook ${label} ${reason}`));
      };

      if (signal.aborted) {
        fail("was aborted");
        return;
      }
      const timeout = (hookTimeout ?? 60) * 1000;
      const child = execFile("bash", ["-c", command], { cwd, env: hookEnv(pluginPath, cwd), timeout }, (error, stdout, stderr) => {
        if (error) {
          const code = (error as { code?: unknown }).code;
          if (code === 2) {
            succeed(blockingOutput(source.event, String(stderr)));
            return;
          }
          if (signal.aborted) fail("was aborted");
          else if ((error as { killed?: boolean }).killed) fail(`timed out or was killed (${(error as { signal?: string }).signal ?? "no signal"})`);
          else if (typeof code === "number") fail(`exited with code ${code}`);
          else fail(`could not run (${typeof code === "string" ? code : error.message})`);
          return;
        }
        const out = String(stdout).trim();
        if (!out.startsWith("{")) {
          succeed({});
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
        const output = result as HookJSONOutput & { hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown } };
        // When a hook returns permissionDecision "ask", stash the reason
        // so canUseTool can skip auto-approval and prompt the user.
        if (hookAskOverride && output.hookSpecificOutput?.permissionDecision === "ask") {
          const reason = output.hookSpecificOutput.permissionDecisionReason;
          hookAskOverride.reason = typeof reason === "string" && reason ? reason : "Hook requested user approval";
        }
        succeed(output);
      });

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
        child.stdin.write(JSON.stringify({ ...input, tool_use_id: toolUseId }));
        child.stdin.end();
      }
    });
  };
}

/** A matcher's `onFailure`, as the SDK takes it. An unrecognised value fails closed, like the SDK's own check. */
function matcherOnFailure(value: unknown, label: string): "continue" | "block" | undefined {
  if (value === undefined) return undefined;
  if (value === "continue" || value === "block") return value;
  log.warn(`Plugin hook matcher ${label} has an unrecognised onFailure ${JSON.stringify(value)}; treating it as "block"`);
  return "block";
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
 */
export function buildHookOptions(opts: HookOptionsInput): Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined {
  try {
    const appPlugins = scopedAppPlugins(opts.scope);
    const mergedHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {};
    let hookCount = 0;

    for (const plugin of appPlugins) {
      if (!plugin.hooksConfig?.hooks) continue;
      const pluginName = plugin.manifest?.name ?? plugin.id;

      for (const [eventName, matchers] of Object.entries(plugin.hooksConfig.hooks)) {
        if (!Array.isArray(matchers)) continue;

        const hookEvent = eventName as HookEvent;
        const label = `${pluginName}/${eventName}`;

        for (const matcher of matchers as unknown[]) {
          // One malformed matcher must not drop every other plugin's hooks.
          if (!matcher || typeof matcher !== "object" || !Array.isArray((matcher as { hooks?: unknown }).hooks)) {
            log.warn(`Skipping a malformed hook matcher in ${label}`);
            continue;
          }
          const m = matcher as { matcher?: string; hooks: { type?: unknown; command?: unknown; timeout?: number }[]; timeout?: number; onFailure?: unknown };
          const callbacks: HookCallback[] = [];

          for (const hookEntry of m.hooks) {
            if (hookEntry && hookEntry.type === "command" && typeof hookEntry.command === "string" && hookEntry.command) {
              const resolvedCommand = hookEntry.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, plugin.pluginPath);
              callbacks.push(
                createCommandHookCallback(
                  resolvedCommand,
                  plugin.pluginPath,
                  opts.cwd,
                  { plugin: pluginName, event: eventName },
                  hookEntry.timeout ?? m.timeout,
                  opts.hookAskOverride,
                ),
              );
              hookCount++;
            }
          }

          if (callbacks.length > 0) {
            const onFailure = matcherOnFailure(m.onFailure, label);
            (mergedHooks[hookEvent] ??= []).push({
              matcher: m.matcher,
              hooks: callbacks,
              timeout: m.timeout,
              ...(onFailure && { onFailure }),
            });
          }
        }
      }
    }

    if (hookCount === 0) return undefined;
    log.info(`Built ${hookCount} hook callback(s) from enabled plugins`);
    return mergedHooks;
  } catch (error) {
    log.warn(`Failed to build hook options: ${error}`);
    return undefined;
  }
}
