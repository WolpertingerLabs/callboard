import { bindChatView, ChatViewError } from "../services/chat-view.js";
import { apiProfileChanged, parseExpectedApiProfile } from "../services/expected-api-profile.js";
import { isRetiredProvider, RETIRED_PROVIDER_LABELS } from "../agents/ports/AgentProvider.js";
import { assertReasoningEffort } from "../services/reasoning-capabilities.js";
import { apiProfileRefusal, resolveEffectiveSettings, type EffectiveSettings } from "../services/effective-settings.js";
import { assertNativeAgentStoppable } from "../services/codex-native-agents.js";
import { Router } from "express";
import { NOTHING_TO_SEND, startChatTurn } from "../services/chat-turn.js";
import { sendMessage, getActiveSession, stopSession, respondToPermission, hasPendingRequest, getPendingRequest } from "../services/claude.js";
import { pendingRequestRequiresHuman, recentResolution } from "../services/pending-requests.js";
import { peekComputerUseHost, peekSandboxProfileProposals, WITHDRAWN } from "../services/computer-use.js";
import { controlOriginError } from "../auth.js";
import { noteComputerControlAtCreation } from "../services/computer-use-policy.js";
import { isRoutableProvider, type AgentProviderKind } from "../agents/ports/AgentProvider.js";
import { sendRetiredProviderError } from "../utils/route-errors.js";
import type { EffortLevel } from "shared/types/index.js";
import { sessionRegistry } from "../services/session-registry.js";
import { anyUploadExists, attachmentNamesOf, loadImageBuffers } from "../services/image-storage.js";
import { titleSourceFor } from "../services/file-attachments.js";
import { statSync, existsSync, readdirSync, watchFile, unwatchFile, openSync, readSync, closeSync } from "fs";
import { join } from "path";
import { discardCreatedWorktree, fallbackBranchName, isAbortError, resolveBranch, uniqueBranchName, type ResolveBranchResult } from "../utils/git.js";
import { findSessionLogPath } from "../utils/session-log.js";
import { isConversationEntry } from "../agents/adapters/claude-code/sessionParser.js";
import { ChatContextChangedError } from "../utils/chat-context.js";
import { findChatForStatus } from "../utils/chat-lookup.js";
import { createStreamSession } from "../services/stream-session.js";
import { beginSSE, requiresPromptReload, humanPromptReloadMessage, sendSSE, createSSEHandler, startSSEHeartbeat } from "../utils/sse.js";
import { createLogger } from "../utils/logger.js";
import { generateBranchName } from "../services/quick-completion.js";
import { captureWorktreeWorkspace } from "../services/workspace-store.js";
import { beginPendingCreation, cancelPendingCreation } from "../services/pending-chat-creations.js";
import { listActivities, getWatch, releaseActivity } from "../services/chat-activity.js";
import { heldMessageService, PAUSE_REASON_STOPPED } from "../services/held-message-service.js";
import { cancelHeldDelivery } from "../services/held-message-dispatcher.js";
import { listPendingForParent } from "../services/session-callbacks.js";
import type { ChatActivityResponse } from "shared/types/index.js";
import { chatFileService } from "../services/chat-file-service.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { isValidAlias } from "../services/agent-file-service.js";

const log = createLogger("stream");

// Defense-in-depth allowlist shared by /new/message (initial creation) and
// /:id/message (mid-chat updates). Anything not allowed is silently dropped at
// the route boundary so we never persist garbage to chat metadata. Provider
// values are narrowed with the shared `isRoutableProvider` guard (see
// AgentProvider.ts) rather than a local copy of the routable-kinds set.

export const streamRouter = Router();

/**
 * A message may be only attachments: the composer enables Send with files and
 * no text. Files then carry the message as blocks, images as image content.
 */
function hasAttachments(imageIds: unknown): imageIds is string[] {
  return Array.isArray(imageIds) && imageIds.length > 0;
}

/**
 * The 400 for a message with nothing to send: no text, and no attachment
 * that resolves. Checked from the directory listing before anything else
 * happens, so a bogus id makes no branch, worktree or metadata write; and
 * again after loading (`loaded`), so an upload deleted in between still does
 * not send the harness an empty prompt.
 */
function nothingToSend(prompt: string, imageIds: unknown, loaded?: unknown[]): boolean {
  if (prompt) return false;
  if (loaded) return loaded.length === 0;
  return !hasAttachments(imageIds) || !anyUploadExists(imageIds);
}

