/**
 * Flag-tier permission rules that keep settings-file allow rules from
 * deciding for the chat (H-01, PR 4).
 *
 * Claude Code sessions load `settingSources: ["user", "project", "local"]`, and
 * the CLI applies `permissions.allow` rules from those files BEFORE it calls
 * `canUseTool`. Measured against the bundled CLI (claude.settingsAllow.sdk.test.ts):
 *
 * - A user-tier `allow: ["Bash"]`, or a project/local one in a folder the CLI
 *   trusts, runs `Bash` with `canUseTool` never called — in a chat whose
 *   `codeExecution` is deny. The same holds for `Write`, for
 *   `mcp__<server>` / `mcp__<server>__*`, and for
 *   `permissions.additionalDirectories` (a Read of a listed directory skips
 *   `canUseTool`).
 * - Rules reach across tools: `allow: ["Edit(//etc/**)"]` approves a Read of
 *   `/etc/hostname`, and `allow: ["Read(//etc/**)"]` or `additionalDirectories:
 *   ["/etc"]` approves `Bash cat /etc/hostname`. So no attempt is made to
 *   work out which tools a rule covers: any rule at all counts.
 * - The CLI also approves some calls by itself, with no rule at all: Read/Glob/
 *   Grep inside the working directory, and read-only Bash there (`ls`, `cat`).
 * - PreToolUse hooks returning `allow` skip `canUseTool` too, for a tool with
 *   no ask rule.
 * - A flag-tier `permissions.allow: []` changes nothing (rule lists merge).
 * - A flag-tier `permissions.ask` rule wins over every allow rule, whatever its
 *   source or specificity, over hook allows, and over the CLI's own approvals:
 *   the call reaches `canUseTool`, which decides from the chat's live policy.
 *   With `canUseTool` answering allow, the call runs (the positive control),
 *   and measured no slower than the CLI approving it itself.
 * - An invalid value anywhere in the flag layer drops the whole layer — it
 *   fails open — so only plain string arrays are ever added here, and the
 *   real-CLI test proves the layer took effect.
 *
 * So the policy's rules are `ask`, never `deny`: one decision point,
 * `canUseTool`, whose answers (and messages) are the policy's. The one use of
 * `deny` is for paths nobody may approve on any level: Callboard's protected
 * control files (claude-protected-paths.ts), a separate contributor.
 *
 * Which tools get one: **all of them** — every MCP tool (`mcp__*`, and each
 * known server by name) and every gated built-in, on every axis, allow
 * included. On an allowed axis `canUseTool` answers at once, so that costs no
 * prompt, and a mid-run change to deny holds from the next call.
 *
 * One exception, so a default all-ask chat is not flooded with prompts: on an
 * axis the chat **asks** about, the tools the CLI approves by itself inside the
 * folder (Read, Glob, Grep, Bash, PowerShell) get no rule — their in-folder
 * reads and read-only commands stay unprompted, as they always were — unless
 * ANY settings file defines an allow rule, `additionalDirectories` or a
 * PreToolUse hook. Then they get rules too, since what those reach cannot be
 * told from their text.
 *
 * Not covered: a tool with no ask rule — the CLI built-ins callboard does not
 * gate (Agent, TodoWrite, Skill, …) — is still approved by an allow rule or a
 * PreToolUse hook answering "allow", without `canUseTool`. Once H-02 (#626)
 * is in, folder and user hooks run only in chats whose Code execution is
 * Allow, so for hooks this is limited to those chats.
 *
 * Skills and commands too: one whose frontmatter declares `allowed-tools`
 * pre-approves those tools once invoked, but an ask rule still wins (measured
 * for a user skill, a repo skill in an untrusted folder, and a user command).
 * So a loaded definition that declares it ends the in-folder exception, like
 * an allow rule ({@link scanSkillAllowedTools}). The CLI's own bundled skills
 * did not pre-approve Bash in the cases measured.
 *
 * Skills below the folder count too: the CLI discovers
 * `sub/.claude/skills` once the model touches a file in `sub/`, skipping it
 * only when git ignores the folder that holds `.claude` (`sub/`) — ignoring
 * the skill files (`*.md`), `.claude/` or `skills/` does not stop it (all
 * measured). It also looks inside `.git`, and in `node_modules` unless git
 * ignores it. Outside git, or past the walk's bounds, the answer is "yes".
 * PreToolUse hooks count wherever they come from: settings files, SDK
 * `options.hooks` (callboard's app-plugin hooks), a plugin's
 * `hooks/hooks.json` or its manifest's `hooks`.
 *
 * Measured and needing nothing: `CLAUDE_CONFIG_DIR` replaces `~/.claude`
 * entirely (skills under `$HOME/.claude` were not loaded with it set
 * elsewhere), which is what the scan reads; output styles with
 * `allowed-tools` pre-approved nothing.
 *
 * Recomputed before every CLI spawn ({@link policyAskContributor}, through
 * #626's `ClaudeSpawner`): the first query, nudges, stream recoveries and
 * model-switch continuations each start a process that rereads the folder, so
 * each gets rules from the chat's live policy and the folder as it is then.
 * Within one process the rules are fixed, like the rest of its settings. The
 * operator's own user-tier rules are treated like the repo's: the chat's
 * policy wins wherever it is not allow.
 */
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";
import { normalizePermissions } from "shared/types/index.js";
import { categorizeClaudeTool } from "../agents/adapters/claude-code/permissionAdapter.js";
import { decidePermission } from "../agents/permissions/ToolPermissionPolicy.js";
import { GIT_FIXED_ARGS, inertEnv } from "../utils/git-inert.js";
import type { SpawnSettingsContributor } from "./claude-spawn-options.js";

