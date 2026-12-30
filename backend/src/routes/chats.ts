import { collectContentMatches } from "../services/chat-content-search.js";
import { apiProfileChanged, parseExpectedApiProfile } from "../services/expected-api-profile.js";
import { deleteSandboxChatData } from "../services/sandbox-desktop.js";
import { listChatsSnapshot, listChatsSnapshotChecked } from "../services/chats-snapshot.js";
import { createCardMembership, isNativeRecord } from "../services/card-membership.js";
import { bindChatView, ChatViewError, chatViews } from "../services/chat-view.js";
import { resolveAsidePermissions } from "../services/aside.js";
import { chatEffectivePermissions } from "../services/chat-permissions.js";
import { startChatTurn } from "../services/chat-turn.js";
import { discoverChatCorpus } from "../services/chat-discovery.js";
import { indexChatSessions, indexStoredChatsBySession, rowIdForSession } from "../services/chat-row-index.js";
import { createTriggeredPredicate, cardIsArchived, archivedRootIdsOf } from "../services/chat-visibility.js";
import { isCardEligible, patchCardFields } from "../services/card-fields.js";
import { createCardContext } from "../services/card-context.js";
import { createPinnedMemberLookup } from "../services/card-archive-unpin.js";
import { setRootArchived } from "../services/chat-archive.js";
import { childArchiveFields } from "../services/child-archive.js";
import { isIgnoredProjectFolder } from "../utils/paths.js";
import { assertReasoningEffort, assertStoredReasoningEffort } from "../services/reasoning-capabilities.js";
import { nativeMetadata, refreshNativeMetadata, assertNativeAgentDeletable, createLifecycleBudget } from "../services/codex-native-agents.js";
import { Router } from "express";
import type { Request } from "express";
import { controlOriginError } from "../auth.js";
import { noteComputerControlAtCreation } from "../services/computer-use-policy.js";
import { existsSync } from "fs";
import { randomUUID } from "node:crypto";
import { chatFileService } from "../services/chat-file-service.js";
import { getCommandsAndPluginsForDirectory, getAllCommandsForDirectory, resolveSlashCommandContent } from "../services/slashCommands.js";
import { getAllAppPluginsData } from "../services/app-plugins.js";
import { getGitInfo, resolveWorktreeToMainRepoCached, type GitInfo } from "../utils/git.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { apiProfileRefusal, resolveApiProfileSelection, resolveEffectiveSettings } from "../services/effective-settings.js";
import { implicitHandoffError, isNamedApiProfile } from "../services/api-profile-choice.js";
import { DEFAULT_API_PROFILE_ID, QUESTION_ROUTINGS, type QuestionRouting } from "shared/types/index.js";
import { reconcileChildQuestionRouting } from "../services/parent-questions.js";
import { SessionRoutingError } from "../agents/ports/SessionProvider.js";
import { readChatSessionMessages, withSessionProvider, withSessionProviderMeta, findChat } from "../utils/chat-lookup.js";
import { buildChatTree, buildLineageIndex, getParentChatId, paginateTreeRows, walkToRootId } from "../services/chat-lineage.js";
import { detachChatFromParent } from "../services/chat-detach.js";
import {
  inheritedChatFields,
  resolveForkSource,
  UnsupportedForkError,
  writeCompressedSession,
  writeForkedSession,
  type ForkSource,
} from "../services/chat-fork.js";
import { checkSupersedable, supersedeChat, SupersedeRefusedError, type SupersedeKind, type SupersedeResult } from "../services/chat-supersede.js";
import { planRerun } from "../services/chat-rerun.js";
import { sendMessage, stopSession, type SendMessageOptions } from "../services/claude.js";
import { awaitChatCreated, ChatCreatedTimeoutError } from "../services/session-spawn.js";
import { allUploadsExist, isValidImageId, loadImageBuffers } from "../services/image-storage.js";
import { assertCompressible, CompressionInputError, spanFingerprint, summariseForCompression } from "../services/chat-summary.js";
import { isCompressDirection, type CompressDirection } from "../agents/compression.js";
import { createSpaceResolver, parseSpaceScope, type SpaceResolver } from "../services/space-membership.js";
import { spaceOfChat } from "../services/space-service.js";
import { getSpace } from "../services/space-store.js";
import { getRun, latestRunChatId } from "../services/job-store.js";
import { hasParkedApprovals } from "../services/job-approval-signal.js";
import { sessionRegistry } from "../services/session-registry.js";
import { getSessionProviders } from "../agents/factory.js";
import { isRetiredProvider, isRoutableProvider, RETIRED_PROVIDER_LABELS, type InternalProviderKind } from "../agents/ports/AgentProvider.js";
import { providerLabel } from "../agents/handoff.js";
import { describeHarnessFailure, generateChatTitleFromTranscript } from "../services/quick-completion.js";
import {
  ASIDE_MAX_PROMPT_CHARS,
  ASIDE_ROLE,
  asideForkPoint,
  asideTitle,
  parseAsideQuotes,
  quoteTimeFormatter,
  renderQuotedPrompt,
  type AsideQuote,
  type DefaultPermissions,
} from "shared/types/index.js";
import {
  ALL_SPACES,
  normalizePermissions,
  isSidebarFolderEligible,
  parseSidebarFolder,
  readSidebarFolder,
  sameSidebarFolder,
  type ParsedMessage,
  type Chat as SharedChat,
  type SpaceAgentScope,
} from "shared/types/index.js";
import { createLogger } from "../utils/logger.js";
import { buildWorkspaceIndex, viewForDirectory } from "../services/workspace-views.js";
// The chat-list cache lives in a standalone module so services can invalidate
// it without closing an import cycle back through this route; `clearListCaches`
// is the call services use — see list-caches.ts.
import { chatListCache, CHAT_LIST_CACHE_TTL, CHAT_LIST_CACHE_MAX_AGE, clearChatListCache } from "../services/chat-list-cache.js";
import { clearListCaches } from "../services/list-caches.js";
import { parseIntParam } from "../utils/query-params.js";
import { heldMessageService } from "../services/held-message-service.js";
import { appPluginInScope } from "../services/space-agent-scope.js";
import { childrenByParent, stampChildrenBeforeDelete } from "../services/session-caller.js";
import { continueInterrupted, dismissInterrupted, listInterrupted, MAX_INTERRUPTED_BATCH } from "../services/interrupted-runs.js";
export { clearChatListCache, clearListCaches };

const log = createLogger("chats");

export const chatsRouter = Router();
chatsRouter.delete("/view-context", (req, res) => {
  try {
    chatViews.deactivate(res.locals.chatViewOwner, req.body);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: String(error) });
  }
});
chatsRouter.put("/view-context", (req, res) => {
  try {
    chatViews.publish(res.locals.chatViewOwner, req.body);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: String(error) });
  }
});

// Cache for git info to avoid repeated expensive operations
const gitInfoCache = new Map<string, { isGitRepo: boolean; branch?: string; cachedAt: number }>();
const GIT_CACHE_TTL = 300000; // 5 minutes

/**
 * Get cached git info or fetch and cache it
 *
 * ## The entries expire together, and that used to be the whole problem
 *
 * Every entry is created by the same request — the one that built the first
 * listing — so every entry also *expires* at the same instant, five minutes
 * later. Whichever 15-second poll lands after that boundary re-fetches all of
 * them in one synchronous run. Measured on a 24-folder sidebar: 24 misses in a
 * single poll, 347 ms of blocked event loop, recurring at t+303 s and t+606 s
 * and every five minutes after that for as long as a tab is open. It read as a
 * cold-start cost in a one-shot measurement and was not one.
 *
 * The fix here was to make the underlying read cheap rather than to stagger the
 * expiry — `getGitInfo` now reads the branch out of `HEAD` instead of spawning
 * `git branch --show-current`, so refilling *this* memo costs ~12 ms and there
 * is no herd left worth breaking up at that price. See the header of
 * `getGitInfo` in utils/git.ts.
 *
 * ## The property is general; this memo is just the cheap case now
 *
 * **Every memo minted by one request and expired on a fixed TTL has this
 * shape**, and this one is not the only one on this path. `projectDirToFolder`
 * (utils/paths.ts) is minted by the same first listing and was on the same
 * five-minute clock, for 49.8 ms of re-decoding on the same poll — it is why
 * the `disc` column spiked alongside the `git` column at t+303 s and t+606 s in
 * the measurements above. A decode cannot be made cheap the way a branch read
 * could, so that one is fixed by *spreading* the expiries instead; see
 * `jitteredExpiry` there. Two memos, one property, two different fixes because
 * the underlying costs differ.
 *
 * What that means for anyone editing here: this memo's value is now *bounded*,
 * because what it memoises is a handful of file reads. It is worth keeping —
 * the directory set is small and stable, so hits are nearly free — but it can
 * no longer be relied on to hide an expensive call. Putting a subprocess back
 * behind it would restore the five-minute spike exactly as it was, and nothing
 * in a single request's timing would show it.
 */
function getCachedGitInfo(folder: string): { isGitRepo: boolean; branch?: string } {
  const cached = gitInfoCache.get(folder);
  const now = Date.now();

  if (cached && now - cached.cachedAt < GIT_CACHE_TTL) {
    return { isGitRepo: cached.isGitRepo, branch: cached.branch };
  }

  let gitInfo: { isGitRepo: boolean; branch?: string } = { isGitRepo: false };
  try {
    gitInfo = getGitInfo(folder);
  } catch {}

  gitInfoCache.set(folder, { ...gitInfo, cachedAt: now });
  return gitInfo;
}

/** The `provider` a chat record names, or undefined when absent/unparseable. */
function readProvider(chat: { metadata?: string | null }): unknown {
  return parseChatMetadata(chat.metadata).provider;
}

/**
 * Extract the first user message text from a JSONL session file (up to maxLength chars).
 * Used as a chat preview/title in the chat list.
 *
 * `providerKind` names the session's owning provider — the chat record's
 * `metadata.provider`, else whichever provider's discovery returned the file.
 * Asked first, it turns five speculative full-file reads into one. It is a
 * hint, not a contract: a session whose owner declines still falls through to
 * the historical walk over every provider, so a stale or missing `provider`
 * costs the old price rather than a missing preview.
 */
function getFirstUserMessage(filePath: string, maxLength: number = 200, providerKind?: string): string | null {
  const providers = getSessionProviders();
  const owner = providerKind ? providers.find((p) => p.kind === providerKind) : undefined;
  if (owner) {
    try {
      const preview = owner.getSessionPreview(filePath, maxLength);
      if (preview) return preview;
    } catch {
      /* A missing/broken preview must not fail a list request. */
    }
  }
  for (const provider of providers) {
    if (provider === owner) continue;
    try {
      const preview = provider.getSessionPreview(filePath, maxLength);
      if (preview) return preview;
    } catch {
      /* Keep preview failures local. */
    }
  }
  return null;
}

/**
 * A discovered session plus the provider that discovered it. The tag is what
 * lets the list route send a preview read to one provider instead of trying all
 * five, and supplies routing metadata when the stored record has none.
 */
type DiscoveredSession = {
  sessionId: string;
  folder: string;
  displayFolder: string;
  filePath: string;
  createdAt: Date;
  updatedAt: Date;
  providerKind: string;
};

/**
 * A folder's slash commands and plugins, or empty lists when there is no
 * folder or the scan fails — for responses that carry them as an extra, where
 * a broken plugin dir must not fail the request.
 */
function commandsAndPluginsOrEmpty(folder: string | undefined | null, scope?: SpaceAgentScope): { slashCommands: any[]; plugins: any[] } {
  try {
    if (folder) {
      const { slashCommands, plugins } = getCommandsAndPluginsForDirectory(folder, scope);
      return { slashCommands, plugins };
    }
  } catch {}
  return { slashCommands: [], plugins: [] };
}

/** The agent scope of the space a chat lives in — what its command listing must respect. */
function scopeOfChat(chatId: string): SpaceAgentScope | undefined {
  try {
    return getSpace(spaceOfChat(chatId))?.agentScope;
  } catch {
    return undefined;
  }
}

/**
 * App plugins as a chat in this scope sees them: a plugin the space's agent
 * scope leaves out is not loaded there, so it is not listed either (the UI
 * builds command autocomplete from this list).
 */
function scopeAppPlugins<T extends { plugins: { id: string }[] }>(data: T, scope: SpaceAgentScope | undefined): T {
  if (!scope?.plugins) return data;
  return { ...data, plugins: data.plugins.filter((plugin) => appPluginInScope(scope, plugin.id)) };
}

/** The agent scope of a `?space=` a new-chat request names, if it is a real space. */
function scopeOfQuery(raw: unknown): SpaceAgentScope | undefined {
  return typeof raw === "string" && raw ? getSpace(raw)?.agentScope : undefined;
}

/**
 * Discover sessions across all registered providers.
 * Merges results, sorts globally by mtime DESC, and paginates.
 */
async function discoverSessionsPaginated(limit: number, offset: number): Promise<{ sessions: DiscoveredSession[]; total: number; warnings: string[] }> {
  const providers = getSessionProviders();
  if (providers.length === 1 && providers[0].eligibleDiscoveryPages && limit !== Number.MAX_SAFE_INTEGER) {
    // Only a provider contract can certify unreturned rows and total. Claude
    // derives eligible cwd from directories before slicing, and resolves
    // worktree data only for the requested page.
    const provider = providers[0];
    const page = await provider.discoverSessions({ limit, offset });
    const expected = Math.min(limit, Math.max(0, page.total - offset));
    if (page.sessions.length === expected && page.sessions.every((s) => s.folder && !isIgnoredProjectFolder(s.folder))) {
      // Same warning lines the drain (`discoverChatCorpus`) would report.
      const warnings: string[] = [];
      if (page.partial || provider.discoveryIncomplete) warnings.push(`${provider.kind}: discovery coverage incomplete`);
      if (page.warnings) warnings.push(...page.warnings.map((w) => `${provider.kind}: ${w}`));
      return { sessions: page.sessions.map((s) => ({ ...s, providerKind: provider.kind })), total: page.total, warnings };
    }
    // A capped/violating adapter must not underfill a window. Whole-corpus
    // requests always use the drain below, even for opted-in adapters.
  }
  const { sessions, warnings } = await discoverChatCorpus(providers);
  return { sessions: sessions.slice(offset, offset + limit), total: sessions.length, warnings };
}

/** Warning lines a list response carries at most; the rest are summarised. */
const LIST_WARNINGS_MAX = 20;

/** The optional `partial`/`warnings` fields of a list response: absent when discovery was complete. */
function discoveryCoverage(warnings: string[]): { partial?: true; warnings?: string[] } {
  if (warnings.length === 0) return {};
  const unique = [...new Set(warnings)];
  const shown = unique.slice(0, LIST_WARNINGS_MAX);
  if (unique.length > shown.length) shown.push(`…and ${unique.length - shown.length} more`);
  return { partial: true, warnings: shown };
}

// ── Chats a Callboard restart cut off (services/interrupted-runs.ts) ──
// Before `/:id`, so "interrupted" is never read as a chat id.

/** The chat ids of a Continue/Dismiss body, deduplicated — or null when the body is invalid. */
function interruptedBatchIds(body: unknown): string[] | null {
  const chatIds = (body as { chatIds?: unknown } | null)?.chatIds;
  if (!Array.isArray(chatIds) || chatIds.length === 0 || chatIds.length > MAX_INTERRUPTED_BATCH) return null;
  if (chatIds.some((id) => typeof id !== "string" || id.length === 0)) return null;
  return [...new Set(chatIds as string[])];
}

chatsRouter.get("/interrupted", (_req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'List chats a Callboard restart cut off'
  // #swagger.description = 'Chats whose run was going when the previous daemon process stopped (a restart, crash or power loss), and that nobody has continued or dismissed since. Grouped by lineage root. Each item carries the estimated cut-off time, the tool call that was left without a result (when the transcript shows one), and the exact prompt Continue would send it now. Job chats, archived trees, retired harnesses and native Codex children are never listed.'
  /* #swagger.responses[200] = { description: "InterruptedRunsResponse: { groups: [{ rootChatId, rootTitle, chats: InterruptedChatItem[] }], total }" } */
  try {
    res.json(listInterrupted());
  } catch (err: any) {
    log.error(`Listing interrupted chats failed: ${err.message}`);
    res.status(500).json({ error: "Failed to list interrupted chats" });
  }
});

chatsRouter.post("/interrupted/continue", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Continue chats a Callboard restart cut off'
  // #swagger.description = 'Validates now and starts the accepted chats in the background: leaves first (a chat resumes before the chats waiting on it), up to three at a time and one depth per wave, two seconds apart. Each start runs every check a send does (branch drift is never acknowledged); a refusal leaves the chat listed with continueError. A chat whose relatives were cut off too gets a restart briefing instead of the plain Continue prompt. A chat whose provider process from the previous daemon is still being stopped is skipped as previous_run_alive (retry in a few seconds).'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["chatIds"],
          properties: {
            chatIds: { type: "array", items: { type: "string" }, description: "Chat ids to continue (1–200)" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[202] = { description: "ContinueInterruptedResponse: { accepted: string[], skipped: [{ chatId, reason: not_interrupted | not_found | running | already_continuing | previous_run_alive }] }" } */
  /* #swagger.responses[400] = { description: "chatIds must be a non-empty array of at most 200 strings" } */
  const chatIds = interruptedBatchIds(req.body);
  if (!chatIds) return res.status(400).json({ error: `chatIds must be a non-empty array of at most ${MAX_INTERRUPTED_BATCH} strings` });
  try {
    res.status(202).json(continueInterrupted(chatIds, "user"));
  } catch (err: any) {
    log.error(`Continuing interrupted chats failed: ${err.message}`);
    res.status(500).json({ error: "Failed to continue interrupted chats" });
  }
});

chatsRouter.post("/interrupted/dismiss", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Dismiss chats a Callboard restart cut off'
  // #swagger.description = 'Clears the cut-off flag without resuming. Completion callbacks waiting on a dismissed chat are delivered to their parents as cut off and not resumed, and callbacks held for the dismissed chat itself are delivered now.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["chatIds"],
          properties: {
            chatIds: { type: "array", items: { type: "string" }, description: "Chat ids to dismiss (1–200)" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "DismissInterruptedResponse: { dismissed: string[], skipped: [{ chatId, reason }], settledCallbacks: number }" } */
  /* #swagger.responses[400] = { description: "chatIds must be a non-empty array of at most 200 strings" } */
  const chatIds = interruptedBatchIds(req.body);
  if (!chatIds) return res.status(400).json({ error: `chatIds must be a non-empty array of at most ${MAX_INTERRUPTED_BATCH} strings` });
  try {
    res.json(dismissInterrupted(chatIds));
  } catch (err: any) {
    log.error(`Dismissing interrupted chats failed: ${err.message}`);
    res.status(500).json({ error: "Failed to dismiss interrupted chats" });
  }
});

// Search chat contents using grep for performance
chatsRouter.get("/search", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Search chat contents'
  // #swagger.description = 'Search session transcripts across all providers, and stored chat titles, for a case-insensitive substring. Returns chat-list row IDs: a session a stored chat claims (its session_id or any metadata.session_ids entry) is reported as that chat\'s id, by the same rule GET /chats uses to build rows; a session no record claims is reported as its own id. A title match reports the chat id. With folder, both content and title matches are limited to that folder (and, for Claude Code, its worktrees). partial/warnings report incomplete coverage.'
  /* #swagger.parameters['q'] = { in: 'query', type: 'string', required: true, description: 'Search query string' } */
  /* #swagger.parameters['folder'] = { in: 'query', type: 'string', description: 'Folder to search within' } */
  /* #swagger.responses[200] = { description: "{ chatIds, partial, warnings }: chatIds are chat-list row IDs" } */
  try {
    const query = ((req.query.q as string) || "").trim();
    const folder = (req.query.folder as string) || "";
    if (!query) {
      return res.json({ chatIds: [] });
    }

    // The same record source the list builds rows from, so the IDs returned
    // here are IDs the list can render.
    let fileChats: SharedChat[] = [];
    try {
      fileChats = chatFileService.getAllChats() || [];
    } catch (err) {
      log.error(`Error reading file chats, searching filesystem only: ${err}`);
    }
    const rowIndex = indexStoredChatsBySession(fileChats);

    const discovery = await discoverChatCorpus();
    // Retain the legacy folder endpoint's Claude-only worktree expansion.
    // The tool's `folder` is still an exact cwd intersection in chat-query —
    // matched against the stored record's cwd as well as the browse projection —
    // and worktree expansion there is the separate `repo` parameter, derived
    // from records rather than from a live `.git`. This route is unchanged.
    const folderMatches = new Map<string, boolean>();
    const inFolder = (candidate: string, providerKind: string): boolean => {
      if (candidate === folder) return true;
      if (providerKind !== "claude-code") return false;
      if (!folderMatches.has(candidate)) {
        try {
          const resolved = resolveWorktreeToMainRepoCached(candidate);
          folderMatches.set(candidate, resolved.isWorktree && resolved.mainRepoPath === folder);
        } catch {
          folderMatches.set(candidate, false);
        }
      }
      return folderMatches.get(candidate)!;
    };
    const folderIgnored = !!folder && isIgnoredProjectFolder(folder);
    const selected = folder ? (folderIgnored ? [] : discovery.sessions.filter((s) => inFolder(s.folder, s.providerKind))) : discovery.sessions;
    const matches = await collectContentMatches(query, selected);

    // Session keys are `[provider, sessionId]`; each becomes the row the list
    // shows that session as — and only that, so a hit can never light up a
    // row none of whose sessions matched.
    const chatIds = new Set<string>();
    for (const key of matches.keys) {
      const [, sid] = JSON.parse(key) as [string, string];
      chatIds.add(rowIdForSession(rowIndex, sid));
    }

    // A chat's title is searchable even when no transcript line contains it.
    // Folder scoping follows the content path exactly: a record passes when a
    // session it owns (its row) is among the folder's selected sessions. A
    // record with no discovered session has nothing to resolve worktrees
    // from, so only its stored folder can place it.
    const needle = query.toLowerCase();
    const selectedRows = folder ? new Set(selected.map((s) => rowIdForSession(rowIndex, s.sessionId))) : undefined;
    const discoveredRows = folder ? new Set(discovery.sessions.map((s) => rowIdForSession(rowIndex, s.sessionId))) : undefined;
    for (const chat of fileChats) {
      if (!chat?.id) continue;
      const meta = parseChatMetadata(chat.metadata);
      if (typeof meta.title !== "string" || !meta.title.toLowerCase().includes(needle)) continue;
      if (selectedRows && discoveredRows && !selectedRows.has(chat.id) && (folderIgnored || discoveredRows.has(chat.id) || chat.folder !== folder)) continue;
      chatIds.add(chat.id);
    }

    return res.json({
      chatIds: [...chatIds],
      partial: !!(discovery.warnings.length || matches.warnings.length),
      warnings: [...discovery.warnings, ...matches.warnings],
    });
  } catch (err: any) {
    log.error(`Error searching chats: ${err}`);
    res.status(500).json({ error: "Failed to search chats", details: err.message });
  }
});

