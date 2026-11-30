import { readFileSync, writeFileSync, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "fs";
import { join, resolve } from "path";
import { createHash } from "crypto";
import { DATA_DIR, ensureDataDir } from "../utils/paths.js";
import { readCommandFile } from "./plugins.js";
import { createLogger } from "../utils/logger.js";
import type { AppPlugin, McpServerConfig, AppPluginsData, ScanResult, PluginHooksConfig } from "shared/types/index.js";
import type { PluginManifest, PluginCommand } from "shared/types/index.js";

const log = createLogger("app-plugins");

const APP_PLUGINS_FILE = join(DATA_DIR, "app-plugins.json");

/** Directories to skip during recursive scanning */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "__pycache__",
  ".venv",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "vendor",
  ".cache",
  "coverage",
  ".tox",
  ".eggs",
  ".mypy_cache",
  ".pytest_cache",
  ".cargo",
  "target",
]);

const MAX_SCAN_DEPTH = 6;
const MAX_DIRS_VISITED = 10_000;

// ─── Storage ───────────────────────────────────────────────────────────────

function loadAppPluginsData(): AppPluginsData {
  ensureDataDir();

  if (!existsSync(APP_PLUGINS_FILE)) {
    return { scanRoots: [], plugins: [] };
  }

  try {
    const raw = readFileSync(APP_PLUGINS_FILE, "utf-8");
    const data = JSON.parse(raw);

    // Migration: drop any top-level mcpServers (standalone servers from old format).
    // After migration, all MCP servers must come from plugins.
    if (Array.isArray(data.mcpServers) && data.mcpServers.length > 0) {
      log.info(
        `Migrating: dropping ${data.mcpServers.length} standalone MCP server(s) from old format. ` +
          `Re-scan roots to discover them as plugin-embedded servers.`,
      );
      delete data.mcpServers;
      writeFileSync(APP_PLUGINS_FILE, JSON.stringify(data, null, 2));
    }

    return { scanRoots: data.scanRoots || [], plugins: data.plugins || [] };
  } catch (error) {
    log.warn(`Failed to load app plugins data: ${error}`);
    return { scanRoots: [], plugins: [] };
  }
}

function saveAppPluginsData(data: AppPluginsData): void {
  ensureDataDir();

  try {
    writeFileSync(APP_PLUGINS_FILE, JSON.stringify(data, null, 2));
  } catch (error) {
    log.error(`Failed to save app plugins data: ${error}`);
    throw error;
  }
}

// ─── ID Generation ─────────────────────────────────────────────────────────

