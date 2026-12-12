/**
 * Protected control paths: the files and directories under Callboard's data
 * directory that steer Callboard itself, which no agent file tool may read or
 * write on any permission level.
 *
 * ## Why
 *
 * The data directory holds the seal key and the sealed caller grants
 * (`operator/`), drawlatch's caller keys and vault, API keys, every chat, job
 * and agent record (which say who a chat or job runs as), folder trust, the
 * flag-tier settings files Claude Code is started with, and the queues that
 * inject prompts into other chats. An agent that can Read `operator/seal.key`
 * can forge a grant; one that can Write `chats/<id>.json` or `jobs/` can change
 * who another chat runs as; one that can Write `trusted-folders.json` can turn
 * on repository hooks for itself. Folder permissions don't help: a chat whose
 * folder is the data directory (or a repo holding a symlink into it) gets the
 * CLI's own in-folder read approval.
 *
 * ## What
 *
 * {@link protectedEntries} is the one list, rebuilt on every call (some
 * entries come from settings and the environment). Everything Callboard writes
 * under the data directory is either in it or in {@link OPEN_DATA_DIR_ENTRIES}
 * (where agents legitimately work or are handed paths); the source scan in
 * `protected-paths.test.ts` fails on a new data-dir name that is in neither.
 *
 * Installed app plugins' folders are in it too, wherever they are (class
 * `plugin`, readable): Callboard runs their hooks and MCP servers without
 * asking. Unlike every other entry, a Claude Code or pi chat whose Code
 * execution is Allow may write them ({@link CheckOptions.allowPluginWrites});
 * see plugin-protection.ts.
 *
 * ## Where it is enforced
 *
 * - Claude Code: flag-tier `permissions.deny` rules ({@link protectedPathsContributor},
 *   per spawn) and the `canUseTool` gate ({@link withProtectedPathGate}), which
 *   answers deny before the policy, the reviewer, the parent or the user.
 * - pi: `decidePiToolCall`, before the axis decision.
 * - Callboard's own tools: every path or folder argument, server side, so every
 *   engine is covered ({@link assertNotProtected}, {@link checkProtectedWorkingDir}).
 * - A session whose folder is inside a protected entry is refused at spawn.
 *
 * Shell commands are out of scope: code running as the daemon's user can read
 * anything it can, and only OS isolation helps. On Claude Code a Read deny rule
 * also refuses a shell command that names a protected path literally; that is
 * best-effort, not a boundary.
 *
 * ## Matching
 *
 * A path is resolved against the session folder (`~` and `file://` expanded),
 * and compared on path boundaries, both lexically and physically (symlinks
 * resolved one component at a time, so a not-yet-created write target under a
 * symlinked parent is caught), against each entry's lexical and real form.
 * Case-folded on darwin and win32. NUL bytes are refused outright.
 *
 * ## Opt-out
 *
 * `CALLBOARD_UNPROTECTED_CONTROL_PATHS=1` in the daemon's own environment turns
 * all of it off ({@link CONTROL_PATHS_UNPROTECTED}): for developers who inspect
 * the data directory from chats. Never read from a file or a setting.
 */
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSettings } from "shared/types/index.js";
import { CONTROL_PATHS_UNPROTECTED, DATA_DIR } from "../utils/paths.js";
import { createLogger } from "../utils/logger.js";
import { getAgentSettings } from "./agent-settings.js";
import { pluginProtectedEntries } from "./plugin-protection.js";

const log = createLogger("protected-paths");

export { CONTROL_PATHS_UNPROTECTED };

export type ProtectedClass = "seal" | "drawlatch" | "secrets" | "identity" | "agents" | "injection" | "trust" | "tool-store" | "daemon-state" | "plugin";

/** What each class is, as the agent reads it in a refusal. */
export const PROTECTED_CLASS_LABELS: Readonly<Record<ProtectedClass, string>> = {
  seal: "the seal key and caller grants",
  drawlatch: "drawlatch caller keys, vault and config",
  secrets: "API keys and credentials",
  identity: "chat, session and workspace records",
  agents: "agent and job definitions",
  injection: "messages queued for other chats",
  trust: "folder trust, plugins, skills and launch settings",
  "tool-store": "a store Callboard's own tools manage",
  "daemon-state": "Callboard's own state and logs",
  plugin: "an installed app plugin's code, which Callboard runs",
};

