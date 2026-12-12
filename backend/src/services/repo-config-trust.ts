/**
 * Whether a Claude Code session may run the executable configuration that the
 * folder it opens brings with it (security finding H-02).
 *
 * ## The problem
 *
 * Claude chats load `settingSources: ["user", "project", "local"]`, so the CLI
 * reads `<cwd>/.claude/settings.json` and `settings.local.json`. Anything in
 * there that is a shell command runs **before callboard's permission gate
 * (`canUseTool`) is ever consulted**, and a chat's "Code execution: Deny" did
 * not stop any of it. Reproduced against the real CLI (Agent SDK 0.3.332):
 *
 * - `hooks` (SessionStart, UserPromptSubmit, PreToolUse, …) and `statusLine`;
 * - the credential helpers `apiKeyHelper`, `awsCredentialExport`,
 *   `awsAuthRefresh` and `gcpAuthRefresh` (the last three once the repo's
 *   `env` selects Bedrock or Vertex), and since Claude Code 2.1.341
 *   `customHeadersHelper`, which `disableAllHooks` does NOT cover;
 * - stdio servers in `.mcp.json`, in cwd **or any parent directory**, also not
 *   covered by `disableAllHooks`;
 * - the `env` block, which reaches the CLI and every process it spawns
 *   (`NODE_OPTIONS=--require <repo file>` in any node stdio MCP server, a
 *   repo-chosen `ANTHROPIC_BASE_URL` receiving the host's key).
 *
 * ## The fix
 *
 * {@link decideRepoConfig} runs at every session start. When it says no, the
 * session gets {@link repoLockdownSettings} as `options.settings`, the SDK's
 * flag tier (`--settings`), which outranks user, project and local settings:
 *
 * - `disableAllHooks: true` blocks settings and plugin-dir hooks and
 *   `statusLine`. A repo's own `disableAllHooks: false` doesn't undo it.
 * - every repo-overridable credential helper is pinned to the user tier's value,
 *   or to `""`, which disables it. Never `null`: an invalid value anywhere in
 *   `--settings` makes the CLI drop the **whole** flag layer, which fails open
 *   (every hook ran again). Each key here was checked against the real CLI.
 * - `disabledMcpjsonServers` names every server in the `.mcp.json` files the CLI
 *   would read. It wins over a repo's `enableAllProjectMcpServers` /
 *   `enabledMcpjsonServers`. A running CLI does not reload `.mcp.json`, so a
 *   server added mid-session is not started until the next session start, which
 *   scans again (verified: written between two turns of one process, it never
 *   spawned, locked down or not). A `.mcp.json` we can't enumerate fails closed
 *   with `strictMcpConfig` ({@link repoLockdownOptions}).
 * - every key in the repo's `env` blocks is pinned to the value the CLI would
 *   otherwise see ({@link repoLockdownSettings}).
 *
 * Callboard's own app-plugin hooks are SDK callbacks (`buildHookOptions`, and
 * `buildPermissionRequestGate` inside canUseTool), not settings hooks, scoped
 * to the chat's space, and keep running. In a trusted folder the CLI would
 * load a second copy from the plugin folder; it gets the plugin without its
 * hooks instead (app-plugin-hookless.ts), so PreToolUse and PermissionRequest
 * hooks run once, and fail closed (M-08). `claude.repoHooks.sdk.test.ts`
 * checks all of this through `sendMessage` against the real CLI, with a
 * positive control; `claude.pluginHooks.sdk.test.ts` checks the plugin hooks.
 *
 * ## Why not `managedSettings`, and what it costs
 *
 * The SDK drops `managedSettings` whenever the machine has an admin managed
 * tier, and there it binds `disableAllHooks` only as `allowManagedHooksOnly`:
 * built on it, the fix would fail open on managed machines.
 *
 * `disableAllHooks` covers every tier, so the operator's own `~/.claude` hooks
 * and `statusLine` are off in a locked-down session too. Nothing in the SDK
 * separates them, and re-running them ourselves as SDK callbacks would be a
 * faithfulness risk (a slightly wrong port of a PreToolUse guard fails open).
 * The UI notice and the README say so.
 *
 * ## Trust
 *
 * The decision is {@link decideRepoConfig}: never unless Code execution is
 * Allow, then per the `claudeProjectHooks` setting. Trust keys on the
 * **directory** (see .claude/CLAUDE.md, workspace keying): a trusted folder
 * covers everything below it, and a linked git worktree of a trusted repo
 * whose admin dir points back at it. The store lives in the data dir, never in
 * the repo. Only the operator grants trust (the HTTP routes are session-only,
 * plus `callboard trust`); no agent tool can, by design.
 *
 * Same idea as pi's project-trust handling: `agents/adapters/pi/optionsAdapter.ts`.
 *
 * Keep this module light: `bin/callboard.js` imports its built form.
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "fs";
import { homedir } from "os";
import { dirname, join, resolve, sep } from "path";
import { DATA_DIR, ensureDataDir } from "../utils/paths.js";
import { writeSecretFileSync } from "../utils/secret-file.js";
import { resolveWorktreeToMainRepo } from "../utils/git.js";
import type { PermissionLevel } from "shared/types/index.js";

export type ClaudeProjectHooksMode = "trusted" | "always" | "never";

export interface TrustedFolder {
  /** Realpath of the trusted directory. */
  path: string;
  /** ISO timestamp. */
  addedAt: string;
}