// List all chats (pull from log directories, augment with file storage data)
chatsRouter.get("/", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'List all chats'
  // #swagger.description = 'Returns paginated list of chats from filesystem session logs, augmented with file storage metadata. Sorted by most recently updated.'
  /* #swagger.parameters['limit'] = { in: 'query', type: 'integer', description: 'Number of chats per page (default: 20). With includeLineage, counts sidebar tree rows — a parentage group folds into one row and all its members are returned.' } */
  /* #swagger.parameters['offset'] = { in: 'query', type: 'integer', description: 'Offset for pagination (default: 0). Same unit as limit: chats normally, tree rows with includeLineage.' } */
  /* #swagger.parameters['bookmarked'] = { in: 'query', type: 'string', description: 'Filter to only bookmarked chats when set to true' } */
  /* #swagger.parameters['excludeTriggered'] = { in: 'query', type: 'string', description: 'Exclude triggered/agent chats from results when set to true. Native Codex children (subagents a parent Codex thread spawned; read-only in Callboard) are excluded too. Returns LIMIT non-triggered chats so the list always has content.' } */
  /* #swagger.parameters['includeLineage'] = { in: 'query', type: 'string', description: 'When true, limit/offset count sidebar tree rows (chats sharing a parentage root fold into one row, every member of a windowed row is returned) so the tree view always gets a full page of visible rows. Tree relatives without a session in the window are appended flagged with _lineage_appended; they do not count toward pagination.' } */
  /* #swagger.parameters['includePinned'] = { in: 'query', type: 'string', description: "When true, chats whose metadata carries pinned:true are appended even when they fall outside the pagination window, flagged with _pinned_appended; like lineage relatives they do not count toward pagination or hasMore. Purely additive — every other filter on the request still applies, so a pinned chat the cardLifecycle scope, excludeTriggered or bookmarked drops stays dropped. A pinned chat already on the page is not appended a second time." } */
  /* #swagger.parameters['includeFoldered'] = { in: 'query', type: 'string', description: "When true, root chats whose metadata names a sidebar folder (metadata.sidebarFolder) are appended even when they fall outside the pagination window, flagged with _folder_appended, so a sidebar folder section shows its whole membership. Appended before the lineage pass, so with includeLineage each appended root brings its tree. Like includePinned: purely additive, every other filter still applies, rows already returned are not appended twice, and nothing appended moves pagination or hasMore. Child chats are never appended for their folder." } */
  /* #swagger.parameters['cardLifecycle'] = { in: 'query', type: 'string', description: "Scope the list by the lifecycle of the card each chat belongs to: all (default, no scoping), unarchived (everything EXCEPT archived trees — those of closed or hidden cards, and those whose non-card root (triggered, job-step) carries metadata.treeArchived; chats on no card are otherwise included, and a job step parked on an approval is admitted even from an archived tree; this is the scope the sidebar asks for when its Archived toggle is off), active (only chats whose lineage root is an OPEN, visible card, plus every chat in those trees) or inactive (the complement of active: chats on the tree of a CLOSED or hidden card, plus chats that are on no card at all). active/inactive are retained for client bundles older than the unarchived scope. Native Codex descendants inherit card membership through discovered lineage without requiring their own stored record; a discovered session with no stored record is admitted by unarchived and by neither active nor inactive." } */
  /* #swagger.parameters['cardsOnly'] = { in: 'query', type: 'string', description: 'Back-compatible alias for cardLifecycle=active, kept for persisted prefs and older client bundles. Ignored when cardLifecycle is given.' } */
  /* #swagger.parameters['cached'] = { in: 'query', type: 'string', description: 'Set to false to bypass cache and force fresh data' } */
  /* #swagger.parameters['space'] = { in: 'query', type: 'string', description: "Scope the list to one space (a space id) or every space (all). A chat's space is its lineage root's metadata.spaceId (default when absent); a discovered session with no record resolves through folder rules. Filtering happens before pagination, and every append pass (lineage, pinned) re-applies it. When given (including all), each row carries spaceId. Omitted = unscoped, the response older bundles have always had." } */
  /* #swagger.responses[200] = { description: "Paginated chat list with hasMore, total, windowRows, and stale fields, plus partial/warnings when transcript discovery could not cover the whole corpus. Each chat whose lineage root is archived (by card state or the chat-level metadata.treeArchived flag) carries archived: true, computed per response — only when the request also asked for includeLineage or a cardLifecycle scope, which is what builds the lineage the verdict needs." } */
  try {
    // Check cache (stale-while-revalidate)
    const bypassCache = req.query.cached === "false";
    // Every query param that changes the body belongs in here: an entry keyed
    // without one is served to requests that did send it, and vice versa.
    const cacheKey = `${req.query.limit || ""}:${req.query.offset || ""}:${req.query.bookmarked || ""}:${req.query.excludeTriggered || ""}:${req.query.includeLineage || ""}:${req.query.cardsOnly || ""}:${req.query.cardLifecycle || ""}:${req.query.includePinned || ""}:${req.query.space || ""}:${req.query.includeFoldered || ""}`;
    const now = Date.now();

    if (!bypassCache) {
      const cached = chatListCache.get(cacheKey);
      if (cached) {
        const age = now - cached.createdAt;
        if (age < CHAT_LIST_CACHE_TTL) {
          return res.json({ ...cached.data, stale: false });
        }
        if (age < CHAT_LIST_CACHE_MAX_AGE) {
          return res.json({ ...cached.data, stale: true });
        }
      }
    }
    // Get all file chats for augmentation lookup (may be empty if no file storage)
    let fileChats: any[] = [];
    try {
      fileChats = chatFileService.getAllChats() || [];
    } catch (err) {
      log.error(`Error reading file chats, continuing with filesystem only: ${err}`);
    }

    // Create lookup map for file data by session ID
    const fileChatsBySessionId = new Map<string, any>();
    /**
     * The pinned records, collected here rather than re-scanned later.
     *
     * A second pass would be a second `JSON.parse` of every stored record's
     * metadata, on the sidebar's polled hot path, to answer a question this
     * loop has the parsed object in hand for. Unconditional because the test
     * is one property read on an object that already exists — cheaper than
     * threading the `includePinned` flag up here to gate it.
     *
     * A record whose metadata will not parse is not pinned, which is the same
     * answer the discarded `isPinned` helper's catch gave.
     */
    const pinnedFileChats: any[] = [];
    /**
     * Root records filed into a sidebar folder, collected in the same pass and
     * for the same reason as {@link pinnedFileChats}. Roots only: a child's
     * folder is ignored for grouping, so appending it would fetch a row the
     * sidebar files nowhere in particular.
     */
    const folderedFileChats: any[] = [];
    /**
     * Each record's parsed metadata, from the one parse this loop already
     * does. augmentSession runs per discovered session — every session, on
     * the sidebar's over-fetching default — and reuses it rather than
     * parsing the record again. Read-only: augmentSession copies before it
     * changes anything.
     */
    const fileMetaByChat = new Map<any, Record<string, any>>();
    /**
     * Job-step records as `[chatId, runId]`, collected in the same pass and for
     * the same reason as {@link pinnedFileChats}: the `unarchived` scope's
     * parked-approval carve-out needs them, and a second loop would be a
     * second parse of every record's metadata.
     */
    const jobStepChats: [string, string][] = [];

    for (const chat of fileChats) {
      // Index by session_id and every metadata.session_ids entry — the list's
      // row-ID rule, shared with GET /chats/search (see chat-row-index.ts).
      const meta = parseChatMetadata(chat?.metadata);
      indexChatSessions(fileChatsBySessionId, chat, meta);
      if (meta.pinned === true && chat?.id) pinnedFileChats.push(chat);
      if (chat?.id && readSidebarFolder(meta) !== undefined && isSidebarFolderEligible(meta, chat.id)) folderedFileChats.push(chat);
      fileMetaByChat.set(chat, meta);
      if (typeof meta.jobRunId === "string" && meta.jobRunId && chat?.id) jobStepChats.push([chat.id, meta.jobRunId]);
    }

    // Handle pagination
    // A negative limit or offset used to reach the slices below as-is.
    const limit = parseIntParam(req.query.limit, { default: 20, min: 1 });
    const offset = parseIntParam(req.query.offset, { default: 0, min: 0 });
    const bookmarkedFilter = req.query.bookmarked === "true";
    const excludeTriggered = req.query.excludeTriggered === "true";
    const includeLineage = req.query.includeLineage === "true";
    /**
     * Append pinned chats that fall outside the pagination window.
     *
     * Additive and nothing else. Pinning is a *place* in the sidebar, not a
     * scope: the rows a request would have returned anyway are unchanged, and
     * an older bundle that never sends this sees the response it always did.
     *
     * It exists because sectioning alone cannot deliver the feature. The
     * sidebar fetches a page of the most recently updated chats and partitions
     * what it got; pin something and leave it a week and it falls out of that
     * window, at which point the Pinned section it was pinned into is empty.
     * `includeLineage` already had this problem and solved it the same way, so
     * this follows that precedent rather than inventing a second one.
     *
     * What it is NOT is an exemption. Every other filter on the request still
     * applies — see {@link appendableRow} — so a pinned chat on an archived
     * card stays out of a `cardLifecycle=unarchived` list. That is deliberate:
     * the scope is the complement of the sidebar's dim, and one pinned row
     * smuggled past it would put a faded row in a view whose whole claim is
     * that it has none.
     */
    const includePinned = req.query.includePinned === "true";
    /**
     * Append root chats filed into a sidebar folder from outside the window —
     * {@link includePinned}'s reasoning, applied to folders. A folder section
     * is a place the user put chats, and one that loses members as they age
     * past the first page is not a place. Additive and re-guarded exactly as
     * the pinned append is (see {@link appendableRow}).
     */
    const includeFoldered = req.query.includeFoldered === "true";
    /**
     * The lifecycle scope this request asks for.
     *
     * `cardsOnly=true` is the same question in the old vocabulary and stays a
     * pure alias for `active`, because it is persisted in browser localStorage
     * and sent by client bundles older than this daemon — dropping it would
     * silently widen those sidebars from "open cards" to everything. An
     * explicit `cardLifecycle` wins when both are present.
     *
     * `unarchived` is the sidebar's scope since "archived" was narrowed to mean
     * *on an archived card* rather than *not on an open one*. It was ADDED
     * rather than folded into `active` for the same back-compat reason: an
     * older bundle sending `active` (or `cardsOnly`) must keep getting open-card
     * trees and nothing else, and `cardsOnly` would become a lie the moment
     * `active` admitted chats that are on no card at all. `active` and
     * `inactive` are therefore unreachable from this UI and still supported.
     *
     * Anything unrecognised degrades to `all` rather than 400: this is a view
     * scope, and answering an unknown scope with an error would break a
     * sidebar over a typo where showing everything merely ignores it.
     */
    const rawLifecycle = typeof req.query.cardLifecycle === "string" ? req.query.cardLifecycle : undefined;
    const cardLifecycleFilter: "all" | "active" | "inactive" | "unarchived" =
      rawLifecycle === "active" || rawLifecycle === "inactive" || rawLifecycle === "unarchived"
        ? rawLifecycle
        : rawLifecycle === "all"
          ? "all"
          : req.query.cardsOnly === "true"
            ? "active"
            : "all";
    const scopedByCardLifecycle = cardLifecycleFilter !== "all";

    const spaceScope = parseSpaceScope(req.query.space);
    const spaceFiltering = spaceScope !== undefined && spaceScope !== ALL_SPACES;

    // When filtering by bookmarks or excluding triggered chats, we need to fetch
    // more sessions than requested since we filter after augmentation (the triggered
    // flag lives in chat file metadata). For bookmarks, fetch all. For excludeTriggered,
    // over-fetch to ensure we get enough non-triggered results. includeLineage also
    // needs the full session list so out-of-window tree relatives can be augmented,
    // and includePinned for the same reason: a pinned chat is appended precisely
    // when it is NOT in the window, so its session is never in a paged fetch.
    const needsPostFilter =
      bookmarkedFilter || excludeTriggered || includeLineage || scopedByCardLifecycle || includePinned || includeFoldered || spaceFiltering;
    const fetchLimit = needsPostFilter ? Number.MAX_SAFE_INTEGER : limit;
    const fetchOffset = needsPostFilter ? 0 : offset;
    //
    // Discovery runs before the card membership below (and awaits — it is
    // async and shared, never a blocking walk): it also refreshes the Codex
    // rollout memo that membership's native-lineage evidence reads synchronously.
    const { sessions: discoveredSessions, total: rawTotal, warnings: discoveryWarnings } = await discoverSessionsPaginated(fetchLimit, fetchOffset);
    // Lineage index over file-storage chats — built for the tree view (row
    // pagination + the lineage-append pass below) and for the card-lifecycle
    // filter, which walks it to pull in the descendants of card members.
    // One metadata parse per chat, memoized root resolution.
    const cardMembership = includeLineage || scopedByCardLifecycle ? createCardMembership(fileChats) : null;
    const lineageIndex = cardMembership?.index ?? null;
    const fileChatsById = new Map(fileChats.map((chat) => [chat.id, chat]));

    /**
     * The space scope, and the resolver behind it. `space=all` still builds the
     * resolver — rows carry `spaceId` so the "All" view can chip them — but
     * filters nothing. A space's chats are those whose lineage ROOT resolves to
     * it (see space-membership.ts), so the walk reuses the card lineage index
     * when the request built one and builds a plain one otherwise.
     */
    let spaceResolver: SpaceResolver | null = null;
    if (spaceScope !== undefined) {
      const index = lineageIndex ?? buildLineageIndex(fileChats);
      spaceResolver = createSpaceResolver({
        existingRootIdOf: index.existingRootIdOf,
        storedById: fileChatsById,
        metaOf: (chat) => fileMetaByChat.get(chat),
      });
    }
    const spaceAdmits = (chatId: string, folder?: string | null): boolean => !spaceFiltering || spaceResolver!.admits(spaceScope, chatId, folder);

    /**
     * Per-request memo of the job runs this response has had to open, keyed by
     * runId. `null` records a run whose file is gone, so a pruned run costs one
     * read and not one per row that still names it.
     *
     * Shared by the `unarchived` scope's carve-out, the triggered-filter
     * carve-out and the needs-you stamp below, in that order: whatever an
     * earlier pass had to resolve, a later one reuses.
     *
     * Reached only when `anyApprovalParked`. Past that gate it is one read per
     * distinct `jobRunId` among the rows examined, never one per row and never
     * bounded by the size of the run store. How many rows get examined depends
     * on the path, and the wide one is the *default*: `fetchLimit` above jumps
     * to Number.MAX_SAFE_INTEGER (every discovered session) whenever
     * `needsPostFilter` is set, and `excludeTriggered` alone
     * sets it — so the sidebar's ordinary request examines the whole discovered
     * list, not a page. Only the unfiltered path examines just the page.
     */
    const runCache = new Map<string, { status: string; latestChatId?: string } | null>();
    const resolveRun = (runId: string) => {
      if (!runCache.has(runId)) {
        const run = getRun(runId);
        runCache.set(runId, run ? { status: run.status, latestChatId: latestRunChatId(run) } : null);
      }
      return runCache.get(runId)!;
    };

    /**
     * Every archived lineage root, by either representation — see
     * `rootIsArchived`. Read by the `unarchived` scope and by the per-row
     * `archived` annotation, so the two cannot disagree about a tree; memoized
     * so a request that needs both pays for one pass.
     *
     * Null when the request built no card membership — it asked for neither
     * `includeLineage` nor a lifecycle scope. Answering "archived" needs the
     * whole corpus's lineage, and building it only for an annotation would put
     * a full-corpus pass on every request from a caller that never asked for
     * trees (older bundles, plain API clients). The sidebar always sends
     * includeLineage, so it always gets the annotation.
     */
    let archivedRootsMemo: { roots: Set<string>; rootOf: (chatId: string) => string } | null = null;
    const archivedLineage = () => {
      if (!cardMembership) return null;
      archivedRootsMemo ??= {
        roots: archivedRootIdsOf(
          fileChats,
          cardMembership.index.existingRootIdOf,
          (id) => cardMembership.roots.has(id),
          (chat) => fileMetaByChat.get(chat),
        ),
        rootOf: cardMembership.index.existingRootIdOf,
      };
      return archivedRootsMemo;
    };

    /**
     * The chats job runs are parked on for approval — one per run, the run's
     * latest chat. Empty, with no run file read, when nothing is parked, which
     * is very nearly always. See the `unarchived` carve-out below.
     */
    const parkedApprovalRowIds = (): Set<string> => {
      const ids = new Set<string>();
      if (!hasParkedApprovals()) return ids;
      for (const [chatId, runId] of jobStepChats) {
        const run = resolveRun(runId);
        if (run && run.status === "waiting_approval" && run.latestChatId === chatId) ids.add(chatId);
      }
      return ids;
    };

    /**
     * Whether the card-lifecycle scope admits a chat id — null when the scope
     * is off. Membership is derived from the tree — existingRootIdOf walks
     * parent pointers (and job-step chats' stamped rootChatId) to the highest
     * surviving root, whose own record says whether its card is open, closed or
     * hidden.
     *
     * `active` is the old `cardsOnly` set exactly: chats whose root is an
     * open, visible card. `inactive` is its complement over the enriched
     * lineage (including discovered native Codex descendants) — a closed card's tree, a hidden card's tree, and chats whose
     * root is not a card at all (triggered or job-step roots). That last group
     * belongs in "inactive" rather than nowhere: with 804 of 805 cards closed
     * on the data dir this was diagnosed against, a filter that also hid every
     * card-less chat would answer "show me the inactive ones" with a list that
     * omits most of what the user is looking at.
     *
     * `unarchived` divides the same lineage on the other question — "is this
     * chat's root ARCHIVED" — and asks it of every root, card or not. A card
     * root is archived when its card is closed or hidden; any other root
     * (`isCardEligible` refuses triggered and job-step roots) when it carries
     * the chat-level `metadata.treeArchived` flag. Both are read through
     * `rootIsArchived`, so the sidebar's dim and this scope cannot pick
     * different representations. A card-less tree nobody archived is admitted,
     * which is the reason the scope exists: under `active` those chats were
     * removed from the sidebar again the instant "Show triggered chats"
     * admitted them.
     *
     * `active`/`inactive` are unchanged: they are card questions for bundles
     * that predate per-chat archive, so the flag does not enter them — a
     * card-less tree stays in `inactive` whether or not it is archived.
     *
     * One exception inside `unarchived`: the single row a job run is parked on
     * for approval is admitted even from an archived tree. It is the sidebar's
     * only signal that a run is waiting on the user, and the triggered filter
     * makes the same carve-out for the same reason (see
     * `survivesTriggeredFilter`).
     *
     * A predicate rather than a Set because the two scopes disagree about ids
     * nobody has a record for. An allow set can only ever be built by walking
     * `lineageIndex.byId`, which is STORED records — so a session discovered
     * under `~/.claude/projects/` with no `~/.callboard/chats/<id>.json` is in
     * neither the `active` set nor the `inactive` one and is dropped whatever
     * the caller asked for (pinned by the "inactive is the complement over
     * chats that have a record" test). Such a chat has no card, so `unarchived`
     * must admit it — and it does, by being a DENY set: not knowing an id means
     * not knowing it to be archived.
     */
    let cardScopeAdmits: ((chatId: string) => boolean) | null = null;
    if (scopedByCardLifecycle && lineageIndex) {
      if (cardLifecycleFilter === "unarchived") {
        const archivedRoots = archivedLineage()!.roots;
        const parkedRowIds = parkedApprovalRowIds();
        const archivedChatIds = new Set<string>();
        for (const chat of lineageIndex.byId.values()) {
          if (parkedRowIds.has(chat.id)) continue;
          if (archivedRoots.has(lineageIndex.existingRootIdOf(chat.id))) archivedChatIds.add(chat.id);
        }
        cardScopeAdmits = (chatId) => !archivedChatIds.has(chatId);
      } else {
        const openRootIds = new Set<string>();
        for (const chat of fileChats) {
          // Only the highest existing eligible ancestor can be a card. Using
          // existingRootIdOf (rather than the sidebar's synthetic dangling row
          // key) promotes surviving descendants after a parent is deleted.
          if (cardMembership?.roots.has(chat.id) && !cardIsArchived(chat)) openRootIds.add(chat.id);
        }
        const scopedChatIds = new Set<string>();
        for (const chat of lineageIndex.byId.values()) {
          const onActiveCard = openRootIds.has(lineageIndex.existingRootIdOf(chat.id));
          if (onActiveCard === (cardLifecycleFilter === "active")) scopedChatIds.add(chat.id);
        }
        cardScopeAdmits = (chatId) => scopedChatIds.has(chatId);
      }
    }

    /**
     * The bookmark verdict, read from the file record — the only place the flag
     * lives. Shared by the two passes that need it (the session-id set below,
     * and the lineage-append guard further down) so a chat cannot be starred
     * for one and unstarred for the other.
     */
    const isBookmarked = (chat: { metadata?: string | null } | undefined): boolean => parseChatMetadata(chat?.metadata).bookmarked === true;

    // Build set of bookmarked session IDs when filtering
    let bookmarkedSessionIds: Set<string> | null = null;
    if (bookmarkedFilter) {
      bookmarkedSessionIds = new Set<string>();
      for (const [sessionId, fileChat] of fileChatsBySessionId) {
        if (isBookmarked(fileChat)) bookmarkedSessionIds.add(sessionId);
      }
    }

    // Root card eligibility comes from stored records; native descendants
    // inherit membership through the enriched lineage index. Filter before
    // replay/preview enrichment, including sessions with no persisted chat.
    // The space filter runs here too, BEFORE pagination, so a page is filled
    // from the space's own chats rather than thinned after the fact.
    const paginatedSessions =
      cardScopeAdmits || spaceFiltering
        ? discoveredSessions.filter((s) => {
            const fileChat = fileChatsBySessionId.get(s.sessionId);
            const id = fileChat?.id ?? s.sessionId;
            if (cardScopeAdmits && !cardScopeAdmits(id)) return false;
            return spaceAdmits(id, fileChat?.folder ?? s.folder);
          })
        : discoveredSessions;

    // Which provider discovered each session log, so a deferred preview read
    // can go straight to its owner. Keyed by path because that is all a
    // finished row still carries by the time the preview is read.
    const providerKindByLogPath = new Map<string, string>();
    for (const s of discoveredSessions) providerKindByLogPath.set(s.filePath, s.providerKind);

    /**
     * The parsed object each row's `metadata` string was serialized from, so
     * the triggered filter reads it instead of parsing the string back. The
     * lineage append's bare-record fallback, and augmentSession's own catch
     * fallback, have no entry; the filter parses those as before.
     */
    const rowMeta = new WeakMap<object, Record<string, any>>();
    const survivesTriggered = (chat: any): boolean => survivesTriggeredFilter(chat, rowMeta.get(chat));

    /**
     * Build a response row for a discovered session.
     *
     * Deliberately does no lifecycle/transcript replay (only bounded cached
     * native metadata reads): `needsPostFilter` over-fetches
     * every session (the triggered/bookmarked flags live in chat-file metadata,
     * and lineage/cards need the whole list to walk), so this runs thousands of
     * times per request while ~20 rows are returned. The one expensive part —
     * the first-user-message preview — is split into {@link attachPreview},
     * which runs after filtering *and* pagination.
     */
    // FOLLOW-UP (M-16 residual): discovery is async and shared, but the work
    // per row below — augmentation, then the lineage/card/space passes and
    // pagination — still runs synchronously over every discovered session when
    // a post-filter forces a whole-corpus fetch (the sidebar's default). At
    // ~20k transcripts that is ~100-270 ms of event-loop time per uncached
    // request (`cached=false` bypasses the list cache). It does not grow with
    // concurrency, but it should be sliced (yield between batches) or
    // memoized per discovery listing.
    //
    // Known limit of the discovery budget (not redesigned): the Claude walk
    // shares its entry budget fairly between project dirs, but each dir gets
    // at least 16 entries per round and the newest dirs are read first, so
    // ~30k tiny junk project dirs can still use up the budget before older
    // real dirs are reached. Setting that up takes a shell running as the
    // user, and the response is then flagged `partial` with a warning.
    const augmentSession = (s: (typeof paginatedSessions)[0]) => {
      // Try to find by session ID (may not exist in file storage - that's fine)
      const fileChat = fileChatsBySessionId.get(s.sessionId);

      // Get cached git info using the original folder (may be a worktree) for correct branch
      const gitInfo = getCachedGitInfo(s.folder);

      if (fileChat) {
        // Merge session_ids in metadata (the preview is folded in later, by
        // attachPreview, for the rows this request actually returns). Built
        // on the parsed object end to end; JSON.stringify happens once.
        let metadata: string;
        let parsed: Record<string, any> | undefined;
        try {
          const meta = fileMetaByChat.get(fileChat) ?? parseChatMetadata(fileChat.metadata);
          // A copy: `meta` is shared with every other session of this record.
          const sessionIds = Array.isArray(meta.session_ids) ? [...meta.session_ids] : [];
          if (!sessionIds.includes(s.sessionId)) {
            sessionIds.push(s.sessionId);
          }
          const built = nativeMetadata(s.filePath, s.sessionId, withSessionProviderMeta({ ...meta, session_ids: sessionIds }, s.providerKind), false);
          metadata = JSON.stringify(built);
          parsed = built;
        } catch {
          metadata = withSessionProvider(JSON.stringify({ session_ids: [s.sessionId] }), s.providerKind);
        }
        // Augment with file storage data while keeping filesystem as source of truth for timestamps
        const row = {
          ...fileChat,
          // Keep original folder (may be a worktree) — logs are stored under this path
          folder: s.folder,
          // Resolved main repo path for display/grouping in the UI
          displayFolder: s.displayFolder,
          // Keep filesystem timestamps as they're more accurate for actual activity
          created_at: s.createdAt.toISOString(),
          updated_at: s.updatedAt.toISOString(),
          // Ensure session info from filesystem
          session_id: s.sessionId,
          session_log_path: s.filePath,
          // Add git information
          is_git_repo: gitInfo.isGitRepo,
          git_branch: gitInfo.branch,
          metadata,
          _augmented_from_file: true,
        };
        if (parsed) rowMeta.set(row, parsed);
        return row;
      } else {
        // No file record found, create from filesystem only - this is normal
        const parsed = nativeMetadata(s.filePath, s.sessionId, withSessionProviderMeta({ session_ids: [s.sessionId] }, s.providerKind), false);
        const row = {
          id: s.sessionId,
          // Keep original folder (may be a worktree)
          folder: s.folder,
          // Resolved main repo path for display/grouping in the UI
          displayFolder: s.displayFolder,
          session_id: s.sessionId,
          session_log_path: s.filePath,
          metadata: JSON.stringify(parsed),
          created_at: s.createdAt.toISOString(),
          updated_at: s.updatedAt.toISOString(),
          // Add git information
          is_git_repo: gitInfo.isGitRepo,
          git_branch: gitInfo.branch,
          _from_filesystem: true,
        };
        rowMeta.set(row, parsed);
        return row;
      }
    };

    /**
     * Fold the session log's first user message into a finished row's metadata
     * — the other half of {@link augmentSession}, and the only part of building
     * a row that opens a session file.
     *
     * Runs on returned rows only. Gated on `session_log_path`, which is set
     * exactly when a row was built from a discovered session: stored chat
     * records always carry `null` there, so the lineage-append pass's bare
     * `{...fileChat}` fallback stays preview-less, as it always has.
     *
     * Nothing in this route filters or sorts on the preview — the post-filters
     * read `metadata.triggered`/`bookmarked`, pagination reads chat ids — so
     * reading it last is a reordering of I/O, not of rows.
     */
    const attachPreview = (chat: any) => {
      // Reconcile only returned legacy rows, not the over-fetched list.
      // A discovered historical log alone cannot establish a multi-session
      // chat's owner.
      const stored = fileChatsById.get(chat.id);
      const original = parseChatMetadata(stored?.metadata);
      const listed = parseChatMetadata(chat.metadata);
      if (stored && original.provider == null) {
        const resolved = findChat(chat.id, false);
        if (resolved) {
          const routing = parseChatMetadata(resolved.metadata);
          delete listed.provider;
          if (routing.provider != null) listed.provider = routing.provider;
          chat = {
            ...chat,
            metadata: JSON.stringify(listed),
            session_log_path: resolved.session_log_path,
            ...(resolved._provider_resolution_error && { _provider_resolution_error: resolved._provider_resolution_error }),
          };
        }
      }
      const logPath = chat.session_log_path;
      if (typeof logPath !== "string" || !logPath) return chat;
      const meta = parseChatMetadata(chat.metadata);
      const preview = getFirstUserMessage(logPath, 200, typeof meta.provider === "string" ? meta.provider : providerKindByLogPath.get(logPath));
      if (!preview) return chat;
      return { ...chat, metadata: JSON.stringify({ ...meta, preview }) };
    };

    /**
     * Is any run at all parked on an approval right now?
     *
     * Read once per request, and the gate on every run-file read below. When
     * nothing is parked — very nearly always — no row can be a representative,
     * so both passes fall through on metadata alone and touch no run files.
     *
     * The map behind this is complete rather than warm: job-runner seeds it at
     * boot from `listResumableRuns`, which returns every non-terminal run. It
     * answers "is anything parked", never "is THIS row the one" — that stays a
     * question for the run file, so a stale entry costs a wasted scan and
     * cannot put the badge on the wrong row.
     */
    const anyApprovalParked = hasParkedApprovals();

    /**
     * Is this row the single row that should carry "needs you"?
     *
     * "Waiting on your approval" is a property of the *run*, and a run owns
     * every chat it has ever opened — a step per attempt, a chat per parallel
     * branch, plus the notifier's. Painting all of them would flag a dozen rows
     * for one decision, none of which is more the place to make it than any
     * other, so the run elects one representative and only that row is flagged.
     */
    const isParkedApprovalRow = (chat: any, meta: any): boolean => {
      const runId = typeof meta.jobRunId === "string" ? meta.jobRunId : "";
      if (!runId) return false;
      const run = resolveRun(runId);
      return !!run && run.status === "waiting_approval" && run.latestChatId === chat.id;
    };

    /**
     * Does this row survive the triggered filter?
     *
     * Yes if it is not a triggered chat at all — and yes, too, if it is the one
     * row a job run is waiting on.
     *
     * Every job-step session is spawned with `triggered: true`, and "show
     * triggered chats" is off by default, so without this carve-out the filter
     * would remove precisely the rows the approval badge exists to surface and
     * the signal would be reachable only by users who had opted in. A run
     * parked on your signoff is not background automation, which is the thing
     * the filter is for.
     *
     * Order is untouched: re-admission is a predicate inside the existing
     * single filtering pass, not an append.
     */
    const survivesTriggeredFilter = createTriggeredPredicate(isParkedApprovalRow);

    const dropTriggered = (chats: any[]): any[] => chats.filter(survivesTriggered);

    /**
     * Flag the one row a job run is waiting on — the sidebar's only signal that
     * a run is parked on your approval while you are working somewhere else.
     *
     * Sibling of {@link attachPreview}: computed per response, never stored, so
     * it cannot go stale in a chat record the way a written copy would.
     *
     * Only `jobRunNeedsYou` is stamped, and only on the representative. The
     * run's status is deliberately *not* attached to every job row: no chat-row
     * consumer reads it, and the frontend cannot derive representativeness from
     * it anyway, since no single row can see the others. The identically-named
     * key on the `chat_metadata_updated` stream event is a different payload
     * with a live consumer and is unaffected.
     */
    const attachJobNeedsYou = (chat: any) => {
      if (!anyApprovalParked) return chat;
      // The lineage-append pass emits `{...fileChat}` for a relative with no
      // session in the window, bypassing augmentSession's normalisation, so a
      // corrupt record does reach here — parseChatMetadata answers `{}` for it,
      // which names no run, and the row passes through unflagged.
      const meta = parseChatMetadata(chat.metadata);
      if (!isParkedApprovalRow(chat, meta)) return chat;
      return { ...chat, metadata: JSON.stringify({ ...meta, jobRunNeedsYou: true }) };
    };

    /**
     * Stamp `archived: true` on a row whose lineage root is archived, by either
     * representation — the sidebar's only way to know a card-less row is
     * archived, since `/api/cards` knows nothing of trees that are not cards.
     *
     * Sibling of {@link attachPreview} and {@link attachJobNeedsYou}: computed
     * per response from the root's record, never stored on the row's own, so
     * archiving a root is reflected on every member without writing to any of
     * them. Absent rather than `false` when not archived, matching the
     * optional-field shape of `Chat` on the wire.
     *
     * Card rows carry it too, though the sidebar still reads their card first:
     * the card index is patched optimistically on archive and is the fresher of
     * the two between polls.
     */
    const attachArchived = (chat: any) => {
      const lineage = archivedLineage();
      if (!lineage || lineage.roots.size === 0 || !lineage.roots.has(lineage.rootOf(chat.id))) return chat;
      return { ...chat, archived: true };
    };

    /**
     * Slice a recency-ordered, already-filtered list into the requested
     * page. Without includeLineage, limit/offset count chats. With
     * includeLineage they count sidebar tree ROWS: chats sharing a
     * parentage root fold into one row, so a page always contributes
     * `limit` visible rows no matter how many chats fold together.
     *
     * Gated on includeLineage, not on the index existing: the card-lifecycle
     * filter builds the same index for its descendant walk, and folding rows
     * for a request that did not ask for lineage would silently drop chats
     * from the page. The sidebar always asks; other API clients need not.
     */
    const paginateWindow = <T>(items: T[], chatIdOf: (item: T) => string): { page: T[]; total: number; windowRows: number } => {
      if (!includeLineage || !lineageIndex) {
        const page = items.slice(offset, offset + limit);
        return { page, total: items.length, windowRows: page.length };
      }
      // Multiple sessions can map to one chat (resume/compaction appends
      // to metadata.session_ids) — keep only the most recent so a folded
      // row can't emit duplicate chat entries (the tree view would render
      // a lineage-less chat as a phantom expandable group).
      const seenIds = new Set<string>();
      const unique = items.filter((item) => {
        const id = chatIdOf(item);
        if (seenIds.has(id)) return false;
        seenIds.add(id);
        return true;
      });
      return paginateTreeRows(unique, (item) => lineageIndex.rootKeyOf(chatIdOf(item)), limit, offset);
    };

    let chatsFromLogs;
    let total: number;
    let windowRows: number;

    if (bookmarkedFilter && bookmarkedSessionIds) {
      // Filter to only bookmarked sessions, then augment and paginate
      const bookmarkedSessions = paginatedSessions.filter((s) => bookmarkedSessionIds!.has(s.sessionId));
      let augmented = bookmarkedSessions.map(augmentSession);
      if (excludeTriggered) {
        augmented = dropTriggered(augmented);
      }
      ({ page: chatsFromLogs, total, windowRows } = paginateWindow(augmented, (c) => c.id));
    } else if (excludeTriggered) {
      // Augment all fetched sessions, drop triggered chats, then paginate —
      // so the window is filled from what's left.
      const augmented = dropTriggered(paginatedSessions.map(augmentSession));
      ({ page: chatsFromLogs, total, windowRows } = paginateWindow(augmented, (c) => c.id));
    } else if (includeLineage || scopedByCardLifecycle || includePinned || includeFoldered || spaceFiltering) {
      // Sessions were over-fetched (for lineage lookup, so the lifecycle filter
      // could run across the whole list, or so the pinned append can find a
      // session for a chat outside the window) — paginate manually, by row for
      // the tree view, augmenting only the windowed sessions. Every reason
      // `needsPostFilter` over-fetches has to be named here too, or the branch
      // below hands back every discovered session as a "page".
      const window = paginateWindow(paginatedSessions, (s) => fileChatsBySessionId.get(s.sessionId)?.id ?? s.sessionId);
      chatsFromLogs = window.page.map(augmentSession);
      ({ total, windowRows } = window);
    } else {
      // Normal path: sessions are already paginated
      chatsFromLogs = paginatedSessions.map(augmentSession);
      total = rawTotal;
      windowRows = chatsFromLogs.length;
    }
    // Computed before either append pass below, and deliberately so: appended
    // rows are extras hanging off the page, not part of it. `total` counts the
    // filtered, paginated set, so appending to `chatsFromLogs` cannot make this
    // claim another page exists — or hide one.
    const hasMore = offset + limit < total;

    // Most recent session per file chat id, for augmenting rows appended
    // outside the pagination window. Shared by both append passes so a chat
    // reached by either one is built from the same session.
    const sessionByChatId = new Map<string, (typeof paginatedSessions)[0]>();
    if (includeLineage || includePinned || includeFoldered) {
      for (const s of paginatedSessions) {
        const fileChat = fileChatsBySessionId.get(s.sessionId);
        if (fileChat && !sessionByChatId.has(fileChat.id)) sessionByChatId.set(fileChat.id, s);
      }
    }

    /**
     * Build a returnable row from a stored record for a chat that is NOT on the
     * page — the shared body of the two append passes below. `null` means the
     * request's own filters exclude it.
     *
     * That re-guarding is the whole point of routing both passes through here.
     * An appended row exists to complete a tree the page touches, or to keep a
     * pinned chat where the user put it; neither is licence to re-admit a chat
     * the caller's filter just excluded, and a response that did so would be
     * dishonest about its own scope. Appending an unstarred relative would
     * smuggle back exactly what "Bookmarked only" drops, and appending an
     * out-of-scope one exactly what the lifecycle filter drops. It costs
     * nothing to tree expansion — opening a group fetches the authoritative
     * tree from GET /chats/:id/tree, which no list filter has ever narrowed.
     *
     * These passes are the only paths in the list route that can emit a chat
     * filesystem discovery did not return, so this is also where discovery's
     * verdict has to be re-applied. A chat on a removed harness has a record
     * but no readable session — appending it would put a row in the sidebar
     * that renders as live and opens to an empty transcript.
     *
     * Chats without a session log yet (e.g. freshly spawned) fall back to the
     * bare file record. For lineage that fallback is the rare case: every scope
     * filter above re-guards, and paginateTreeRows never splits a group across
     * a page boundary, so a discovery-backed relative is normally already ON
     * the page rather than appended to it. It is NOT dead code and not merely
     * defensive — rootKeyOf caps its ascent at MAX_LINEAGE_DEPTH while the
     * relatedIds descent is uncapped, so an unstamped chain
     * (parentChatId/forkedFrom with no rootChatId) longer than that cap keys
     * its deep members on a different row from its shallow ones, and those
     * members are genuinely off-page AND discovery-backed. For pinned chats the
     * fallback is ordinary: pinning a chat that has never opened a session is
     * a thing a user can simply do.
     */
    const appendableRow = (fc: any): any | null => {
      if (isIgnoredProjectFolder(fc.folder)) return null;
      if (cardScopeAdmits && !cardScopeAdmits(fc.id)) return null;
      // A pinned chat in another space is the leak this guards: pins are
      // collected corpus-wide above, before any scope applied.
      if (!spaceAdmits(fc.id, fc.folder)) return null;
      if (bookmarkedFilter && !isBookmarked(fc)) return null;
      if (isRetiredProvider(readProvider(fc))) return null;
      const session = sessionByChatId.get(fc.id);
      const augmented = session ? augmentSession(session) : { ...fc, displayFolder: fc.folder };
      if (excludeTriggered && !survivesTriggered(augmented)) return null;
      return augmented;
    };

    /**
     * Foldered roots the page did not already contain.
     *
     * Runs BEFORE the lineage pass, unlike the pinned append, so that pass
     * treats an appended root as on the page and brings its tree with it: a
     * folder holds whole trees, and a root appended alone would render as a
     * lone row and miscount its section until something else loaded its
     * children. Sorted by recency, as the pinned append is.
     */
    if (includeFoldered && folderedFileChats.length > 0) {
      const alreadyReturned = new Set(chatsFromLogs.map((c: any) => c.id));
      const foldered: any[] = [];
      for (const fc of folderedFileChats) {
        if (alreadyReturned.has(fc.id)) continue;
        const augmented = appendableRow(fc);
        if (!augmented) continue;
        foldered.push({ ...augmented, _folder_appended: true });
      }
      foldered.sort((a, b) => new Date(b.updated_at ?? 0).getTime() - new Date(a.updated_at ?? 0).getTime());
      chatsFromLogs = [...chatsFromLogs, ...foldered];
    }

    // When the page touches a parentage tree, append the tree's remaining
    // members (ancestors and descendants outside the pagination window) so
    // the sidebar tree view can group and expand reliably. Appended chats
    // are flagged and do not count toward pagination.
    if (includeLineage && lineageIndex && fileChats.length > 0) {
      const { byId: fileById, childrenByParent, parentIdOf, rootKeyOf } = lineageIndex;

      // Union of full tree memberships (root + all descendants) for every
      // paged chat that participates in a lineage tree. rootKeyOf may
      // return a deleted ancestor's id — the traversal still reaches every
      // existing member through childrenByParent, and the append loop
      // below skips ids without a file record.
      const relatedIds = new Set<string>();
      for (const chat of chatsFromLogs) {
        if (!fileById.has(chat.id)) continue;
        if (!parentIdOf(chat.id) && !childrenByParent.has(chat.id)) continue;
        const stack = [rootKeyOf(chat.id)];
        while (stack.length > 0) {
          const currentId = stack.pop()!;
          if (relatedIds.has(currentId)) continue;
          relatedIds.add(currentId);
          for (const child of childrenByParent.get(currentId) || []) stack.push(child.id);
        }
      }

      const pageIds = new Set(chatsFromLogs.map((c: any) => c.id));
      const appended: any[] = [];
      for (const id of relatedIds) {
        if (pageIds.has(id)) continue;
        const fc = fileById.get(id);
        if (!fc) continue;
        // Every filter the request carries is re-applied in here. A relative a
        // surviving descendant keeps reaching after its parent is deleted still
        // folds under a dangling root, which is the deleted-parent case
        // rootKeyOf and the client's lineageOf already agree on.
        const augmented = appendableRow(fc);
        if (!augmented) continue;
        appended.push({ ...augmented, _lineage_appended: true });
      }
      chatsFromLogs = [...chatsFromLogs, ...appended];
    }

    /**
     * Pinned chats the page did not already contain.
     *
     * Runs AFTER the lineage pass, and reads `chatsFromLogs` as it stands, so a
     * pinned chat that is on the page — or that the lineage pass has already
     * appended as a relative of something on it — is not emitted twice. The
     * sidebar would render a duplicate row as its own lineage group; the tree
     * view's own de-duplication only covers sessions folding into one chat, not
     * one chat arriving twice.
     *
     * Sorted by recency among themselves rather than left in record order,
     * because they are about to be filed into a section whose order is recency
     * everywhere else. `fileChats` order is a directory listing and means
     * nothing to a reader.
     */
    if (includePinned) {
      const alreadyReturned = new Set(chatsFromLogs.map((c: any) => c.id));
      const pinned: any[] = [];
      for (const fc of pinnedFileChats) {
        if (alreadyReturned.has(fc.id)) continue;
        const augmented = appendableRow(fc);
        if (!augmented) continue;
        pinned.push({ ...augmented, _pinned_appended: true });
      }
      pinned.sort((a, b) => new Date(b.updated_at ?? 0).getTime() - new Date(a.updated_at ?? 0).getTime());
      chatsFromLogs = [...chatsFromLogs, ...pinned];
    }

    // Last step, once the returned set is final: one preview read per row that
    // ships, instead of one per session discovered.
    const lifecycleBudget = createLifecycleBudget();
    chatsFromLogs = chatsFromLogs.map((chat: any) => {
      const enriched = {
        ...chat,
        metadata: refreshNativeMetadata(chat.session_log_path ?? "", chat.session_id, chat.metadata, lifecycleBudget),
      };
      const row = attachArchived(attachJobNeedsYou(attachPreview(enriched)));
      return spaceResolver ? { ...row, spaceId: spaceResolver.spaceOf(row.id, fileChatsById.get(row.id)?.folder ?? row.folder) } : row;
    });

    // Optional fields (no capability gate): an older bundle ignores them.
    const responseData = { chats: chatsFromLogs, hasMore, total, windowRows, ...discoveryCoverage(discoveryWarnings) };
    chatListCache.set(cacheKey, { data: responseData, createdAt: Date.now() });
    res.json({ ...responseData, stale: false });
  } catch (err: any) {
    log.error(`Error listing chats: ${err}`);
    res.status(500).json({ error: "Failed to list chats", details: err.message });
  }
});

