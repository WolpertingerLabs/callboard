/**
 * Where an app plugin's hooks come from, for callboard to run them (M-08).
 *
 * The CLI gets the plugin without any of its hooks (app-plugin-hookless.ts),
 * so every hook it would have loaded natively must be run by callboard or,
 * when it guards a call and can't be run, fail closed:
 *
 * - `hooks/hooks.json` as the last scan recorded it (`hooksConfig`); a rescan
 *   picks up edits, as before.
 * - The live `hooks/hooks.json`, checked for what the scan can't carry: a file
 *   that no longer parses, hooks `modules`, or guard hooks the scan never
 *   recorded. Each makes the source unusable.
 * - Every hooks file or inline hooks object the manifest's `hooks` names,
 *   read live at session start. A path must be relative, stay inside the
 *   plugin once symlinks are resolved, and name a regular file; a path that
 *   resolves to `hooks/hooks.json` is skipped (the CLI loads that file once).
 *
 * An unusable source can't be read event by event, so its consumer registers
 * an always-failing PreToolUse and PermissionRequest guard for every tool.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { isAbsolute, join, normalize, sep } from "path";

/** One place a plugin's hooks come from. */
export interface PluginHookSource {
  /** For logs: `hooks/hooks.json`, `manifest hooks ./extra.json`, `manifest inline hooks`. */
  where: string;
  /** The event → matchers map, when the source could be read. */
  hooks?: unknown;
  /** Why the source can't be run at all. */
  unusable?: string;
}

const MAX_HOOKS_FILE_BYTES = 1024 * 1024;
const GUARD_EVENTS = ["PreToolUse", "PermissionRequest"];

const named = (entry: string, name: string) => entry.toLowerCase() === name;

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Whether a modules value names any module (empty means none). */
function hasModules(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return !Array.isArray(value) || value.length > 0;
}

/** A hooks file's contents (`{ hooks?, modules? }`, as `hooks.json`), as a source. */
function fileSource(where: string, parsed: unknown): PluginHookSource {
  if (!isObject(parsed)) return { where, unusable: `${where} is not a JSON object` };
  if (hasModules(parsed.modules)) return { where, unusable: "hooks modules are not supported" };
  if (parsed.hooks === undefined) return { where, unusable: `${where} has no "hooks"` };
  return { where, hooks: parsed.hooks };
}

function readJson(path: string): unknown {
  const st = statSync(path);
  if (!st.isFile()) throw new Error("not a regular file");
  if (st.size > MAX_HOOKS_FILE_BYTES) throw new Error(`larger than ${MAX_HOOKS_FILE_BYTES} bytes`);
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

/** Whether `path`, symlinks resolved, lies inside `root` (already real). */
function inside(root: string, path: string): boolean {
  const real = realpathSync(path);
  return real === root || real.startsWith(root + sep);
}

/** Every source for the plugin at `pluginPath` with scanned `hooksConfig`. Never throws. */
export function pluginHookSources(plugin: { pluginPath: string; hooksConfig?: { hooks?: unknown } }): PluginHookSource[] {
  const sources: PluginHookSource[] = [];
  const scanned = plugin.hooksConfig?.hooks;
  if (scanned !== undefined) sources.push({ where: "hooks/hooks.json", hooks: scanned });

  let root: string;
  try {
    root = realpathSync(plugin.pluginPath);
  } catch {
    return sources; // no folder: nothing else to load
  }

  // The live hooks.json: what the scan doesn't carry.
  const hooksJson = join(root, "hooks", "hooks.json");
  let hooksJsonExists = false;
  try {
    lstatSync(hooksJson);
    hooksJsonExists = true;
  } catch {
    /* absent */
  }
  if (hooksJsonExists) {
    try {
      const live = fileSource("hooks/hooks.json", readJson(hooksJson));
      if (live.unusable) sources.push(live);
      else if (scanned === undefined && isObject(live.hooks) && GUARD_EVENTS.some((e) => Object.hasOwn(live.hooks as object, e))) {
        sources.push({ where: "hooks/hooks.json", unusable: "hooks/hooks.json has guard hooks the last scan didn't record; rescan the plugin" });
      }
    } catch (error) {
      sources.push({ where: "hooks/hooks.json", unusable: `hooks/hooks.json can't be read (${(error as Error).message})` });
    }
  }

  // The manifest's hooks, from every case-variant the hookless mirror strips.
  let manifests: string[] = [];
  try {
    for (const dir of readdirSync(root)) {
      if (!named(dir, ".claude-plugin")) continue;
      const full = join(root, dir);
      if (!statSync(full).isDirectory()) continue;
      for (const child of readdirSync(full)) if (named(child, "plugin.json")) manifests.push(join(dir, child));
    }
  } catch (error) {
    return [...sources, { where: "the plugin folder", unusable: `the plugin folder can't be read (${(error as Error).message})` }];
  }
  manifests = manifests.sort();
  for (const rel of manifests) {
    let manifest: unknown;
    try {
      manifest = readJson(join(root, rel));
    } catch (error) {
      sources.push({ where: rel, unusable: `${rel} can't be read (${(error as Error).message})` });
      continue;
    }
    if (!isObject(manifest)) {
      sources.push({ where: rel, unusable: `${rel} is not a JSON object` });
      continue;
    }
    if (manifest.hooks === undefined) continue;
    const items = Array.isArray(manifest.hooks) ? manifest.hooks : [manifest.hooks];
    for (const item of items) sources.push(manifestItem(root, hooksJson, item));
  }
  return sources;
}

/** One entry of a manifest's `hooks`: a path to a hooks file, or inline hooks. */
function manifestItem(root: string, hooksJson: string, item: unknown): PluginHookSource {
  if (isObject(item)) {
    const where = "manifest inline hooks";
    // Inline hooks are the event map itself, or a hooks.json-shaped object.
    if (Object.hasOwn(item, "hooks") || Object.hasOwn(item, "modules")) return fileSource(where, item);
    return { where, hooks: item };
  }
  if (typeof item !== "string" || !item) return { where: "manifest hooks", unusable: "a manifest hooks entry is neither a path nor hooks" };
  const where = `manifest hooks ${item}`;
  const rel = normalize(item);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return { where, unusable: `${where} names a file outside the plugin` };
  const path = join(root, rel);
  try {
    if (!inside(root, path)) return { where, unusable: `${where} resolves outside the plugin` };
    try {
      if (realpathSync(path) === realpathSync(hooksJson)) return { where, hooks: {} }; // hooks/hooks.json: loaded once, above
    } catch {
      /* no hooks.json: compare nothing */
    }
    return fileSource(where, readJson(path));
  } catch (error) {
    return { where, unusable: `${where} can't be read (${(error as Error).message})` };
  }
}