/** Claude Code built-ins callboard gates on a permission axis. All are current names (SDK `BUILTIN_TOOL_NAMES`). */
export const CLAUDE_POLICY_TOOL_NAMES = [
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Edit",
  "NotebookEdit",
  "Bash",
  "PowerShell",
  "Monitor",
  "WebFetch",
  "WebSearch",
] as const;

/** Built-ins the CLI approves by itself inside the working directory (measured: Read; `ls`/`cat` for Bash). */
const CLI_SELF_APPROVED = new Set(["Read", "Glob", "Grep", "Bash", "PowerShell"]);

/** What the session's settings files define that can approve a call without `canUseTool`. */
export interface SettingsAllowScan {
  /** Every `permissions.allow` entry found. */
  allow: string[];
  /** Whether any file lists `permissions.additionalDirectories`. */
  additionalDirectories: boolean;
  /** Whether any file defines a `PreToolUse` hook (one may answer "allow"). */
  preToolUseHooks?: boolean;
  /**
   * Whether a skill, command or agent definition the CLI loads declares
   * `allowed-tools` (or could: unparseable frontmatter, a plugin the scan
   * cannot see into). Invoking it pre-approves those tools for the rest of the
   * turn, without `canUseTool`. See {@link scanSkillAllowedTools}.
   */
  skillAllowedTools?: boolean;
}

/*
 * Everything below runs before every CLI spawn, inside the daemon that serves
 * every chat, so none of it blocks the event loop: file reads, folder walks
 * and git are all async (measured with a timer-drift probe, see the PR). The
 * bounds (file sizes, walk size/depth/time, git timeout) and their fail-closed
 * answers are unchanged. All scan state is local to one call, so concurrent
 * spawns share nothing mutable.
 */

/** Whether `path` exists (follows symlinks). */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** `{ permissions, hooks }` of a settings file, or `undefined` when it is absent. An unreadable file counts as defining everything. */
async function readSettings(
  file: string,
): Promise<
  { permissions?: Record<string, unknown>; hooks?: Record<string, unknown>; enabledPlugins?: Record<string, unknown>; unreadable?: true } | undefined
> {
  if (!(await exists(file))) return undefined;
  try {
    const parsed = JSON.parse(await readSmallFile(file)) as { permissions?: unknown; hooks?: unknown; enabledPlugins?: unknown };
    const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);
    return { permissions: obj(parsed?.permissions), hooks: obj(parsed?.hooks), enabledPlugins: obj(parsed?.enabledPlugins) };
  } catch {
    // The CLI may read it differently (or it may be fixed mid-session); the safe reading is "it could allow anything".
    return { unreadable: true };
  }
}