// Get folder info for new chat (without creating a chat)
chatsRouter.get("/new/info", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get folder info for new chat'
  // #swagger.description = 'Returns git info, slash commands, and plugins available for a given folder — used before creating a new chat.'
  /* #swagger.parameters['space'] = { in: 'query', type: 'string', description: 'Space the new chat is going into; its agent scope filters slash_commands' } */
  /* #swagger.parameters['folder'] = { in: 'query', type: 'string', required: true, description: 'Absolute path to the project folder' } */
  /* #swagger.responses[200] = { description: "Folder info with git status, slash commands, and plugins. `isDetached` is present and true only when HEAD points at a commit rather than a branch — `git_branch` still reports its \"main\" fallback in that case." } */
  /* #swagger.responses[400] = { description: "Missing or invalid folder" } */
  const folder = req.query.folder as string;
  if (!folder) return res.status(400).json({ error: "folder query param is required" });

  // Check if folder exists
  if (!existsSync(folder)) {
    return res.status(400).json({ error: "folder does not exist" });
  }

  // Always fetch fresh git info for new chats so the branch is up-to-date
  let gitInfo: GitInfo = { isGitRepo: false };
  try {
    gitInfo = getGitInfo(folder);
  } catch {}

  // Resolve worktree to get main repo path — through the workspace projection,
  // so a record's claim about the directory wins over the `.git` file.
  const view = viewForDirectory(folder, buildWorkspaceIndex());
  const isWorktree = view.isWorktree;
  const mainRepoPath = view.repoPath ?? folder;

  // Get slash commands and plugins for the folder
  const { slashCommands, plugins } = commandsAndPluginsOrEmpty(folder, scopeOfQuery(req.query.space));

  // Get app-wide plugins
  let appPluginsData;
  try {
    appPluginsData = scopeAppPlugins(getAllAppPluginsData(), scopeOfQuery(req.query.space));
  } catch {
    appPluginsData = { scanRoots: [], plugins: [], mcpServers: [] };
  }

  res.json({
    folder,
    displayFolder: mainRepoPath,
    is_git_repo: gitInfo.isGitRepo,
    is_worktree: isWorktree,
    git_branch: gitInfo.branch,
    // Additive, and only present when it is true. `git_branch` keeps saying
    // "main" for a detached HEAD — its long-standing fallback, which the whole
    // UI reads — so this is the only thing that can tell the branch picker not
    // to promise the chat "runs here on `main`" in a checkout that is on no
    // branch at all. An older bundle ignores the key and behaves exactly as it
    // does today.
    ...(gitInfo.isDetached && { isDetached: true }),
    slash_commands: slashCommands,
    plugins: plugins,
    appPlugins: appPluginsData,
  });
});