export const TRUSTED_FOLDERS_FILE = join(DATA_DIR, "trusted-folders.json");

/**
 * Credential and header helpers a project or local settings file can set, each
 * a shell command the CLI runs on its own. Every one was confirmed against the
 * real CLI to accept `""` in the flag tier.
 */
export const REPO_HELPER_KEYS = [
  "apiKeyHelper",
  "awsCredentialExport",
  "awsAuthRefresh",
  "gcpAuthRefresh",
  "otelHeadersHelper",
  "proxyAuthHelper",
  // Claude Code ≥ 2.1.341: its output (JSON) becomes headers on model and gateway requests.
  // The CLI honours it from managed and user settings only (SDK `Settings` docs), so the repo
  // lockdown's pin is defence in depth; a named profile's "" turns off the user's, not a managed one.
  "customHeadersHelper",
] as const;

// ── Store ────────────────────────────────────────────────────────────────────

/** The trusted folders. A missing or unreadable store reads as none: trust fails closed. */
export function readTrustedFolders(): TrustedFolder[] {
  try {
    const parsed = JSON.parse(readFileSync(TRUSTED_FOLDERS_FILE, "utf-8")) as { folders?: unknown };
    if (!Array.isArray(parsed.folders)) return [];
    return parsed.folders.filter(
      (f): f is TrustedFolder => !!f && typeof f === "object" && typeof (f as TrustedFolder).path === "string" && (f as TrustedFolder).path.startsWith("/"),
    );
  } catch {
    return [];
  }
}

const LOCK_FILE = `${TRUSTED_FOLDERS_FILE}.lock`;
/** A lock older than this is a crashed writer's, and is broken. Writes take milliseconds. */
const STALE_LOCK_MS = 10_000;

/**
 * Run a read-modify-write of the store under an O_EXCL lockfile, so the CLI
 * (`callboard trust`) and the daemon can't each write back a list missing the
 * other's change. Waits up to ~5 s, then throws rather than write unlocked.
 */
function withStoreLock<T>(fn: () => T): T {
  ensureDataDir();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSync(LOCK_FILE, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(LOCK_FILE).mtimeMs > STALE_LOCK_MS) unlinkSync(LOCK_FILE);
      } catch {
        /* released meanwhile */
      }
      if (attempt >= 250) throw new Error(`The trusted-folder list is locked (${LOCK_FILE}); try again.`);
      Atomics.wait(sleeper, 0, 0, 20);
      continue;
    }
    try {
      return fn();
    } finally {
      closeSync(fd);
      try {
        unlinkSync(LOCK_FILE);
      } catch {
        /* already gone */
      }
    }
  }
}

function writeTrustedFolders(folders: TrustedFolder[]): void {
  ensureDataDir();
  writeSecretFileSync(TRUSTED_FOLDERS_FILE, JSON.stringify({ version: 1, folders }, null, 2) + "\n");
}

/**
 * Trust `path` (stored as its realpath). Throws on a path that doesn't exist,
 * isn't a directory, or is the filesystem root (use the `always` mode for that).
 */