/**
 * The allow rules and `additionalDirectories` in the settings files the CLI
 * loads for `settingSources: ["user", "project", "local"]`: the user file
 * (`$CLAUDE_CONFIG_DIR` or `~/.claude`), and `.claude/settings.json` /
 * `.claude/settings.local.json` in `cwd` and every folder above it. Reading
 * more folders than the CLI does can only add rules — the safe side.
 */
export async function scanSettingsAllowRules(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  pluginPaths: readonly string[] = [],
  /** The SDK `options.hooks` the session passes (callboard's app-plugin hooks, buildHookOptions). */
  sdkHooks?: Record<string, unknown> | null,
): Promise<SettingsAllowScan> {
  const files = [join(claudeConfigDir(env), "settings.json")];
  for (let dir = cwd; ; dir = dirname(dir)) {
    files.push(join(dir, ".claude", "settings.json"), join(dir, ".claude", "settings.local.json"));
    if (dirname(dir) === dir) break;
  }
  const scan: SettingsAllowScan = { allow: [], additionalDirectories: false, preToolUseHooks: false };
  for (const file of files) {
    const settings = await readSettings(file);
    if (!settings) continue;
    if (settings.unreadable) {
      scan.allow.push("*");
      scan.additionalDirectories = true;
      scan.preToolUseHooks = true;
      scan.skillAllowedTools = true;
      continue;
    }
    // Plugins the CLI installs and enables itself: their skills are out of
    // this scan's sight, so they count as declaring allowed-tools.
    if (settings.enabledPlugins && Object.values(settings.enabledPlugins).some((v) => v !== false)) scan.skillAllowedTools = true;
    const perms = settings.permissions;
    if (Array.isArray(perms?.allow)) scan.allow.push(...perms.allow.filter((r): r is string => typeof r === "string"));
    if (Array.isArray(perms?.additionalDirectories) && perms.additionalDirectories.length > 0) scan.additionalDirectories = true;
    if (settings.hooks?.PreToolUse !== undefined) scan.preToolUseHooks = true;
  }
  if (!scan.skillAllowedTools && (await scanSkillAllowedTools(cwd, env, pluginPaths))) scan.skillAllowedTools = true;
  // PreToolUse hooks that do not live in a settings file: SDK callback hooks,
  // and the hooks a plugin brings (`hooks/hooks.json`, or its manifest's
  // `hooks` key). Measured: each one answering "allow" ran Bash unasked.
  if (hasPreToolUse(sdkHooks)) scan.preToolUseHooks = true;
  for (const root of pluginPaths) if (!scan.preToolUseHooks && (await pluginDeclaresPreToolUse(root))) scan.preToolUseHooks = true;
  return scan;
}

/** Whether a hooks map (`{ PreToolUse: [...] , ... }`) has PreToolUse entries. */
function hasPreToolUse(hooks: unknown): boolean {
  if (!hooks || typeof hooks !== "object") return false;
  if (!Object.hasOwn(hooks, "PreToolUse")) return false;
  const pre = (hooks as Record<string, unknown>).PreToolUse;
  return Array.isArray(pre) ? pre.length > 0 : pre !== undefined;
}

/**
 * Whether a plugin brings PreToolUse hooks: in `hooks/hooks.json` (a
 * `{ hooks: { PreToolUse } }` file), or under its manifest's `hooks` key —
 * inline, or a path (or paths) to such a file. Unreadable or unparseable
 * counts as yes.
 */
