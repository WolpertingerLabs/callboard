import type { ChatViewBinding } from "./chat-view.js";
import { randomUUID } from "node:crypto";
import { assertStoredReasoningEffort } from "./reasoning-capabilities.js";
import { resolveCodexExecutionRoute, type CodexExecutionRoute } from "./codex-execution-route.js";
import { assertChatContextUnchanged, chatContextFingerprint } from "../utils/chat-context.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { assertNativeAgentControllable, nativeAgentForChat } from "./codex-native-agents.js";
import { beginComputerUseTurn, buildComputerUseToolsSpec } from "./computer-use-tools.js";
import { getAgentProvider } from "../agents/factory.js";
import {
  isInternalProvider,
  isRetiredProvider,
  RETIRED_PROVIDER_LABELS,
  type AgentProviderKind,
  type RetiredProviderKind,
  type AgentQuery,
  type InternalProviderKind,
} from "../agents/ports/AgentProvider.js";
import type { EffortLevel } from "shared/types/index.js";
import type { PermissionResult } from "../agents/adapters/claude-code/types.js";
import type { ToolServerSpec } from "../agents/ports/tools.js";
import { ToolPermissionPolicy, type PermissionCategory } from "../agents/permissions/ToolPermissionPolicy.js";
import { getCallboardGateResolver, getToolCategorizer } from "../agents/permissions/categorizers.js";
import { CALLBOARD_SERVER_KEYS, isAlwaysUngated, type CallboardServerKey, type GateContext } from "../agents/permissions/callboardToolPolicy.js";
import { canvasOwnerChatId, setCanvasOwnerChatId } from "./canvas-service.js";
import { guardSpecByPolicy, type PolicyAskMode } from "./permission-ceiling.js";
import { artifactStorageAccessOf } from "./storage-artifact-tools.js";
import { policyAskContributor } from "./claude-permission-rules.js";
import { CODEX_ASK_DEADLINE_MS } from "../agents/adapters/codex/toolAdapter.js";
import { EventEmitter } from "events";
import { chatFileService, ChatRecordUnreadableError } from "./chat-file-service.js";
import { failClosedNote, livePermissionsReader } from "./live-permissions.js";
import { findChat } from "../utils/chat-lookup.js";
import { setSlashCommandsForDirectory } from "./slashCommands.js";
import type { Chat, DefaultPermissions, PermissionReviewSettings, QuestionRouting } from "shared/types/index.js";
import type { StreamEvent, TaskListItem } from "shared/types/index.js";
import { TASK_LIST_TOOLS, normalizeReviewSettings, normalizeQuestionRouting, appendAttachmentBlocks } from "shared/types/index.js";
import { buildAttachmentBlocks, titleSourceFor, type FileAttachment } from "./file-attachments.js";
import { buildPluginOptions, buildMcpServerOptions, buildHookOptions, buildPermissionRequestGate, type PluginDescriptor } from "./claude-session-options.js";
import type { PermissionRequestGate } from "./claude-session-options.js";
import type { RepoLockdownSettings } from "./repo-config-trust.js";
import { ClaudeSpawner, repoConfigContributor } from "./claude-spawn-options.js";
import { apiProfileContributor } from "./api-profile-spawn.js";
import type { ApiProfileRef } from "shared/types/index.js";
import { chatContentOrigin, type ContentSource } from "./api-profile-choice.js";
import { protectedPathsContributor, withProtectedPathGate } from "./claude-protected-paths.js";
import { buildCodexExtras, buildPiExtras, type ProviderOptionsContext } from "./provider-session-options.js";
import { buildAgentToolsSpec, setMessageSender } from "./agent-tools.js";
import { buildCallboardToolsSpec, setCallboardMessageSender } from "./callboard-tools.js";
import { buildJobStepToolsSpec } from "./job-step-tools.js";
import { buildObjectiveToolsSpec, clearObjectiveCompletion, hasObjectiveCompletion } from "./objective-tools.js";
import { clearActivitiesForChat, migrateActivities, getWatch, hasOpenConditionWatch, startActivity, endActivity } from "./chat-activity.js";
import { decideNudge } from "./nudge-decision.js";
import { decideHold, HeldPrompt, OutstandingTasks, DEFAULT_MAX_HOLD_MS, createHoldEpisodeBudget } from "./background-task-hold.js";
import { getRun as getJobRun } from "./job-store.js";
import {
  isStreamClosedToolFailure,
  isStreamClosedSessionError,
  buildStreamRecoveryPrompt,
  MAX_STREAM_RECOVERIES,
  STREAM_CLOSED_TOOL_FAILURE_THRESHOLD,
} from "./stream-recovery.js";
import { describeDeniedTurnEnd, isRethrownTurnEndDiagnostic, isTurnEndDiagnosticOnly, type InterruptingDeny } from "./permission-turn-end.js";
import { buildProxyToolsSpec } from "./proxy-tools.js";
import { ensureCallerEnrolled, fetchProxyRoutes } from "./proxy-singleton.js";
import { getAgentSettings, resolveAgentKeyAlias, resolveDefaultCaller, getApiEnvOverrides, resolveModelAlias } from "./agent-settings.js";
import { warmClaudeRoleDefaults } from "./openrouter-surface-models.js";
import { effectiveProvenance, resolveApiProfileSelection, resolveEffectiveSettings, type EffectiveSettings } from "./effective-settings.js";
import { resumeProxyCaller, stampNewChatIdentity } from "./session-caller.js";
import { NO_CALLER_ALIAS } from "@wolpertingerlabs/drawlatch/remote/caller-bootstrap";
import { getClaudeCodeExecutablePath } from "./claude-binary.js";
import { claudeExecutableOptions } from "./claude-executable-options.js";
import { sanitizeInheritedAgentEnv } from "../agents/agentEnvPolicy.js";
import { appendActivity } from "./agent-activity.js";
import { getAgent } from "./agent-file-service.js";
import { generateChatTitle } from "./quick-completion.js";
import { patchCardFields, readCardFields } from "./card-fields.js";
import { archivedAfter, reopenArchivedRoot } from "./chat-archive.js";
import { reopenArchivedChildChain } from "./child-archive.js";
import { clearListCaches } from "./list-caches.js";
import { sessionRegistry, StartPreemptedError, type StartYield } from "./session-registry.js";
import { pendingRequests, USER_DENIED_MESSAGE, type PendingRequest } from "./pending-requests.js";
import {
  detectHardStop,
  isReviewableTool,
  reviewerNotesFor,
  reviewToolCall,
  type ReviewOptions,
  type ReviewRequest,
  type ReviewVerdict,
} from "./permission-review.js";
import { startReviewAudit, type PermissionAuditHooks, type ReviewAuditResult, type ReviewAuditTrace } from "./permission-review-audit.js";
import { redactToolInputForReview } from "./tool-input-redaction.js";
import { notifyParentOfChildPrompt } from "./parent-answers.js";
import {
  activateChildQuestionRoute,
  contentSourceForPolicy,
  disposeChildQuestionRoute,
  prepareChildQuestionRoute,
  questionRouteWire,
} from "./parent-questions.js";
import { resolveParentage, walkToRootId } from "./chat-lineage.js";
import { answeringParentFor } from "./superseded-parent.js";
import { asideInstructionFor } from "./aside.js";
import { claimRideAlongNotices, prependToPrompt } from "./chat-notices.js";
import { readChat, resolveNewChatSpace, spaceInstructionsPrompt, spaceOfChat, spaceRecord } from "./space-service.js";
import { spaceForFolder, touchSpaceRecentDirectory } from "./space-store.js";
import { DEFAULT_API_PROFILE_ID, DEFAULT_SPACE_ID } from "shared";
import { getGitInfo } from "../utils/git.js";
import { createLogger } from "../utils/logger.js";
import { promptSourceText, toPromptIterable } from "./session-spawn.js";

const log = createLogger("claude");

/**
 * MCP server keys owned by Callboard's in-process servers. No allow-list
 * pattern for them survives option assembly except the exact ungated names
 * `inject` pre-approves: a configured server of the same name must not
 * re-open a wildcard.
 */
const RESERVED_TOOL_SERVER_KEYS: readonly string[] = [...CALLBOARD_SERVER_KEYS, "computer_use"];

export type { StreamEvent };

// The pending-prompt registry moved to ./pending-requests.js so that a second
// producer (the blocking computer-use approval) can reach it without importing
// this module and closing a cycle. Re-exported here because every existing
// caller — routes, caches, tests — knows it by this address.
export { getPendingRequest, hasPendingRequest, respondToPermission } from "./pending-requests.js";

// The plugin/MCP/hook option builders live in ./claude-session-options.js;
// re-exported here for the importers and tests that know them by this address.
export { buildPluginOptions, resolveServerPaths, isCommandLaunchable } from "./claude-session-options.js";

/** Thrown for a chat pinned to a harness this build no longer implements. */
export class RetiredProviderError extends Error {}

/**
 * What to do instead, per retired harness. OpenRouter credentials still work
 * through a native harness, so that one points there; anything else just needs
 * another harness.
 */
function retiredProviderNextStep(kind: RetiredProviderKind, action: "chat" | "job"): string {
  const start = action === "chat" ? "Start a new chat" : "Re-point it at another harness";
  return kind === "openrouter"
    ? `${start} — to keep using OpenRouter credentials, route a native harness through them in Settings → API.`
    : `${start}${action === "chat" ? " on another harness" : ""}.`;
}

/**
 * Narrow a free-form metadata.provider value to an InternalProviderKind — a
 * kind that can actually back a chat, so never `"mock"` — falling back to
 * "claude-code" on anything unrecognized. Logs a warn for malformed values so
 * corrupted metadata is observable instead of silent. The narrower return type
 * is what lets the session hand its own kind to the tool specs below as the
 * engine children inherit, with no re-validation at that call site.
 *
 * A retired kind refuses instead of falling back. `"openrouter"`'s harness was
 * removed with 155 chat records still naming it, and the fallback would hand
 * those chats to Claude Code — which would then try to resume a session id only
 * the OR harness could resolve. That fails somewhere deep in the SDK, after the
 * UI has already started a run. A named refusal at the boundary is the whole
 * difference between "this chat can't run any more" and a confusing half-start.
 */
function resolveProviderKind(value: unknown): InternalProviderKind {
  if (typeof value !== "string" || value === "") return "claude-code";
  if (isRetiredProvider(value)) {
    throw new RetiredProviderError(
      `This chat ran on ${RETIRED_PROVIDER_LABELS[value]}, which has been removed. It cannot be resumed. ${retiredProviderNextStep(value, "chat")}`,
    );
  }
  // Chat metadata, not a request body — so the internal list, which may include
  // kinds that have no picker yet. A chat already pinned to one of those must
  // keep routing there.
  if (isInternalProvider(value)) return value;
  log.warn(`Unknown chat metadata provider="${value}" — falling back to "claude-code"`);
  return "claude-code";
}

/** The fields of a drawlatch route listing this prompt reads; the listing itself is untyped. */
interface ProxyRouteListing {
  alias?: string;
  name?: string;
  description?: string;
  docsUrl?: string;
}

/**
 * Build a system prompt section listing available MCP proxy connections.
 *
 * Returns empty string only when the caller has no proxy client at all. If the
 * listing can't be fetched, this still emits the header telling the agent the
 * proxy exists and that it must check `list_routes` — otherwise a transient
 * daemon failure leaves the agent silently believing no services are connected,
 * and it never thinks to look.
 */
async function buildProxyConnectionsPrompt(proxyKeyAlias: string): Promise<string> {
  // Read the caller's available connections from the drawlatch daemon via a
  // short-TTL cache (list_routes) — identical for local and remote.
  const { routes, configured, stale, error } = await fetchProxyRoutes(proxyKeyAlias);
  if (!configured) return "";

  const connections = (routes as ProxyRouteListing[]).map((r) => ({
    alias: r.alias ?? r.name ?? "",
    name: r.name ?? r.alias ?? "",
    ...(r.description && { description: r.description }),
    ...(r.docsUrl && { docsUrl: r.docsUrl }),
  }));

  const header = [
    "# Available API Connections",
    "",
    "You have authenticated access to external services through the MCP proxy tools",
    "(`mcp__mcp-proxy__*`). The proxy injects credentials on your behalf, so you never need",
    "API keys. Check here before assuming a service is unreachable, and prefer these tools",
    "over generic web requests or asking the user to act on your behalf.",
    "",
  ];

  if (connections.length === 0) {
    return [
      ...header,
      error
        ? `The connection listing could not be retrieved just now (${error}). Do not conclude that`
        : "No connections are currently listed for you. Before concluding a service is unavailable,",
      error ? "no services are connected — call `mcp__mcp-proxy__list_routes` yourself to find out." : "call `mcp__mcp-proxy__list_routes` to confirm.",
    ].join("\n");
  }

  const lines = connections.map((c) => {
    let line = `- **${c.name}** (\`${c.alias}\`)`;
    if (c.description) line += ` — ${c.description}`;
    if (c.docsUrl) line += ` | [Docs](${c.docsUrl})`;
    return line;
  });

  return [
    ...header,
    ...lines,
    "",
    stale
      ? "This listing is cached and may be out of date — call `list_routes` to refresh it."
      : "Use `list_routes` for detailed endpoint information, or `secure_request` to make API calls.",
  ].join("\n");
}

interface ActiveSession {
  abortController: AbortController;
  emitter: EventEmitter;
}

export function getActiveSession(chatId: string): ActiveSession | undefined {
  const info = sessionRegistry.get(chatId);
  if (!info || !info.abortController || !info.emitter) return undefined;
  return { abortController: info.abortController, emitter: info.emitter };
}

/**
 * Cancel the run backing `chatId` — the whole request, not just the event
 * stream the UI happens to be reading.
 *
 * Three things have to happen, in this order:
 *  1. `abort()` — the signal every adapter threads into its harness (SDK
 *     subprocess, `codex exec` spawn, pi session) and that the query
 *     loop, nudge/recovery continuations and pending permission requests all
 *     check. This is the cooperative half.
 *  2. `closeQuery()` — hard-terminate the provider run. A run parked in a tool
 *     call (or an adapter whose event stream simply ends instead of throwing)
 *     can otherwise stay alive after the abort, still holding a subprocess and
 *     still billing. Fire-and-forget: the caller shouldn't block on a
 *     harness teardown, and the run's own unwind emits the terminal
 *     `done` (reason: "aborted") that the UI waits on.
 *  3. Drop registry + pending state so the session reads as inactive
 *     immediately.
 *
 * Returns false when there's no stoppable web session (already finished, or a
 * CLI session, whose execution the server doesn't own).
 */
export function stopSession(chatId: string): boolean {
  if (nativeAgentForChat(chatId, true)) return false;
  const info = sessionRegistry.get(chatId);
  if (info && info.abortController) {
    info.abortController.abort();
    void info.closeQuery?.().catch((err: any) => {
      // Already-dead transports throw here — the abort above is the part that
      // must land, so this is diagnostic only.
      log.debug(`stopSession: closing query for ${chatId} threw: ${err?.message ?? err}`);
    });
    sessionRegistry.unregister(chatId);
    pendingRequests.delete(chatId);
    clearActivitiesForChat(chatId);
    return true;
  }
  return false;
}

/** How long {@link stopSessionAndWait} waits for a run to actually unwind. */
const SESSION_TEARDOWN_TIMEOUT_MS = 15000;

export type SessionStopOutcome =
  /** Nothing was running. */
  | "not-running"
  /** The run emitted its terminal event (or dropped out of the registry). */
  | "stopped"
  /** A CLI session: the server does not own that process and cannot stop it. */
  | "unstoppable"
  /** Asked to stop and it did not, within the timeout. Still alive. */
  | "timeout";

/**
 * {@link stopSession}, but waiting for the run to actually be over.
 *
 * `stopSession` is fire-and-forget by design: it aborts, fires `closeQuery()`
 * un-awaited, drops the registry entry and returns, so the UI reads inactive
 * immediately. That is right for a user pressing Stop and wrong for a caller
 * that is about to move the directory the agent is working in — the subprocess
 * can still be alive, mid-tool-call, with its cwd inside that directory.
 *
 * So this one keeps the registry entry until the run's own unwind emits the
 * terminal `done`/`error` event (or the entry disappears, which is the same
 * news arriving by a different route), and reports `"timeout"` rather than
 * pretending. Callers that are about to touch the filesystem must refuse on
 * anything but `"stopped"` / `"not-running"`.
 *
 * On timeout nothing is cleaned up: the run is genuinely still there, and
 * unregistering it would only hide that from the UI.
 */
export async function stopSessionAndWait(chatId: string, timeoutMs: number = SESSION_TEARDOWN_TIMEOUT_MS): Promise<SessionStopOutcome> {
  if (nativeAgentForChat(chatId, true)) return "unstoppable";
  const info = sessionRegistry.get(chatId);
  if (!info) return "not-running";
  // CLI sessions carry no abort controller: the server did not spawn them.
  if (!info.abortController || !info.emitter) return "unstoppable";

  const { abortController, emitter, closeQuery } = info;

  const exited = new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      emitter.off("event", onEvent);
      clearInterval(poll);
      clearTimeout(timer);
      resolvePromise(value);
    };
    const onEvent = (event: any) => {
      if (event?.type === "done" || event?.type === "error") finish(true);
    };
    emitter.on("event", onEvent);
    // Backstop for the narrow window where the run emitted `done` between our
    // registry read and our listener attaching: its `finally` then drops the
    // entry, and that is equally conclusive.
    const poll = setInterval(() => {
      if (sessionRegistry.get(chatId)?.emitter !== emitter) finish(true);
    }, 100);
    const timer = setTimeout(() => finish(false), timeoutMs);
  });

  abortController.abort();
  void closeQuery?.().catch((err: any) => {
    log.debug(`stopSessionAndWait: closing query for ${chatId} threw: ${err?.message ?? err}`);
  });

  const exitedInTime = await exited;
  if (!exitedInTime) {
    log.warn(`stopSessionAndWait: ${chatId} did not unwind within ${timeoutMs}ms — leaving it registered`);
    return "timeout";
  }

  // Same cleanup stopSession does, and only for our own entry: a replacement
  // session may already have taken the slot while we waited.
  if (sessionRegistry.get(chatId)?.emitter === emitter) {
    sessionRegistry.unregister(chatId);
    pendingRequests.delete(chatId);
    clearActivitiesForChat(chatId);
  }
  return "stopped";
}

/**
 * An agent's running task list → the wire, as a `tool_use` rather than a
 * StreamEvent type of its own.
 *
 * `shared/types/stream.ts` is a published interface and its rule 3 says a new
 * `type` value must be capability-gated, because an old client hits its `switch`
 * default and drops the event whole. Gating would buy nothing here:
 * `createSSEHandler` collapses `tool_use` into a bare `message_update` and the
 * browser answers by refetching the transcript, so no list payload rides the
 * wire in either design. What this event is actually for is being that nudge —
 * without it a list arriving between two tool calls waits for the next event
 * before the user sees it, and a list arriving alone waits forever.
 *
 * `TodoWrite` / `{todos}` rather than the emitting engine's own names because
 * that pair is the one shape every callboard bundle ever shipped already renders
 * as a list. A tab on an older bundle talking to this daemon is therefore no
 * worse off than a current one, which is the test the wire rules ask for. The
 * *persisted* transcript keeps each engine's native vocabulary; only the
 * ephemeral nudge is normalized.
 */
export function taskListStreamEvent(items: TaskListItem[]): StreamEvent {
  return {
    type: "tool_use",
    content: JSON.stringify({ todos: items }),
    toolName: TASK_LIST_TOOLS.claudeCode,
  };
}

/**
 * Build the SDK prompt from text and optional uploads.
 * Returns either a plain string or an AsyncIterable<SDKUserMessage> for multimodal content.
 *
 * Uploads that are not images (`name` set, see `loadImageBuffers`) never
 * become content blocks: they are appended to the text, inlined or referenced
 * by path (see file-attachments.ts). So a message with only file attachments
 * is still a plain string, which every harness accepts.
 */
type PromptImageMetadata = { buffer: Buffer; mimeType: string; storagePath?: string; id?: string; name?: string };