function generateId(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

// ─── Plugin Command Discovery ──────────────────────────────────────────────
// (Mirrors logic from backend/src/services/plugins.ts)

function discoverPluginCommands(pluginSourcePath: string, marketplaceDir: string): PluginCommand[] {
  try {
    const absoluteSourcePath = resolve(marketplaceDir, pluginSourcePath);
    const commandsPath = join(absoluteSourcePath, "commands");

    if (!existsSync(commandsPath)) {
      return [];
    }

    const commandFiles = readdirSync(commandsPath).filter((file) => file.endsWith(".md"));

    return commandFiles.map((file) => {
      const commandName = file.replace(/\.md$/, "");

      let description = "";
      try {
        const commandFilePath = join(commandsPath, file);
        const content = readFileSync(commandFilePath, "utf-8");
        const firstLine = content.split("\n")[0];
        description = firstLine.startsWith("#") ? firstLine.replace(/^#+\s*/, "").trim() : `${commandName} command`;
      } catch {
        description = `${commandName} command`;
      }

      return { name: commandName, description };
    });
  } catch (error) {
    log.warn(`Failed to discover commands for plugin source ${pluginSourcePath}: ${error}`);
    return [];
  }
}

/**
 * Read the full markdown body of one command belonging to an app-wide plugin.
 *
 * Unlike the per-directory case, `pluginPath` is already absolute (resolved at
 * scan time), so there is no marketplace-relative hop to redo. The name gate
 * lives in {@link readCommandFile} — see it for what "safe name" means here.
 */
export function readAppPluginCommandContent(plugin: AppPlugin, commandName: string): string | null {
  return readCommandFile(join(plugin.pluginPath, "commands"), commandName);
}

// ─── MCP Server Discovery ──────────────────────────────────────────────────

/**
 * Resolve env var template values from .mcp.json into concrete values + defaults.
 *
 * Patterns handled:
 *   "${VAR}"         → env value = "", envDefaults template = "${VAR}"
 *   "${VAR:-default}" → env value = "default", envDefaults template = "${VAR:-default}"
 *   "literal"        → env value = "literal", envDefaults template = "literal"
 */
function resolveEnvDefaults(rawEnv: Record<string, string>): {
  env: Record<string, string>;
  envDefaults: Record<string, string>;
} {
  const env: Record<string, string> = {};
  const envDefaults: Record<string, string> = {};

  for (const [key, value] of Object.entries(rawEnv)) {
    envDefaults[key] = value;

    // Match ${VAR} or ${VAR:-default}
    const match = value.match(/^\$\{([^}:]+)(?::-(.*))?\}$/);
    if (match) {
      // match[2] is the default value (undefined if no :- syntax)
      env[key] = match[2] ?? "";
    } else {
      // Plain literal value
      env[key] = value;
    }
  }

  return { env, envDefaults };
}

/**
 * Parse a .mcp.json file and return MCP server configs.
 * All MCP servers must belong to a plugin.
 */
function parseMcpJsonFile(mcpJsonPath: string, sourcePluginId: string): McpServerConfig[] {
  try {
    const fileData = readFileSync(mcpJsonPath, "utf-8");
    const mcpConfig = JSON.parse(fileData);

    if (!mcpConfig.mcpServers || typeof mcpConfig.mcpServers !== "object") {
      return [];
    }

    const servers: McpServerConfig[] = [];
    const mcpDir = resolve(mcpJsonPath, "..");

    for (const [name, config] of Object.entries(mcpConfig.mcpServers)) {
      const serverConfig = config as Record<string, unknown>;
      const serverId = generateId(`${mcpDir}:${name}`);

      const server: McpServerConfig = {
        id: serverId,
        name,
        sourcePluginId,
        enabled: true,
        type: "stdio",
        mcpJsonDir: mcpDir,
      };

      // Determine server type
      if (serverConfig.type === "sse" || serverConfig.type === "http") {
        server.type = serverConfig.type;
        if (typeof serverConfig.url === "string") server.url = serverConfig.url;
        if (serverConfig.headers && typeof serverConfig.headers === "object") {
          server.headers = serverConfig.headers as Record<string, string>;
        }
      } else {
        // Default: stdio
        if (typeof serverConfig.command === "string") server.command = serverConfig.command;
        if (Array.isArray(serverConfig.args)) server.args = serverConfig.args as string[];
      }

      if (serverConfig.env && typeof serverConfig.env === "object") {
        const { env, envDefaults } = resolveEnvDefaults(serverConfig.env as Record<string, string>);
        server.env = env;
        server.envDefaults = envDefaults;
      }

      servers.push(server);
    }

    return servers;
  } catch (error) {
    log.warn(`Failed to parse .mcp.json at ${mcpJsonPath}: ${error}`);
    return [];
  }
}

/**
 * Discover MCP servers from a plugin's source directory.
 */
function discoverMcpServers(pluginSourcePath: string, marketplaceDir: string, sourcePluginId: string): McpServerConfig[] {
  const absoluteSourcePath = resolve(marketplaceDir, pluginSourcePath);
  const mcpJsonPath = join(absoluteSourcePath, ".mcp.json");
  if (!existsSync(mcpJsonPath)) {
    return [];
  }
  return parseMcpJsonFile(mcpJsonPath, sourcePluginId);
}

/**
 * Discover hook definitions from a plugin's hooks/hooks.json file.
 */
function discoverHooks(pluginSourcePath: string, marketplaceDir: string): PluginHooksConfig | undefined {
  const absoluteSourcePath = resolve(marketplaceDir, pluginSourcePath);
  const hooksJsonPath = join(absoluteSourcePath, "hooks", "hooks.json");
  if (!existsSync(hooksJsonPath)) {
    return undefined;
  }
  try {
    const raw = readFileSync(hooksJsonPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed.hooks || typeof parsed.hooks !== "object") {
      log.warn(`hooks.json at ${hooksJsonPath} missing "hooks" object`);
      return undefined;
    }
    return {
      description: parsed.description,
      hooks: parsed.hooks,
    };
  } catch (error) {
    // Not `${error}`: a JSON parse error quotes the file's text around the fault.
    log.warn(
      `Failed to parse hooks.json at ${hooksJsonPath}: ${error instanceof SyntaxError ? "invalid JSON" : ((error as { code?: string }).code ?? "unreadable")}`,
    );
    return undefined;
  }
}

// ─── Recursive Directory Scanning ──────────────────────────────────────────

interface DiscoveredMarketplace {
  marketplacePath: string;
  marketplaceDir: string;
}

/**
 * Recursively scan a directory for .claude-plugin/marketplace.json files.
 * Uses iterative DFS with an explicit stack to avoid stack overflow.
 */
function findMarketplaceFiles(rootDir: string): DiscoveredMarketplace[] {
  const marketplaces: DiscoveredMarketplace[] = [];
  const stack: Array<{ path: string; depth: number }> = [{ path: rootDir, depth: 0 }];
  let dirsVisited = 0;

  while (stack.length > 0) {
    if (dirsVisited >= MAX_DIRS_VISITED) {
      log.warn(`Scan of ${rootDir} hit max directory limit (${MAX_DIRS_VISITED})`);
      break;
    }

    const { path: currentPath, depth } = stack.pop()!;

    if (depth > MAX_SCAN_DEPTH) continue;

    dirsVisited++;

    // Check for .claude-plugin/marketplace.json at this level
    const marketplacePath = join(currentPath, ".claude-plugin", "marketplace.json");
    if (existsSync(marketplacePath)) {
      marketplaces.push({
        marketplacePath,
        marketplaceDir: currentPath,
      });
    }

    // Recurse into subdirectories
    if (depth < MAX_SCAN_DEPTH) {
      try {
        const entries = readdirSync(currentPath);
        for (const entry of entries) {
          // Skip known non-useful directories
          if (SKIP_DIRS.has(entry)) continue;
          // Skip hidden directories (except .claude-plugin which we already checked)
          if (entry.startsWith(".")) continue;

          const entryPath = join(currentPath, entry);
          try {
            const stat = statSync(entryPath);
            if (stat.isDirectory()) {
              stack.push({ path: entryPath, depth: depth + 1 });
            }
          } catch {
            // Skip entries we can't stat
          }
        }
      } catch {
        // Skip directories we can't read
      }
    }
  }

  log.debug(`Scan of ${rootDir}: visited ${dirsVisited} directories, found ${marketplaces.length} marketplace files`);
  return marketplaces;
}

/** A plugin folder's identity: its real path, so `./x`, `./x/`, `./y/../x` and a symlink to it are one folder. */
export function pluginFolderKey(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** One marketplace entry for a local plugin folder. */
interface Candidate {
  marketplacePath: string;
  marketplaceDir: string;
  entry: { name: string; source: string; description: string };
  pluginPath: string;
  key: string;
}

/**
 * Scan a directory recursively and return all discovered plugins.
 * MCP servers are embedded inside the plugins they belong to.
 *
 * `known` is the marketplace each already-known plugin folder came from
 * (plugin path → marketplace path). A known folder stays with that
 * marketplace for as long as it still lists the folder (compared by real
 * path, so any spelling counts), whatever order the walk reads marketplaces
 * in: another marketplace's entry for it is ignored and logged. Only once
 * its own marketplace no longer lists it can another claim it (rescanRoot
 * then treats it as a new plugin, disabled). A known marketplace is read even
 * where the walk didn't reach it (a root crowded past its bounds). Otherwise
 * the first marketplace found wins.
 */
function scanDirectory(rootDir: string, known: ReadonlyMap<string, string> = new Map()): { plugins: AppPlugin[]; unreadable: Set<string> } {
  const resolvedRoot = resolve(rootDir);

  if (!existsSync(resolvedRoot)) {
    throw new Error(`Directory does not exist: ${resolvedRoot}`);
  }

  const stat = statSync(resolvedRoot);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolvedRoot}`);
  }

  const marketplaces = findMarketplaceFiles(resolvedRoot);
  const found = new Set(marketplaces.map((m) => m.marketplacePath));
  // A known marketplace that is still there but can't be read: its folders keep their records (rescanRoot).
  const unreadable = new Set<string>();
  const knownFiles = [...new Set(known.values())].filter((m) => {
    if (found.has(m)) return false;
    try {
      lstatSync(m);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.add(m);
      return false;
    }
  });
  const all = [...marketplaces, ...knownFiles.map((m) => ({ marketplacePath: m, marketplaceDir: resolve(m, "..", "..") }))];

  // Every entry of every marketplace, before any is chosen.
  const candidates: Candidate[] = [];
  for (const { marketplacePath, marketplaceDir } of all) {
    try {
      const marketplace = JSON.parse(readFileSync(marketplacePath, "utf-8"));
      if (!Array.isArray(marketplace?.plugins)) {
        unreadable.add(marketplacePath);
        continue;
      }
      for (const p of marketplace.plugins) {
        // Skip entries missing required fields or with non-local sources (e.g. GitHub refs)
        if (!p.name || !p.source || !p.description || typeof p.source !== "string") continue;
        const pluginPath = resolve(marketplaceDir, p.source);
        candidates.push({ marketplacePath, marketplaceDir, entry: p, pluginPath, key: pluginFolderKey(pluginPath) });
      }
    } catch (error) {
      unreadable.add(marketplacePath);
      // Not `${error}`: a JSON parse error quotes the file's text around the fault.
      log.warn(
        `Failed to read marketplace.json at ${marketplacePath} (${error instanceof SyntaxError ? "invalid JSON" : ((error as NodeJS.ErrnoException).code ?? "unreadable")})`,
      );
    }
  }

  // Each known folder's owner, by real path: kept when it still lists the
  // folder, or when it can't be read this time (fail closed: nobody else may
  // claim the folder, and rescanRoot keeps the plugin's record as it was).
  const owners = new Map<string, { pluginPath: string; marketplacePath: string }>();
  for (const [pluginPath, marketplacePath] of known) {
    const key = pluginFolderKey(pluginPath);
    if (unreadable.has(marketplacePath) || candidates.some((c) => c.key === key && c.marketplacePath === marketplacePath))
      owners.set(key, { pluginPath, marketplacePath });
  }

  const plugins: AppPlugin[] = [];
  const seen = new Set<string>();
  // The owners' entries first, then the rest in the order found.
  const ordered = [...candidates.filter((c) => owners.get(c.key)?.marketplacePath === c.marketplacePath), ...candidates];
  for (const c of ordered) {
    const owner = owners.get(c.key);
    if (owner && owner.marketplacePath !== c.marketplacePath) {
      if (!seen.has(`${c.key}|${c.marketplacePath}`))
        log.warn(
          `Ignoring ${c.marketplacePath}'s entry "${c.entry.name}" for ${c.pluginPath}: that folder belongs to ${owner.marketplacePath}, which still lists it`,
        );
      seen.add(`${c.key}|${c.marketplacePath}`);
      continue;
    }
    // Deduplicate by folder
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    const { marketplacePath, marketplaceDir, entry: p } = c;
    // The owner's folder keeps the path it was recorded under, whatever spelling lists it now.
    const absolutePluginPath = owner?.pluginPath ?? c.pluginPath;

    const pluginId = generateId(absolutePluginPath);
    const commands = discoverPluginCommands(p.source, marketplaceDir);
    const mcpServers = discoverMcpServers(p.source, marketplaceDir, pluginId);
    const hooksConfig = discoverHooks(p.source, marketplaceDir);

    const manifest: PluginManifest = {
      name: p.name,
      description: p.description,
      source: p.source,
    };

    const plugin: AppPlugin = {
      id: pluginId,
      pluginPath: absolutePluginPath,
      marketplacePath,
      scanRoot: resolvedRoot,
      manifest,
      commands,
      // New plugins start disabled: Callboard runs their hooks and MCP
      // servers, and anything with file write in a scan root could have
      // put one there. Only the operator enables one (routes/app-plugins.ts).
      // A rescan restores the state of a plugin it already knew, by folder, so
      // a marketplace `source` that now names another folder is a new plugin.
      enabled: false,
      ...(mcpServers.length > 0 && { mcpServers }),
      ...(hooksConfig && { hooksConfig }),
    };

    plugins.push(plugin);
  }

  return { plugins, unreadable };
}

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * Get the full app-wide plugins data (for Settings UI).
 */