async function pluginDeclaresPreToolUse(root: string): Promise<boolean> {
  const fileDeclares = async (file: string): Promise<boolean> => {
    if (!(await exists(file))) return false;
    try {
      const parsed = JSON.parse(await readSmallFile(file)) as { hooks?: unknown };
      return hasPreToolUse(parsed?.hooks ?? parsed);
    } catch {
      return true;
    }
  };
  if (await fileDeclares(join(root, "hooks", "hooks.json"))) return true;
  const manifest = join(root, ".claude-plugin", "plugin.json");
  if (!(await exists(manifest))) return false;
  try {
    const hooks = (JSON.parse(await readSmallFile(manifest)) as { hooks?: unknown }).hooks;
    if (hooks === undefined) return false;
    const paths = typeof hooks === "string" ? [hooks] : Array.isArray(hooks) ? hooks : null;
    if (paths) {
      for (const p of paths) if (typeof p !== "string" || (await fileDeclares(join(root, p)))) return true;
      return false;
    }
    return hasPreToolUse((hooks as { hooks?: unknown }).hooks ?? hooks);
  } catch {
    return true;
  }
}

function claudeConfigDir(env: Record<string, string | undefined>): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

/** Largest settings / manifest / hooks file read (the same bound H-02's scan uses). */
const MAX_JSON_FILE_BYTES = 4 * 1024 * 1024;

/**
 * The text of a small regular file. Throws for anything else — a device
 * (`/dev/zero` never ends), a FIFO (the open blocks), a folder, or a file over
 * {@link MAX_JSON_FILE_BYTES} — so every caller's catch reads it as "could
 * approve anything" (fail closed), before any read starts.
 */
async function readSmallFile(file: string): Promise<string> {
  const st = await stat(file);
  if (!st.isFile() || st.size > MAX_JSON_FILE_BYTES) throw new Error(`${file}: not a regular file of at most 4 MiB`);
  return readFile(file, "utf8");
}

/** Upper bounds on the skill scan; past them it answers "yes" (fail closed). */
const SKILL_SCAN_MAX_FILES = 5000;
const SKILL_SCAN_MAX_DEPTH = 8;
const FRONTMATTER_READ_BYTES = 64 * 1024;

/** Thrown when a scan bound is hit: the answer becomes "declares allowed-tools". */
class ScanLimit extends Error {}

/**
 * Whether a markdown definition file declares (or might declare)
 * `allowed-tools`: its YAML frontmatter names it in any spelling
 * (`allowed-tools`, `allowedTools`, `allowed_tools`, any case, as a key or
 * inside a flow mapping), uses escapes that could spell it, or does not close. A file without frontmatter
 * declares nothing. An unreadable file counts as declaring.
 */
export function declaresAllowedTools(text: string): boolean {
  const body = text.replace(/^\uFEFF/, "");
  if (!/^\s*---\s*\r?\n/.test(body)) return false;
  const start = body.indexOf("---");
  const rest = body.slice(start + 3);
  const end = rest.search(/\r?\n---\s*(\r?\n|$)/);
  if (end < 0) return true;
  const frontmatter = rest.slice(0, end);
  return /allowed[\s_-]*tools/i.test(frontmatter) || /\\[ux0-9]/i.test(frontmatter);
}

/** Type flags of a directory entry, following a symlink. */
async function entryKind(dir: string, entry: Dirent): Promise<{ isDir: boolean; isFile: boolean } | undefined> {
  if (!entry.isSymbolicLink()) return { isDir: entry.isDirectory(), isFile: entry.isFile() };
  try {
    const st = await stat(join(dir, entry.name));
    return { isDir: st.isDirectory(), isFile: st.isFile() };
  } catch {
    return undefined;
  }
}