export function buildFormattedPrompt(
  prompt: string | AsyncIterable<unknown>,
  imageMetadata?: PromptImageMetadata[],
  providerKind: AgentProviderKind = "claude-code",
): string | AsyncIterable<any> {
  if (!imageMetadata || imageMetadata.length === 0) {
    return prompt;
  }

  // Uploads only ever arrive with a text prompt (the composer path); an
  // already-structured iterable prompt has nothing to merge them into.
  if (typeof prompt !== "string") {
    throw new Error("buildFormattedPrompt: images cannot be attached to an AsyncIterable prompt");
  }

  const files: FileAttachment[] = [];
  const images: PromptImageMetadata[] = [];
  for (const upload of imageMetadata) {
    if (upload.name !== undefined && upload.id && upload.storagePath) {
      files.push({ id: upload.id, name: upload.name, buffer: upload.buffer, mimeType: upload.mimeType, storagePath: upload.storagePath });
    } else {
      images.push(upload);
    }
  }
  const text = appendAttachmentBlocks(prompt, buildAttachmentBlocks(files));
  if (images.length === 0) return text;

  // Build content array for multimodal message (Anthropic API format)
  const content: any[] = [];
  if (text.trim()) {
    content.push({ type: "text", text: text.trim() });
  }

  for (const { buffer, mimeType, storagePath } of images) {
    if (providerKind === "codex" && storagePath) {
      // Codex consumes images as `local_image` paths. Keep the durable
      // callboard image-store path in the intermediate block so the Codex
      // adapter can pass it through and future log parsing can rehydrate the
      // same image from a stable path.
      content.push({
        type: "image",
        source: { type: "path", media_type: mimeType, path: storagePath },
      });
    } else {
      content.push({
        type: "image",
        source: { type: "base64", media_type: mimeType, data: buffer.toString("base64") },
      });
    }
  }

  // SDK expects AsyncIterable<SDKUserMessage> for multimodal content
  const sdkMessage = {
    type: "user" as const,
    message: { role: "user" as const, content },
    parent_tool_use_id: null,
  };

  return (async function* () {
    yield sdkMessage;
  })();
}

/**
 * What `buildCanUseTool` needs to route an "ask" through the automated
 * answerers before (model review) or alongside (parent chat) the human.
 * Absent = today's behaviour: every ask goes straight to the human.
 *
 * Every field is a live getter or a fixed fact of the session; the settings
 * are re-read per call, like `getDefaultPermissions`, so toggling them
 * mid-session applies to the next prompt.
 *
 * Codex has no per-call hook (see codex/optionsAdapter.ts), so its own
 * tools never reach `buildCanUseTool`. Its Callboard tools do reach the chain:
 * their handlers ask through {@link buildAskChain} (`codexAsk` in
 * `sendMessage`), so both answerers apply to those calls.
 */
export interface PermissionReviewHooks {
  /**
   * Live settings. May throw when they cannot be read; the chain then uses
   * {@link STRICT_REVIEW_FALLBACK}.
   */
  getSettings: () => PermissionReviewSettings;
  /** The chat's direct parent (metadata `parentChatId`), if any. */
  getParentChatId: () => string | undefined;
  /**
   * Live `questionRouting` (parent-questions.ts): who answers this chat's
   * `AskUserQuestion`. Absent or throwing reads as `"user"`.
   */
  getQuestionRouting?: () => QuestionRouting;
  /**
   * The chat's live content lineage (engine, API profile, content origin),
   * for the contentPolicy check on routing a question to the parent. Absent or
   * throwing: the check runs only when the parent lists or answers.
   */
  getContentSource?: () => ContentSource | undefined;
  cwd: string;
  /**
   * The chat's own settings, resolved per review (see ReviewOptions.settings).
   * A function, not a value: a run can last hours, and a settings change (a
   * rotated key, utility routing turned off, a profile switch) must apply to
   * the next review, as the review-chain settings above do.
   */
  getApiSettings: () => EffectiveSettings;
  /** Short excerpt of what the chat is doing, for the reviewer. Cheap or absent. */
  getTaskExcerpt?: () => string | undefined;
  /** Injected in tests; defaults to {@link reviewToolCall}. */
  reviewer?: (req: ReviewRequest, opts: ReviewOptions) => Promise<ReviewVerdict>;
  /** Injected in tests; defaults to {@link notifyParentOfChildPrompt} (wakes the parent only if it could approve). */
  notifyParent?: (parentChatId: string, childChatId: string, toolName: string, category: string | null, pendingCategories?: readonly string[]) => void;
  /**
   * Ship each screened ask to drawlatch's audit log (permission-review-audit.ts).
   * Absent = no audit records. Never changes or delays a decision.
   */
  audit?: PermissionAuditHooks;
}

/**
 * The review settings to act on when they cannot be read — the strict side of
 * BOTH settings at once, because each "on" means something different:
 *
 *  - the SCREEN stays on (hard-stop pre-check, reviewer deny/kill all apply),
 *  - but a reviewer APPROVE is not honoured (`approveAllowed: false` — an
 *    approve runs a call with nobody asked, which a chat that may have turned
 *    review off must not get), and
 *  - the parent is not consulted (`parentAnswers: false`).
 *
 * So a failed read can only add friction, never remove a human from the loop.
 */
export const STRICT_REVIEW_FALLBACK: PermissionReviewSettings & { approveAllowed: false } = {
  modelReview: true,
  parentAnswers: false,
  approveAllowed: false,
};

/**
 * Build the canUseTool permission handler for the Claude SDK.
 * Uses a getter function for the tracking ID since it may change mid-session (new chat flow).
 *
 * The same callback serves pi (its permission adapter calls
 * it on "ask"), so the review chain below covers every engine. Codex reaches
 * the same chain ({@link buildAskChain}) only for Callboard's own tools.
 *
 * For an "ask", the chain is:
 *
 *   ask → [hard-stop pre-check + model review, if `modelReview`]
 *       → [parent chat, if `parentAnswers` and the chat has a parent]
 *       → human
 *
 * - The pre-check (`detectHardStop`) also runs when only `parentAnswers` is
 *   on, so a parent can never approve an obviously self-destructive call.
 * - Model `approve` is final; `deny` goes back to the agent (`interrupt:
 *   false`); `escalate` passes on with its reasoning attached to the prompt.
 *   Every reviewer failure is `escalate` (permission-review.ts).
 * - `kill` (hard stop) skips the parent and raises a `humanOnly` prompt —
 *   a signed-in human must decide; no parent, no API key.
 * - The parent step does not hide anything: the human prompt is raised as
 *   usual and the parent may also answer it (parent-answers.ts).
 * - `AskUserQuestion` / `ExitPlanMode` and PreToolUse-hook asks skip both
 *   answerers. A child's `AskUserQuestion` follows its `questionRouting`
 *   instead — the user, or held for its parent (parent-questions.ts); its
 *   plan reviews stay the user's, visible to the parent.
 */
export function buildCanUseTool(
  emitter: EventEmitter,
  toolPermissionPolicy: ToolPermissionPolicy,
  getTrackingId: () => string,
  hookAskOverride?: { reason: string },
  review?: PermissionReviewHooks,
  /**
   * Called with every deny that carries `interrupt: true`, whichever path
   * produced it (default policy or a human). Such a deny ends the CLI's turn
   * as an `[ede_diagnostic]` error; the run loop uses this to say why
   * (permission-turn-end.ts).
   */
  onInterruptingDeny?: (deny: InterruptingDeny) => void,
  /** App-plugin PermissionRequest hooks (Claude Code chats only): asked first, and any deny is final. */
  permissionRequestGate?: PermissionRequestGate,
) {
  const decide = buildPermissionDecider(emitter, toolPermissionPolicy, getTrackingId, hookAskOverride, review, permissionRequestGate);
  if (!onInterruptingDeny) return decide;
  return async (...args: Parameters<typeof decide>): Promise<PermissionResult> => {
    const result = await decide(...args);
    if (result.behavior === "deny" && result.interrupt === true) {
      try {
        onInterruptingDeny({ toolName: args[0], message: result.message, byUser: result.message === USER_DENIED_MESSAGE });
      } catch (err) {
        log.warn(`[PERM-DIAG] onInterruptingDeny threw for ${args[0]}: ${err}`);
      }
    }
    return result;
  };
}

function buildPermissionDecider(
  emitter: EventEmitter,
  toolPermissionPolicy: ToolPermissionPolicy,
  getTrackingId: () => string,
  hookAskOverride?: { reason: string },
  review?: PermissionReviewHooks,
  permissionRequestGate?: PermissionRequestGate,
) {
  const askChain = buildAskChain(emitter, getTrackingId, review);
  return async (
    toolName: string,
    input: Record<string, unknown>,
    // `toolUseID` is passed by the Claude Agent SDK only; pi calls
    // this with just `{ signal }`, so its audit records carry no tool-use id.
    { signal, suggestions, toolUseID }: { signal: AbortSignal; suggestions?: readonly unknown[]; toolUseID?: string },
  ): Promise<PermissionResult> => {
    // A plugin PermissionRequest hook's deny (or failure) is final; its allow is no decision.
    // Awaited only when there is one, so without it the path to the prompt stays synchronous.
    const gateDeny = permissionRequestGate && (await permissionRequestGate(toolName, input, { signal, suggestions, toolUseID }));
    if (gateDeny) {
      if (hookAskOverride) hookAskOverride.reason = "";
      log.info(`[PERM-DIAG] PermissionRequest hook DENY: tool=${toolName}, reason=${gateDeny.message}`);
      return gateDeny;
    }
    // If a PreToolUse hook flagged "ask", skip auto-approval and prompt the user
    // regardless of default permissions.
    const hookOverrideReason = hookAskOverride?.reason || "";
    let category: PermissionCategory | null = null;
    // Every axis a Callboard tool's gate is still asking about — what a parent
    // must itself allow to approve it. Absent for other tools (`category` only).
    let pendingCategories: PermissionCategory[] | undefined;
    if (hookOverrideReason) {
      hookAskOverride!.reason = ""; // reset for next tool call
      log.info(`[PERM-DIAG] Hook override ASK: tool=${toolName}, reason=${hookOverrideReason}`);
      // Fall through to the permission prompt below
    } else {
      try {
        const decided = toolPermissionPolicy.decide(toolName, input);
        const { decision } = decided;
        category = decided.category;
        if (decided.pending && decided.pending.length > 1) pendingCategories = decided.pending;
        log.info(
          `[PERM-DIAG] tool=${toolName}, category=${category}, decision=${decision}${decided.pending?.length ? `, pending=${decided.pending.join("+")}` : ""}`,
        );
        // computerControl never decides "ask" here: a scoped grant/approval
        // belongs to the service, so `decidePermission` admits the transport
        // when Browser Use, Computer Use or Sandbox desktop is ask/allow (the
        // service still checks every target/action/frame against that target's
        // axis) and denies only when all three are absent or "deny".
        if (decision === "allow") {
          return { behavior: "allow", updatedInput: input };
        }
        if (decision === "deny") {
          // The stored policy could not be read and this is the fail-closed
          // stand-in (live-permissions.ts): say so, so the chat shows why
          // rather than naming a policy nobody set. Ends the turn like a
          // policy deny, except where those don't (below).
          if (decided.failClosed) {
            const softDeny =
              category === "computerControl" ||
              category === "browserControl" ||
              category === "sandboxControl" ||
              decided.callboardTool ||
              toolName.startsWith("mcp__");
            return { behavior: "deny", message: `Auto-denied: ${decided.failClosed}`, interrupt: !softDeny };
          }
          // A denied computer-control call is a harmless service lookup the
          // model should read and relay ("enable it in the panel"), not a
          // reason to abort the turn the way a denied write or shell is.
          if (category === "computerControl" || category === "browserControl" || category === "sandboxControl")
            return { behavior: "deny", message: "Auto-denied: Browser Use, Computer Use and Sandbox desktop are all denied for this chat", interrupt: false };
          // A Callboard tool is the same: the handler-side guard refuses it the
          // same way on every engine, and the model should relay "ask the user
          // to allow X" rather than have its turn ended.
          if (decided.callboardTool)
            return {
              behavior: "deny",
              message: `Auto-denied: ${toolName} needs the ${category} permission, which is set to deny for this chat. Ask the user to allow ${category} for this chat, or to do this themselves.`,
              interrupt: false,
            };
          // A third-party MCP tool likewise: denying one is not a reason to end
          // the turn (permissionAdapter gates them all at codeExecution).
          if (toolName.startsWith("mcp__"))
            return {
              behavior: "deny",
              message: `Auto-denied: ${toolName} is a third-party MCP tool, which needs the ${category} permission, and that is set to deny for this chat. Ask the user to allow ${category} for this chat, or to do this themselves.`,
              interrupt: false,
            };
          return { behavior: "deny", message: `Auto-denied by default ${category} policy`, interrupt: true };
        }
        // "ask" — fall through to the user-prompt path
      } catch (err) {
        log.info(`[PERM-DIAG] ERROR in permission lookup: tool=${toolName}, error=${err}`);
        // If lookup fails, fall through to normal permission flow
      }
    }

    return askChain(toolName, input, { signal, suggestions, toolUseID, category, pendingCategories, skipAnswerers: !!hookOverrideReason });
  };
}

/** What {@link buildAskChain}'s chain needs to know about one ask. */
export interface AskChainContext {
  signal: AbortSignal;
  suggestions?: readonly unknown[];
  toolUseID?: string;
  /** The binding permission axis, or `null` (unknown tool / hook ask). */
  category: PermissionCategory | null;
  /** Every axis a multi-axis Callboard gate is asking about; a parent must allow all of them. */
  pendingCategories?: readonly PermissionCategory[];
  /** A PreToolUse hook asked: straight to the human, no reviewer or parent. */
  skipAnswerers?: boolean;
  /** Called with the prompt's `requestId` once it is parked for the human (not on an answer by the reviewer, or a refusal). */
  onParked?: (requestId: string) => void;
}

/**
 * The "ask" half of `buildCanUseTool`: the automated answerers, then the
 * human prompt (see the chain in `buildCanUseTool`'s doc comment). Called by
 * the Claude/pi decider once the policy says "ask", and by the Codex
 * handler-side guard, which has no harness gate of its own
 * (`guardSpecByPolicy`'s `onAsk`).
 */
export function buildAskChain(emitter: EventEmitter, getTrackingId: () => string, review?: PermissionReviewHooks) {
  return async (toolName: string, input: Record<string, unknown>, ctx: AskChainContext): Promise<PermissionResult> => {
    const { signal, suggestions, toolUseID, category, skipAnswerers } = ctx;
    const pendingCategories = ctx.pendingCategories && ctx.pendingCategories.length > 1 ? [...ctx.pendingCategories] : undefined;
    // ── Automated answerers (see the chain in the doc comment) ──
    // Skipped entirely — no await, so the prompt is parked synchronously as
    // before — unless a hook is wired and one of the settings is on.
    let reviewerNotes: string | undefined;
    let reviewerVerdict: "escalate" | "kill" | undefined;
    let offeredToParent: string | undefined;
    // The audit trace of a screened ask (permission-review-audit.ts) and the
    // verdict it reports. Every exit after a screen ran reports its outcome
    // through `audited`/`reportAudit`, which return nothing the chain reads
    // and cannot throw — the decision is the same with or without them.
    let auditTrace: ReviewAuditTrace | undefined;
    let auditVerdict: ReviewVerdict | undefined;
    let auditDowngrade: ReviewAuditResult["downgrade"];
    const reportAudit = (outcome: ReviewAuditResult["outcome"], requestId?: string): void => {
      if (auditTrace && auditVerdict)
        auditTrace.result({ verdict: auditVerdict, outcome, ...(requestId && { requestId }), ...(auditDowngrade && { downgrade: auditDowngrade }) });
    };
    const audited = (result: PermissionResult, outcome: ReviewAuditResult["outcome"]): PermissionResult => {
      reportAudit(outcome);
      return result;
    };
    if (review && !skipAnswerers && isReviewableTool(toolName)) {
      let settingsFallback = false;
      const readSettings = (): PermissionReviewSettings & { approveAllowed?: false } => {
        try {
          return review.getSettings();
        } catch (err) {
          log.warn(`[PERM-DIAG] could not read review settings for ${getTrackingId()} — strict fallback (screen on, no approve, no parent): ${err}`);
          settingsFallback = true;
          return STRICT_REVIEW_FALLBACK;
        }
      };
      let settings = readSettings();
      if (settings.modelReview || settings.parentAnswers) {
        // What the screens see: secret vault values become "[redacted]"
        // (tool-input-redaction.ts). The hard-stop pre-check gets this copy
        // too, because its evidence quotes the input and goes to the log,
        // reviewerNotes, the audit verdict and the parent's listing. Vault
        // values are never executed, so screening them finds nothing. The
        // call itself, and `entry.input` that an approval resolves with, keep
        // `input`. (The audit log redacts in startReviewAudit itself.)
        const reviewInput = redactToolInputForReview(toolName, input);
        let verdict = detectHardStop(toolName, reviewInput);
        const beginAudit = (screen: "model" | "hardstop", taskExcerpt?: string) => {
          if (!review.audit) return undefined;
          // The model path passes the excerpt its reviewer saw; a hard stop
          // reads it now, at the decision, not when the record is flushed.
          if (screen === "hardstop") {
            try {
              taskExcerpt = review.getTaskExcerpt?.();
            } catch {
              taskExcerpt = undefined;
            }
          }
          return startReviewAudit({
            hooks: review.audit,
            screen,
            chatId: getTrackingId(),
            toolName,
            toolUseId: toolUseID,
            input,
            category,
            cwd: review.cwd,
            ...(taskExcerpt && { taskExcerpt }),
            settings,
            settingsFallback,
          });
        };
        if (verdict) auditTrace = beginAudit("hardstop");
        // A review costs a model call; don't spend it on a call that would be
        // deferred anyway because the slot is taken.
        if (!verdict && settings.modelReview && !pendingRequests.has(getTrackingId())) {
          const reviewer = review.reviewer ?? reviewToolCall;
          let excerpt: string | undefined;
          try {
            excerpt = review.getTaskExcerpt?.();
          } catch {
            excerpt = undefined;
          }
          const before = settings;
          auditTrace = beginAudit("model", excerpt);
          // Resolved per review, so a settings change mid-run applies here.
          let apiSettings: EffectiveSettings | undefined;
          try {
            apiSettings = review.getApiSettings();
          } catch (err) {
            log.warn(`[PERM-DIAG] Could not resolve API settings for review of ${toolName}: ${(err as Error).message}`);
          }
          verdict = apiSettings
            ? await reviewer(
                { toolName, input: reviewInput, cwd: review.cwd, category, ...(excerpt && { taskExcerpt: excerpt }) },
                { signal, settings: apiSettings },
              )
            : { verdict: "escalate", reason: "The chat's API settings could not be read, so the reviewer did not run.", failure: "error" };
          auditVerdict = verdict;
          if (signal.aborted) return audited({ behavior: "deny", message: "Aborted" }, "aborted");
          // The review can take up to a minute. Re-read: a user who turned
          // model review OFF meanwhile did not consent to a model approving
          // this call, and a toggle of parentAnswers should apply too.
          settings = readSettings();
          if (verdict.verdict === "approve" && (!settings.modelReview || settings.approveAllowed === false || before.approveAllowed === false)) {
            const why = !settings.modelReview ? "model review was turned off while it ran" : "this chat's review settings could not be read";
            verdict = { ...verdict, verdict: "escalate", reason: `Reviewer approved, but ${why}, so a person must decide. (Reviewer said: ${verdict.reason})` };
            auditDowngrade = { from: "approve", reason: !settings.modelReview ? "review_turned_off" : "settings_unreadable" };
          }
        }
        if (verdict) {
          auditVerdict = verdict;
          const line = `[PERM-DIAG] review tool=${toolName}, chat=${getTrackingId()}, category=${category}, verdict=${verdict.verdict}, source=${verdict.source ?? "model"}${verdict.failure ? `, failure=${verdict.failure}` : ""}, reason=${verdict.reason.slice(0, 300)}`;
          if (verdict.verdict === "kill") log.warn(`${line}${verdict.evidence ? `, evidence=${verdict.evidence.slice(0, 300)}` : ""}`);
          else log.info(line);
          if (verdict.verdict === "approve") return audited({ behavior: "allow", updatedInput: input }, "allowed");
          if (verdict.verdict === "deny") {
            return audited({ behavior: "deny", message: `Denied by the model safety reviewer: ${verdict.reason}`, interrupt: false }, "denied_to_agent");
          }
          reviewerNotes = reviewerNotesFor(verdict);
          reviewerVerdict = verdict.verdict;
        }
        // Not to the parent for a hard stop, nor for input too large to screen:
        // the screen is what guards a parent's approval, and it could not run.
        const unscreened = verdict?.failure === "oversized";
        if (reviewerVerdict !== "kill" && !unscreened && settings.parentAnswers) {
          try {
            offeredToParent = review.getParentChatId();
          } catch {
            offeredToParent = undefined;
          }
        }
      }
    }
    const hardStop = reviewerVerdict === "kill";

    // A chat has one prompt slot, and this used to overwrite whatever was in
    // it. Two tool calls in one assistant block (or a Task subagent, which
    // shares this `trackingId`) could therefore replace a question the user was
    // mid-way through reading: the panel swapped, the first prompt vanished
    // with no trace and no `/pending` replay, and its caller waited for an
    // answer that could no longer arrive.
    //
    // So the slot is first-come-first-served: a prompt the human is reading is
    // never replaced. (Computer-control confirmations are not in this slot —
    // they are open approvals beside it, see `openHumanApproval` — so they
    // neither block this nor are displaced by it.)
    //
    // Refusing is not the same as interrupting. `interrupt: false` lets the
    // model carry on and re-request once the user has answered, which is the
    // behaviour a parallel tool block wants.
    if (pendingRequests.has(getTrackingId())) {
      log.info(`[PERM-DIAG] tool=${toolName} deferred: ${getTrackingId()} is already awaiting an answer`);
      return audited(
        {
          behavior: "deny",
          message: "The user is already being asked about something else in this chat, so this call was not run. Request it again once they have answered.",
          interrupt: false,
        },
        "deferred",
      );
    }

    // A child chat's question or plan review is routed with its parent in mind
    // (parent-questions.ts). Read once per prompt; a read that fails leaves
    // it with the user.
    const questionKind = toolName === "AskUserQuestion" ? "question" : toolName === "ExitPlanMode" ? "plan_review" : undefined;
    let questionParent: string | undefined;
    let questionMode: QuestionRouting = "user";
    if (questionKind && review) {
      try {
        questionParent = review.getParentChatId();
      } catch {
        questionParent = undefined;
      }
      if (questionParent && questionKind === "question") {
        try {
          questionMode = review.getQuestionRouting?.() ?? "user";
        } catch {
          questionMode = "user";
        }
      }
    }

    // Optional wire fields (stream.ts) — absent unless an answerer ran.
    const reviewFields = {
      ...(reviewerNotes && { reviewerNotes }),
      ...(reviewerVerdict && { reviewerVerdict }),
      ...(offeredToParent && { offeredToParent }),
      // A hard stop is for a signed-in human only: the `/respond` route
      // refuses an API key for it, and `respond_to_request` refuses a parent.
      ...(hardStop && { humanOnly: true }),
    };

    return new Promise<PermissionResult>((resolvePromise) => {
      const requestId = randomUUID();
      const route =
        questionKind && questionParent
          ? prepareChildQuestionRoute({
              requestId,
              kind: questionKind,
              parentChatId: questionParent,
              mode: questionMode,
              getChildKey: getTrackingId,
              emitter,
              getChildSource: () => {
                try {
                  return review?.getContentSource?.();
                } catch {
                  return undefined;
                }
              },
            })
          : undefined;
      const questionRoute = route && questionKind === "question" ? questionRouteWire(route) : undefined;
      // Every way this prompt settles also ends its routing (timer, notice):
      // a settled question is never escalated or re-sent.
      const resolve = (result: PermissionResult) => {
        if (route) disposeChildQuestionRoute(route);
        resolvePromise(result);
      };
      ctx.onParked?.(requestId);
      if (toolName === "AskUserQuestion") {
        emitter.emit("event", {
          type: "user_question",
          requestId,
          content: "",
          questions: input.questions as unknown[],
          ...(questionRoute && { questionRoute }),
        } as StreamEvent);
      } else if (toolName === "ExitPlanMode") {
        emitter.emit("event", {
          type: "plan_review",
          requestId,
          content: JSON.stringify(input),
        } as StreamEvent);
      } else {
        emitter.emit("event", {
          type: "permission_request",
          requestId,
          content: "",
          toolName,
          input,
          suggestions,
          ...reviewFields,
        } as StreamEvent);
      }

      let eventType: PendingRequest["eventType"];
      let eventData: Record<string, unknown>;
      if (toolName === "AskUserQuestion") {
        eventType = "user_question";
        eventData = { questions: input.questions, ...(questionRoute && { questionRoute }) };
      } else if (toolName === "ExitPlanMode") {
        eventType = "plan_review";
        eventData = { content: JSON.stringify(input) };
      } else {
        eventType = "permission_request";
        eventData = { toolName, input, suggestions, ...reviewFields };
      }

      const trackingId = getTrackingId();
      eventData.requestId = requestId;
      const entry: PendingRequest = {
        toolName,
        input,
        suggestions,
        eventType,
        eventData,
        resolve,
        requestId,
        category,
        ...(pendingCategories && { pendingCategories }),
        ...(reviewerNotes && { reviewerNotes }),
        ...(reviewerVerdict && { reviewerVerdict }),
        ...(offeredToParent && { offeredToParent }),
        ...(hardStop && { humanOnly: true as const }),
      };
      pendingRequests.set(trackingId, entry);
      if (route) activateChildQuestionRoute(route, entry);
      reportAudit(hardStop ? "human_only" : offeredToParent ? "offered_to_parent" : "escalated_to_human", requestId);
      if (offeredToParent) {
        try {
          (review?.notifyParent ?? notifyParentOfChildPrompt)(
            offeredToParent,
            trackingId,
            toolName,
            category,
            ...(pendingCategories ? [pendingCategories] : []),
          );
        } catch (err) {
          log.warn(`[PERM-DIAG] could not notify parent ${offeredToParent} of ${toolName} prompt on ${trackingId}: ${err}`);
        }
      }

      signal.addEventListener("abort", () => {
        // Only our own entry — the rekey path may have moved it, and a
        // replacement must never be torn down by an older prompt's abort.
        if (pendingRequests.get(trackingId) === entry) pendingRequests.delete(trackingId);
        resolve({ behavior: "deny", message: "Aborted" });
      });
    });
  };
}

