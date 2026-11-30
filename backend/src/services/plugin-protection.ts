/**
 * Installed app plugins as protected control paths (protected-paths.ts):
 * Callboard runs what they contain without asking, so an agent that could
 * write there could change what Callboard runs.
 *
 * ## What runs from a plugin's folder
 *
 * - Its hooks (`hooks/hooks.json`, the manifest's `hooks`): callboard runs each
 *   command itself (claude-session-options.ts), with `${CLAUDE_PLUGIN_ROOT}`
 *   set to the folder, for every event, PermissionRequest included.
 * - Its MCP servers (`.mcp.json`), started at session start, before any tool
 *   call is asked about.
 * - Whatever the Claude Code CLI loads from the hookless mirror
 *   (app-plugin-hookless.ts), whose non-markdown files are symlinks back here.
 *
 * Interpreters read more than the file a command names (`node hook.js`
 * requires its siblings and `node_modules`), so the whole folder is protected,
 * not just the files a command names. Agents may still read it.
 *
 * ## What is protected
 *
 * For every plugin in each data directory's `app-plugins.json`, enabled or
 * not (an edit to a disabled one would run once it is enabled):
 *
 * - the plugin folder;
 * - its `marketplace.json`, which says where the folder is at the next rescan,
 *   and the ones a rescan found it under before, until the operator enables
 *   it again (`formerMarketplacePaths`, app-plugins.ts);
 * - the `.mcp.json` folder, when it isn't inside the plugin;
 * - the files its MCP servers' commands and arguments name outside the plugin;
 * - the files its hook commands name by absolute path outside the plugin
 *   ({@link commandWords}; `${CLAUDE_PLUGIN_ROOT}`, `~` and `$HOME` expanded);
 * - every target outside the folder that a symlink inside it reaches, found by
 *   a bounded walk ({@link MAX_WALK_ENTRIES}, {@link MAX_WALK_DEPTH}) that
 *   follows such targets in turn.
 *
 * A plugin whose walk can't finish (past its bounds, unreadable, or a symlink
 * reaching a folder that contains the plugin, `/`, the home or the temp
 * directory, which can't be protected without protecting everything) is left out of every
 * session: its hooks fail closed and its MCP servers aren't started
 * ({@link pluginProtectionProblem}).
 *
 * ## Who may still write
 *
 * The entries carry class `plugin`. On Claude Code and pi, a chat whose Code
 * execution is Allow may write them (it could through its shell anyway), read
 * at each call; on Ask or Deny they are write-denied. Codex's confined
 * profiles always get them read-only, and Callboard refuses a confined
 * workspace-write Codex turn whose folder is inside one (Codex's precedence
 * between a writable cwd and a read-only parent couldn't be measured).
 *
 * ## Freshness
 *
 * Entries are cached per data directory until its `app-plugins.json` changes,
 * and each folder's walk for {@link WALK_TTL_MS}. Only the operator and
 * Code-execution-Allow chats can change a protected folder, so a stale walk
 * admits nothing an agent without Code execution could have done itself.
 *
 * ## Cost
 *
 * The walk is synchronous (every protected-path check is) and lists entries
 * with their types, so only symlinks cost a further call: about 100 ms for
 * 50,000 entries on a warm disk, once per folder per {@link WALK_TTL_MS},
 * on the daemon's event loop. A folder at the {@link MAX_WALK_ENTRIES} bound
 * costs proportionally more.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { CONTROL_PATHS_UNPROTECTED } from "../utils/paths.js";
import { pluginHookSources } from "./app-plugin-hook-sources.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("plugin-protection");

/** One protected plugin path (the shape protected-paths.ts lists). */
export interface PluginProtectedEntry {
  path: string;
  kind: "dir" | "file";
  class: "plugin";
  readable: true;
}

/** Past these the walk fails, and the plugin is left out of sessions. */
export const MAX_WALK_ENTRIES = 100_000;
export const MAX_WALK_DEPTH = 64;
/** How long one folder's walk is reused. */
export const WALK_TTL_MS = 60_000;

const CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32";
const key = (p: string) => (CASE_INSENSITIVE ? p.toLowerCase() : p);