/** One protected entry, relative to a data directory. `dir` entries cover everything under them. */
interface DataDirEntry {
  name: string;
  kind: "dir" | "file";
  class: ProtectedClass;
  /**
   * Readable, but not writable: custom skills. Engines hand them to the model
   * by path (pi's skill list, a skill body naming its own reference files), so
   * reading them is how they are used; writing one would plant a skill (with
   * `allowed-tools`) for every chat.
   */
  readable?: true;
}

/**
 * Every protected name directly under a data directory. See the module
 * comment; a new data-dir file must be added here or to
 * {@link OPEN_DATA_DIR_ENTRIES} (the completeness test enforces it).
 */
export const PROTECTED_DATA_DIR_ENTRIES: readonly DataDirEntry[] = [
  // Seal and grants. Deleting the marker would re-run the agent.json migration.
  { name: "operator", kind: "dir", class: "seal" },
  { name: "caller-grants-migrated", kind: "file", class: "seal" },
  // Drawlatch: keys, vault, .env, configs, logs (current and legacy names).
  { name: ".drawlatch.local", kind: "dir", class: "drawlatch" },
  { name: ".drawlatch.remote", kind: "dir", class: "drawlatch" },
  { name: ".drawlatch", kind: "dir", class: "drawlatch" },
  { name: ".drawlatch-remote", kind: "dir", class: "drawlatch" },
  // Secrets.
  { name: ".env", kind: "file", class: "secrets" },
  { name: "api-keys.json", kind: "file", class: "secrets" },
  { name: "pi-agent", kind: "dir", class: "secrets" },
  // Identity and lineage.
  { name: "chats", kind: "dir", class: "identity" },
  { name: "sessions.json", kind: "file", class: "identity" },
  { name: "session-callbacks.json", kind: "file", class: "identity" },
  { name: "workspaces", kind: "dir", class: "identity" },
  { name: "trash", kind: "dir", class: "identity" },
  // Agents and jobs.
  { name: "agents", kind: "dir", class: "agents" },
  { name: "agent-settings.json", kind: "file", class: "agents" },
  { name: "jobs", kind: "dir", class: "agents" },
  // Prompt injection into other chats.
  { name: "held", kind: "dir", class: "injection" },
  { name: "queue", kind: "dir", class: "injection" },
  { name: "events", kind: "dir", class: "injection" },
  // Trust and execution.
  { name: "trusted-folders.json", kind: "file", class: "trust" },
  { name: "run", kind: "dir", class: "trust" },
  { name: "app-plugins.json", kind: "file", class: "trust" },
  { name: "custom-skills", kind: "dir", class: "trust", readable: true },
  { name: "custom-skills-scoped", kind: "dir", class: "trust", readable: true },
  // The hook-stripped mirror of each app plugin the CLI is handed
  // (app-plugin-hookless.ts): its skills are read by path; a write would change a plugin.
  { name: "plugin-hookless", kind: "dir", class: "trust", readable: true },
  { name: "sandbox-desktop", kind: "dir", class: "trust" },
  { name: "sandbox-desktop.json", kind: "file", class: "trust" },
  { name: "slash-commands.json", kind: "file", class: "trust" },
  // Stores Callboard's own tools manage, with their own ownership checks.
  { name: "storage", kind: "dir", class: "tool-store" },
  { name: "artifacts", kind: "dir", class: "tool-store" },
  { name: "canvas", kind: "dir", class: "tool-store" },
  { name: "cards", kind: "dir", class: "tool-store" },
  { name: "cards-archive", kind: "dir", class: "tool-store" },
  { name: "spaces", kind: "dir", class: "tool-store" },
  // Misc daemon state.
  { name: "logs", kind: "dir", class: "daemon-state" },
  // Uploads still arriving (services/upload-quota.ts), and the ledger of uploads
  // that were used, which the orphan sweep never removes (upload-retention.ts).
  { name: "upload-tmp", kind: "dir", class: "daemon-state" },
  { name: "uploads-referenced.txt", kind: "file", class: "daemon-state" },
  { name: "callboard.pid", kind: "file", class: "daemon-state" },
  // When the previous process was last alive: the restart sweep dates cut-off runs by it.
  { name: "daemon-heartbeat.json", kind: "file", class: "daemon-state" },
  { name: "engine-versions.json", kind: "file", class: "daemon-state" },
  { name: "version-check.json", kind: "file", class: "daemon-state" },
  { name: "keywords.json", kind: "file", class: "daemon-state" },
  { name: "ignored-project-dirs.json", kind: "file", class: "daemon-state" },
  { name: "user-contact.json", kind: "file", class: "daemon-state" },
  { name: ".cards-as-metadata-migrated", kind: "file", class: "daemon-state" },
];

