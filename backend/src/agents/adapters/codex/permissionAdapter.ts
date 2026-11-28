/**
 * Permission translation: callboard {@link DefaultPermissions} (plus the global
 * `codexSandboxMode` setting) → the Codex settings for one turn.
 *
 * Claude and OpenRouter gate tools *per call* (a `canUseTool` callback fires for
 * each invocation). Codex, run through `codex exec` as the SDK does, has no
 * such hook and no approval channel: codex-cli 0.172.0 refuses command, patch
 * and permission approvals in exec mode, and the SDK's event stream has no
 * approval event. `approval_policy = "on-request"` therefore never puts a
 * question to the user; an escalation out of the sandbox is simply rejected
 * (and `"untrusted"` is no longer accepted by the CLI at all). Callboard's own
 * tools are the exception: they run in callboard's process, so their handlers
 * check the chat's policy per call and raise the same permission prompt as the
 * other engines (`guardSpecByPolicy`, services/permission-ceiling.ts).
 *
 * So for Codex's built-in tools an axis that would "ask" is enforced as
 * "deny", the one reading that never lets the model do something the user
 * wanted to be asked about first:
 *
 * | Setting                                        | Rule                                                                  |
 * | ---------------------------------------------- | --------------------------------------------------------------------- |
 * | `sandboxMode`                                  | stricter of the permission ceiling ({@link resolveSandboxMode}) and the global setting |
 * | `approvalPolicy`                               | `never` only at `danger-full-access` with no "ask"; else `on-request` |
 * | `approvals_reviewer`                           | always `"user"`, so no automated reviewer approves an escalation      |
 * | `features.shell_tool`, `features.unified_exec` | off unless `codeExecution` is allow                                   |
 * | `networkAccessEnabled`                         | `false` unless `webAccess` is allow (never forced to `true`)          |
 * | `webSearchMode`                                | `"disabled"` unless `webAccess` is allow                              |
 * | other built-ins ({@link BUILTIN_FEATURE_GATES}) | off unless the axes they reach are allow (see that table)             |
 *
 * Every Codex tier lets commands run (`read-only` only blocks writes and
 * network), so the tier alone can't keep a shell from a chat that doesn't
 * allow code execution: the shell tools are switched off by feature flag.
 * Codex applies all of these per `codex exec` invocation, and a resumed thread
 * runs under the resume's settings, so they are recomputed for every turn of
 * every session kind.
 *
 * Absent or malformed permissions are normalised first
 * ({@link normalizePermissions}): every built-in axis reads as "ask", so they
 * get the most restricted result, never the user's own `config.toml` defaults.
 *
 * `browserControl`, `computerControl` and `sandboxControl` don't affect the
 * tier: the managed `cu_*` tools are gated by the computer-use service, whose
 * `ComputerUseHost.authorize` re-reads the chat's policy on every call.
 *
 * @see shared/types/permissions.ts (DefaultPermissions)
 */
import type { ApprovalMode, SandboxMode, WebSearchMode } from "@openai/codex-sdk";
import { normalizePermissions, type DefaultPermissions, type PermissionLevel } from "shared/types/index.js";

/** Codex sandbox tiers from strictest to loosest. */
export const SANDBOX_RANK: Readonly<Record<SandboxMode, number>> = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };

/** The stricter of `tier` and `cap`; an absent or unknown cap leaves `tier` as it is. */
export function stricterTier(tier: SandboxMode, cap: SandboxMode | undefined): SandboxMode {
  if (!cap || !Object.hasOwn(SANDBOX_RANK, cap)) return tier;
  return SANDBOX_RANK[cap] < SANDBOX_RANK[tier] ? cap : tier;
}

/** True when any built-in axis asks.
 *
 * `browserControl`, `computerControl` and `sandboxControl` are deliberately absent: the managed
 * `cu_*` tools are gated solely by the computer-use service (`ComputerUseHost.authorize`, which
 * denies a `deny` axis before any driver is touched), so they don't change Codex's approval policy. */
export function hasAnyAsk(perms: DefaultPermissions): boolean {
  const levels: PermissionLevel[] = [perms.fileRead, perms.fileWrite, perms.codeExecution, perms.webAccess];
  return levels.some((level) => level === "ask");
}

/**
 * The loosest tier the permission set allows *outright* (an "ask" is not an
 * "allow"):
 *  - write, exec **and** web allowed → `danger-full-access` (no sandbox, so network too)
 *  - write allowed                   → `workspace-write` (writes confined to the cwd)
 *  - otherwise                       → `read-only`
 */
export function resolveSandboxMode(perms: DefaultPermissions): SandboxMode {
  const writeAllowed = perms.fileWrite === "allow";
  if (writeAllowed && perms.codeExecution === "allow" && perms.webAccess === "allow") return "danger-full-access";
  if (writeAllowed) return "workspace-write";
  return "read-only";
}