/** `child` is `parent` or below it, on path boundaries. */
function within(parent: string, child: string): boolean {
  const p = key(parent);
  const c = key(child);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** `realpath` of the longest existing prefix, with the rest appended. */
function realOfPrefix(abs: string): string {
  let cur = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return rest.length ? join(real, ...rest) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

interface WalkResult {
  /** Targets outside the plugin folder that its symlinks reach. */
  outside: { path: string; kind: "dir" | "file" }[];
  /** Why the folder can't be protected, when it can't. */
  problem?: string;
}

const walkCache = new Map<string, { at: number; result: WalkResult }>();

/** Forget every cached walk and entry list (tests). */
export function resetPluginProtectionCache(): void {
  walkCache.clear();
  entryCache.clear();
}

/** Where a symlink at `link` points, resolved as far as the disk allows (a dangling link's target too). */
function linkTarget(link: string): string {
  try {
    return realpathSync.native(link);
  } catch {
    // Dangling (or a loop): its target, read one hop, so a write that would create it is caught.
    return realOfPrefix(resolve(dirname(link), readlinkSync(link)));
  }
}

/** A directory too broad to protect: `/`, the home directory or one above it, or the temp directory. */
function tooBroad(dir: string, home: string): boolean {
  if (dir === parse(dir).root || within(dir, home)) return true;
  return [tmpdir(), "/tmp"].some((t) => key(dir) === key(t) || key(dir) === key(realOfPrefix(t)));
}

/**
 * Walk the plugin folder at `root` (already real), and every outside directory
 * its symlinks reach, for symlinks that leave it. Never throws.
 *
 * Exported for tests.
 */
export function walkPluginFolder(root: string, opts: { home?: string; maxEntries?: number; maxDepth?: number } = {}): WalkResult {
  const home = realOfPrefix(resolve(opts.home ?? homedir()));
  const maxEntries = opts.maxEntries ?? MAX_WALK_ENTRIES;
  const maxDepth = opts.maxDepth ?? MAX_WALK_DEPTH;
  const covered: string[] = [root];
  const outside: WalkResult["outside"] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  let entries = 0;
  const fail = (problem: string): WalkResult => ({ outside, problem });
  while (queue.length > 0) {
    const { dir, depth } = queue.pop()!;
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return fail(`${dir} can't be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    }
    for (const child of children) {
      if (++entries > maxEntries) return fail(`it has more than ${maxEntries} entries`);
      const full = join(dir, child.name);
      if (child.isDirectory()) {
        if (depth + 1 > maxDepth) return fail(`it is nested deeper than ${maxDepth} levels`);
        queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!child.isSymbolicLink()) continue;
      let target: string;
      try {
        target = linkTarget(full);
      } catch (error) {
        return fail(`a symlink in it can't be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      }
      if (covered.some((c) => within(c, target))) continue;
      let isDir = false;
      try {
        isDir = statSync(target).isDirectory();
      } catch {
        /* missing: protect the name, as a file */
      }
      if (isDir) {
        if (within(target, root) || tooBroad(target, home))
          return fail(`a symlink in it reaches ${target}, which contains the plugin, or is the home, temp or root directory`);
        covered.push(target);
        outside.push({ path: target, kind: "dir" });
        queue.push({ dir: target, depth: depth + 1 });
      } else {
        outside.push({ path: target, kind: "file" });
        covered.push(target);
      }
    }
  }
  return { outside };
}

/** The walk of the plugin folder at `pluginPath`, cached for {@link WALK_TTL_MS}. A missing folder has nothing to walk. */
function cachedWalk(pluginPath: string): WalkResult {
  let root: string;
  try {
    root = realpathSync.native(pluginPath);
  } catch {
    return { outside: [] };
  }
  const now = Date.now();
  const hit = walkCache.get(root);
  if (hit && now - hit.at <= WALK_TTL_MS) return hit.result;
  const result = walkPluginFolder(root);
  if (result.problem && hit?.result.problem !== result.problem) log.warn(`Plugin folder ${pluginPath} can't be protected: ${result.problem}`);
  walkCache.set(root, { at: now, result });
  return result;
}

/**
 * Why the plugin at `pluginPath` can't be protected, or null when it can (or
 * the operator turned protection off). A plugin with a problem is left out of
 * every session: its hooks fail closed and its MCP servers aren't started.
 */
export function pluginProtectionProblem(pluginPath: string): string | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  return cachedWalk(pluginPath).problem ?? null;
}

interface StoredServer {
  command?: unknown;
  args?: unknown;
  mcpJsonDir?: unknown;
}

interface StoredPlugin {
  pluginPath?: unknown;
  marketplacePath?: unknown;
  formerMarketplacePaths?: unknown;
  mcpServers?: unknown;
  hooksConfig?: unknown;
}

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !v.includes("\0");

/**
 * Files an MCP server's command and arguments name outside its plugin: each
 * value as `resolveServerPaths` reads it (`${CLAUDE_PLUGIN_ROOT}` expanded, a
 * relative path against the `.mcp.json` folder), kept when it is an existing
 * regular file outside the plugin. Bare program names are looked up on PATH
 * and are out of scope.
 */
function serverFiles(server: StoredServer, pluginPath: string, realRoot: string): string[] {
  const base = str(server.mcpJsonDir) ? server.mcpJsonDir : pluginPath;
  const values = [server.command, ...(Array.isArray(server.args) ? server.args : [])].filter(str);
  const out: string[] = [];
  for (const raw of values) {
    const v = raw.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginPath);
    if (!v.includes("/") || v.startsWith("-") || v.startsWith("@") || v.includes("://")) continue;
    // Normalised before the inside check: `${CLAUDE_PLUGIN_ROOT}/../x.js` is outside.
    const abs = resolve(base, v);
    try {
      if (!statSync(abs).isFile()) continue;
      const real = realpathSync.native(abs);
      if (!within(realRoot, real) && !within(pluginPath, abs)) out.push(abs);
    } catch {
      /* missing: nothing runs from it */
    }
  }
  return out;
}