/**
 * Data-dir names left open on purpose: where agents work, or what chats are
 * handed by path.
 */
export const OPEN_DATA_DIR_ENTRIES: readonly string[] = [
  "agent-workspaces", // where agents work (or CALLBOARD_WORKSPACES_DIR)
  "images", // attachments are handed to the agent as paths
  "sandbox-deliverables", // delivered to chats by path
  "themes", // theme writes are checked by theme-write.ts
  "pi-sessions", // transcripts only
  "cline-sessions", // removed engine's transcripts, left on disk
  "acp-sessions", // removed engine's transcripts, left on disk
];

/** A protected root, absolute. */
export interface ProtectedEntry {
  path: string;
  kind: "dir" | "file";
  class: ProtectedClass;
  /** Reads allowed, writes refused (see {@link DataDirEntry.readable}). */
  readable?: true;
}

export interface ProtectedEntryOptions {
  dataDir?: string;
  home?: string;
  /** Agent settings (the MCP config dirs). Default: read live. */
  settings?: Pick<AgentSettings, "localMcpConfigDir" | "remoteMcpConfigDir" | "mcpConfigDir"> | null;
  env?: Record<string, string | undefined>;
  /** The package root's `.env` (default {@link PACKAGE_ROOT_ENV}). */
  packageRootEnv?: string;
}

function liveSettings(): ProtectedEntryOptions["settings"] {
  try {
    return getAgentSettings();
  } catch {
    return null;
  }
}

/**
 * The package root's `.env`: `index.ts` applies it over the data dir's, so for
 * a global install it is a second config file outside the data directory
 * (it can set `MCP_CONFIG_DIR` and the like). Three levels up from this file
 * in `backend/src/services` and in `backend/dist/services` alike.
 */
export const PACKAGE_ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".env");

/**
 * Every protected root for this daemon, rebuilt per call. The daemon's own
 * data directory, plus `~/.callboard` and `~/.callboard-dev` when they aren't
 * it (so a dev daemon's agents can't read production's seal key, nor
 * production's the dev one's), the package root's `.env`, the configured MCP
 * config dirs, `MCP_CONFIG_DIR` and `~/.drawlatch`.
 */
/** This daemon's data dir, then `~/.callboard` and `~/.callboard-dev` when they aren't it. */
function dataDirsFor(opts: ProtectedEntryOptions): string[] {
  const home = opts.home ?? homedir();
  const dataDirs = [resolve(opts.dataDir ?? DATA_DIR)];
  for (const other of [".callboard", ".callboard-dev"]) {
    const d = resolve(join(home, other));
    if (!dataDirs.includes(d)) dataDirs.push(d);
  }
  return dataDirs;
}

/** The drawlatch directories outside the data dirs: configured MCP config dirs, `MCP_CONFIG_DIR`, `~/.drawlatch`. */
function extraDirsFor(opts: ProtectedEntryOptions): string[] {
  const home = opts.home ?? homedir();
  const settings = opts.settings === undefined ? liveSettings() : opts.settings;
  const env = opts.env ?? process.env;
  const out: string[] = [];
  for (const p of [settings?.localMcpConfigDir, settings?.remoteMcpConfigDir, settings?.mcpConfigDir, env.MCP_CONFIG_DIR, join(home, ".drawlatch")]) {
    if (typeof p !== "string" || !p || p.includes("\0")) continue;
    const abs = resolve(expandHome(p, home));
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}

/**
 * The directories every protected entry hangs from: the data dirs
 * (`DATA_DIR`, `~/.callboard`, `~/.callboard-dev`) and the drawlatch dirs
 * outside them. Moving one of these (or one of its ancestors) moves its
 * entries out from under every path-based check, so engine sandboxes pin them
 * in place and the daemon checks their identity before each confined spawn
 * (protected-root-identity.ts).
 */
export function protectedRoots(opts: ProtectedEntryOptions = {}): string[] {
  return [...new Set([...dataDirsFor(opts), ...extraDirsFor(opts)])];
}

export function protectedEntries(opts: ProtectedEntryOptions = {}): ProtectedEntry[] {
  const dataDirs = dataDirsFor(opts);
  const out: ProtectedEntry[] = [];
  for (const d of dataDirs)
    for (const e of PROTECTED_DATA_DIR_ENTRIES)
      out.push({ path: join(d, e.name), kind: e.kind, class: e.class, ...(e.readable && { readable: true as const }) });
  out.push({ path: opts.packageRootEnv ?? PACKAGE_ROOT_ENV, kind: "file", class: "secrets" });
  for (const p of extraDirsFor(opts)) out.push({ path: p, kind: "dir", class: "drawlatch" });
  // Every installed app plugin's code, from each data dir's app-plugins.json (plugin-protection.ts).
  out.push(...pluginProtectedEntries(dataDirs));
  return out;
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) return join(home, p.slice(2));
  return p;
}