async function listDir(dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

/**
 * Whether any skill, command or agent definition Claude Code loads for this
 * session declares `allowed-tools` — the sources measured with the bundled
 * CLI (its `system/init` lists what it loaded):
 *
 * - user: `skills/<name>/SKILL.md` (one level — deeper ones were not loaded),
 *   `commands/**` and `agents/**` under `$CLAUDE_CONFIG_DIR` (or `~/.claude`);
 * - project: the same under `.claude/` in `cwd` AND every folder above it
 *   (a parent's skills were loaded), trusted folder or not;
 * - each plugin root in `pluginPaths` (`options.plugins`: callboard's app
 *   plugins, per-folder plugins and custom skills): its `skills/`,
 *   `commands/` and `agents/`. A plugin manifest that names custom
 *   component paths makes the whole plugin root count.
 *
 * Fail closed: an unreadable file, unclosed frontmatter, or a scan past its
 * bounds counts as declaring.
 */
export async function scanSkillAllowedTools(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  pluginPaths: readonly string[] = [],
): Promise<boolean> {
  let files = 0;
  const check = async (file: string): Promise<boolean> => {
    if (++files > SKILL_SCAN_MAX_FILES) throw new ScanLimit();
    let handle: FileHandle | undefined;
    try {
      // A FIFO would block the open, a device never end: only regular files are read.
      if (!(await stat(file)).isFile()) return true;
      handle = await open(file, "r");
      const buf = Buffer.alloc(FRONTMATTER_READ_BYTES);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      return declaresAllowedTools(buf.subarray(0, bytesRead).toString("utf8"));
    } catch {
      return true;
    } finally {
      await handle?.close().catch(() => {});
    }
  };
  /** Every `.md` file under `dir`. */
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (depth > SKILL_SCAN_MAX_DEPTH) throw new ScanLimit();
    const entries = await listDir(dir);
    if (!entries) return false; // absent
    for (const entry of entries) {
      const kind = await entryKind(dir, entry);
      if (!kind) continue;
      const path = join(dir, entry.name);
      if (kind.isDir ? await walk(path, depth + 1) : kind.isFile && entry.name.toLowerCase().endsWith(".md") && (await check(path))) return true;
    }
    return false;
  };
  /** `skills/<name>/SKILL.md` and `skills/*.md`, the way the CLI loads them. */
  const skills = async (dir: string): Promise<boolean> => {
    const entries = await listDir(dir);
    if (!entries) return false;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.name.toLowerCase().endsWith(".md") && !entry.isDirectory() && (await check(path))) return true;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const skillFile = join(path, "SKILL.md");
        if ((await exists(skillFile)) && (await check(skillFile))) return true;
      }
    }
    return false;
  };
  const claudeDir = async (base: string) =>
    (await skills(join(base, "skills"))) || (await walk(join(base, "commands"), 0)) || (await walk(join(base, "agents"), 0));
  try {
    if (await claudeDir(claudeConfigDir(env))) return true;
    for (let dir = cwd; ; dir = dirname(dir)) {
      if (await claudeDir(join(dir, ".claude"))) return true;
      if (dirname(dir) === dir) break;
    }
    // Below the folder: the CLI discovers `.claude/skills` in a subfolder once
    // the model touches a file there (measured), skipping only what git
    // ignores. So every `.claude` folder below `cwd` that git does not ignore
    // counts — and `.git` itself, which the CLI did not skip.
    for (const dotClaude of await descendantClaudeDirs(cwd)) {
      if (await claudeDir(dotClaude)) return true;
    }
    for (const root of pluginPaths) {
      if (await pluginDeclaresCustomPaths(root)) {
        if (await walk(root, 0)) return true;
      } else if (await claudeDir(root)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Bounds on the walk below `cwd`; past them the scan answers "declares" (fail closed). */
const DESCENDANT_MAX_DIRS = 20_000;
const DESCENDANT_MAX_DEPTH = 24;
const GIT_LIST_TIMEOUT_MS = 5_000;
/** Wall-clock budget for the walk (it runs before every spawn); past it, fail closed. */
const DESCENDANT_BUDGET_MS = 1_500;

/**
 * Run git with a hard timeout (SIGKILL: a hung git must not outlive it). Rejects on any failure.
 * Behind the daemon's fixed inert args (no hooks, no fsmonitor): `ls-files` runs
 * the repository's fsmonitor otherwise, on every spawn's scan. And without the
 * daemon's own `GIT_*` environment ({@link inertEnv}): `GIT_CONFIG_PARAMETERS`
 * would undo those args, `GIT_DIR`/`GIT_INDEX_FILE` would list another repository.
 */
function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...GIT_FIXED_ARGS, "-C", cwd, ...args],
      { encoding: "utf8", timeout: GIT_LIST_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024, env: inertEnv() },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    ).stdin?.end();
  });
}

