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
