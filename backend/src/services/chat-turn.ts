/**
 * Start a user turn in an EXISTING chat — the body of `POST /:id/message`,
 * shared with routes that start a turn on the user's behalf (an aside's first
 * question, `POST /:id/fork` with `prompt`).
 *
 * Runs every check a send runs, in the same order — native-child control,
 * retired harness, model/effort, the chat-context fence, branch drift — then
 * persists the per-message settings and calls `sendMessage`. A refusal comes
 * back as `{ ok: false, status, body }` for the caller to send; exceptions
 * (`ChatContextChangedError`, `RetiredProviderError`, a failed start) are
 * thrown for the caller to map, exactly as the message route maps them.
 */
import type { EventEmitter } from "events";
import { isRetiredProvider, RETIRED_PROVIDER_LABELS } from "../agents/ports/AgentProvider.js";
import { assertReasoningEffort } from "./reasoning-capabilities.js";
import { ApiProfileMissingError, SettingsUnreadableError, apiProfileRefusal, resolveEffectiveSettings } from "./effective-settings.js";
import { resolveApiProfileRefNow } from "./api-profiles.js";
import { DEFAULT_API_PROFILE_ID, apiProfileProviderForHarness } from "shared/types/index.js";
import { assertNativeAgentControllable } from "./codex-native-agents.js";
import { sendMessage, type SendMessageOptions } from "./claude.js";
import { loadImageBuffers } from "./image-storage.js";
import { chatFileService, type Chat } from "./chat-file-service.js";
import { getGitInfo } from "../utils/git.js";
import { assertChatContextUnchanged, chatContextFingerprint } from "../utils/chat-context.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { findChatForStatus, withSessionProvider } from "../utils/chat-lookup.js";
import { createLogger } from "../utils/logger.js";
import { assertNoOrphanedRun } from "./interrupted-runs-state.js";
import { sessionRegistry, StartPreemptedError } from "./session-registry.js";

const log = createLogger("chat-turn");

export interface ChatTurnRequest {
  chatId: string;
  prompt: string;
  imageIds?: string[];
  activePlugins?: string[];
  maxTurns?: number;
  /** Proceed even though the branch changed since the chat's last message. */
  acknowledgeBranchDrift?: boolean;
  /** Per-chat model override to persist; empty string clears it. */
  model?: unknown;
  /** Per-chat effort override to persist; empty string clears it. */
  effort?: unknown;
  /** Per-message override of the chat's persisted setting. */
  requireExplicitCompletion?: unknown;
  /**
   * Switch the chat to this API profile (id or name of its provider's
   * profiles, or "default"); persisted. Omitted ⇒ the chat keeps its own.
   */
  apiProfile?: unknown;
  chatView?: SendMessageOptions["chatView"];
  /**
   * Set by a held-message delivery: this turn gives way to any other start
   * on the chat (see `SendMessageOptions.yieldTo`). A turn without it
   * preempts the chat's yielding starts from the moment it is asked for.
   */
  yieldTo?: SendMessageOptions["yieldTo"];
}

export type ChatTurnResult = { ok: true; emitter: EventEmitter } | { ok: false; status: number; body: Record<string, unknown> };

/** The 400 body for a message with nothing to send (no text, no attachment that resolves). */
export const NOTHING_TO_SEND = { error: "prompt is required" };

/**
 * The chat reads as starting from the moment a turn is asked for — before the
 * validation awaits below (the reasoning-effort probe can take a while) — so
 * nothing idle-triggered, nor an interrupted-run Continue batch, can start a
 * second turn in that window. Released on every way out; `sendMessage` holds
 * its own mark from its entry until the run registers.
 */
export async function startChatTurn(req: ChatTurnRequest): Promise<ChatTurnResult> {
  // Keyed by the record's own id — what everything that checks "starting"
  // (an interrupted-run Continue, idle delivery) looks up — even when the
  // caller passed a session id. A chat with no record yet keeps the id given.
  // The one stored-record lookup of the turn: the body below reuses it (for a
  // chat whose id isn't its session id, getChat is a scan of every record).
  const storedChat = chatFileService.getChat(req.chatId);
  const markId = storedChat?.id ?? req.chatId;
  const token = sessionRegistry.markStarting(markId);
  // Before any await: a held delivery still in its own preflight sees this
  // and backs off before it writes the chat's settings.
  if (!req.yieldTo) sessionRegistry.preemptYieldingStarts(markId);
  let threw = true;
  let result: ChatTurnResult | undefined;
  try {
    result = await startChatTurnUnmarked(req, storedChat);
    threw = false;
    return result;
  } finally {
    // A start that ended without a run (a refusal, a throw): whatever this
    // mark deferred (a held message accepted as "running") is due again.
    if (sessionRegistry.clearStarting(markId, token) && (threw || !result?.ok) && !sessionRegistry.has(markId)) {
      sessionRegistry.notifyStartAbandoned(markId);
    }
  }
}

