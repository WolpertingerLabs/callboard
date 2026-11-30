/**
 * Permission translation: pi's `tool_call` extension event ⇄ callboard's
 * four-axis permission model.
 *
 * ## The two traps this file exists to close
 *
 * **1. pi does not ask.** There is no approval callback in pi's session options
 * at all — a tool call executes unless an extension's `tool_call` handler returns
 * `{ block: true }`. Left alone, callboard would render its four-axis permission
 * UI over a harness that never prompts: the decorative-gate failure
 * the retired ACP harness's vendor presets named as disqualifying. {@link buildPermissionExtension}
 * is what makes the gate real, and it is not optional.
 *
 * The spike confirmed every property this depends on against 0.83.0:
 * `tool_call` fires for every built-in (`read`, `bash`, `edit`, `write`,
 * `grep`, `find`, `ls`, plus `powershell` since 0.84.3) *and* for `customTools`;
 * the handler is genuinely
 * awaited (a 300 ms sleep inside it delayed execution rather than racing it);
 * and `{ block: true, reason }` both prevented the write and delivered the
 * reason to the model verbatim.
 *
 * **2. Project trust is arbitrary code execution, and no tool gate can catch
 * it.** pi loads `.pi/extensions/*.ts` from the opened repository through jiti at
 * session start — before the first model call, so no `tool_call` handler exists
 * yet to block it. That mitigation lives in `optionsAdapter.buildPiServicesOptions`;
 * {@link assertPiTrustDenied} is the assertion that keeps it there.
 *
 * ## Fail-closed, twice over
 *
 * `categorizePiToolName` never returns `null`. The plan specified `null` for an
 * uncategorizable name, reasoning that the gate would read it as "block" — but
 * `decidePermission(null, …)` returns `"ask"` *unconditionally*, without
 * consulting the user's settings, and callboard's unattended runners (job steps,
 * `start_chat_session`, deployed agents) hardcode every axis to `"allow"`
 * precisely so they need no human. A `null` there would hang an agent job step on
 * a prompt nobody will answer. So an unknown name resolves to
 * {@link MOST_RESTRICTIVE_CATEGORY} instead, exactly as the retired ACP and Cline
 * adapters did, and "fail-closed" means *strictest axis*, not *ask*.
 *
 * ## The two-pass rule
 *
 * callboard evaluates a tool's permission twice: here (pass 1), and again inside
 * `buildCanUseTool` via `ToolPermissionPolicy` before it prompts (pass 2). If
 * they can disagree, a tool escalated by pass 1 can be silently auto-allowed by
 * pass 2. pi is the easy case, like the retired Cline adapter: `ToolCallEvent.toolName` is always a
 * real identifier from a closed set plus callboard's own tool names, and that
 * same string — with the same `event.input` — is what pass 2 receives
 * (`canUseTool(toolName, input)` → `ToolPermissionPolicy.decide(toolName, input)`).
 * Both passes run the identical functions over the identical input:
 * `callboardToolGateByBareName` for callboard's own tools, whose gate may depend
 * on their arguments, then {@link categorizePiToolName} for everything else.
 * Anything that decides from input must be reachable from both passes; pass 2
 * gets the input only because `decidePiToolCall` forwards it unchanged.
 *
 * @see plans/pi-adapter.md
 * @see plans/pi-spike-findings.md (§2 — project trust; §3 — the gate, measured)
 */
import type { ExtensionAPI, ExtensionFactory, ToolCallEvent, ToolCallEventResult, CreateAgentSessionServicesOptions } from "@earendil-works/pi-coding-agent";
import type { DefaultPermissions } from "shared/types/index.js";
import { decidePermission, type PermissionCategory, type PermissionDecision } from "../../permissions/ToolPermissionPolicy.js";
import { checkProtectedPath, checkProtectedSearchRoot, protectedPathMessage, type ProtectedHit } from "../../../services/protected-paths.js";
import { callboardRefusalHint, callboardToolGateByBareName, decideGate, type GateContext } from "../../permissions/callboardToolPolicy.js";
import { isToolIdentifier, makeNameCategorizer, MOST_RESTRICTIVE_CATEGORY } from "../../permissions/nameCategorizer.js";
import { createLogger } from "../../../utils/logger.js";

const log = createLogger("pi-permissions");

