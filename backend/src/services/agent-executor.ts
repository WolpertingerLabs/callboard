/**
 * Shared agent execution helper.
 *
 * Central function used by the cron scheduler and event watcher
 * to start agent sessions without duplicating session-launch logic.
 *
 * Uses the same lazy setMessageSender pattern as agent-tools.ts to break the
 * circular dependency with claude.ts.
 */
import { getAgent, getAgentWorkspacePath } from "./agent-file-service.js";
import { compileSystemPrompt } from "./claude-compiler.js";
import { appendActivity } from "./agent-activity.js";
import { createLogger } from "../utils/logger.js";

import type { ActivityEntry, ApiProfileRef, EffortLevel, UiAgentProviderKind } from "shared";
import type { SendMessageOptions } from "./claude.js";
import { awaitChatCreated, toPromptIterable, unattendedPermissions } from "./session-spawn.js";

const log = createLogger("agent-executor");

// ─── Lazy reference to sendMessage ──────────────────────────────────
// Same pattern as agent-tools.ts: claude.ts registers itself at startup.

// The real options type, imported type-only: a value import would close the
// cycle this indirection exists to break (the emitted JS has no import).
type MessageSender = (opts: SendMessageOptions) => Promise<import("events").EventEmitter>;

let _sendMessage: MessageSender | null = null;

/**
 * Register the sendMessage function. Called by claude.ts on module load
 * to break the circular dependency.
 */
export function setExecutorMessageSender(fn: MessageSender): void {
  _sendMessage = fn;
}

function getSendMessage(): MessageSender {
  if (!_sendMessage) throw new Error("sendMessage not registered for executor — call setExecutorMessageSender() first");
  return _sendMessage;
}

// ─── Public API ─────────────────────────────────────────────────────

export interface ExecuteAgentOptions {
  agentAlias: string;
  prompt: string;
  triggeredBy: "cron" | "event" | "trigger" | "tool";
  metadata?: Record<string, unknown>;
  maxTurns?: number;
  provider?: UiAgentProviderKind;
  model?: string;
  /** OR-only reasoning effort. Ignored when provider is claude-code. */
  effort?: EffortLevel;
  /** API profile name or id for the session; omitted ⇒ the provider's active profile. */
  apiProfile?: string;
  /** The contained profile the session's content comes from (see SendMessageOptions.contentOrigin). */
  contentOrigin?: ApiProfileRef;
  /**
   * Require the session to call objective_complete before it counts as done
   * — ends-without-calling gets nudged to continue. Default: false.
   */
  requireExplicitCompletion?: boolean;
  /**
   * Chat that spawned this agent session — links the new chat into the
   * cross-engine chat parentage tree. Skipped when the parent has no
   * stored record.
   */
  parentChatId?: string;
  /** Free-form role label for the new chat's tree node (e.g. "agent-deploy"). */
  chatRole?: string;
}

export interface ExecuteAgentResult {
  chatId: string;
}

/**
 * Execute an agent session.
 *
 * Loads agent config, compiles identity, starts a Claude Code session
 * with Callboard tools injected, and logs the activity.
 *
 * Returns the chatId of the new session, or null if it failed.
 */
export async function executeAgent(opts: ExecuteAgentOptions): Promise<ExecuteAgentResult | null> {
  const { agentAlias, prompt, triggeredBy, metadata, maxTurns, provider, model, effort, apiProfile, contentOrigin, requireExplicitCompletion } = opts;

  try {
    const config = getAgent(agentAlias);
    if (!config) {
      log.error(`Agent "${agentAlias}" not found for ${triggeredBy} execution`);
      return null;
    }

    if (config.enabled === false) {
      log.warn(`Agent "${agentAlias}" is disabled — skipping ${triggeredBy} execution`);
      return null;
    }

    const workspacePath = getAgentWorkspacePath(agentAlias);
    // No fail-closed effort check here: the action's effort was validated when
    // it was saved (cron/trigger routes, agent and callboard tools), and this is
    // its execution. sendMessage revalidates it as a *stored* value — refused
    // only when the catalog knows the model rules it out, never because the
    // route probe hiccuped — and probes the Codex CLI once for both purposes.
    const fullSystemPrompt = compileSystemPrompt(config, workspacePath).prompt;
    const sendMessage = getSendMessage();

    // Build async generator prompt (required when MCP servers are present)
    const promptIterable = toPromptIterable(prompt);

    const emitter = await sendMessage({
      prompt: promptIterable,
      folder: workspacePath,
      systemPrompt: fullSystemPrompt,
      agentAlias,
      maxTurns: maxTurns ?? 200,
      triggered: true,
      triggeredBy,
      defaultPermissions: unattendedPermissions(),
      ...(provider && { provider }),
      ...(model && { model }),
      ...(effort && { effort }),
      ...(apiProfile && { apiProfile }),
      ...(contentOrigin && { contentOrigin }),
      ...(requireExplicitCompletion === true && { requireExplicitCompletion: true }),
      ...(opts.parentChatId && { parentChatId: opts.parentChatId, ...(opts.chatRole && { chatRole: opts.chatRole }) }),
    });

    // Wait for chat_created event to get chatId
    const chatId = await awaitChatCreated(emitter, {
      timeoutMs: 30_000,
      timeoutMessage: "Timed out waiting for session to start",
      failMessage: "Session failed to start",
    });

    log.info(`[${triggeredBy}] Started session ${chatId} for agent ${agentAlias}`);

    // Log activity
    const activityType: ActivityEntry["type"] = triggeredBy === "tool" ? "system" : triggeredBy;
    appendActivity(agentAlias, {
      type: activityType,
      message: `${triggeredBy} session started`,
      metadata: {
        chatId,
        triggeredBy,
        ...metadata,
      },
    });

    // An unattended run that dies after starting (a provider error) would
    // otherwise leave only "session started" behind — the nightly Codex cron
    // that failed on a model outside the client's catalog did exactly that for
    // weeks. Put its error in the same activity feed. Detaches on the run's end.
    const onEvent = (event: { type?: string; content?: string }) => {
      if (event.type === "error") {
        emitter.off("event", onEvent);
        const error = event.content || "The session ended with an error.";
        log.warn(`[${triggeredBy}] Session ${chatId} for agent ${agentAlias} failed: ${error}`);
        appendActivity(agentAlias, {
          type: activityType,
          message: `${triggeredBy} session failed: ${error}`,
          metadata: { chatId, triggeredBy, error, ...metadata },
        });
      } else if (event.type === "done") {
        emitter.off("event", onEvent);
      }
    };
    emitter.on("event", onEvent);

    return { chatId };
  } catch (err: any) {
    log.error(`[${triggeredBy}] Failed to execute agent ${agentAlias}: ${err.message}`);
    appendActivity(agentAlias, {
      type: "system",
      message: `${triggeredBy} execution failed: ${err.message}`,
      metadata: { triggeredBy, error: err.message, ...metadata },
    });
    return null;
  }
}
