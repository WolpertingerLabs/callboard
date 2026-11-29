/**
 * The directory an app plugin is handed to the Claude Code CLI as
 * (`options.plugins`), with the plugin's hooks left out.
 *
 * Callboard runs every app plugin's hooks itself: PreToolUse and the rest as
 * SDK callbacks (`buildHookOptions`), PermissionRequest inside canUseTool
 * (`buildPermissionRequestGate`). Handed the plugin's own folder, the CLI would
 * also load `hooks/hooks.json` (and any `hooks` its manifest names) natively,
 * wherever the folder's config is trusted. That copy runs every hook a second
 * time, under the CLI's own failure defaults (continue), and its
 * PermissionRequest answer is not one callboard's permission decision sees.
 *
 * The SDK has no per-plugin "skip hooks" switch (only `skipMcpDiscovery`), and a
 * flag-tier `disableAllHooks` would also turn off the hooks of a folder the
 * operator trusted. So when a plugin ships hooks, the CLI gets a mirror of it
 * instead: a directory under the data dir whose entries are symlinks to the
 * plugin's own, except
 *
 * - `hooks/` is a real directory of symlinks to every child but `hooks.json`;
 * - `.claude-plugin/plugin.json` is a copy without its `hooks` key.
 *
 * Skills, commands, agents, `.mcp.json` and scripts resolve through the
 * symlinks, so edits to the plugin show up live; a file added to `hooks/` or the
 * plugin root does not, until the next session builds a new mirror. Names are
 * compared case-insensitively, so a `Hooks/hooks.json` on a case-insensitive
 * file system is left out too. Verified against the bundled CLI in
 * `claude.pluginHooks.sdk.test.ts`: the native hook does not run, the plugin's
 * skill still loads.
 *
 * A mirror is keyed by the plugin's real path and the names it mirrors, built
 * in a temp directory and renamed into place, so concurrent sessions share one
 * and never see a half-built one. Mirrors are a few symlinks each and are not
 * pruned.
 */
import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { DATA_DIR } from "../utils/paths.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("claude");

/** Where the mirrors live. */
export const HOOKLESS_PLUGINS_DIR = join(DATA_DIR, "plugin-hookless");

const named = (entry: string, name: string) => entry.toLowerCase() === name;

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** One top-level entry of the mirror: a symlink, or a real directory whose children are filtered. */
type MirrorEntry =
  | { entry: string; kind: "link" }
  | { entry: string; kind: "hooks"; children: string[] }
  | { entry: string; kind: "manifest"; children: { child: string; manifest?: Record<string, unknown> }[] };

/** A plugin manifest, parsed. Throws when it is not a JSON object: without reading it, its `hooks` can't be left out. */
function readManifest(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed as Record<string, unknown>;
}

/**
 * `pluginPath` itself when the plugin ships no hooks; otherwise its hookless
 * mirror (a folder that doesn't exist is passed through: it has no hooks).
 * `null` when a mirror may be needed and cannot be built (an unreadable folder
 * or manifest): the caller leaves the plugin out rather than hand the
 * CLI its hooks.
 */
export function hooklessPluginDir(pluginPath: string): string | null {
  // Nothing there, so nothing the CLI could load: hand it over as before.
  if (!existsSync(pluginPath)) return pluginPath;
  try {
    const root = realpathSync(pluginPath);
    // Every case-variant is filtered: on a case-sensitive disk `Hooks/` and `hooks/` can both exist.
    const plan: MirrorEntry[] = readdirSync(root)
      .sort()
      .map((entry): MirrorEntry => {
        const from = join(root, entry);
        if (named(entry, "hooks") && isDir(from)) return { entry, kind: "hooks", children: readdirSync(from).sort() };
        if (named(entry, ".claude-plugin") && isDir(from)) {
          const children = readdirSync(from)
            .sort()
            .map((child) => (named(child, "plugin.json") ? { child, manifest: readManifest(join(from, child)) } : { child }));
          return { entry, kind: "manifest", children };
        }
        return { entry, kind: "link" };
      });
    const shipsHooks = plan.some((e) =>
      e.kind === "hooks"
        ? e.children.some((c) => named(c, "hooks.json"))
        : e.kind === "manifest" && e.children.some((c) => c.manifest !== undefined && Object.hasOwn(c.manifest, "hooks")),
    );
    if (!shipsHooks) return pluginPath;

    const key = createHash("sha256").update(JSON.stringify({ root, plan })).digest("hex").slice(0, 32);
    const name = basename(pluginPath); // the CLI names a manifest-less plugin after its folder
    const finalDir = join(HOOKLESS_PLUGINS_DIR, key);
    const target = join(finalDir, name);
    if (existsSync(target)) return target;

    mkdirSync(HOOKLESS_PLUGINS_DIR, { recursive: true, mode: 0o700 });
    const tmp = join(HOOKLESS_PLUGINS_DIR, `.tmp-${randomBytes(8).toString("hex")}`);
    const out = join(tmp, name);
    try {
      mkdirSync(out, { recursive: true, mode: 0o700 });
      for (const e of plan) {
        const from = join(root, e.entry);
        const to = join(out, e.entry);
        if (e.kind === "link") {
          symlinkSync(from, to);
          continue;
        }
        mkdirSync(to, { mode: 0o700 });
        if (e.kind === "hooks") {
          for (const child of e.children) if (!named(child, "hooks.json")) symlinkSync(join(from, child), join(to, child));
          continue;
        }
        for (const { child, manifest } of e.children) {
          if (manifest) {
            const { hooks: _hooks, ...rest } = manifest;
            writeFileSync(join(to, child), JSON.stringify(rest, null, 2));
          } else symlinkSync(join(from, child), join(to, child));
        }
      }
      try {
        renameSync(tmp, finalDir);
      } catch (err) {
        // Another session built the same mirror first: use theirs.
        if (!existsSync(target)) throw err;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return target;
  } catch (error) {
    log.warn(`Could not prepare plugin ${pluginPath} without its hooks; leaving it out of the session: ${error}`);
    return null;
  }
}