/** The name callboard's inline gate extension registers under. */
export const PI_EXTENSION_NAME = "callboard-permissions";

/** An inline extension factory, as `resourceLoaderOptions.extensionFactories` takes it. */
export type PiPermissionExtension = ExtensionFactory;

export { MOST_RESTRICTIVE_CATEGORY };

/**
 * pi's built-in tools, all eight.
 *
 * Confirmed by running `session.getAllTools()` against 0.83.0 with every tool
 * enabled — the default *active* set is only `read`/`bash`/`edit`/`write`, but
 * all of them are registerable and all of them fire `tool_call`.
 *
 * `powershell` joined the set in 0.84.3, "for Windows" (`allToolNames` in pi's
 * `core/tools/index.js`; the CHANGELOG entry is under 0.84.3, not 0.85.0).
 *
 * This is the **catalogue**, not the allowlist. It enumerates everything pi
 * ships so that a ninth built-in fails `permissionAdapter.test.ts` loudly rather
 * than falling through to the token table; the list actually handed to pi is
 * derived from it by {@link piAllowlistBuiltinNames}, which drops the
 * Windows-only entries. Do not collapse the two — see that function.
 *
 * The derived list is only load-bearing when an axis **denies**: with nothing
 * denied {@link buildToolFilters} returns `{}` and pi keeps its own default
 * active set (`read`/`bash`/`edit`/`write`, or the user's `defaultTools`). When
 * something does deny, a built-in missing from this catalogue is one silently
 * dropped from the allowlist — deny `fileWrite` and an unlisted `grep` vanishes
 * from a chat whose `fileRead` axis allows it. Adding a name is how a new pi
 * built-in stays reachable.
 *
 * **There is no built-in web tool.** The `webAccess` axis therefore governs
 * nothing on a pi chat until one is added; Phase 4 should say so in the UI
 * rather than showing an inert control.
 */
export const PI_BUILTIN_TOOL_NAMES: readonly string[] = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

/**
 * Built-ins that only work on one platform, and which one.
 *
 * A set of one today. It exists as a table rather than an inline `name !==
 * "powershell"` so the next platform-specific built-in is a row, not a second
 * special case somewhere else in the file.
 */
const PLATFORM_ONLY_TOOL_NAMES: ReadonlyMap<string, NodeJS.Platform> = new Map([["powershell", "win32"]]);

/**
 * The built-ins that may enter the `tools` **allowlist** on this platform.
 *
 * `tools` is not a filter over what pi would otherwise offer — it *is* the
 * active set. `createAgentSession` computes `initialActiveToolNames` straight
 * from it (`dist/core/sdk.js`), and `_refreshToolRegistry` then activates every
 * allowlisted name present in the registry (`dist/core/agent-session.js`).
 * `createAllToolDefinitions` builds `powershell` on *every* platform — there is
 * no `win32` gate in `dist/core/tools/index.js` — but the tool's own
 * `getPowerShellConfig()` throws `"The powershell tool is only available on
 * Windows."` off win32 (`dist/utils/shell.js`).
 *
 * So naming `powershell` in the allowlist on Linux or macOS hands the model an
 * "Execute PowerShell commands" tool that can only ever error, and costs it a
 * turn discovering that. Measured on linux with `fileWrite: deny`: the active
 * set was `["read","bash","powershell","grep","find","ls"]`.
 *
 * The gate is on allowlist **membership only**. `powershell` stays in
 * {@link PI_BUILTIN_TOOL_NAMES}, stays in {@link EXACT_CATEGORIES} — pass 1 and
 * pass 2 must categorize the name identically on every platform, since a
 * Windows client's tool call is categorized by whichever machine runs the
 * daemon — and stays on the deny side of {@link buildToolFilters}.
 *
 * `platform` is a parameter so both branches are testable off Windows; callers
 * should leave it defaulted.
 */
export function piAllowlistBuiltinNames(platform: NodeJS.Platform = process.platform): string[] {
  return PI_BUILTIN_TOOL_NAMES.filter((name) => {
    const requires = PLATFORM_ONLY_TOOL_NAMES.get(name);
    return requires === undefined || requires === platform;
  });
}

/**
 * Exact tool-name → category table for everything pi ships.
 *
 * The names are single common words, which is exactly the case where the token
 * fallback below would be least reliable — `find` and `ls` carry no token from
 * any family, and would otherwise land on `codeExecution` and over-prompt. An
 * exact table is both correct and cheaper to reason about.
 */