// Send first message to create a new chat (no existing chat ID required)
streamRouter.post("/new/message", async (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Create new chat with first message'
  // #swagger.description = 'Starts a new Claude session in the given folder and streams the response via SSE. Optionally creates a git worktree or branch. Returns a chat_created event followed by message_update events. Clients may advertise their wire capabilities with the optional X-Callboard-Protocol / X-Callboard-Caps headers; omitting them is always safe.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["folder", "prompt"],
          properties: {
            folder: { type: "string", description: "Absolute path to the project folder" },
            prompt: { type: "string", description: "The user message to send. May be empty when imageIds is non-empty" },
            defaultPermissions: { type: "object", description: "Default tool permissions (fileRead, fileWrite, codeExecution, webAccess, browserControl, computerControl, sandboxControl — each one of allow, deny, or ask). browserControl (Browser Use), computerControl (Computer Use) and sandboxControl (Sandbox desktop) default to deny when omitted; setting any of them to ask/allow from an API key is allowed at creation and recorded in the server log." },
            modelReview: { type: "boolean", description: "Screen every permission ask with a one-shot model safety reviewer before it reaches a person (approve is final, deny returns to the agent, escalate passes on). Not applied to Codex. Persisted for the chat. Default: false." },
            parentAnswers: { type: "boolean", description: "Also offer permission prompts to the parent chat (needs parentChatId); it may answer within its own permissions, first answer wins. Persisted for the chat. Default: false." },
            questionRouting: { type: "string", enum: ["user", "parent", "parent_decides"], description: "Who answers the chat's questions (AskUserQuestion; needs parentChatId, Claude Code only): user (default), parent (held for the parent chat to answer), or parent_decides (held for the parent, which may pass one to the user). The user can always answer a held question. Persisted for the chat. Any other value is ignored." },
            imageIds: { type: "array", items: { type: "string" }, description: "Previously uploaded image/file IDs to attach. Images are sent as images; other files are inlined into the prompt when small text, otherwise referenced by their stored path" },
            activePlugins: { type: "array", items: { type: "string" }, description: "Active plugin IDs" },
            maxTurns: { type: "number", description: "Maximum agentic turns before stopping (default: 200)" },
            systemPrompt: { type: "string", description: "Custom system prompt appended to the Claude Code preset system prompt" },
            agentAlias: { type: "string", description: "Agent alias — injects Callboard agent tools MCP server into the session" },
            model: { type: "string", description: "Model for the provider of the chat. OpenRouter: a model slug (e.g. anthropic/claude-opus-4.7) or alias. Claude Code: an Anthropic model alias (opus, sonnet, haiku, opusplan) or full model ID (e.g. claude-sonnet-4-6). Omit to use the global default of the provider." },
            requireExplicitCompletion: { type: "boolean", description: "Require the session to call the objective_complete tool before it is considered done; if the stream ends without it, the session is re-prompted to continue (up to a cap). Persisted for the chat. Default: false." },
            apiProfile: { type: "string", description: "API profile for the chat: a profile id or name of its provider's profiles (GET /api/agent-settings/profiles), or \"default\". Omit for the provider's active profile. Persisted for the chat, so every later turn uses it. An unknown profile is a 400 (code api_profile_missing)." },
            spaceId: { type: "string", description: "Space to file the new chat into. Ignored when parentChatId links it into an existing tree (a tree never spans two spaces); unknown or archived ids fall back to the folder rules, then the default space." },
            parentChatId: { type: "string", description: "Chat ID of the chat that spawned this one — links the new chat into the cross-engine chat parentage tree. Ignored when the parent has no stored record." },
            chatRole: { type: "string", description: "Free-form role label (max 40 chars) for the tree node of the new chat, e.g. subagent, monitor, engine-switch. Only used with parentChatId." },
            cardId: { type: "string", description: "Deprecated no-op. Cards are derived from the chat lineage tree — a top-level chat is a card automatically and every child joins its root. Accepted (and ignored) so older clients keep working." },
            createCard: { type: "boolean", description: "Deprecated no-op. A top-level chat is a card automatically; use PATCH /api/cards/{rootChatId} with hidden:true to opt a card out of listings. Accepted (and ignored) so older clients keep working." },
            cardCategory: { type: "string", description: "Deprecated no-op (was used with createCard). Use PATCH /api/cards/{rootChatId} to set the category. Accepted and ignored." },
            clientTrackingId: { type: "string", description: "Client-generated temporary session id (must match new-<alphanumeric/_/->, max 80 chars) used as the session key until the real chat id exists, so POST /api/chats/{clientTrackingId}/stop can cancel the run during startup. Ignored when malformed or already in use." },
            branchConfig: {
              type: "object",
              properties: {
                baseBranch: { type: "string", description: "Base branch to start from" },
                newBranch: { type: "string", description: "New branch name to create" },
                useWorktree: { type: "boolean", description: "Create a git worktree instead of switching branches in-place" },
                autoCreateBranch: { type: "boolean", description: "Auto-generate a branch name from the prompt" },
                forceBranchChange: { type: "boolean", description: "Skip uncommitted changes check when switching branches" }
              }
            }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "SSE stream opening with a server_info frame, then chat_created, message_update, permission_request, user_question, plan_review, message_complete, and message_error events" } */
  /* #swagger.responses[400] = { description: "Missing required fields, invalid folder, or a branchConfig that cannot be honored here (e.g. useWorktree on a folder that is not a git repository). Body is { error, code? }." } */
  /* #swagger.responses[409] = { description: "Uncommitted changes block branch switch. Set forceBranchChange to override." } */
  /* #swagger.responses[500] = { description: "Branch or worktree preparation failed — git's own message is in error." } */
  const {
    folder,
    prompt: rawPrompt,
    defaultPermissions,
    imageIds,
    activePlugins,
    branchConfig,
    maxTurns,
    systemPrompt,
    agentAlias,
    provider,
    effort,
    model,
    requireExplicitCompletion,
    modelReview,
    parentAnswers,
    questionRouting,
    apiProfile,
    parentChatId,
    chatRole,
    spaceId,
    cardId,
    createCard,
    cardCategory,
    clientTrackingId,
  } = req.body;
  log.debug(
    `POST /new/message — folder=${folder}, promptLen=${rawPrompt?.length || 0}, images=${imageIds?.length || 0}, plugins=${activePlugins?.length || 0}, branchConfig=${JSON.stringify(branchConfig || null)}`,
  );
  if (!folder) return res.status(400).json({ error: "folder is required" });
  // agentAlias is joined into agent data and workspace paths downstream; refuse
  // a malformed one here, before anything is created for the chat.
  if (agentAlias && !isValidAlias(agentAlias)) return res.status(400).json({ error: "Invalid agent alias" });
  const prompt: string = rawPrompt || "";
  if (nothingToSend(prompt, imageIds)) return res.status(400).json(NOTHING_TO_SEND);
  // Validate the optional browser context before branch/workspace/adoption,
  // metadata or image writes. Old clients still omit it.
  let chatView: ReturnType<typeof bindChatView>;
  try {
    chatView = bindChatView(res.locals?.chatViewOwner, req.body.chatView);
  } catch (error) {
    if (error instanceof ChatViewError) return res.status(400).json({ code: "CHAT_VIEW_INVALID", error: error.message });
    throw error;
  }

  // The other creation surface. `POST /:id/message` needs no such note: for an
  // existing chat `getDefaultPermissions` re-reads the stored record and
  // ignores this field entirely, so it cannot raise a level.
  noteComputerControlAtCreation("POST /api/chats/new/message", res.locals?.authMethod, defaultPermissions);

  // A retired harness is refused by name rather than dropped like an unknown
  // value. Dropping it would start the chat on Claude Code — a harness the user
  // did not pick — and a stale tab still offering, say, Cline would report a
  // successful chat on the wrong engine. Before any branch or worktree work, so
  // nothing is created on the way to refusing.
  if (isRetiredProvider(provider)) {
    const label = RETIRED_PROVIDER_LABELS[provider];
    return res.status(400).json({
      error: `${label.charAt(0).toUpperCase()}${label.slice(1)} has been removed from Callboard. Pick another harness for this chat.`,
      code: "retired_provider",
    });
  }

  // Check if folder exists — before effort validation, which probes the Codex
  // CLI in that cwd and would otherwise report the bad path as an unknown route.
  if (!existsSync(folder)) {
    return res.status(400).json({ error: "folder does not exist" });
  }

  // Temp session key the client can address /stop with before chat_created
  // arrives. Namespaced to "new-" so a caller can't claim (and then stop) the
  // registry slot of a real chat id.
  const safeClientTrackingId: string | undefined =
    typeof clientTrackingId === "string" && clientTrackingId.length <= 80 && /^new-[A-Za-z0-9_-]+$/.test(clientTrackingId) ? clientTrackingId : undefined;

  // Until `sendMessage` registers a session, the tracking id has nothing to
  // stop — and what comes before it can take a while: the effort probe below
  // spawns a CLI, and the branch block can spend a minute in a worktree
  // checkout. So the creation registers itself, before the first of those
  // awaits: a `/stop` for the id cancels it, kills git and removes what it had
  // made. Nothing has been written for the chat before `sendMessage` (its
  // record is made inside it), so a cancel up to there leaves no trace.
  const creation = branchConfig ? beginPendingCreation(safeClientTrackingId) : undefined;
  /** The resolution whose worktree this request made, kept so a late cancel can undo it. */
  let resolvedBranch: Extract<ResolveBranchResult, { ok: true }> | undefined;
  const cancelled = () => {
    log.info("POST /new/message — chat creation cancelled before the chat started; nothing created");
    return res.status(409).json({ error: "Creating the chat was cancelled.", code: "cancelled" });
  };

  // The settings the chat being created will run with — for the effort check
  // and for the branch name generated from its prompt.
  // An unknown profile is refused here, before any branch or worktree exists.
  const requestedProfile = typeof apiProfile === "string" && apiProfile.trim() ? apiProfile.trim() : undefined;
  let newChatSettings: EffectiveSettings;
  try {
    newChatSettings = resolveEffectiveSettings({
      kind: "new-chat",
      provider: isRoutableProvider(provider) ? provider : undefined,
      ...(requestedProfile && { profile: requestedProfile }),
    });
  } catch (error) {
    const refusal = apiProfileRefusal(error);
    if (refusal) return res.status(400).json({ error: refusal.message, code: refusal.code });
    throw error;
  }
  try {
    await assertReasoningEffort({ provider: isRoutableProvider(provider) ? provider : undefined, model, effort, cwd: folder, settings: newChatSettings });
  } catch (error) {
    creation?.end();
    return res.status(400).json({ error: (error as Error).message });
  }

  // Resolve effective folder based on branch configuration
  let effectiveFolder = folder;
  let workspaceId: string | undefined;

  if (branchConfig && creation) {
    let { newBranch } = branchConfig;
    const { baseBranch, useWorktree, autoCreateBranch } = branchConfig;

    // Every step below shells out to git, and every one of them can throw: a
    // ref git refuses, a locked index, a worktree directory that cannot be
    // written. The route's own `try` opens *after* this block, so without this
    // one a throw would reach Express 5's default handler: an HTML 500, with
    // no 409 and no `message_error` frame for the client to read.
    // (Under Express 4, which did not catch a rejected handler promise, the
    // client's POST just hung.)
    //
    // (`start_chat_session` calls `resolveBranch` too, and has always been
    // inside its own try/catch — services/callboard-tools.ts. Only this caller
    // was exposed.)
    try {
      // Auto-generate branch name from the prompt if requested
      if (autoCreateBranch && !newBranch) {
        let generated: string | null = null;
        try {
          // A message that is only files is named after them; one that is only
          // images has nothing to name it from, so the generator is skipped
          // and the fallback below applies.
          const source = titleSourceFor(prompt, hasAttachments(imageIds) ? attachmentNamesOf(imageIds) : []);
          if (source) generated = await generateBranchName(source, newChatSettings);
        } catch (err: any) {
          log.warn(`Auto-generate branch name failed: ${err.message}`);
        }

        // The stamped fallback keeps one specific promise — you asked for
        // isolation, you get isolation. Without it, `useWorktree` plus a
        // `baseBranch` and no `newBranch` sends resolveBranch down its reuse
        // path, where the base is already checked out in the main repo, and the
        // chat runs unisolated in the user's working tree with nothing saying so.
        //
        // There is no equivalent promise in place, so no fallback there: minting
        // `chat/<date>-<hex>` in someone's working checkout as the *failure*
        // response is more invasive than the warn-and-proceed it replaced. Phase
        // 3 drops this mode from the UI, but the wire flag outlives the UI and an
        // older bundle can still send `autoCreateBranch` without `useWorktree`.
        const candidate = generated ?? (useWorktree ? fallbackBranchName() : null);
        if (candidate) {
          // Uniquified on both paths. On the in-place path this used to be what
          // stood between a colliding generated name and a hard failure —
          // `switchBranch(…, createNew: true)` → `git checkout -b x` → "fatal: a
          // branch named 'x' already exists". `switchBranch` now checks out an
          // existing branch instead of insisting on `-b`, which turns that crash
          // into something quieter and worse for an *invented* name: the chat
          // would silently adopt whatever unrelated branch happens to share the
          // name. So the guard matters more, not less. Only for names we invent —
          // a typed name keeps today's reuse semantics, where asking for `feat/x`
          // twice lands you in one place.
          newBranch = uniqueBranchName(folder, candidate);
          log.debug(`Auto-generated branch name: ${newBranch}`);
        } else {
          log.warn("Auto-generate branch name returned null and no worktree was asked for, proceeding without new branch");
        }
      }

      // Cancelled during the effort probe or while the branch name was being
      // generated: nothing made yet.
      if (creation.signal.aborted) return cancelled();

      const branchResult = await resolveBranch({
        folder,
        baseBranch,
        newBranch,
        useWorktree,
        forceBranchChange: branchConfig.forceBranchChange,
        signal: creation.signal,
      });

      if (!branchResult.ok) {
        log.warn(`Blocked branch resolution: ${branchResult.message}`);
        // `uncommitted_changes` is the one refusal the client can do something
        // with: Chat.tsx keys its force-retry modal on `409` plus that code and
        // reads `message` out of the structured body. Every other status falls
        // through to `setNetworkError(errorData.error)`, which renders that
        // field verbatim — so shipping a machine code in `error` would put the
        // code itself on screen. The rest get a 400 with the readable string
        // there and the code alongside it for anyone who wants to branch on it.
        if (branchResult.error === "uncommitted_changes") return res.status(409).json(branchResult);
        return res.status(400).json({ error: branchResult.message, code: branchResult.error });
      }

      effectiveFolder = branchResult.folder;
      resolvedBranch = branchResult;
    } catch (err: any) {
      // Cancelled: `resolveBranch` has already killed git and removed the
      // half-made worktree.
      if (isAbortError(err)) return cancelled();
      log.error(`Branch resolution failed: ${err.message}`);
      // A 500 with a readable string in `error`, because that is what the
      // client can do something with: Chat.tsx intercepts 409 for the two
      // codes it has modals for and otherwise renders `errorData.error`
      // verbatim (`setNetworkError`). A machine code there would put the code
      // on screen; git's own message at least says what went wrong.
      return res.status(500).json({ error: `Could not prepare the branch or worktree: ${err.message}` });
    } finally {
      // Refused, failed or cancelled: this request is answered and no chat
      // follows. A resolution that succeeded stays cancellable until `sendMessage`.
      if (!resolvedBranch) creation.end();
    }
  }

  try {
    const imageMetadata = imageIds?.length ? loadImageBuffers(imageIds) : [];
    if (nothingToSend(prompt, imageIds, imageMetadata)) return res.status(400).json(NOTHING_TO_SEND);

    // Validate provider at the route boundary rather than relying on
    // resolveProviderKind's warn-and-fallback path. Anything not in the
    // allowlist is silently dropped — same outcome as omitting the field.
    const safeProvider: AgentProviderKind | undefined = isRoutableProvider(provider) ? provider : undefined;

    const safeEffort = typeof effort === "string" && effort.trim() ? (effort.trim() as EffortLevel) : undefined;

    // Per-chat model override — honored for every provider. For claude-code an
    // Anthropic model alias or full ID; for codex/pi that harness's slug.
    // Free-form text by design: the provider validates server-side, matching
    // the global Settings → API field.
    const safeModel: string | undefined = typeof model === "string" && model.trim().length > 0 ? model.trim() : undefined;

    // `modelRouting` / `modelRoutingRankId` may still arrive from an older client
    // bundle and are deliberately ignored: model routing was an OpenRouter-only
    // opt-in and the harness is gone. Ignoring beats a 400 for a field nothing
    // can act on either way.

    // `cardId` / `createCard` / `cardCategory` are deprecated no-ops: cards
    // are now derived from the lineage tree, so there is nothing to attach
    // and nothing to create. They stay in the destructuring (and the swagger
    // schema above) so an older client bundle still sending them gets today's
    // behavior rather than a 4xx on a field nothing can act on either way.
    void cardId;
    void createCard;
    void cardCategory;

    // A cheap guard, not a window: nothing between branch resolution and here
    // yields, so a real `/stop` cannot land in between today. It is here so
    // that stays true if an await is ever added — then a cancel would still
    // mean "no chat", undoing only the worktree this request created.
    if (creation?.signal.aborted) {
      const made = resolvedBranch?.worktree;
      if (resolvedBranch && made?.created) {
        await discardCreatedWorktree(made.repoPath, resolvedBranch.folder, made.mode === "branch-off" ? made.branch : undefined);
      }
      return cancelled();
    }
    // Past cancelling: from here the tracking id addresses the session.
    creation?.end();
    // Record why the worktree exists while we still know. Nothing reads this
    // yet (see plans/workspace-object.md, Phase 1) and it never throws, so a
    // failure here leaves the chat exactly as it was before. Written only once
    // the chat is going ahead, so a cancelled one leaves no record of it.
    if (resolvedBranch) workspaceId = captureWorktreeWorkspace(resolvedBranch);

    const emitter = await sendMessage({
      chatView,
      prompt,
      folder: effectiveFolder,
      defaultPermissions,
      imageMetadata: imageMetadata.length > 0 ? imageMetadata : undefined,
      activePlugins,
      maxTurns,
      systemPrompt,
      agentAlias,
      ...(safeProvider && { provider: safeProvider }),
      ...(safeEffort && { effort: safeEffort }),
      ...(safeModel && { model: safeModel }),
      ...(requestedProfile && { apiProfile: requestedProfile }),
      ...(safeClientTrackingId && { clientTrackingId: safeClientTrackingId }),
      ...(workspaceId && { workspaceId }),
      // Boolean-validated at the route boundary; anything else is dropped
      // (same outcome as omitting — the default behavior).
      ...(requireExplicitCompletion === true && { requireExplicitCompletion: true }),
      ...(modelReview === true && { modelReview: true }),
      ...(parentAnswers === true && { parentAnswers: true }),
      ...((questionRouting === "parent" || questionRouting === "parent_decides") && { questionRouting }),
      // Parentage-tree linkage — sendMessage skips it silently when the
      // parent has no stored record. This is also what makes the new chat a
      // member of its root's card: membership is lineage, so nothing else
      // is passed for cards.
      ...(typeof parentChatId === "string" &&
        parentChatId && {
          parentChatId,
          ...(typeof chatRole === "string" && chatRole && { chatRole }),
        }),
      ...(typeof spaceId === "string" && spaceId && { spaceId: spaceId.slice(0, 128) }),
      // Recorded on the space the chat actually lands in (a parent's tree can
      // overrule the requested one) — keyed on the folder the user picked, not
      // the worktree it may have become.
      ...(typeof spaceId === "string" && spaceId && { recordRecentFolder: folder }),
    });

    // Opens the stream and answers the client's capability handshake with a
    // server_info frame. The returned session isn't consulted yet — every
    // event below still emits unconditionally (see stream-session.ts).
    beginSSE(req, res);

    // The shared forwarder, plus the one frame only this route emits.
    const onEvent = createSSEHandler(res, emitter, {
      onChatCreated: (event) => {
        log.debug(`SSE chat_created — chatId=${event.chatId}`);
        sendSSE(res, { type: "chat_created", chatId: event.chatId, chat: event.chat });
      },
    });

    emitter.on("event", onEvent);

    req.on("close", () => {
      emitter.removeListener("event", onEvent);
    });
  } catch (err: any) {
    // A refusal (a profile that can't run, invalid saved request parameters)
    // is the user's configuration to fix, not a fault: a 409 with its code.
    const refusal = res.headersSent ? undefined : apiProfileRefusal(err);
    if (refusal) {
      log.warn(`POST /new/message refused: ${refusal.message}`);
      res.status(409).json({ error: refusal.message, code: refusal.code });
      return;
    }
    log.error(`POST /new/message failed: ${err.message}`);
    // After beginSSE the stream is open: end it rather than try to send a
    // status, which would throw ERR_HTTP_HEADERS_SENT.
    if (res.headersSent) res.end();
    else res.status(500).json({ error: err.message });
  } finally {
    // Every way out — a refusal, an error, the chat starting — ends the
    // creation, so a late stop finds nothing rather than a stale entry.
    creation?.end();
  }
});