/**
 * Every `.claude` folder below `cwd` (not `cwd/.claude` itself, which the
 * caller reads) that the CLI could discover: in a git work tree, those in
 * paths git lists (tracked, or untracked and not ignored —
 * `ls-files --cached --others --exclude-standard`, the CLI's own
 * measured rule), plus anything under a `.git` folder in `cwd`, plus the
 * targets of listed symlinks; elsewhere, all of them. Throws {@link ScanLimit}
 * when a bound is hit or git cannot answer.
 */
async function descendantClaudeDirs(cwd: string): Promise<string[]> {
  const found = new Set<string>();
  const visited = new Set<string>();
  let dirs = 0;
  // The walk's own budget, from its first step (not counting the git calls, which have their own timeout).
  let deadline: number | undefined;
  /** Every `.claude` folder under `dir`, following symlinked folders once each. */
  const walkAll = async (dir: string, depth: number): Promise<void> => {
    deadline ??= Date.now() + DESCENDANT_BUDGET_MS;
    if (depth > DESCENDANT_MAX_DEPTH || ++dirs > DESCENDANT_MAX_DIRS || Date.now() > deadline) throw new ScanLimit();
    let real: string;
    try {
      real = await realpath(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    const entries = await listDir(dir);
    if (!entries) return;
    for (const entry of entries) {
      const kind = await entryKind(dir, entry);
      if (!kind?.isDir) continue;
      const path = join(dir, entry.name);
      if (entry.name === ".claude") found.add(path);
      await walkAll(path, depth + 1);
    }
  };

  let inGit: boolean;
  try {
    inGit = (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch (err) {
    // Not a repository, or no git: walk everything. But a git that had to be
    // killed (hung, or a repo that makes it hang) could not answer: fail closed.
    if ((err as { killed?: boolean }).killed) throw new ScanLimit();
    inGit = false;
  }
  if (!inGit) {
    await walkAll(cwd, 0);
    found.delete(join(cwd, ".claude"));
    return [...found];
  }

  const gitList = async (args: string[]): Promise<string> => {
    try {
      return await git(cwd, ["ls-files", "-z", ...args]);
    } catch {
      throw new ScanLimit();
    }
  };
  const [listing, ignored] = await Promise.all([
    gitList(["--cached", "--others", "--exclude-standard", "--stage"]),
    gitList(["--others", "--ignored", "--exclude-standard", "--directory"]),
  ]);
  // The CLI skips a nested `.claude` only when the folder that HOLDS it is
  // ignored, not when the skill file or `.claude` itself is (measured: a
  // `.gitignore` of `*.md`, `.claude/` or `**/skills/` did not stop it). So
  // ignored entries count too, unless the ignored part ends above `.claude`:
  // `--directory` collapses an ignored folder to one `dir/` entry, and an
  // entry with a `.claude` segment means that `.claude` folder is reachable.
  for (const rel of ignored.split("\0")) {
    if (!rel) continue;
    const parts = rel.replace(/\/$/, "").split("/");
    const at = parts.indexOf(".claude");
    if (at > 0) found.add(join(cwd, ...parts.slice(0, at + 1)));
  }
  for (const record of listing.split("\0")) {
    if (!record) continue;
    // `--stage` prefixes tracked entries with "<mode> <object> <stage>\t"; untracked ones are bare paths.
    const tab = record.indexOf("\t");
    const staged = tab >= 0 && /^\d{6} [0-9a-f]+ \d$/.test(record.slice(0, tab));
    const mode = staged ? record.slice(0, 6) : undefined;
    const rel = staged ? record.slice(tab + 1) : record;
    const parts = rel.split("/");
    const at = parts.indexOf(".claude");
    if (at > 0) found.add(join(cwd, ...parts.slice(0, at + 1)));
    // A symlink (tracked mode 120000, or any untracked entry that is one) may lead to a folder with its own `.claude`.
    if (mode === "120000" || (!staged && (await isSymlinkToDir(join(cwd, rel))))) await walkAll(join(cwd, rel), 1);
    // A nested repository or submodule (mode 160000, or an untracked "dir/") is not listed inside: walk it.
    if (mode === "160000" || rel.endsWith("/")) await walkAll(join(cwd, rel), 1);
  }
  const dotGit = join(cwd, ".git");
  try {
    if ((await stat(dotGit)).isDirectory()) await walkAll(dotGit, 1);
  } catch (err) {
    if (err instanceof ScanLimit) throw err;
    /* a worktree's `.git` is a file, or there is none */
  }
  found.delete(join(cwd, ".claude"));
  return [...found];
}

async function isSymlinkToDir(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink() && (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a plugin manifest points the CLI at component folders other than the defaults. */
async function pluginDeclaresCustomPaths(root: string): Promise<boolean> {
  const manifest = join(root, ".claude-plugin", "plugin.json");
  if (!(await exists(manifest))) return false;
  try {
    const parsed = JSON.parse(await readSmallFile(manifest)) as Record<string, unknown>;
    return ["skills", "commands", "agents"].some((k) => Object.hasOwn(parsed, k) && parsed[k] !== undefined);
  } catch {
    return true;
  }
}

/** Whether any settings source could approve a call without `canUseTool` — then no tool keeps the in-folder exception. */
function settingsCanApprove(scan: SettingsAllowScan): boolean {
  return scan.allow.length > 0 || scan.additionalDirectories || scan.preToolUseHooks === true || scan.skillAllowedTools === true;
}

/**
 * The flag-tier `permissions.ask` rules for a chat under `permissions`.
 * `mcpServerNames` are the servers the session registers itself; `mcp__*`
 * covers the rest (plugin-loaded, project `.mcp.json`).
 */
export function policyAskRules(permissions: DefaultPermissions | null | undefined, scan: SettingsAllowScan, mcpServerNames: readonly string[] = []): string[] {
  const perms = normalizePermissions(permissions);
  const keepInFolderException = !settingsCanApprove(scan);
  const rules: string[] = [];
  for (const tool of CLAUDE_POLICY_TOOL_NAMES) {
    const decision = decidePermission(categorizeClaudeTool(tool), perms);
    // The one exception (see the header): on an ask axis, with nothing in the
    // settings that could approve calls, leave the CLI's own in-folder approvals.
    if (decision === "ask" && CLI_SELF_APPROVED.has(tool) && keepInFolderException) continue;
    rules.push(tool);
  }
  rules.push("mcp__*");
  for (const name of mcpServerNames) rules.push(`mcp__${name}`);
  return [...new Set(rules)];
}

/** Live inputs the per-spawn contributor reads; every getter is called at spawn time. */
export interface PolicyAskInputs {
  /** The chat's effective permissions now. */
  permissions: () => DefaultPermissions | null;
  /** Plugin roots the session hands the CLI (`options.plugins`). */
  pluginPaths: () => readonly string[];
  /** SDK `options.hooks` (callboard's app-plugin hooks). */
  sdkHooks: () => Record<string, unknown> | undefined;
  /** Servers the session registers (`options.mcpServers`). */
  mcpServerNames: () => readonly string[];
}

/**
 * The `permissions.ask` contribution for {@link ClaudeSpawner}: computed
 * before EVERY CLI spawn (first query, nudges, recoveries, model-switch
 * continuations) from the chat's live policy and the folder, user config and
 * plugins as they are then. A skill, settings rule or hook the agent writes
 * mid-run is therefore seen by the next process it starts.
 */
export function policyAskContributor(inputs: PolicyAskInputs): SpawnSettingsContributor {
  return {
    name: "policy-ask",
    async contribute(ctx) {
      if (ctx.providerKind !== "claude-code") return undefined;
      const scan = await scanSettingsAllowRules(ctx.cwd, ctx.env(), inputs.pluginPaths(), inputs.sdkHooks());
      return { settings: { permissions: { ask: policyAskRules(inputs.permissions(), scan, inputs.mcpServerNames()) } } };
    },
  };
}