/**
 * The words of a hook's shell command that can be paths: split on blanks and
 * shell punctuation, quotes dropped, the part after an `=` (`--config=/x`)
 * kept as well. Not a shell parser: it only has to find the absolute paths a
 * command names, and a word it misreads is at worst a path left unprotected,
 * as before.
 *
 * Exported for tests.
 */
export function commandWords(command: string): string[] {
  const words: string[] = [];
  for (const raw of command.split(/[\s;|&()<>`]+/)) {
    const w = raw.replace(/["']/g, "");
    if (!w) continue;
    words.push(w);
    const eq = w.lastIndexOf("=");
    if (eq >= 0 && eq < w.length - 1) words.push(w.slice(eq + 1));
  }
  return words;
}

/** Every hook command a plugin has, from every source Callboard runs (app-plugin-hook-sources.ts). */
function hookCommands(plugin: StoredPlugin & { pluginPath: string }): string[] {
  const out: string[] = [];
  const hooksConfig = plugin.hooksConfig && typeof plugin.hooksConfig === "object" ? (plugin.hooksConfig as { hooks?: unknown }) : undefined;
  for (const source of pluginHookSources({ pluginPath: plugin.pluginPath, hooksConfig })) {
    if (!source.hooks || typeof source.hooks !== "object") continue;
    for (const matchers of Object.values(source.hooks as Record<string, unknown>)) {
      if (!Array.isArray(matchers)) continue;
      for (const m of matchers) {
        const hooks = m && typeof m === "object" ? (m as { hooks?: unknown }).hooks : undefined;
        if (!Array.isArray(hooks)) continue;
        for (const h of hooks) if (h && typeof h === "object" && str((h as { command?: unknown }).command)) out.push((h as { command: string }).command);
      }
    }
  }
  return out;
}

/**
 * Files outside the plugin its hook commands name by absolute path (after
 * `${CLAUDE_PLUGIN_ROOT}` and `~` are expanded), when they exist as regular
 * files. A relative path is read against the chat's folder, which no list
 * can cover.
 */
function hookFiles(plugin: StoredPlugin & { pluginPath: string }, realRoot: string): string[] {
  const home = homedir();
  const out: string[] = [];
  for (const command of hookCommands(plugin)) {
    for (const word of commandWords(command)) {
      let v = word.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, plugin.pluginPath);
      if (v === "~" || v.startsWith("~/")) v = join(home, v.slice(1));
      v = v.replace(/\$\{HOME\}|\$HOME\b/g, home);
      if (!isAbsolute(v) || v.includes("$") || v.includes("*")) continue;
      // Normalised before the inside check: `${CLAUDE_PLUGIN_ROOT}/../x.js` is outside.
      v = resolve(v);
      try {
        if (!statSync(v).isFile()) continue;
        const real = realpathSync.native(v);
        if (!within(realRoot, real) && !within(plugin.pluginPath, v)) out.push(v);
      } catch {
        /* missing: nothing runs from it */
      }
    }
  }
  return [...new Set(out)];
}

/** Every protected path for one stored plugin. */
function entriesForPlugin(plugin: StoredPlugin): PluginProtectedEntry[] {
  if (!str(plugin.pluginPath) || !isAbsolute(plugin.pluginPath)) return [];
  const pluginPath = resolve(plugin.pluginPath);
  const out: PluginProtectedEntry[] = [];
  const add = (path: string, kind: "dir" | "file") => out.push({ path, kind, class: "plugin", readable: true });
  add(pluginPath, "dir");
  if (str(plugin.marketplacePath) && isAbsolute(plugin.marketplacePath)) add(resolve(plugin.marketplacePath), "file");
  // Where a rescan last found it, until the operator accepts the new one (app-plugins.ts).
  if (Array.isArray(plugin.formerMarketplacePaths)) for (const m of plugin.formerMarketplacePaths) if (str(m) && isAbsolute(m)) add(resolve(m), "file");
  const realRoot = realOfPrefix(pluginPath);
  if (Array.isArray(plugin.mcpServers)) {
    for (const s of plugin.mcpServers as StoredServer[]) {
      if (!s || typeof s !== "object") continue;
      if (str(s.mcpJsonDir) && isAbsolute(s.mcpJsonDir) && !within(pluginPath, resolve(s.mcpJsonDir))) add(resolve(s.mcpJsonDir), "dir");
      for (const f of serverFiles(s, pluginPath, realRoot)) add(f, "file");
    }
  }
  for (const f of hookFiles({ ...plugin, pluginPath }, realRoot)) add(f, "file");
  for (const t of cachedWalk(pluginPath).outside) add(t.path, t.kind);
  return out;
}

const entryCache = new Map<string, { stamp: string; entries: PluginProtectedEntry[] }>();

/** The plugins `app-plugins.json` lists, or none when it is missing or unreadable (then nothing runs from them either). */
function storedPlugins(file: string): StoredPlugin[] {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { plugins?: unknown };
    return Array.isArray(data?.plugins) ? (data.plugins as StoredPlugin[]).filter((p) => p && typeof p === "object") : [];
  } catch {
    return [];
  }
}

/**
 * The protected plugin paths of every data directory in `dataDirs`, from each
 * one's `app-plugins.json`. Cached per file until it changes; each folder's
 * walk is cached separately ({@link WALK_TTL_MS}).
 */
export function pluginProtectedEntries(dataDirs: readonly string[]): PluginProtectedEntry[] {
  const out: PluginProtectedEntry[] = [];
  for (const dir of dataDirs) {
    const file = join(dir, "app-plugins.json");
    let stamp: string;
    try {
      const st = lstatSync(file);
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      continue;
    }
    const cached = entryCache.get(file);
    // The walks expire on their own clock: rebuild when any of them would.
    const fresh = cached && cached.stamp === stamp && [...walkCache.values()].every((w) => Date.now() - w.at <= WALK_TTL_MS);
    if (fresh) {
      out.push(...cached.entries);
      continue;
    }
    const entries = storedPlugins(file).flatMap(entriesForPlugin);
    entryCache.set(file, { stamp, entries });
    out.push(...entries);
  }
  return out;
}
