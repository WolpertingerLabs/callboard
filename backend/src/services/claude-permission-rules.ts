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
 * Decided once per session start, like the rest of the CLI's settings. The
 * operator's own user-tier rules are treated like the repo's: the chat's
 * policy wins wherever it is not allow.
 */
import { existsSync, readFileSync } from "node:fs";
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
}

/** `{ permissions, hooks }` of a settings file, or `undefined` when it is absent. An unreadable file counts as defining everything. */
function readSettings(file: string): { permissions?: Record<string, unknown>; hooks?: Record<string, unknown>; unreadable?: true } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { permissions?: unknown; hooks?: unknown };
    const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);
    return { permissions: obj(parsed?.permissions), hooks: obj(parsed?.hooks) };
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
export function scanSettingsAllowRules(cwd: string, env: Record<string, string | undefined> = process.env): SettingsAllowScan {
  const files = [join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "settings.json")];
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
      continue;
    }
    const perms = settings.permissions;
    if (Array.isArray(perms?.allow)) scan.allow.push(...perms.allow.filter((r): r is string => typeof r === "string"));
    if (Array.isArray(perms?.additionalDirectories) && perms.additionalDirectories.length > 0) scan.additionalDirectories = true;
    if (settings.hooks?.PreToolUse !== undefined) scan.preToolUseHooks = true;
  }
  return scan;
}

/** Whether any settings source could approve a call without `canUseTool` — then no tool keeps the in-folder exception. */
function settingsCanApprove(scan: SettingsAllowScan): boolean {
  return scan.allow.length > 0 || scan.additionalDirectories || scan.preToolUseHooks === true;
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
 */
export function withPolicyPermissionRules<T extends FlagSettings>(settings: T | undefined, askRules: readonly string[]): T & FlagSettings {
  const base = (settings ?? {}) as T;
  const existing = Array.isArray(base.permissions?.ask) ? base.permissions.ask : [];
  return { ...base, permissions: { ...(base.permissions ?? {}), ask: [...new Set([...existing, ...askRules])] } };
}