export function getAllAppPluginsData(): AppPluginsData {
  return loadAppPluginsData();
}

/**
 * Scan a new directory and add it as a scan root.
 * Returns the scan result for the newly added root.
 */
export function addScanRoot(directory: string): ScanResult {
  const resolvedDir = resolve(directory);
  const data = loadAppPluginsData();

  // Check if already registered
  if (data.scanRoots.some((r) => r.path === resolvedDir)) {
    // Re-scan existing root instead
    return rescanRoot(resolvedDir);
  }

  const { plugins } = scanDirectory(resolvedDir);
  const mcpServerCount = plugins.reduce((sum, p) => sum + (p.mcpServers?.length || 0), 0);

  // Add scan root
  data.scanRoots.push({
    path: resolvedDir,
    lastScanned: new Date().toISOString(),
    pluginCount: plugins.length,
    mcpServerCount,
  });

  // Add plugins (deduplicate against existing by path)
  const existingPaths = new Set(data.plugins.map((p) => p.pluginPath));
  for (const plugin of plugins) {
    if (!existingPaths.has(plugin.pluginPath)) {
      data.plugins.push(plugin);
    }
  }

  saveAppPluginsData(data);

  log.info(`Added scan root ${resolvedDir}: ${plugins.length} plugins, ${mcpServerCount} MCP servers`);

  return {
    scanRoot: resolvedDir,
    pluginsFound: plugins.length,
    mcpServersFound: mcpServerCount,
    plugins,
  };
}

