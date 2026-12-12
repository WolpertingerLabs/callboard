/**
 * The per-harness extras sub-objects `sendMessage` puts on the query options
 * (`options.codex`, `options.pi`). Each builder
 * is the body of what was an inline `if (providerKind === …)` block in
 * claude.ts, moved verbatim apart from reading its inputs off an explicit
 * context instead of closing over sendMessage's locals.
 *
 * Nothing here mutates shared state: each builder returns its sub-object and
 * the caller assigns it. Log lines keep the "claude" module label they were
 * written under.
 */
import { CALLBOARD_SERVER_KEYS, type GateContext } from "../agents/permissions/callboardToolPolicy.js";
import { CALLBOARD_UI_SERVER } from "shared/types/callboard-ui-tools.js";
import { assertOpenRouterRequestParamsValid, normalizePermissions, type DefaultPermissions, type EffortLevel } from "shared/types/index.js";
import type { EffectiveSettings } from "./effective-settings.js";
import { codexAllowsExternalMcp, withheldMcpServersNote, type CodexOptionsExtras } from "../agents/adapters/codex/optionsAdapter.js";
import { codexPolicyNote, codexUnconfinedToolsBlocker, resolveCodexPolicy } from "../agents/adapters/codex/permissionAdapter.js";
import type { PiAdapterOptions } from "../agents/adapters/pi/PiAdapter.js";
import { getSessionProvider } from "../agents/factory.js";
import { detectCodexOpenRouterEnv } from "../agents/adapters/codex/codexAuth.js";
import {
  describeCodexProbeFailure,
  resolveCodexExecutionRoute,
  type CodexExecutionRoute,
  type CodexProbeFailure,
  type CodexSandboxWorkspaceWrite,
} from "./codex-execution-route.js";
import { resolveReasoningTarget } from "./reasoning-capabilities.js";
import { CHATGPT_BASE_URL, CHATGPT_CODEX_BASE_URL, OPENAI_DEFAULT_BASE_URL, fieldsFromNamedProfile, getCodexExecutablePath } from "./agent-settings.js";
import { createLogger } from "../utils/logger.js";
import { probeCodexSandboxProfile } from "./codex-sandbox-probe.js";
import {
  CONTROL_PATHS_UNPROTECTED,
  pluginEntryContaining,
  protectedPathForms,
  protectedRoots,
  writableRootConflict,
  type ProtectedEntryOptions,
} from "./protected-paths.js";
import { verifyProtectedRoots } from "./protected-root-identity.js";
import { existsSync, realpathSync } from "node:fs";

const log = createLogger("claude");

/** Everything the per-harness builders read from sendMessage — and nothing else. */
export interface ProviderOptionsContext {
  /** The settings this chat runs with (effective-settings.ts) — never the global read. */
  agentSettings: EffectiveSettings;
  /** Working directory for the session (may be a worktree). */
  folder: string;
  /** The per-chat model override from chat metadata, when it is a string. */
  chatModel: string | undefined;
  /** The per-chat reasoning effort from chat metadata. */
  chatEffort: EffortLevel | undefined;
  /** Live permission accessor — handed through as a function, never snapshotted (see buildPiExtras). */
  getDefaultPermissions: () => DefaultPermissions | null;
  /** Why `getDefaultPermissions` is failing closed (the note a deny shows), or `undefined`. */
  getPermissionFailure?: () => string | undefined;
  /** Session registry key at option-build time; used only in log lines. */
  trackingId: string;
  /**
   * Instruction text this session must ADD to the harness's own system prompt
   * (today: the aside instruction). Delivered through each harness's additive
   * channel — Codex `developer_instructions`, pi's appended system prompt —
   * never through `model_instructions_file`, which replaces Codex's base prompt.
   */
  additionalInstructions?: string;
  /**
   * Names of the enabled third-party MCP servers (not Callboard's own). Codex
   * leaves them out unless the chat has File read, File write, Code execution
   * and Web access all on Allow (and the global `codexSandboxMode` doesn't
   * narrow it), and the model is told which ones and why (`withheldMcpServersNote`).
   */
  externalMcpServerNames?: readonly string[];
  /** Session facts for Callboard tool gates (pi's pass 1 uses the same object as pass 2). */
  gateContext?: GateContext;
}