async function startChatTurnUnmarked(req: ChatTurnRequest, storedChat: Chat | null): Promise<ChatTurnResult> {
  const { chatId, prompt, imageIds, activePlugins, maxTurns, acknowledgeBranchDrift, model, effort, requireExplicitCompletion, apiProfile, chatView, yieldTo } =
    req;
  try {
    assertNativeAgentControllable(chatId);
  } catch (error) {
    return { ok: false, status: 409, body: { error: "native_child_read_only", message: (error as Error).message } };
  }

  // ── Branch drift guard ──────────────────────────────────────
  // If the git branch changed since the last message in this chat,
  // block unless the client explicitly acknowledges.
  const expectedContext = chatContextFingerprint(storedChat);
  const storedMeta = parseChatMetadata(storedChat?.metadata);
  const needsProvenance = !storedChat || storedMeta.provider == null;
  const chatRecord = needsProvenance ? (findChatForStatus(chatId) ?? storedChat) : storedChat;
  if (!chatRecord) return { ok: false, status: 404, body: { error: "Chat not found" } };
  // The previous daemon's provider process for this chat is still being
  // stopped (interrupted-runs.ts): resuming now would run its work twice.
  try {
    assertNoOrphanedRun(chatRecord.id);
  } catch (error) {
    return { ok: false, status: 409, body: { error: "previous_run_alive", message: (error as Error).message } };
  }
  if (chatRecord._provider_resolution_error) return { ok: false, status: 409, body: { error: chatRecord._provider_resolution_error } };
  const meta = parseChatMetadata(chatRecord.metadata);
  if (isRetiredProvider(meta.provider)) {
    return {
      ok: false,
      status: 410,
      body: { error: `This chat ran on ${RETIRED_PROVIDER_LABELS[meta.provider]}, which has been removed. It cannot be resumed.`, code: "retired_provider" },
    };
  }
  const ownershipExpectation = { sessionId: chatRecord.session_id, provider: meta.provider };
  // An API profile switch: resolved against the chat's own provider. An
  // unknown profile is refused before anything is written.
  let switchedProfileId: string | undefined;
  if (typeof apiProfile === "string" && apiProfile.trim()) {
    const harness = apiProfileProviderForHarness(meta.provider);
    if (!harness) return { ok: false, status: 400, body: { error: "This chat's engine has no API profiles." } };
    try {
      switchedProfileId = resolveApiProfileRefNow(harness, apiProfile);
    } catch (error) {
      if (error instanceof ApiProfileMissingError) return { ok: false, status: 400, body: { error: error.message, code: error.code } };
      throw error;
    }
  }
  const turnMeta =
    switchedProfileId === undefined ? meta : { ...meta, apiProfileId: switchedProfileId === DEFAULT_API_PROFILE_ID ? undefined : switchedProfileId };
  // Validate the merged configuration before any metadata changes. Clearing
  // effort permits recovery from stale saved overrides without weakening it.
  if (model !== undefined || effort !== undefined || switchedProfileId !== undefined) {
    try {
      await assertReasoningEffort({
        cwd: chatRecord.folder,
        provider: meta.provider,
        model: typeof model === "string" ? model.trim() || undefined : meta.model,
        effort: effort !== undefined ? effort : meta.effort,
        settings: resolveEffectiveSettings({ kind: "chat", provider: meta.provider, meta: turnMeta }),
      });
    } catch (error) {
      // An unreadable settings file is the daemon's state, not a bad request.
      if (error instanceof SettingsUnreadableError) return { ok: false, status: 503, body: { error: error.message, code: error.code } };
      // The chat's own (stamped) profile is gone or can't run: the same 409
      // a plain send gets. A profile this request switches to is the
      // request's problem: 400.
      const refusal = apiProfileRefusal(error);
      if (refusal) return { ok: false, status: switchedProfileId === undefined ? 409 : 400, body: { error: refusal.message, code: refusal.code } };
      return { ok: false, status: 400, body: { error: (error as Error).message } };
    }
  }
  // A held delivery another start preempted during the awaits above gives
  // way here, before the freshness check (that start may have switched the
  // chat's profile, which is not this delivery's failure) and before any
  // write: its model / effort must not become the settings that turn runs on.
  if (yieldTo?.preempted) throw new StartPreemptedError(chatRecord.id);
  // Validation awaits may let another run rotate this chat or change its
  // execution settings. Never repair an old identity or validate one owner
  // and then write settings onto another. Unrelated metadata may still merge.
  const fresh = chatFileService.getChat(chatRecord.id);
  assertChatContextUnchanged(expectedContext, fresh);
  // Retain validated provenance even if the unpersisted rollout disappears.
  try {
    assertNativeAgentControllable(chatId, ownershipExpectation);
  } catch (error) {
    return { ok: false, status: 409, body: { error: "native_child_read_only", message: (error as Error).message } };
  }
  const currentBranch = getGitInfo(chatRecord.folder).branch;

  if (meta.lastBranch && currentBranch && meta.lastBranch !== currentBranch && !acknowledgeBranchDrift) {
    log.warn(`Branch drift detected for chat ${chatId}: "${meta.lastBranch}" → "${currentBranch}"`);
    return {
      ok: false,
      status: 409,
      body: {
        error: "branch_drift",
        message: `The branch has changed from "${meta.lastBranch}" to "${currentBranch}" since your last message. Do you want to continue on "${currentBranch}"?`,
        lastBranch: meta.lastBranch,
        currentBranch,
      },
    };
  }

  // Settings this message persists, before sendMessage re-reads
  // initialMetadata from disk:
  //  - lastBranch → the current branch (the drift check above has passed);
  //  - model → a per-chat override, honored for every harness (each stores
  //    the identifier its own engine accepts);
  //  - effort → a per-chat reasoning-effort override.
  // An empty model/effort clears the override so the chat falls back to the
  // provider's global default: the key is set to undefined, and
  // JSON.stringify drops undefined keys.
  let fields: Record<string, unknown> = {};
  if (currentBranch) fields.lastBranch = currentBranch;
  if (typeof model === "string") {
    const trimmed = model.trim();
    fields.model = trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof effort === "string") fields.effort = effort.trim() || undefined;
  // Default is stored as no stamp at all, like a chat that never had one.
  if (switchedProfileId !== undefined) fields.apiProfileId = switchedProfileId === DEFAULT_API_PROFILE_ID ? undefined : switchedProfileId;

  // A held delivery (yieldTo) doesn't write its settings here: it may still
  // give way to another start, which must not then run on them. They go to
  // sendMessage, which runs this turn on them and writes them only once it
  // can no longer yield (`commitMetadata`).
  const deferred = yieldTo ? fields : undefined;
  if (yieldTo) fields = {};

  // One write, not up to four read-modify-writes of the same file. Adopt /
  // repair only after preflight succeeds. In particular, malformed legacy
  // JSON must not cause updateChatMetadata to silently drop the validated
  // effort/model — so the settings ride along with the normalizing write.
  // Merge fresh fields and preserve explicit routing.
  if (!fresh) {
    // The original discovery snapshot is only valid for a still-absent record.
    chatFileService.upsertChat(chatRecord.id, chatRecord.folder, chatRecord.session_id, { metadata: JSON.stringify({ ...meta, ...fields }) });
  } else if (needsProvenance) {
    const routing = parseChatMetadata(withSessionProvider("{}", meta.provider));
    chatFileService.updateChatMetadata(fresh.id, { ...routing, ...fields }, { normalizeLegacy: true });
  } else if (Object.keys(fields).length > 0) {
    chatFileService.updateChatMetadata(chatId, fields);
  }
  // ── End branch drift guard ──────────────────────────────────

  const imageMetadata = imageIds?.length ? loadImageBuffers(imageIds) : [];
  if (!prompt && imageMetadata.length === 0) return { ok: false, status: 400, body: NOTHING_TO_SEND };

  const emitter = await sendMessage({
    chatView,
    chatId,
    prompt,
    imageMetadata: imageMetadata.length > 0 ? imageMetadata : undefined,
    activePlugins,
    maxTurns,
    ...(yieldTo && { yieldTo }),
    ...(deferred && Object.keys(deferred).length > 0 && { commitMetadata: deferred }),
    // Per-message override; omitted (undefined) inherits the chat's
    // persisted requireExplicitCompletion setting.
    ...(typeof requireExplicitCompletion === "boolean" && { requireExplicitCompletion }),
  });
  return { ok: true, emitter };
}