// Create a chat (only when sessionId is known - for resuming sessions)
chatsRouter.post("/", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Create a chat'
  // #swagger.description = 'Create a chat record for an existing session ID. Used when resuming sessions that need file storage records.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["folder", "sessionId"],
          properties: {
            folder: { type: "string", description: "Absolute path to the project folder" },
            sessionId: { type: "string", description: "Existing Claude session ID" },
            defaultPermissions: { type: "object", description: "Default tool permissions for the session" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[201] = { description: "Chat created" } */
  /* #swagger.responses[400] = { description: "Missing required fields" } */
  const { folder, sessionId, defaultPermissions } = req.body;
  if (!folder) return res.status(400).json({ error: "folder is required" });
  if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
  noteComputerControlAtCreation("POST /api/chats", res.locals?.authMethod, defaultPermissions);

  // Create metadata with default permissions if provided
  const metadata = {
    ...(defaultPermissions && { defaultPermissions }),
  };

  // Get cached git info for the folder
  const gitInfo = getCachedGitInfo(folder);

  // Get slash commands and plugins for the folder
  const { slashCommands, plugins } = commandsAndPluginsOrEmpty(folder);

  try {
    const chat = chatFileService.createChat(folder, sessionId, JSON.stringify(metadata));
    clearListCaches();
    res.status(201).json({
      ...chat,
      is_git_repo: gitInfo.isGitRepo,
      git_branch: gitInfo.branch,
      slash_commands: slashCommands,
      plugins: plugins,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * `code` on a fork refusal that is about the chosen target — the harness, or
 * the model/effort on it — rather than the request's other input. A client
 * remembering a harness/model choice forgets it on this code only.
 */
const FORK_TARGET_INVALID = "fork_target_invalid";

// Fork a chat: copy session history up to a message into a new chat
chatsRouter.post("/:id/fork", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Fork a chat'
  // #swagger.description = 'Create a new chat whose session history is a copy of this chat up to and including the message at the given timestamp. The forked chat is not auto-started — the user sends the next message. The fork inherits the original chat's card membership through the parentage tree (its root). Pass `provider` to hand the conversation to a different harness: the history is translated into that harness native session format, with tool calls flattened to text summaries. With `kind: "aside"` the new chat is an aside — a side question about `quotes` (passages of this chat; `timestamp` must be the latest quote timestamp), or with `forkAtLatest: true` about the conversation so far (no quotes and no `timestamp`: the daemon forks at the newest message in its own read of the log, mid-turn included, and a `prompt` or `imageIds` is required): chatRole "aside", the quotes (if any) stored as metadata.asideQuotes, titled "Aside: <question>", an aside instruction added to its system prompt on every turn, and permissions inherited from this chat or the given `permissions` capped so no category is looser than in this chat. With `prompt` or `imageIds`, the first turn of the aside (the quotes as Markdown blockquotes, then the question, with the attachments) is started immediately, through the same path as POST /chats/:id/message; connect to GET /chats/:id/stream for its events. A turn that cannot start leaves the aside in place and is reported as `runError`, with the text in `promptText`.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: {
            timestamp: { type: "string", description: "ISO timestamp of the message to fork at (history up to and including it is copied). Required, except on an aside with forkAtLatest, where it is refused." },
            provider: { type: "string", enum: ["claude-code", "codex", "pi"], description: "Target harness. Omit to fork within the current harness of the chat (higher fidelity). Any routable kind." },
            model: { type: "string", description: "Model for the new chat. Required-ish on a harness switch, where the source model id is meaningless to the target." },
            effort: { type: "string", description: "Reasoning effort for the new chat (codex only)." },
            kind: { type: "string", enum: ["fork", "aside"], description: "fork (default) or aside. quotes, prompt, permissions, readOnly, activePlugins, timeZone, forkAtLatest and imageIds are accepted only with aside." },
            apiProfile: { type: "string", description: "With provider (a fork onto another engine): the API profile (id or name) the new chat runs on. Required from a chat on a named profile." },
            expectedApiProfile: { type: "string", description: "The profile id (or \"default\") the client believes this chat is on. A mismatch is refused before anything is written: 409 { code: \"api_profile_changed\", currentApiProfile }. Omit for no check." },
            forkAtLatest: { type: "boolean", description: "Aside only: fork at the newest message of this chat instead of at quotes. Omit timestamp and quotes; give a prompt or imageIds." },
            quotes: { type: "array", maxItems: 20, items: { type: "object", required: ["timestamp", "role", "text"], properties: { timestamp: { type: "string" }, role: { type: "string", enum: ["user", "assistant", "system"] }, text: { type: "string", maxLength: 10000 } } }, description: "Aside only, required unless forkAtLatest: the quoted passages. `timestamp` must equal the latest of their timestamps (the fork point)." },
            prompt: { type: "string", maxLength: 20000, description: "Aside only: the question. When given, the first turn is started immediately." },
            readOnly: { type: "boolean", description: "Aside only: Read only. fileWrite and codeExecution at most ask, browserControl, computerControl and sandboxControl deny (all still capped by this chat), and the model reviewer is not inherited, so every such ask reaches the user." },
            permissions: { type: "object", description: "Aside only: permissions (full or partial — fileRead, fileWrite, codeExecution, webAccess, browserControl, computerControl, sandboxControl; allow/ask/deny). Merged over the permissions of this chat and capped so no category is looser. Omit to inherit them." },
            timeZone: { type: "string", description: "Aside only: IANA time zone for the HH:MM on the quote origin lines (the browser zone). Unknown zones fall back to the daemon zone." },
            imageIds: { type: "array", items: { type: "string" }, description: "Aside only: uploads (POST /images/upload) attached to the first turn, which then starts even without a prompt. All or nothing: 409 when any is missing. The 201 then carries attachedImages." },
            activePlugins: { type: "array", items: { type: "string" }, description: "Aside with prompt or imageIds only: active plugin IDs for the first turn, as on POST /chats/:id/message." },
            chatView: { type: "object", description: "Aside with prompt or imageIds only: the browser chat view binding, as on POST /chats/:id/message." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[201] = { description: "Forked chat created. For an aside with prompt or imageIds: plus started: true, or runError and promptText when the first turn could not start; with imageIds, attachedImages (their count) too." } */
  /* #swagger.responses[400] = { description: "Missing timestamp, provider does not support forking, no messages at the fork point, or invalid aside input (quotes, fork point, forkAtLatest, prompt, imageIds, permissions, activePlugins)" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "An aside attachment (imageIds) is not stored, or the chat's provider could not be resolved" } */
  // An aside with `forkAtLatest` names no fork point: the daemon picks it below.
  // Every other fork needs one. A request that sends `forkAtLatest` at all
  // leaves the missing-timestamp refusal to parseAsideRequest, which can say
  // what is actually wrong (a plain fork, or not a boolean).
  const atLatest = req.body.kind === ASIDE_ROLE && req.body.forkAtLatest === true;
  const requestedTimestamp: unknown = req.body.timestamp;
  if (atLatest) {
    if (requestedTimestamp !== undefined)
      return res.status(400).json({ error: "timestamp is not accepted with forkAtLatest: the daemon picks the fork point" });
  } else if (req.body.forkAtLatest === undefined && (!requestedTimestamp || typeof requestedTimestamp !== "string")) {
    return res.status(400).json({ error: "timestamp is required" });
  }

  const expectedProfile = parseExpectedApiProfile(req.body.expectedApiProfile);
  if ("error" in expectedProfile) return res.status(400).json({ error: expectedProfile.error, code: "INVALID_EXPECTED_API_PROFILE" });

  const chat = findChat(req.params.id, false) as any;
  if (!chat) return res.status(404).json({ error: "Chat not found" });

  const source = resolveForkSource(chat);
  if (!source.ok) return res.status(source.status).json({ error: source.error });
  const { meta, providerKind } = source;
  // A stale tab (the chat's profile changed elsewhere): refused before anything is written or started.
  const profileChanged = apiProfileChanged(expectedProfile.value, meta);
  if (profileChanged) return res.status(409).json(profileChanged);

  // An aside: everything it carries is checked before anything is written.
  const aside = parseAsideRequest(req.body, typeof requestedTimestamp === "string" ? requestedTimestamp : undefined, meta.defaultPermissions);
  if (!aside.ok) return res.status(400).json({ error: aside.error });

  // The fork point of an aside at the latest message: the newest stamp in the
  // daemon's own read of the log. Not the client's — its transcript lags a
  // running turn. A turn still running is cut where its log stands; the
  // providers close any tool call left open (an interrupted tool_result).
  let timestamp: string;
  if (atLatest) {
    let latest: string | undefined;
    try {
      latest = latestMessageTimestamp(source.provider.parseSessionMessages(source.sessionIds));
    } catch (error) {
      log.warn(`Aside of ${chat.id}: could not read its history for the fork point: ${error}`);
    }
    if (!latest) return res.status(400).json({ error: "Could not fork: no messages found at or before the fork point" });
    timestamp = latest;
  } else {
    timestamp = requestedTimestamp as string;
  }

  // Attachments go with the first turn, all or nothing: an aside that would
  // start short of one is refused before anything is written (the same rule
  // as sending a draft, routes/queue.ts).
  const asideImageIds = aside.aside?.imageIds ?? [];
  if (asideImageIds.length > 0 && !allUploadsExist(asideImageIds)) {
    return res.status(409).json({ error: "Some of the attachments could not be found; attach them again" });
  }
  const startsTurn = !!aside.aside && (!!aside.aside.prompt || asideImageIds.length > 0);

  let chatView: ReturnType<typeof bindChatView>;
  if (startsTurn) {
    try {
      chatView = bindChatView(res.locals?.chatViewOwner, req.body.chatView);
    } catch (error) {
      if (error instanceof ChatViewError) return res.status(400).json({ code: "CHAT_VIEW_INVALID", error: error.message });
      throw error;
    }
  }

  // Target harness. Omitted (the common case) means "same harness", which
  // keeps the high-fidelity same-provider fork path below.
  if (req.body.provider !== undefined && !isRoutableProvider(req.body.provider)) {
    return res.status(400).json({ error: `Unknown target provider "${req.body.provider}"`, code: FORK_TARGET_INVALID });
  }
  const targetKind: InternalProviderKind = isRoutableProvider(req.body.provider) ? req.body.provider : providerKind;
  const targetProvider = getSessionProviders().find((p) => p.kind === targetKind);
  if (!targetProvider) {
    return res.status(400).json({ error: `Forking into ${providerLabel(targetKind)} is not supported`, code: FORK_TARGET_INVALID });
  }
  const isHandoff = targetKind !== providerKind;

  // Model / effort for the new chat. A handoff cannot inherit the source's:
  // model ids and effort scales are per-harness ("claude-opus-5" means
  // nothing to Codex), so on a switch they come from the request or are left
  // unset for the target's defaults. Same-harness forks inherit as before.
  const requestedModel = typeof req.body.model === "string" && req.body.model.trim() ? req.body.model.trim() : undefined;
  const requestedEffort = typeof req.body.effort === "string" && req.body.effort.trim() ? req.body.effort.trim() : undefined;
  const model = requestedModel ?? (isHandoff ? undefined : meta.model);
  const effort = req.body.effort !== undefined ? requestedEffort : isHandoff ? undefined : meta.effort;
  const requestedProfile = typeof req.body.apiProfile === "string" && req.body.apiProfile.trim() ? req.body.apiProfile.trim() : undefined;
  if (requestedProfile && !isHandoff) {
    return res
      .status(400)
      .json({ error: "apiProfile applies to a fork onto another engine; a same-engine fork keeps the chat's own profile.", code: FORK_TARGET_INVALID });
  }
  // A fork onto another engine takes the source's content with it. From a chat
  // on a named profile it must say which profile it lands on: the target
  // engine's active one was chosen by nobody for this content.
  const sourceProfileId = typeof meta.apiProfileId === "string" ? meta.apiProfileId : undefined;
  if (isHandoff && !requestedProfile && isNamedApiProfile(sourceProfileId)) {
    const refusal = implicitHandoffError({ provider: providerKind, apiProfileId: sourceProfileId! }, `a fork onto ${providerLabel(targetKind)}`);
    return res.status(400).json({ error: refusal.message, code: refusal.code });
  }
  let forkProfileId = DEFAULT_API_PROFILE_ID;

  try {
    // An effort named in the request is a new selection and fails closed. An
    // inherited one is a stored value the source chat resumes with today, so it
    // is checked the way resume checks it: refused only when the catalog knows
    // the model rules it out, not because the route probe could not answer.
    // A same-harness fork continues the source chat, so it is judged with the
    // source's settings and keeps its API profile; a handoff is a new chat on
    // the target harness, on the profile the request named or that harness's
    // active one — never the source's, which belongs to another provider.
    const selection = isHandoff
      ? resolveApiProfileSelection({ kind: "new-chat", provider: targetKind, ...(requestedProfile && { profile: requestedProfile }) })
      : resolveApiProfileSelection({ kind: "chat", provider: providerKind, meta });
    const settings = selection.settings;
    forkProfileId = selection.profileId;
    if (req.body.effort !== undefined) await assertReasoningEffort({ provider: targetKind, model, effort: req.body.effort, cwd: chat.folder, settings });
    else await assertStoredReasoningEffort({ provider: targetKind, model, effort, cwd: chat.folder, settings });
  } catch (error) {
    const refusal = apiProfileRefusal(error);
    if (refusal) return res.status(isHandoff ? 400 : 409).json({ error: refusal.message, code: refusal.code });
    return res.status(400).json({ error: (error as Error).message, code: FORK_TARGET_INVALID });
  }

  // The effort checks above awaited: re-check the expectation against the
  // chat as it is now, as POST /:id/message does, before anything is written.
  if (expectedProfile.value !== undefined) {
    const changedSince = apiProfileChanged(expectedProfile.value, parseChatMetadata(findChat(req.params.id, false)?.metadata));
    if (changedSince) return res.status(409).json(changedSince);
  }

  const newSessionId = randomUUID();
  let forked: { logPath: string } | null = null;
  try {
    forked = writeForkedSession({ chat, source, targetKind, targetProvider, timestamp, newSessionId });
  } catch (error) {
    if (error instanceof UnsupportedForkError)
      return res.status(400).json({ error: `Forking into ${providerLabel(targetKind)} is not supported`, code: FORK_TARGET_INVALID });
    log.error(`Failed to fork session (${providerKind} → ${targetKind}): ${error}`);
  }
  if (!forked) {
    return res.status(400).json({ error: "Could not fork: no messages found at or before the fork point" });
  }

  // Title the fork off the original's title, falling back to its first-
  // user-message preview so the fork is distinguishable in the chat list.
  let baseTitle: string | null = meta.title || null;
  if (!baseTitle && chat.session_log_path) {
    baseTitle = getFirstUserMessage(chat.session_log_path, 60, providerKind);
  }
  baseTitle = baseTitle ? baseTitle.replace(/\s+/g, " ").trim() : null;

  const asideSpec = aside.aside;
  // The cap was computed before the effort check awaited. Re-read the parent
  // now — nothing awaits between here and createChat — and cap again, so a
  // parent tightened in between cannot leave the aside looser than it is.
  let asidePermissions = asideSpec?.permissions ?? null;
  if (asideSpec) {
    const current = findChat(chat.id, false) as any;
    if (current) {
      const again = resolveAsidePermissions(parseChatMetadata(current.metadata).defaultPermissions, req.body.permissions, asideSpec.readOnly);
      if (again.ok) asidePermissions = again.permissions;
    }
  }
  const forkMeta = {
    session_ids: [newSessionId],
    title: asideSpec
      ? asideTitle(asideSpec.prompt || asideSpec.quotes[0]?.text || "")
      : baseTitle
        ? isHandoff
          ? `→ ${providerLabel(targetKind)}: ${baseTitle}`
          : `Fork: ${baseTitle}`
        : isHandoff
          ? `→ ${providerLabel(targetKind)}`
          : "Fork",
    // Legacy parent pointer (kept for compat) plus the parentage-tree
    // fields — the fork becomes a child of the original in the chat tree.
    forkedFrom: chat.id,
    parentChatId: chat.id,
    // Resolve rather than trusting a possibly stale/legacy stamp: deleting an
    // ancestor promotes the highest surviving chat, and old forkedFrom-only
    // chains may never have carried rootChatId at all.
    rootChatId: walkToRootId(chat.id),
    // An aside on another harness is still an aside: its role is what it is
    // for, and the provider field already records the switch.
    chatRole: asideSpec ? ASIDE_ROLE : isHandoff ? "engine-switch" : "fork",
    // The message the fork branched off, so the original thread can mark the
    // spot. Forks from before this field carry none and get no inline marker.
    forkedAt: timestamp,
    // Pin the target harness for the new chat's lifetime, mirroring
    // sendMessage's convention of omitting the "claude-code" default rather
    // than writing it (an explicit value there is redundant, and resolving an
    // absent provider already lands on claude-code).
    ...(targetKind !== "claude-code" && { provider: targetKind }),
    // Effort is meaningful only to the reasoning-capable harnesses.
    ...(effort && { effort }),
    // Model is honored by all three: `stream.ts` persists `metadata.model`
    // for any provider, and each harness's config block reads it (Codex's
    // per-chat override wins over the global codexModel default). Note
    // sendMessage's *new-chat* block guards which kinds may carry a model —
    // that guard doesn't apply here, since this route writes metadata itself.
    ...(model && { model }),
    ...inheritedChatFields(meta),
    ...(forkProfileId !== DEFAULT_API_PROFILE_ID && { apiProfileId: forkProfileId }),
    // The same content, so the same lineage. Kept across a hand-off to another
    // engine too: the user moved the chat, but agents in the new chat stay
    // bound by the profile its content came from.
    ...(meta.contentOrigin && { contentOrigin: meta.contentOrigin }),
    ...(asideSpec && {
      // None for an aside at the latest message: `forkedAt` alone places its marker.
      ...(asideSpec.quotes.length > 0 && { asideQuotes: asideSpec.quotes }),
      // Inherited unless the request named some, then capped to the parent's.
      defaultPermissions: asidePermissions ?? undefined,
      // Read only means the user sees every write or run ask: the inherited
      // model reviewer could approve one without them, so it stays behind.
      ...(asideSpec.readOnly && { modelReview: undefined }),
    }),
  };

  try {
    // The fork runs in the original's folder, so it belongs to the original's
    // workspace too. `workspaceId` is a top-level Chat field, not metadata, so
    // it is inherited here rather than in forkMeta above — without it a fork
    // of a worktree chat would be missing from the set Phase 2's archive
    // cascade interrupts when that directory is removed underneath it.
    const newChat = chatFileService.createChat(chat.folder, newSessionId, JSON.stringify(forkMeta), chat.workspaceId);
    clearListCaches();
    if (!asideSpec || !startsTurn) return res.status(201).json(newChat);
    // How many attachments the first turn was given. An older daemon ignores
    // `imageIds` and leaves this out, which is how a client tells its
    // attachments were dropped.
    const attached = asideImageIds.length > 0 ? { attachedImages: asideImageIds.length } : {};

    // The aside's question, started now so the user does not send twice. The
    // aside stays either way; a turn that cannot start is reported beside it,
    // with the text, so the client can offer it again.
    // Origin-line times in the asker's zone; an unknown zone falls back to the daemon's.
    const promptText = renderQuotedPrompt(asideSpec.quotes, asideSpec.prompt ?? "", quoteTimeFormatter(req.body.timeZone));
    let runError: string | undefined;
    try {
      const turn = await startChatTurn({
        chatId: newChat.id,
        prompt: promptText,
        ...(asideImageIds.length > 0 && { imageIds: asideImageIds }),
        // The record's lastBranch is the parent's, inherited a moment ago;
        // the user has not seen a drift prompt and an aside asks, it does
        // not continue the work on that branch.
        acknowledgeBranchDrift: true,
        chatView,
        // The per-directory plugins the composer has on, as a later send carries them.
        ...(asideSpec.activePlugins && { activePlugins: asideSpec.activePlugins }),
      });
      if (!turn.ok) runError = String(turn.body.message ?? turn.body.error ?? `could not start (${turn.status})`);
    } catch (error: any) {
      runError = error?.message ?? String(error);
    }
    if (runError) log.warn(`Aside ${newChat.id} of ${chat.id}: could not start its first turn: ${runError}`);
    res.status(201).json(runError ? { ...newChat, ...attached, runError, promptText } : { ...newChat, ...attached, started: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** A validated `kind: "aside"` request — or `aside: null` for a plain fork. */
type AsideRequest =
  | {
      ok: true;
      aside: {
        /** Empty for an aside at the latest message (`forkAtLatest`). */
        quotes: AsideQuote[];
        prompt?: string;
        permissions: DefaultPermissions | null;
        readOnly: boolean;
        activePlugins?: string[];
        imageIds?: string[];
      } | null;
    }
  | { ok: false; error: string };

/** Keys only an aside takes. A plain fork refuses them rather than ignoring them. */
const ASIDE_ONLY_KEYS = ["quotes", "prompt", "permissions", "readOnly", "activePlugins", "timeZone", "forkAtLatest", "imageIds"] as const;

/**
 * The aside half of a fork request. The aside-only keys are refused on a
 * plain fork rather than ignored, so a client that meant an aside cannot
 * silently get an ordinary fork.
 *
 * Quoted, the fork point must BE the latest quote: an aside is frozen at what
 * it quotes, so a later `timestamp` would hand it history the user never
 * chose. With `forkAtLatest` there are no quotes and no `timestamp` (the route
 * picks the newest message); the aside then has to ask something — a prompt
 * or attachments.
 */
function parseAsideRequest(
  body: Record<string, unknown>,
  timestamp: string | undefined,
  parentPermissions: DefaultPermissions | null | undefined,
): AsideRequest {
  const { kind } = body;
  if (kind !== undefined && kind !== "fork" && kind !== ASIDE_ROLE) return { ok: false, error: 'kind must be "fork" or "aside"' };
  if (kind !== ASIDE_ROLE) {
    const stray = ASIDE_ONLY_KEYS.filter((k) => body[k] !== undefined);
    if (stray.length > 0) return { ok: false, error: `${stray.join(", ")} ${stray.length === 1 ? "is" : "are"} only accepted with kind "aside"` };
    return { ok: true, aside: null };
  }
  if (body.forkAtLatest !== undefined && typeof body.forkAtLatest !== "boolean") return { ok: false, error: "forkAtLatest must be a boolean" };
  const atLatest = body.forkAtLatest === true;
  let quotes: AsideQuote[] = [];
  if (atLatest) {
    if (body.quotes !== undefined && !(Array.isArray(body.quotes) && body.quotes.length === 0)) {
      return { ok: false, error: "quotes are not accepted with forkAtLatest: a quoted aside forks at its latest quote" };
    }
  } else {
    if (!timestamp) return { ok: false, error: "timestamp is required" };
    if (isNaN(new Date(timestamp).getTime())) return { ok: false, error: "timestamp is not a valid date" };
    const parsed = parseAsideQuotes(body.quotes, timestamp);
    if (!parsed.ok) return parsed;
    quotes = parsed.quotes;
    // Equal as instants, not as strings: "…00Z" and "…00.000Z" are one moment.
    const latest = asideForkPoint(quotes)!;
    if (new Date(latest).getTime() !== new Date(timestamp).getTime()) {
      return { ok: false, error: `timestamp must be the latest quote timestamp (${latest}): an aside forks at what it quotes` };
    }
  }
  let prompt: string | undefined;
  if (body.prompt !== undefined) {
    if (typeof body.prompt !== "string") return { ok: false, error: "prompt must be a string" };
    if (body.prompt.length > ASIDE_MAX_PROMPT_CHARS) return { ok: false, error: `prompt is longer than ${ASIDE_MAX_PROMPT_CHARS} characters` };
    prompt = body.prompt.trim() || undefined;
  }
  const { imageIds } = body;
  if (imageIds !== undefined) {
    if (!Array.isArray(imageIds) || !imageIds.every((id) => typeof id === "string" && isValidImageId(id)))
      return { ok: false, error: "imageIds must be an array of upload ids" };
  }
  const images = (imageIds as string[] | undefined) ?? [];
  // Quoted, an aside with nothing asked is still a place to ask (titled off
  // its first quote, nothing started). Unquoted it would be a bare copy.
  if (atLatest && !prompt && images.length === 0) return { ok: false, error: "an aside needs a question" };
  if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") return { ok: false, error: "readOnly must be a boolean" };
  const readOnly = body.readOnly === true;
  const permissions = resolveAsidePermissions(parentPermissions, body.permissions, readOnly);
  if (!permissions.ok) return permissions;
  const { activePlugins } = body;
  if (activePlugins !== undefined) {
    if (!prompt && images.length === 0) return { ok: false, error: "activePlugins is only accepted with a prompt or attachments" };
    if (!Array.isArray(activePlugins) || !activePlugins.every((id) => typeof id === "string"))
      return { ok: false, error: "activePlugins must be an array of strings" };
  }
  return {
    ok: true,
    aside: {
      quotes,
      ...(prompt && { prompt }),
      permissions: permissions.permissions,
      readOnly,
      ...(activePlugins !== undefined && { activePlugins: activePlugins as string[] }),
      ...(images.length > 0 && { imageIds: images }),
    },
  };
}

/**
 * The newest timestamp among `messages`, as written — the fork point that
 * keeps all of them. The newest rather than the last: a log is not always in
 * stamp order (the Claude CLI stamps the lines after a prompt earlier than the
 * prompt), and the providers cut at the last line at or before the point.
 */
function latestMessageTimestamp(messages: readonly { timestamp?: string }[]): string | undefined {
  let latest: string | undefined;
  let latestMs = -Infinity;
  for (const { timestamp } of messages) {
    if (typeof timestamp !== "string") continue;
    const ms = new Date(timestamp).getTime();
    if (!isNaN(ms) && ms > latestMs) {
      latest = timestamp;
      latestMs = ms;
    }
  }
  return latest;
}

/**
 * Shared front half of the supersede routes (continue-from, compress): parse
 * the cutoff, resolve the chat and its provider, and refuse what cannot be
 * superseded — all before anything is written or a model is called.
 */
function resolveSupersedeRequest(
  req: Request,
  verb: string,
): { ok: true; chat: any; source: ForkSource; timestamp: string } | { ok: false; status: number; error: string } {
  const { timestamp } = req.body ?? {};
  if (!timestamp || typeof timestamp !== "string") return { ok: false, status: 400, error: "timestamp is required" };
  if (isNaN(new Date(timestamp).getTime())) return { ok: false, status: 400, error: "timestamp is not a valid date" };
  const chat = findChat(req.params.id as string, false) as any;
  if (!chat) return { ok: false, status: 404, error: "Chat not found" };
  const source = resolveForkSource(chat, verb);
  if (!source.ok) return source;
  const check = checkSupersedable(chat);
  if (!check.ok) return check;
  // Optional precondition: the parent the client saw. Two tabs committing at
  // once would otherwise nest the second new chat under the first (N1 → N2 →
  // C), because by the time the second request runs C is already N1's child.
  if (req.body && "expectedParentChatId" in req.body) {
    const expected = req.body.expectedParentChatId;
    if (expected !== null && typeof expected !== "string") return { ok: false, status: 400, error: "expectedParentChatId must be a string or null" };
    if ((getParentChatId(source.meta) ?? null) !== (expected || null)) {
      return {
        ok: false,
        status: 409,
        error: "This chat was moved in the chat tree since you opened it (another tab may have continued or compressed it). Reload and try again.",
      };
    }
  }
  return { ok: true, chat, source, timestamp };
}

/** Metadata the chat that takes the original's place carries over from it: same harness, model and effort. */
function continuationMeta(source: ForkSource): Record<string, unknown> {
  const { meta, providerKind } = source;
  return {
    ...(providerKind !== "claude-code" && { provider: providerKind }),
    ...(meta.model && { model: meta.model }),
    ...(meta.effort && { effort: meta.effort }),
    // Same harness, same conversation: the same API profile.
    ...(typeof meta.apiProfileId === "string" && meta.apiProfileId && { apiProfileId: meta.apiProfileId }),
    ...(meta.contentOrigin && { contentOrigin: meta.contentOrigin }),
    ...inheritedChatFields(meta),
    // Unlike a fork — a child of C, whose parent C is not an answerer the user
    // chose — N sits in C's own slot under C's parent, so the parent C was
    // allowed to answer for is the parent N answers to.
    ...(meta.parentAnswers === true && { parentAnswers: true }),
    // Who answers its questions, for the same reason: N answers to C's parent.
    ...((meta.questionRouting === "parent" || meta.questionRouting === "parent_decides") && { questionRouting: meta.questionRouting }),
    // A chat setting like the permissions: the nudge-until-objective_complete
    // loop keeps applying to the conversation that continues.
    ...(meta.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
    // N continues C's conversation in C's folder, so it continues C's git
    // trail too — without it a chat whose worktree has since been deleted
    // would lose the PRs it worked on, and with them its git view.
    ...(Array.isArray(meta.gitTrail) && meta.gitTrail.length > 0 && { gitTrail: meta.gitTrail }),
  };
}

/**
 * {@link continuationMeta} as new-chat options for `sendMessage`, for a
 * supersede whose new chat is started fresh rather than written (a rerun of
 * the opening prompt). Every field continuationMeta carries maps here, so the
 * two paths cannot drift; the supersede then writes continuationMeta itself
 * over the fresh record as well.
 */
function continuationSendOptions(source: ForkSource): Partial<SendMessageOptions> {
  const carried = continuationMeta(source) as Record<string, any>;
  return {
    provider: source.providerKind as SendMessageOptions["provider"],
    ...(carried.model && { model: carried.model }),
    ...(carried.effort && { effort: carried.effort }),
    ...(typeof carried.apiProfileId === "string" && carried.apiProfileId && { apiProfile: carried.apiProfileId }),
    ...(carried.contentOrigin && { contentOrigin: carried.contentOrigin }),
    ...(carried.defaultPermissions && { defaultPermissions: carried.defaultPermissions }),
    ...(carried.modelReview === true && { modelReview: true }),
    ...(carried.agentAlias && { agentAlias: carried.agentAlias }),
    ...(typeof carried.proxyCaller === "string" && { proxyCaller: carried.proxyCaller }),
    ...(carried.parentAnswers === true && { parentAnswers: true }),
    ...(carried.questionRouting && { questionRouting: carried.questionRouting }),
    ...(carried.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
  };
}

/** Remove a session written for a supersede that was then refused, so it does not linger as an orphan log. */
function discardSession(source: ForkSource, sessionId: string): void {
  try {
    source.provider.deleteSessionFiles(sessionId);
  } catch (error) {
    log.warn(`Could not remove the unused session ${sessionId}: ${error}`);
  }
}

/** List caches and every open view of the trees a supersede touched. */
function announceSupersede(result: SupersedeResult, chat: any, source: ForkSource): void {
  clearListCaches();
  const notified = new Set<string>();
  for (const id of [result.previousRootChatId, getParentChatId(source.meta), chat.id, result.chat.id]) {
    if (!id || notified.has(id)) continue;
    notified.add(id);
    sessionRegistry.notifyMetadata(id, { cardEvent: "updated" });
  }
}

// Continue a chat from a message: a new chat takes its place, the original becomes its child
chatsRouter.post("/:id/continue-from", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Continue a chat from a message, in its place'
  // #swagger.description = 'Creates a new chat whose history is this chat up to and including the message at the given timestamp (a same-harness fork), and puts it in this chat\'s place: it inherits the parent link, role, fork point, sidebar folder, space, pin and card face fields. The original chat is kept as a child of the new one with chatRole "superseded", forkedAt set to the timestamp and its title prefixed "Original: ". Children of the original whose fork point is at or before the timestamp move to the new chat; the rest, and children with no fork point, stay. When the original was a root, every chat stamped with it as rootChatId is re-stamped to the new chat. Starred messages at or before the timestamp are copied. Refused while the chat is running or waiting on a prompt, for chats on a retired harness and for native Codex subagents.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["timestamp"],
          properties: {
            timestamp: { type: "string", description: "ISO timestamp of the message to continue from (history up to and including it is kept)" },
            expectedParentChatId: { type: "string", nullable: true, description: "Optional precondition: the chat's parent as the client saw it (null for a root). 409 when it no longer matches." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[201] = { description: "{ chat, original }: the new chat and the original as rewritten" } */
  /* #swagger.responses[400] = { description: "Missing timestamp, no messages at or before it, or the provider cannot be continued (retired)" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "The chat is running, waiting on a prompt, a native Codex subagent, or moved in the tree (expectedParentChatId)" } */
  const resolved = resolveSupersedeRequest(req, "continued");
  if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error });
  const { chat, source, timestamp } = resolved;

  const newSessionId = randomUUID();
  let written: { logPath: string } | null = null;
  try {
    written = writeForkedSession({ chat, source, targetKind: source.providerKind, targetProvider: source.provider, timestamp, newSessionId });
  } catch (error) {
    if (error instanceof UnsupportedForkError)
      return res.status(400).json({ error: `${providerLabel(source.providerKind)} chats cannot be continued from a message` });
    log.error(`Failed to write continuation of ${chat.id}: ${error}`);
  }
  if (!written) return res.status(400).json({ error: "Could not continue: no messages found at or before that point" });

  try {
    const fallbackTitle = chat.session_log_path ? getFirstUserMessage(chat.session_log_path, 60, source.providerKind) : null;
    const result = supersedeChat({ chat, kind: "continue", timestamp, newSessionId, newChatMeta: continuationMeta(source), fallbackTitle });
    announceSupersede(result, chat, source);
    res.status(201).json({ chat: result.chat, original: result.original });
  } catch (error: any) {
    if (error instanceof SupersedeRefusedError) {
      discardSession(source, newSessionId);
      return res.status(error.status).json({ error: error.message });
    }
    log.error(`Failed to supersede ${chat.id}: ${error}`);
    res.status(500).json({ error: error.message });
  }
});

/**
 * How long a rerun of the opening prompt waits for its fresh chat to report a
 * session before giving up on it. The route answers as soon as `chat_created`
 * arrives (a few seconds normally); this bounds only a start that hangs, and
 * stays under the ~100s a remote-access reverse proxy allows a request.
 */
const RERUN_START_TIMEOUT_MS = 90_000;

/** The parent precondition and the running check, against `chat` as it is now. */
function recheckSupersedable(chat: any, expectedParent: string | null): { ok: true } | { ok: false; status: number; error: string } {
  const check = checkSupersedable(chat);
  if (!check.ok) return check;
  if ((getParentChatId(parseChatMetadata(chat.metadata)) ?? null) !== expectedParent) {
    return {
      ok: false,
      status: 409,
      error: "This chat was moved in the chat tree while the rerun was starting (another tab may have continued or compressed it)",
    };
  }
  return { ok: true };
}

/**
 * Stop a fresh rerun chat the route gave up waiting for. The registry keys a
 * new run by its tracking id until `chat_created`, then by the chat id — and
 * the two happen together, so the id to stop is the tracking id now, or the
 * chat id if a record still lands later. The late listener detaches on the
 * run's end.
 */
function stopLateFreshChat(emitter: import("events").EventEmitter, trackingId: string): void {
  stopSession(trackingId);
  const onLate = (event: { type?: string; chatId?: string }) => {
    if (event.type === "chat_created" && event.chatId) stopSession(event.chatId);
    if (event.type === "chat_created" || event.type === "done" || event.type === "error") emitter.off("event", onLate);
  };
  emitter.on("event", onLate);
}

/** Test seam: the fresh-start wait's timeout. */
export const rerunTiming = { startTimeoutMs: RERUN_START_TIMEOUT_MS };

// Rerun a user prompt: a new chat with the history before it takes this chat's place and sends it again
chatsRouter.post("/:id/rerun", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Rerun a prompt, in the chat\'s place'
  // #swagger.description = 'Resolves the user prompt at the given timestamp — or, for an assistant message, the user turn it replies to — and creates a new chat whose history is this chat strictly before that prompt, put in this chat\'s place exactly as POST /chats/:id/continue-from does (the original becomes a "superseded" child, titled "Original: …"). The prompt\'s text (all of its blocks) and image attachments are then sent to the new chat as a fresh turn; connect to GET /chats/{newId}/stream to watch it. Rerunning a chat\'s opening prompt starts a fresh session on the same harness, model and settings. Slash commands, compaction summaries and team messages cannot be rerun. Refused while the chat is running or waiting on a prompt, for chats on a retired harness and for native Codex subagents.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["timestamp"],
          properties: {
            timestamp: { type: "string", description: "ISO timestamp of the message picked: a user prompt, or an assistant message whose prompt is rerun" },
            role: { type: "string", enum: ["user", "assistant"], description: "Role of the picked message, when a user and an assistant message share the timestamp" },
            expectedParentChatId: { type: "string", nullable: true, description: "Optional precondition: the chat's parent as the client saw it (null for a root). 409 when it no longer matches." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[201] = { description: "{ chat, original, prompt, runError?, promptText? }: the new chat (running), the original as rewritten, and the prompt timestamp rerun. runError (with promptText, so a client can restore it as a draft) is set when the new chat is in place but its run could not be started." } */
  /* #swagger.responses[400] = { description: "Missing timestamp, no rerunnable prompt at or before it, an attachment no longer stored, or the provider cannot be continued (retired)" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "The chat is running, waiting on a prompt, a native Codex subagent, or moved in the tree (expectedParentChatId). When a rerun of the opening prompt had already started its fresh chat, chatId names it: it runs on as a chat of its own." } */
  /* #swagger.responses[502] = { description: "Rerunning the opening prompt: the fresh chat failed to start. chatId is set if it exists anyway." } */
  /* #swagger.responses[504] = { description: "Rerunning the opening prompt: the fresh chat did not start in time; its run was stopped" } */
  const role = req.body?.role;
  if (role !== undefined && role !== "user" && role !== "assistant") return res.status(400).json({ error: 'role must be "user" or "assistant"' });
  const resolved = resolveSupersedeRequest(req, "rerun");
  if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error });
  const { chat, source, timestamp } = resolved;
  const parentAtStart = getParentChatId(source.meta) ?? null;

  const plan = planRerun(readChatSessionMessages(chat, source.sessionIds), timestamp, role);
  if (!plan.ok) return res.status(400).json({ error: plan.error });
  const prompt = plan.text;
  // Images ride as content blocks and are re-attached from their stored
  // upload. Other files were inlined into the prompt's text when it was sent,
  // so they come back with it. A missing image is refused rather than dropped:
  // the rerun would silently ask something else.
  const loaded = plan.imageIds.length > 0 ? loadImageBuffers(plan.imageIds) : [];
  if (loaded.length < plan.imageIds.length) {
    const missing = plan.imageIds.length - loaded.length;
    return res
      .status(400)
      .json({ error: `${missing} of this message's ${plan.imageIds.length} image(s) are no longer stored, so it cannot be rerun as it was sent` });
  }
  const images = loaded.filter((u) => u.name === undefined);
  if (!prompt.trim() && images.length === 0) return res.status(400).json({ error: "That message has nothing left to send" });

  const fallbackTitle = chat.session_log_path ? getFirstUserMessage(chat.session_log_path, 60, source.providerKind) : null;
  // A rerun is a send: the branch it runs on is the current one, as the
  // message route records it.
  const branch = getGitInfo(chat.folder).branch;
  const newChatMeta = { ...continuationMeta(source), ...(branch && { lastBranch: branch }) };
  const send = { prompt, ...(images.length > 0 && { imageMetadata: images }) };
  const supersedeAt = { kind: "rerun" as const, timestamp: plan.markerAt, keepThrough: plan.keepThrough, newChatMeta, fallbackTitle };
  const respond = (result: SupersedeResult, runError?: string) =>
    res.status(201).json({ chat: result.chat, original: result.original, prompt: plan.promptAt, ...(runError && { runError, promptText: prompt }) });

  if (plan.hasHistory) {
    const newSessionId = randomUUID();
    let written: { logPath: string } | null = null;
    try {
      // Cut at the prompt's position, not by timestamp — see writeForkedSession.
      written = writeForkedSession({
        chat,
        source,
        targetKind: source.providerKind,
        targetProvider: source.provider,
        timestamp: plan.keepThrough,
        before: { timestamp: plan.promptAt, text: plan.text },
        newSessionId,
      });
    } catch (error) {
      if (error instanceof UnsupportedForkError)
        return res.status(400).json({ error: `${providerLabel(source.providerKind)} chats cannot be rerun from a message` });
      // A writer that threw is a server fault, not "nothing before the prompt".
      log.error(`Failed to write rerun of ${chat.id}: ${error}`);
      return res.status(500).json({ error: `Could not write the rerun's session: ${(error as Error).message}` });
    }
    if (!written) return res.status(400).json({ error: "Could not rerun: no messages found before that prompt" });

    let result: SupersedeResult;
    try {
      result = supersedeChat({ chat, newSessionId, ...supersedeAt });
      announceSupersede(result, chat, source);
    } catch (error: any) {
      if (error instanceof SupersedeRefusedError) {
        discardSession(source, newSessionId);
        return res.status(error.status).json({ error: error.message });
      }
      log.error(`Failed to supersede ${chat.id} for a rerun: ${error}`);
      return res.status(500).json({ error: error.message });
    }
    // The new chat is in place either way; a run that cannot start is
    // reported beside it, with the prompt, so the client can restore it.
    try {
      await sendMessage({ chatId: result.chat.id, ...send });
      respond(result);
    } catch (error: any) {
      log.error(`Rerun of ${chat.id}: could not start the run in ${result.chat.id}: ${error.message}`);
      respond(result, error.message);
    }
    return;
  }

  // The opening prompt: no history to fork, so the rerun is a fresh chat on the
  // same harness and settings, moved into C's place once it has a record.
  const title = (typeof source.meta.title === "string" && source.meta.title.trim()) || null;
  // Addressable before the record exists, so a start that times out can be stopped.
  const trackingId = `new-rerun-${randomUUID()}`;
  let emitter: import("events").EventEmitter;
  try {
    emitter = await sendMessage({
      ...send,
      ...continuationSendOptions(source),
      folder: chat.folder,
      ...(chat.workspaceId && { workspaceId: chat.workspaceId }),
      // Filed under C's parent from the start, so it lands in that tree's space.
      ...(parentAtStart && { parentChatId: parentAtStart }),
      ...(title && { chatTitle: title, skipTitleGeneration: true }),
      clientTrackingId: trackingId,
    });
  } catch (error: any) {
    log.error(`Rerun of ${chat.id}: could not start a fresh chat: ${error.message}`);
    return res.status(502).json({ error: `Could not start the rerun: ${error.message}` });
  }
  let freshId: string;
  try {
    freshId = await awaitChatCreated(emitter, {
      timeoutMs: rerunTiming.startTimeoutMs,
      timeoutMessage: "the new chat did not start in time",
      failMessage: "the run failed to start",
      doneMessage: "the run ended before it started a session",
    });
  } catch (error: any) {
    if (error instanceof ChatCreatedTimeoutError) {
      // Nothing is waiting for it any more: stop it rather than leave a chat
      // nobody asked for running on its own. By the tracking id it is
      // registered under until it has a record — and, should the record land
      // after all, by the chat id it then moves to.
      stopLateFreshChat(emitter, trackingId);
      log.warn(`Rerun of ${chat.id}: the fresh chat did not start in ${rerunTiming.startTimeoutMs}ms; stopped`);
      return res.status(504).json({ error: `Could not start the rerun: ${error.message}` });
    }
    return res.status(502).json({ error: `Could not start the rerun: ${error.message}` });
  }
  const fresh = chatFileService.getChat(freshId);
  if (!fresh) return res.status(500).json({ error: "The rerun started but its chat record is missing", chatId: freshId });

  // The await above can be long. C may have started running, been continued
  // or compressed from another tab, or moved in the tree since the request's
  // checks: re-read it, check again, and supersede the record as it is now.
  const current = findChat(chat.id, false) as any;
  const recheck = current
    ? recheckSupersedable(current, parentAtStart)
    : { ok: false as const, status: 404, error: "The chat was deleted while the rerun was starting" };
  if (!recheck.ok) {
    return res.status(recheck.status).json({ error: `${recheck.error}. The rerun is running as a separate chat.`, chatId: fresh.id });
  }
  try {
    const result = supersedeChat({ chat: current, newSessionId: fresh.session_id, adopt: fresh, ...supersedeAt });
    announceSupersede(result, current, source);
    respond(result);
  } catch (error: any) {
    if (error instanceof SupersedeRefusedError) {
      return res.status(error.status).json({ error: `${error.message}. The rerun is running as a separate chat.`, chatId: fresh.id });
    }
    log.error(`Failed to supersede ${chat.id} by the fresh rerun ${fresh.id}: ${error}`);
    res.status(500).json({ error: error.message, chatId: fresh.id });
  }
});

/** Longest summary accepted on commit — far past anything a model writes, short of a pasted transcript. */
const MAX_COMPRESSION_SUMMARY_CHARS = 200_000;

// Generate (but do not apply) the summary for compressing part of a chat
chatsRouter.post("/:id/compress/preview", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Preview a compression summary'
  // #swagger.description = 'Summarises the messages strictly before (direction "before") or after (direction "after") the message at the given timestamp, on the chat\'s own harness and model, and returns the summary without changing anything. The user may edit it and pass it to POST /chats/:id/compress. Long spans are summarised in chunks and merged. Can take minutes; cancelled if the client disconnects.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["timestamp", "direction"],
          properties: {
            timestamp: { type: "string", description: "ISO timestamp of the message the compression is anchored at" },
            direction: { type: "string", enum: ["before", "after"], description: "before: summarise everything strictly before the message; after: everything after it" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "{ summary, chunks, fingerprint, provider, model }: pass fingerprint back to /compress" } */
  /* #swagger.responses[400] = { description: "Bad timestamp/direction, or nothing on one side of the cutoff" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "The chat is running, waiting on a prompt, or a native Codex subagent" } */
  /* #swagger.responses[502] = { description: "The chat's model failed to produce a summary" } */
  if (!isCompressDirection(req.body?.direction)) return res.status(400).json({ error: 'direction must be "before" or "after"' });
  const direction: CompressDirection = req.body.direction;
  const resolved = resolveSupersedeRequest(req, "compressed");
  if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error });
  const { chat, source, timestamp } = resolved;

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  try {
    const messages = readChatSessionMessages(chat, source.sessionIds);
    const { summary, chunks, fingerprint } = await summariseForCompression({
      messages,
      timestamp,
      direction,
      provider: source.providerKind,
      model: typeof source.meta.model === "string" ? source.meta.model : undefined,
      effort: source.meta.effort,
      signal: abort.signal,
      settings: resolveEffectiveSettings({ kind: "chat", provider: source.providerKind, meta: source.meta }),
    });
    res.json({ summary, chunks, fingerprint, provider: source.providerKind, ...(source.meta.model && { model: source.meta.model }) });
  } catch (error: any) {
    if (error instanceof CompressionInputError) return res.status(400).json({ error: error.message });
    // The client went away (dialog closed, proxy timed out): the run was
    // aborted with it, and there is nobody to answer.
    if (abort.signal.aborted) {
      log.info(`Compression summary for ${chat.id} cancelled by the client`);
      return;
    }
    log.error(`Compression summary for ${chat.id} failed: ${describeHarnessFailure(error)}`);
    if (!res.headersSent) res.status(502).json({ error: `Could not generate a summary: ${error.message}` });
  }
});

// Compress part of a chat: a new chat with that part summarised takes its place
chatsRouter.post("/:id/compress", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Compress part of a chat, in its place'
  // #swagger.description = 'Creates a new chat whose history is this chat with the messages strictly before (direction "before") or after (direction "after") the message at the given timestamp replaced by the given summary, and puts it in this chat\'s place exactly as POST /chats/:id/continue-from does. The original is kept as a child with chatRole "pre-compression" and its title prefixed "Before compression: ", so the compression can be undone. Claude Code chats keep the verbatim part as native session lines (a compact_boundary plus summary for "before"); other harnesses flatten the kept part\'s tool calls to text. Children of the original whose fork point is kept verbatim move to the new chat; starred messages on kept messages are copied.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["timestamp", "direction", "summary"],
          properties: {
            timestamp: { type: "string", description: "ISO timestamp of the message the compression is anchored at" },
            direction: { type: "string", enum: ["before", "after"] },
            summary: { type: "string", description: "The summary to put in place of the compressed messages — typically from /compress/preview, possibly edited" },
            fingerprint: { type: "string", description: "The fingerprint /compress/preview returned with the summary. 409 (code summary_stale) when the summarised span has changed since." },
            expectedParentChatId: { type: "string", nullable: true, description: "Optional precondition: the chat's parent as the client saw it (null for a root). 409 when it no longer matches." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[201] = { description: "{ chat, original }: the new chat and the original as rewritten" } */
  /* #swagger.responses[400] = { description: "Bad timestamp/direction/summary, nothing on one side of the cutoff, or the provider cannot be compressed" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "The chat is running, waiting on a prompt, a native Codex subagent, moved in the tree (expectedParentChatId), or its summarised span changed (code summary_stale)" } */
  if (!isCompressDirection(req.body?.direction)) return res.status(400).json({ error: 'direction must be "before" or "after"' });
  const direction: CompressDirection = req.body.direction;
  const summary = typeof req.body.summary === "string" ? req.body.summary.trim() : "";
  if (!summary) return res.status(400).json({ error: "summary is required" });
  if (summary.length > MAX_COMPRESSION_SUMMARY_CHARS)
    return res.status(400).json({ error: `summary is longer than ${MAX_COMPRESSION_SUMMARY_CHARS} characters` });
  const fingerprint = typeof req.body.fingerprint === "string" ? req.body.fingerprint : "";
  if (!fingerprint) return res.status(400).json({ error: "fingerprint is required — pass the one /compress/preview returned with the summary" });
  const resolved = resolveSupersedeRequest(req, "compressed");
  if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error });
  const { chat, source, timestamp } = resolved;

  try {
    const { summarised } = assertCompressible(readChatSessionMessages(chat, source.sessionIds), timestamp, direction);
    // The span the summary describes must be the span being replaced: a
    // compress-later preview followed by more conversation would otherwise drop
    // the new messages without a trace.
    if (spanFingerprint(summarised) !== fingerprint) {
      return res
        .status(409)
        .json({ error: "The conversation changed since the summary was generated. Regenerate the summary and try again.", code: "summary_stale" });
    }
  } catch (error: any) {
    if (error instanceof CompressionInputError) return res.status(400).json({ error: error.message });
    return res.status(500).json({ error: error.message });
  }

  const newSessionId = randomUUID();
  let written: { logPath: string } | null = null;
  try {
    written = writeCompressedSession({ chat, source, timestamp, direction, summary, newSessionId });
  } catch (error) {
    if (error instanceof UnsupportedForkError) return res.status(400).json({ error: `${providerLabel(source.providerKind)} chats cannot be compressed` });
    log.error(`Failed to write compressed session of ${chat.id}: ${error}`);
  }
  if (!written) return res.status(400).json({ error: "Could not compress: nothing to keep or nothing to summarise at that point" });

  try {
    const fallbackTitle = chat.session_log_path ? getFirstUserMessage(chat.session_log_path, 60, source.providerKind) : null;
    const kind: SupersedeKind = direction === "before" ? "compress-before" : "compress-after";
    const result = supersedeChat({ chat, kind, timestamp, newSessionId, newChatMeta: continuationMeta(source), fallbackTitle });
    announceSupersede(result, chat, source);
    res.status(201).json({ chat: result.chat, original: result.original });
  } catch (error: any) {
    if (error instanceof SupersedeRefusedError) {
      discardSession(source, newSessionId);
      return res.status(error.status).json({ error: error.message });
    }
    log.error(`Failed to supersede ${chat.id}: ${error}`);
    res.status(500).json({ error: error.message });
  }
});

// Get the parentage tree for a chat (ancestors + full descendant tree)
chatsRouter.get("/:id/tree", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get the chat parentage tree'
  // #swagger.description = 'Returns the ancestors of this chat and the full tree of related chats spawned from the same root, across all engines. Nodes include chatId, title, role, provider, status, and folder.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "ChatTreeResponse: { targetChatId, rootChatId, ancestors, tree }" } */
  /* #swagger.parameters['space'] = { in: 'query', type: 'string', description: "When given (a space id, not all), a tree that belongs to a different space answers 404 rather than leaking across spaces. The response always carries spaceId." } */
  /* #swagger.responses[404] = { description: "Chat not found or has no stored record" } */
  try {
    const chat = findChat(req.params.id, false);
    const result = buildChatTree(chat?.id ?? req.params.id);
    if (!result) {
      return res.status(404).json({ error: "Chat not found or has no stored record" });
    }
    const scope = parseSpaceScope(req.query.space);
    if (scope !== undefined && scope !== ALL_SPACES && result.spaceId !== scope) {
      return res.status(404).json({ error: "Chat is not in this space" });
    }
    res.json(result);
  } catch (err: any) {
    log.error(`Error building chat tree for ${req.params.id}: ${err}`);
    res.status(500).json({ error: "Failed to build chat tree", details: err.message });
  }
});

// Split a child chat off its parent so it becomes a standalone root chat
chatsRouter.post("/:id/detach", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Split a child chat off its parent'
  // #swagger.description = 'Removes the parent link from a child chat so it becomes a standalone, top-level chat with its own sidebar row and card. Clears metadata parentChatId, forkedFrom, rootChatId, chatRole, forkedAt and stale card face fields; stamps spaceId with the space the tree was in (absent for the default space) and records detachedFrom. Chats under it by parent pointer are re-stamped onto it as their new root; chats tied to the old tree only by a rootChatId stamp (job steps) stay. Completion callbacks waiting on the chat are removed and an open prompt offered to its old parent is withdrawn. Repeating the call on a chat already split off is a no-op 200. Native Codex subagents are refused, because their parent is read from the Codex rollout. Does not bump updated_at.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "The updated chat" } */
  /* #swagger.responses[400] = { description: "The chat has no parent and was never split off, or has no stored record" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "The chat is a native Codex subagent and cannot be detached" } */
  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });
    // The ENRICHED read model on purpose: a native Codex child's parent is
    // inferred at read time and never stored — see detachChatFromParent.
    const result = detachChatFromParent(chat);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    if (result.changed) {
      // Row membership changes for two trees at once, so every cached page is wrong.
      clearListCaches();
      // Two cards changed: the old tree lost a member (and its rollup), and a
      // new card exists. The sidebar, the Git page and other tabs refetch on these,
      // as they do for the other card-membership writes in this file. The old
      // parent is notified too, so an open parent drops its tree indicator and
      // inline fork marker.
      const notified = new Set<string>();
      for (const id of [result.previousRootChatId, result.previousParentChatId, chat.id]) {
        if (!id || notified.has(id)) continue;
        notified.add(id);
        sessionRegistry.notifyMetadata(id, { cardEvent: "updated" });
      }
    }
    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error detaching chat ${req.params.id}: ${err}`);
    res.status(500).json({ error: "Failed to split off chat", details: err.message });
  }
});

// Toggle bookmark on a chat
chatsRouter.patch("/:id/bookmark", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Toggle bookmark on a chat'
  // #swagger.description = 'Set or unset the bookmarked flag in chat metadata. Creates a file storage record if the chat only exists on the filesystem.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["bookmarked"],
          properties: {
            bookmarked: { type: "boolean", description: "Whether the chat should be bookmarked" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Updated chat" } */
  /* #swagger.responses[400] = { description: "Invalid request body" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const { bookmarked } = req.body;
  if (typeof bookmarked !== "boolean") {
    return res.status(400).json({ error: "bookmarked must be a boolean" });
  }

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    // A bookmark is a UI flag, not activity — written the way /read writes
    // lastReadAt, and for the same reasons (see there).
    if (writeQuietMetadata(chat, { ...parseChatMetadata(chat.metadata), bookmarked }) === "unwritten") {
      return res.status(500).json({ error: "Failed to toggle bookmark" });
    }

    clearListCaches();
    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error toggling bookmark: ${err}`);
    res.status(500).json({ error: "Failed to toggle bookmark", details: err.message });
  }
});

/**
 * Toggle the pin on a chat.
 *
 * Deliberately the bookmark route's twin rather than a flag on it. A bookmark
 * is a filter — "let me find this again" — and a pin is a position — "keep this
 * at the top of my sidebar". A chat commonly wants one and not the other, and
 * `metadata.pinned` is a new key rather than a second meaning for
 * `metadata.bookmarked` for exactly that reason.
 *
 * Additive on the wire: a record written by this daemon and read by an older
 * bundle simply carries a key that bundle ignores.
 */
chatsRouter.patch("/:id/pin", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Toggle pin on a chat'
  // #swagger.description = 'Set or unset the pinned flag in chat metadata. A pinned chat is filed into the sidebar Pinned section and is returned by GET /api/chats?includePinned=true even when it falls outside the pagination window. Creates a file storage record if the chat only exists on the filesystem.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["pinned"],
          properties: {
            pinned: { type: "boolean", description: "Whether the chat should be pinned" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Updated chat" } */
  /* #swagger.responses[400] = { description: "Invalid request body" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const { pinned } = req.body;
  if (typeof pinned !== "boolean") {
    return res.status(400).json({ error: "pinned must be a boolean" });
  }

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    // A position, not activity: quiet, like the bookmark above.
    if (writeQuietMetadata(chat, { ...parseChatMetadata(chat.metadata), pinned }) === "unwritten") {
      return res.status(500).json({ error: "Failed to toggle pin" });
    }

    // The pin decides which rows a list response carries, not just how one
    // renders, so a cached page built before this call is now wrong in the same
    // way a bookmark toggle makes one wrong.
    clearListCaches();
    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error toggling pin: ${err}`);
    res.status(500).json({ error: "Failed to toggle pin", details: err.message });
  }
});

/**
 * Archive or unarchive ONE child chat — not its tree.
 *
 * The sidebar's tree archive (`POST /bulk-archive`) acts on a lineage root and
 * everything under it. This is the per-child gesture offered from an expanded
 * tree's context menu: the child alone leaves its parent's tree in the sidebar
 * (its own descendants go with it, client-side), and comes back when "Show
 * archived" is on. Stored as `metadata.childArchived` + `childArchivedAt` —
 * see services/child-archive.ts for why it is a new key and not a second
 * meaning for `treeArchived` or `Chat.archived`.
 *
 * Refused on a root (400): a root's archive is the card's, and a flag here
 * would hide nothing. That includes a chat whose parent pointer no longer
 * resolves — it is the root of its own card, where the flag closes the card —
 * except that unarchiving one is allowed and reopens that card. Refused on a native Codex subagent (409): its parent is
 * inferred from the rollout and it is read-only in Callboard, the same reason
 * split-off refuses it. Quiet and idempotent, like the pin.
 */
chatsRouter.patch("/:id/child-archive", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Archive or unarchive one child chat'
  // #swagger.description = 'Sets or clears metadata.childArchived (+ childArchivedAt) on a chat that has a parent. The sidebar hides an archived child, and every chat under it, from its parent tree unless archived chats are shown; GET /api/chats/:id/tree reports it as childArchived on the node. Unlike POST /bulk-archive this never touches the tree root or its card. If the parent is later deleted (or was never stored), the archived child becomes the root of its own card and that card reads as closed (closedAt defaults to childArchivedAt); reopening or unarchiving the card clears the flag. On such a chat this route refuses archived=true (400, as for a root) and archived=false reopens its card. View-only: updated_at is not bumped. Re-archiving keeps the original childArchivedAt.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["archived"],
          properties: {
            archived: { type: "boolean", description: "true to archive the child, false to unarchive it" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Updated chat" } */
  /* #swagger.responses[400] = { description: "Invalid request body, or the chat is a root — no parent, or a parent that no longer exists (archive a root through its card instead)" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[409] = { description: "The chat is a native Codex subagent" } */
  const { archived } = req.body ?? {};
  if (typeof archived !== "boolean") {
    return res.status(400).json({ error: "archived must be a boolean" });
  }

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });
    if (isNativeRecord(chat)) {
      return res.status(409).json({ error: "This is a native Codex subagent — it is read-only in Callboard and cannot be archived on its own" });
    }
    const meta = parseChatMetadata(chat.metadata);
    if (!getParentChatId(meta)) {
      return res.status(400).json({ error: "This chat has no parent — archive it from its card instead" });
    }
    // A parent pointer that no longer resolves: the lineage promotes this chat
    // to the root of its own card, and on a card root the flag IS the card's
    // archive (`strandedChildArchiveAt` in card-fields.ts). So the card path
    // owns it — archiving is refused like any root (writing the flag here
    // would close the card without the unpin), and unarchiving reopens the
    // card through patchCardFields, which clears the flag in the same write.
    if (walkToRootId(chat.id) === chat.id && isCardEligible(chat)) {
      if (archived) {
        return res.status(400).json({ error: "This chat's parent no longer exists, so it is the root of its own card — archive it from its card instead" });
      }
      if (meta.childArchived === true) {
        if (!patchCardFields(chat.id, { lifecycle: "open" })) {
          return res.status(500).json({ error: "Failed to update the child's archived flag" });
        }
        clearListCaches();
        sessionRegistry.notifyMetadata(chat.id, { childArchived: false });
        sessionRegistry.notifyMetadata(chat.id, { cardEvent: "updated" });
      }
      return res.json(findChat(chat.id, false) ?? chat);
    }
    // Transition-only, like treeArchivedAt: re-archiving keeps the stamp
    // describing when the child was put away.
    if ((meta.childArchived === true) !== archived) {
      if (writeQuietMetadata(chat, childArchiveFields(archived)) === "unwritten") {
        return res.status(500).json({ error: "Failed to update the child's archived flag" });
      }
      // Decides which rows the sidebar keeps, so cached pages are now wrong,
      // and other tabs refetch on the event (any payload bumps their
      // metadataVersion). Not a `cardEvent`: a child is not a card.
      clearListCaches();
      sessionRegistry.notifyMetadata(chat.id, { childArchived: archived });
    }
    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error toggling child archive: ${err}`);
    res.status(500).json({ error: "Failed to update the child's archived flag", details: err.message });
  }
});

/** Longest message key accepted — the frontend's keys are a timestamp and two short tokens. */
const MAX_STAR_KEY_LENGTH = 200;
/** Stars kept per chat. A navigation aid, not a store: past this the oldest are dropped. */
const MAX_STARRED_MESSAGES = 500;

/** `metadata.starredMessages`, keeping only well-formed keys. */
function readStarredMessages(meta: Record<string, any>): string[] {
  const raw = meta.starredMessages;
  if (!Array.isArray(raw)) return [];
  return raw.filter((key): key is string => typeof key === "string" && key.length > 0 && key.length <= MAX_STAR_KEY_LENGTH);
}

/**
 * Star or unstar ONE message.
 *
 * A delta, never the whole list: the same chat is routinely open in two tabs
 * over remote access, and a list PUT from a tab that loaded before the other
 * one starred something would silently unstar it. The read-modify-write below
 * runs inside one synchronous handler, so two deltas cannot interleave, and
 * both are idempotent — a retried request lands in the same state.
 *
 * The key is opaque here. It is minted by the frontend from the message's
 * position in the parsed transcript (see `frontend/src/utils/starredMessages.ts`
 * for why), and the server only stores it. Quiet, like the pin: a star is
 * view state, not activity in the chat.
 */
chatsRouter.patch("/:id/star", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Star or unstar a message in a chat'
  // #swagger.description = 'Adds or removes one message key in metadata.starredMessages. Idempotent. Creates a file storage record if the chat only exists on the filesystem.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["messageKey", "starred"],
          properties: {
            messageKey: { type: "string", description: "The message's star key" },
            starred: { type: "boolean", description: "Whether the message should be starred" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "{ starredMessages, starredMessagesRev }: every starred key after the change, and the list's revision" } */
  /* #swagger.responses[400] = { description: "Invalid request body" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const { messageKey, starred } = req.body ?? {};
  if (typeof messageKey !== "string" || !messageKey || messageKey.length > MAX_STAR_KEY_LENGTH) {
    return res.status(400).json({ error: `messageKey must be a non-empty string of at most ${MAX_STAR_KEY_LENGTH} characters` });
  }
  if (typeof starred !== "boolean") {
    return res.status(400).json({ error: "starred must be a boolean" });
  }

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    const meta = parseChatMetadata(chat.metadata);
    const current = readStarredMessages(meta).filter((key) => key !== messageKey);
    const starredMessages = starred ? [...current, messageKey].slice(-MAX_STARRED_MESSAGES) : current;
    // Bumped on every write, so a client can tell a chat record it fetched
    // before its own star landed from one fetched after, and keep the newer.
    const starredMessagesRev = (Number.isInteger(meta.starredMessagesRev) ? meta.starredMessagesRev : 0) + 1;

    if (writeQuietMetadata(chat, { ...meta, starredMessages, starredMessagesRev }) === "unwritten") {
      return res.status(500).json({ error: "Failed to update starred messages" });
    }

    res.json({ starredMessages, starredMessagesRev });
  } catch (err: any) {
    log.error(`Error updating starred messages: ${err}`);
    res.status(500).json({ error: "Failed to update starred messages", details: err.message });
  }
});

/**
 * File a chat into a sidebar folder, move it to another, or take it out.
 *
 * `metadata.sidebarFolder`, never `folder`: a chat's `folder` is its working
 * directory, and this is a label the user chose. See shared/types/sidebarFolder.ts.
 *
 * Roots only. A sidebar row is a whole lineage group, filed by its root, so a
 * folder on a child would be a value nothing reads; refusing it says so rather
 * than storing it. Clearing is always allowed, so a stray child folder written
 * by hand can still be removed.
 *
 * Archiving does not touch this, unlike the pin (card-archive-unpin.ts): a pin
 * is a seat at the top of the list that archived work should give up, while a
 * folder is where the work is kept, archived or not.
 */
/**
 * The spelling to store a folder name under: an existing folder's, when any
 * other root chat record — archived, in another space, off every page —
 * already names one equal ignoring case; otherwise the name as given.
 *
 * Server-side because only the server sees every record. The dialog can only
 * match against the chats it has loaded, so without this, typing "work" while
 * "Work" holds only archived chats would mint a second folder, and the two
 * would render as identical WORK headers the moment both are on screen.
 *
 * The chat being filed is skipped, so a folder's only member can be recased.
 * When several spellings already exist (written before this check), the first
 * in sort order wins, so the answer is stable. One snapshot scan per PATCH.
 */
function canonicalSidebarFolder(name: string, chatId: string): string {
  const spellings: string[] = [];
  for (const record of listChatsSnapshot()) {
    if (record.id === chatId) continue;
    const meta = parseChatMetadata(record.metadata);
    const existing = readSidebarFolder(meta);
    if (existing === undefined || !sameSidebarFolder(existing, name)) continue;
    if (!isSidebarFolderEligible(meta, record.id)) continue;
    // The exact spelling already exists: that is the folder being asked for.
    if (existing === name) return name;
    spellings.push(existing);
  }
  if (spellings.length === 0) return name;
  return spellings.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
}

chatsRouter.patch("/:id/sidebar-folder", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Set or clear the sidebar folder of a chat'
  // #swagger.description = 'Writes metadata.sidebarFolder, which files a root chat (and the tree under it) into its own sidebar section. The name is trimmed; empty or null removes the chat from its folder (stored as null). Max 64 characters; control and invisible characters are rejected. Only root chats (no parentChatId/forkedFrom) can be filed. Archiving never clears it. Returned by GET /api/chats?includeFoldered=true even outside the pagination window. Creates a file storage record if the chat only exists on the filesystem. View-only: updated_at is not bumped.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["sidebarFolder"],
          properties: {
            sidebarFolder: { type: ["string", "null"], description: "Folder name, or null/empty to remove from its folder" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Updated chat" } */
  /* #swagger.responses[400] = { description: "Invalid folder name, or the chat is not a root chat" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const body = req.body ?? {};
  if (!("sidebarFolder" in body)) {
    return res.status(400).json({ error: "sidebarFolder is required (a string, or null to clear)" });
  }
  const parsed = parseSidebarFolder(body.sidebarFolder);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    // Eligibility reads the ENRICHED metadata findChat returns, on purpose: a
    // native Codex child's parent is inferred at read time and never stored,
    // and it is still a child.
    const meta = parseChatMetadata(chat.metadata);
    if (parsed.value !== null && !isSidebarFolderEligible(meta, chat.id)) {
      return res.status(400).json({ error: "Only a root chat can be filed into a folder; its tree goes with it" });
    }

    // Nothing stored means nothing to clear — and materializing a record just
    // to write `null` into it would be a write with no meaning.
    if (parsed.value === null && chat._from_filesystem) return res.json(chat);

    const folder = parsed.value === null ? null : canonicalSidebarFolder(parsed.value, chat.id);

    // Only the one key. `chat.metadata` is the enriched read model (native
    // lifecycle, evidence, inferred parents) and must not be written back
    // over the stored record; the store merges. A record-less chat is
    // materialized from its read model — which for an eligible chat is just
    // its session ids and provider, since enrichment only adds to children.
    if (writeQuietMetadata(chat, { sidebarFolder: folder }) === "unwritten") {
      return res.status(500).json({ error: "Failed to set folder" });
    }

    // Like the pin, the folder decides which rows a list response carries.
    clearListCaches();
    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error setting sidebar folder: ${err}`);
    res.status(500).json({ error: "Failed to set folder", details: err.message });
  }
});

/**
 * The longest title a chat may carry, matching the `set_chat_title` tool's cap
 * so a title a session can set is one the user can type back, and the other way
 * round. Generated titles never come close — the titler is asked for a handful
 * of words — so this only ever binds on a hand-written one.
 */
const MAX_TITLE_LENGTH = 240;

/**
 * Answer for every way the store can decline the write. Deliberately does not
 * say *which* — the three causes are not distinguishable from here, and naming
 * one ("its metadata could not be read") would misdirect diagnosis on a full
 * disk, at the moment the record has in fact just been damaged. What it can
 * promise is the part the user needs: the title they asked for is not stored.
 */
const TITLE_WRITE_FAILED = "Could not update this chat's record, so its title is unchanged — its stored metadata may be unreadable, or the write itself failed";

/**
 * Persist a chat's title, whoever chose it — typed by the user or produced by
 * the titler. Both routes below go through here, because both are renames and
 * a rename has two properties that a naive metadata write gets wrong.
 *
 * **It must not resurface the chat.** A title is a label, not activity, and
 * `upsertChat` stamps `updated_at = now` on every existing record it touches.
 * The sidebar hides that (its list route overrides both timestamps from the
 * session log) but the board does not: card rollup takes `lastActivityAt` from
 * `max(member.updated_at)` and computes `unread` as `updated_at > lastReadAt`,
 * so renaming one member of a card quiet for three weeks sorts it to the top
 * of the board wearing an unread dot for a conversation nobody added to. Hence
 * `touch: false`, the same flag `patchCardFields` already uses to write a card
 * title without faking activity — and hence the *created* record carrying the
 * timestamps the session log gave it rather than today's.
 *
 * **It must not be able to destroy what it cannot read.** `updateChatMetadata`
 * read-merge-writes and fails closed on a record whose metadata does not
 * parse; a bare upsert replaces the blob wholesale, so an unreadable record —
 * a hand edit, or one truncated by a crash mid-write before `saveChat` moved to
 * tmp + rename — would have `session_ids`, `card`, `parentChatId` and the rest silently
 * replaced by `{"title":"..."}`. `parseChatMetadata` cannot report that: it
 * answers `{}` for unreadable and for empty alike.
 *
 * Returns "unwritten" for that case, so the caller can refuse instead of
 * reporting a success that ate the record.
 *
 * `false` from `updateChatMetadata` means only *the store did not write*, and
 * three things produce it: no record to merge into, metadata that would not
 * parse, and `saveChat` itself throwing (`ENOSPC` and friends — its `catch`
 * swallows those into the same `false`). Only the first wants a different
 * answer, and it is settled *before* the call rather than after: `findChat`
 * sets `_from_filesystem` in exactly the branch where the store had nothing,
 * so the record-less case — roughly a third of chats, which have only ever
 * existed as a session log — is already known here. Asking `getChat` instead
 * would be two more uncached full-corpus directory scans (~44ms each on ~9k
 * records) of synchronous blocked event loop, on the very chats this path
 * exists to serve.
 */
function writeChatTitle(chat: any, title: string | null): "ok" | "unwritten" {
  return writeQuietMetadata(chat, { title });
}

/**
 * The write behind {@link writeChatTitle}, for any metadata field that is a
 * label or view state rather than activity — `lastReadAt` too, which a bumped
 * `updated_at` would immediately contradict (rollup's `updated_at >
 * lastReadAt` would read "unread" right after marking read). Bookmark, pin,
 * permissions and summon-dismiss write through here for the same reason: none
 * of them is something happening in the chat, so none may resurface its card.
 */
function writeQuietMetadata(chat: any, fields: Record<string, unknown>): "ok" | "unwritten" {
  if (!chat._from_filesystem) {
    return chatFileService.updateChatMetadata(chat.id, fields, { touch: false }) ? "ok" : "unwritten";
  }

  chatFileService.upsertChat(chat.id, chat.folder, chat.session_id, {
    metadata: JSON.stringify({ ...parseChatMetadata(chat.metadata), ...fields }),
    created_at: chat.created_at,
    updated_at: chat.updated_at,
  });
  return "ok";
}

// Set a chat's title by hand
chatsRouter.patch("/:id/title", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Set a chat title'
  // #swagger.description = 'Stores a user-supplied title in chat metadata and notifies open clients. An empty (or whitespace-only) title clears the stored one, so the chat falls back to its auto-derived preview — the same reset the set_chat_title tool offers. Creates a file storage record if the chat only exists on the filesystem.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "string", description: "New title (max 240 chars). Empty resets to the auto-derived preview." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "{ title }: the stored title, or null if it was cleared" } */
  /* #swagger.responses[400] = { description: "Invalid request body" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[500] = { description: "The chat's record could not be updated, so its title is unchanged" } */
  const { title } = req.body ?? {};
  if (typeof title !== "string") {
    return res.status(400).json({ error: "title must be a string" });
  }
  const trimmed = title.trim();
  if (trimmed.length > MAX_TITLE_LENGTH) {
    return res.status(400).json({ error: `Title must be ${MAX_TITLE_LENGTH} characters or fewer` });
  }

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    // null rather than "" for the cleared case, matching `set_chat_title`: every
    // reader spells the fallback `meta.title || preview`, and a stored empty
    // string would take the same branch while looking like a deliberate blank.
    const stored = trimmed || null;

    if (writeChatTitle(chat, stored) === "unwritten") {
      return res.status(500).json({ error: TITLE_WRITE_FAILED });
    }

    sessionRegistry.notifyMetadata(chat.id, { title: stored });
    clearListCaches();
    res.json({ title: stored });
  } catch (err: any) {
    log.error(`Error setting chat title: ${err}`);
    res.status(500).json({ error: "Failed to set chat title", details: err.message });
  }
});