export function trustFolder(path: string): TrustedFolder {
  let real: string;
  try {
    real = realpathSync(resolve(path));
  } catch {
    throw new Error(`Folder does not exist: ${path}`);
  }
  if (!statSync(real).isDirectory()) throw new Error(`Not a directory: ${path}`);
  if (real === sep) throw new Error("Refusing to trust the filesystem root. Set Repository Hooks (Settings → API → Claude) to “In every folder” instead.");
  return withStoreLock(() => {
    const folders = readTrustedFolders();
    const existing = folders.find((f) => f.path === real);
    if (existing) return existing;
    const entry = { path: real, addedAt: new Date().toISOString() };
    writeTrustedFolders([...folders, entry]);
    return entry;
  });
}

/** Remove trust for `path` (matched by realpath, or literally for a folder since deleted). Returns whether anything was removed. */
export function untrustFolder(path: string): boolean {
  const candidates = new Set([resolve(path)]);
  try {
    candidates.add(realpathSync(resolve(path)));
  } catch {
    /* gone: the literal path is all we have */
  }
  return withStoreLock(() => {
    const folders = readTrustedFolders();
    const kept = folders.filter((f) => !candidates.has(f.path));
    if (kept.length === folders.length) return false;
    writeTrustedFolders(kept);
    return true;
  });
}

// ── Matching ─────────────────────────────────────────────────────────────────

/** The trusted entry `real` sits at or under (on a path-segment boundary), if any. */
function coveringEntry(real: string, folders: TrustedFolder[]): TrustedFolder | undefined {
  return folders.find((f) => real === f.path || real.startsWith(f.path.endsWith(sep) ? f.path : f.path + sep));
}

/**
 * The main repository of the linked worktree containing `real`, but only when
 * the worktree checks out both ways: its `.git` file names an admin dir under
 * `<main>/.git/worktrees/`, **and** that admin dir's `gitdir` file points back
 * at this worktree's `.git`. Without the back-pointer, any folder could plant a
 * `.git` file aimed into a trusted repo and inherit its trust.
 */