// For Codex chats, surface the per-provider settings the Codex adapter's
// optionsAdapter looks for (the `codex` extras sub-object). Auth defaults to
// subscription (ChatGPT login via
// $CODEX_HOME/auth.json — no key passed); api-key mode forwards the key/base
// url. CODEX_HOME itself rides in via the subprocess env that
// getApiEnvOverrides() already injected into the query env, so it isn't
// repeated here.
export async function buildCodexExtras(ctx: ProviderOptionsContext & { codexRoute: CodexExecutionRoute | undefined }): Promise<CodexOptionsExtras> {
  const { agentSettings, folder, chatModel, getDefaultPermissions, trackingId } = ctx;
  // Pre-resolved by sendMessage when a stored effort had to be validated; probed here otherwise.
  let codexRoute = ctx.codexRoute;
  const authMode = agentSettings.codexAuthMode ?? "subscription";
  // OpenRouter endpoint routing takes precedence over codexAuthMode: the native
  // Codex harness talks to OpenRouter via the injected config.toml provider
  // block, keyed from OPENROUTER_API_KEY. Credentials may come from the stored
  // key or from an ambient OpenRouter setup — see isCodexRoutedThroughOpenRouter
  // for why the env case additionally requires an explicit endpoint override.
  codexRoute ??= await resolveCodexExecutionRoute(agentSettings, folder);
  // A chat that doesn't allow every built-in axis (or whose tier the global
  // cap narrows) must switch off every MCP server the user's Codex config
  // defines, by name, so it needs that list. The axes default to Ask, so this
  // is most Codex chats: one failed probe
  // (a slow first start, a busy machine) is retried once before refusing.
  const blocker = codexUnconfinedToolsBlocker(normalizePermissions(getDefaultPermissions()), agentSettings.codexSandboxMode);
  if (blocker && codexRoute.mcpServerNames === undefined) {
    log.warn(`Codex chat ${trackingId}: ${describeCodexProbeFailure(codexRoute.probeFailure)}; retrying once`);
    await new Promise((resolve) => setTimeout(resolve, CODEX_ROUTE_RETRY_DELAY_MS));
    codexRoute = await resolveCodexExecutionRoute(agentSettings, folder);
    if (codexRoute.mcpServerNames === undefined) {
      const error = new CodexConfigUnreadableError(codexRoute.probeFailure, blocker);
      log.error(`Codex chat ${trackingId}: ${error.message}`);
      throw error;
    }
  }
  const reasoningTarget = await resolveReasoningTarget({ provider: "codex", model: chatModel, cwd: folder, codexRoute, settings: agentSettings });
  const useOpenRouter = reasoningTarget.injectedOpenRouter;
  // The ChatGPT login sent via OpenRouter: native model + reasoning (the route
  // says "codex"), only the provider block differs. Never alongside the full
  // OpenRouter mode above, which wins.
  const subscriptionViaOpenRouter = !useOpenRouter && codexRoute.subscriptionViaOpenRouter === true;
  // A chat on a named Codex profile names its endpoint outright (see getApiEnvOverrides).
  const namedProfile = fieldsFromNamedProfile(agentSettings, "codex");
  // Routing requested with no credentials anywhere — no stored key and no
  // ambient OpenRouter setup — is a misconfiguration rather than a silent
  // fallback onto codexAuthMode.
  if (agentSettings.codexUseOpenRouter && !useOpenRouter && (namedProfile || !detectCodexOpenRouterEnv())) {
    const message = "Codex chat selected with OpenRouter routing, but no OpenRouter API key is configured in Settings → API.";
    log.error(message);
    throw new Error(message);
  }
  // api-key mode needs a key; subscription mode draws on the stored login.
  // Skipped entirely when OpenRouter routing is active.
  if (!useOpenRouter && authMode === "api-key" && !agentSettings.codexApiKey?.trim()) {
    const message = "Codex chat selected in api-key mode but OPENAI_API_KEY is not configured in Settings → API.";
    log.error(message);
    throw new Error(message);
  }
  // Per-chat model override (persisted to metadata) takes precedence over the
  // global default. Covers new chats (just written by sendMessage) and resumed chats
  // (loaded from disk).
  // Per-chat override wins; either it or the global default may be a
  // cross-harness alias. A per-chat alias with no codex target falls back to the
  // configured default rather than the SDK's built-in default.
  // Which global default applies is mode-specific: routing through OpenRouter
  // reads codexOpenRouterModel (an OR slug), native Codex reads codexModel (a
  // bare CLI slug). Sharing one field made toggling lossy — see the
  // AgentSettings doc-comment on codexOpenRouterModel.
  const requestedModel = reasoningTarget.model;
  // Per-chat reasoning effort, read back out of metadata — maps onto Codex's
  // modelReasoningEffort in the optionsAdapter.
  const chatEffort = ctx.chatEffort;
  // Permissions decide Codex's sandbox tier, approval policy, network, web
  // search and shell for each turn (Codex has no per-call canUseTool hook).
  // Always present: an absent record reads as "ask" on every axis, so the
  // run never falls back to the user's own config.toml defaults.
  const permissions = normalizePermissions(getDefaultPermissions());
  // Third-party MCP servers are left out of the thread unless this same
  // snapshot allows every built-in axis under the cap (translateCodexOptions decides from
  // `codex.permissions` below); say which, so the model can tell the user.
  // The user's own Codex-config servers are switched off by name in the same
  // case (translateCodexOptions), so they are named here too. Callboard's own
  // server names are not: callboard supplies those itself.
  const configServerNames = (codexRoute.mcpServerNames ?? []).filter((name) => !CALLBOARD_OWN_SERVER_NAMES.has(name));
  const withheldNote = codexAllowsExternalMcp(permissions, agentSettings.codexSandboxMode)
    ? undefined
    : withheldMcpServersNote([...(ctx.externalMcpServerNames ?? []), ...configServerNames]);
  // What the policy turned off in Codex and which permission turns it back on.
  const policyNote = codexPolicyNote(permissions, agentSettings.codexSandboxMode);
  const notes = [policyNote, withheldNote].filter(Boolean).join("\n\n") || undefined;
  // Which `codex` binary this chat spawns. `undefined` — the answer for every
  // chat before Phase 4, and still the default — leaves the SDK to resolve the
  // platform binary nested under `@openai/codex-sdk`. A configured override
  // that failed its `stat`/execute check also lands here as `undefined`, with
  // a warning already logged by the resolver: a typo in a settings field must
  // not break every Codex chat, and the status card is where it is reported.
  const codexBinary = getCodexExecutablePath(agentSettings);
  // Full access has no sandbox, so no path protection to lose to a moved root.
  const sandboxMode = resolveCodexPolicy(permissions, agentSettings.codexSandboxMode).sandboxMode;
  const fullAccess = sandboxMode === "danger-full-access";
  const protectedFields = await codexProtectedPathFields(codexBinary, codexRoute, {
    fullAccess,
    ...(sandboxMode === "workspace-write" && { workspaceWriteCwd: folder }),
  });
  const codex: CodexOptionsExtras = {
    ...protectedFields,
    authMode,
    ...(codexBinary && { pathOverride: codexBinary }),
    ...(useOpenRouter && { useOpenRouter: true }),
    ...(useOpenRouter && agentSettings.codexOpenRouterBaseUrl?.trim() && { openRouterBaseUrl: agentSettings.codexOpenRouterBaseUrl.trim() }),
    ...(subscriptionViaOpenRouter && { subscriptionViaOpenRouter: true }),
    ...(!useOpenRouter && authMode === "api-key" && agentSettings.codexApiKey?.trim() && { apiKey: agentSettings.codexApiKey.trim() }),
    ...(!useOpenRouter &&
      authMode === "api-key" &&
      (agentSettings.codexBaseUrl?.trim() || (namedProfile && OPENAI_DEFAULT_BASE_URL)) && {
        baseUrl: agentSettings.codexBaseUrl?.trim() || OPENAI_DEFAULT_BASE_URL,
      }),
    ...(namedProfile && { redactTelemetry: true }),
    ...(namedProfile &&
      !useOpenRouter &&
      !subscriptionViaOpenRouter && {
        pinNativeProvider: true,
        nativeBaseUrl: authMode === "api-key" ? agentSettings.codexBaseUrl?.trim() || OPENAI_DEFAULT_BASE_URL : CHATGPT_CODEX_BASE_URL,
        chatgptBaseUrl: CHATGPT_BASE_URL,
      }),
    ...(requestedModel && { model: requestedModel }),
    ...(agentSettings.codexSandboxMode && { sandboxMode: agentSettings.codexSandboxMode }),
    ...(chatEffort && { reasoningEffort: chatEffort }),
    uiAliasPresence: codexRoute.uiAliasPresence,
    ...(codexRoute.directUiNamespaces && {
      directUiNamespaces: codexRoute.directUiNamespaces,
      directUiCodeModeEnabled: codexRoute.directUiCodeModeEnabled,
      directUiPolicy: codexRoute.directUiPolicy,
    }),
    reasoningRoute: reasoningTarget.route === "openrouter" ? "openrouter" : reasoningTarget.route === "codex" ? "native" : "unknown",
    permissions,
    // `null` (unreadable) makes a chat that isn't all-Allow fail closed.
    configMcpServerNames: codexRoute.mcpServerNames ?? null,
    ...developerInstructionsFor(codexRoute, ctx.additionalInstructions, notes, trackingId),
  };
  log.info(
    `Codex chat config — trackingId=${trackingId}, authMode=${useOpenRouter ? "openrouter" : subscriptionViaOpenRouter ? "subscription+openrouter" : authMode}, ` +
      `model=${requestedModel ?? "(default)"}, effort=${chatEffort ?? "(default)"}, ` +
      `binary=${codexBinary ?? "(bundled)"}, ` +
      `cap=${agentSettings.codexSandboxMode ?? "(none)"}, ` +
      `protectedPaths=${protectedFields.protectedPaths ? "profile" : protectedFields.sandboxProfileUnavailable ? "fallback(legacy, view_image off)" : "off"}, ` +
      `codexHome=${agentSettings.codexHome?.trim() || "~/.codex"}` +
      `${useOpenRouter ? `, orBaseUrl=${agentSettings.codexOpenRouterBaseUrl?.trim() || "(default)"}` : ""}` +
      `${useOpenRouter && agentSettings.codexOpenRouterApiKey ? `, orKeyTail=…${agentSettings.codexOpenRouterApiKey.trim().slice(-4)}` : ""}` +
      `${subscriptionViaOpenRouter && agentSettings.openRouterApiKey ? `, orKeyTail=…${agentSettings.openRouterApiKey.trim().slice(-4)}` : ""}` +
      `${!useOpenRouter && authMode === "api-key" && agentSettings.codexApiKey ? `, apiKeyTail=…${agentSettings.codexApiKey.trim().slice(-4)}` : ""}`,
  );
  return codex;
}