/**
 * Remove a scan root and all its associated plugins.
 */
export function removeScanRoot(directory: string): void {
  const resolvedDir = resolve(directory);
  const data = loadAppPluginsData();

  data.scanRoots = data.scanRoots.filter((r) => r.path !== resolvedDir);
  data.plugins = data.plugins.filter((p) => p.scanRoot !== resolvedDir);

  saveAppPluginsData(data);
  log.info(`Removed scan root ${resolvedDir}`);
}

/**
 * Re-scan an existing root, preserving enabled states for previously discovered items.
 */
export function rescanRoot(directory: string): ScanResult {
  const resolvedDir = resolve(directory);
  const data = loadAppPluginsData();

  // Save current enabled states and user-set env values, and where each plugin came from
  const pluginEnabledStates = new Map<string, boolean>();
  const previous = new Map<string, AppPlugin>();
  const previousByFolder = new Map<string, AppPlugin>();
  const mcpEnabledStates = new Map<string, boolean>();
  const mcpEnvStates = new Map<string, Record<string, string>>();

  for (const p of data.plugins) {
    if (p.scanRoot === resolvedDir) {
      pluginEnabledStates.set(p.pluginPath, p.enabled);
      previous.set(p.pluginPath, p);
      previousByFolder.set(pluginFolderKey(p.pluginPath), p);
      if (p.mcpServers) {
        for (const s of p.mcpServers) {
          const key = `${p.pluginPath}:${s.name}`;
          mcpEnabledStates.set(key, s.enabled);
          if (s.env) mcpEnvStates.set(key, s.env);
        }
      }
    }
  }

  // Remove old entries for this scan root
  data.plugins = data.plugins.filter((p) => p.scanRoot !== resolvedDir);

  // Re-scan, preferring each known plugin's own marketplace
  const { plugins, unreadable } = scanDirectory(resolvedDir, new Map([...previous].map(([path, p]) => [path, p.marketplacePath])));
  // A known marketplace that couldn't be read: its plugins stay exactly as they were for this rescan.
  for (const prev of previous.values()) {
    if (!unreadable.has(prev.marketplacePath)) continue;
    log.warn(`Rescan of ${resolvedDir}: ${prev.marketplacePath} can't be read; keeping plugin ${prev.manifest?.name} (${prev.pluginPath}) as it was`);
    plugins.push(prev);
  }

  // Restore enabled states and user-set env values for plugins and their embedded MCP servers
  for (const plugin of plugins) {
    // A known folder now listed by another marketplace, or under another
    // name, is a new plugin: disabled, nothing carried over. The marketplace it
    // came from stays protected (plugin-protection.ts) until the operator
    // enables it again.
    // By folder too: another marketplace may spell a known folder differently.
    const prev = previous.get(plugin.pluginPath) ?? previousByFolder.get(pluginFolderKey(plugin.pluginPath));
    if (prev && (prev.marketplacePath !== plugin.marketplacePath || prev.manifest?.name !== plugin.manifest.name)) {
      const former = [...new Set([prev.marketplacePath, ...(prev.formerMarketplacePaths ?? [])])].filter((m) => m && m !== plugin.marketplacePath);
      if (former.length > 0) plugin.formerMarketplacePaths = former;
      log.warn(
        `Rescan of ${resolvedDir}: plugin folder ${plugin.pluginPath} is now listed by ${plugin.marketplacePath} as "${plugin.manifest.name}" (was ${prev.marketplacePath} as "${prev.manifest?.name}"); it is treated as a new plugin and starts disabled`,
      );
      continue;
    }
    if (prev?.formerMarketplacePaths?.length) plugin.formerMarketplacePaths = prev.formerMarketplacePaths;
    const prevEnabled = pluginEnabledStates.get(plugin.pluginPath);
    if (prevEnabled !== undefined) {
      plugin.enabled = prevEnabled;
    }
    if (plugin.mcpServers) {
      for (const server of plugin.mcpServers) {
        const key = `${plugin.pluginPath}:${server.name}`;
        const prevServerEnabled = mcpEnabledStates.get(key);
        if (prevServerEnabled !== undefined) {
          server.enabled = prevServerEnabled;
        }
        const prevEnv = mcpEnvStates.get(key);
        if (prevEnv) {
          server.env = prevEnv;
        }
      }
    }
  }

  // Update data — add plugins
  const existingPaths = new Set(data.plugins.map((p) => p.pluginPath));
  for (const plugin of plugins) {
    if (!existingPaths.has(plugin.pluginPath)) {
      data.plugins.push(plugin);
    }
  }

  // Update scan root metadata
  const mcpServerCount = plugins.reduce((sum, p) => sum + (p.mcpServers?.length || 0), 0);
  const rootIdx = data.scanRoots.findIndex((r) => r.path === resolvedDir);
  if (rootIdx >= 0) {
    data.scanRoots[rootIdx].lastScanned = new Date().toISOString();
    data.scanRoots[rootIdx].pluginCount = plugins.length;
    data.scanRoots[rootIdx].mcpServerCount = mcpServerCount;
  }

  saveAppPluginsData(data);
  log.info(`Rescanned ${resolvedDir}: ${plugins.length} plugins, ${mcpServerCount} MCP servers`);

  return {
    scanRoot: resolvedDir,
    pluginsFound: plugins.length,
    mcpServersFound: mcpServerCount,
    plugins,
  };
}