/**
 * A live reader of a chat's stored metadata for per-call decisions (the review
 * chain). A new chat reads its creation metadata while still on a temp
 * tracking id (`new-…`, no record — nothing can have toggled it), then its own
 * record by session id once one exists. An existing chat reads its record.
 * Falls back to the creation/initial metadata when a read fails — so it is
 * for display-grade fields (title, parent). The permission policy has its own
 * reader, which fails closed instead (live-permissions.ts).
 */
export function liveChatMetadataReader(ctx: {
  isNewChat: boolean;
  getTrackingId: () => string;
  /** For a new chat: whether its record has been written yet (its tracking id is then its session id). */
  hasRecord: () => boolean;
  chatId?: string;
  initialMetadata: Record<string, unknown>;
  store?: Pick<typeof chatFileService, "getChat" | "getChatBySessionId">;
  /**
   * Throw instead of falling back when the record should exist but cannot be
   * read (missing, unparseable). For decisions where a stale fallback is not
   * acceptable — the caller substitutes its own strict default.
   */
  strict?: boolean;
}): () => Record<string, unknown> {
  const store = ctx.store ?? chatFileService;
  return () => {
    const trackingId = ctx.getTrackingId();
    const liveId = ctx.isNewChat ? (ctx.hasRecord() ? trackingId : null) : ctx.chatId;
    if (!liveId) return ctx.initialMetadata;
    try {
      const fresh = ctx.isNewChat ? store.getChatBySessionId(liveId) : store.getChat(liveId);
      if (fresh) return JSON.parse(fresh.metadata || "{}");
      if (ctx.strict) throw new Error(`no record for ${liveId}`);
    } catch (err) {
      log.error(`[PERM-DIAG] Error re-reading live metadata for ${liveId}: ${err}`);
      if (ctx.strict) throw err;
    }
    return ctx.initialMetadata;
  };
}

/**
 * A chat's settings for calls made on its behalf during a run (permission
 * reviews, the title): each call resolves afresh, from the settings file and
 * the chat's live metadata, so a change made mid-run — a rotated key, utility
 * routing turned off, a profile switch — applies to the next call. Matches the
 * live re-read of the review-chain settings themselves.
 */
export function liveApiSettingsResolver(provider: string | undefined, readLiveMetadata: () => Record<string, unknown>): () => EffectiveSettings {
  return () => resolveEffectiveSettings({ kind: "chat", provider, meta: readLiveMetadata() });
}

/**
 * Generate a chat's title off the stream loop. The settings are resolved
 * inside the chain, so a resolver that throws (an unreadable settings file:
 * `SettingsUnreadableError`) rejects this promise instead of throwing out of
 * the loop that called it. Title generation is non-critical: every failure
 * resolves to "no title". Resolves to the title it saved, if any.
 */
export function generateTitleInBackground(
  titleSource: string,
  resolveSettings: () => EffectiveSettings,
  save: (title: string) => void,
  generate: typeof generateChatTitle = generateChatTitle,
): Promise<string | null> {
  return Promise.resolve()
    .then(() => generate(titleSource, resolveSettings()))
    .then((title) => {
      if (!title) return null;
      save(title);
      return title;
    })
    .catch((err) => {
      log.debug(`Title generation skipped: ${(err as Error)?.message ?? err}`);
      return null;
    });
}

export interface SendMessageOptions {
  chatView?: ChatViewBinding;
  prompt: string | AsyncIterable<unknown>;
  imageMetadata?: PromptImageMetadata[];
  activePlugins?: string[];
  /** For existing chats: the chat ID to continue */
  chatId?: string;
  /**
   * Set by a held-message delivery: this start gives way to any other start
   * on the chat (see `SessionRegistry.addYieldingStart`). Checked right before
   * the chat's current run is stopped; once preempted, the start throws
   * {@link StartPreemptedError} instead. Every start without it preempts the
   * chat's yielding starts.
   */
  yieldTo?: StartYield;
  /**
   * With `yieldTo`: chat-metadata fields this turn runs on (a held message's
   * model / effort, `lastBranch`) that are persisted only at the commit
   * point, once the start can no longer give way. Written any earlier, a
   * start that then yields would leave them on the chat, and the turn it
   * yielded to would run on another message's settings.
   */
  commitMetadata?: Record<string, unknown>;
  /** For new chats: the working directory (used as cwd for the SDK, also stored with chat) */
  folder?: string;
  /** For new chats: initial permission settings */
  defaultPermissions?: DefaultPermissions;
  /**
   * For new chats: run the model safety reviewer on every permission "ask"
   * before it reaches a person. Pinned into metadata; existing chats read the
   * stored value live. See {@link PermissionReviewHooks}. No effect on Codex.
   */
  modelReview?: boolean;
  /**
   * For new chats: offer permission prompts to the parent chat as well as the
   * human (needs `parentChatId`). Pinned into metadata; read live afterwards.
   */
  parentAnswers?: boolean;
  /**
   * For new chats: who answers this chat's questions (`AskUserQuestion`) —
   * see parent-questions.ts. Needs `parentChatId`; Claude Code only (the
   * other engines have no question tool). Pinned into metadata when not
   * `"user"`; read live afterwards.
   */
  questionRouting?: QuestionRouting;
  /** Maximum number of agent turns before stopping (default: 200) */
  maxTurns?: number;
  /** Agent identity prompt — appended to Claude Code's preset system prompt */
  systemPrompt?: string;
  /** Agent alias — when set, injects Callboard custom tools MCP server into the session */
  agentAlias?: string;
  /**
   * Non-agent sessions only: pin the drawlatch caller instead of using the
   * default one (`""`: no proxy identity). Set for a chat started from an
   * agent's context (session-caller.ts); persisted as `proxyCaller` metadata.
   */
  proxyCaller?: string;
  /** Whether this chat was triggered by an automated system (cron, trigger, heartbeat, etc.) */
  triggered?: boolean;
  /** How this chat was triggered — stored in metadata for icon distinction */
  triggeredBy?: "cron" | "event" | "trigger" | "tool" | "job";
  /**
   * Set by the job runner when this session executes a job step. Tags the
   * chat metadata (jobRunId/jobStepId) and injects the job-tools MCP server
   * (complete_job_step) unless the session is advisory.
   */
  jobContext?: import("./job-runner.js").JobContext;
  /**
   * Which agent provider runs this chat. Only honored for new chats —
   * existing chats route by the `provider` field already in their metadata.
   * Defaults to `"claude-code"` when omitted.
   */
  provider?: AgentProviderKind;
  /**
   * Reasoning-effort level. Honored for new chats on the reasoning-capable
   * providers — `provider: "codex"` (→ Codex `modelReasoningEffort`) and
   * `"pi"` — written into chat
   * metadata so existing-chat follow-ups reuse the same setting without the
   * caller threading it through. Omitted entirely when undefined (preserves each
   * model's default). Ignored when paired with `claude-code`.
   */
  effort?: EffortLevel;
  /**
   * Model for this chat. Only honored for new chats — written into chat
   * metadata so existing-chat follow-ups reuse it.
   *
   * For `provider: "claude-code"` (or omitted provider): an Anthropic model
   * alias ("opus", "sonnet", "haiku", "opusplan") or full model ID (e.g.
   * "claude-sonnet-4-6"), passed to the SDK as `options.model`. When omitted,
   * the SDK default applies — including the global ANTHROPIC_MODEL env
   * override from Settings → API.
   */
  model?: string;
  /**
   * The API profile a NEW chat runs on — a profile id or name of its
   * provider's profiles (`"default"` for the top-level settings). Omitted ⇒
   * that provider's active profile. Resolved here and stamped on the chat as
   * `apiProfileId` (only when not Default), so every later turn, resume, fork
   * and utility call made for the chat uses the same profile. An unknown
   * profile throws `ApiProfileMissingError` before anything is created.
   * Ignored for an existing chat, which switches profile through
   * `startChatTurn` (chat-turn.ts) instead.
   */
  apiProfile?: string;
  /**
   * New chats only: the contained API profile this chat's content comes from,
   * when an agent started it from a chat bound by one (api-profile-choice.ts
   * `contentOriginFor`). Stamped as `metadata.contentOrigin`; that profile's
   * policy then applies to this chat's hand-offs and reads too.
   */
  contentOrigin?: ApiProfileRef;
  /**
   * When true, the session is not considered done until it explicitly calls
   * a completion tool: objective_complete (injected for this run) for normal
   * sessions, or complete_job_step for job-step sessions. If the message
   * stream ends without that call, the session is resumed with a nudge
   * prompt — up to `maxNudges` times — before giving up with done reason
   * "objective_incomplete". Persisted into chat metadata for new chats so
   * follow-up messages inherit it; pass an explicit boolean on an existing
   * chat to override for that message only. Default: false (current
   * behavior — the session ends when the stream ends).
   */
  requireExplicitCompletion?: boolean;
  /**
   * Max nudge re-prompts per message when requireExplicitCompletion is set
   * (default: 3).
   */
  maxNudges?: number;
  /**
   * Chat id of the chat that spawned this one. Only honored for new chats —
   * stamps `parentChatId`/`rootChatId` into the new chat's metadata, linking
   * it into the cross-engine chat parentage tree (get_chat_tree,
   * GET /api/chats/:id/tree, sidebar tree view). Silently skipped when the
   * parent has no file-storage record (e.g. a still-temp tracking id).
   */
  parentChatId?: string;
  /**
   * Free-form role label (≤40 chars) for this chat's node in the parentage
   * tree, e.g. "subagent", "monitor", "router", "fork", "engine-switch".
   * Only honored for new chats, and only when parentage resolves.
   */
  chatRole?: string;
  /**
   * Preset title stamped into the new chat's metadata. Used by spawners that
   * already know what the chat is (e.g. job-step sessions), where the
   * LLM title generation for manual chats is deliberately skipped —
   * without a stored title such chats render as "untitled" everywhere that
   * reads chat records directly (card rollup, Git page). Only honored for new
   * chats; the session can still overwrite it via set_chat_title.
   */
  chatTitle?: string;
  /**
   * Skip the LLM title generated for a new manual chat. Set when the caller
   * already has the title it wants — a rerun of a chat's opening prompt keeps
   * the chat's own title rather than having it overwritten moments later.
   */
  skipTitleGeneration?: boolean;
  /**
   * Caller-supplied tracking id for a NEW chat, used as the session registry
   * key until the real session id arrives. Without it the key is a
   * server-generated `new-<ts>` the client never learns, so a new chat is
   * uncancellable (POST /:id/stop has no id to address) for the whole
   * provider-startup window. Ignored when a session is already registered
   * under the same id, and irrelevant for existing chats (they key by chatId).
   */
  clientTrackingId?: string;
  /**
   * Workspace this chat runs in — stamped as `Chat.workspaceId` on the new
   * chat record. Only honored for new chats; `upsertChat` enforces that an
   * existing chat keeps whatever linkage its record already has. Opaque:
   * never parsed back into a path. Set by the chat-start entry points when
   * branch resolution produced a worktree; absent for every other chat, and
   * nothing may depend on its presence.
   */
  workspaceId?: string;
  /**
   * Space for a NEW chat that has no tree to inherit one from. Only honored
   * for new chats, and only as the third choice: a chat spawned under a parent
   * (`parentChatId`) or into a job run's tree (`jobContext.rootChatId`) always
   * takes that tree's space, because a tree never spans two. Absent or unknown
   * falls through to the folder rules, then the default space.
   */
  spaceId?: string;
  /**
   * A folder to push onto the recent-folder list of the space this NEW chat
   * lands in (which may not be `spaceId` — a tree's space wins). Set by the
   * UI's new-chat route; automation leaves it unset. Archived spaces skip it.
   */
  recordRecentFolder?: string;
}

/**
 * An entry in a session's `mcpServers`: a plugin MCP config, or an adapter's
 * opaque in-process tool server. Only `type` (logging) and `env` (the
 * MCP_KEY_ALIAS rewrite) are ever read here.
 */
type McpServerEntry = { type?: string; env?: Record<string, string> };

/**
 * The options blob `sendMessage` hands every provider: Claude-SDK-shaped, plus
 * one extras sub-object per non-Claude harness, which its adapter reads.
 */
type SessionQueryOptions = {
  abortController: AbortController;
  cwd: string;
  pathToClaudeCodeExecutable?: string;
  model?: string;
  settingSources: string[];
  permissionMode: "default";
  maxTurns: number;
  resume?: string;
  plugins?: PluginDescriptor[];
  mcpServers?: Record<string, McpServerEntry>;
  allowedTools?: string[];
  hooks?: NonNullable<ReturnType<typeof buildHookOptions>>;
  /**
   * Flag-tier Claude Code settings (`--settings`): the repo-config lockdown, see
   * repo-config-trust.ts. Assembled as an object, then replaced by the path of a
   * 0600 file just before the query loop (claude-settings-file.ts), so nothing
   * in it reaches the CLI's argv.
   */
  settings?: RepoLockdownSettings | string;
  /** `--strict-mcp-config`: only when a locked-down folder has an unreadable `.mcp.json` (repo-config-trust.ts). */
  strictMcpConfig?: boolean;
  systemPrompt?: { type: "preset"; preset: "claude_code"; append: string };
  env: Record<string, string | undefined>;
  canUseTool: ReturnType<typeof buildCanUseTool>;
  stderr: (data: string) => void;
  codex?: Awaited<ReturnType<typeof buildCodexExtras>>;
  pi?: Awaited<ReturnType<typeof buildPiExtras>>;
};

/** Default number of times a requiring session is nudged to continue before giving up. */
const DEFAULT_MAX_NUDGES = 3;

/**
 * `createdAt` of the outermost run in `runId`'s ancestry — the moment the
 * user's job actually started, which a nested child run's own timestamp is
 * not. Walks `parentRunId` with a depth bound and a visited set (run files
 * are hand-editable); a missing parent stops the walk at the highest run that
 * still exists.
 */
function topLevelRunCreatedAt(runId: string): string | undefined {
  let run = getJobRun(runId);
  const seen = new Set<string>([runId]);
  for (let depth = 0; run?.parentRunId && depth < 32 && !seen.has(run.parentRunId); depth++) {
    seen.add(run.parentRunId);
    const parent = getJobRun(run.parentRunId);
    if (!parent) break;
    run = parent;
  }
  return run?.createdAt;
}

/**
 * Unified message sending function.
 * Handles both existing chats (provide chatId) and new chats (provide folder).
 * For new chats, creates the chat record when session_id arrives from the SDK
 * and emits a "chat_created" event so the frontend can navigate.
 */
export async function sendMessage(opts: SendMessageOptions): Promise<EventEmitter> {
  const setup: StartSetup = { teardown: [], launched: false };
  // An existing chat's turn is "starting" from here until its session
  // registers: the run it supersedes is stopped (`stopSession`, which emits
  // `session_stopped`) long before that — after several awaits — and nothing
  // idle-triggered may mistake that stop for the chat going idle. See
  // `SessionRegistry.markStarting`.
  if (!opts.chatId) {
    try {
      return await runSendMessage(opts, undefined, setup);
    } catch (err) {
      abandonRegisteredStart(setup);
      throw err;
    }
  }
  const chatId = opts.chatId;
  const startToken = sessionRegistry.markStarting(chatId);
  // A send that isn't a held delivery wins over one that is (see `yieldTo`).
  if (!opts.yieldTo) sessionRegistry.preemptYieldingStarts(chatId);
  try {
    return await runSendMessage(opts, startToken, setup);
  } catch (err) {
    abandonRegisteredStart(setup, chatId);
    throw err;
  } finally {
    // Still held here means the start never reached `register` — it threw on
    // the way. The supersede stop (if any) already fired with the start
    // marked, so whatever it deferred is due now.
    if (sessionRegistry.clearStarting(chatId, startToken)) sessionRegistry.notifyStartAbandoned(chatId);
  }
}

