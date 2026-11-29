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
 * | other built-ins ({@link BUILTIN_FEATURE_GATES}) | off unless the axes they reach are allow (see that table); hooks, apps, plugins, skill installs and tool suggestions need all four ({@link codexAllowsUnconfinedTools}) |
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
 * True only when File read, File write, Code execution and Web access are all
 * Allow and the global `codexSandboxMode` cap doesn't narrow the tier, i.e.
 * when Codex's own shell would run unconfined (`danger-full-access`).
 *
 * This is the one state in which Codex gets tools that run **outside** its
 * sandbox and that callboard can't check per call: third-party and
 * `config.toml` MCP servers, and the `hooks`, `apps`, `plugins`,
 * `skill_mcp_dependency_install` and `tool_suggest` features. Such a tool can
 * reach every axis (files, network, processes), so offering it to a chat whose
 * shell is confined would undo the confinement. Claude Code can gate these
 * tools at Code execution alone, per call, because it has no OS sandbox: there
 * Code execution Allow already gives an unconfined shell. On Codex the tier
 * blocks writes and network for the shell, so Code execution Allow does not
 * imply File write or Web access, and the only control is whether these tools
 * are present at all, decided once per turn.
 */
export function codexAllowsUnconfinedTools(permissions: DefaultPermissions | null | undefined, globalCap?: SandboxMode): boolean {
  const p = normalizePermissions(permissions);
  return (
    p.fileRead === "allow" &&
    p.fileWrite === "allow" &&
    p.codeExecution === "allow" &&
    p.webAccess === "allow" &&
    stricterTier("danger-full-access", globalCap) === "danger-full-access"
  );
}

/**
 * Codex features that give the model a shell. Off unless the chat's
 * `codeExecution` is allow. Every name here is also in the options adapter's
 * `LOCKDOWN_FEATURES` (a test checks), so the two lists stay in step.
 */
export const EXEC_FEATURES = ["shell_tool", "unified_exec"] as const;

/**
 * Codex's other built-in tools, each off unless the chat allows what it can
 * reach. Like the shell, none of them can be asked about per call, so Ask
 * means off throughout:
 *  - `hooks` runs configured commands, `apps` (ChatGPT connectors) and
 *    `plugins` bring their own tools, `skill_mcp_dependency_install` installs
 *    packages, and `tool_suggest` offers to install plugins. They run outside
 *    Codex's sandbox and none of their calls is visible to callboard, so they
 *    are offered only when the shell itself would be unconfined: all four
 *    built-in axes Allow and no narrower global cap
 *    ({@link codexAllowsUnconfinedTools}), the same rule as third-party MCP
 *    servers. (Claude Code gates its third-party tools per call at Code
 *    execution instead; that suffices there because it has no OS sandbox.)
 *  - The browser tools need Browser control **and** Web access. This is
 *    deliberately stricter than callboard's managed browser
 *    (`computerUseScopeError` in services/computer-use-policy.ts needs Browser
 *    control alone): that browser is confined, with no file or clipboard
 *    bridge, and a human enables it. Codex's own browser tools
 *    (`browser_use_external`, with full CDP access by default) may reach the
 *    user's real browser profile and the open web, and nothing in callboard
 *    sees their calls. Don't loosen this to match the managed browser.
 *  - `computer_use` is always off. Callboard's own desktop rule needs every
 *    built-in axis on Allow, because a desktop can open a terminal
 *    (`computerUseScopeError`), and above all it requires that **only a human
 *    enables a target**. Codex's native desktop control has no enable step
 *    callboard can put a human in front of, so no permission set can satisfy
 *    that rule. Desktop control on Codex goes through callboard's own
 *    computer-use tools (`cu_*`), which enforce both rules; they are an MCP
 *    server, not a Codex feature, so this flag doesn't touch them.
 *  - `view_image` reads image files from disk: on only when File read is Allow.
 *
 * Left on deliberately: `image_generation` (it runs on OpenAI's side and
 * returns an image; it reads nothing local and runs nothing), `goals` (it
 * only records the model's plan), and the deprecated `multi_agent`, which no
 * longer gates anything. Sub-features such as `browser_use_full_cdp_access`
 * and `remote_plugin` only refine a parent switched off here. All of these
 * are still off under lockdown.
 *
 * Every gated name is also in `LOCKDOWN_FEATURES` (a test checks).
 */