/**
 * How much of a conversation the titler is shown.
 *
 * Generous for a 3-8 word title and nowhere near a working chat's real size,
 * so the number is not really a budget question — it is the premise of
 * {@link condenseTranscript}, which has to decide *which* few thousand
 * characters those are.
 */
const TITLE_TRANSCRIPT_BUDGET = 6000;

/** Stands in for the dropped middle, so the model can see that there was one. */
const TRANSCRIPT_ELISION = "\n\n[... middle of the conversation omitted ...]\n\n";

/**
 * Flatten parsed messages into the plain text a title can be derived from.
 *
 * User and assistant TEXT blocks only. Thinking, tool_use and tool_result are
 * dropped rather than summarised: on a working chat they are the overwhelming
 * majority of the bytes and almost none of the subject, so keeping them would
 * spend the budget above on file paths and diff hunks instead of on what was
 * being discussed.
 *
 * Subagent messages (`teamName` set) go too, for the reason `flattenForHandoff`
 * drops them in `agents/handoff.ts`: the session parsers splice nested detail
 * into the timeline in timestamp order, so a brief to an agent is a plain
 * `[user]` turn and its report a plain `[assistant]` one, indistinguishable
 * from the conversation. Left in, they routinely dwarf the parent thread and
 * both ends of {@link condenseTranscript}'s split land in agent chatter.
 */