// Send a message and get SSE stream back
streamRouter.post("/:id/message", async (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Send message to existing chat'
  // #swagger.description = 'Sends a user message to an existing chat session and streams the response via SSE. Clients may advertise their wire capabilities with the optional X-Callboard-Protocol / X-Callboard-Caps headers; omitting them is always safe.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["prompt"],
          properties: {
            prompt: { type: "string", description: "The user message to send. May be empty when imageIds is non-empty" },
            imageIds: { type: "array", items: { type: "string" }, description: "Previously uploaded image/file IDs to attach. Images are sent as images; other files are inlined into the prompt when small text, otherwise referenced by their stored path" },
            activePlugins: { type: "array", items: { type: "string" }, description: "Active plugin IDs" },
            maxTurns: { type: "number", description: "Maximum agentic turns before stopping (default: 200)" },
            acknowledgeBranchDrift: { type: "boolean", description: "Acknowledge and proceed despite branch drift (branch changed since last message)" },
            model: { type: "string", description: "Model to persist for this chat. Claude Code chats: an Anthropic model alias (opus, sonnet, haiku, opusplan) or full model ID. Other harnesses: whatever model identifier that harness accepts. Empty string clears the per-chat override and reverts to the global default." },
            effort: { type: "string", enum: ["persistent", "ultra", "max", "xhigh", "high", "medium", "low", "minimal", "none", ""], description: "Reasoning-effort level to persist for this chat. Only honored for harnesses that take one (codex, pi); ignored otherwise. Omit to leave the existing effort untouched; pass empty string to clear the per-chat override." },
            requireExplicitCompletion: { type: "boolean", description: "Override the explicit-completion requirement for this message only. Omit to inherit the persisted setting of the chat." },
            apiProfile: { type: "string", description: "Switch the chat to this API profile (id or name of its provider's profiles, or \"default\") from this message on; persisted. Omit to keep the chat's profile. Unknown profile: 400 (code api_profile_missing)." },
            expectedApiProfile: { type: "string", description: "The profile id (or \"default\") the client believes the chat is on; with apiProfile, the profile being switched from. A mismatch is refused before anything happens: 409 { code: \"api_profile_changed\", currentApiProfile }. Omit for no check." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "SSE stream opening with a server_info frame, then message_update, permission_request, message_complete, and message_error events" } */
  /* #swagger.responses[400] = { description: "Missing prompt (and no imageIds), or a malformed expectedApiProfile" } */
  /* #swagger.responses[409] = { description: "expectedApiProfile differs from the chat's profile (code api_profile_changed, with currentApiProfile), among other conflicts" } */
  const { prompt: rawPrompt, imageIds, activePlugins, maxTurns, acknowledgeBranchDrift, model, effort, requireExplicitCompletion, apiProfile } = req.body;
  log.debug(`POST /${req.params.id}/message — chatId=${req.params.id}, promptLen=${rawPrompt?.length || 0}, images=${imageIds?.length || 0}`);
  const prompt: string = rawPrompt || "";
  if (nothingToSend(prompt, imageIds)) return res.status(400).json(NOTHING_TO_SEND);
  // Validate the optional browser context before branch/workspace/adoption,
  // metadata or image writes. Old clients still omit it.
  let chatView: ReturnType<typeof bindChatView>;
  try {
    chatView = bindChatView(res.locals?.chatViewOwner, req.body.chatView);
  } catch (error) {
    if (error instanceof ChatViewError) return res.status(400).json({ code: "CHAT_VIEW_INVALID", error: error.message });
    throw error;
  }
  // The profile the client believes this chat is on: a stale tab is refused
  // here, before startChatTurn marks the chat starting or writes anything.
  // A switch landing between this check and startChatTurn's own read is not
  // caught here; it is no worse than without the check, and startChatTurn's
  // context fingerprint (which includes apiProfileId) still catches a switch
  // during its preflight awaits.
  const expected = parseExpectedApiProfile(req.body.expectedApiProfile);
  if ("error" in expected) return res.status(400).json({ error: expected.error, code: "INVALID_EXPECTED_API_PROFILE" });
  if (expected.value !== undefined) {
    const stored = chatFileService.getChat(req.params.id);
    const changed = apiProfileChanged(expected.value, parseChatMetadata(stored?.metadata));
    if (changed) return res.status(409).json(changed);
  }

  try {
    // Shared with routes that start a turn for the user (an aside's question).
    const turn = await startChatTurn({
      chatId: req.params.id,
      prompt,
      imageIds,
      activePlugins,
      maxTurns,
      acknowledgeBranchDrift,
      model,
      effort,
      requireExplicitCompletion,
      apiProfile,
      chatView,
    });
    if (!turn.ok) return res.status(turn.status).json(turn.body);
    const { emitter } = turn;

    beginSSE(req, res);

    const onEvent = createSSEHandler(res, emitter);
    emitter.on("event", onEvent);

    req.on("close", () => {
      emitter.removeListener("event", onEvent);
    });
  } catch (err: any) {
    // After beginSSE the stream is open: end it rather than try to send a
    // status, which would throw ERR_HTTP_HEADERS_SENT.
    if (res.headersSent) {
      log.error(`POST /${req.params.id}/message failed after the stream opened: ${err.message}`);
      res.end();
      return;
    }
    if (err instanceof ChatContextChangedError) return res.status(409).json({ error: err.message, code: "chat_context_changed" });
    // The chat's profile was deleted: never run it on another one. The client
    // can switch the chat (apiProfile) and send again.
    const refusal = apiProfileRefusal(err);
    if (refusal) return res.status(409).json({ error: refusal.message, code: refusal.code });
    // A chat pinned to a removed harness is a client-state condition, not a
    // server fault — see sendRetiredProviderError. Logged at warn for the same
    // reason: nothing here needs fixing.
    if (sendRetiredProviderError(res, err)) {
      log.warn(`POST /${req.params.id}/message refused: ${err.message}`);
      return;
    }
    log.error(`POST /${req.params.id}/message failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// SSE endpoint for connecting to an active stream (web or CLI)
streamRouter.get("/:id/stream", (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Connect to active stream'
  // #swagger.description = 'SSE endpoint to receive real-time updates from an active web or CLI session. For CLI sessions, watches the JSONL log file for changes. Clients may advertise their wire capabilities with the optional X-Callboard-Protocol / X-Callboard-Caps headers; omitting them is always safe.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.responses[200] = { description: "SSE stream opening with a server_info frame, then message_update, message_complete, and message_error events" } */
  const chatId = req.params.id;
  const session = getActiveSession(chatId);

  const client = beginSSE(req, res);

  // If there's an active web session, connect to it
  if (session) {
    const stopHeartbeat = startSSEHeartbeat(res);
    const onEvent = createSSEHandler(res, session.emitter);
    session.emitter.on("event", onEvent);

    req.on("close", () => {
      stopHeartbeat();
      session.emitter.removeListener("event", onEvent);
    });
    // Subscribe before inspecting pending state, without an await gap: a
    // prompt produced before subscription is recovered here; one produced
    // afterward is delivered live. Old bundles ignore /pending.reloadRequired,
    // so their existing message_error reader must receive the migration notice
    // even when this chat was blocked before the tab connected. Capable clients
    // and ordinary prompts retain REST replay (no duplicate/reset of answers).
    const pending = getPendingRequest(chatId);
    if (pending && requiresPromptReload(pending.eventData, client)) {
      sendSSE(res, { type: pending.eventType, ...pending.eventData });
    }
    return;
  }

  // No web session - check if we can watch CLI session
  const chat = findChatForStatus(chatId);
  if (!chat?.session_id || chat._provider_resolution_error) {
    sendSSE(res, { type: "message_error", content: "No active session found" });
    res.end();
    return;
  }

  const logPath = findSessionLogPath(chat.session_id, chat.metadata);
  if (!logPath || !existsSync(logPath)) {
    sendSSE(res, { type: "message_error", content: "Session log not found" });
    res.end();
    return;
  }

  // Check if CLI session is already complete before starting file watcher.
  // Read the tail of the file and look for stop_reason or summary — if found,
  // the session finished before we connected, so return immediately.
  let lastPosition = 0;
  try {
    const fileStats = statSync(logPath);
    lastPosition = fileStats.size;

    // Read up to last 4KB to check for completion markers
    const tailSize = Math.min(4096, fileStats.size);
    const tailBuffer = Buffer.alloc(tailSize);
    const fd = openSync(logPath, "r");
    readSync(fd, tailBuffer, 0, tailSize, fileStats.size - tailSize);
    closeSync(fd);

    const tailContent = tailBuffer.toString("utf-8");
    const tailLines = tailContent.split("\n");
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const line = tailLines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === "summary" || parsed.message?.stop_reason) {
          sendSSE(res, { type: "message_complete" });
          res.end();
          return;
        }
      } catch {}
    }
  } catch {}

  // Start the file watcher immediately, then define the handler below.
  // Re-stat the file to capture any bytes written between the initial stat
  // and now — prevents missing log lines in that gap.
  try {
    const freshStats = statSync(logPath);
    lastPosition = freshStats.size;
  } catch {}

  const stopHeartbeat = startSSEHeartbeat(res);

  // Track last activity time for inactivity timeout
  let lastActivityTime = Date.now();
  const CLI_INACTIVITY_TIMEOUT_MS = 300_000; // 5 minutes

  const watchHandler = () => {
    try {
      const newStats = statSync(logPath);
      if (newStats.size > lastPosition) {
        lastActivityTime = Date.now();
        const buffer = Buffer.alloc(newStats.size - lastPosition);
        const fd = openSync(logPath, "r");
        readSync(fd, buffer, 0, buffer.length, lastPosition);
        closeSync(fd);

        const newContent = buffer.toString("utf-8");
        const lines = newContent.split("\n");

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            // A background task's completion notice arrives as a queued-command
            // attachment, which carries no `message.content` — without this it
            // would sit unrendered until the agent's next output happened to
            // poke a refetch. Bookkeeping lines with a `message` (api-request-blob)
            // aren't conversation and render nothing.
            if ((isConversationEntry(parsed) && parsed.message?.content) || parsed.attachment?.commandMode === "task-notification") {
              sendSSE(res, { type: "message_update" });
            }
            // Detect conversation compaction (context window auto-summary)
            if (parsed.type === "system" && parsed.subtype === "compact_boundary") {
              sendSSE(res, { type: "compacting" });
            }
            if (parsed.type === "summary" || parsed.message?.stop_reason) {
              sendSSE(res, { type: "message_complete" });
              // Session is done — clean up and close
              stopHeartbeat();
              unwatchFile(logPath, watchHandler);
              clearInterval(subagentScanInterval);
              clearInterval(inactivityCheckInterval);
              res.end();
              return;
            }
          } catch (err) {
            log.warn(`[CLI Monitor] Failed to parse log line: ${err instanceof Error ? err.message : "Unknown error"} Line: ${line.slice(0, 100)}`);
          }
        }
        lastPosition = newStats.size;
      }
    } catch (err) {
      log.warn(`[CLI Monitor] File watch error: ${err instanceof Error ? err.message : "Unknown error"}`);
    }
  };

  watchFile(logPath, { interval: 1000 }, watchHandler);

  // Watch for subagent files (created dynamically as Task tools are spawned)
  const subagentsDir = logPath.replace(".jsonl", "") + "/subagents";
  const watchedSubagentSizes = new Map<string, number>();

  const subagentScanInterval = setInterval(() => {
    try {
      if (!existsSync(subagentsDir)) return;

      for (const file of readdirSync(subagentsDir)) {
        if (!file.startsWith("agent-") || !file.endsWith(".jsonl")) continue;
        const filePath = join(subagentsDir, file);

        try {
          const stats = statSync(filePath);
          const prevSize = watchedSubagentSizes.get(filePath) ?? 0;

          if (stats.size > prevSize) {
            lastActivityTime = Date.now();
            watchedSubagentSizes.set(filePath, stats.size);
            // Signal the client to refetch messages (which now includes subagent data)
            sendSSE(res, { type: "message_update" });
          }
        } catch {}
      }
    } catch {}
  }, 1000);

  // Inactivity timeout: if no new data for CLI_INACTIVITY_TIMEOUT_MS, assume session is done
  const inactivityCheckInterval = setInterval(() => {
    if (Date.now() - lastActivityTime > CLI_INACTIVITY_TIMEOUT_MS) {
      sendSSE(res, { type: "message_complete" });
      stopHeartbeat();
      unwatchFile(logPath, watchHandler);
      clearInterval(subagentScanInterval);
      clearInterval(inactivityCheckInterval);
      res.end();
    }
  }, 5000);

  req.on("close", () => {
    stopHeartbeat();
    unwatchFile(logPath, watchHandler);
    clearInterval(subagentScanInterval);
    clearInterval(inactivityCheckInterval);
  });
});

// Check for a pending request (for page refresh reconnection)
streamRouter.get("/:id/pending", (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Get pending request'
  // #swagger.description = 'Check if there is a pending permission, question, or plan review request for this chat. Used for reconnection after page refresh.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.responses[200] = { description: "Pending request or null" } */
  const pending = getPendingRequest(req.params.id);
  if (!pending) return res.json({ pending: null });
  if (requiresPromptReload(pending.eventData, createStreamSession(req))) {
    // Old browser chat views also attach SSE and see the persistent reload
    // message there. REST-only consumers get explicit migration guidance, not
    // an answerable placeholder that could redeem an unrelated replacement.
    return res.json({ pending: null, reloadRequired: humanPromptReloadMessage(pending.eventData) });
  }
  res.json({ pending: { type: pending.eventType, ...pending.eventData } });
});

/**
 * What this chat is currently blocked on.
 *
 * Deliberately REST rather than a new SSE event. `createSSEHandler` collapses
 * everything it does not explicitly handle into a bare `message_update` with
 * no payload, so activity data cannot ride on the `tool_use` frame — and a new
 * frame type would need the capability gate that no emit site consults yet.
 * It does not need to: a countdown is client-side arithmetic once the client
 * knows `startedAt` and `expiresAt`, and the bare `message_update` the tool
 * call already emits is a sufficient nudge to refetch. This also makes
 * refresh, reconnect and a second tab work through one code path — the same
 * one `/pending` uses.
 */
streamRouter.get("/:id/activity", (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Get in-flight activity'
  // #swagger.description = 'What this chat is currently blocked on: long-running tool calls (a wait countdown, a delegated session), any open condition watch, the number of spawned children it is awaiting, and the messages held until its turn ends (heldMessages, in delivery order). Used for the live activity dock, and on reconnect after a page refresh.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.responses[200] = { description: "Open activities, the condition watch if any, the awaited-children count, and the held messages" } */
  const chatId = req.params.id;
  res.json({
    activities: listActivities(chatId),
    conditionWatch: getWatch(chatId) ?? null,
    awaitingChildren: listPendingForParent(chatId).length,
    heldMessages: heldMessageService.list(chatId),
  } satisfies ChatActivityResponse);
});

/**
 * End an interruptible activity early on the user's behalf.
 *
 * Only `wait` qualifies. The other kinds are the agent awaiting work it
 * delegated, where returning early would hand the caller an empty result while
 * the delegate kept running — so the registry refuses them and this 404s.
 */
streamRouter.post("/:id/activity/:activityId/release", (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'End an activity early'
  // #swagger.description = 'End an interruptible in-flight activity (currently only a wait) before its timer elapses, so the agent resumes immediately. The agent is told it was cut short and by whom. Activities representing delegated work are not interruptible and are refused.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.parameters['activityId'] = { in: 'path', required: true, type: 'string', description: 'Activity ID from GET /:id/activity' } */
  /* #swagger.responses[200] = { description: "{ ok: true, kind } when the activity was released" } */
  /* #swagger.responses[404] = { description: "No such activity, or it is not interruptible" } */
  const outcome = releaseActivity(req.params.id, req.params.activityId, "user");
  if (!outcome.ok) {
    return res.status(404).json({
      error: outcome.reason === "not_interruptible" ? "That activity cannot be ended early — the agent is waiting on work it delegated" : "No such activity",
      reason: outcome.reason,
    });
  }
  log.info(`Activity ${req.params.activityId} on ${req.params.id} ended early by user`);
  res.json({ ok: true, kind: outcome.kind });
});

// Respond to a pending permission/question/plan request
streamRouter.post("/:id/respond", async (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Respond to pending request'
  // #swagger.description = 'Respond to a pending permission, user question, or plan review request.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: {
            allow: { type: "boolean", description: "Whether to allow the permission" },
            requestId: { type: "string", description: "Current server-issued prompt identity; required for human-only confirmations" },
            updatedInput: { type: "string", description: "Updated input for the tool (optional)" },
            updatedPermissions: { type: "object", description: "Updated permissions (optional)" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Response accepted" } */
  /* #swagger.responses[403] = { description: "This prompt requires a signed-in, same-origin human session (computer-control confirmations)" } */
  /* #swagger.responses[409] = { description: "Missing or stale human-only request identity; prompt was not consumed. With code \"resolved\": the computer-control request named by requestId was already answered or withdrawn, and error says which (e.g. \"That request was already resolved or withdrawn: it was withdrawn because you pressed Stop.\") — also returned when nothing else is pending for the chat." } */
  /* #swagger.responses[404] = { description: "No pending request" } */
  const { allow, updatedInput, updatedPermissions, requestId } = req.body ?? {};
  if (typeof allow !== "boolean") return res.status(400).json({ error: "allow must be a boolean" });
  if (!hasPendingRequest(req.params.id)) {
    // Nothing open — but a tab still showing a card that was resolved or
    // withdrawn should learn why, not just that there is nothing here.
    const resolution = recentResolution(req.params.id, requestId);
    if (resolution) return res.status(409).json({ error: `That request was already resolved or withdrawn: ${resolution}.`, code: "resolved" });
    return res.status(404).json({ error: "No pending request" });
  }
  // Most prompts here are ordinary tool permissions, and answering those with
  // an API key is a supported workflow — `requireAuth` admits both actors.
  // A prompt raised by `openHumanApproval` is not one of those: it is the
  // computer-control gate, whose whole purpose is to hold after chat policy
  // has already said yes. It therefore keeps the guarantees of the panel
  // endpoint it replaced (`requireSessionAuth` + `requireControlOrigin` in
  // routes/computer-use.ts) rather than inheriting this router's weaker ones.
  // Asked about the prompt this answer's `requestId` would actually reach.
  if (pendingRequestRequiresHuman(req.params.id, requestId)) {
    if (res.locals.authMethod !== "session") {
      log.warn(`Rejected a ${res.locals.authMethod ?? "unauthenticated"} attempt to answer the computer-control prompt on ${req.params.id}`);
      return res.status(403).json({ error: "This confirmation requires a logged-in session, not an API key.", code: "denied" });
    }
    // Belt to the SameSite=strict cookie's braces, and the same check the
    // Enable/approve endpoint makes. In-chat initial enablement and per-action
    // confirmations must retain the same authenticated-human boundary.
    const originError = controlOriginError(req);
    if (originError) return res.status(403).json({ error: originError, code: "denied" });
  }
  const result = respondToPermission(req.params.id, allow, updatedInput, updatedPermissions, requestId);
  if (!result.ok) {
    // A computer-control card the tab is still showing may have been answered
    // elsewhere or withdrawn (Stop, Revoke, a permission change…), and an idle
    // chat has no stream to say so. Tell the human which, in their terms.
    const resolution = recentResolution(req.params.id, requestId);
    if (resolution) return res.status(409).json({ error: `That request was already resolved or withdrawn: ${resolution}.`, code: "resolved" });
    return res.status(409).json({ error: "This prompt changed or expired. Refresh the pending request before answering." });
  }
  if (result.completion) {
    const completed = await result.completion;
    if (!completed.ok) return res.status(409).json({ ok: false, error: completed.error });
  }
  res.json({ ok: result.ok, toolName: result.toolName });
});

// Check session status - reads from the centralized session registry
streamRouter.get("/:id/status", (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Check session status'
  // #swagger.description = 'Returns whether the session is active (web or CLI) by consulting the centralized session registry.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.responses[200] = { description: "Session status with active flag, type (web/cli/inactive), and hasPending" } */
  const chatId = req.params.id;

  const session = sessionRegistry.get(chatId);
  if (session) {
    return res.json({
      active: true,
      type: session.type,
      hasPending: hasPendingRequest(chatId),
    });
  }

  res.json({ active: false, type: "inactive" });
});

// Stop execution
streamRouter.post("/:id/stop", (req, res) => {
  // #swagger.tags = ['Stream']
  // #swagger.summary = 'Stop execution'
  // #swagger.description = 'Cancel the running session for this chat: aborts the run and terminates the underlying provider request (subprocess / in-flight API call), not just the SSE stream. Also withdraws the chat\'s open computer-control requests (enable cards and GUI-action confirmations), whether or not a run was live. The run emits a final message_complete with reason "aborted" on its stream as it unwinds. Messages held until the turn ends are paused, not sent; one being started at that moment is aborted as it starts and kept as paused (and counts as stopped: true). Accepts a chat id or, for a chat still being created, the clientTrackingId passed to /new/message.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID (or a new chat\'s clientTrackingId)' } */
  /* #swagger.responses[200] = { description: "{ stopped: true } when a live web session was cancelled; { stopped: true, phase: \"creation\" } when a chat still being created (its branch or worktree being prepared) was cancelled, so no chat exists; { stopped: false } when there was nothing to stop (already finished, or a CLI session the server does not control)" } */
  const chatId = req.params.id;
  try {
    assertNativeAgentStoppable(chatId);
  } catch (error) {
    return res.status(409).json({ stopped: false, error: "native_child_read_only", message: (error as Error).message });
  }
  // A chat still preparing its branch or worktree has no session yet; the
  // creation itself is what there is to stop.
  // `phase` says which it was, and only a creation guarantees no chat exists —
  // which is what lets the new-chat screen put the prompt back.
  if (cancelPendingCreation(chatId)) {
    log.info(`Chat creation ${chatId} cancelled by user`);
    return res.json({ stopped: true, phase: "creation" });
  }
  // Stop means stop, not "stop and run the next thing": pause held messages
  // before the stop's `session_stopped` would hand the chat to the dispatcher,
  // and cancel one that is being started right now — it has no session for
  // stopSession to reach yet, so it backs off before it starts (or, past that
  // point, the dispatcher aborts it as it registers) and is kept as paused.
  const cancelledDelivery = cancelHeldDelivery(chatId);
  try {
    heldMessageService.pause(chatId, PAUSE_REASON_STOPPED);
  } catch (err: unknown) {
    // A held file that cannot be read must not stand between the user and Stop.
    log.error(`POST /${chatId}/stop — could not pause held messages: ${err instanceof Error ? err.message : String(err)}`);
  }
  const stoppedRun = stopSession(chatId);
  // Only a live run this Stop cancelled: the chat now ends in a human stop,
  // which is what offers Continue (see Chat.stoppedByUserAt). A held message
  // cancelled as it started was never a run, and stays paused instead.
  if (stoppedRun) chatFileService.markStoppedByUser(chatId);
  const stopped = stoppedRun || cancelledDelivery;
  // Stop also withdraws the chat's open computer-control requests — they
  // outlive the turn that raised them, so stopping the run does not reach
  // them on its own. Only this explicit Stop: a message sent while the run is
  // busy also stops it, and must not. A host nobody started has none.
  // Its open Sandbox desktop profile proposals too (they need no computer-use host).
  peekSandboxProfileProposals()?.withdrawChat(chatId, "stopped");
  void peekComputerUseHost()
    ?.then((host) => host.withdrawChatRequests(chatId, WITHDRAWN.stopped))
    .catch((err: unknown) =>
      log.error(`POST /${chatId}/stop — could not withdraw computer-control requests: ${err instanceof Error ? err.message : String(err)}`),
    );
  // Worth an info line: this is a deliberate user cancellation, and the run's
  // own "ended: aborted" log lands right after it.
  if (stopped) log.info(`Session ${chatId} cancelled by user`);
  else log.debug(`POST /${chatId}/stop — no stoppable web session`);
  res.json({ stopped });
});