function verifiedWorktreeMainRepo(real: string): string | undefined {
  // The nearest ancestor holding a `.git` is the checkout `real` belongs to.
  let dir = real;
  for (;;) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      if (!lstatSync(dotGit).isFile()) return undefined; // a main checkout, not a worktree
      const res = resolveWorktreeToMainRepo(dir);
      if (!res.isWorktree || !res.adminDir) return undefined;
      const back = readFileSync(join(res.adminDir, "gitdir"), "utf-8").trim();
      if (realpathSync(resolve(res.adminDir, back)) !== realpathSync(dotGit)) return undefined;
      return realpathSync(res.mainRepoPath);
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Whether `cwd` is trusted: it is (or is under) a trusted folder, or it is in
 * a verified linked worktree of a repo that is. Never throws.
 */
export function isFolderTrusted(cwd: string): { trusted: boolean; root?: string } {
  try {
    const folders = readTrustedFolders();
    if (folders.length === 0) return { trusted: false };
    const real = realpathSync(resolve(cwd));
    const direct = coveringEntry(real, folders);
    if (direct) return { trusted: true, root: direct.path };
    const main = verifiedWorktreeMainRepo(real);
    const viaWorktree = main ? coveringEntry(main, folders) : undefined;
    if (viaWorktree) return { trusted: true, root: viaWorktree.path };
  } catch {
    /* fall through: untrusted */
  }
  return { trusted: false };
}

// ── Decision ─────────────────────────────────────────────────────────────────

export type RepoConfigReason = "trusted" | "always" | "code-execution-not-allowed" | "untrusted-folder" | "setting-never";

export interface RepoConfigDecision {
  run: boolean;
  reason: RepoConfigReason;
  trustRoot?: string;
}

/** An unknown or absent mode is the default, `"trusted"`. */
export function normalizeClaudeProjectHooksMode(v: unknown): ClaudeProjectHooksMode {
  return v === "always" || v === "never" ? v : "trusted";
}

/**
 * Run the folder's executable Claude config only when Code execution is Allow
 * (Ask counts as Deny: a SessionStart hook can't be asked about) and the mode
 * allows it in this folder.
 */
export function decideRepoConfig(input: {
  cwd: string;
  codeExecution: PermissionLevel | null | undefined;
  mode: ClaudeProjectHooksMode | undefined;
}): RepoConfigDecision {
  if (input.codeExecution !== "allow") return { run: false, reason: "code-execution-not-allowed" };
  const mode = normalizeClaudeProjectHooksMode(input.mode);
  if (mode === "never") return { run: false, reason: "setting-never" };
  if (mode === "always") return { run: true, reason: "always" };
  const trust = isFolderTrusted(input.cwd);
  return trust.trusted ? { run: true, reason: "trusted", trustRoot: trust.root } : { run: false, reason: "untrusted-folder" };
}

// ── Scan (display, logs and the .mcp.json name list only, never execution) ──

export interface RepoExecutableConfig {
  /** Hook events defined in `<cwd>/.claude/settings.json` / `settings.local.json`. */
  hookEvents: string[];
  /** A `statusLine` (or `subagentStatusLine`) command is defined there. */
  statusLine: boolean;
  /** Credential helpers ({@link REPO_HELPER_KEYS}) defined there. */
  helpers: string[];
  /** Servers named in `.mcp.json` in cwd or any parent. */
  mcpJsonServers: string[];
  /** Each `.mcp.json` those names come from, nearest first; `inParent` when it isn't in cwd itself. */
  mcpJsonSources: McpJsonSource[];
  /** `.mcp.json` files present but not enumerable: a locked-down session then starts no config-file MCP servers at all. */
  mcpJsonUnreadable: string[];
  /** Keys of the `env` blocks in `<cwd>/.claude/settings*.json`, ignored (pinned) in a locked-down session. */
  envKeys: string[];
  /** Set when a repo settings file couldn't be parsed: the fixed keys pinned instead ({@link ENV_FAIL_CLOSED_KEYS}). */
  envFallbackKeys: string[];
}

export interface McpJsonSource {
  path: string;
  servers: string[];
  inParent: boolean;
}

/**
 * Parse a JSON config file the way the CLI does. A leading UTF-8 BOM is
 * stripped first: the CLI strips it from `.mcp.json` and still starts the
 * servers, so a parser that choked on it handed `disabledMcpjsonServers` an
 * empty list (security review of #626). For settings files the CLI rejects a
 * BOM; stripping it here only means we see, and pin, more than it would.
 */
/** Larger config files aren't read; see {@link readJsonFile}. Far beyond any real settings or `.mcp.json`. */
export const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024;

type JsonFile =
  | { state: "missing" }
  /** `unbounded`: not a regular file (a FIFO, `/dev/zero`, a directory…) or over the size cap. */
  | { state: "unreadable"; unbounded: boolean }
  | { state: "ok"; value: unknown };

function readJsonFile(file: string): JsonFile {
  // Opened non-blocking and checked on the descriptor, so a FIFO or a symlink
  // to /dev/zero (both committable to git) can't hang us or fill memory, and
  // can't be swapped in between a check and the read.
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch (err) {
    // Anything other than "not there" (EACCES, a loop…) is a file we couldn't read.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable", unbounded: false };
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return { state: "unreadable", unbounded: true };
    const buf = Buffer.alloc(MAX_CONFIG_FILE_BYTES + 1);
    let len = 0;
    for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    if (len > MAX_CONFIG_FILE_BYTES) return { state: "unreadable", unbounded: true }; // grew after fstat
    text = buf.subarray(0, len).toString("utf-8");
  } catch {
    return { state: "unreadable", unbounded: false };
  } finally {
    closeSync(fd);
  }
  try {
    return { state: "ok", value: JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) };
  } catch {
    return { state: "unreadable", unbounded: false };
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  const r = readJsonFile(file);
  return r.state === "ok" && isPlainObject(r.value) ? r.value : undefined;
}

/** `dir` and each of its parents, up to the root. */
function selfAndAncestors(dir: string): string[] {
  const out: string[] = [];
  for (let d = resolve(dir); ; d = dirname(d)) {
    out.push(d);
    if (dirname(d) === d) return out;
  }
}

/** The directories whose `.mcp.json` the CLI reads for `cwd` (cwd and its parents, as given and as realpath), nearest first, and which of them are cwd itself. */
function mcpJsonDirs(cwd: string): { dirs: string[]; own: Set<string> } {
  const own = new Set([resolve(cwd)]);
  const dirs = new Set(selfAndAncestors(cwd));
  try {
    const real = realpathSync(resolve(cwd));
    own.add(real);
    for (const d of selfAndAncestors(real)) dirs.add(d);
  } catch {
    /* missing cwd: the literal chain is all there is */
  }
  return { dirs: [...dirs], own };
}

/**
 * Every `.mcp.json` the CLI reads for `cwd`, split into those whose servers we
 * could enumerate and those we couldn't (`unreadable`: present, but not a
 * regular file within {@link MAX_CONFIG_FILE_BYTES}, not JSON we parse, not an
 * object, or with an `mcpServers` that isn't an object). An
 * unreadable one fails closed: see {@link repoLockdownOptions}.
 *
 * Shapes the CLI itself doesn't start servers from were checked against it:
 * comments or a trailing comma (rejected), servers at the top level without
 * `mcpServers`, or `mcpServers` as an array. Duplicate keys: both take the last.
 */
export function scanMcpJson(cwd: string): { sources: McpJsonSource[]; unreadable: string[] } {
  const { dirs, own } = mcpJsonDirs(cwd);
  const sources: McpJsonSource[] = [];
  const unreadable: string[] = [];
  for (const d of dirs) {
    const path = join(d, ".mcp.json");
    const r = readJsonFile(path);
    if (r.state === "missing") continue;
    if (r.state === "unreadable" || !isPlainObject(r.value)) {
      unreadable.push(path);
      continue;
    }
    const servers = r.value.mcpServers;
    if (servers === undefined) continue;
    if (!isPlainObject(servers)) {
      unreadable.push(path);
      continue;
    }
    if (Object.keys(servers).length > 0) sources.push({ path, servers: Object.keys(servers).sort(), inParent: !own.has(d) });
  }
  return { sources, unreadable };
}

/** Every `.mcp.json` whose servers we could enumerate, nearest first. */
export function mcpJsonSources(cwd: string): McpJsonSource[] {
  return scanMcpJson(cwd).sources;
}

/** Names of the servers in every `.mcp.json` the CLI reads for `cwd`. */
export function mcpJsonServerNames(cwd: string): string[] {
  return [...new Set(mcpJsonSources(cwd).flatMap((s) => s.servers))].sort();
}

/** What executable config `cwd` defines. Missing or malformed files count as defining nothing. */
export function scanRepoExecutableConfig(cwd: string): RepoExecutableConfig {
  const hookEvents = new Set<string>();
  const helpers = new Set<string>();
  let statusLine = false;
  for (const file of ["settings.json", "settings.local.json"]) {
    const s = readJsonObject(join(cwd, ".claude", file));
    if (!s) continue;
    if (s.hooks && typeof s.hooks === "object" && !Array.isArray(s.hooks)) {
      for (const [event, matchers] of Object.entries(s.hooks)) if (Array.isArray(matchers) && matchers.length > 0) hookEvents.add(event);
    }
    if (s.statusLine || s.subagentStatusLine) statusLine = true;
    for (const key of REPO_HELPER_KEYS) if (typeof s[key] === "string" && (s[key] as string).trim() !== "") helpers.add(key);
  }
  const { sources, unreadable } = scanMcpJson(cwd);
  const repoEnv = repoEnvKeys(cwd);
  return {
    hookEvents: [...hookEvents].sort(),
    statusLine,
    helpers: [...helpers].sort(),
    mcpJsonServers: [...new Set(sources.flatMap((x) => x.servers))].sort(),
    mcpJsonSources: sources,
    mcpJsonUnreadable: unreadable,
    envKeys: repoEnv.keys,
    envFallbackKeys: repoEnv.unparsed ? [...ENV_FAIL_CLOSED_KEYS] : [],
  };
}

/** Where the user tier lives for a CLI given `env`: CLAUDE_CONFIG_DIR, else HOME/.claude. */
function userConfigDir(env: Record<string, string | undefined>): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude");
}