export const BUILTIN_FEATURE_GATES: readonly {
  features: readonly string[];
  allowed: (perms: DefaultPermissions, globalCap?: SandboxMode) => boolean;
}[] = [
  { features: ["hooks", "apps", "plugins", "skill_mcp_dependency_install", "tool_suggest"], allowed: (p, cap) => codexAllowsUnconfinedTools(p, cap) },
  { features: ["browser_use", "browser_use_external", "in_app_browser"], allowed: codexBrowserAllowed },
  { features: ["computer_use"], allowed: () => false },
  { features: ["view_image"], allowed: (p) => p.fileRead === "allow" },
];

/** Codex's own browser tools: Browser control and Web access both Allow (see {@link BUILTIN_FEATURE_GATES}). */
function codexBrowserAllowed(p: DefaultPermissions): boolean {
  return p.browserControl === "allow" && p.webAccess === "allow";
}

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
    if (!gate.allowed(perms, globalCap)) for (const feature of gate.features) config[`features.${feature}`] = false;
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
  if (perms.codeExecution !== "allow") off.push("you have no shell (Code execution)");
  if (perms.fileWrite !== "allow") off.push("Codex's own file edits are blocked (File write)");
  if (perms.webAccess !== "allow") off.push("you have no network access or web search (Web access)");
  if (perms.fileRead !== "allow") off.push("Codex's image viewer is off (File read)");
  if (!codexAllowsUnconfinedTools(perms, globalCap)) {
    off.push(
      "Codex's hooks, apps, plugins, tool suggestions and skill dependency installs are off, as are MCP servers from plugins and the user's Codex config " +
        "(they run outside the sandbox, so they need File read, File write, Code execution and Web access all on Allow, with no narrower global sandbox setting)",
    );
  }
  const browserOff = !codexBrowserAllowed(perms);
  // The browser line alone only earns a note when the user meant to allow
  // that control: with Browser control on Deny there is nothing to explain.
  const permissionPart = off.length > 0 || (browserOff && perms.browserControl !== "deny");
  if (browserOff) off.push("Codex's own browser tools are off (they need both Browser control and Web access)");

  // The global setting can only lower the tier when File write is Allow (else
  // the tier is already read-only), so this never repeats the File write item.
  const tier = stricterTier(resolveSandboxMode(perms), globalCap);
  const capLine =
    tier === resolveSandboxMode(perms)
      ? undefined
      : tier === "read-only"
        ? "Codex's own file edits are blocked by Callboard's global Codex sandbox setting (read-only), even though this chat's File write is Allow."
        : `Callboard's global Codex sandbox setting limits this chat to the "${tier}" sandbox: edits only inside the working directory (plus the temp directory and any writable_roots in the user's Codex config), and no network unless that config allows it.`;

  const parts = [
    ...(permissionPart
      ? [
          "Callboard cannot ask the user before each of Codex's built-in actions, so in this chat a permission that is not Allow acts as Deny: " +
            `${off.join("; ")}. If the user needs one of these, tell them to set that permission to Allow for this chat. ` +
            "Callboard's own tools are unaffected and still ask when their permission is Ask.",
        ]
      : []),
    // Not a permission the user can change: Codex's native desktop control is
    // always off (see BUILTIN_FEATURE_GATES). Said with the permission items,
    // or when the user allowed or asked for desktop control.
    ...(permissionPart || perms.computerControl !== "deny"
      ? ["Codex's native desktop control is always off in Callboard; desktop control goes through Callboard's own computer-use tools, which a human enables."]
      : []),
    ...(capLine ? [`${capLine} If the user needs more, tell them the setting is in Settings → API → Codex.`] : []),
  ];
  return parts.length > 0 ? parts.join(" ") : undefined;
}