/** Whether anything (a file, a directory, a dangling symlink) is at `p`. */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * The form of a missing path a sandbox can deny: the path itself when its
 * parent exists (a missing leaf), else its highest missing ancestor, the one
 * directly below an existing directory. Codex can't place a `none` entry whose
 * parent doesn't exist when that location is writable (the session fails to
 * start), but denying the missing ancestor both starts and keeps the agent
 * from creating it, and so anything under it (measured on codex-cli 0.172.0 and 0.177.3).
 */
export function sandboxDenyForm(p: string): string {
  if (present(p)) return p;
  let cur = p;
  for (;;) {
    const parent = dirname(cur);
    if (parent === cur || present(parent)) return cur;
    cur = parent;
  }
}

/**
 * Every entry's path in its lexical and real form, deduplicated: what an
 * engine's own sandbox is told to deny (Codex's permission profile), since it
 * matches paths without Callboard's resolution. Missing entries are given in
 * {@link sandboxDenyForm}; a readable entry that had to be collapsed to a
 * missing ancestor is denied outright, since nothing below it exists to read.
 */
export function protectedPathForms(opts: ProtectedEntryOptions = {}): { none: string[]; readable: string[] } {
  const none = new Set<string>();
  const readable = new Set<string>();
  for (const e of protectedEntries(opts)) {
    for (const form of new Set([e.path, realOfPrefix(e.path)])) {
      const deny = sandboxDenyForm(form);
      (e.readable && deny === form ? readable : none).add(deny);
    }
  }
  return { none: [...none], readable: [...readable].filter((p) => !none.has(p)) };
}

/**
 * Why a directory can't be handed to an engine's sandbox as a writable root,
 * or null when it can. Refused when it is a protected entry, lies inside one,
 * or (through a symlink) reaches one that its own path doesn't spell: read
 * lexically and as its realpath, against each entry's lexical and real form.
 * A root that merely contains an entry by name (the data dir, `$HOME`) is
 * fine: the entry's own, more specific `none` wins inside it.
 */
export function writableRootConflict(root: string, opts: ProtectedEntryOptions = {}): ProtectedHit | null {
  if (typeof root !== "string" || !root || root.includes("\0")) return { path: String(root), entry: "", class: "invalid", relation: "invalid" };
  const lexical = resolve(expandHome(root, opts.home ?? homedir()));
  const real = realOfPrefix(lexical);
  for (const { entry, forms } of entryForms(protectedEntries(opts))) {
    for (const f of forms) {
      if (isWithin(f, lexical) || isWithin(f, real)) return { path: root, entry: entry.path, class: entry.class, relation: "inside" };
      // The real root contains the entry, but its lexical path doesn't: a symlinked root.
      if (isWithin(real, f) && !isWithin(lexical, entry.path)) return { path: root, entry: entry.path, class: entry.class, relation: "ancestor" };
    }
  }
  return null;
}

const CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32";
const key = (p: string) => (CASE_INSENSITIVE ? p.toLowerCase() : p);