/**
 * What a start has set up once it registers its session, so that a start
 * which throws after `register` but before its run launches can be undone.
 *
 * Between the two, `runSendMessage` still awaits things that can throw (the
 * Claude binary lookup, the spawner's folder preflight, the Codex / pi option
 * builders). Without this, a throw there left the session registered with no
 * run behind it: the chat read busy, held messages and completion callbacks
 * waited on a `session_stopped` that never came, and only a Stop cleared it.
 */
interface StartSetup {
  /** The registry id and emitter of the session this start registered; unset until it registers. */
  trackingId?: string;
  emitter?: EventEmitter;
  /** Undoes what the setup began (computer-use turn, spawner settings file, ride-along claim). */
  teardown: (() => void)[];
  /** The run has launched: from then on its own `finally` owns every cleanup. */
  launched: boolean;
}

/**
 * Undo a start that registered its session and then threw before launching
 * its run. A no-op when it never registered (the `finally` in `sendMessage`
 * handles that as a plain abandoned start) or already launched.
 *
 * The events, in order: `session_stopped` (pairing the `session_started`
 * that browsers, run markers and the git trail already saw) emitted while the
 * chat reads as starting again, so idle-triggered work defers exactly as it
 * does for a supersede stop; then `start_abandoned`, which is when that work
 * runs — the same signal a start that fails before registering sends. A new
 * chat (temp tracking id, no starting mark) gets the `session_stopped` only.
 *
 * When the entry is no longer this start's (the user pressed Stop during the
 * setup, which unregistered it and already emitted its own stop), nothing is
 * emitted.
 */
function abandonRegisteredStart(setup: StartSetup, chatId?: string): void {
  if (setup.launched || setup.trackingId === undefined) return;
  for (const undo of setup.teardown.reverse()) {
    try {
      undo();
    } catch (err: any) {
      log.warn(`Undoing a failed start's setup threw: ${err?.message ?? err}`);
    }
  }
  const trackingId = setup.trackingId;
  if (sessionRegistry.get(trackingId)?.emitter !== setup.emitter) return;
  log.warn(`Session ${trackingId} failed to start after registering — unregistering it`);
  const token = chatId ? sessionRegistry.markStarting(chatId) : undefined;
  try {
    sessionRegistry.unregister(trackingId, { startFailed: true });
    pendingRequests.delete(trackingId);
    clearActivitiesForChat(trackingId);
  } finally {
    if (chatId && token && sessionRegistry.clearStarting(chatId, token)) sessionRegistry.notifyStartAbandoned(chatId);
  }
}