/**
 * Codex features that give the model a shell. Off unless the chat's
 * `codeExecution` is allow. Every name here is also in the options adapter's
 * `LOCKDOWN_FEATURES` (a test checks), so the two lists stay in step.
 */
export const EXEC_FEATURES = ["shell_tool", "unified_exec"] as const;

/**
 * Codex's other built-in tools, each off unless the chat allows what it can
 * reach. Like the shell, none of them can be asked about per call:
 *  - `hooks` runs configured commands, `apps` (ChatGPT connectors) and
 *    `plugins` bring their own tools, and `skill_mcp_dependency_install`
 *    installs packages: all code execution in effect, the same rule as
 *    third-party MCP servers.
 *  - the browser tools need both Browser control and Web access.
 *  - `computer_use` drives the desktop: Computer control.
 *  - `view_image` reads files from disk: off only when File read is deny,
 *    since an Ask on read already leaves reads possible through callboard.
 * Every name is also in `LOCKDOWN_FEATURES` (a test checks).
 */
export const BUILTIN_FEATURE_GATES: readonly { features: readonly string[]; allowed: (perms: DefaultPermissions) => boolean }[] = [
  { features: ["hooks", "apps", "plugins", "skill_mcp_dependency_install"], allowed: (p) => p.codeExecution === "allow" },
  { features: ["browser_use", "browser_use_external", "in_app_browser"], allowed: (p) => p.browserControl === "allow" && p.webAccess === "allow" },
  { features: ["computer_use"], allowed: (p) => p.computerControl === "allow" },
  { features: ["view_image"], allowed: (p) => p.fileRead !== "deny" },
];

/** Everything {@link resolveCodexPolicy} decides for one Codex turn. */
export interface CodexPolicy {
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalMode;
  /** `false` when web access isn't allow; absent ⇒ left to the tier and the user's config. */
  networkAccessEnabled?: false;
  /** `"disabled"` when web access isn't allow; absent ⇒ left to the user's config. */
  webSearchMode?: WebSearchMode;
  /** `--config` entries: `approvals_reviewer` and the `features.*` flags. */
  config: Record<string, boolean | string>;
}

/**
 * Resolve every Codex setting a chat's permissions decide, capped by the
 * global `codexSandboxMode` setting (which can only narrow). See the module
 * header for the rules.
 */
export function resolveCodexPolicy(permissions: DefaultPermissions | null | undefined, globalCap?: SandboxMode): CodexPolicy {
  const perms = normalizePermissions(permissions);
  const sandboxMode = stricterTier(resolveSandboxMode(perms), globalCap);
  const approvalPolicy: ApprovalMode = sandboxMode === "danger-full-access" && !hasAnyAsk(perms) ? "never" : "on-request";

  const config: Record<string, boolean | string> = { approvals_reviewer: "user" };
  if (perms.codeExecution !== "allow") {
    for (const feature of EXEC_FEATURES) config[`features.${feature}`] = false;
  }
  for (const gate of BUILTIN_FEATURE_GATES) {
    if (!gate.allowed(perms)) for (const feature of gate.features) config[`features.${feature}`] = false;
  }

  const webAllowed = perms.webAccess === "allow";
  return {
    sandboxMode,
    approvalPolicy,
    ...(!webAllowed && { networkAccessEnabled: false as const, webSearchMode: "disabled" as const }),
    config,
  };
}

/**
 * The developer-instruction note naming what this chat's permissions turned
 * off in Codex and which permission turns each back on, so the model can tell
 * the user rather than just report a missing tool. `undefined` when nothing
 * is off.
 */
export function codexPolicyNote(permissions: DefaultPermissions | null | undefined, globalCap?: SandboxMode): string | undefined {
  const perms = normalizePermissions(permissions);
  const off: string[] = [];
  if (perms.codeExecution !== "allow") off.push("you have no shell (Code execution), and Codex's hooks, apps and plugins are off too");
  if (perms.fileWrite !== "allow") off.push("Codex's own file edits are blocked (File write)");
  if (perms.webAccess !== "allow") off.push("you have no network access or web search (Web access)");
  const capped = off.length === 0 && stricterTier(resolveSandboxMode(perms), globalCap) !== resolveSandboxMode(perms);
  if (off.length === 0 && !capped) return undefined;
  if (off.length === 0) {
    return `Callboard's Codex sandbox setting limits this chat to the "${globalCap}" sandbox. If the user needs more, tell them it is in Settings → API → Codex.`;
  }
  return (
    "Callboard cannot ask the user before each of Codex's built-in actions, so in this chat a permission that is not Allow acts as Deny: " +
    `${off.join("; ")}. If the user needs one of these, tell them to set that permission to Allow for this chat. ` +
    "Callboard's own tools are unaffected and still ask when their permission is Ask."
  );
}