/**
 * Re-scan all registered roots.
 */
export function rescanAll(): ScanResult[] {
  const data = loadAppPluginsData();
  const results: ScanResult[] = [];

  for (const root of data.scanRoots) {
    try {
      results.push(rescanRoot(root.path));
    } catch (error) {
      log.warn(`Failed to rescan ${root.path}: ${error}`);
    }
  }

  return results;
}

/**
 * Toggle a plugin's enabled state.
 * When disabling, also disables associated MCP servers.
 */
export function setPluginEnabled(pluginId: string, enabled: boolean): void {
  const data = loadAppPluginsData();

  const plugin = data.plugins.find((p) => p.id === pluginId);
  if (!plugin) {
    throw new Error(`Plugin not found: ${pluginId}`);
  }

  plugin.enabled = enabled;
  // The operator has accepted where it comes from now.
  if (enabled) delete plugin.formerMarketplacePaths;

  // Cascade: if disabling plugin, also disable its embedded MCP servers
  if (!enabled && plugin.mcpServers) {
    for (const server of plugin.mcpServers) {
      server.enabled = false;
    }
  }

  saveAppPluginsData(data);
  log.debug(`Plugin ${pluginId} (${plugin.manifest.name}) set to ${enabled ? "enabled" : "disabled"}`);
}