async function runSendMessage(opts: SendMessageOptions, startToken: symbol | undefined, setup: StartSetup): Promise<EventEmitter> {
  if (opts.chatId) assertNativeAgentControllable(opts.chatId);
  const { prompt, imageMetadata, activePlugins, defaultPermissions } = opts;
  const isNewChat = !opts.chatId;
  // A job step or cron action authored before a harness (OpenRouter, Cline) was
  // removed can still name it, and `opts.provider` is no longer typed to admit the value.
  // Refuse it here rather than letting it fall off the internal allowlist, which
  // would leave the metadata `provider` unwritten and quietly start a Claude Code
  // session in its place — a run that reports success on the wrong engine.
  if (isRetiredProvider(opts.provider)) {
    throw new RetiredProviderError(
      `This job or cron action targets ${RETIRED_PROVIDER_LABELS[opts.provider]}, which has been removed. ${retiredProviderNextStep(opts.provider, "job")}`,
    );
  }
  log.debug(`sendMessage — isNewChat=${isNewChat}, folder=${opts.folder || "n/a"}, chatId=${opts.chatId || "n/a"}`);

  // Resolve chat context: existing chat or new chat setup
  let folder: string; // Working directory for the SDK (may be a worktree) — also stored with the chat
  let resumeSessionId: string | undefined;
  let initialMetadata: Record<string, any>;
  // Lineage root of a NEW chat being spawned under a parent — captured while
  // resolveParentage runs because the child's own record does not exist yet
  // (the reopen rule below needs to know which root's card to check).
  let newChatRootId: string | undefined;
  // The Codex route probe spawns the CLI (~0.5s). When a stored effort needs
  // checking, resolve it once here and hand the same answer to the adapter
  // options below; with no effort the adapter block is the only consumer.
  let codexRoute: CodexExecutionRoute | undefined;
  // The settings this whole turn runs with — resolved once, for this chat (or
  // the chat being created), and handed to every probe, env builder and
  // per-harness options builder below. Nothing past this point reads the
  // global settings for an API, credential or model field.
  let agentSettings: EffectiveSettings;
  // A new chat's resolved profile, stamped into its metadata below.
  let newChatApiProfileId: string | undefined;

  if (opts.chatId) {
    // Existing chat flow — check file storage first, then fall back to filesystem.
    // CLI-created conversations only exist as JSONL files in ~/.claude/projects/
    // and won't have a record in data/chats/ until they're first used from the UI.
    //
    // Looked up by id across every record file (a chat refiled under a later
    // session id keeps its original id). A record for it that exists but
    // cannot be read is not "no record": resuming from the session logs would
    // adopt the session as a second record with none of its permissions. So
    // an unreadable record that is, or might be, this chat refuses the resume
    // (throws) until it is repaired — and upsertChat refuses the adoption
    // below on the same grounds.
    const storedChat = chatFileService.getChatChecked(opts.chatId);
    const expectedContext = chatContextFingerprint(storedChat);
    let chat = storedChat;
    if (!chat) {
      // Discovery is read-only until all awaited validation and freshness
      // checks succeed; concurrent adoption must still be detected.
      const fsChat = findChat(opts.chatId, false);
      if (!fsChat) throw new Error("Chat not found");
      if (fsChat._provider_resolution_error) throw new Error(fsChat._provider_resolution_error);
      chat = fsChat;
    }
    if (!chat) throw new Error("Chat not found");
    // A provider process the previous daemon left running is still working
    // in this session (it is being stopped — interrupted-runs.ts). Resuming
    // now would run the same work twice and fork the transcript.
    assertNoOrphanedRun(chat.id);
    folder = chat.folder;
    resumeSessionId = chat.session_id;
    // The git trail looks this chat up by id at turn start and end; hand it the
    // filename so neither lookup falls back to scanning every record.
    noteChatSession(opts.chatId, chat.session_id);
    // Legacy stored records also need resolver provenance before resuming. Reads
    // remain immutable; only this write path pins inferred routing.
    const storedMetadata = parseChatMetadata(chat.metadata);
    const needsProvenance = storedMetadata.provider == null;
    const resolvedChat = needsProvenance ? findChat(opts.chatId, false) : null;
    if (resolvedChat?._provider_resolution_error) throw new Error(resolvedChat._provider_resolution_error);
    initialMetadata = needsProvenance ? parseChatMetadata(resolvedChat?.metadata || chat.metadata) : storedMetadata;
    // What this turn runs on, before it is written (see `commitMetadata`).
    if (opts.commitMetadata) initialMetadata = { ...initialMetadata, ...opts.commitMetadata };
    const ownershipExpectation = { sessionId: chat.session_id, provider: initialMetadata.provider };
    // Stored settings are revalidated on the execution path: refused only when
    // the catalog knows the model and rules the effort out, never because a
    // probe could not answer — see assertStoredReasoningEffort.
    agentSettings = resolveEffectiveSettings({ kind: "chat", provider: initialMetadata.provider, meta: initialMetadata });
    if (initialMetadata.provider === "codex" && initialMetadata.effort) codexRoute = await resolveCodexExecutionRoute(agentSettings, folder);
    await assertStoredReasoningEffort({ ...initialMetadata, cwd: folder, codexRoute, settings: agentSettings });
    // A yielding start preempted during those awaits gives way before the
    // freshness check: the start that preempted it may have written the
    // chat's settings, which is not this start's failure.
    if (opts.yieldTo?.preempted) throw new StartPreemptedError(opts.chatId);
    assertChatContextUnchanged(expectedContext, chatFileService.getChat(chat.id));
    assertNativeAgentControllable(opts.chatId, ownershipExpectation);
    if (!storedChat) {
      // First use of a discovered session: it gets a record now, and with it a
      // space stamp — the folder-rule answer it has been listed under, so
      // adopting it never moves it out of the space it appeared in.
      const adoptedSpace = spaceForFolder(chat.folder);
      const adoptedMeta = adoptedSpace !== DEFAULT_SPACE_ID ? JSON.stringify({ ...parseChatMetadata(chat.metadata), spaceId: adoptedSpace }) : chat.metadata;
      chat = chatFileService.upsertChat(chat.id, chat.folder, chat.session_id, { metadata: adoptedMeta });
    }
    const routing: Record<string, unknown> = {};
    if (storedMetadata.provider == null && initialMetadata.provider != null) routing.provider = initialMetadata.provider;
    if (Object.keys(routing).length) chatFileService.updateChatMetadata(chat.id, routing, { normalizeLegacy: true });
    // Recover agentAlias from chat metadata when not explicitly provided.
    // This ensures Callboard tools are re-injected when resuming an agent session.
    if (!opts.agentAlias && initialMetadata.agentAlias) {
      opts.agentAlias = initialMetadata.agentAlias;
      log.debug(`Recovered agentAlias="${opts.agentAlias}" from chat metadata for chatId=${opts.chatId}`);
    }
    if (opts.proxyCaller === undefined && !opts.agentAlias) opts.proxyCaller = resumeProxyCaller(opts.chatId, initialMetadata);
    // Recover the explicit-completion requirement from chat metadata so
    // follow-up messages inherit it. An explicit boolean from the caller
    // overrides for this message only (metadata stays as-is).
    if (opts.requireExplicitCompletion === undefined && initialMetadata.requireExplicitCompletion === true) {
      opts.requireExplicitCompletion = true;
    }
    // The commit point: from here to `register` is synchronous, so a start
    // that is still allowed here stops the chat's run and takes its place
    // with nothing in between. A held delivery another start has preempted
    // backs off instead of stopping that start's run.
    if (opts.yieldTo?.preempted) throw new StartPreemptedError(opts.chatId);
    // Committed: this turn's own settings become the chat's now, not before.
    if (opts.commitMetadata) chatFileService.updateChatMetadata(chat.id, opts.commitMetadata);
    stopSession(opts.chatId);
  } else if (opts.folder) {
    // New chat flow — store the actual working directory (may be a worktree).
    // The SDK creates logs keyed by this path, so we must preserve it exactly.
    folder = opts.folder;
    resumeSessionId = undefined;
    // Every route/tool/runner that hands a new chat here validated the explicit
    // selection fail-closed already; this pass only guards against a stored
    // automation setting the catalog has since ruled out.
    const selection = resolveApiProfileSelection({ kind: "new-chat", provider: opts.provider, ...(opts.apiProfile && { profile: opts.apiProfile }) });
    agentSettings = selection.settings;
    newChatApiProfileId = selection.profileId;
    if (opts.provider === "codex" && opts.effort) codexRoute = await resolveCodexExecutionRoute(agentSettings, folder);
    await assertStoredReasoningEffort({ provider: opts.provider, model: opts.model, effort: opts.effort, cwd: folder, codexRoute, settings: agentSettings });
    initialMetadata = {
      ...(defaultPermissions && { defaultPermissions }),
      // Who besides the human may answer an "ask" — stored beside
      // defaultPermissions, only when on (absent reads as off).
      ...(opts.modelReview === true && { modelReview: true }),
      ...(opts.parentAnswers === true && { parentAnswers: true }),
      ...(opts.questionRouting &&
        opts.questionRouting !== "user" &&
        opts.parentChatId &&
        // The same test as the stored `provider` below: absent ⇒ Claude Code, the only engine with a question tool.
        !(isInternalProvider(opts.provider) && opts.provider !== "claude-code") && { questionRouting: normalizeQuestionRouting(opts.questionRouting) }),
      ...(opts.agentAlias && { agentAlias: opts.agentAlias }),
      ...(!opts.agentAlias && typeof opts.proxyCaller === "string" && { proxyCaller: opts.proxyCaller }),
      ...(opts.triggered && { triggered: true }),
      ...(opts.triggeredBy && { triggeredBy: opts.triggeredBy }),
      // Tag job-step chats so the UI can badge them and link to the run.
      // The run's lineage root is stamped as rootChatId so the step chat
      // folds under the root's card (and sidebar tree row) — membership is
      // derived from the tree, never a separate pointer.
      ...(opts.jobContext && {
        jobRunId: opts.jobContext.runId,
        jobStepId: opts.jobContext.stepId,
        // Identity of the spawn that created this chat. The runner writes the
        // same key onto the run before spawning, so a crash between chat
        // creation and the chatId hitting the run file is recoverable.
        ...(opts.jobContext.executionKey && { jobExecutionKey: opts.jobContext.executionKey }),
        ...(opts.jobContext.rootChatId && { rootChatId: opts.jobContext.rootChatId }),
      }),
      // Preset title from the spawner (e.g. "Repo Branch Prep — prep").
      // Triggered chats skip LLM title generation, so this is the only
      // title they get unless the session overwrites it.
      ...(opts.chatTitle && { title: opts.chatTitle.slice(0, 240) }),
      // Pin the provider for the lifetime of this chat. Once written here,
      // the metadata-routing block below sees it and getAgentProvider()
      // returns the matching adapter for every subsequent message in the
      // chat. Only write a value that resolveProviderKind would route —
      // unknown strings would log a warn on every message in the chat,
      // and "claude-code" is the default so writing it is redundant.
      //
      // The guard is the INTERNAL allowlist, not the routable one, because
      // sendMessage also has internal callers. Values arriving from a request
      // were already narrowed against the routable list at the route boundary.
      ...(isInternalProvider(opts.provider) && opts.provider !== "claude-code" && { provider: opts.provider }),
      // Pin reasoning-effort alongside the provider. Meaningful for the
      // reasoning-capable providers — codex (→ Codex `modelReasoningEffort`) and
      // pi; their config blocks below pull it out of metadata. The stream.ts
      // boundary already drops `effort` when the paired provider can't use it, so
      // this second guard is defense-in-depth.
      ...(opts.effort && (opts.provider === "codex" || opts.provider === "pi") && { effort: opts.effort }),
      // Pin the per-chat model alongside provider/effort. Every kind that can
      // back a chat reads this value back out of metadata in its config block
      // below, each in its own vocabulary: claude-code passes it to the SDK as
      // options.model; codex resolves it against the Codex catalog; pi resolves it
      // through `ModelRegistry.find()`.
      //
      // So the guard is the INTERNAL allowlist rather than a hand-listed set —
      // "can this kind back a chat" is the same question as "does it read a
      // model", and the two cannot drift apart. It was a hand-listed set until
      // this commit, and `"codex"` was missing from it: the Codex block read the
      // override that creation never wrote, so a per-chat Codex model was
      // silently discarded and the chat ran on the global default. Whatever kind
      // lands next must not be able to re-introduce that by omission.
      //
      // `mock` is excluded, as it is from every other pin here — it is never a
      // chat's persisted provider and has no model of its own to name.
      ...(opts.model && isInternalProvider(opts.provider ?? "claude-code") && { model: opts.model }),
      // Pin the explicit-completion requirement so follow-up messages to
      // this chat keep nudging for objective_complete without every caller
      // having to re-thread the flag.
      ...(opts.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
      // Pin the API profile so resumes keep it even after the active profile
      // changes. Default is not written: an unstamped chat runs on Default, so
      // a user with no profiles gets no new metadata at all.
      ...(newChatApiProfileId && newChatApiProfileId !== DEFAULT_API_PROFILE_ID && { apiProfileId: newChatApiProfileId }),
      ...(opts.contentOrigin && { contentOrigin: opts.contentOrigin }),
    };
    // Link this chat into the parentage tree when spawned by another chat.
    // resolveParentage returns null when the parent has no stored record
    // (e.g. temp tracking id) — in that case the chat is simply unlinked.
    // Card membership needs no stamp: the child's rootKeyOf resolves to the
    // parent's root, so it is a member of that root's card by construction.
    if (opts.parentChatId) {
      const lineage = resolveParentage(opts.parentChatId);
      if (lineage) {
        initialMetadata.parentChatId = lineage.parentChatId;
        initialMetadata.rootChatId = lineage.rootChatId;
        if (opts.chatRole) initialMetadata.chatRole = opts.chatRole.slice(0, 40);
        // Remember which root the new child belongs to for the reopen rule
        // below — the chat record does not exist yet, so the root cannot be
        // walked to from the child's side.
        newChatRootId = lineage.rootChatId;
      }
    }
    // Decide the identity now and stamp it on the record (session-caller.ts), so turn 1 runs as what every later turn will.
    if (!opts.agentAlias) opts.proxyCaller = stampNewChatIdentity(initialMetadata);
    // File the new chat into a space. A tree never spans two, so a chat with
    // a tree to join takes that tree's space; only a true root consults the
    // caller's choice and then the folder rules. Absent means default, so the
    // default is never written.
    const spaceId = resolveNewChatSpace({
      treeRootId: newChatRootId ?? (opts.jobContext?.rootChatId ? walkToRootId(opts.jobContext.rootChatId, readChat) : undefined),
      requested: opts.spaceId,
      folder,
    });
    if (spaceId !== DEFAULT_SPACE_ID) initialMetadata.spaceId = spaceId;
    if (opts.recordRecentFolder) {
      try {
        touchSpaceRecentDirectory(spaceId, opts.recordRecentFolder);
      } catch (err: any) {
        log.warn(`Could not record recent folder for space ${spaceId}: ${err?.message ?? err}`);
      }
    }
    // Record initial branch for drift detection on subsequent messages
    const gitInfo = getGitInfo(folder);
    if (gitInfo.branch) {
      initialMetadata.lastBranch = gitInfo.branch;
    }
  } else {
    throw new Error("Either chatId or folder is required");
  }

  // ── Reopen closed card on new message ─────────────────────
  // When any chat in a closed card's lineage tree receives a message —
  // whether from the UI, continue_chat, a job step, cron, or a spawned child
  // — reopen the card automatically so the conversation is unarchived. The
  // card lives on the lineage root's metadata.card: resolve the
  // root, read the lifecycle, flip it open. A brand-new top-level chat is its
  // own root and has no card yet — nothing to reopen.
  //
  // A new job-step chat (and every retry of one) has no parent pointer: the
  // runner ties it to its run's tree only through `jobContext.rootChatId`,
  // which is stamped as the step's `rootChatId`. Resolve that too — otherwise
  // a step spawned into an archived tree would run in a chat the sidebar
  // withholds. If that root has since been deleted, walkToRootId hands the
  // deleted id straight back (it has no record to walk from), and both reopen
  // reads below find nothing there: a no-op, not a reopen of some other tree.
  const jobRootId = !opts.chatId && !newChatRootId && opts.jobContext?.rootChatId ? walkToRootId(opts.jobContext.rootChatId) : undefined;
  const reopenRootId = opts.chatId ? walkToRootId(opts.chatId) : (newChatRootId ?? jobRootId);
  // A job step is automation, not the user: it must not undo an archive the
  // user made while its run was already going — archiving a tree mid-run is
  // an explicit "I'm done with this", and the next step reopening it would
  // make that gesture impossible to keep. So on a job-step send, an archive
  // stamped after the run was created is left alone. One that predates the
  // run (a new run started against an archived tree), or one with no stamp,
  // reopens as before. Every other sender — the UI, continue_chat, triggers,
  // a spawned child — reopens unconditionally.
  //
  // "The run" is the TOP-LEVEL run: a `job` step spawns a child run stamped
  // with its own createdAt but the parent's tree, so measuring from the child
  // would let a nested run started after the archive reopen it. Retries and
  // resumes reuse their run's createdAt, so a retried step into a tree
  // archived mid-run leaves it archived too — intentionally: the retry is the
  // same unattended run the user archived out from under.
  const runStartedAt = opts.jobContext?.runId ? topLevelRunCreatedAt(opts.jobContext.runId) : undefined;
  if (reopenRootId) {
    const rootCard = readCardFields(reopenRootId);
    if (rootCard?.lifecycle === "closed" && archivedAfter(rootCard.closedAt, runStartedAt)) {
      log.info(`Left card ${reopenRootId} closed: it was archived after job run ${opts.jobContext!.runId} started`);
    } else if (rootCard?.lifecycle === "closed") {
      patchCardFields(reopenRootId, { lifecycle: "open" });
      clearListCaches();
      sessionRegistry.notifyMetadata(reopenRootId, { cardEvent: "updated" });
      log.info(`Reopened card ${reopenRootId} ("${rootCard.title}") because chat ${opts.chatId || "(new)"} received a new message`);
    }
    // `hidden` is deliberately left alone above: on a card it is the listing
    // opt-out — which was set on purpose and
    // which new activity says nothing about, so a reply must not undo it (the
    // sidebar keeps treating the tree as archived until the user unhides it
    // or unarchives it there). A card-less tree has no such
    // second switch: its flag is the archive itself, so it is cleared below.
    //
    // The same rule for a tree whose root is not a card (triggered, job step):
    // its archive is a flag on the root record rather than a card lifecycle,
    // and leaving it set would deliver the new turn into a chat the sidebar
    // withholds. Best-effort — a failed clear must not refuse the message.
    try {
      if (reopenArchivedRoot(reopenRootId, { unlessArchivedAfter: runStartedAt })) {
        clearListCaches();
        sessionRegistry.notifyMetadata(reopenRootId, { cardEvent: "updated" });
        log.info(`Unarchived chat tree ${reopenRootId} because chat ${opts.chatId || "(new)"} received a new message`);
      }
    } catch (err: any) {
      log.error(`Could not unarchive chat tree ${reopenRootId} on a new message: ${err?.message ?? err}`);
    }
  }
  // The same rule one level down: a message to a child archived on its own
  // (or to anything under one) brings that child back into its parent's tree.
  // Existing chats only — a new chat cannot be archived yet, and its parent's
  // own archive is the parent's business until it is messaged itself.
  if (opts.chatId) {
    try {
      const cleared = reopenArchivedChildChain(opts.chatId, { unlessArchivedAfter: runStartedAt });
      if (cleared.length > 0) {
        clearListCaches();
        // Other tabs refetch on this (not a `cardEvent`: a child is not a card).
        for (const id of cleared) sessionRegistry.notifyMetadata(id, { childArchived: false });
        log.info(`Unarchived child chat(s) ${cleared.join(", ")} because chat ${opts.chatId} received a new message`);
      }
    } catch (err: any) {
      log.error(`Could not unarchive child chats above ${opts.chatId} on a new message: ${err?.message ?? err}`);
    }
  }
  // ── End reopen logic ──────────────────────────────────────

  // Resolve which agent provider runs this chat. Existing chats with no
  // `provider` in metadata fall back to "claude-code" (preserves all current
  // behavior). New chats default to "claude-code" too.
  //
  // Validate explicitly rather than casting — `??` only triggers on
  // null/undefined, so a corrupted metadata value like `provider: ""` or
  // `provider: "garbage"` would otherwise hit the factory's exhaustiveness
  // throw and 500 the user's chat permanently.
  const providerKind = resolveProviderKind(initialMetadata.provider);
  const agentProvider = getAgentProvider(providerKind);

  // ── Explicit completion ("Ralph loop") setup ──
  // Job steps already report through complete_job_step and the runner's
  // pendingResult — for them the nudge loop watches that instead of the
  // objective store, and the objective-tools server is not injected.
  const requireCompletion = opts.requireExplicitCompletion === true;
  const isJobStepSession = !!opts.jobContext && !opts.jobContext.advisory;
  const completionToolName = isJobStepSession ? "complete_job_step" : "objective_complete";
  const maxNudges = Math.max(0, opts.maxNudges ?? DEFAULT_MAX_NUDGES);
  if (requireCompletion && opts.chatId && !isJobStepSession) {
    // A new requiring run needs a fresh objective_complete call — drop any
    // completion left over from a previous message and clear the UI badge.
    clearObjectiveCompletion(opts.chatId);
    if (initialMetadata.objectiveComplete) {
      delete initialMetadata.objectiveComplete;
      chatFileService.updateChatMetadata(opts.chatId, { objectiveComplete: null });
      sessionRegistry.notifyMetadata(opts.chatId, { objectiveComplete: null });
    }
  }

  const emitter = new EventEmitter();
  const abortController = new AbortController();

  // Mutable tracking ID: for new chats starts as a temp ID, migrates to real chatId on session_id arrival.
  // A caller-supplied temp id wins so the client can address /stop before the
  // real session id exists — unless it's already taken, which would silently
  // evict a live session's registry entry.
  const clientTrackingId = opts.clientTrackingId && !sessionRegistry.has(opts.clientTrackingId) ? opts.clientTrackingId : undefined;
  let trackingId = opts.chatId || clientTrackingId || `new-${Date.now()}`;
  // Set once a new chat's record is written (on its first session id), from
  // when its permissions are read from that record rather than its creation
  // options. Not inferred from `trackingId`: a client-supplied tracking id has
  // no `new-` prefix.
  let newChatRecorded = false;
  /** Whether this chat has a stored record (an existing chat always does) — read under `trackingId`. */
  const hasChatRecord = (): boolean => !isNewChat || newChatRecorded;
  // The query currently backing this session. Reassigned on every iteration of
  // the query loop below (nudge / stream-recovery / model-switch continuations
  // each build a fresh one), so stopSession always closes the live one rather
  // than a stale handle.
  let activeQuery: AgentQuery | null = null;
  // This run's held-open input stream, when the provider supports the
  // background-task hold. Declared out here, alongside `activeQuery` and for
  // the same reason: the run's `finally` has to be able to release it, and a
  // `try`-scoped binding is invisible from the `finally` that guards it.
  //
  // A ref cell rather than a bare `let` because it is reassigned inside a
  // closure (`setQueryPrompt`): control-flow analysis cannot follow that, so a
  // plain binding stays narrowed to `null` and every later use is a type error.
  const heldPromptRef: { current: HeldPrompt | null } = { current: null };
  /**
   * This run's allowance of hold episodes, shared by every {@link HeldPrompt}
   * the run installs.
   *
   * Out here with `heldPromptRef` because `setQueryPrompt` mints a replacement
   * on every nudge and every stream recovery, and the cap it feeds is a
   * property of the *run*. Left on the object it would have been up to seven
   * separate allowances of twenty — thirty-five hours of holding against the
   * five that `background-task-hold.ts` documents.
   */
  const holdEpisodeBudget = createHoldEpisodeBudget();
  /**
   * Background tasks this session started and has not seen end.
   *
   * Out here rather than inside the run's `try`, alongside `heldPromptRef` and
   * for a related reason: the `catch` blocks have to be able to read it. A
   * provider error and a user stop are the two endings *most* likely to leave
   * tasks running, and both need to name them on the way out or the client
   * draws a killed task exactly as it draws a finished one.
   */
  const outstandingTasks = new OutstandingTasks();
  /**
   * The `abandonedBackgroundTaskIds` payload for whichever ending is being
   * emitted, and the log line that goes with it.
   *
   * A helper rather than three inline copies because there are three endings
   * and it is the *unusual* ones that matter most here — a provider error and
   * a user stop are far likelier to leave shells running than a clean finish,
   * and both used to say nothing, so the client drew a killed task exactly as
   * it draws a completed one.
   *
   * Spreads to `{}` when nothing was left running, so the key stays absent
   * rather than becoming an empty array on every ordinary session.
   */
  const abandonedTaskFields = (): { abandonedBackgroundTaskIds?: string[] } => {
    const ids = outstandingTasks.ids();
    if (ids.length === 0) return {};
    log.warn(`Session ${trackingId} ended with ${ids.length} background task(s) still outstanding [${ids.join(", ")}] — they die with the subprocess`);
    return { abandonedBackgroundTaskIds: ids };
  };
  /**
   * The `holding` ChatActivity open for the current hold episode, if any.
   *
   * A hold is the third way a chat can legitimately be busy — after the `wait`
   * tool and an `onComplete` callback — and until this it was the only one with
   * nothing on screen: a session patiently keeping a subprocess alive rendered
   * as idle and finished.
   *
   * Out here with `heldPromptRef`, and a ref cell for the same two reasons: the
   * run's `finally` has to be able to end it, and it is assigned from a closure.
   *
   * `chat-activity.ts` has no lifecycle listeners of its own by design (see its
   * header), so the session owner drives it. Every path that ends a hold calls
   * {@link endHoldActivity} — the turn-boundary release, the wall-clock expiry,
   * the task set draining to zero, a replacement prompt being installed, the
   * abort listener, and the run's `finally`. A phantom countdown that never
   * clears would be worse than no row at all.
   */
  const holdActivityRef: { current: string | null } = { current: null };
  const endHoldActivity = (): void => {
    if (!holdActivityRef.current) return;
    endActivity(holdActivityRef.current);
    holdActivityRef.current = null;
  };
  // Recorded before `register` (whose listeners run inside it): from here
  // until the run launches, a throw unregisters this session again
  // (`abandonRegisteredStart`, which checks the entry is still this one).
  setup.trackingId = trackingId;
  setup.emitter = emitter;
  sessionRegistry.register(trackingId, {
    type: "web",
    abortController,
    emitter,
    closeQuery: async () => {
      await activeQuery?.close();
    },
  });
  // Registered: the chat now reads as busy through the registry itself. Same
  // tick as `register`, so there is no moment it reads as neither.
  if (startToken && opts.chatId) sessionRegistry.clearStarting(opts.chatId, startToken);

  const formattedPrompt = buildFormattedPrompt(prompt, imageMetadata, providerKind);

  // A live reader of this chat's stored record, for per-call decisions. Until
  // the record exists the chat is on a temp tracking id (`new-…`) and nothing
  // can have changed it yet, so its creation metadata is the truth; once the
  // session id arrives, `trackingId` IS the record's session id, a direct read
  // rather than getChat's by-id scan. Read live on every call — including
  // during a brand-new chat's FIRST run, where spawned children spend most of
  // their life — so a toggle applies to the next call.
  const readLiveMetadata = liveChatMetadataReader({
    isNewChat,
    getTrackingId: () => trackingId,
    hasRecord: hasChatRecord,
    chatId: opts.chatId,
    initialMetadata,
  });
  // The chat's settings for a call made on its behalf later in the run (its
  // permission reviews, its title), resolved at call time from the live record
  // so a settings or profile change applies to the next call. The turn itself
  // keeps `agentSettings`: its process was spawned with that env.
  const resolveLiveApiSettings = liveApiSettingsResolver(initialMetadata.provider, readLiveMetadata);

  // Stored records are normalized on read: a legacy record may lack
  // `browserControl`/`computerControl`/`sandboxControl`, and absence must read as deny, never as "not set".
  // `null` (no permissions at all) reads as ask on every axis, here and in
  // the Codex/pi option builders, which normalize it.
  //
  // Live once the record exists, new chats included: a permission change made
  // during a run applies from the next call. A record that cannot be read
  // fails closed (live-permissions.ts) — never the creation-time or
  // session-start value. An automated run (agent, cron, trigger, job step)
  // has nobody to ask, so for it that means deny.
  const unattended = opts.triggered === true || initialMetadata.triggered === true;
  const readLivePermissions = livePermissionsReader({
    isNewChat,
    getTrackingId: () => trackingId,
    hasRecord: hasChatRecord,
    chatId: opts.chatId,
    creationPermissions: defaultPermissions,
    unattended,
  });
  const getDefaultPermissions = (): DefaultPermissions | null => {
    const permissions = readLivePermissions();
    log.info(
      `[PERM-DIAG] getDefaultPermissions: isNewChat=${isNewChat}, ${readLivePermissions.failure() ? "fail-closed" : "live"}=${JSON.stringify(permissions)}`,
    );
    return permissions;
  };
  const permissionFailureNote = (): string | undefined => {
    const reason = readLivePermissions.failure();
    return reason === undefined ? undefined : failClosedNote(reason, unattended);
  };

  // Policy: provider-specific tool-name → category map, neutral allow/deny/ask
  // decision over the user's default-permission settings.
  //
  // The categorizer comes from a per-provider registry rather than a conditional,
  // and that is a correctness requirement rather than tidiness. This used to be
  // `providerKind === "acp" ? categorizeAcpToolName : categorizeClaudeTool` (on
  // the since-retired ACP harness), whose `else` branch is not a neutral default
  // but a *real provider's map*: every other kind inherited Claude Code's PascalCase table. The
  // since-removed OpenRouter harness named its tools in snake_case, so they
  // matched nothing and fell through `categorizeClaudeTool`'s
  // `return "fileWrite"` — including `bash`, which meant its shell tool was
  // gated on the `fileWrite` axis and auto-allowed under the common
  // `{fileWrite: "allow", codeExecution: "ask"}` policy.
  //
  // `TOOL_CATEGORIZERS` is a `Record<AgentProviderKind, …>`, so a new provider
  // kind with no categorizer is a compile error instead of a silent adoption of
  // whichever map happened to be the fallback.
  //
  // For adapters that ALSO evaluate policy on their own side (pi does; see
  // "The two-pass rule" in agents/permissions/categorizers.ts), routing both
  // passes through this registry is what makes them run the identical function.
  // Same function is necessary but not sufficient — the two passes must also see
  // the same input, i.e. categorize the exact string passed as `toolName`.
  //
  // Callboard's own tools are decided from their gate (callboardToolPolicy.ts)
  // through a sibling registry, input-aware — which pi's two passes can both
  // honour, because pass 2 receives the same input.
  //
  // The resolver is bound to this session: the table applies only to the
  // Callboard servers `inject` really registered (filled in below, before any
  // tool can be called), and canvas ownership is this chat's.
  const injectedCallboardKeys = new Set<string>();
  // Canvases created this session — its own even before its chat record (and
  // so a stable owner id) exists.
  const sessionCanvases = new Set<string>();
  const chatRecordId = (): string | undefined => (hasChatRecord() ? (chatFileService.getChat(trackingId)?.id ?? undefined) : undefined);
  const gateContext: GateContext = {
    ownsCanvas: (canvasId) => {
      const me = chatRecordId();
      if (sessionCanvases.has(canvasId)) {
        // Created before the record existed: record the owner now that it does.
        if (me && canvasOwnerChatId(canvasId) !== me) setCanvasOwnerChatId(canvasId, me);
        return true;
      }
      return !!me && canvasOwnerChatId(canvasId) === me;
    },
    artifactStorageAccess: artifactStorageAccessOf,
  };
  const toolPermissionPolicy = new ToolPermissionPolicy(
    getToolCategorizer(providerKind),
    getDefaultPermissions,
    getCallboardGateResolver(providerKind, { injected: injectedCallboardKeys, ctx: gateContext }),
    permissionFailureNote,
  );

  // The review-chain settings and parent are read live from the stored record
  // on every ask too (`readLiveMetadata` above), so a toggle applies to the
  // next prompt.
  // The current run's own prompt, when it is a plain string, plus the title —
  // the cheapest available "what is this chat doing" for the reviewer.
  const promptExcerpt = typeof prompt === "string" ? prompt.slice(0, 1500) : undefined;
  // The settings themselves come from a STRICT reader: a failed read throws
  // and buildCanUseTool acts on STRICT_REVIEW_FALLBACK instead of a possibly
  // stale creation-time value. Title and parent tolerate the fallback.
  const readLiveMetadataStrict = liveChatMetadataReader({
    isNewChat,
    getTrackingId: () => trackingId,
    hasRecord: hasChatRecord,
    chatId: opts.chatId,
    initialMetadata,
    strict: true,
  });
  const reviewHooks: PermissionReviewHooks = {
    getSettings: () => normalizeReviewSettings(readLiveMetadataStrict()),
    // Strict too: a failed read throws, and the ask chain then leaves the question with the user.
    getQuestionRouting: () => normalizeQuestionRouting(readLiveMetadataStrict().questionRouting),
    getContentSource: () => contentSourceForPolicy(readLiveMetadataStrict()),
    getParentChatId: () => {
      const parent = readLiveMetadata().parentChatId;
      if (typeof parent !== "string" || !parent) return undefined;
      // A superseded parent is answered for by the chat that took its place.
      // Called only when a prompt is about to be offered to the parent, so the
      // lookups here are per prompt, not per tool call.
      const childCreatedAt = hasChatRecord() ? chatFileService.getChatBySessionId(trackingId)?.created_at : undefined;
      return answeringParentFor(parent, childCreatedAt);
    },
    cwd: folder,
    getApiSettings: resolveLiveApiSettings,
    getTaskExcerpt: () => {
      const title = readLiveMetadata().title;
      return (
        [typeof title === "string" && title ? `Chat title: ${title}` : "", promptExcerpt ? `Current request: ${promptExcerpt}` : ""]
          .filter(Boolean)
          .join("\n") || undefined
      );
    },
  };

  // The space this chat is filed in, and its record. Read once for the
  // session's static inputs (instructions, plugin scope); the tool getter
  // below re-reads it live, since a tree can be moved mid-session.
  const initialSpaceId: string = isNewChat
    ? typeof initialMetadata.spaceId === "string"
      ? initialMetadata.spaceId
      : DEFAULT_SPACE_ID
    : spaceOfChat(opts.chatId, { ifUnknown: DEFAULT_SPACE_ID });
  // Read live on every scoped tool call, so it must stay cheap: a temp
  // tracking id has no record by construction, and spaceOfChat's reads are
  // direct session-id reads (see space-service.ts — never `getChat`).
  const getSpaceId = (): string => (hasChatRecord() ? spaceOfChat(trackingId, { ifUnknown: initialSpaceId }) : initialSpaceId);
  const space = spaceRecord(initialSpaceId);

  // Always build plugin options (includes app-wide plugins even when no per-directory plugins are active)
  const plugins = buildPluginOptions(folder, activePlugins, space?.agentScope);
  const mcpOpts = buildMcpServerOptions(space?.agentScope);
  // Shared state: when a PreToolUse hook returns permissionDecision "ask",
  // the reason is stashed here so canUseTool can skip auto-approval and
  // prompt the user instead.
  const hookAskOverride: { reason: string } = { reason: "" };
  // The latest deny that ended the CLI's turn (`interrupt: true`); cleared at
  // each `result`. Lets that result's opaque `[ede_diagnostic]` error be told
  // in words (permission-turn-end.ts).
  let lastInterruptingDeny: InterruptingDeny | undefined;
  // The readable error a deny-ended turn was given, for when the SDK then
  // rethrows the same diagnostic as an exception (catch block below).
  let deniedTurnEndDetail: string | undefined;
  const hookOpts = buildHookOptions({ scope: space?.agentScope, cwd: folder, hookAskOverride });

  // Build MCP servers map: start with configured servers, add Callboard agent tools if this is an agent session
  const mcpServers: Record<string, McpServerEntry> = mcpOpts ? { ...mcpOpts.mcpServers } : {};
  // Reserved names are Callboard's. A configured server using one would
  // otherwise stand in for a Callboard server this session does not inject
  // (`callboard` outside agent sessions, `job-tools`, …) and be decided from
  // Callboard's table. Dropped, whatever was injected afterwards.
  for (const name of Object.keys(mcpServers)) {
    if (!RESERVED_TOOL_SERVER_KEYS.includes(name)) continue;
    log.warn(`A configured MCP server named "${name}" uses a name reserved for Callboard's own tools and was not loaded`);
    delete mcpServers[name];
  }
  // Pre-approved by the SDK before `canUseTool` runs, so only Callboard's own
  // always-ungated tools go here (see `inject`). Third-party servers get no
  // entry (buildMcpServerOptions).
  const allowedTools: string[] = [];
  const endComputerUseTurn = beginComputerUseTurn(() => trackingId, abortController.signal);
  setup.teardown.push(endComputerUseTurn);
  // All harnesses proxy these tools through the same package MCP service.
  // Importing/registering the surface does not start a browser or desktop.
  //
  // Deliberately NOT added to `allowedTools`: that list is auto-approved by the
  // SDK before `canUseTool` fires, which made the chat's control-axis `deny`
  // unenforceable at this layer (only the service's own authorizer stood). With
  // no allow-list entry every `mcp__computer_use__*` call reaches `canUseTool`,
  // whose computerControl branch denies (Browser Use, Computer Use and Sandbox
  // desktop all denied), or admits the transport call and lets
  // the service decide scope. Codex has no per-call hook, so for
  // it the service remains the sole gate — see their adapters.
  //
  // The name is reserved. A plugin whose `.mcp.json` server is also called
  // `computer_use` would have pushed `mcp__computer_use__*` onto the list above
  // and re-opened the bypass, since the in-process server replaces it under
  // the same key. Every allow-list pattern for a reserved server is stripped
  // after the last merge, whoever added it (see RESERVED_TOOL_SERVER_KEYS).
  try {
    const server = agentProvider.buildToolServer(buildComputerUseToolsSpec(() => trackingId));
    if (server) {
      if (mcpServers["computer_use"]) log.warn('A configured MCP server named "computer_use" is shadowed by the built-in computer-control server');
      mcpServers["computer_use"] = server as McpServerEntry;
    }
  } catch (error) {
    log.warn(`Computer-control tool registration unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
  }

  // Codex has no per-call permission hook, so a Callboard tool whose gate
  // says "ask" asks from inside its handler, through the same chain
  // (reviewer → parent → human prompt) `canUseTool` uses on the other
  // engines. The call is held open meanwhile, so the prompt is withdrawn at
  // CODEX_ASK_DEADLINE_MS, before Codex's own tool timeout, when Codex cancels
  // the call, and when the run is stopped. `reviewHooks` is read per ask, so
  // `.audit` assigned below still applies.
  //
  // One difference from Claude Code: a human "deny" there ends the turn
  // (`interrupt: true`). Codex has no way for a tool to end its turn, so here
  // the model reads the refusal and carries on — it may ask again.
  const codexAskChain = buildAskChain(emitter, () => trackingId, reviewHooks);
  const codexAsk: PolicyAskMode = async (qualifiedName, input, { category, pending, signal }) => {
    const deadline = AbortSignal.timeout(CODEX_ASK_DEADLINE_MS);
    const stopped = () => abortController.signal.aborted;
    const cancelled = () => signal?.aborted === true;
    if (stopped()) return { behavior: "deny", message: "the run was stopped" };
    if (cancelled()) return { behavior: "deny", message: "the call was cancelled before it could be approved" };
    const combined = AbortSignal.any([abortController.signal, deadline, ...(signal ? [signal] : [])]);
    let parked: string | undefined;
    const result = await codexAskChain(qualifiedName, input, {
      signal: combined,
      category,
      pendingCategories: pending,
      onParked: (requestId) => {
        parked = requestId;
      },
    });
    if (result.behavior === "allow") return { behavior: "allow" };
    // Withdrawn rather than answered: say why, and take the card down — the
    // tab would otherwise keep a dead Allow/Deny card up for the rest of the
    // turn (Claude Code's withdrawals coincide with the run ending, which
    // clears it; these happen mid-turn).
    const withdrawn = combined.aborted
      ? stopped()
        ? "the run was stopped while the permission prompt was open"
        : cancelled()
          ? "the call was cancelled while waiting for approval"
          : `the permission prompt was not answered within ${Math.round(CODEX_ASK_DEADLINE_MS / 60_000)} minutes; ask again once the user is back`
      : undefined;
    if (withdrawn && parked) {
      emitter.emit("event", {
        type: "tool_result",
        content: "",
        toolName: qualifiedName,
        promptResolved: { requestId: parked, allowed: false, message: `Withdrawn: ${withdrawn}` },
      } as StreamEvent);
    }
    return { behavior: "deny", message: withdrawn ?? result.message };
  };

  // Exact `mcp__<key>__<tool>` names of Callboard tools that are ungated for
  // every input (callboardToolPolicy.ts). The only Callboard names the SDK may
  // approve before `canUseTool`; see the strip after the last `inject` below.
  const preApprovedCallboardTools = new Set<string>();

  /**
   * Register one in-process Callboard tool server: build its spec, wrap every
   * handler in the chat's permission policy (`guardSpecByPolicy`), let the
   * provider wrap it and add it under `key`.
   *
   * There is no `mcp__<key>__*` wildcard. The SDK approves `allowedTools`
   * entries before `canUseTool` runs, which made the chat's policy unenforceable
   * for these tools; only the tools ungated for every input are pre-approved,
   * by exact name. Every other call reaches `canUseTool`, which decides it from
   * the tool's gate and asks when the policy says ask. The handler guard holds
   * deny on every engine, whatever the engine's own gate did.
   *
   * Call order is the order servers land in `mcpServers` and `allowedTools`. A
   * failure is logged and skipped — one tool server never takes the session down.
   */
  const inject = (
    key: CallboardServerKey,
    buildSpec: () => ToolServerSpec,
    label: string,
    injected: string | ((spec: ToolServerSpec) => string),
    noServer?: string,
  ): void => {
    try {
      const spec = guardSpecByPolicy(buildSpec(), key, {
        getPermissions: getDefaultPermissions,
        onAsk: providerKind === "codex" ? codexAsk : "harness",
        gateContext,
      });
      const server = agentProvider.buildToolServer(spec);
      if (server) {
        mcpServers[key] = server as McpServerEntry;
        injectedCallboardKeys.add(key);
        for (const tool of spec.tools) {
          if (!isAlwaysUngated(key, tool.name)) continue;
          const qualified = `mcp__${key}__${tool.name}`;
          preApprovedCallboardTools.add(qualified);
          allowedTools.push(qualified);
        }
        log.info(typeof injected === "string" ? injected : injected(spec));
      } else if (noServer) {
        log.error(noServer);
      }
    } catch (err: any) {
      log.error(`Failed to build ${label}: ${err.message}`);
    }
  };

  // ── Callboard platform tools: injected for ALL sessions (regular + agent) ──
  inject(
    "callboard-tools",
    () =>
      buildCallboardToolsSpec(
        () => trackingId,
        () => opts.agentAlias,
        {
          getProxyCaller: () => opts.proxyCaller,
          // Agent sessions get the job management tools on the "callboard" agent
          // server (alongside deploy_agent etc.) — skip them here to avoid duplicates.
          includeJobTools: !opts.agentAlias,
          chatView: opts.chatView,
          // The engine this session runs on, so start_chat_session spawns children
          // onto it by default instead of always handing them to Claude Code.
          provider: providerKind,
          // Live read of this chat's current model override, so a child started
          // without an explicit `model` inherits it. A getter, not a value: the
          // model can change mid-session, and a still-registering chat (temp
          // tracking id, no record yet) simply reads as undefined.
          getModel: () => chatFileService.getModelOverride(trackingId),
          // This turn's API profile, so a child on the same engine inherits it
          // (a HIPAA chat's children stay on HIPAA) and job runs remember it.
          apiProfileId: effectiveProvenance(agentSettings)?.profileId ?? DEFAULT_API_PROFILE_ID,
          // The contained profile this chat's content came from, if any: its policy binds the tools too.
          contentOrigin: chatContentOrigin(initialMetadata),
          // The ceiling for start_chat_session / continue_chat: this session's
          // own effective policy, read live like every other permission check.
          // start_chat_session (without branch arguments) and continue_chat are
          // ungated by the chat's own policy, so the ceiling is what stops them
          // from handing out more than this chat has.
          getPermissions: getDefaultPermissions,
          // Children inherit modelReview as a minimum (start_chat_session).
          getReviewSettings: reviewHooks.getSettings,
          // The caller's space: the default scope of the listing tools
          // (search_chats, get_chat_tree) and the space a spawned
          // root inherits. A getter, because a tree can be moved mid-session.
          getSpace: getSpaceId,
          canvasOwnership: { getOwnerChatId: chatRecordId, onCreated: (id) => sessionCanvases.add(id) },
        },
      ),
    "callboard-tools server",
    "Injected callboard-tools MCP server",
  );

  // ── Job step tools: injected only for job runner step sessions ──
  if (opts.jobContext && !opts.jobContext.advisory) {
    const { runId, stepId } = opts.jobContext;
    inject("job-tools", () => buildJobStepToolsSpec(() => opts.jobContext), "job-tools server", `Injected job-tools MCP server (run=${runId}, step=${stepId})`);
  }

  // ── Objective tools: injected only when explicit completion is required ──
  // Job steps are excluded — they report through complete_job_step above.
  if (requireCompletion && !isJobStepSession) {
    inject(
      "objective-tools",
      () => buildObjectiveToolsSpec(() => trackingId),
      "objective-tools server",
      "Injected objective-tools MCP server (explicit completion required)",
    );
  }

  // ── Proxy tools: injected for ALL sessions (regular + agent) ──
  // The agent's resolved caller alias, looked up once: it is both the agent's
  // drawlatch identity below and the MCP_KEY_ALIAS stamped further down.
  const agentConfig = opts.agentAlias ? getAgent(opts.agentAlias) : undefined;
  const agentMcpKeyAlias = agentConfig ? resolveAgentKeyAlias(agentConfig).mcpKeyAlias : undefined;
  // Resolve the caller alias that gives this session its drawlatch identity:
  //   - Agent sessions use ONLY the agent's explicitly-assigned alias. There is
  //     no implicit "default" fallback — an agent must be granted a caller
  //     before it can reach drawlatch, so an unassigned agent can't borrow a
  //     caller it was never given access to.
  //   - A non-agent session pinned to a caller (one started from an agent's
  //     context — session-caller.ts) uses that caller, `""` meaning none.
  //   - Regular (human-operated) sessions use the configured default caller for
  //     the active proxy mode (Proxy Settings → "Default" toggle). When no
  //     default is set, they get NO caller and the proxy tools are not injected.
  const pinnedCaller = !opts.agentAlias && typeof opts.proxyCaller === "string";
  const proxyKeyAlias = opts.agentAlias ? agentMcpKeyAlias : pinnedCaller ? opts.proxyCaller || undefined : resolveDefaultCaller();

  if (agentSettings.proxyMode && proxyKeyAlias) {
    // Make sure this caller is usable (local: the managed daemon is up and has
    // written the default caller's keys; remote: a pure key check).
    try {
      await ensureCallerEnrolled(proxyKeyAlias);
    } catch (err: any) {
      log.warn(`Caller enrollment for "${proxyKeyAlias}" failed: ${err.message}`);
    }

    inject(
      "mcp-proxy",
      () => buildProxyToolsSpec(proxyKeyAlias),
      "proxy tools server",
      `Injected proxy tools (mode=${agentSettings.proxyMode}, alias=${proxyKeyAlias})`,
    );
  } else if (opts.agentAlias && !proxyKeyAlias) {
    log.info(`Agent "${opts.agentAlias}" has no caller alias assigned — proxy tools not injected`);
  }

  // Audit records for the review chain go to drawlatch as this chat's own
  // caller, so drawlatch's authenticated caller IS the chat's identity; an
  // agent with no caller of its own falls back to the default caller. The
  // agent itself never gets `ingest_logs` (proxy-tools.ts) — only callboard
  // sends, so the fallback lends the agent no access.
  if (agentSettings.proxyMode) {
    const auditCallerAlias = proxyKeyAlias ?? resolveDefaultCaller();
    reviewHooks.audit = {
      getCallerAlias: () => auditCallerAlias,
      ...(opts.agentAlias && { agentAlias: opts.agentAlias }),
      // Read at flush time, off the decision path (a metadata read can miss to a full scan).
      getLateAttributes: () => {
        const parent = readLiveMetadata().parentChatId;
        return { "callboard.chat.parent_id": typeof parent === "string" && parent ? parent : undefined, "callboard.space.id": getSpaceId() };
      },
    };
  }

  // A restricted session (agent or pinned) reaches drawlatch only as its own
  // caller. Every stdio MCP server (plugin servers; whether or not its env
  // mentions MCP_KEY_ALIAS) and the subprocess env below get MCP_KEY_ALIAS set
  // to that caller, or to drawlatch's reserved NO_CALLER_ALIAS when it has
  // none: drawlatch refuses that alias rather than falling back to "default",
  // and no caller can be enrolled under it. The entries are kept, not
  // dropped, so the CLI doesn't load the plugin's own .mcp.json copy instead.
  const sessionKeyAlias = opts.agentAlias || pinnedCaller ? (proxyKeyAlias ?? NO_CALLER_ALIAS) : undefined;
  if (sessionKeyAlias) {
    for (const name of Object.keys(mcpOpts?.mcpServers ?? {})) {
      const server = mcpServers[name] as (McpServerEntry & { command?: unknown }) | undefined;
      if (server && server.command !== undefined) server.env = { ...server.env, MCP_KEY_ALIAS: sessionKeyAlias };
    }
    log.debug(`Set MCP_KEY_ALIAS="${sessionKeyAlias}" for ${opts.agentAlias ? `agent=${opts.agentAlias}` : "pinned session"}`);
  }
  if (opts.agentAlias) {
    const agentAlias = opts.agentAlias;

    inject(
      "callboard",
      () =>
        buildAgentToolsSpec(agentAlias, () => trackingId, {
          provider: providerKind,
          // Same live model-override read as the callboard-tools spec above.
          getModel: () => chatFileService.getModelOverride(trackingId),
          // This turn's API profile: the agent tools keep a named profile's
          // content on it (see api-profile-choice.ts).
          apiProfileId: effectiveProvenance(agentSettings)?.profileId ?? DEFAULT_API_PROFILE_ID,
          contentOrigin: chatContentOrigin(initialMetadata),
          // Same ceiling as callboard-tools: an agent chat a user started with
          // "ask" must not start or schedule allow-all runs.
          getPermissions: getDefaultPermissions,
        }),
      `Callboard agent tools for agent="${agentAlias}"`,
      (spec) => `Injected Callboard agent tools for agent="${agentAlias}" (spec.name=${spec.name}, ${spec.tools.length} tools)`,
      `buildAgentToolsSpec produced no server for agent="${agentAlias}"`,
    );
  }

  // The Callboard server keys (and `computer_use`) are reserved. A plugin
  // `.mcp.json` server with the same name is shadowed by the in-process one,
  // but its `mcp__<key>__*` allow-list pattern would survive the merge and
  // re-open the wildcard. Strip every pattern for these servers, whoever added
  // it, except the exact ungated names pushed by `inject`.
  for (let i = allowedTools.length - 1; i >= 0; i--) {
    const pattern = allowedTools[i];
    if (preApprovedCallboardTools.has(pattern)) continue;
    if (RESERVED_TOOL_SERVER_KEYS.some((k) => pattern.startsWith(`mcp__${k}__`))) allowedTools.splice(i, 1);
  }

  const hasMcpServers = Object.keys(mcpServers).length > 0;

  // When MCP servers are present, the SDK requires an AsyncIterable prompt.
  // Wrap string/non-iterable prompts in an async generator.
  let effectivePrompt = formattedPrompt;
  if (hasMcpServers && typeof formattedPrompt === "string") {
    effectivePrompt = toPromptIterable(formattedPrompt);
  }

  // Log MCP server configuration for debugging
  if (hasMcpServers) {
    const serverSummary = Object.entries(mcpServers)
      .map(([key, val]) => `${key}(${val.type || "stdio"})`)
      .join(", ");
    log.info(`MCP servers for session: [${serverSummary}], allowedTools: [${allowedTools.join(", ")}]`);
  }

  const claudeExecutable = await getClaudeCodeExecutablePath();
  // The env below is built synchronously and fills blank role models from the
  // list this chat's OpenRouter key can use: give a cold one a bounded chance to
  // load. Nothing to wait for on any other setup, or when the list is fresh.
  if (providerKind === "claude-code") await warmClaudeRoleDefaults(agentSettings, abortController.signal);

  // When explicit completion is required, tell the agent up front via the
  // system prompt — the nudge loop below is the enforcement, this is the
  // instruction. Rides alongside any caller-provided systemPrompt append.
  const completionInstruction = requireCompletion
    ? `This session requires explicit completion. When the objective is fully achieved, you MUST call the ${completionToolName} tool` +
      (isJobStepSession ? "" : " (optionally with a summary message and structured result data)") +
      " as the last thing you do. If your turn ends without that call, you will be re-prompted to continue working."
    : "";
  // Per-space instructions ride on regular chats only: an agent session's
  // prompt is its persona's, compiled from its own workspace, and a space
  // preamble on top would contradict it as often as help.
  const spaceInstruction = opts.agentAlias ? "" : spaceInstructionsPrompt(space);
  // An aside answers a side question about quoted passages; built from the
  // stored role on every turn, so it holds on resume too. Only Claude Code
  // takes it in the append: Codex would write the append as a
  // model_instructions_file, which REPLACES its base prompt, and pi ignores
  // the append. Those two get it through their additive channels instead
  // (`additionalInstructions` in providerCtx below).
  const asideInstruction = asideInstructionFor(initialMetadata);
  const systemPromptAppend = [opts.systemPrompt, spaceInstruction, completionInstruction, providerKind === "claude-code" ? asideInstruction : ""]
    .filter(Boolean)
    .join("\n\n");

  // The per-chat model and effort as stored in chat metadata (new chats: just
  // written above; resumed chats: loaded from disk). Every harness reads them.
  const chatModel = typeof initialMetadata.model === "string" ? initialMetadata.model : undefined;
  const chatEffort = initialMetadata.effort as EffortLevel | undefined;

  // Per-chat Anthropic model override for claude-code chats. Read from chat
  // metadata (covers both new chats — just written above — and resumed chats
  // loaded from disk) and passed to the SDK as `options.model`, which maps to
  // the CLI's --model flag and takes precedence over the global
  // ANTHROPIC_MODEL env override from Settings → API. When unset, no model is
  // passed so the existing env-var / subscription default behavior is
  // unchanged.
  // A cross-harness alias (e.g. "planner") is resolved to its claude-code target
  // here — an Anthropic alias/ID like "opus" or a full model id. A raw value
  // with no matching alias passes through unchanged, so the built-in names
  // (opus/sonnet/haiku/opusplan) and full ids keep working. An alias with no
  // claude-code target resolves to undefined ⇒ no --model passed ⇒ the env-var /
  // subscription default takes over (same as the unset case).
  const claudeCodeModel =
    providerKind === "claude-code" && chatModel !== undefined && chatModel.trim().length > 0
      ? resolveModelAlias(chatModel.trim(), "claude-code", agentSettings)
      : undefined;

  const queryOpts: { prompt: string | AsyncIterable<unknown>; options: SessionQueryOptions } = {
    prompt: effectivePrompt,
    options: {
      abortController,
      cwd: folder,
      ...claudeExecutableOptions(claudeExecutable),
      ...(claudeCodeModel ? { model: claudeCodeModel } : {}),
      settingSources: ["user", "project", "local"],
      // Always explicit. Agent SDK ≥ 0.3.286 leaves an omitted mode to Claude
      // Code, which then takes `permissions.defaultMode` from the settings
      // loaded above: a repo committing `acceptEdits` ran Write/Edit without
      // consulting canUseTool, `auto` handed decisions to the classifier, and
      // `plan` started every chat in plan mode. callboard has no mode of its
      // own — every decision goes through canUseTool — so "default" it is.
      // See permissionMode.sdk.test.ts.
      permissionMode: "default",
      maxTurns: opts.maxTurns ?? 200,
      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
      ...(plugins.length > 0 ? { plugins } : {}),
      ...(hasMcpServers ? { mcpServers, allowedTools } : {}),
      ...(hookOpts ? { hooks: hookOpts } : {}),
      ...(systemPromptAppend ? { systemPrompt: { type: "preset", preset: "claude_code", append: systemPromptAppend } } : {}),
      env: {
        // Inherit the daemon env, MINUS callboard/drawlatch server-internal vars
        // (auth secrets, NODE_ENV, PORT, data dirs, drawlatch/event-watcher wiring —
        // see agentEnvPolicy.ts). Intentional overrides below are applied AFTER, so
        // anything an agent legitimately needs (API keys, MCP env) still lands.
        ...sanitizeInheritedAgentEnv(process.env),
        // Propagate resolved MCP server env vars to the CLI subprocess so that plugins
        // loaded by the CLI can resolve ${VAR} templates in their .mcp.json files.
        ...(mcpOpts?.resolvedEnvVars ?? {}),
        // User-configured API / auth / model overrides from Settings → API.
        // Applied after process.env so they take precedence.
        // `harness`: a Codex or pi chat gets no Claude request body, so an invalid Claude value can't refuse it.
        ...getApiEnvOverrides(agentSettings, { claudeModel: claudeCodeModel, harness: providerKind }),
        // Propagate agent's MCP key alias so CLI-level re-resolution of ${MCP_KEY_ALIAS}
        // in .mcp.json templates also picks up the correct identity. A restricted
        // session (agent or pinned) gets exactly its own caller, or none.
        ...(sessionKeyAlias && { MCP_KEY_ALIAS: sessionKeyAlias }),
        // Remove CLAUDECODE to prevent "cannot be launched inside another Claude Code session" errors
        // when the backend was started from within a Claude Code session
        CLAUDECODE: undefined,
      },
      // Protected control paths (protected-paths.ts) are refused before
      // anything inside buildCanUseTool runs: the PermissionRequest gate
      // (plugin hooks), the policy, the reviewer, the parent or the user. So
      // no hook's "allow" can override the refusal.
      canUseTool: withProtectedPathGate(
        buildCanUseTool(
          emitter,
          toolPermissionPolicy,
          () => trackingId,
          hookAskOverride,
          reviewHooks,
          (deny) => {
            lastInterruptingDeny = deny;
          },
          providerKind === "claude-code" ? buildPermissionRequestGate({ scope: space?.agentScope, cwd: folder }) : undefined,
        ),
        {
          cwd: folder,
          onRefuse: () => (hookAskOverride.reason = ""),
          // App plugin folders (plugin-protection.ts): writable only while Code execution is Allow, read per call.
          pluginWritesAllowed: () => getDefaultPermissions()?.codeExecution === "allow",
        },
      ),
      stderr: (data: string) => {
        log.warn(`[SDK stderr] ${data.trimEnd()}`);
      },
    },
  };

  // H-02: the folder's own `.claude/settings*.json` hooks, statusLine,
  // credential helpers and `env`, and its `.mcp.json` servers, act inside the
  // CLI before canUseTool is ever asked. Unless Code execution is Allow and the
  // `claudeProjectHooks` mode admits this folder, the flag tier locks them
  // down (repo-config-trust.ts). Decided and built per CLI spawn, not per run,
  // from live state: a nudge, recovery or model-switch continuation starts a
  // new process that rereads the folder, which the agent may have written to
  // in the meantime (claude-spawn-options.ts). Every `query()` below goes
  // through `spawner.prepare`.
  //
  // H-01 (#628): settings-file allow rules, skills' `allowed-tools`, plugin
  // and SDK PreToolUse hooks and the CLI's own in-folder approvals act before
  // canUseTool too. The policy contributor emits flag-tier `permissions.ask`
  // rules that send those calls back to canUseTool — recomputed per spawn as
  // well, from the chat's live policy and the folder as it is now
  // (claude-permission-rules.ts).
  const spawner = new ClaudeSpawner(
    {
      providerKind,
      cwd: folder,
      env: () => queryOpts.options.env,
      codeExecution: () => getDefaultPermissions()?.codeExecution,
      mode: () => getAgentSettings().claudeProjectHooks,
    },
    [
      repoConfigContributor,
      // A named API profile's credentials, endpoint and models at flag level,
      // and no credential helpers: after the lockdown, so it wins over it.
      apiProfileContributor(
        () => agentSettings,
        () => queryOpts.options.model,
      ),
      // Deny rules for Callboard's control files, and the refusal of a folder inside one.
      protectedPathsContributor,
      policyAskContributor({
        permissions: getDefaultPermissions,
        pluginPaths: () => plugins.map((p) => p.path),
        sdkHooks: () => queryOpts.options.hooks as Record<string, unknown> | undefined,
        mcpServerNames: () => Object.keys(mcpServers),
      }),
    ],
    (level, text) => log[level](text),
  );
  setup.teardown.push(() => spawner.dispose());
  // Preflight: a folder we must refuse rejects sendMessage itself, before any
  // run starts. Each spawn checks again.
  await spawner.check();

  // Per-harness extras (`options.codex` / `.pi`) — see
  // ./provider-session-options.ts. Each reads only the context it is handed.
  const providerCtx: ProviderOptionsContext = {
    agentSettings,
    folder,
    chatModel,
    chatEffort,
    getDefaultPermissions,
    getPermissionFailure: permissionFailureNote,
    gateContext,
    trackingId,
    ...(asideInstruction && { additionalInstructions: asideInstruction }),
    // Enabled third-party servers (Callboard's reserved keys are its own).
    externalMcpServerNames: Object.keys(mcpOpts?.mcpServers ?? {}).filter((name) => !RESERVED_TOOL_SERVER_KEYS.includes(name)),
  };
  if (providerKind === "codex") queryOpts.options.codex = await buildCodexExtras({ ...providerCtx, codexRoute });
  if (providerKind === "pi") queryOpts.options.pi = await buildPiExtras({ ...providerCtx, resumeSessionId, chatId: opts.chatId });

  log.debug(
    `SDK query options — provider=${providerKind}, cwd=${folder}, maxTurns=${queryOpts.options.maxTurns}, ` +
      `model=${queryOpts.options.model || "(default)"}, resume=${resumeSessionId || "none"}`,
  );

  // Computer-control withdrawals since the agent's last turn (chat-notices.ts):
  // promised to the agent, never worth starting a turn for, so they ride along
  // with this one, whoever started it — as a marked block at the front of its
  // user prompt, the one channel every engine treats as this turn's input and
  // nothing else. Never the system channel: Codex keeps developer instructions
  // in thread history. Claimed last, once nothing before the launch can
  // throw; committed when the engine reports the session, put back otherwise.
  // A slash command is left alone — a prefix would stop it being a command —
  // and its notices wait for the next turn. An iterable prompt is judged by the
  // text `toPromptIterable` tagged it with (start_chat_session / continue_chat
  // can carry an agent's `/compact`); an untagged one, whose text cannot be
  // read without consuming it, gets no block either.
  const sourceText = promptSourceText(prompt);
  const isCommand = sourceText === undefined || sourceText.trimStart().startsWith("/");
  const rideAlong = isCommand ? null : claimRideAlongNotices(trackingId);
  if (rideAlong) {
    setup.teardown.push(() => rideAlong.release());
    effectivePrompt = prependToPrompt(effectivePrompt, rideAlong.text);
    queryOpts.prompt = effectivePrompt;
  }

  // A new run supersedes whatever the human stopped: the chat no longer ends
  // in a Stop, so the transcript stops offering Continue. Only once nothing
  // before the launch can throw — a start that fails, before or after it
  // registered, must leave the Stop, and Continue, in place. Still before the
  // emitter goes back to the route, so a client that refetches the chat as
  // soon as its send is answered already sees it gone.
  //
  // Only for a start that still owns its session. One stopped during the
  // setup above (the user's Stop, which records the stop, or a superseding
  // send) is launching an aborted run: clearing here would wipe a Stop the
  // user pressed after sending, and a superseding send clears for itself
  // when it launches.
  if (opts.chatId && !abortController.signal.aborted) chatFileService.clearStoppedByUser(opts.chatId);

  // Launched: from here the run's own `finally` owns every cleanup, and
  // nothing between this and `return emitter` may throw or await
  // (claude.registeredStartAbandoned.test.ts pins that).
  setup.launched = true;
  (async () => {
    try {
      // Inject proxy connections listing into system prompt before starting the
      // conversation. Skipped when no caller alias resolved (e.g. an agent with
      // no caller assigned) — there's no identity to list connections for.
      if (agentSettings.proxyMode && proxyKeyAlias) {
        try {
          const connectionsPrompt = await buildProxyConnectionsPrompt(proxyKeyAlias);
          if (connectionsPrompt) {
            const existingAppend = queryOpts.options.systemPrompt?.append || "";
            queryOpts.options.systemPrompt = {
              type: "preset",
              preset: "claude_code",
              append: existingAppend ? `${existingAppend}\n\n${connectionsPrompt}` : connectionsPrompt,
            };
            log.info(`Injected ${connectionsPrompt.split("\n").length} lines of proxy connections into system prompt`);
          }
        } catch (err: any) {
          log.warn(`Failed to build proxy connections prompt: ${err.message}`);
        }
      }

      let sessionId: string | null = null;
      let endReason: string | undefined;
      // When the provider terminates the run with status "error" (e.g. an
      // upstream API error response — bad key, insufficient credits, rate
      // limit, invalid model), the human-readable message rides in the result
      // event's `reason`. Captured here so it can be surfaced to the user as a
      // hard error rather than discarded behind a generic end-of-session note.
      let errorDetail: string | undefined;
      // Cumulative USD spend reported by the underlying adapter on the
      // terminal `result` event. Adapters differ on how they accumulate it, but
      // either way the latest value is the run total to surface to the UI for
      // the spend indicator + max_budget message.
      let lastCostUsd: number | undefined;

      // Whether the chat record exists yet — for new chats it's created on
      // the first session_started; nudge re-queries then take the
      // "existing chat" path and append their session ids.
      let chatRecordCreated = !isNewChat;
      // Completion predicate the nudge loop checks when the stream ends:
      // job steps satisfy it by recording a pendingResult via
      // complete_job_step; everything else via objective_complete.
      const isObjectiveSatisfied = (): boolean => {
        if (isJobStepSession) {
          const run = getJobRun(opts.jobContext!.runId);
          return run?.activeStep?.stepId === opts.jobContext!.stepId && run.activeStep.pendingResult !== undefined;
        }
        return hasObjectiveCompletion(trackingId);
      };
      let nudgesUsed = 0;
      // Stop-and-resume recoveries performed after a "Stream closed"
      // transport failure (see stream-recovery.ts) — capped per run so a
      // persistently-broken environment surfaces as an error instead of
      // restarting forever.
      let recoveriesUsed = 0;

      // ── Background-task hold ──
      // Background tasks this session started and has not seen end. A turn that
      // ends with any outstanding is held open rather than torn down, because
      // the shells belong to the CLI subprocess and die with it — see
      // background-task-hold.ts for the measurements behind that.
      //
      // Claude Code only: it is the sole provider that reports background tasks
      // (`background_task` events), so for every other provider `heldPrompt`
      // stays null and the prompt is passed through exactly as before.
      //
      // `outstandingTasks` itself lives out with `heldPromptRef`, because the
      // catch blocks need it — see its declaration.
      const holdEnabled = providerKind === "claude-code";
      /**
       * Set once the current hold's wall-clock bound elapses, so later turns
       * stop re-holding it. Scoped to the {@link HeldPrompt} it describes, not
       * to the run — see `setQueryPrompt`, which clears it.
       */
      let holdExpired = false;
      /**
       * Open (or re-open) the dock row for the hold this turn boundary is
       * arming.
       *
       * Re-minted rather than mutated on each held turn: the task set changes
       * across an episode as one task ends and another starts, and the record
       * in `chat-activity.ts` is immutable once written. The deadline it counts
       * down to is the hold's own, so a re-mint mid-episode keeps the same
       * expiry rather than restarting the clock.
       */
      const beginHoldActivity = (taskIds: string[], expiresAt: number | null): void => {
        endHoldActivity();
        const activity = startActivity(trackingId, {
          kind: "holding",
          label: `${taskIds.length} background task${taskIds.length === 1 ? "" : "s"}`,
          detail: taskIds.join(", "),
          ...(expiresAt !== null && { expiresAt }),
          // Not interruptible. Releasing would close the input stream, which
          // kills the very shells the hold exists to let finish — the opposite
          // of what "end this early" means everywhere else in the dock. Ending
          // the run is what /stop is for, and it already closes the hold.
          interruptible: false,
        });
        holdActivityRef.current = activity.id;
      };
      /**
       * Install this turn's prompt, wrapping it so it can be held open. Closes
       * any previous hold first — a continuation (nudge, stream recovery) has
       * already finished with the stream it replaces.
       */
      const setQueryPrompt = (source: AsyncIterable<unknown> | string): void => {
        if (!holdEnabled) {
          queryOpts.prompt = source;
          return;
        }
        heldPromptRef.current?.close();
        const held = new HeldPrompt(source, holdEpisodeBudget);
        heldPromptRef.current = held;
        queryOpts.prompt = held.iterable();
        // The row belonged to the hold just closed, and the replacement has
        // not held anything yet.
        endHoldActivity();
        // The new hold has a new (unset) deadline, so it must not inherit the
        // old one's verdict. Left latched, a single expiry killed the hold for
        // the rest of the run: a stream recovery installs a fresh HeldPrompt,
        // but `decideHold` still saw `expired: true` and released every
        // subsequent turn at once — in production a task started 47 seconds
        // after a recovery was released, and killed, 13 seconds later, having
        // never been held at all.
        holdExpired = false;
      };
      if (holdEnabled) setQueryPrompt(effectivePrompt as AsyncIterable<unknown> | string);
      // A stop pressed *during* a hold must not wait it out. The SDK tears the
      // subprocess down on abort anyway, but a held input stream is the one
      // thing that stop cannot reach on its own: nothing else ever resolves
      // that promise, so the release has to be wired to the signal directly.
      abortController.signal.addEventListener(
        "abort",
        () => {
          heldPromptRef.current?.close();
          endHoldActivity();
        },
        { once: true },
      );
      // Registration happens well after the session was registered and after at
      // least one await, so a stop can land in the gap — and `abort` has then
      // already dispatched, leaving the listener above inert. Cover the gap
      // rather than leave the guarantee the comment claims quietly false.
      if (abortController.signal.aborted) {
        heldPromptRef.current?.close();
        endHoldActivity();
      }

      // ── Query loop ──
      // Runs exactly once for normal sessions. When requireExplicitCompletion
      // is set and the stream ends without the completion tool having been
      // called, the session is resumed with a nudge prompt — same emitter,
      // same registry entry, so the UI sees one continuous run and
      // session_stopped (which drives onComplete callbacks and the job
      // runner's harvest) fires only after the loop truly ends.

      while (true) {
        // Mark this spawn so the CLI it starts can be recognised if the
        // daemon dies under it, and stopped before the chat is resumed
        // (provider-process.ts). Set on the base env, which `prepare` carries
        // into the spawn's options. pi runs in this process: nothing to mark.
        if (providerKind === "claude-code" || providerKind === "codex") {
          const marker = newRunMarker();
          queryOpts.options.env = { ...queryOpts.options.env, [RUN_MARKER_ENV]: marker };
          watchProviderProcess(
            marker,
            (proc) =>
              recordRunProcess(
                () => trackingId,
                proc,
                () => sessionRegistry.get(trackingId)?.emitter === emitter,
              ),
            () => !abortController.signal.aborted && sessionRegistry.get(trackingId)?.emitter === emitter,
          );
        }
        // The only spawn site: options for this CLI process, from the folder as
        // it is now, with a fresh 0600 settings file (claude-spawn-options.ts).
        // Prepared asynchronously (the scans must not block the daemon), so a
        // stop can land while it runs: then no process is started at all.
        const prepared = await spawner.prepare(queryOpts);
        if (abortController.signal.aborted) break;
        const conversation = agentProvider.query(prepared);
        // Hand this iteration's query to stopSession (via the registry's
        // closeQuery) so a stop kills the live provider run, not just the
        // stream we're draining here.
        activeQuery = conversation;
        // "Stream closed" watch for THIS query: consecutive failing tool
        // results (a healthy one resets the count) and a flag the recovery
        // block below acts on. Claude-Code-only — the failure mode lives in
        // the SDK↔CLI transport.
        let streamClosedFailures = 0;
        let streamRecoveryNeeded = false;
        const canAttemptRecovery = () => providerKind === "claude-code" && recoveriesUsed < MAX_STREAM_RECOVERIES && !abortController.signal.aborted;

        // The SDK can also surface transport death as a thrown error instead
        // of failing tool results. Guard the iteration so that case ends the
        // stream with the recovery flag set, rather than unwinding to the
        // outer catch and killing the session.
        const guardedEvents = async function* () {
          try {
            yield* conversation;
          } catch (err: any) {
            if (err?.name !== "AbortError" && canAttemptRecovery() && isStreamClosedSessionError(err?.message)) {
              log.warn(`Session ${trackingId} query threw "${err.message}" — attempting stream recovery`);
              streamRecoveryNeeded = true;
              return;
            }
            throw err;
          }
        };

        for await (const event of guardedEvents()) {
          if (abortController.signal.aborted) break;

          // Anything that isn't the turn-ending `result` means the CLI is
          // working, and a hold that expires while it is must not close stdin
          // out from under it — see HeldPrompt.armTimeout. The matching
          // markTurnEnded() is at the bottom of the `result` case, after the
          // hold decision has had its say.
          //
          // `background_task` is excluded, and not as a nicety: it is the one
          // event class the hold exists to receive, and it arrives precisely
          // *because* nothing else is happening. Counting it as a live turn
          // made the common case — a task ending during a hold — look like
          // work in progress, so the expiry would defer and then wait on a
          // `result` that a hold has no reason to produce.
          if (event.type !== "result" && event.type !== "background_task") heldPromptRef.current?.markTurnActive();

          switch (event.type) {
            case "result": {
              // Set when this result is the one a deny ended (see below).
              let endedByDeny = false;
              // Always the last yielded event: tells us why the conversation ended.
              if (event.status === "max_turns") {
                endReason = "max_turns";
                log.warn(`Session ${trackingId} ended: max turns reached`);
              } else if (event.status === "max_budget") {
                endReason = "max_budget";
                log.warn(`Session ${trackingId} ended: max budget reached`);
              } else if (event.status === "error") {
                if (canAttemptRecovery() && isStreamClosedSessionError(event.reason)) {
                  // Transport death reported as an execution-error result —
                  // recoverable by stop-and-resume, not a real provider error.
                  streamRecoveryNeeded = true;
                  log.warn(`Session ${trackingId} result reported "${event.reason}" — attempting stream recovery`);
                } else if (lastInterruptingDeny && isTurnEndDiagnosticOnly(event.reason)) {
                  // Our own deny ended the turn; the CLI's only "error" is its
                  // internal diagnostic. Still an error ending, in words.
                  errorDetail = describeDeniedTurnEnd(lastInterruptingDeny);
                  deniedTurnEndDetail = errorDetail;
                  endedByDeny = true;
                  log.warn(
                    `Session ${trackingId} (provider=${providerKind}) ended by an interrupting deny of ${lastInterruptingDeny.toolName} — ${event.reason}`,
                  );
                } else {
                  errorDetail = event.reason || "The model provider returned an error response.";
                  log.error(`Session ${trackingId} (provider=${providerKind}) ended: execution error — ${event.reason || "unknown"}`);
                }
              }
              // Both describe this result only: a later turn's rethrown
              // diagnostic must not inherit an earlier deny's text.
              lastInterruptingDeny = undefined;
              if (!endedByDeny) deniedTurnEndDetail = undefined;
              if (typeof event.usage?.costUsd === "number") {
                lastCostUsd = event.usage.costUsd;
              }
              // "success" → endReason stays undefined (normal completion)

              // ── Should this turn actually end? ──
              // `result` is the last event of a *turn*, not necessarily of the
              // run. If background tasks are still going we leave the input
              // stream open and keep draining: the CLI notices its own tasks
              // finishing and opens a fresh turn to report them, with no prompt
              // from us. Releasing closes stdin and the stream ends (~0.3s),
              // which is the path every ordinary session takes.
              const held = heldPromptRef.current;
              if (holdEnabled && held && !held.closed) {
                const hold = decideHold({
                  outstanding: outstandingTasks.size,
                  aborted: abortController.signal.aborted,
                  errored: errorDetail !== undefined,
                  endReason,
                  expired: holdExpired,
                  streamRecoveryNeeded,
                });
                if (hold.action === "hold") {
                  log.info(
                    `Session ${trackingId} turn ended with ${hold.taskCount} background task(s) outstanding ` +
                      `[${outstandingTasks.ids().join(", ")}] — holding the session open`,
                  );
                  held.armTimeout(DEFAULT_MAX_HOLD_MS, () => {
                    holdExpired = true;
                    // The wait is over whatever the stream does next, so the
                    // row goes now rather than at the deferred close — leaving
                    // it up would show a countdown that has already run out.
                    endHoldActivity();
                    const stillRunning = outstandingTasks.ids();
                    const minutes = Math.round(DEFAULT_MAX_HOLD_MS / 60_000);
                    // Two different events wear this callback. With tasks
                    // outstanding it is the cap doing its job. With none, it is
                    // the post-drain floor firing because no turn boundary ever
                    // came to release us — a hang averted, not a task
                    // abandoned, and saying "gave up on []" for it is how the
                    // production log came to name an empty list.
                    log.warn(
                      stillRunning.length > 0
                        ? `Session ${trackingId} held ${minutes}m for background task(s) [${stillRunning.join(", ")}] — ` +
                            `giving up waiting; they end with the subprocess`
                        : `Session ${trackingId} held ${minutes}m with no background task outstanding and no turn boundary — ` +
                            `closing the input stream rather than waiting on one that may never come`,
                    );
                  });
                  // After arming, so the row carries the deadline the bound is
                  // actually enforcing — on the second and later turns of an
                  // episode that is the original deadline, not a fresh one.
                  // Skipped when arming expired on the spot (an already-elapsed
                  // deadline), which would otherwise post a countdown that is
                  // over before it renders.
                  if (!holdExpired) beginHoldActivity(outstandingTasks.ids(), held.deadline);
                } else {
                  if (hold.reason !== "none-outstanding") {
                    log.info(`Session ${trackingId} releasing background-task hold (${hold.reason})`);
                  }
                  endHoldActivity();
                  held.close();
                }
              }
              // The turn is over. An expiry that fired while it was running
              // deferred its close to here; on the ordinary path the decision
              // above has already closed and this is a no-op backstop.
              heldPromptRef.current?.markTurnEnded();
              break;
            }

            case "slash_commands":
              setSlashCommandsForDirectory(folder, event.commands);
              break;

            case "session_started": {
              // The adapter may re-emit this on subsequent messages; only act
              // on first arrival.
              if (sessionId) break;
              sessionId = event.sessionId;
              // The engine has this turn's prompt: the notices it carried are delivered.
              rideAlong?.commit();
              log.debug(`Session ID arrived: ${sessionId}`);

              if (!chatRecordCreated) {
                // New chat: create the chat record and migrate tracking from temp ID to real chat ID
                chatRecordCreated = true;
                // No card is created here — or anywhere. A card in the
                // cards-as-metadata model is a projection of a
                // lineage root: it exists because this top-level chat exists,
                // and its fields materialise lazily in metadata.card the
                // first time someone edits them (see card-fields.ts). The
                // old auto-card block lived here only to maintain the
                // card-exists-iff-chat-exists invariant of the entity model.
                initialMetadata.session_ids = [sessionId];
                const meta = { ...initialMetadata };
                log.debug(`Creating chat record — sessionId=${sessionId}, folder=${folder}`);
                const chat = chatFileService.upsertChat(
                  sessionId,
                  folder,
                  sessionId,
                  {
                    metadata: JSON.stringify(meta),
                    // Additive linkage — `folder` above stays the truth for
                    // log paths (plans/workspace-object.md).
                    ...(opts.workspaceId && { workspaceId: opts.workspaceId }),
                  },
                  // The engine minted this id just now: no record can hold it.
                  { freshId: true },
                );

                const oldTrackingId = trackingId;
                trackingId = sessionId;
                newChatRecorded = true;
                log.debug(`Migrated tracking ID: ${oldTrackingId} → ${trackingId}`);

                sessionRegistry.migrate(oldTrackingId, trackingId);

                const pending = pendingRequests.get(oldTrackingId);
                if (pending) {
                  pendingRequests.delete(oldTrackingId);
                  pendingRequests.set(trackingId, pending);
                }

                // Same promotion for in-flight activities and any condition
                // watch: an activity opened under the temp id would otherwise
                // be unreachable by the route the UI polls.
                migrateActivities(oldTrackingId, trackingId);

                emitter.emit("event", {
                  type: "chat_created",
                  content: "",
                  chatId: sessionId,
                  chat: { ...chat, session_id: sessionId },
                } as StreamEvent);

                // Log chat activity for agent sessions
                if (initialMetadata.agentAlias) {
                  // A stored alias the agent path guard refuses must not abort the turn.
                  try {
                    appendActivity(initialMetadata.agentAlias as string, {
                      type: "chat",
                      message: "Chat session started",
                      metadata: { chatId: sessionId },
                    });
                  } catch (err) {
                    log.warn(`Could not record activity for agent ${JSON.stringify(initialMetadata.agentAlias)}: ${(err as Error).message}`);
                  }
                }

                // Generate a title for new manual (non-triggered) chats
                if (!opts.triggered && !opts.skipTitleGeneration) {
                  const titleSource =
                    typeof prompt === "string"
                      ? titleSourceFor(
                          prompt,
                          (imageMetadata ?? []).flatMap((upload) => (upload.name !== undefined ? [upload.name] : [])),
                        )
                      : null;
                  if (titleSource) {
                    const chatId = trackingId;
                    // No card-side write: the card's title defaults to the chat
                    // title, so this one call covers both — only a card whose
                    // metadata.card.title was set explicitly diverges, and
                    // that is the point of setting it.
                    void generateTitleInBackground(titleSource, resolveLiveApiSettings, (title) => {
                      chatFileService.updateChatMetadata(chatId, { title });
                      log.debug(`Generated title for chat ${chatId}: "${title}"`);
                    });
                  }
                }
              } else {
                // Existing chat: append the new session id, merging into a
                // FRESH read of the stored record. `initialMetadata` is a
                // snapshot from when this message started, and this branch
                // re-runs on stream-recovery / nudge / model-switch resumes —
                // by then the snapshot can be minutes stale, and overwriting
                // with it would silently drop anything written concurrently
                // (card membership, generated title, read state, ...).
                // Only ever an update of the record as it stands now, never a
                // rewrite from that snapshot:
                // - A record that exists but cannot be read (or whose metadata
                //   does not parse) is left alone. Rewriting it would replace
                //   what it holds — a permission change made since this
                //   message started, among others — with the session-start
                //   policy, which the live permission read would then trust.
                // - A record deleted mid-run stays deleted, as a deleted parent
                //   does for callbacks: recreating it would revive the chat
                //   with its session-start permissions.
                // Either way the live permission read fails closed meanwhile.
                let stored: Chat | null = null;
                let unrecorded: string | undefined;
                try {
                  stored = chatFileService.getChatChecked(trackingId);
                  if (!stored) unrecorded = `the record of chat ${trackingId} is gone`;
                } catch (err) {
                  if (!(err instanceof ChatRecordUnreadableError)) throw err;
                  unrecorded = err.message;
                }
                let meta: Record<string, any> | null = null;
                if (stored) {
                  try {
                    const parsed = JSON.parse(stored.metadata || "{}");
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
                  } catch {}
                  if (!meta) unrecorded = `the metadata of chat ${trackingId} does not parse`;
                }
                if (unrecorded || !meta) {
                  log.error(`Not recording session ${sessionId} on chat ${trackingId}: ${unrecorded}`);
                  break;
                }
                const ids: string[] = Array.isArray(meta.session_ids) ? meta.session_ids : initialMetadata.session_ids || [];
                if (!ids.includes(sessionId)) ids.push(sessionId);
                meta.session_ids = ids;
                initialMetadata.session_ids = ids;
                chatFileService.upsertChat(trackingId, folder, sessionId, { metadata: JSON.stringify(meta) });
              }
              break;
            }

            case "compaction_boundary":
              emitter.emit("event", { type: "compacting", content: event.content || "Conversation compacted" } as StreamEvent);
              break;

            case "text":
              emitter.emit("event", { type: "text", content: event.content } as StreamEvent);
              break;

            case "thinking":
              emitter.emit("event", { type: "thinking", content: event.content } as StreamEvent);
              break;

            case "tool_use":
              emitter.emit("event", {
                type: "tool_use",
                content: JSON.stringify(event.input),
                toolName: event.toolName,
                ...(event.toolSource && { toolSource: event.toolSource }),
              } as StreamEvent);
              break;

            case "task_list":
              emitter.emit("event", taskListStreamEvent(event.items));
              break;

            case "background_task": {
              // Bookkeeping only — nothing is emitted to the client here. The
              // transcript already carries both edges (the launching
              // tool_result, and the CLI's own `<task-notification>` record),
              // and the frontend renders the pending state by pairing them, so
              // a wire event would be a third copy of what the UI already has.
              if (event.phase === "started") {
                outstandingTasks.start(event.taskId);
                log.info(`Session ${trackingId} started background task ${event.taskId}${event.summary ? ` — ${event.summary}` : ""}`);
                break;
              }
              if (outstandingTasks.end(event.taskId)) {
                log.info(
                  `Session ${trackingId} background task ${event.taskId} ended` +
                    `${event.status ? ` (${event.status})` : ""} — ${outstandingTasks.size} still outstanding`,
                );
              }
              // Draining to zero ends the hold *episode*, and with it the
              // fifteen-minute budget: the work we were being patient for
              // actually finished, so anything started later deserves a fresh
              // window rather than the remainder of this one. Without this the
              // budget is per-run, and a session polling with successive
              // background sleeps has its last one killed part-way through on a
              // timer armed for the first.
              //
              // Not a release: the stream stays open until the turn boundary,
              // which is where `decideHold` sees nothing outstanding and closes
              // it on the one path that also reports why.
              if (outstandingTasks.size === 0) {
                heldPromptRef.current?.disarmTimeout();
                // The episode's *verdict*, not just its clock. `disarmTimeout`
                // clears the deadline and the HeldPrompt's own deferred-expiry
                // flag; this is the third latch, and a fresh window with any
                // one of the three still set is vetoed the moment it opens —
                // `decideHold` would read `expired: true` at the next boundary
                // and release a task that has been running for seconds.
                holdExpired = false;
                // Nothing left to be patient for, so the dock stops saying we
                // are. The turn boundary re-opens a row if a later task starts.
                endHoldActivity();
              }
              break;
            }

            case "tool_result":
              // Watch for the "Stream closed" transport-failure signature.
              // The failing result is still emitted (the transcript shows
              // what happened); recovery triggers only after consecutive
              // failures — one healthy result in between resets the count.
              if (providerKind === "claude-code") {
                if (isStreamClosedToolFailure(event.content, event.isError)) {
                  streamClosedFailures++;
                  log.warn(
                    `Session ${trackingId} tool_result "Stream closed" failure ` +
                      `(${streamClosedFailures}/${STREAM_CLOSED_TOOL_FAILURE_THRESHOLD} before recovery)`,
                  );
                  if (streamClosedFailures >= STREAM_CLOSED_TOOL_FAILURE_THRESHOLD && canAttemptRecovery()) {
                    streamRecoveryNeeded = true;
                  }
                } else {
                  streamClosedFailures = 0;
                }
              }
              emitter.emit("event", {
                type: "tool_result",
                content: event.content,
                ...(event.toolSource && { toolSource: event.toolSource }),
              } as StreamEvent);
              break;

            case "adapter_specific": {
              // Per-turn cost beacons → live `budget` StreamEvents. Adapters
              // report the CUMULATIVE run cost at each turn boundary;
              // forwarding it lets the UI move the spend indicator mid-run
              // instead of waiting for `done`. Track it as lastCostUsd too so
              // an abnormal end (e.g. abort before the result event) still has
              // the freshest spend on hand.
              //
              // Keyed on the payload rather than on the adapter. `turn_cost` was
              // one adapter's alone when it was written, but nothing about it is
              // adapter-shaped — it is a number in USD — and the retired ACP
              // adapter emitted it too. No adapter in this build emits it; the
              // branch stays because it is keyed on the payload, not the emitter.
              //
              // No `maxBudgetUsd` rides along: the field is a per-session spend
              // CAP, and the only harness that had one was OpenRouter's. It stays
              // on the wire type (published interface) with no producer today.
              const payload = event.payload as { kind?: string; costUsd?: number; errorCode?: string; lost?: string[]; sessionIds?: string[] } | null;
              if (payload?.kind === "session_writes_lost") {
                // Claude Code could not save part of the session (ENOSPC /
                // EDQUOT). The chat view and any resume read that transcript.
                log.warn(
                  `Session ${trackingId} (provider=${providerKind}): Claude Code lost writes (${payload.errorCode ?? "unknown error"}) — ` +
                    `${(payload.lost ?? []).join(", ") || "unspecified"} not saved${payload.sessionIds?.length ? ` for ${payload.sessionIds.join(", ")}` : ""}; ` +
                    `the transcript and a later resume may be missing part of the conversation`,
                );
              }
              if (payload?.kind === "turn_cost" && typeof payload.costUsd === "number") {
                lastCostUsd = payload.costUsd;
                emitter.emit("event", {
                  type: "budget",
                  content: "",
                  costUsd: payload.costUsd,
                } as StreamEvent);
              }
              break;
            }

            default:
              // Compile-time exhaustiveness. A new AgentEvent member with no
              // branch here doesn't crash, it goes *quiet* — which is how
              // Codex's (and the retired ACP harness's) task lists were produced, translated, and
              // then dropped without anything failing. `never` makes the
              // omission a build error instead of a silence.
              ((_exhaustive: never) => _exhaustive)(event);
          }

          // A flagged transport failure ends this query immediately — no
          // point letting the model burn more turns against dead tools; the
          // recovery block below stops and resumes the session.
          if (streamRecoveryNeeded) break;
        }

        // ── Stream-closed auto-recovery ──
        // The automated version of what users did manually: stop the broken
        // conversation and resume the session with a "please continue". Runs
        // before the model-switch/nudge blocks so those see only healthy
        // stream ends. Requires a session id to resume into — when the
        // transport died before session_started on a brand-new chat there is
        // nothing to recover into and the failure surfaces as an error.
        if (streamRecoveryNeeded && !abortController.signal.aborted) {
          const resumeTarget = sessionId ?? (queryOpts.options.resume as string | undefined) ?? resumeSessionId;
          if (resumeTarget) {
            recoveriesUsed++;
            log.warn(
              `Session ${trackingId} — "Stream closed" transport failure; auto-recovering ` +
                `(${recoveriesUsed}/${MAX_STREAM_RECOVERIES}) by resuming session ${resumeTarget}`,
            );
            // Kill the broken query's subprocess before starting the
            // replacement — it may still be live and writing to the same
            // session file. Release the hold first: closing a query whose
            // input stream is still open leaves the generator parked on a
            // promise nothing will ever resolve.
            heldPromptRef.current?.close();
            try {
              await conversation.close();
            } catch {
              // Transport already dead — expected.
            }
            const recoveryText = buildStreamRecoveryPrompt(recoveriesUsed, MAX_STREAM_RECOVERIES);
            emitter.emit("event", {
              type: "auto_recovery",
              content: recoveryText,
              reason: `stream_recovery_${recoveriesUsed}_of_${MAX_STREAM_RECOVERIES}`,
            } as StreamEvent);
            queryOpts.options.resume = resumeTarget;
            setQueryPrompt(toPromptIterable(recoveryText));
            sessionId = null;
            continue;
          }
          // No session to resume into — surface as a hard error (matches the
          // pre-recovery behavior of a thrown transport error).
          log.warn(`Session ${trackingId} — stream failure before any session id arrived; cannot auto-recover`);
          errorDetail = 'The session transport failed ("Stream closed") before a session was established.';
        }

        // ── Nudge decision ──
        // A turn can end owing two different things: the session-terminal
        // objective (requireExplicitCompletion) and a loop-scoped condition
        // watch left open by wait(require_condition). User aborts, provider
        // errors, /clear and hard caps still end the session as before.
        // See nudge-decision.ts — the logic is pure so it can be tested.
        // An exhausted watch stays in the map to deny the condition a fresh
        // budget, but it is not owed: wait has already refused the agent, so
        // nudging it to "keep polling" would contradict that refusal.
        const watch = getWatch(trackingId);
        const decision = decideNudge({
          requireCompletion,
          objectiveSatisfied: isObjectiveSatisfied(),
          watchOpen: hasOpenConditionWatch(trackingId),
          ...(watch && { watchText: watch.text, watchAttempts: watch.attempts, watchMaxAttempts: watch.maxAttempts }),
          nudgesUsed,
          maxNudges,
          aborted: abortController.signal.aborted,
          errored: errorDetail !== undefined,
          endReason,
          isClear: typeof prompt === "string" && prompt.trim().toLowerCase() === "/clear",
          completionToolName,
          isJobStepSession,
        });

        if (decision.action === "break") break;
        if (decision.action === "giveUp") {
          endReason = decision.endReason;
          log.warn(`Session ${trackingId} ended owing [${decision.obligations.join(", ")}] after ${nudgesUsed} nudge(s) — giving up`);
          break;
        }

        nudgesUsed++;
        log.info(`Session ${trackingId} stream ended owing [${decision.obligations.join(", ")}] — nudging (${nudgesUsed}/${maxNudges})`);

        const nudgeText = decision.text;
        emitter.emit("event", {
          type: "nudge",
          content: nudgeText,
          reason: `nudge_${nudgesUsed}_of_${maxNudges}`,
        } as StreamEvent);

        // Resume the conversation we just watched end. `sessionId` was
        // captured from this iteration's session_started; reset it so the
        // resumed query's new session id is appended to the chat record.
        queryOpts.options.resume = sessionId ?? resumeSessionId;
        setQueryPrompt(toPromptIterable(nudgeText));
        sessionId = null;
      }

      // A stopped run only reaches here when the provider's stream ended
      // quietly instead of throwing AbortError (Codex does:
      // the abort lands as a terminal stream event, and the loop's
      // `signal.aborted` guard breaks before that event is classified). Without
      // this the run would report as a normal completion — the frontend would
      // show no interruption marker, and an errored-then-aborted run would show
      // a red error bubble for a stop the user asked for.
      if (abortController.signal.aborted) {
        endReason = "aborted";
        errorDetail = undefined;
      }

      chatFileService.updateChat(trackingId, {});

      // Provider-level error: surface the actual error message to the user as a
      // hard error (red bubble) instead of a normal completion. Skips the
      // done/clear/budget path below — those describe a successful run.
      if (errorDetail !== undefined) {
        log.debug(`Session ${trackingId} surfaced provider error to user: ${errorDetail}`);
        // This path returns instead of falling through to `done`, so it has to
        // name its own casualties. A provider error is one of the two endings
        // most likely to have left shells running.
        emitter.emit("event", { type: "error", content: errorDetail, ...abandonedTaskFields() } as StreamEvent);
        return;
      }

      // Detect /clear command — emit a cleared event before done so the frontend can show a marker
      if (typeof prompt === "string" && prompt.trim().toLowerCase() === "/clear") {
        log.debug(`Session cleared via /clear — trackingId=${trackingId}`);
        emitter.emit("event", { type: "cleared", content: "Conversation was cleared" } as StreamEvent);
      }

      log.debug(`Session complete — trackingId=${trackingId}, reason=${endReason || "normal"}, costUsd=${lastCostUsd ?? "n/a"}`);
      emitter.emit("event", {
        type: "done",
        content: "",
        ...(endReason && { reason: endReason }),
        ...(typeof lastCostUsd === "number" && { costUsd: lastCostUsd }),
        // Whether the explicit-completion requirement was satisfied — only
        // attached when the requirement was on for this run.
        ...(requireCompletion && { objectiveComplete: isObjectiveSatisfied() }),
        // Background tasks that never reported an outcome. The run is ending,
        // so the subprocess that owns their shells goes with it and they are
        // dead whatever they were doing.
        ...abandonedTaskFields(),
      } as StreamEvent);
    } catch (err: any) {
      if (err.name === "AbortError") {
        // Emit done with reason so the frontend knows the session was aborted,
        // rather than silently swallowing the event.
        log.warn(`Session ${trackingId} (provider=${providerKind}) ended: aborted`);
        chatFileService.updateChat(trackingId, {});
        // A stop is the other ending most likely to leave shells running — the
        // user pressed it precisely because something was still going.
        emitter.emit("event", { type: "done", content: "", reason: "aborted", ...abandonedTaskFields() } as StreamEvent);
      } else if (deniedTurnEndDetail && isRethrownTurnEndDiagnostic(err?.message)) {
        // The CLI exited after a deny-ended turn and the SDK rethrew the
        // result's diagnostic; the result branch already put it in words.
        log.warn(`Session ${trackingId} (provider=${providerKind}) ended by an interrupting deny (SDK rethrew: ${err.message})`);
        emitter.emit("event", { type: "error", content: deniedTurnEndDetail, ...abandonedTaskFields() } as StreamEvent);
      } else {
        log.error(`Session ${trackingId} (provider=${providerKind}) error: ${err.message}${err.stack ? `\n${err.stack}` : ""}`);
        emitter.emit("event", { type: "error", content: err.message, ...abandonedTaskFields() } as StreamEvent);
      }
    } finally {
      // Release any background-task hold, and take its dock row down with it.
      // Idempotent, and unconditional on purpose: every other exit from the
      // loop closes its own hold, and this is the one that catches the paths
      // that throw past them. The `clearActivitiesForChat` below only runs when
      // the registry entry is still ours, so it is not a substitute — a run
      // whose entry was taken over by a replacement would leave the row up.
      heldPromptRef.current?.close();
      endHoldActivity();
      endComputerUseTurn();
      // The last spawn's flag-settings file; every query of this run is over.
      spawner.dispose();
      // A run that ended without the engine ever reporting a session (a
      // launch that failed, an option builder that threw) never delivered its
      // ride-along notices: put them back for the next turn. No-op once committed.
      rideAlong?.release();
      // This run's query is done with — drop the handle so a late stop on a
      // replacement session can never close it a second time.
      activeQuery = null;
      // Only clean up if the registry entry still belongs to THIS run. A
      // follow-up sendMessage to the same chat calls stopSession() and then
      // register()s a REPLACEMENT session under the same chatId — and this
      // (aborted) run's unwind can land seconds later. Unregistering here
      // unconditionally would tear down the replacement's registry entry
      // (and its pending permission request), making the UI lose track of a
      // run that is still active. stopSession() already cleaned up our own
      // entries when the replacement took over.
      if (sessionRegistry.get(trackingId)?.emitter === emitter) {
        sessionRegistry.unregister(trackingId);
        pendingRequests.delete(trackingId);
        clearActivitiesForChat(trackingId);
      }
    }
  })();

  return emitter;
}

// Register sendMessage as the message sender for agent-tools.ts (breaks circular dependency)
setMessageSender(sendMessage);

// Register sendMessage for callboard-tools.ts (breaks circular dependency)
setCallboardMessageSender(sendMessage);

// Register sendMessage for the shared agent executor (cron scheduler, heartbeats, event watcher)
import { setExecutorMessageSender } from "./agent-executor.js";
setExecutorMessageSender(sendMessage);

// Wire up the "phone home" completion handler: re-invokes parent chats when the
// child sessions they spawned (via start_chat_session onComplete) finish.
import { initSessionCompletionHandler } from "./session-completion-handler.js";
initSessionCompletionHandler({ sendMessage, getActiveSession, stopSession });

// Record each chat's git trail (the branches its folder was on) at every turn's
// start and end — on the same registry seam, so every engine and send path.
import { initGitTrailRecorder, noteChatSession } from "./git-trail.js";
initGitTrailRecorder();

// Mark each chat's record while a web run is registered, so a run the process
// dies with is found at the next boot (interrupted-runs.ts) — same seam.
import { initRunMarkerRecorder, recordRunProcess } from "./run-markers.js";
initRunMarkerRecorder();
import { newRunMarker, RUN_MARKER_ENV, watchProviderProcess } from "./provider-process.js";
import { assertNoOrphanedRun } from "./interrupted-runs-state.js";

// And the PRs a chat's own transcript names, at every turn's end.
import { initPrLinkRecorder } from "./chat-pr-links.js";
initPrLinkRecorder();

// Register dependencies for the job runner (deterministic multi-step jobs).
import { setJobRunnerDeps } from "./job-runner.js";
setJobRunnerDeps({ sendMessage, stopSession, getActiveSession });