/**
 * How a confined Codex chat keeps out of Callboard's protected control paths
 * (protected-paths.ts): a permission profile with `none` entries when this
 * binary can run one here (codex-sandbox-probe.ts), else the legacy tiers with
 * `view_image` off. Nothing under the operator opt-out. Lockdown runs come
 * through here too.
 */
export async function codexProtectedPathFields(
  codexBinary: string | undefined,
  route: CodexExecutionRoute,
  opts: {
    fullAccess?: boolean;
    /** The turn's folder, when its tier is workspace-write. */
    workspaceWriteCwd?: string;
  } = {},
): Promise<Pick<CodexOptionsExtras, "protectedPaths" | "sandboxProfileUnavailable">> {
  if (CONTROL_PATHS_UNPROTECTED) return {};
  // A writable folder inside an app plugin (plugin-protection.ts): whether
  // the profile's read-only plugin entry beats the writable cwd below it
  // couldn't be measured, and the legacy fallback has no entries at all. So
  // the turn is refused; working on a plugin on Codex needs full access.
  if (opts.workspaceWriteCwd !== undefined && !opts.fullAccess) {
    const inPlugin = pluginEntryContaining(opts.workspaceWriteCwd);
    if (inPlugin)
      throw new Error(
        `Refusing to start this Codex turn: ${opts.workspaceWriteCwd} is inside the installed app plugin ${inPlugin.entry}, which Callboard runs. ` +
          `Codex can only change a plugin's files with full access (File read, File write, Code execution and Web access all Allow, and a global Codex sandbox setting that permits it).`,
      );
  }
  // Before every confined Codex turn (lockdown runs too, which are read-only):
  // a protected root that moved would leave the moved copy outside every
  // entry. Refuse, never collapse. A full-access turn has no sandbox and so no
  // path protection a moved root could defeat: it isn't blocked.
  if (!opts.fullAccess) {
    const roots = verifyProtectedRoots();
    if (!roots.ok) throw new Error(`Refusing to start this Codex turn: ${roots.reason}`);
  }
  const probe = await probeCodexSandboxProfile(codexBinary);
  if (!probe.supported) return { sandboxProfileUnavailable: true };
  const forms = protectedPathForms();
  return {
    protectedPaths: {
      paths: forms.none,
      readablePaths: forms.readable,
      roots: existingRootForms(),
      workspaceWrite: dropProtectedWritableRoots(route.sandboxWorkspaceWrite),
    },
  };
}

