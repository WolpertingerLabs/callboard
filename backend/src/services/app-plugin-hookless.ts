/**
 * The directory an app plugin is handed to the Claude Code CLI as
 * (`options.plugins`), with the plugin's hooks left out.
 *
 * Callboard runs an app plugin's `hooks/hooks.json` and the hooks its manifest
 * names itself (app-plugin-hook-sources.ts): PreToolUse and the rest as SDK
 * callbacks (`buildHookOptions`), PermissionRequest inside canUseTool
 * (`buildPermissionRequestGate`); a guard it can't run always fails. Handed the plugin's own folder,
 * the CLI would also load hooks natively wherever the folder's config is
 * trusted, from `hooks/hooks.json`, from the manifest's `hooks`, and from a
 * skill's frontmatter `hooks` (registered when the skill is invoked). That
 * copy runs under the CLI's own failure default (continue), and its
 * PermissionRequest answer races canUseTool: a native allow could approve a
 * call callboard's policy would refuse.
 *
 * The SDK has no per-plugin "skip hooks" switch (only `skipMcpDiscovery`), and
 * a flag-tier `disableAllHooks` would also turn off the hooks of a folder the
 * operator trusted. So the CLI always gets a mirror of the plugin instead, a
 * directory under the data dir:
 *
 * - `hooks/` is a real directory of symlinks to every child but `hooks.json`.
 * - `.claude-plugin/plugin.json` is a copy without its `hooks` key; inline
 *   command `content` in it loses its frontmatter `hooks` too.
 * - The component trees (`skills/`, `commands/`, `agents/`, and any path the
 *   manifest names for them) are real directories. Every `.md` file in them is
 *   a copy with its frontmatter `hooks` key removed; other files are symlinks.
 *   A component whose frontmatter declares a PreToolUse or PermissionRequest
 *   hook is left out altogether (below). Frontmatter that can't be parsed, a
 *   merge key, or a component path outside the plugin makes the mirror
 *   unbuildable.
 * - Everything else is a symlink to the plugin's own entry.
 *
 * Callboard does not run frontmatter hooks. The CLI registers a skill's hooks
 * only once that skill is invoked; callboard can't reproduce that scope from
 * outside the CLI, and running them for every call instead would make them
 * guard (and, failing, block) calls they were never written for.
 *
 * - A skill, command or agent whose frontmatter declares a PreToolUse or
 *   PermissionRequest hook (or a hooks value whose events can't be read, or
 *   such an event at the frontmatter's top level) is a guard callboard can't
 *   honour, so the component is left out of the session: a skill's whole
 *   directory, a command's or agent's file, a manifest's inline command. A
 *   guard that silently didn't run would fail open (M-08).
 * - Hooks for other events don't guard a call; they are stripped and the
 *   component loads without them.
 *
 * Plugin agents' frontmatter `hooks` are ignored by the CLI already ("ignored
 * for plugin agents"), and commands' only in skill mode; they are treated the
 * same way, in case that changes. A warning names every component left out and
 * every file whose hooks were stripped.
 *
 * Non-markdown files resolve through the symlinks, so edits to scripts show
 * up live. Copied markdown, a new skill, or a new file in `hooks/` does not,
 * until the next session builds a new mirror. Names are compared
 * case-insensitively, so a `Hooks/hooks.json` on a case-insensitive disk is
 * left out too.
 *
 * A mirror is keyed by the plugin's real path and everything it was built
 * from, built in a temp directory and renamed into place, so concurrent
 * sessions share one and never see a half-built one. A reused mirror is
 * checked against the hashes recorded beside it and rebuilt if it differs.
 * Mirrors not used for {@link STALE_MIRROR_MS} are pruned when a new one is
 * built.
 *
 * Verified against the bundled CLI in `claude.pluginHooks.sdk.test.ts`.
 */
import { createHash, randomBytes } from "crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { basename, isAbsolute, join, normalize, sep } from "path";
import { isMap, isScalar, parseDocument } from "yaml";
import { DATA_DIR } from "../utils/paths.js";
import { describeReadError } from "./app-plugin-hook-sources.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("claude");

/** Where the mirrors live. */
export const HOOKLESS_PLUGINS_DIR = join(DATA_DIR, "plugin-hookless");