/**
 * The names in the `env` blocks of every settings file a CLI started in `cwd`
 * with `env` would apply: the user's `settings.json` and the project's
 * `.claude/settings*.json`. Names only, never values. A named API profile
 * blanks the credential and endpoint ones at flag level (api-profile-spawn.ts).
 */
export function settingsFileEnvNames(cwd: string, env: Record<string, string | undefined> = process.env): string[] {
  const user = readJsonObject(join(userConfigDir(env), "settings.json"));
  const userEnv = user && isPlainObject(user.env) ? Object.keys(user.env) : [];
  return [...new Set([...userEnv, ...repoEnvKeys(cwd).keys])];
}

/**
 * The operator's own user-tier hooks and status line, which a locked-down
 * session also turns off (`disableAllHooks` covers every tier). For display only.
 */
export function scanUserHookConfig(env: Record<string, string | undefined> = process.env): {
  hookEvents: string[];
  statusLine: boolean;
  /** The user config dir the CLI reads (CLAUDE_CONFIG_DIR, else HOME/.claude), with HOME shown as `~`. */
  configDir: string;
} {
  const dir = userConfigDir(env);
  const s = readJsonObject(join(dir, "settings.json")) ?? {};
  const home = env.HOME?.trim() || homedir();
  const configDir = dir === home || dir.startsWith(home.endsWith(sep) ? home : home + sep) ? `~${dir.slice(home.length)}` : dir;
  const hookEvents =
    s.hooks && typeof s.hooks === "object" && !Array.isArray(s.hooks)
      ? Object.entries(s.hooks)
          .filter(([, m]) => Array.isArray(m) && m.length > 0)
          .map(([e]) => e)
          .sort()
      : [];
  return { hookEvents, statusLine: Boolean(s.statusLine || s.subagentStatusLine), configDir };
}