/** Each existing protected root, in its lexical and real form: what the profile pins in place. */
function existingRootForms(): string[] {
  const out = new Set<string>();
  for (const r of protectedRoots()) {
    if (!existsSync(r)) continue;
    out.add(r);
    try {
      out.add(realpathSync.native(r));
    } catch {
      /* lexical only */
    }
  }
  return [...out];
}

/** Writable roots already reported, so each is logged once per daemon. */
const reportedWritableRoots = new Set<string>();

/**
 * The user's `[sandbox_workspace_write]` with every writable root that would
 * reopen a protected entry removed (protected-paths.ts `writableRootConflict`):
 * one inside or equal to an entry, or reaching one through a symlink. Each is
 * logged once.
 */
export function dropProtectedWritableRoots(
  ww: CodexSandboxWorkspaceWrite | null | undefined,
  entryOptions?: ProtectedEntryOptions,
): CodexSandboxWorkspaceWrite | null | undefined {
  if (!ww?.writableRoots?.length) return ww;
  const kept = ww.writableRoots.filter((root) => {
    const hit = writableRootConflict(root, entryOptions);
    if (!hit) return true;
    if (!reportedWritableRoots.has(root)) {
      reportedWritableRoots.add(root);
      log.warn(
        `Codex writable_roots entry ${root} left out of Callboard's permission profile: it ${hit.relation === "ancestor" ? "reaches" : "is inside"} the protected ${hit.entry || "path"}.`,
      );
    }
    return false;
  });
  const { writableRoots: _drop, ...rest } = ww;
  void _drop;
  return kept.length > 0 ? { ...rest, writableRoots: kept } : rest;
}