/** A mirror not used for this long is removed the next time any mirror is built. */
export const STALE_MIRROR_MS = 14 * 24 * 60 * 60 * 1000;

/** Bounds on the component trees: past them the mirror is unbuildable (the plugin is left out). */
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 16;
const MAX_MARKDOWN_BYTES = 4 * 1024 * 1024;

/** Beside each mirror's plugin folder: what was written, to check a reused mirror against. */
const RECORD_FILE = ".callboard-mirror.json";

const named = (entry: string, name: string) => entry.toLowerCase() === name;
const isMarkdown = (entry: string) => entry.toLowerCase().endsWith(".md");
const COMPONENT_DIRS = ["skills", "commands", "agents"];

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `text` with its YAML frontmatter's `hooks` key (any case) removed, and
 * whether there was one. Text without frontmatter is returned as is. Throws
 * when the frontmatter does not close or parse, has a non-scalar or merge
 * (`<<`) key, or isn't a mapping where it has keys: its hooks can't be told
 * apart, so the caller fails closed.
 *
 * Exported for tests.
 */
export function stripFrontmatterHooks(text: string): FrontmatterHooks {
  const body = text.replace(/^\uFEFF/, "");
  const open = /^\s*---[ \t]*\r?\n/.exec(body);
  if (!open) return { text, stripped: false, guards: false };
  const rest = body.slice(open[0].length);
  // The closing fence may follow at once (empty frontmatter) or after a newline.
  const close = /(^|\r?\n)---[ \t]*(\r?\n|$)/.exec(rest);
  if (!close) throw new Error("frontmatter does not close");
  const yamlText = rest.slice(0, close.index);
  const after = rest.slice(close.index + close[0].length);
  const doc = parseDocument(yamlText, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    // The parser's message quotes the offending line: keep only its code and position.
    const e = doc.errors[0];
    const at = e.linePos?.[0];
    throw new Error(`frontmatter does not parse (${e.code}${at ? ` at line ${at.line} column ${at.col}` : ""})`);
  }
  if (doc.contents === null) return { text, stripped: false, guards: false };
  if (!isMap(doc.contents)) {
    if (isScalar(doc.contents)) return { text, stripped: false, guards: false };
    throw new Error("frontmatter is not a mapping");
  }
  let stripped = false;
  let guards = false;
  for (const pair of [...doc.contents.items]) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") throw new Error("frontmatter has a key that is not a string");
    const key = pair.key.value;
    if (key === "<<") throw new Error("frontmatter has a merge key");
    // The CLI refuses a guard event written outside `hooks`; the guard would still not run.
    if (GUARD_EVENTS.has(key.toLowerCase())) guards = true;
    if (key.toLowerCase() === "hooks") {
      if (declaresGuard(pair.value)) guards = true;
      doc.contents.items.splice(doc.contents.items.indexOf(pair), 1);
      stripped = true;
    }
  }
  if (!stripped) return { text, stripped: false, guards };
  const fm = doc.contents.items.length > 0 ? doc.toString() : "";
  return { text: `---\n${fm}---\n${after}`, stripped: true, guards };
}

/** What {@link stripFrontmatterHooks} found. `guards`: a PreToolUse or PermissionRequest hook (or one it can't rule out). */
export interface FrontmatterHooks {
  text: string;
  stripped: boolean;
  guards: boolean;
}

/** The events whose hooks guard a call (compared lower-case). */
const GUARD_EVENTS: ReadonlySet<string> = new Set(["pretooluse", "permissionrequest"]);

/**
 * Whether a frontmatter `hooks` value declares a guard: a mapping with a
 * PreToolUse or PermissionRequest key (any case). Empty means none. Anything
 * else (a list, a string, an alias, a non-string or merge key) can't be read
 * event by event, so it counts as declaring one.
 */
function declaresGuard(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (isScalar(value)) return value.value !== null && value.value !== undefined && value.value !== "";
  if (!isMap(value)) return true;
  // A merge key (`<<: *anchor`) can bring guard events in once expanded: count it as one.
  return value.items.some((p) => !isScalar(p.key) || typeof p.key.value !== "string" || p.key.value === "<<" || GUARD_EVENTS.has(p.key.value.toLowerCase()));
}