/** `child` is `parent` or below it, on path boundaries. */
export function isWithin(parent: string, child: string): boolean {
  const p = key(parent);
  const c = key(child);
  if (c === p) return true;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** `realpath` of the longest existing prefix, with the rest appended. */
function realOfPrefix(abs: string): string {
  let cur = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/** Path separators: `/` on POSIX, where a backslash is an ordinary filename character; both on win32. */
const SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;

/**
 * Where the kernel would land: each component resolved in turn, so `..` after
 * a symlink climbs from the link's target, as `open()` does. A component that
 * doesn't exist is joined lexically, and resolution carries on from there: a
 * later `..` can climb back into directories that do exist (and their
 * symlinks), which is what a tool that normalises `..` first then opens.
 */
function physicalPath(raw: string, base: string): string {
  const root = isAbsolute(raw) ? parse(raw).root : "";
  const parts = raw.slice(root.length).split(SEPARATORS);
  let cur = root ? resolve(root) : realOfPrefix(resolve(base));
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    cur = join(cur, part);
    try {
      lstatSync(cur);
      cur = realpathSync.native(cur);
    } catch {
      /* missing (or a loop): keep the lexical join and go on */
    }
  }
  return cur;
}

/** The raw argument as a path string: `~` and `file://` expanded. Undefined when it can't be one. */
function normalizeArg(p: string, home: string): string | undefined {
  if (/^file:\/\//i.test(p)) {
    try {
      return fileURLToPath(p);
    } catch {
      return undefined;
    }
  }
  return expandHome(p, home);
}

export interface ProtectedHit {
  /** The path as the caller gave it. */
  path: string;
  /** The protected root it falls in (or, for an ancestor search root, one it contains). */
  entry: string;
  class: ProtectedClass | "invalid";
  /**
   * `inside`: the path is in a protected entry. `ancestor`: a search root that
   * contains one. `invalid`: not a path at all. `unscannable`: a tool input
   * too large to search for paths, refused rather than admitted.
   */
  relation: "inside" | "ancestor" | "invalid" | "unscannable";
  /** The entry may be read (only a write was refused). */
  readable?: true;
}

export interface CheckOptions extends ProtectedEntryOptions {
  /** What relative paths resolve against (the session folder). Default: the daemon's cwd. */
  cwd?: string;
  /** Precomputed entries (tests, or a caller checking many paths at once). */
  entries?: readonly ProtectedEntry[];
  /**
   * What the call does with the path. `"read"` skips the readable entries
   * (custom skills); `"write"` (the default, and what to pass when unsure)
   * checks every entry.
   */
  access?: "read" | "write";
  /**
   * Leave out the `plugin` entries (plugin-protection.ts): for a Claude Code
   * or pi call whose chat has Code execution Allow, read at that call, and
   * for a session folder (a chat may work inside a plugin it develops).
   */
  allowPluginWrites?: boolean;
}

/**
 * The live entries' forms, reused for {@link FORMS_TTL_MS}: rebuilding them
 * reads the agent settings and realpaths every entry, which was most of the
 * ~2 ms a check cost on the daemon's event loop. Only for the default options
 * (the live list); a test or caller passing its own gets a fresh build.
 */
const FORMS_TTL_MS = 2_000;
let formsCache: { at: number; forms: { entry: ProtectedEntry; forms: string[] }[] } | undefined;

/** Forget the cached forms (tests; a settings change otherwise applies within the TTL). */
export function resetProtectedPathCache(): void {
  formsCache = undefined;
}

function formsFor(opts: CheckOptions, access: "read" | "write" = "write"): { entry: ProtectedEntry; forms: string[] }[] {
  const custom =
    opts.entries ||
    opts.dataDir !== undefined ||
    opts.home !== undefined ||
    opts.settings !== undefined ||
    opts.env !== undefined ||
    opts.packageRootEnv !== undefined;
  let all: { entry: ProtectedEntry; forms: string[] }[];
  if (custom) all = entryForms(opts.entries ?? protectedEntries(opts));
  else {
    const now = Date.now();
    if (!formsCache || now - formsCache.at > FORMS_TTL_MS) formsCache = { at: now, forms: entryForms(protectedEntries()) };
    all = formsCache.forms;
  }
  return access === "write" ? all : all.filter((f) => !f.entry.readable);
}

/** Lexical and physical forms of each entry that applies to `access`. */
function entryForms(entries: readonly ProtectedEntry[], access: "read" | "write" = "write"): { entry: ProtectedEntry; forms: string[] }[] {
  return entries
    .filter((e) => access === "write" || !e.readable)
    .map((entry) => {
      const real = realOfPrefix(entry.path);
      return { entry, forms: real === entry.path ? [entry.path] : [entry.path, real] };
    });
}

/**
 * Per-process views of the filesystem: `/proc/self/cwd`, `/proc/<pid>/root`,
 * `/proc/thread-self/…`, `/dev/fd/N` and the `/dev/std*` links name different
 * files in different processes. The daemon checks a path the agent's engine
 * (another process, with another cwd) opens, so the two would read one such
 * path differently. No file tool needs them; any path that goes through one is
 * refused as invalid. (Windows device namespaces are refused the same way.)
 */
const PROCESS_VIEW_ROOTS: readonly string[] = process.platform === "win32" ? [] : ["/proc", "/dev/fd", "/dev/stdin", "/dev/stdout", "/dev/stderr"];

const inProcessView = (p: string) => PROCESS_VIEW_ROOTS.some((r) => isWithin(r, p));

/**
 * Whether `raw` (resolved against `base`) goes through a per-process view
 * ({@link PROCESS_VIEW_ROOTS}): lexically, at any component of the kernel's
 * walk, or at any hop of a symlink met on the way (a link to `/proc/self/cwd`
 * is resolved by the daemon to its own cwd, so only the hop shows it).
 *
 * Exported for tests.
 */
export function throughProcessView(raw: string, base: string): boolean {
  if (process.platform === "win32") return /^[\\/]{2}[?.][\\/]/.test(raw) || /^[\\/]{2}[?.][\\/]/.test(base);
  if (inProcessView(resolve(base, raw)) || inProcessView(resolve(base))) return true;
  // A relative path is walked from the root through the base, so the base's own symlinks are seen too.
  const full = isAbsolute(raw) ? raw : `${resolve(base)}${sep}${raw}`;
  const root = parse(full).root;
  let cur = resolve(root);
  for (const part of full.slice(root.length).split(SEPARATORS)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    cur = join(cur, part);
    if (inProcessView(cur)) return true;
    // Follow the links at this component, one hop at a time.
    let hop = cur;
    for (let i = 0; i < 40; i++) {
      let target: string;
      try {
        if (!lstatSync(hop).isSymbolicLink()) break;
        target = resolve(dirname(hop), readlinkSync(hop));
      } catch {
        break;
      }
      if (inProcessView(target)) return true;
      hop = target;
    }
    try {
      cur = realpathSync.native(cur);
    } catch {
      /* missing: keep the lexical join */
    }
    if (inProcessView(cur)) return true;
  }
  return false;
}

function candidateForms(p: string, opts: CheckOptions): string[] | null {
  const home = opts.home ?? homedir();
  const norm = normalizeArg(p, home);
  if (norm === undefined) return null;
  const base = opts.cwd ?? process.cwd();
  // Read differently by the daemon and by the engine's process: refused (invalid).
  if (throughProcessView(norm, base)) return null;
  const lexical = resolve(base, norm);
  // Three readings of one argument: as written (normalised), as the kernel
  // walks it, and the realpath of the normalised path (or of its deepest
  // existing ancestor). Any one inside an entry is a hit, so whatever a tool
  // does with `..` and symlinks, a real target inside one is refused.
  return [...new Set([lexical, physicalPath(norm, base), realOfPrefix(lexical)])];
}

/**
 * The protected entry `p` falls in, or null. A NUL byte, or a `file:` URL that
 * isn't a path, is a hit (`invalid`): no file tool should be handed one.
 * Always null under the operator opt-out.
 */
export function checkProtectedPath(p: string, opts: CheckOptions = {}): ProtectedHit | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  return checkProtectedPathUnconditionally(p, opts);
}