/**
 * `{ developerInstructions }` carrying `addition` AFTER the user's own
 * `developer_instructions` — our value is a `-c` override, so sending ours
 * alone would drop theirs for the run. When the probe could not read the
 * effective config there is no way to tell, so nothing is sent: the user's
 * setting stands and the addition is skipped. (In practice that turn does not
 * run at all: the UI-tool reservation refuses an unreadable config.)
 *
 * Resume is covered: verified live on codex-cli 0.153.4 that resuming a
 * Callboard-seeded rollout (every Codex aside, since Codex has no native fork)
 * injects the value as a `developer` message in the thread's initial context,
 * and that a later resume keeps obeying it from that history.
 */
export function codexDeveloperInstructionsFor(route: CodexExecutionRoute, addition: string, trackingId: string): { developerInstructions?: string } {
  if (route.developerInstructions === undefined) {
    log.warn(`Codex chat ${trackingId}: effective config unreadable, so its developer_instructions are unknown; the additional instructions were not sent`);
    return {};
  }
  const merged = route.developerInstructions ? `${route.developerInstructions}\n\n${addition}` : addition;
  // Sent as one `-c` argument: an oversized value could fail the launch on the
  // OS argv limit. Skip the addition (the user's own value still applies from
  // their config) rather than risk the turn.
  if (Buffer.byteLength(merged, "utf8") > CODEX_DEVELOPER_INSTRUCTIONS_MAX_BYTES) {
    log.warn(`Codex chat ${trackingId}: developer_instructions would be ${Buffer.byteLength(merged, "utf8")} bytes; the additional instructions were not sent`);
    return {};
  }
  return { developerInstructions: merged };
}