/** One entry of the mirror. `rel` is relative to the mirrored plugin folder. `omit` is planned but not built. */
type PlanEntry =
  | { rel: string; kind: "link" }
  | { rel: string; kind: "dir"; children: PlanEntry[] }
  | { rel: string; kind: "file"; content: string; from: string }
  | { rel: string; kind: "omit"; skill: boolean };

/** Mutable state of one plan build. */
interface PlanState {
  root: string;
  entries: number;
  /** Files whose non-guard frontmatter hooks were stripped. */
  dropped: string[];
  /** Components left out because their frontmatter declares a guard hook. */
  omitted: string[];
}

function count(state: PlanState): void {
  if (++state.entries > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries in its skills, commands and agents`);
}

/** A markdown component file, copied with its frontmatter hooks removed, or left out when they include a guard. */
function markdownEntry(state: PlanState, rel: string): PlanEntry {
  const from = join(state.root, rel);
  const st = statSync(from);
  if (!st.isFile()) return { rel, kind: "link" };
  if (st.size > MAX_MARKDOWN_BYTES) throw new Error(`${rel} is larger than ${MAX_MARKDOWN_BYTES} bytes`);
  let result: FrontmatterHooks;
  try {
    result = stripFrontmatterHooks(readFileSync(from, "utf8"));
  } catch (error) {
    throw new Error(`${rel}: ${(error as Error).message}`, { cause: error });
  }
  if (result.guards) return { rel, kind: "omit", skill: named(basename(rel), "skill.md") };
  if (result.stripped) state.dropped.push(rel);
  return { rel, kind: "file", content: result.text, from: rel };
}

/** A component tree: real directories all the way down, markdown copied, everything else linked. */
function componentEntry(state: PlanState, rel: string, depth: number): PlanEntry {
  count(state);
  const from = join(state.root, rel);
  if (!isDir(from)) return isMarkdown(rel) ? markdownEntry(state, rel) : { rel, kind: "link" };
  if (depth > MAX_DEPTH) throw new Error(`${rel} is nested deeper than ${MAX_DEPTH} levels`);
  const children = readdirSync(from)
    .sort()
    .map((child) => componentEntry(state, join(rel, child), depth + 1));
  // A guarded SKILL.md takes its whole skill directory with it (not a component tree's root).
  // Whoever keeps an omitted entry's parent logs it, so each omission is named once.
  if (depth > 0 && children.some((c) => c.kind === "omit" && c.skill)) return { rel, kind: "omit", skill: false };
  for (const c of children) if (c.kind === "omit") state.omitted.push(c.rel);
  return { rel, kind: "dir", children };
}

/**
 * Every path a manifest names for skills, commands or agents (a string, a
 * list, or a `commands` object of `{ source }` entries), each checked to lie
 * inside the plugin.
 */
function manifestComponentPaths(manifest: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") paths.push(value);
    else if (Array.isArray(value)) value.forEach(add);
    else if (value && typeof value === "object") {
      for (const v of Object.values(value)) {
        if (v && typeof v === "object" && !Array.isArray(v)) add((v as { source?: unknown }).source);
        else add(v);
      }
    }
  };
  for (const key of COMPONENT_DIRS) if (Object.hasOwn(manifest, key)) add(manifest[key]);
  return paths.map((p) => {
    const rel = normalize(p);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`its manifest names a component path outside the plugin (${p})`);
    return rel;
  });
}

/** A manifest copy: no `hooks`, and inline command `content` without frontmatter hooks. */
function strippedManifest(state: PlanState, rel: string, manifest: Record<string, unknown>): string {
  const { hooks: _hooks, ...rest } = manifest;
  const commands = rest.commands;
  if (commands && typeof commands === "object" && !Array.isArray(commands)) {
    const copy: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(commands)) {
      if (entry && typeof entry === "object" && typeof (entry as { content?: unknown }).content === "string") {
        const result = stripFrontmatterHooks((entry as { content: string }).content);
        if (result.guards) {
          state.omitted.push(`${rel} (command ${name})`);
          continue;
        }
        if (result.stripped) state.dropped.push(`${rel} (command ${name})`);
        copy[name] = { ...entry, content: result.text };
      } else copy[name] = entry;
    }
    rest.commands = copy;
  }
  return JSON.stringify(rest, null, 2);
}

/** A plugin manifest, parsed. Throws when it is not a JSON object: without reading it, its `hooks` can't be left out. */
function readManifest(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`${basename(path)} can't be read (${describeReadError(error)})`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed as Record<string, unknown>;
}

/** What to build for the plugin at `root`. */
function planMirror(state: PlanState): PlanEntry[] {
  const { root } = state;
  const top = readdirSync(root).sort();
  // Every case-variant is filtered: on a case-sensitive disk `Hooks/` and `hooks/` can both exist.
  const manifests: { entry: string; child: string; manifest: Record<string, unknown> }[] = [];
  for (const entry of top) {
    if (!named(entry, ".claude-plugin") || !isDir(join(root, entry))) continue;
    for (const child of readdirSync(join(root, entry))) {
      if (named(child, "plugin.json")) manifests.push({ entry, child, manifest: readManifest(join(root, entry, child)) });
    }
  }
  // Manifest component paths: their first segment is mirrored as a component tree.
  const componentTops = new Set<string>();
  for (const { manifest } of manifests) {
    for (const p of manifestComponentPaths(manifest)) {
      const first = p.split(sep)[0];
      if (first && first !== ".") componentTops.add(first.toLowerCase());
    }
  }
  const plan = top.map((entry): PlanEntry => {
    const from = join(root, entry);
    const lower = entry.toLowerCase();
    if (lower === "hooks" && isDir(from)) {
      return {
        rel: entry,
        kind: "dir",
        children: readdirSync(from)
          .sort()
          .filter((child) => !named(child, "hooks.json"))
          .map((child) => ({ rel: join(entry, child), kind: "link" })),
      };
    }
    if (lower === ".claude-plugin" && isDir(from)) {
      return {
        rel: entry,
        kind: "dir",
        children: readdirSync(from)
          .sort()
          .map((child): PlanEntry => {
            const m = manifests.find((x) => x.entry === entry && x.child === child);
            const rel = join(entry, child);
            return m ? { rel, kind: "file", content: strippedManifest(state, rel, m.manifest), from: rel } : { rel, kind: "link" };
          }),
      };
    }
    if (COMPONENT_DIRS.includes(lower) || componentTops.has(lower)) return componentEntry(state, entry, 0);
    return { rel: entry, kind: "link" };
  });
  for (const e of plan) if (e.kind === "omit") state.omitted.push(e.rel);
  return plan;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A plan's shape for its key: names, kinds and written files' hashes. */
function planShape(entries: PlanEntry[], files: Record<string, string>): unknown[] {
  return entries.map((e) =>
    e.kind === "dir"
      ? { rel: e.rel, children: planShape(e.children, files) }
      : e.kind === "file"
        ? { rel: e.rel, hash: files[e.rel] }
        : e.kind === "omit"
          ? { rel: e.rel, omit: true }
          : e.rel,
  );
}

/** The files a plan writes, by path relative to the plugin folder, with their hashes. */
function writtenFiles(entries: PlanEntry[], into: Record<string, string> = {}): Record<string, string> {
  for (const e of entries) {
    if (e.kind === "file") into[e.rel] = sha256(e.content);
    else if (e.kind === "dir") writtenFiles(e.children, into);
  }
  return into;
}

/** Whether a mirror on disk is the one its record says: every written file intact, no hooks file anywhere it shouldn't be. */
function mirrorIntact(finalDir: string, target: string): boolean {
  try {
    const record = JSON.parse(readFileSync(join(finalDir, RECORD_FILE), "utf8")) as { files: Record<string, string>; dirs: string[] };
    for (const [rel, hash] of Object.entries(record.files)) {
      const path = join(target, rel);
      if (lstatSync(path).isSymbolicLink() || sha256(readFileSync(path, "utf8")) !== hash) return false;
    }
    for (const rel of record.dirs) {
      const path = join(target, rel);
      if (lstatSync(path).isSymbolicLink()) return false;
      if (named(basename(rel), "hooks") && readdirSync(path).some((c) => named(c, "hooks.json"))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function realDirs(entries: PlanEntry[], into: string[] = []): string[] {
  for (const e of entries) {
    if (e.kind === "dir") {
      into.push(e.rel);
      realDirs(e.children, into);
    }
  }
  return into;
}

function build(entries: PlanEntry[], root: string, out: string): void {
  for (const e of entries) {
    const to = join(out, e.rel);
    if (e.kind === "omit") continue;
    if (e.kind === "link") symlinkSync(join(root, e.rel), to);
    else if (e.kind === "file") writeFileSync(to, e.content, { mode: 0o600 });
    else {
      mkdirSync(to, { mode: 0o700 });
      build(e.children, root, out);
    }
  }
}

/** Remove mirrors (and leftover temp dirs) not used for {@link STALE_MIRROR_MS}. Best effort. */
function pruneStale(keep: string): void {
  const cutoff = Date.now() - STALE_MIRROR_MS;
  let entries: string[];
  try {
    entries = readdirSync(HOOKLESS_PLUGINS_DIR);
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(HOOKLESS_PLUGINS_DIR, entry);
    if (path === keep) continue;
    try {
      if (lstatSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
    } catch {
      /* gone already, or not ours to remove */
    }
  }
}

/**
 * The plugin's hookless mirror, built or reused. A folder that doesn't exist
 * is passed through (there is nothing to load). `null` when the mirror cannot
 * be built (an unreadable folder, manifest or frontmatter, a component path
 * outside the plugin, a tree past its bounds, or symlinks that can't be made):
 * the caller leaves the plugin out rather than hand the CLI its hooks.
 */
export function hooklessPluginDir(pluginPath: string): string | null {
  if (!existsSync(pluginPath)) return pluginPath;
  try {
    const state: PlanState = { root: realpathSync(pluginPath), entries: 0, dropped: [], omitted: [] };
    const plan = planMirror(state);
    for (const rel of state.omitted) {
      log.warn(
        `Plugin ${basename(pluginPath)}: ${rel} is left out of the session: its frontmatter declares a PreToolUse or PermissionRequest hook, which callboard can't run, and a guard that doesn't run would fail open. Move the hook to the plugin's hooks/hooks.json to keep it`,
      );
    }
    for (const rel of state.dropped) {
      log.warn(
        `Plugin ${basename(pluginPath)}: ${rel} declares frontmatter hooks; callboard does not run those, and they are left out of what Claude Code loads`,
      );
    }

    const files = writtenFiles(plan);
    const key = sha256(JSON.stringify({ root: state.root, plan: planShape(plan, files) })).slice(0, 32);
    const name = basename(pluginPath); // the CLI names a manifest-less plugin after its folder
    const finalDir = join(HOOKLESS_PLUGINS_DIR, key);
    const target = join(finalDir, name);
    if (existsSync(finalDir)) {
      if (mirrorIntact(finalDir, target)) {
        const now = new Date();
        utimesSync(finalDir, now, now); // in use: not stale
        return target;
      }
      log.warn(`Hookless mirror ${finalDir} differs from what it was built from; rebuilding it`);
      rmSync(finalDir, { recursive: true, force: true });
    }

    mkdirSync(HOOKLESS_PLUGINS_DIR, { recursive: true, mode: 0o700 });
    const tmp = join(HOOKLESS_PLUGINS_DIR, `.tmp-${randomBytes(8).toString("hex")}`);
    const out = join(tmp, name);
    try {
      mkdirSync(out, { recursive: true, mode: 0o700 });
      build(plan, state.root, out);
      writeFileSync(join(tmp, RECORD_FILE), JSON.stringify({ files, dirs: realDirs(plan) }), { mode: 0o600 });
      try {
        renameSync(tmp, finalDir);
      } catch (err) {
        // Another session built the same mirror first: use theirs.
        if (!mirrorIntact(finalDir, target)) throw err;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    pruneStale(finalDir);
    return target;
  } catch (error) {
    // Every error thrown above names a path and a reason, never file content.
    log.warn(`Could not prepare plugin ${pluginPath} without its hooks; leaving it out of the session: ${(error as Error).message}`);
    return null;
  }
}