function transcriptForTitle(messages: ParsedMessage[]): string {
  return messages
    .filter((m) => !m.teamName && m.type === "text" && (m.role === "user" || m.role === "assistant") && m.content?.trim())
    .map((m) => `[${m.role}] ${m.content.trim()}`)
    .join("\n\n")
    .trim();
}

/**
 * Cap the transcript by keeping BOTH ends of it.
 *
 * Cutting the tail off would reproduce the very title this action exists to
 * replace: the opening of a chat is exactly what the new-chat auto-title was
 * already derived from, so a head-only excerpt of a long chat would re-derive
 * roughly the same words and the button would look broken. The end is where
 * the work actually got to and the beginning is what it was asked for, so the
 * budget is split evenly between them and the middle goes.
 */
function condenseTranscript(transcript: string): string {
  if (transcript.length <= TITLE_TRANSCRIPT_BUDGET) return transcript;
  const half = Math.floor(TITLE_TRANSCRIPT_BUDGET / 2);
  return transcript.slice(0, half) + TRANSCRIPT_ELISION + transcript.slice(-half);
}

// Re-derive a chat's title from its current contents
chatsRouter.post("/:id/regenerate-title", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Regenerate a chat title from its current contents'
  // #swagger.description = 'Re-derives the title from the whole conversation (not just its first message, which is what the new-chat auto-title used), persists it to chat metadata, and notifies open clients. Creates a file storage record if the chat only exists on the filesystem.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "{ title }: the newly generated title" } */
  /* #swagger.responses[400] = { description: "The chat ran on a removed harness and cannot be titled" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  /* #swagger.responses[422] = { description: "The chat has no readable conversation to title" } */
  /* #swagger.responses[500] = { description: "The chat's record could not be updated, so its title is unchanged" } */
  /* #swagger.responses[502] = { description: "The model produced no usable title" } */
  const chat = findChat(req.params.id, false) as any;
  if (!chat) return res.status(404).json({ error: "Chat not found" });

  try {
    const meta: Record<string, any> = parseChatMetadata(chat.metadata);

    // Refused by name, exactly as the fork route above does it: the provider
    // lookup below falls back to claude-code, which would go looking for these
    // session ids under ~/.claude/projects, find nothing, and answer 422 "no
    // readable conversation" — false of a chat that has a conversation no
    // surviving provider can read.
    if (isRetiredProvider(meta.provider)) {
      return res
        .status(400)
        .json({ error: `This chat ran on ${RETIRED_PROVIDER_LABELS[meta.provider]}, which has been removed. Its title cannot be regenerated.` });
    }

    // Same session set and provider resolution as GET /:id/messages: a chat's
    // contents are every session it has ever resumed under, not only the
    // current one.
    const sessionIds: string[] = Array.isArray(meta.session_ids) ? [...meta.session_ids] : [];
    if (chat.session_id && !sessionIds.includes(chat.session_id)) sessionIds.push(chat.session_id);

    const messages = sessionIds.length > 0 ? readChatSessionMessages(chat, sessionIds) : [];

    const transcript = condenseTranscript(transcriptForTitle(messages));
    if (!transcript) {
      return res.status(422).json({ error: "This chat has no readable conversation to title" });
    }

    const title = await generateChatTitleFromTranscript(transcript, resolveEffectiveSettings({ kind: "chat", provider: meta.provider, meta }));
    if (!title) {
      return res.status(502).json({ error: "Could not generate a title for this chat — try again" });
    }

    // Re-read the record rather than reusing the one found above: a model call
    // sits between the two, and the fallback inside `writeChatTitle` writes a
    // metadata blob wholesale, so a pre-generation copy would silently drop
    // any field (lastReadAt, cardId, chatStatus, ...) written while we waited.
    // On the common path this is belt and braces — `updateChatMetadata` merges
    // against whatever is on disk at write time — but the fallback runs off
    // the record handed to it.
    const fresh = (findChat(req.params.id, false) as any) ?? chat;

    if (writeChatTitle(fresh, title) === "unwritten") {
      return res.status(500).json({ error: TITLE_WRITE_FAILED });
    }

    sessionRegistry.notifyMetadata(fresh.id, { title });
    clearListCaches();
    res.json({ title });
  } catch (err: any) {
    log.error(`Error regenerating chat title: ${err}`);
    res.status(500).json({ error: "Failed to regenerate chat title", details: err.message });
  }
});

