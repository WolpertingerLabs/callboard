/**
 * The plugin allowlist a space's agent scope sets over the app-wide plugins.
 *
 * This is the only place that decides whether an app plugin is in a space's
 * scope. Everything a plugin brings into a session (its SDK descriptor, so its
 * commands and skills; its MCP servers; its hooks) and every listing of those
 * things goes through it, so the pieces of one plugin can't be filtered
 * differently. No scope, or a scope with no `plugins` list, admits every
 * enabled plugin; an empty list admits none.
 */
import type { AppPlugin, SpaceAgentScope } from "shared/types/index.js";
import { getEnabledAppPlugins } from "./app-plugins.js";

/** Whether the app plugin `pluginId` is in `scope`. */
export function appPluginInScope(scope: SpaceAgentScope | undefined, pluginId: string): boolean {
  return !scope?.plugins || scope.plugins.includes(pluginId);
}

/** The enabled app plugins a chat in `scope` gets. */
export function scopedAppPlugins(scope: SpaceAgentScope | undefined): AppPlugin[] {
  return getEnabledAppPlugins().filter((plugin) => appPluginInScope(scope, plugin.id));
}

/**
 * Whether moving a chat from a space with `from` to one with `to` takes any
 * app plugin away from it (and so any of its hooks, guards included). Absent
 * `plugins` means every enabled plugin.
 */
export function narrowsPluginScope(from: SpaceAgentScope | undefined, to: SpaceAgentScope | undefined): boolean {
  if (!to?.plugins) return false;
  if (!from?.plugins) return true;
  return from.plugins.some((p) => !to.plugins!.includes(p));
}

/**
 * The keys of a space patch that change which plugins (and so which hooks) a
 * chat in it runs: its plugin scope, and its folder rules (which pick the
 * space, and so the scope, of a new chat). Only a logged-in session may send
 * them (routes/spaces.ts).
 */
export function patchChangesHookSet(patch: Record<string, unknown>): boolean {
  return Object.keys(patch).some((k) => k.startsWith("agentScope") || k.startsWith("folderRules"));
}