const EXACT_CATEGORIES: ReadonlyMap<string, PermissionCategory> = new Map<string, PermissionCategory>([
  // ── Read-only ──
  ["read", "fileRead"],
  ["grep", "fileRead"],
  ["find", "fileRead"],
  ["ls", "fileRead"],

  // ── File mutation ──
  ["edit", "fileWrite"],
  ["write", "fileWrite"],

  // ── Code execution ──
  ["bash", "codeExecution"],
  // pi 0.84.3's second shell — Windows-only at runtime, but categorized on
  // every platform: the gate must give the same answer wherever the daemon
  // happens to run. The token table below would already land it on
  // `codeExecution` via the fallback, but only by accident of it being unknown;
  // naming it makes the answer intentional rather than a default.
  ["powershell", "codeExecution"],

  // Callboard's own `customTools` (storage, vault, render_file, …) are not
  // here: both passes decide them from their gate in
  // `permissions/callboardToolPolicy.ts` before this table is consulted.
]);

/**
 * Does this string look like a *tool name* rather than a sentence? Prose is
 * never parsed for a gate — see `isToolIdentifier` in
 * `permissions/nameCategorizer.ts`.
 */
export function isPiToolIdentifier(value: string): boolean {
  return isToolIdentifier(value);
}

const categorizeByName = makeNameCategorizer(EXACT_CATEGORIES);

/**
 * Category for a pi tool, from its name and nothing else.
 *
 * Resolution order (see {@link makeNameCategorizer}):
 *  1. exact match in {@link EXACT_CATEGORIES}
 *  2. token match in the shared token table, most restrictive family first
 *  3. {@link MOST_RESTRICTIVE_CATEGORY}
 *
 * callboard's own `customTools` surface bare (`spawn_job`, `set_chat_title`)
 * but never get here: `callboardToolGateByBareName` decides them first, in both
 * passes. The token fallback is left for any name no table knows. pi has no MCP
 * client, so unlike the retired Cline adapter there is no third-party tool
 * surface for it to also cover — see the plan's Decision 5.
 *
 * Never returns `null` — see the header. The return type keeps `| null` only to
 * satisfy the shared `ToolCategorizer` signature that
 * `permissions/categorizers.ts` requires (Phase 3 registers it there).
 */
export function categorizePiToolName(toolName: string): PermissionCategory | null {
  return categorizeByName(toolName);
}

/** A callboard `canUseTool` callback, as `services/claude.ts` builds it. */
export type CanUseToolFn = (
  toolName: string,
  input: Record<string, unknown>,
  ctx: { signal: AbortSignal; suggestions?: readonly unknown[] },
) => Promise<{ behavior: "allow" | "deny"; updatedInput?: Record<string, unknown>; message?: string }>;