/** {@link checkProtectedPath} without the opt-out (tests, and the opt-out's own test). */
export function checkProtectedPathUnconditionally(p: string, opts: CheckOptions = {}): ProtectedHit | null {
  if (typeof p !== "string") return null;
  if (p.includes("\0")) return { path: p, entry: "", class: "invalid", relation: "invalid" };
  const cands = candidateForms(p, opts);
  if (!cands) return { path: p, entry: "", class: "invalid", relation: "invalid" };
  for (const { entry, forms } of formsFor(opts, opts.access)) {
    if (opts.allowPluginWrites && entry.class === "plugin") continue;
    for (const c of cands)
      for (const f of forms)
        if (isWithin(f, c)) return { path: p, entry: entry.path, class: entry.class, relation: "inside", ...(entry.readable && { readable: true as const }) };
  }
  return null;
}

export interface SearchRootOptions extends Omit<CheckOptions, "access"> {
  /**
   * Also refuse a root that CONTAINS a protected entry (the data dir, `$HOME`,
   * `/`): for tools that read file contents or list recursively (Grep, Glob,
   * pi's grep/find). Not for a one-level listing (pi's `ls`), which shows only
   * names.
   */
  refuseAncestors: boolean;
}

/**
 * For a search or listing tool's root directory: refused when it is inside a
 * protected entry, and (with `refuseAncestors`) when it contains one.
 */