/**
 * The aside instruction (`primary`) and the policy / omitted-servers notes (`note`)
 * through {@link codexDeveloperInstructionsFor}. If both together would be too
 * large, the note is dropped first: it is the one that must never cost the
 * other its place.
 */
function developerInstructionsFor(
  route: CodexExecutionRoute,
  primary: string | undefined,
  note: string | undefined,
  trackingId: string,
): { developerInstructions?: string } {
  const both = [primary, note].filter(Boolean).join("\n\n");
  if (!both) return {};
  const merged = codexDeveloperInstructionsFor(route, both, trackingId);
  if (merged.developerInstructions !== undefined || !note || !primary) return merged;
  return codexDeveloperInstructionsFor(route, primary, trackingId);
}

/** Wait before the one retry of a failed Codex config probe. */
export const CODEX_ROUTE_RETRY_DELAY_MS = 500;

/**
 * Refusal for a Codex chat whose effective Codex config can't be read when the
 * chat doesn't have every built-in axis on Allow, or the global sandbox setting
 * narrows it (`blocker`). Its message is shown in the chat as is, so it says what
 * failed and what the user can do.
 */
export class CodexConfigUnreadableError extends Error {
  constructor(
    readonly failure: CodexProbeFailure | undefined,
    blocker: "permissions" | "globalCap" = "permissions",
  ) {
    const why =
      blocker === "globalCap"
        ? "because Callboard's global Codex sandbox setting (Settings → API → Codex) limits this chat below danger-full-access"
        : "because this chat doesn't have File read, File write, Code execution and Web access all on Allow";
    const remedy = blocker === "globalCap" ? "set the global Codex sandbox setting to danger-full-access" : "set all four to Allow for this chat";
    super(
      `Couldn't start this Codex chat: ${describeCodexProbeFailure(failure)}. ` +
        `Callboard needs to read your Codex config to switch off the MCP servers it defines, ${why}. ` +
        "To fix it, run `codex mcp list` to check that your Codex config loads, check the Codex executable in Settings → API → Codex, " +
        `or, if you trust the MCP servers in your Codex config, ${remedy}.`,
    );
    this.name = "CodexConfigUnreadableError";
  }
}

/** Server names callboard supplies to Codex itself, never disabled or named as withheld. */
const CALLBOARD_OWN_SERVER_NAMES: ReadonlySet<string> = new Set([...CALLBOARD_SERVER_KEYS, "computer_use", CALLBOARD_UI_SERVER, "callboard_ui"]);

/** Largest merged `developer_instructions` sent as a `-c` override (well under Linux's 128 KiB per-argument limit). */
export const CODEX_DEVELOPER_INSTRUCTIONS_MAX_BYTES = 100 * 1024;