export interface PiPermissionContext {
  /**
   * Live accessor for the user's four-axis defaults; absent (or returning null)
   * ⇒ every category resolves to "ask".
   *
   * A **getter**, not a value. `ToolPermissionPolicy` — pass 2 — already holds a
   * live accessor and re-reads storage on every call. If pass 1 were handed a
   * snapshot taken at session start, a user who tightened a policy mid-chat would
   * have pass 1 auto-allow on the stale value and never escalate, so pass 2's
   * fresh read would never happen. Same function, same input, same moment.
   */
  getPermissions?: () => DefaultPermissions | null;
  /**
   * Why the policy `getPermissions` just returned is the fail-closed stand-in
   * for a stored one that could not be read (live-permissions.ts), or
   * `undefined`. A deny then says so instead of naming a policy nobody set.
   */
  getPermissionFailure?: () => string | undefined;
  /**
   * Session facts a Callboard tool's gate may depend on (canvas ownership).
   * Pass 2 (`ToolPermissionPolicy` in claude.ts) is bound to the same object.
   */
  gateContext?: GateContext;
  /** callboard's per-call prompt path. Absent ⇒ "ask" degrades to deny. */
  canUseTool?: CanUseToolFn;
  /** Aborted when the run is cancelled, so a pending prompt resolves. */
  signal: AbortSignal;
  /**
   * The session folder: what pi resolves relative tool paths against, and so
   * what the protected control paths gate resolves them against too. Absent ⇒
   * the daemon's cwd.
   */
  cwd?: string;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Every spelling pi may turn a `path` argument into before it opens it
 * (pi's `resolveToCwd` / `resolveReadPath`: unicode spaces folded, a leading
 * `@` stripped, then macOS screenshot, NFD and curly-quote variants tried when
 * the plain path doesn't exist). All of them are checked.
 */
function piPathSpellings(raw: string): string[] {
  let p = raw.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  const amPm = p.replace(/ (AM|PM)\./gi, "\u202F$1.");
  const nfd = p.normalize("NFD");
  const curly = p.replace(/'/g, "\u2019");
  return [...new Set([raw, p, amPm, nfd, curly, nfd.replace(/'/g, "\u2019")])];
}

/** pi's file tools: the path argument, and whether it is a search root (and whether ancestors count). */
const PI_PATH_TOOLS: Readonly<Record<string, { search: false } | { search: true; refuseAncestors: boolean }>> = {
  read: { search: false },
  edit: { search: false },
  write: { search: false },
  grep: { search: true, refuseAncestors: true },
  find: { search: true, refuseAncestors: true },
  ls: { search: true, refuseAncestors: false },
};

/**
 * The protected control path (services/protected-paths.ts) a pi built-in
 * touches, or null. `read`/`edit`/`write` on a protected path; `grep`/`find`
 * rooted inside one or above one; `ls` inside one (a listing above one shows
 * names only). `bash` is out of scope, as on Claude Code.
 */
export function piProtectedPathHit(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string | undefined,
  opts: { allowPluginWrites?: boolean } = {},
): ProtectedHit | null {
  const spec = Object.hasOwn(PI_PATH_TOOLS, toolName) ? PI_PATH_TOOLS[toolName] : undefined;
  if (!spec) return null;
  const raw = typeof input.path === "string" && input.path ? input.path : spec.search ? "." : undefined;
  if (raw === undefined) return null;
  const base = { ...(cwd && { cwd }) };
  for (const p of piPathSpellings(raw)) {
    const hit = spec.search
      ? checkProtectedSearchRoot(p, { ...base, refuseAncestors: spec.refuseAncestors })
      : checkProtectedPath(p, { ...base, access: toolName === "read" ? "read" : "write", allowPluginWrites: opts.allowPluginWrites === true });
    if (hit) return hit;
  }
  return null;
}

/**
 * Decide one tool call. Exported so the gate can be tested without constructing
 * a pi extension runtime.
 *
 * Order of operations mirrors the Claude path (and the retired ACP one): consult the
 * four-axis policy first (a definite allow/deny answers without bothering the
 * user), and escalate to `canUseTool` — which owns the SSE prompt and the user's
 * reply — only when the policy says "ask".
 *
 * Every failure mode lands on a definite answer, and every one of them lands on
 * **blocking**. A permission handler that throws or hangs would stall the turn
 * forever with no error, and a tool call is not something to fail open on:
 *  - unidentifiable tool name  → block
 *  - "ask" with no `canUseTool` → block (there is nobody to ask)
 *  - `canUseTool` throws        → block
 *  - run aborted mid-prompt     → block
 *
 * The `reason` travels back to the model as an error tool result, which the
 * spike verified reaches it verbatim — the model reported the exact denial
 * string and adjusted rather than halting.
 */
export async function decidePiToolCall(ctx: PiPermissionContext, event: ToolCallEvent): Promise<ToolCallEventResult | undefined> {
  const toolName = typeof event?.toolName === "string" ? event.toolName.trim() : "";
  // A tool call with no name is not a tool we can identify. `categorizePiToolName`
  // would give the empty string the strictest gate anyway, but say so explicitly
  // rather than relying on that — it is the one input that would make both passes
  // categorize something meaningless.
  if (!toolName) {
    log.warn("tool_call arrived with no toolName — blocking");
    return { block: true, reason: "callboard could not identify this tool" };
  }

  const input = event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};

  // Callboard's protected control paths: refused on every axis, Allow
  // included, before anything else decides, and never offered as a prompt.
  // App plugin folders are the one exception: writable while Code execution
  // is Allow, read now (plugin-protection.ts).
  const protectedHit = piProtectedPathHit(toolName, input, ctx.cwd, { allowPluginWrites: ctx.getPermissions?.()?.codeExecution === "allow" });
  if (protectedHit) {
    log.info(`[PERM-DIAG] pi protected path refused: tool=${toolName}, path=${protectedHit.path}, entry=${protectedHit.entry}`);
    return { block: true, reason: protectedPathMessage(protectedHit) };
  }

  // One resolver, one input — and the same `toolName` and `input` go to
  // `canUseTool` below, so pass 2 cannot reach a different answer.
  // Read at decision time, never at session start — see `getPermissions`.
  const perms = ctx.getPermissions?.() ?? null;
  const gate = callboardToolGateByBareName(toolName, input, ctx.gateContext);
  let category: PermissionCategory | null;
  let decision: PermissionDecision;
  if (gate !== undefined) {
    ({ category, decision } = decideGate(gate, perms));
  } else {
    category = categorizePiToolName(toolName);
    decision = decidePermission(category, perms);
  }
  log.info(`[PERM-DIAG] pi tool=${toolName}, category=${category ?? "(none)"}, decision=${decision}`);

  // `undefined`, not `{ block: false }`: pi treats any handler result without
  // `block: true` as permission, and returning nothing is the documented
  // "no opinion" shape.
  if (decision === "allow") return undefined;
  if (decision === "deny") {
    const failClosed = ctx.getPermissionFailure?.();
    if (failClosed !== undefined) return { block: true, reason: `Auto-denied: ${failClosed}` };
    return {
      block: true,
      reason:
        gate !== undefined
          ? `Auto-denied: ${toolName} needs the ${category} permission, which is set to deny for this chat. Ask the user to allow ${category} for this chat, or to do this themselves.${callboardRefusalHint(toolName, category)}`
          : `Auto-denied by default ${category} policy`,
    };
  }

  if (!ctx.canUseTool) {
    // Nothing can surface a prompt (e.g. a quick-completion run). Refusing is the
    // only safe reading of "ask".
    log.warn(`"ask" decision for ${toolName} with no canUseTool available — blocking`);
    return { block: true, reason: "No approval channel available for this run" };
  }

  try {
    const result = await ctx.canUseTool(toolName, input, { signal: ctx.signal });
    if (ctx.signal.aborted) return { block: true, reason: "Aborted" };
    return result?.behavior === "allow" ? undefined : { block: true, reason: result?.message ?? "Denied by the user" };
  } catch (err) {
    log.warn(`canUseTool threw for ${toolName} — blocking: ${err instanceof Error ? err.message : String(err)}`);
    return { block: true, reason: "Approval failed" };
  }
}

/**
 * Build the inline extension that installs the gate.
 *
 * An `ExtensionFactory` — `(pi: ExtensionAPI) => void` — handed to
 * `resourceLoaderOptions.extensionFactories`. **Not** `loadExtensionFromFactory`,
 * which the plan named: that function exists in pi's `dist/` but is not
 * re-exported from the package root, and pi's `exports` map refuses deep imports
 * (`ERR_PACKAGE_PATH_NOT_EXPORTED`, verified).
 *
 * Registers `tool_call` only. It does *not* register `project_trust`: that event
 * is emitted by `resolveProjectTrusted()`, which the SDK path never calls, so a
 * handler here would be dead code that reads like a working mitigation. The real
 * denial is `resolveProjectTrust` in `optionsAdapter.buildPiServicesOptions`.
 */
export function buildPermissionExtension(ctx: PiPermissionContext): PiPermissionExtension {
  return (pi: ExtensionAPI) => {
    pi.on("tool_call", (event) => decidePiToolCall(ctx, event));
  };
}

/**
 * Assert that a services-options object actually denies project trust.
 *
 * This is a **guard, not documentation**. The whole of §2's mitigation is three
 * settings that are easy to drop in a refactor and produce no symptom when they
 * are missing — a chat on an untrusted repo simply works, having executed the
 * repo's TypeScript. `permissionAdapter.test.ts` runs this over the real
 * `buildPiServicesOptions()` output so that swapping in `createAgentSession()`,
 * or losing `noExtensions`, fails a test rather than shipping. `PiAgentQuery`
 * also runs it on every turn's options before building services and refuses the
 * turn on any problem — cheap (no I/O) and fail-closed.
 *
 * It also checks that cache warming is off — a billing guard rather than a
 * trust one, kept here because it fails in the same silent way.
 *
 * Returns the list of problems; empty means the options are safe.
 */
export function assertPiTrustDenied(options: CreateAgentSessionServicesOptions): string[] {
  const problems: string[] = [];

  if (!options.settingsManager) {
    problems.push("no settingsManager — pi defaults projectTrusted to true");
  } else {
    if (options.settingsManager.isProjectTrusted()) {
      problems.push("settingsManager reports the project as trusted");
    }
    // Not a trust hole, a billing one — but the same shape: a pi default
    // (`"idle"`) that silently spends money callboard never accounts for. Kept
    // in this gate so it cannot be dropped without a test noticing. See
    // optionsAdapter.createPiSettingsManager.
    const warming = options.settingsManager.getCacheWarmingMode();
    if (warming !== "off") {
      problems.push(`settingsManager reports cache warming "${warming}" — pi would send unaccounted, billed warm-up requests`);
    }
  }

  if (!options.resourceLoaderReloadOptions?.resolveProjectTrust) {
    problems.push("no resolveProjectTrust — project-local extensions load unasked");
  }

  if (options.resourceLoaderOptions?.noExtensions !== true) {
    problems.push("noExtensions is not true — project-local extensions are discoverable");
  }

  // Skills are trust-gated content too, and this flag is the one most likely to
  // be "fixed" by someone wiring callboard's custom skills into pi: flipping it
  // to false makes them appear, and silently re-admits `.pi/skills/` from the
  // opened repo alongside them. The supported route is `additionalSkillPaths`,
  // which survives the flag — see optionsAdapter.buildPiServicesOptions.
  if (options.resourceLoaderOptions?.noSkills !== true) {
    problems.push("noSkills is not true — project-local skills are discoverable");
  }

  const factories = options.resourceLoaderOptions?.extensionFactories ?? [];
  if (factories.length === 0) {
    problems.push("no extensionFactories — the permission gate is not installed");
  }

  return problems;
}

/**
 * Tool allowlist/denylist derived from the four permission axes.
 *
 * Belt and braces beside the live gate: an axis set to `deny` makes the tool
 * *invisible to the model* rather than merely blocked at call time, so the model
 * does not waste a turn attempting something it will never be allowed to do.
 * Exactly what the retired Cline adapter did with `toolPolicies` + `requestToolApproval`.
 *
 * **`tools` is an allowlist over `customTools` too.** This is the sharp edge the
 * spike found by wasting a run on it: passing `tools: ["read","bash",…]` without
 * naming callboard's own tools silently removed them from the model's tool list.
 * So `customToolNames` is appended to any allowlist this builds — narrowing the
 * built-ins for a permission axis must never delete callboard's tool surface.
 *
 * Only `deny` produces an allowlist. `ask` and `allow` both leave the tool
 * visible, because "ask" means *prompt at call time*, which requires the model to
 * be able to call it.
 *
 * **The two sides are not symmetric.** The deny side runs over the whole
 * catalogue; the allow side runs over {@link piAllowlistBuiltinNames}, which is
 * platform-filtered. Listing a name in `excludeTools` that pi would never have
 * activated is free — pi's `isAllowedTool` is a Set membership test
 * (`dist/core/agent-session.js`), so an unmatched name simply never matches —
 * whereas listing one in `tools` *activates* it. Denying `codeExecution` on
 * Linux therefore still excludes `powershell` (belt and braces, and correct
 * as-is on Windows), while allowing it never admits one that cannot run.
 */
export function buildToolFilters(
  permissions: DefaultPermissions | null,
  customToolNames: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): { tools?: string[]; excludeTools?: string[] } {
  if (!permissions) return {};

  const denied = PI_BUILTIN_TOOL_NAMES.filter((name) => {
    const category = categorizePiToolName(name);
    return decidePermission(category, permissions) === "deny";
  });

  if (denied.length === 0) return {};

  const allowed = piAllowlistBuiltinNames(platform).filter((name) => !denied.includes(name));
  return {
    // Both, deliberately. `tools` alone would be enough, but pi applies
    // `excludeTools` *after* `tools`, so listing the denied names too means a
    // future pi that changes allowlist semantics still cannot re-admit them.
    tools: [...allowed, ...customToolNames],
    excludeTools: denied,
  };
}