export function checkProtectedSearchRoot(root: string, opts: SearchRootOptions): ProtectedHit | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  // Searching and listing are reads.
  const inside = checkProtectedPathUnconditionally(root, { ...opts, access: "read" });
  if (inside || !opts.refuseAncestors) return inside;
  const cands = candidateForms(root, opts);
  if (!cands) return null;
  for (const { entry, forms } of formsFor(opts, "read")) {
    for (const c of cands) for (const f of forms) if (isWithin(c, f)) return { path: root, entry: entry.path, class: entry.class, relation: "ancestor" };
  }
  return null;
}

/**
 * For a session folder or workspace directory: refused when it is inside a
 * protected entry. The data directory itself is allowed; the agent works in it
 * normally and only the protected entries are refused. A folder inside an app
 * plugin is allowed too: its files stay write-protected per call.
 */
export function checkProtectedWorkingDir(dir: string, opts: ProtectedEntryOptions = {}): ProtectedHit | null {
  return checkProtectedPath(dir, { ...opts, cwd: "/", allowPluginWrites: true });
}

/** The app plugin entry (plugin-protection.ts) `dir` is inside, or null. For Codex's workspace-write turns. */
export function pluginEntryContaining(dir: string, opts: ProtectedEntryOptions = {}): ProtectedHit | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  const cands = candidateForms(dir, { ...opts, cwd: "/" });
  if (!cands) return null;
  for (const { entry, forms } of formsFor(opts)) {
    if (entry.class !== "plugin") continue;
    for (const c of cands)
      for (const f of forms) if (isWithin(f, c)) return { path: dir, entry: entry.path, class: entry.class, relation: "inside", readable: true };
  }
  return null;
}

/** The static (glob-free) leading directory of a glob pattern: `a/b/*.ts` → `a/b`, `**` → ``. */
export function globStaticPrefix(pattern: string): string {
  const parts = pattern.split(/[\\/]/);
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    if (/[*?[\]{}!]/.test(parts[i])) break;
    out.push(parts[i]);
  }
  // A pattern with no glob characters at all names a file: its directory is the root.
  const joined = out.join("/");
  return pattern.startsWith("/") && !joined ? "/" : joined;
}

/** The refusal an agent reads. */
export function protectedPathMessage(hit: ProtectedHit): string {
  if (hit.relation === "unscannable")
    return `Refused: this call's input is too large or too deeply nested for Callboard to check it for protected control files. Send a smaller input.`;
  if (hit.relation === "invalid")
    return `Refused: that path is not a valid file path (a NUL byte, a file: URL that names no file, or a path through /proc or /dev/fd, which means something different in each process).`;
  const label = PROTECTED_CLASS_LABELS[hit.class as ProtectedClass];
  if (hit.relation === "ancestor")
    return (
      `Refused: ${hit.path} contains Callboard's protected control files (${label}, at ${hit.entry}), and this tool would search inside them. ` +
      `Search a narrower folder that doesn't contain the Callboard data directory.`
    );
  if (hit.class === "plugin")
    return (
      `Refused: ${hit.path} is ${label}. Agents can read it but can't change it with file tools unless the chat's Code execution is Allow; ` +
      `ask the user to change the plugin, or to allow Code execution for this chat.`
    );
  if (hit.readable)
    return (
      `Refused: ${hit.path} is one of Callboard's protected control files (${label}). ` +
      `Agents can read it but can't change it with file tools; use Callboard's tools or the Settings UI instead.`
    );
  return (
    `Refused: ${hit.path} is one of Callboard's protected control files (${label}). ` +
    `Agents can't read or change it with file tools; use Callboard's tools or the Settings UI instead.`
  );
}

/**
 * For Callboard's own tools: the refusal for the first protected path among
 * `paths` (absent ones skipped), or null. Relative paths resolve against the
 * daemon's cwd, as the tools' own file reads do.
 */
