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
 * - The CLI also approves some calls by itself, with no rule at all: Read/Glob/
 *   Grep inside the working directory, and read-only Bash there (`ls`, `cat`).
 *   That too skipped `canUseTool`, so a chat's deny did not hold for them.
 * - A flag-tier `permissions.allow: []` changes nothing (rule lists merge).
 * - A flag-tier `permissions.ask` rule wins over every allow rule, whatever its
 *   source or specificity, and over the CLI's own approvals: the call reaches
 *   `canUseTool`, which decides from the chat's live policy. With `canUseTool`
 *   answering allow, the call runs (the positive control).
 * - An invalid value anywhere in the flag layer drops the whole layer — it
 *   fails open — so only plain string arrays are ever added here, and the
 *   real-CLI test proves the layer took effect.
 *
 * So the rules are `ask`, never `deny`: one decision point, `canUseTool`, whose
 * answers (and messages) are the policy's.
 *
 * Which tools get one:
 * - **Every MCP tool** (`mcp__*`, and each known server by name). The CLI asks
 *   for MCP calls unless a rule allows them, and every MCP name has a non-null
 *   policy decision (Callboard's table, `codeExecution` for third-party,
 *   `computerControl`), so this costs no extra prompt: an ungated Callboard
 *   tool is answered "allow" at once.
 * - Built-ins on an axis the chat **denies**: all of them, so the CLI's own
 *   in-folder approvals stop too.
 * - Built-ins on an axis the chat **asks** about: the ones the CLI prompts for
 *   anyway (no change unless a rule allowed them). The ones it approves by
 *   itself in the folder (Read, Glob, Grep, Bash, PowerShell) only when a
 *   settings file allow-lists them, or — for the read tools — lists
 *   `additionalDirectories`; otherwise every in-folder read of a default
 *   all-ask chat would prompt.
 * - Axes the chat **allows**: none. Allow rules agree with the policy there.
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
const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);

/** What the session's settings files allow-list, as far as permission rules go. */
export interface SettingsAllowScan {
  /** Every `permissions.allow` entry found. */
  allow: string[];
  /** Whether any file lists `permissions.additionalDirectories`. */
  additionalDirectories: boolean;
}

function readPermissions(file: string): { allow?: unknown; additionalDirectories?: unknown } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { permissions?: unknown };
    return parsed && typeof parsed.permissions === "object" && parsed.permissions ? (parsed.permissions as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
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
  const scan: SettingsAllowScan = { allow: [], additionalDirectories: false };
  for (const file of files) {
    const perms = readPermissions(file);
    if (!perms) continue;
    if (Array.isArray(perms.allow)) scan.allow.push(...perms.allow.filter((r): r is string => typeof r === "string"));
    if (Array.isArray(perms.additionalDirectories) && perms.additionalDirectories.length > 0) scan.additionalDirectories = true;
  }
  return scan;
}

/** Whether an allow rule could cover `tool`: its bare name, a `Tool(…)` specifier, or a wildcard. */
function ruleNames(rule: string, tool: string): boolean {
  const r = rule.trim();
  return r === tool || r.startsWith(`${tool}(`) || r === "*" || r.startsWith("*(");
}

/**
 * The flag-tier `permissions.ask` rules for a chat under `permissions`.
 * `mcpServerNames` are the servers the session registers itself; `mcp__*`
 * covers the rest (plugin-loaded, project `.mcp.json`).
 */
export function policyAskRules(permissions: DefaultPermissions | null | undefined, scan: SettingsAllowScan, mcpServerNames: readonly string[] = []): string[] {
  const perms = normalizePermissions(permissions);
  const rules: string[] = [];
  for (const tool of CLAUDE_POLICY_TOOL_NAMES) {
    const decision = decidePermission(categorizeClaudeTool(tool), perms);
    if (decision === "allow") continue;
    if (decision === "ask" && CLI_SELF_APPROVED.has(tool)) {
      const allowListed = scan.allow.some((r) => ruleNames(r, tool)) || (READ_TOOLS.has(tool) && scan.additionalDirectories);
      if (!allowListed) continue;
    }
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