/**
 * Toggle an MCP server's enabled state.
 * Searches MCP servers embedded in plugins.
 */
export function setMcpServerEnabled(serverId: string, enabled: boolean): void {
  const data = loadAppPluginsData();
  let found = false;

  for (const plugin of data.plugins) {
    if (plugin.mcpServers) {
      for (const server of plugin.mcpServers) {
        if (server.id === serverId) {
          server.enabled = enabled;
          found = true;
          break;
        }
      }
    }
    if (found) break;
  }

  if (!found) {
    throw new Error(`MCP server not found: ${serverId}`);
  }

  saveAppPluginsData(data);
  log.debug(`MCP server ${serverId} set to ${enabled ? "enabled" : "disabled"}`);
}

/**
 * Update an MCP server's environment variables.
 * Searches MCP servers embedded in plugins.
 */
export function setMcpServerEnv(serverId: string, env: Record<string, string>): void {
  const data = loadAppPluginsData();
  let found = false;

  for (const plugin of data.plugins) {
    if (plugin.mcpServers) {
      for (const server of plugin.mcpServers) {
        if (server.id === serverId) {
          server.env = env;
          found = true;
          break;
        }
      }
    }
    if (found) break;
  }

  if (!found) {
    throw new Error(`MCP server not found: ${serverId}`);
  }

  saveAppPluginsData(data);
  log.debug(`MCP server ${serverId} env updated (${Object.keys(env).length} vars)`);
}

// ─── SDK Integration Getters ───────────────────────────────────────────────

/**
 * Get all enabled app-wide plugins (for inclusion in SDK query options).
 */
export function getEnabledAppPlugins(): AppPlugin[] {
  const data = loadAppPluginsData();
  return data.plugins.filter((p) => p.enabled);
}

/**
 * Get all enabled MCP servers from enabled plugins (for inclusion in SDK query options).
 */
export function getEnabledMcpServers(): McpServerConfig[] {
  const data = loadAppPluginsData();
  const servers: McpServerConfig[] = [];

  for (const plugin of data.plugins) {
    if (plugin.enabled && plugin.mcpServers) {
      for (const server of plugin.mcpServers) {
        if (server.enabled) {
          servers.push(server);
        }
      }
    }
  }

  return servers;
}