export function protectedArgumentRefusal(paths: readonly (string | undefined | null)[]): string | null {
  for (const p of paths) {
    if (typeof p !== "string") continue;
    // Every such argument is a file the tool reads.
    const hit = checkProtectedPath(p, { access: "read" });
    // A malformed path is the tool's own validation's to report.
    if (hit && hit.relation !== "invalid") return protectedPathMessage(hit);
    // A hard link is a second name for a file, which no path check can see
    // through: these tools copy the file's bytes out (into storage, an
    // artifact, a canvas, the chat, an upload), so a file with more than one
    // link is refused outright. (pnpm-style hard-linked trees can't be copied
    // through them either; read them with the engine's own file tools.)
    try {
      const st = statSync(p);
      if (st.isFile() && st.nlink > 1)
        return `Refused: ${p} has ${st.nlink} hard links, and Callboard's tools won't copy a hard-linked file, since a hard link can be a second name for one of Callboard's protected control files. Copy the file to a new one first.`;
    } catch {
      /* missing: the tool's own check reports it */
    }
  }
  return null;
}

/** For a folder argument (a session folder, a workspace or worktree directory): the refusal, or null. */
export function protectedFolderRefusal(dirs: readonly (string | undefined | null)[]): string | null {
  for (const d of dirs) {
    if (typeof d !== "string") continue;
    const hit = checkProtectedWorkingDir(d);
    if (hit)
      return `Refused: ${d} is inside Callboard's protected control files (${hit.relation === "invalid" ? "not a valid path" : PROTECTED_CLASS_LABELS[hit.class as ProtectedClass]}), so no session or workspace can use it as its folder.`;
  }
  return null;
}

/**
 * The protected entry a directory that Callboard would move or remove
 * (archive a worktree, discard one) contains or lies inside, or null. The
 * "contains" direction matters here, unlike {@link protectedFolderRefusal}:
 * moving a directory moves every entry inside it, so a worktree holding an
 * app plugin or a known marketplace would take it out from under Callboard
 * (and a rescan would then drop the plugin). Every entry counts, readable
 * ones (plugins, marketplaces) included, lexically and through real paths.
 */
export function protectedContainedHit(dir: string, opts: ProtectedEntryOptions = {}): ProtectedHit | null {
  if (CONTROL_PATHS_UNPROTECTED) return null;
  if (typeof dir !== "string" || !dir || dir.includes("\0")) return { path: String(dir), entry: "", class: "invalid", relation: "invalid" };
  const lexical = resolve(expandHome(dir, opts.home ?? homedir()));
  const forms = [...new Set([lexical, realOfPrefix(lexical)])];
  for (const { entry, forms: entryForms } of formsFor(opts)) {
    for (const d of forms)
      for (const f of entryForms) {
        if (isWithin(d, f)) return { path: dir, entry: entry.path, class: entry.class, relation: "ancestor" };
        if (isWithin(f, d)) return { path: dir, entry: entry.path, class: entry.class, relation: "inside" };
      }
  }
  return null;
}

/** For a directory Callboard is asked to move, remove or take over: the refusal, or null. See {@link protectedContainedHit}. */
export function protectedContainedRefusal(dirs: readonly (string | undefined | null)[]): string | null {
  for (const d of dirs) {
    if (typeof d !== "string") continue;
    const hit = protectedContainedHit(d);
    if (!hit) continue;
    if (hit.relation === "invalid") return `Refused: ${d} is not a valid path.`;
    const label = PROTECTED_CLASS_LABELS[hit.class as ProtectedClass];
    return hit.relation === "ancestor"
      ? `Refused: ${d} contains ${hit.entry} (${label}), so Callboard won't move or remove it. Move that out first, or ask the user.`
      : `Refused: ${d} is inside ${hit.entry} (${label}), so Callboard won't move or remove it.`;
  }
  return null;
}

/** Throw (with {@link protectedPathMessage}) when `p` is protected. For Callboard's own path arguments. */
export function assertNotProtected(p: string, opts: CheckOptions = {}): void {
  const hit = checkProtectedPath(p, opts);
  if (hit) throw new ProtectedPathError(hit);
}

export class ProtectedPathError extends Error {
  constructor(readonly hit: ProtectedHit) {
    super(protectedPathMessage(hit));
    this.name = "ProtectedPathError";
  }
}

/** Log once, at daemon start, when the operator has turned the guard off. */
export function warnIfControlPathsUnprotected(): void {
  if (CONTROL_PATHS_UNPROTECTED)
    log.warn(
      "CALLBOARD_UNPROTECTED_CONTROL_PATHS=1: agent file tools may read and write Callboard's control files (seal key, caller keys, chat and job records, trust). Unset it unless you are inspecting the data directory from chats.",
    );
}