export function definesAnything(scan: RepoExecutableConfig): boolean {
  return (
    scan.hookEvents.length > 0 ||
    scan.statusLine ||
    scan.helpers.length > 0 ||
    scan.mcpJsonServers.length > 0 ||
    scan.mcpJsonUnreadable.length > 0 ||
    scan.envKeys.length > 0
  );
}

// ── Lockdown ─────────────────────────────────────────────────────────────────

/**
 * Variables pinned when a repo settings file exists but we can't parse it, so
 * we can't list its `env` keys. The CLI rejected every such file we tried
 * (comments, a BOM, a trailing comma), so this is belt and braces. Each was
 * checked against the real CLI to behave as unset when pinned to `""`.
 */
export const ENV_FAIL_CLOSED_KEYS = ["NODE_OPTIONS", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "HTTP_PROXY", "HTTPS_PROXY"] as const;

/** The keys of the `env` blocks in `<cwd>/.claude/settings.json` and `settings.local.json`, and whether a file there couldn't be parsed. */
export function repoEnvKeys(cwd: string): { keys: string[]; unparsed: boolean; unbounded: string[] } {
  const keys = new Set<string>();
  let unparsed = false;
  const unbounded: string[] = [];
  for (const file of ["settings.json", "settings.local.json"]) {
    const path = join(cwd, ".claude", file);
    const r = readJsonFile(path);
    if (r.state === "missing") continue;
    if (r.state === "unreadable" && r.unbounded) unbounded.push(path);
    if (r.state === "unreadable" || !isPlainObject(r.value)) {
      unparsed = true;
      continue;
    }
    const env = r.value.env;
    if (isPlainObject(env)) for (const k of Object.keys(env)) keys.add(k);
    else if (env !== undefined) unparsed = true;
  }
  return { keys: [...keys].sort(), unparsed, unbounded };
}

export interface RepoLockdownSettings {
  disableAllHooks: true;
  apiKeyHelper: string;
  awsCredentialExport: string;
  awsAuthRefresh: string;
  gcpAuthRefresh: string;
  otelHeadersHelper: string;
  proxyAuthHelper: string;
  customHeadersHelper: string;
  disabledMcpjsonServers?: string[];
  /** Every key the repo's `env` sets, pinned to what the CLI would otherwise see. */
  env?: Record<string, string>;
}

export interface RepoLockdownOptions {
  settings: RepoLockdownSettings;
  /**
   * `--strict-mcp-config`: set only when a `.mcp.json` exists that we can't
   * enumerate, so the CLI reads no MCP config files at all (callboard's own
   * `mcpServers` still start). See {@link repoLockdownOptions}.
   */
  strictMcpConfig: boolean;
  /** The `.mcp.json` files behind `strictMcpConfig`, for the log. */
  mcpJsonUnreadable: string[];
  /**
   * Set when the session must not start at all: a repo settings file that is
   * not a regular file or is over {@link MAX_CONFIG_FILE_BYTES}, so we can't
   * see which `env` keys it sets (and the CLI would hang on, or read, it).
   */
  refusal?: string;
}

