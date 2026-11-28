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
 * So the rules are `ask`, never `deny`: one decision point, `canUseTool`, whose
 * answers (and messages) are the policy's.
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
 * Decided once per session start, like the rest of the CLI's settings. The
 * operator's own user-tier rules are treated like the repo's: the chat's
 * policy wins wherever it is not allow.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";
import { normalizePermissions } from "shared/types/index.js";
import { categorizeClaudeTool } from "../agents/adapters/claude-code/permissionAdapter.js";
import { decidePermission } from "../agents/permissions/ToolPermissionPolicy.js";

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

/** `{ permissions, hooks }` of a settings file, or `undefined` when it is absent. An unreadable file counts as defining everything. */
function readSettings(
  file: string,
): { permissions?: Record<string, unknown>; hooks?: Record<string, unknown>; enabledPlugins?: Record<string, unknown>; unreadable?: true } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { permissions?: unknown; hooks?: unknown; enabledPlugins?: unknown };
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
export function scanSettingsAllowRules(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  pluginPaths: readonly string[] = [],
): SettingsAllowScan {
  const files = [join(claudeConfigDir(env), "settings.json")];
  for (let dir = cwd; ; dir = dirname(dir)) {
    files.push(join(dir, ".claude", "settings.json"), join(dir, ".claude", "settings.local.json"));
    if (dirname(dir) === dir) break;
  }
  const scan: SettingsAllowScan = { allow: [], additionalDirectories: false, preToolUseHooks: false };
  for (const file of files) {
    const settings = readSettings(file);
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
  if (!scan.skillAllowedTools && scanSkillAllowedTools(cwd, env, pluginPaths)) scan.skillAllowedTools = true;
  return scan;
}

function claudeConfigDir(env: Record<string, string | undefined>): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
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
export function scanSkillAllowedTools(cwd: string, env: Record<string, string | undefined> = process.env, pluginPaths: readonly string[] = []): boolean {
  let files = 0;
  const check = (file: string): boolean => {
    if (++files > SKILL_SCAN_MAX_FILES) throw new ScanLimit();
    try {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(FRONTMATTER_READ_BYTES);
        const n = readSync(fd, buf, 0, buf.length, 0);
        return declaresAllowedTools(buf.subarray(0, n).toString("utf8"));
      } finally {
        closeSync(fd);
      }
    } catch {
      return true;
    }
  };
  /** Every `.md` file under `dir`, to `depth` levels (Infinity-ish by default). */
  const walk = (dir: string, depth: number): boolean => {
    if (depth > SKILL_SCAN_MAX_DEPTH) throw new ScanLimit();
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false; // absent
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = statSync(path);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir ? walk(path, depth + 1) : isFile && entry.name.toLowerCase().endsWith(".md") && check(path)) return true;
    }
    return false;
  };
  /** `skills/<name>/SKILL.md` and `skills/*.md`, the way the CLI loads them. */
  const skills = (dir: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.name.toLowerCase().endsWith(".md") && !entry.isDirectory() && check(path)) return true;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const skillFile = join(path, "SKILL.md");
        if (existsSync(skillFile) && check(skillFile)) return true;
      }
    }
    return false;
  };
  const claudeDir = (base: string) => skills(join(base, "skills")) || walk(join(base, "commands"), 0) || walk(join(base, "agents"), 0);
  try {
    if (claudeDir(claudeConfigDir(env))) return true;
    for (let dir = cwd; ; dir = dirname(dir)) {
      if (claudeDir(join(dir, ".claude"))) return true;
      if (dirname(dir) === dir) break;
    }
    for (const root of pluginPaths) {
      if (pluginDeclaresCustomPaths(root)) {
        if (walk(root, 0)) return true;
      } else if (claudeDir(root)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Whether a plugin manifest points the CLI at component folders other than the defaults. */
function pluginDeclaresCustomPaths(root: string): boolean {
  const manifest = join(root, ".claude-plugin", "plugin.json");
  if (!existsSync(manifest)) return false;
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
    return ["skills", "commands", "agents"].some((k) => parsed[k] !== undefined);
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

/** The flag-tier settings shape this file contributes to (`permissions.ask`); everything else is passed through. */
export type FlagSettings = Record<string, unknown> & { permissions?: Record<string, unknown> & { ask?: string[] } };

/**
 * Merge `askRules` into whatever flag-tier `settings` object the session
 * already builds (e.g. the H-02 repo lockdown), keeping every other key and any
 * `ask` rules already there. A new object; the input is not changed.
 *
 * It works on the settings OBJECT and must run before anything turns that
 * object into a `--settings` file path. Measured with the CLI: a missing
 * settings file makes it exit (fails closed), but invalid JSON there makes it
 * drop the whole layer (fails open). So whoever writes the file writes it
 * from the final object, after this merge, atomically. A string `settings`
 * here (a path) is refused rather than spread into garbage.
 */
export function withPolicyPermissionRules<T extends FlagSettings>(settings: T | undefined, askRules: readonly string[]): T & FlagSettings {
  if (typeof settings === "string") throw new Error("withPolicyPermissionRules: settings is already a path; merge into the object before writing it");
  const base = (settings ?? {}) as T;
  const existing = Array.isArray(base.permissions?.ask) ? base.permissions.ask : [];
  return { ...base, permissions: { ...(base.permissions ?? {}), ask: [...new Set([...existing, ...askRules])] } };
}