// pi chats. Unlike the Codex builder above — which must collapse permissions
// onto a sandbox tier chosen at thread start — pi gates per call through its `tool_call` extension, so the permission
// defaults are only the FIRST half of the decision and anything resolving to
// "ask" escalates through the same `canUseTool` Claude Code uses. pi runs in this
// process and takes its credentials as config fields, falling back to its own
// environment lookup when no key is set, so there is no credential *mode* to
// resolve and no "not configured" error to raise here. One difference is not
// cosmetic: **pi resumes by file path, not by session id**.
//
// `queryOpts.options.resume` carries the id, as it does for every other
// harness. Handing that to pi would silently start a fresh session with the
// chat's history gone, so the id is resolved to a path here and travels in its
// own explicitly named field. `PiAdapter.assertPiResumePath` throws if a value
// that is not an absolute `.jsonl` path ever reaches it.
export async function buildPiExtras(
  ctx: ProviderOptionsContext & { resumeSessionId: string | undefined; chatId: string | undefined },
): Promise<PiAdapterOptions> {
  const { agentSettings, chatModel, getDefaultPermissions, trackingId, resumeSessionId } = ctx;
  const piModel = (await resolveReasoningTarget({ provider: "pi", model: chatModel, settings: agentSettings })).model;
  const chatEffort = ctx.chatEffort;

  // id → path. A chat whose session file has been removed resolves to nothing;
  // that is a real (if rare) state — the history is genuinely gone — so it
  // starts fresh with a warning rather than failing the turn outright. The
  // thing that must never happen quietly is the *type* confusion above, and
  // that is what throws.
  let piResumePath: string | undefined;
  if (resumeSessionId) {
    const resolved = getSessionProvider("pi")?.resolveSession(resumeSessionId) ?? null;
    if (resolved) {
      piResumePath = resolved.logPath;
    } else {
      log.warn(`pi chat ${ctx.chatId ?? "(new)"} references session ${resumeSessionId} but no session file exists — starting a fresh session`);
    }
  }

  // Fail closed: a pi turn never runs without the user's routing constraints.
  assertOpenRouterRequestParamsValid(agentSettings.piOpenRouterRequestParams, "piOpenRouterRequestParams");

  const pi: PiAdapterOptions = {
    ...(agentSettings.piProviderId?.trim() && { providerId: agentSettings.piProviderId.trim() }),
    ...(piModel && { model: piModel }),
    ...(agentSettings.piApiKey?.trim() && { apiKey: agentSettings.piApiKey.trim() }),
    ...(agentSettings.piBaseUrl?.trim() && { baseUrl: agentSettings.piBaseUrl.trim() }),
    ...(chatEffort && { effort: chatEffort }),
    ...(agentSettings.piDisablePromptCaching && { disablePromptCaching: true }),
    // Applied to every request whose model is on the openrouter provider (see pi/openRouterParams.ts).
    // Validated above: an invalid value refuses the turn rather than run without it.
    ...(agentSettings.piOpenRouterRequestParams &&
      Object.keys(agentSettings.piOpenRouterRequestParams).length > 0 && { openRouterRequestParams: agentSettings.piOpenRouterRequestParams }),
    ...(piResumePath && { resumeSessionPath: piResumePath }),
    // The accessor, not its value. sendMessage's `toolPermissionPolicy` holds this
    // same function and calls it per tool call; handing the adapter a
    // snapshot taken here would let pass 1 auto-allow on a policy the user
    // has since tightened, and pass 2 — the one that would have caught it —
    // is only reached when pass 1 says "ask". Two passes, one input, one
    // moment of reading it.
    getPermissions: getDefaultPermissions,
    ...(ctx.getPermissionFailure && { getPermissionFailure: ctx.getPermissionFailure }),
    ...(ctx.gateContext && { gateContext: ctx.gateContext }),
    ...(ctx.additionalInstructions && { appendSystemPrompt: [ctx.additionalInstructions] }),
  };
  log.info(
    `pi chat config — trackingId=${trackingId}, provider=${agentSettings.piProviderId?.trim() || "(openrouter)"}, ` +
      `model=${piModel ?? "(provider default)"}, effort=${chatEffort ?? "(default)"}, ` +
      `resume=${piResumePath ? "path resolved" : resumeSessionId ? "UNRESOLVED — fresh session" : "new"}, ` +
      `apiKey=${agentSettings.piApiKey?.trim() ? `…${agentSettings.piApiKey.trim().slice(-4)}` : "(from environment)"}`,
  );
  return pi;
}