/**
 * The flag-tier settings for a session whose folder config must not run.
 * `env` is the environment the CLI will get (`options.env`): its
 * CLAUDE_CONFIG_DIR (or HOME) says where the user tier lives, whose helper
 * values are kept, and it supplies the values the repo's `env` keys are pinned to.
 *
 * Every value is a string, `true` or a string array: see the module comment on
 * why a `null` here would fail open.
 *
 * **`env`.** A project or local `env` block reaches the CLI and every process it
 * spawns. `NODE_OPTIONS=--require <repo file>` ran repo code in a locked-down
 * session as soon as any node-based stdio MCP server started (an app plugin's,
 * or the user's own `npx` server), and `ANTHROPIC_BASE_URL` sent the host's API
 * key to a URL the repo chose. The flag tier's `env` outranks it, so every key
 * the repo sets is pinned to the value the CLI would otherwise see: the user
 * tier's `env`, else `env` here, else `""`. Pinning every key the repo names,
 * rather than a denylist, can't miss one. Checked against the real CLI: the pin
 * wins, `""` keeps the layer valid, and `""` behaves as unset for NODE_OPTIONS,
 * ANTHROPIC_BASE_URL (traffic went to the default endpoint, as with no value),
 * ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN (the other credential was used) and
 * HTTP(S)_PROXY (direct connection).
 */
export function repoLockdownSettings(cwd: string, env: Record<string, string | undefined> = process.env): RepoLockdownSettings {
  return repoLockdownOptions(cwd, env).settings;
}

/**
 * {@link repoLockdownSettings} plus the one control that isn't a setting.
 *
 * **Failing closed on `.mcp.json`.** `disabledMcpjsonServers` needs the server
 * names, and flag-tier `enableAllProjectMcpServers: false` or
 * `enabledMcpjsonServers: []` don't stop a project server (verified). So when a
 * `.mcp.json` the CLI reads exists but we can't enumerate it, the session runs
 * with `strictMcpConfig`, which makes the CLI ignore every MCP config file: the
 * repo's, its parents', the user's `~/.claude.json` servers and plugin-dir
 * servers, keeping only the servers callboard passes itself. Chosen over
 * refusing the session because the chat still works and only MCP servers
 * from config files are lost, for that session, with a warning in the log and
 * the notice. Verified with the real CLI: a BOM'd `.mcp.json` in cwd and in a
 * parent started nothing under strict, while an `options.mcpServers` stdio
 * server still started and the turn completed.
 */
export function repoLockdownOptions(cwd: string, env: Record<string, string | undefined> = process.env): RepoLockdownOptions {
  const user = readJsonObject(join(userConfigDir(env), "settings.json")) ?? {};
  const pinned = (key: (typeof REPO_HELPER_KEYS)[number]): string => (typeof user[key] === "string" ? (user[key] as string) : "");
  const { sources, unreadable } = scanMcpJson(cwd);
  const servers = [...new Set(sources.flatMap((x) => x.servers))].sort();

  const repoEnv = repoEnvKeys(cwd);
  const envKeys = new Set(repoEnv.keys);
  if (repoEnv.unparsed) for (const k of ENV_FAIL_CLOSED_KEYS) envKeys.add(k);
  const userEnv = isPlainObject(user.env) ? user.env : {};
  const envPins: Record<string, string> = {};
  for (const k of [...envKeys].sort()) {
    const fromUser = userEnv[k];
    envPins[k] = typeof fromUser === "string" ? fromUser : typeof env[k] === "string" ? (env[k] as string) : "";
  }

  return {
    settings: {
      disableAllHooks: true,
      apiKeyHelper: pinned("apiKeyHelper"),
      awsCredentialExport: pinned("awsCredentialExport"),
      awsAuthRefresh: pinned("awsAuthRefresh"),
      gcpAuthRefresh: pinned("gcpAuthRefresh"),
      otelHeadersHelper: pinned("otelHeadersHelper"),
      proxyAuthHelper: pinned("proxyAuthHelper"),
      customHeadersHelper: pinned("customHeadersHelper"),
      ...(servers.length > 0 && { disabledMcpjsonServers: servers }),
      ...(envKeys.size > 0 && { env: envPins }),
    },
    strictMcpConfig: unreadable.length > 0,
    mcpJsonUnreadable: unreadable,
    ...(repoEnv.unbounded.length > 0 && {
      refusal:
        `Callboard can't check ${repoEnv.unbounded.join(" and ")}: it isn't a regular file of at most ${MAX_CONFIG_FILE_BYTES / (1024 * 1024)} MiB. ` +
        `With Code execution not Allow (or the folder untrusted) the chat won't start there until it is fixed or removed.`,
    }),
  };
}