// A chat's effective permissions — what its live session decides with.
chatsRouter.get("/:id/permissions", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get effective chat permissions'
  // #swagger.description = 'The permissions the chat\'s session currently decides tool calls with: the stored defaultPermissions, normalized (a missing browserControl, computerControl or sandboxControl axis reads as deny). Includes every ceiling the chat inherited when it was started (a spawned child, an aside, an agent, cron, trigger or job run), since those are applied when it is created. null means the chat has none, which reads as ask on every axis and deny for browser, computer and sandbox use. Cheap enough to poll: the chat view re-checks it before an artifact writes to its storage.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "{ defaultPermissions: DefaultPermissions | null }" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  try {
    const permissions = chatEffectivePermissions(req.params.id);
    if (permissions === undefined) return res.status(404).json({ error: "Chat not found" });
    res.json({ defaultPermissions: permissions });
  } catch (err: any) {
    log.error(`Error reading chat permissions: ${err}`);
    res.status(500).json({ error: "Failed to read chat permissions", details: err.message });
  }
});

// Update default permissions on a chat
chatsRouter.patch("/:id/permissions", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Update chat permissions'
  // #swagger.description = 'Update the default tool permissions for a chat. Changes take effect immediately for future tool use checks. The browserControl (Browser Use), computerControl (Computer Use) and sandboxControl (Sandbox desktop) axes are the exception to this router\'s bearer-key access: CHANGING any of them requires a logged-in same-origin session, because allow means unattended GUI control and an agent must not be able to raise the level that governs it. Requests that leave them unchanged — or omit them, which preserves the stored value — are unaffected. Exception: if computerControl changes and browserControl is omitted, the request is treated as coming from a pre-split client — deny also denies browserControl (and sandboxControl, if omitted), and ask or allow is refused with 409 stale_client.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["defaultPermissions"],
          properties: {
            defaultPermissions: {
              type: "object",
              required: ["fileRead", "fileWrite", "codeExecution", "webAccess"],
              properties: {
                fileRead: { type: "string", enum: ["allow", "ask", "deny"] },
                fileWrite: { type: "string", enum: ["allow", "ask", "deny"] },
                codeExecution: { type: "string", enum: ["allow", "ask", "deny"] },
                webAccess: { type: "string", enum: ["allow", "ask", "deny"] },
                browserControl: { type: "string", enum: ["allow", "ask", "deny"], description: "Browser Use. Changing it requires a logged-in same-origin session. Omit to keep the stored value. — unless computerControl changes in the same request (pre-split client): then a computerControl deny also denies this, and ask/allow is refused with 409." },
                computerControl: { type: "string", enum: ["allow", "ask", "deny"], description: "Computer Use (desktop). Changing it requires a logged-in same-origin session. Omit to keep the stored value." },
                sandboxControl: { type: "string", enum: ["allow", "ask", "deny"], description: "Sandbox desktop (a desktop in a hardened container: fresh per session when Callboard manages it, or a shared one the operator runs). Changing it requires a logged-in same-origin session. Omit to keep the stored value." }
              }
            },
            modelReview: { type: "boolean", description: "Screen permission asks with the model safety reviewer before a person sees them. Omit to keep the stored value." },
            parentAnswers: { type: "boolean", description: "Also offer permission prompts to the parent chat. Omit to keep the stored value." },
            questionRouting: { type: "string", enum: ["user", "parent", "parent_decides"], description: "Who answers this chat's questions (AskUserQuestion): user, parent (held for the parent chat) or parent_decides (held for the parent, which may pass one to the user). Changing it to user hands any question held for the parent to the user now. A Codex or pi chat, or one with no parent, stores user instead, and the response carries a questionRoutingNote saying why. Omit to keep the stored value." }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Updated chat, plus questionRoutingNote when the requested questionRouting was stored as user" } */
  /* #swagger.responses[400] = { description: "Invalid request body" } */
  /* #swagger.responses[403] = { description: "Changing browserControl, computerControl or sandboxControl from a bearer key or a cross-origin request" } */
  /* #swagger.responses[409] = { description: "A request that changes computerControl to ask/allow without a browserControl key (an older tab, from before the axes were split); nothing is applied" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const { defaultPermissions } = req.body;
  if (!defaultPermissions || typeof defaultPermissions !== "object" || Array.isArray(defaultPermissions)) {
    return res.status(400).json({ error: "defaultPermissions must be an object" });
  }

  const validLevels = ["allow", "ask", "deny"];
  const requiredKeys = ["fileRead", "fileWrite", "codeExecution", "webAccess"];
  for (const key of requiredKeys) {
    if (!validLevels.includes(defaultPermissions[key])) {
      return res.status(400).json({ error: `${key} must be one of: allow, ask, deny` });
    }
  }

  const CONTROL_AXES = ["browserControl", "computerControl", "sandboxControl"] as const;
  for (const axis of CONTROL_AXES) {
    if (Object.hasOwn(defaultPermissions, axis) && !validLevels.includes(defaultPermissions[axis])) {
      return res.status(400).json({ error: `${axis} must be one of: allow, ask, deny` });
    }
  }
  // Who else may answer an "ask" (shared/types/permissions.ts). Same actors as
  // the four axes: an API key that may set an axis to "allow" gains nothing
  // by letting a reviewer or a parent (capped at its own policy) answer.
  const { modelReview, parentAnswers, questionRouting } = req.body;
  for (const [key, value] of [
    ["modelReview", modelReview],
    ["parentAnswers", parentAnswers],
  ] as const) {
    if (value !== undefined && typeof value !== "boolean") return res.status(400).json({ error: `${key} must be a boolean` });
  }
  // Who answers the chat's questions (parent-questions.ts). Same actors as
  // parentAnswers: it gives the parent no tool authority.
  if (questionRouting !== undefined && !(QUESTION_ROUTINGS as readonly unknown[]).includes(questionRouting)) {
    return res.status(400).json({ error: `questionRouting must be one of: ${QUESTION_ROUTINGS.join(", ")}` });
  }

  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    const meta: Record<string, any> = parseChatMetadata(chat.metadata);

    /**
     * The control axes (`browserControl` — Browser Use, `computerControl` —
     * Computer Use, `sandboxControl` — Sandbox desktop) are not like the other
     * four: they are the ones an agent could usefully raise on its own chat.
     *
     * This router sits under `requireAuth`, which accepts a Bearer `cbk_` key —
     * correct for the four axes, where the API is a supported way to widen a
     * chat's own permissions. The control axes are different because of what
     * they mean: `allow` is unattended GUI control. An agent holding a key
     * could flip its chat from `ask` to `allow`, and while that revokes any
     * live grant (the level is in the signature), the human's *next* Enable
     * click — made for an ordinary reason, believing they are enabling the
     * `ask` behaviour they configured — would hand over unattended control.
     * Before the level governed prompting, that flip bought almost nothing.
     *
     * So changing any of them keeps the guarantees of the control plane it
     * governs (`requireSessionAuth` + `requireControlOrigin` in
     * routes/computer-use.ts): a logged-in, same-origin human, never an API
     * key. Leaving it alone is unrestricted — an API client updating the other
     * four axes is unaffected, and an omitted key preserves the stored value
     * rather than being normalized down to `deny` behind the human's back.
     * That includes a tab whose bundle predates `browserControl` when it
     * leaves `computerControl` alone: the stored Browser Use level is kept —
     * and a tab whose bundle predates `sandboxControl`, which never sends it:
     * the stored Sandbox desktop level is kept, whatever else it changes.
     *
     * A body that CHANGES `computerControl` without any `browserControl` key
     * can only come from such a tab, where that row meant "Browser & Computer
     * Control". Taking it at face value would be wrong both ways, so:
     *  - Deny → also deny Browser Use (and Sandbox desktop, which that tab
     *    cannot show). Tightening only, and it is what the person asked for:
     *    no GUI control.
     *  - Ask/Allow → refused with 409 (after the auth checks). They meant the
     *    browser; applying it would silently grant desktop-only Computer Use.
     *    Reloading the tab shows the two separate rows.
     */
    const level = (value: unknown) => (value === "allow" || value === "ask" ? value : "deny");
    const AXIS_LABELS = { browserControl: "Browser Use", computerControl: "Computer Use", sandboxControl: "Sandbox desktop" } as const;
    const stored = {
      browserControl: level(meta.defaultPermissions?.browserControl),
      computerControl: level(meta.defaultPermissions?.computerControl),
      sandboxControl: level(meta.defaultPermissions?.sandboxControl),
    };
    const resolvedControl = { ...stored };
    for (const axis of CONTROL_AXES) if (Object.hasOwn(defaultPermissions, axis)) resolvedControl[axis] = level(defaultPermissions[axis]);
    const staleTabChange = !Object.hasOwn(defaultPermissions, "browserControl") && resolvedControl.computerControl !== stored.computerControl;
    if (staleTabChange && resolvedControl.computerControl === "deny") {
      resolvedControl.browserControl = "deny";
      if (!Object.hasOwn(defaultPermissions, "sandboxControl")) resolvedControl.sandboxControl = "deny";
    }
    for (const axis of CONTROL_AXES) {
      const requested = resolvedControl[axis];
      if (requested !== stored[axis]) {
        if (res.locals?.authMethod !== "session") {
          log.warn(`Rejected a ${res.locals?.authMethod ?? "unauthenticated"} attempt to set ${axis}=${requested} on ${chat.id}`);
          return res.status(403).json({ error: `Changing ${AXIS_LABELS[axis]} requires a logged-in session, not an API key.`, code: "denied" });
        }
        const originError = controlOriginError(req);
        if (originError) return res.status(403).json({ error: originError, code: "denied" });
      }
    }
    if (staleTabChange && resolvedControl.computerControl !== "deny") {
      log.warn(`Refused a stale-tab attempt to set computerControl=${resolvedControl.computerControl} without browserControl on ${chat.id}`);
      return res.status(409).json({
        error:
          "This tab is running an older Callboard version. Browser & Computer Control has been split into Browser Use and Computer Use. Reload the tab and set them again; nothing was changed.",
        code: "stale_client",
      });
    }

    // Configuration, not activity, so quiet like /read. Nothing keys on this
    // record's updated_at to notice the change: the permission check re-reads
    // the record from disk on every tool call (getDefaultPermissions in
    // services/claude.ts), and the list caches are cleared below.
    const fields: Record<string, any> = { ...meta, defaultPermissions: { ...normalizePermissions(defaultPermissions), ...resolvedControl } };
    // Stored only when on; turning one off clears the key (absent = off).
    for (const [key, value] of [
      ["modelReview", modelReview],
      ["parentAnswers", parentAnswers],
    ] as const) {
      if (value !== undefined) fields[key] = value ? true : null;
    }
    // Same rule as start_chat_session: only a Claude Code chat with a parent
    // asks questions a parent could answer. Anything else stores "user" and
    // says why, rather than keeping a mode that would never apply.
    const routingProvider = typeof meta.provider === "string" && meta.provider ? meta.provider : "claude-code";
    const hasParent = typeof meta.parentChatId === "string" && meta.parentChatId !== "";
    const appliedRouting: string | undefined =
      questionRouting === undefined || questionRouting === "user" || (routingProvider === "claude-code" && hasParent) ? questionRouting : "user";
    const questionRoutingNote =
      appliedRouting === questionRouting
        ? undefined
        : routingProvider !== "claude-code"
          ? `questionRouting "${questionRouting}" was not applied: a ${routingProvider} chat has no question tool, so it never asks one. Stored "user".`
          : `questionRouting "${questionRouting}" was not applied: this chat has no parent chat to answer its questions. Stored "user".`;
    if (appliedRouting !== undefined) fields.questionRouting = appliedRouting === "user" ? null : appliedRouting;
    if (writeQuietMetadata(chat, fields) === "unwritten") {
      return res.status(500).json({ error: "Failed to update permissions" });
    }
    // An open question held for the parent follows the new setting now: to
    // the user when it is "user" (never left held under a setting that says otherwise).
    if (appliedRouting !== undefined) {
      reconcileChildQuestionRouting([chat.id, ...(chat.session_id && chat.session_id !== chat.id ? [chat.session_id] : [])], appliedRouting as QuestionRouting);
    }

    clearListCaches();
    const updated = findChat(chat.id, false) ?? chat;
    res.json(questionRoutingNote ? { ...updated, questionRoutingNote } : updated);
  } catch (err: any) {
    log.error(`Error updating permissions: ${err}`);
    res.status(500).json({ error: "Failed to update permissions", details: err.message });
  }
});

// Mark a chat as read (set lastReadAt timestamp in metadata)
chatsRouter.patch("/:id/read", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Mark a chat as read'
  // #swagger.description = 'Sets lastReadAt in chat metadata to the current time. Creates a file storage record if the chat only exists on the filesystem.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "Updated chat" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    // Must not bump updated_at (or the card reads unread again) and must not
    // replace a record it cannot read — see writeChatTitle. The whole blob
    // findChat resolved is merged, not just lastReadAt: it carries the native
    // Codex lineage overlay, and a read is one of the points that persists it.
    const fields = { ...parseChatMetadata(chat.metadata), lastReadAt: new Date().toISOString() };
    if (writeQuietMetadata(chat, fields) === "unwritten") {
      return res.status(500).json({ error: "Failed to mark chat as read" });
    }

    clearListCaches();
    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error marking chat as read: ${err}`);
    res.status(500).json({ error: "Failed to mark chat as read", details: err.message });
  }
});

// (The old PATCH /:id/card assign/unassign endpoint is gone: card
// membership is lineage, derived from the parentage tree, so there is
// nothing to assign. Card edits go through PATCH /api/cards/:id
// — the id is the root chat.)

// Dismiss a summon on a chat
chatsRouter.patch("/:id/summon", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Dismiss a summon on a chat'
  // #swagger.description = 'Clear the summon notification from chat metadata.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "Updated chat" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  try {
    const chat = findChat(req.params.id, false) as any;
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    // Dismissing is view state: quiet, like /read.
    if (writeQuietMetadata(chat, { ...parseChatMetadata(chat.metadata), summon: null }) === "unwritten") {
      return res.status(500).json({ error: "Failed to dismiss summon" });
    }

    clearListCaches();

    // Clear summon from registry and notify metadata change
    sessionRegistry.clearSummon(chat.id);
    sessionRegistry.notifyMetadata(chat.id, { summon: null });

    res.json(findChat(chat.id, false) ?? chat);
  } catch (err: any) {
    log.error(`Error dismissing summon: ${err}`);
    res.status(500).json({ error: "Failed to dismiss summon", details: err.message });
  }
});

/**
 * A per-id refusal from {@link deleteOneChat}.
 *
 * Carries both shapes its two callers need: `body` is what the single-chat
 * route answers with verbatim (so folding that route onto this helper changed
 * none of its responses), and `reason` is the one-line string the bulk route
 * reports per id.
 */
class ChatDeleteError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly reason: string,
  ) {
    super(reason);
  }
}

/**
 * Delete one chat: its session log in the provider's native storage (and its
 * earlier sessions' — {@link deleteEarlierSessionLogs}), then its stored record. Returns the id a metadata notification should name.
 *
 * Extracted so `DELETE /:id` and `POST /bulk-delete` cannot come to disagree
 * about what deleting a chat means — and the part most worth not re-deciding
 * is what this does about a chat's CHILDREN, which is next to nothing: a
 * legacy child gets its drawlatch identity stamped first (it was derived from
 * this lineage — see session-caller.ts), and is otherwise untouched. A chat forked
 * from this one keeps its own record and its own session files; it is left
 * with a parent pointer at a chat that no longer exists, which the lineage
 * walk already tolerates (see `lineageOf` in ChatTreeList, and
 * `walkToRootId`). Deleting five chats is therefore exactly five of these,
 * never a cascade.
 *
 * Caches and notifications are the caller's: the single route clears and
 * notifies once per chat, the bulk route once per batch.
 *
 * `storedRecord` is the batch's escape from paying for the store lookup twice
 * per id — see {@link findChat}'s parameter of the same name, and the snapshot
 * the bulk route builds. `undefined` means "look it up", which is what the
 * single route wants.
 */
function deleteOneChat(id: string, storedRecord?: SharedChat | null, children?: ReadonlyMap<string, SharedChat[]>): string {
  try {
    // The deletion rule, not the control one: a native child whose rollout is
    // gone has nothing left to protect and must not be an undeletable ghost.
    assertNativeAgentDeletable(id);
  } catch (error) {
    const message = (error as Error).message;
    throw new ChatDeleteError(409, { error: "native_child_read_only", message }, message);
  }
  // Find the chat (checks file storage + filesystem)
  const chat = findChat(id, false, storedRecord);

  if (!chat) throw new ChatDeleteError(404, { error: "Chat not found" }, "Chat not found");
  if (chat._provider_resolution_error) {
    throw new ChatDeleteError(409, { error: chat._provider_resolution_error }, chat._provider_resolution_error);
  }
  const meta = parseChatMetadata(chat.metadata);
  const provider = getSessionProviders().find((p) => p.kind === (meta.provider ?? "claude-code"));
  // Delete only the authoritative namespace, and only then remove metadata.
  // A routing failure must not partially delete a stored chat.
  if (provider) {
    provider.deleteSessionFiles(chat.session_id);
    deleteEarlierSessionLogs(provider, chat, meta);
  }
  // The same record `findChat` resolved above, not a second lookup for it: on
  // a miss that lookup is the whole-directory scan this parameter exists to
  // avoid, and it would answer identically — nothing between here and there
  // touches the record.
  const fileChat = storedRecord !== undefined ? storedRecord : chatFileService.getChat(id);
  // The one thing done for the children: a legacy child (no identity stamp)
  // takes its drawlatch caller from its lineage, so stamp what it derives now,
  // while this chat still exists — deleting it must not change who they run as.
  stampChildrenBeforeDelete(
    new Set([id, ...(fileChat ? [fileChat.id, fileChat.session_id] : [])]),
    children ?? childrenByParent(chatFileService.getAllChats()),
  );
  if (fileChat) chatFileService.deleteChat(fileChat.session_id);
  // Held messages are owned by the chat; nothing could ever deliver them now.
  heldMessageService.deleteAll(id);
  if (fileChat && fileChat.id !== id) heldMessageService.deleteAll(fileChat.id);
  // So are its Sandbox desktop deliverables, and any sandbox kept to recover them.
  // Its lineage links come from the record already in hand: no further lookup per id.
  deleteSandboxChatData(fileChat?.id ?? id, fileChat ? (parseChatMetadata(fileChat.metadata) as Record<string, unknown>) : {});
  if (fileChat && fileChat.id !== id) deleteSandboxChatData(id);
  return fileChat?.id ?? id;
}

/**
 * Remove the logs of a deleted chat's EARLIER sessions — every id in
 * `session_ids` besides the current one, which the caller has removed. Left
 * behind, the chat's history outlived its deletion, and its id still resolved
 * through `findChat`'s session-log fallback.
 *
 * Narrow on purpose: only ids of a safe shape ({@link SAFE_SESSION_ID} — no
 * separators, so no path can be built out of one), and
 * only ids no other stored record claims as its session or one of its
 * sessions — and only when every other record could be read, since an
 * unreadable one might claim an id. Each goes through the provider's own
 * exact-name removal, as the current one does. Best effort: the current log and the record are what a
 * delete must remove, so a failure here is logged, never thrown.
 */
/** The session-id shape git-trail-backfill's `isSafeSessionId` accepts. Inlined: that module drags git helpers in. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function deleteEarlierSessionLogs(
  provider: { deleteSessionFiles(sessionId: string): void },
  chat: { id: string; session_id: string },
  meta: { session_ids?: unknown },
): void {
  const earlier = (Array.isArray(meta.session_ids) ? meta.session_ids : []).filter(
    (sid): sid is string => typeof sid === "string" && sid !== chat.session_id && SAFE_SESSION_ID.test(sid),
  );
  if (!earlier.length) return;
  // Every other record has to be readable to say none of them claims an id:
  // an unreadable one might, so nothing is removed this time.
  const { chats: others, complete } = chatFileService.getAllChatsChecked(`${chat.session_id}.json`);
  if (!complete) {
    log.warn(
      `Chat ${chat.id}: not removing the logs of its ${earlier.length} earlier session(s) — a chat record could not be read, so it cannot be ruled out that one is shared`,
    );
    return;
  }
  const claimedElsewhere = new Set<string>();
  for (const other of others) {
    if (other.id === chat.id || other.session_id === chat.session_id) continue;
    claimedElsewhere.add(other.session_id);
    const otherIds = parseChatMetadata(other.metadata).session_ids;
    if (Array.isArray(otherIds)) for (const sid of otherIds) if (typeof sid === "string") claimedElsewhere.add(sid);
  }
  for (const sid of new Set(earlier)) {
    if (claimedElsewhere.has(sid)) continue;
    try {
      provider.deleteSessionFiles(sid);
    } catch (error) {
      log.warn(`Chat ${chat.id}: could not remove the log of its earlier session ${sid}: ${(error as Error).message}`);
    }
  }
}

/**
 * Every stored record, indexed by both keys an id can arrive as.
 *
 * One `getAllChats()` (a readdir plus a stat per file, reading only what
 * changed: ~30 ms warm over 9.2k records) in place of one full readdir + parse
 * per id (~45 ms each). Both keys, because `chatFileService.getChat` resolves
 * a session id by filename first and a `chat.id` by scan, and callers of this
 * route pass whichever the sidebar had.
 *
 * A `null` from this map has to mean "there is definitely no record", not
 * "not in the snapshot" — that is what lets the lookup below skip the scan
 * rather than merely reorder it. It does: the snapshot is every file in the
 * records directory, so an id absent from both indexes is an id `getChat`
 * would have scanned for and not found.
 */
function snapshotRecords(): Map<string, SharedChat> {
  const byId = new Map<string, SharedChat>();
  for (const chat of chatFileService.getAllChats()) {
    byId.set(chat.session_id, chat);
    // `id` second: where the two differ, a lookup by `chat.id` must not be
    // answered with a different record that happens to share the filename.
    byId.set(chat.id, chat);
  }
  return byId;
}

/**
 * How many ids the bulk delete gets through before it lets the event loop
 * breathe.
 *
 * The snapshot above removes the cost that made this urgent, but not every
 * cost: a successful delete calls into the provider, and Codex's
 * `deleteSessionFiles` resolves the rollout through a listing memoised on
 * directory mtimes — which its own `unlinkSync` then invalidates, so the next
 * id in the batch re-walks the sessions tree (measured 420 ms cold / 2 ms warm
 * over 447 rollouts). Yielding bounds what any one uninterrupted block costs
 * everything else in the daemon — SSE frames, the sidebar's own polls — rather
 * than reducing the total. 25 is small enough that a pathological id is not
 * held behind 24 more of them, large enough that the yields are not the cost.
 */
const BULK_DELETE_YIELD_EVERY = 25;

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Archive or unarchive the lineage trees behind many chats — the sidebar's
 * per-chat archive, for card and card-less trees alike.
 *
 * Archived is a property of the lineage ROOT (see services/chat-archive.ts):
 * a card root is closed/reopened through `patchCardFields`, exactly as
 * `PATCH /api/cards/:id` does, and any other root — a triggered
 * chat, a job step — carries the chat-level `metadata.treeArchived` flag instead.
 * The caller sends the chat ids it selected and never has to know which kind
 * each tree is, or where its root is; that resolution is the server's.
 *
 * Shaped after the since-removed `POST /api/cards/bulk-lifecycle` on purpose,
 * including its reporting invariant:
 * every root is resolved BEFORE any is written, two ids on one tree flip it
 * once, and every requested id is reported exactly once in `updated` or
 * `failed`. Partial success is a 200 with a populated `failed[]`.
 *
 * A root with no stored record — a session discovered on disk that Callboard
 * never wrote down, or a discovery-only native Codex root — is archived by
 * writing its record first, as pinning does. A plain session then IS a card
 * root like any other top-level chat, so archiving it closes the card it has
 * just become; a native Codex root is not a card and takes the flag.
 * Unarchiving one is a no-op: there is nothing it could be archived by.
 */
chatsRouter.post("/bulk-archive", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Archive or unarchive the lineage trees of many chats; per-id failures are reported, not fatal'
  // #swagger.description = 'Each id (chat id or session id, any member of a tree) resolves to its lineage root, and the whole tree is archived or unarchived. A root that is a card is closed/reopened (metadata.card.lifecycle; unarchiving also clears metadata.card.hidden); any other root (triggered, job-step) gets metadata.treeArchived + treeArchivedAt set or cleared. View-only writes: updated_at is not bumped. Archiving clears metadata.pinned on the tree\'s chats unless agent settings set unpinChatsOnArchive to false; unarchiving never restores a pin. Ids sharing a root flip it once and are all reported.'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["ids", "archived"],
          properties: {
            ids: { type: "array", items: { type: "string" }, description: "Chat ids to archive or unarchive; each resolves to its lineage root" },
            archived: { type: "boolean", description: "true to archive, false to unarchive" }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "updated[] ({ id, rootChatId, archived, isCard } per requested id) plus per-id failures" } */
  /* #swagger.responses[400] = { description: "ids must be a non-empty array of strings, archived a boolean" } */
  const { ids, archived } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id: unknown) => typeof id !== "string")) {
    return res.status(400).json({ error: "ids must be a non-empty array of strings" });
  }
  if (typeof archived !== "boolean") {
    return res.status(400).json({ error: "archived must be a boolean" });
  }
  try {
    type Target = { rootChatId: string; isCard: boolean; writeKey?: string; materialize?: any };
    // Resolve every root BEFORE writing any, so a typo in the middle of the
    // batch cannot half-apply. Two structures, because dedupe and reporting
    // are different questions: `writeOrder` flips each root once, and
    // `rootByRequestedId` remembers what every requested id resolved to,
    // including the ones deduped away, so each id is still reported.
    const writeOrder: Target[] = [];
    const rootByRequestedId = new Map<string, Target>();
    const seenRoots = new Set<string>();
    const failed: { id: string; error: string }[] = [];
    // One snapshot for lineage, for session-id resolution and for the pins.
    // Complete = every record read: then a root the snapshot lacks has no
    // record under any filename, and materialising one needs no by-id scan.
    const { chats: stored, complete: storedComplete } = listChatsSnapshotChecked();
    const context = createCardContext(stored);
    /**
     * Stored records by every session id they own — a record's own
     * `session_id` and each of `metadata.session_ids` — so a requested session
     * id resolves from the snapshot in hand instead of `getChat`'s miss path,
     * which still lists and stats every record in the directory per lookup
     * (cheaper since its parses are cached, but per id). An id two records
     * claim is left out rather than guessed, as card-membership does.
     */
    const storedBySession = new Map<string, any>();
    const claimed = new Set<string>();
    for (const chat of stored) {
      const sessionIds = parseChatMetadata(chat.metadata).session_ids;
      for (const sid of new Set([chat.session_id, ...(Array.isArray(sessionIds) ? sessionIds : [])])) {
        if (typeof sid !== "string" || !sid) continue;
        if (claimed.has(sid)) storedBySession.delete(sid);
        else storedBySession.set(sid, chat);
        claimed.add(sid);
      }
    }
    /**
     * A target for a root that has no stored record: a session found on disk
     * that Callboard never wrote down, or a discovery-only native Codex root.
     * Archiving it means writing its record first, as pinning does; the
     * lookup is handed `null` — "the snapshot says there is no record, do not
     * go looking" — so it reads the session's own log, never the store.
     *
     * Which representation it then takes is decided from the record it will
     * become, by the same rule card-membership applies to stored roots:
     * card-eligible and not a native Codex child → a card (so a plain
     * record-less session is archived by closing the card it becomes); else the
     * chat-level flag.
     */
    const materialized = (rootId: string): Target | null => {
      const found = findChat(rootId, false, null) as any;
      if (!found?._from_filesystem) return null;
      const isCard = isCardEligible(found) && !isNativeRecord(found);
      return { rootChatId: found.id, isCard, writeKey: found.session_id, materialize: found };
    };
    for (const id of ids as string[]) {
      if (rootByRequestedId.has(id)) continue;
      let target: Target | null = null;
      // Not in the lineage index (keyed by chat id) → maybe a session id of a
      // stored chat whose two ids differ.
      const bySession = storedBySession.get(id);
      const root = context.resolveLineageRoot(id) ?? (bySession ? context.resolveLineageRoot(bySession.id) : null);
      if (root?.stored) target = { rootChatId: root.rootChatId, isCard: root.isCard, writeKey: root.stored.session_id || undefined };
      // A root discovery knows of but nothing stored, or an id nothing indexed.
      else target = materialized(root ? root.rootChatId : id);
      if (!target) {
        failed.push({ id, error: "Chat not found" });
        continue;
      }
      rootByRequestedId.set(id, target);
      if (seenRoots.has(target.rootChatId)) continue;
      seenRoots.add(target.rootChatId);
      writeOrder.push(target);
    }

    const failedRoots = new Map<string, string>();
    const pinnedMembers = createPinnedMemberLookup(stored);
    for (const target of writeOrder) {
      try {
        if (target.materialize) {
          // Nothing to unarchive on a chat that has never had a record.
          if (!archived) continue;
          const chat = target.materialize;
          // insertChat, not upsertChat: the snapshot already established there
          // is no record, and upsertChat would rediscover that with a full
          // directory scan before writing. insertChat never overwrites: if a
          // record turns up anyway — the snapshot skipped it as unreadable
          // (insertChat throws, and the id fails), or two records claim the
          // session so the by-session map named neither — nothing is
          // written over it. A readable one is the real thing this id meant,
          // so the decision is remade from it below.
          const { chat: record, created } = chatFileService.insertChat(
            {
              id: chat.id,
              folder: chat.folder,
              session_id: chat.session_id,
              metadata: chat.metadata,
              created_at: chat.created_at,
              updated_at: chat.updated_at,
            },
            { knownAbsent: storedComplete },
          );
          if (!created) {
            // The card-or-flag call above was made from the session log, not
            // from this record, and the record may sit under a parent. Walk
            // its own lineage (per-step reads — this is the rare path) and
            // judge the root it reaches by the membership rule. Failing with
            // "try again" instead would never succeed for an ambiguous session
            // id: the next snapshot is just as unable to pick a record.
            const rootId = walkToRootId(record.id);
            const root = rootId === record.id ? record : chatFileService.getChat(rootId);
            if (!root) {
              failedRoots.set(target.rootChatId, "Chat not found");
              continue;
            }
            // Mutated in place: every requested id that resolved to this
            // target reports the root that was actually archived.
            target.rootChatId = root.id;
            target.isCard = isCardEligible(root) && !isNativeRecord(root);
            target.writeKey = root.session_id || undefined;
          }
        }
        if (!setRootArchived(target.rootChatId, archived, { isCard: target.isCard, pinnedMembers, writeKey: target.writeKey })) {
          failedRoots.set(target.rootChatId, "Chat not found");
        }
      } catch (err: any) {
        log.error(`Error ${archived ? "archiving" : "unarchiving"} chat tree ${target.rootChatId}: ${err}`);
        failedRoots.set(target.rootChatId, err?.message ?? "Failed to update chat");
      }
    }

    const updated: { id: string; rootChatId: string; archived: boolean; isCard: boolean }[] = [];
    for (const [id, target] of rootByRequestedId) {
      const error = failedRoots.get(target.rootChatId);
      if (error) failed.push({ id, error });
      else updated.push({ id, rootChatId: target.rootChatId, archived, isCard: target.isCard });
    }
    if (updated.length > 0) {
      // Once for the batch: the flip moves which chats the `unarchived` scope
      // admits, and one notification drives every client's refetch.
      clearListCaches();
      sessionRegistry.notifyMetadata(updated[0].rootChatId, { cardEvent: "updated" });
    }
    res.json({ updated, failed });
  } catch (err: any) {
    log.error(`Error in bulk archive: ${err}`);
    res.status(500).json({ error: "Failed to update chats", details: err.message });
  }
});

/**
 * Bulk delete for the sidebar's multi-select.
 *
 * POST, not `DELETE /bulk`, because Express matches in registration order, so a `delete("/bulk")`
 * sitting below `delete("/:id")` would resolve to the single-chat handler with
 * `id="bulk"` and answer 404 "Chat not found" — a routing bug wearing a data
 * bug's clothes. There is no `post("/:id")` on this router, so this path
 * cannot be shadowed however the file is later reordered.
 *
 * Partial success is a 200 with a populated `failed[]`, not an error status: a
 * chat that no longer exists — or a native-agent child that refuses to be
 * deleted — in the middle of a batch must not strand the rest, and the client
 * still needs `deleted` to drop exactly those rows from its list.
 *
 * No id cap, matching that endpoint: #394 removed the 200-id cap there when
 * "Select all" over 804 cards made batches that size routine, and a sidebar
 * with thousands of rows has the same "Select all". Uncapped is only safe
 * because of the two things below it, and neither is optional:
 *
 *  - **One record snapshot for the batch** ({@link snapshotRecords}). Without
 *    it every id pays `getChat`'s miss path, a readdir + parse of all ~9.2k
 *    records at ~45 ms — so 200 ids is ~9 s of *fully blocked* event loop, and
 *    that is not the exotic case: the client keeps failed ids selected so they
 *    can be retried, and the dominant failure is "not found", so the retry is
 *    a batch of ids guaranteed to miss. A second tab on a 15 s poll sends the
 *    same thing.
 *  - **A yield every {@link BULK_DELETE_YIELD_EVERY} ids**, which bounds the
 *    longest uninterrupted block whatever the remaining per-id cost turns out
 *    to be (the provider's own file lookups, mostly — see that constant).
 */
chatsRouter.post("/bulk-delete", async (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Delete many chats in one call; per-id failures are reported, not fatal'
  // #swagger.description = 'Per id this is exactly DELETE /api/chats/:id — session files plus the stored record, and NO cascade to the chat\'s children. Per-id failures are reported in failed[], not fatal.'
  /* #swagger.responses[200] = { description: "Deleted ids plus per-id failures" } */
  /* #swagger.responses[400] = { description: "ids must be a non-empty array of strings" } */
  const { ids } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id: unknown) => typeof id !== "string")) {
    return res.status(400).json({ error: "ids must be a non-empty array of strings" });
  }
  try {
    const deleted: string[] = [];
    const failed: { id: string; error: string }[] = [];
    /** Resolved record ids, for the one notification the batch sends. */
    const notifyIds: string[] = [];
    // Taken once, before any delete. Deleting a record does not invalidate the
    // other entries — they are separate files — and re-taking it per id would
    // reintroduce exactly the per-id directory read it exists to remove.
    const records = snapshotRecords();
    // Who points at whom, once per batch: deleting a parent stamps its legacy children first.
    const children = childrenByParent(new Set(records.values()));
    // Deduped, so an id repeated in one batch is one delete and one report
    // rather than a success followed by a spurious "Chat not found".
    const seen = new Set<string>();
    let sinceYield = 0;
    for (const id of ids as string[]) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (++sinceYield >= BULK_DELETE_YIELD_EVERY) {
        sinceYield = 0;
        await yieldToEventLoop();
      }
      try {
        // `?? null` is load-bearing: `null` asserts "no stored record, do not
        // go looking" (the snapshot is authoritative), where `undefined` would
        // mean "look it up yourself" and buy back the scan.
        notifyIds.push(deleteOneChat(id, records.get(id) ?? null, children));
        // The REQUESTED id, not the resolved record id: the client selected
        // rows keyed by what it asked for, and `deleted` is what it filters
        // its list by.
        deleted.push(id);
      } catch (err: any) {
        if (err instanceof ChatDeleteError) {
          failed.push({ id, error: err.reason });
          continue;
        }
        if (err instanceof SessionRoutingError) {
          failed.push({ id, error: err.message });
          continue;
        }
        log.error(`Error deleting chat ${id} in bulk delete: ${err}`);
        failed.push({ id, error: err?.message ?? "Failed to delete chat" });
      }
    }
    if (deleted.length > 0) {
      // Once for the batch, not once per chat — the same reasoning as the
      // bulk card flip: every client refetches its whole list on any metadata
      // bump (300ms debounce), so N notifications would be N SSE frames
      // driving one identical refetch.
      clearListCaches();
      // The RESOLVED record id, as the single route sends — an id can arrive
      // as a session id, and the notification names the chat that changed.
      sessionRegistry.notifyMetadata(notifyIds[0], { cardEvent: "updated" });
    }
    res.json({ deleted, failed });
  } catch (err: any) {
    log.error(`Error in bulk chat delete: ${err}`);
    res.status(500).json({ error: "Failed to delete chats", details: err.message });
  }
});

// Delete a chat (deletes both file storage metadata and native session files)
chatsRouter.delete("/:id", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Delete a chat'
  // #swagger.description = 'Delete a chat from file storage and its session log from the provider\'s native storage.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "Chat deleted" } */
  try {
    const notifyId = deleteOneChat(req.params.id);
    clearListCaches();
    // A chat is now also board state: deleting a root removes a card, and
    // deleting any member changes its rollup. Wake board/sidebar clients now
    // rather than leaving them stale until the 15-second safety poll.
    sessionRegistry.notifyMetadata(notifyId, { cardEvent: "updated" });
    res.json({ ok: true });
  } catch (err: any) {
    if (err instanceof ChatDeleteError) return res.status(err.status).json(err.body);
    if (err instanceof SessionRoutingError) return res.status(409).json({ error: err.message });
    log.error(`Error deleting chat: ${err}`);
    res.status(500).json({ error: "Failed to delete chat", details: err.message });
  }
});

// Get a single chat
chatsRouter.get("/:id", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get a single chat'
  // #swagger.description = 'Retrieve a chat by ID from file storage or filesystem, including slash commands and plugins for the folder.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "Chat details with slash commands and plugins" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const chat = findChat(req.params.id) as any;
  if (!chat) return res.status(404).json({ error: "Not found" });

  // Include slash commands and plugins for the chat's folder, minus what its
  // space's agent scope keeps out of the chat.
  const { slashCommands, plugins } = commandsAndPluginsOrEmpty(chat.folder, scopeOfChat(chat.id));

  // Get app-wide plugins
  let appPluginsData;
  try {
    appPluginsData = scopeAppPlugins(getAllAppPluginsData(), scopeOfChat(chat.id));
  } catch {
    appPluginsData = { scanRoots: [], plugins: [], mcpServers: [] };
  }

  res.json({
    ...chat,
    slash_commands: slashCommands,
    plugins: plugins,
    appPlugins: appPluginsData,
  });
});

// Get messages from SDK session JSONL files (all sessions for this chat)
chatsRouter.get("/:id/messages", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get chat messages'
  // #swagger.description = 'Returns parsed messages from all session files associated with this chat. Includes text, thinking, tool_use, and tool_result blocks.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.responses[200] = { description: "Array of parsed messages" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const chat = findChat(req.params.id) as any;
  if (!chat) return res.status(404).json({ error: "Not found" });
  if (!chat.session_id) return res.json([]);

  // Collect all session IDs from metadata + current
  const meta = parseChatMetadata(chat.metadata);
  const sessionIds: string[] = meta.session_ids || [];
  if (!sessionIds.includes(chat.session_id)) sessionIds.push(chat.session_id);

  try {
    res.json(readChatSessionMessages(chat, sessionIds));
  } catch (err) {
    if (err instanceof SessionRoutingError) return res.status(409).json({ error: err.message });
    log.error(`Error reading messages: ${err}`);
    res.status(500).json({ error: "Failed to read messages" });
  }
});

// Get slash commands and plugins for a chat
chatsRouter.get("/:id/slash-commands", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get slash commands and plugins'
  // #swagger.description = 'Returns available slash commands, plugins, and all commands (including active plugin commands) for the chat folder.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.parameters['activePlugins'] = { in: 'query', type: 'array', items: { type: 'string' }, description: 'Active plugin IDs to include commands from' } */
  /* #swagger.responses[200] = { description: "Slash commands, plugins, and allCommands arrays" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const chat = findChat(req.params.id) as any;
  if (!chat) return res.status(404).json({ error: "Not found" });

  try {
    const scope = scopeOfChat(chat.id);
    const result = getCommandsAndPluginsForDirectory(chat.folder, scope);

    // Check if activePlugins query param is provided
    const activePluginIds = req.query.activePlugins
      ? Array.isArray(req.query.activePlugins)
        ? (req.query.activePlugins as string[])
        : [req.query.activePlugins as string]
      : [];

    // Get all commands including active plugin commands
    const allCommands = getAllCommandsForDirectory(chat.folder, activePluginIds, scope);

    // Get app-wide plugins
    let appPluginsData;
    try {
      appPluginsData = scopeAppPlugins(getAllAppPluginsData(), scope);
    } catch {
      appPluginsData = { scanRoots: [], plugins: [], mcpServers: [] };
    }

    res.json({
      slashCommands: result.slashCommands,
      plugins: result.plugins,
      allCommands,
      appPlugins: appPluginsData,
    });
  } catch (error) {
    log.error(`Failed to get slash commands and plugins: ${error}`);
    res.json({ slashCommands: [], plugins: [], allCommands: [], appPlugins: { scanRoots: [], plugins: [], mcpServers: [] } });
  }
});

/**
 * Body of one slash command, resolved lazily.
 *
 * The composer chips a command the moment it is picked but fetches nothing;
 * these routes are what a chip's popover calls the first time it is opened,
 * which for most chips is never. That is the whole reason the body is not
 * folded into `GET /:id/slash-commands` — it would turn one cheap listing into
 * N file reads per composer mount.
 *
 * The name arrives as a QUERY parameter, not a path segment, because command
 * names contain colons (`callboard:foo`, `deep-research:investigate`).
 *
 * There are two doors because the composer has two lives. On an existing chat
 * the folder comes from the chat record; on `/chat/new` there is no chat yet
 * and the folder is the one the user picked — the same trade `/new/info` above
 * already makes, and the same pseudo-id (`/new/…`) it already claims. Both
 * doors call one resolver in slashCommands.ts, so the name gate cannot drift
 * apart between them.
 *
 * `null` back from the resolver means the string could not be a command name at
 * all → 400. Anything else is 200, including the built-in case with no body.
 */
function parseActivePlugins(req: Request): string[] {
  const raw = req.query.activePlugins;
  if (!raw) return [];
  return (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => typeof v === "string");
}

// Registered ahead of the `/:id/` variant below: `new` would otherwise be
// swallowed as a chat id, the same way `/new/info` has to precede `/:id`.
chatsRouter.get("/new/slash-commands/content", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get the body of one slash command, by folder'
  // #swagger.description = 'Same as the per-chat route, for the new-chat composer, which has no chat id yet.'
  /* #swagger.parameters['folder'] = { in: 'query', required: true, type: 'string', description: 'Absolute path to the project folder' } */
  /* #swagger.parameters['name'] = { in: 'query', required: true, type: 'string', description: 'Full command name, e.g. callboard:my-skill' } */
  /* #swagger.parameters['activePlugins'] = { in: 'query', type: 'array', items: { type: 'string' }, description: 'Active per-directory plugin ids' } */
  /* #swagger.responses[200] = { description: "{ name, source, description, content }" } */
  /* #swagger.responses[400] = { description: "Missing folder, or missing/unusable command name" } */
  const folder = typeof req.query.folder === "string" ? req.query.folder : "";
  if (!folder) return res.status(400).json({ error: "folder query param is required" });
  if (!existsSync(folder)) return res.status(400).json({ error: "folder does not exist" });

  const name = typeof req.query.name === "string" ? req.query.name : "";
  if (!name) return res.status(400).json({ error: "name query parameter is required" });

  const result = resolveSlashCommandContent(folder, name, parseActivePlugins(req), scopeOfQuery(req.query.space));
  if (!result) return res.status(400).json({ error: "Invalid command name" });
  res.json(result);
});

chatsRouter.get("/:id/slash-commands/content", (req, res) => {
  // #swagger.tags = ['Chats']
  // #swagger.summary = 'Get the body of one slash command'
  // #swagger.description = 'Returns the full markdown content behind a slash command (custom skill or plugin command). Harness built-ins resolve with content: null.'
  /* #swagger.parameters['id'] = { in: 'path', required: true, type: 'string', description: 'Chat ID or session ID' } */
  /* #swagger.parameters['name'] = { in: 'query', required: true, type: 'string', description: 'Full command name, e.g. callboard:my-skill' } */
  /* #swagger.parameters['activePlugins'] = { in: 'query', type: 'array', items: { type: 'string' }, description: 'Active per-directory plugin ids' } */
  /* #swagger.responses[200] = { description: "{ name, source, description, content }" } */
  /* #swagger.responses[400] = { description: "Missing or unusable command name" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const chat = findChat(req.params.id) as any;
  if (!chat) return res.status(404).json({ error: "Not found" });

  const name = typeof req.query.name === "string" ? req.query.name : "";
  if (!name) return res.status(400).json({ error: "name query parameter is required" });

  const result = resolveSlashCommandContent(chat.folder, name, parseActivePlugins(req), scopeOfChat(chat.id));
  if (!result) return res.status(400).json({ error: "Invalid command name" });
  res.json(result);
});

// Session parsing functions have been extracted to
// agents/adapters/claude-code/sessionParser.ts and are accessed
// through the SessionProvider interface.
