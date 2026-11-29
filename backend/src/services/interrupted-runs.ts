/**
 * Interrupted-run recovery — flag, list, continue and dismiss the chats a
 * Callboard restart, crash or power loss cut off.
 *
 * ## What is flagged, and when
 *
 * `run-markers.ts` keeps `Chat.runStartedAt` on a record for exactly as long
 * as a web run is registered. Nothing in this process can have started a run
 * before {@link sweepInterruptedRuns} runs (it is called before `listen`), so a
 * record whose marker predates this boot ({@link BOOT_AT}) and has no live
 * registry entry was left behind by the previous process: that run was cut off.
 * The sweep moves the marker to `Chat.interruptedByRestartAt` — the estimated
 * cut-off time — and the chat is *flagged* until its next run registers (the
 * user's send, Continue) or the user dismisses it. A flag nobody resolved
 * carries into the next boot on the record, and is picked up again.
 *
 * Not flagged (the marker is just cleared):
 *  - a job's chat, or a chat under one: the job runner recovers its own steps;
 *  - an archived chat: Continue would un-archive it;
 *  - a retired harness: it cannot be resumed;
 *  - a native Codex child: read-only.
 *
 * ## Continue
 *
 * Bulk Continue goes through `startChatTurn`, so it gets every check a user's
 * send does — and branch drift is never acknowledged on the user's behalf. A
 * refusal leaves the chat flagged with `continueError`. Starts are ordered
 * leaves first (a parent resumes after the children it was waiting on, so its
 * briefing can say they are running again), in waves of up to
 * {@link RESUME_WAVE_SIZE}, one depth per wave, {@link RESUME_WAVE_GAP_MS} apart. That caps the spawn burst, not concurrency:
 * restoring the runs the user had going is the point.
 *
 * A chat whose relatives (lineage descendants, or chats it holds an
 * onComplete callback on) were cut off too gets a briefing
 * (`buildRestartContinuePrompt`) instead of `CONTINUE_PROMPT`, computed as it
 * starts, which says which of them are resumed, pending or dismissed.
 *
 * ## Callbacks
 *
 * A flagged parent's callbacks wait for the decision (`tryDeliver`). A
 * flagged child's callbacks wait for its resumed run to stop — or are settled
 * as `interrupted_dismissed` on Dismiss. A callback waiting on a child that is
 * neither flagged nor job-owned will never be answered, so the sweep settles
 * it as `lost`, and {@link runStartupRecovery} delivers what is ready.
 */
import type {
  ContinueInterruptedResponse,
  DismissInterruptedResponse,
  InterruptedChatItem,
  InterruptedRunGroup,
  InterruptedRunsResponse,
  InterruptedSkipReason,
  ParsedMessage,
} from "shared/types/index.js";
import { CONTINUE_PROMPT, DEFAULT_AUTO_CONTINUE_MAX_AGE_HOURS, buildRestartContinuePrompt, type RestartBriefingChat } from "shared/types/index.js";
import { chatFileService, type Chat } from "./chat-file-service.js";
import { sessionRegistry } from "./session-registry.js";
import { ancestorChatIds, walkToRootId } from "./chat-lineage.js";
import { isChatArchived } from "./chat-archived.js";
import { isRetiredProvider } from "../agents/ports/AgentProvider.js";
import { nativeAgentForChat } from "./codex-native-agents.js";
import { startChatTurn, type ChatTurnResult } from "./chat-turn.js";
import { handleChatIdle } from "./session-completion-handler.js";
import { listWaitingCallbacks, parentsWithReadyCallbacks, settleCallbacksForChild, settleOrphanedCallbacks } from "./session-callbacks.js";
import { getAgentSettings } from "./agent-settings.js";
import { BOOT_AT, readPreviousHeartbeat } from "./daemon-heartbeat.js";
import { autoSkipReasons, bootInterrupted, continueErrors, continuing, flagged, noteResolved } from "./interrupted-runs-state.js";
import { readChatSessionMessages } from "../utils/chat-lookup.js";
import { resolveWorktreeToMainRepoCached } from "../utils/git.js";
import { parseChatMetadataRecord } from "../utils/chat-metadata.js";
import { createLogger } from "../utils/logger.js";

export { interruptedCount, isAwaitingRestartDecision } from "./interrupted-runs-state.js";

const log = createLogger("interrupted-runs");

/** Chats started together in one Continue wave. */
export const RESUME_WAVE_SIZE = 3;
/** Pause between waves. */
export const RESUME_WAVE_GAP_MS = 2000;
/** How long one start may hold up its wave. A later start is fine; it just stops blocking the queue. */
export const RESUME_START_TIMEOUT_MS = 60_000;
/** Auto-continues per run: a run cut off again after an auto-continue waits for the user. */
export const MAX_AUTO_CONTINUES_PER_RUN = 1;
/** Delay before the startup auto-continue: in a crash loop the daemon usually dies first. */
export const AUTO_CONTINUE_DELAY_MS = 5000;
/** Most ids one Continue or Dismiss request may name. */
export const MAX_INTERRUPTED_BATCH = 200;

type Read = (id: string) => Chat | null;

// ── Injected dependencies (tests replace them) ─────────────────────

interface Deps {
  startChatTurn: (req: { chatId: string; prompt: string }) => Promise<ChatTurnResult>;
  handleChatIdle: (chatId: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  bootAt: number;
  waveSize: number;
  waveGapMs: number;
  startTimeoutMs: number;
  autoContinueDelayMs: number;
}

const defaultDeps: Deps = {
  startChatTurn,
  handleChatIdle: (chatId) => handleChatIdle(chatId),
  sleep: (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    }),
  now: () => Date.now(),
  bootAt: BOOT_AT,
  waveSize: RESUME_WAVE_SIZE,
  waveGapMs: RESUME_WAVE_GAP_MS,
  startTimeoutMs: RESUME_START_TIMEOUT_MS,
  autoContinueDelayMs: AUTO_CONTINUE_DELAY_MS,
};

let deps: Deps = { ...defaultDeps };

/** Tests only. */
export function setInterruptedRunsDepsForTesting(overrides: Partial<Deps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : { ...defaultDeps };
}

const queues = new Set<Promise<void>>();

/** Tests only: resolves once every Continue batch in flight has finished starting. */
export async function waitForResumeQueuesForTesting(): Promise<void> {
  while (queues.size) await Promise.all([...queues]);
}

// ── Pure helpers ────────────────────────────────────────────────────

/**
 * When the previous process most likely cut a run off: its last heartbeat,
 * but never before the run started (it was running then) and never after
 * this boot. With no heartbeat, the run's start is the best we know.
 */
export function estimateCutoff(runStartedAtMs: number, prevLastAliveMs: number | undefined, bootAtMs: number): number {
  const start = Number.isFinite(runStartedAtMs) ? runStartedAtMs : (prevLastAliveMs ?? bootAtMs);
  return Math.min(bootAtMs, Math.max(start, prevLastAliveMs ?? start));
}

/** The last tool call with no result — what the run was doing when it died. */
export function lastOpenToolUse(messages: ParsedMessage[]): { toolName: string; at?: string } | undefined {
  const open = new Map<string, ParsedMessage>();
  let lastUnkeyed: ParsedMessage | undefined;
  for (const m of messages) {
    if (m.type === "tool_use") {
      if (m.toolUseId) open.set(m.toolUseId, m);
      else lastUnkeyed = m;
    } else if (m.type === "tool_result" && m.toolUseId) {
      open.delete(m.toolUseId);
    }
  }
  const keyed = [...open.values()].pop();
  const last = keyed && lastUnkeyed ? (messages.lastIndexOf(keyed) > messages.lastIndexOf(lastUnkeyed) ? keyed : lastUnkeyed) : (keyed ?? lastUnkeyed);
  if (!last?.toolName) return undefined;
  return { toolName: last.toolName, ...(last.timestamp && { at: last.timestamp }) };
}

/**
 * Start order for a Continue batch, as waves: deepest first (a chat with more
 * of the batch above it resumes earlier), then the oldest cut-off first. A
 * wave never mixes depths, so a parent never starts alongside the children it
 * was waiting on: its briefing is built as it starts, and only lists them as
 * resumed once their runs have registered.
 */
export function orderForResume(items: { chatId: string; depth: number; interruptedAt: string }[], waveSize: number = RESUME_WAVE_SIZE): string[][] {
  const size = Math.max(1, waveSize);
  const sorted = [...items].sort((a, b) => b.depth - a.depth || Date.parse(a.interruptedAt) - Date.parse(b.interruptedAt) || a.chatId.localeCompare(b.chatId));
  const waves: string[][] = [];
  let depth: number | undefined;
  for (const item of sorted) {
    const current = waves.at(-1);
    if (!current || current.length >= size || item.depth !== depth) waves.push([item.chatId]);
    else current.push(item.chatId);
    depth = item.depth;
  }
  return waves;
}

function titleOf(chat: Chat | null): string | null {
  if (!chat) return null;
  const meta = parseChatMetadataRecord(chat.metadata);
  const raw = (typeof meta.title === "string" && meta.title) || (typeof meta.preview === "string" && meta.preview) || "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 120) || null;
}

function snapshotReader(): { read: Read; chats: Chat[] } {
  const chats = chatFileService.getAllChats();
  const byId = new Map<string, Chat>();
  const bySession = new Map<string, Chat>();
  for (const c of chats) {
    byId.set(c.id, c);
    if (c.session_id) bySession.set(c.session_id, c);
  }
  return { chats, read: (id) => byId.get(id) ?? bySession.get(id) ?? null };
}

function isJobOwned(chatId: string, read: Read): boolean {
  const self = read(chatId);
  if (!self) return false;
  return [self.id, ...ancestorChatIds(self.id, read)].some((id) => {
    const jobRunId = parseChatMetadataRecord(read(id)?.metadata).jobRunId;
    return typeof jobRunId === "string" && jobRunId.length > 0;
  });
}

function isLive(chat: Chat): boolean {
  return sessionRegistry.has(chat.id) || (!!chat.session_id && sessionRegistry.has(chat.session_id));
}

/** Why a cut-off chat is not flagged, or null when it should be. */
function exclusionReason(chat: Chat, read: Read): string | null {
  if (isJobOwned(chat.id, read)) return "job-owned";
  if (isChatArchived(chat.id, read)) return "archived";
  if (isRetiredProvider(parseChatMetadataRecord(chat.metadata).provider)) return "retired provider";
  try {
    if (nativeAgentForChat(chat.id)) return "native Codex child";
  } catch {
    // Unresolvable ownership: let Continue's own check refuse it, visibly.
  }
  return null;
}

// ── Boot sweep ──────────────────────────────────────────────────────

/**
 * Flag every chat the previous process left mid-run. Synchronous, and called
 * before `listen`, so no request or run can see half-swept state. Idempotent.
 */
export function sweepInterruptedRuns(): { flagged: string[]; cleared: number } {
  const bootAt = deps.bootAt;
  const prev = readPreviousHeartbeat();
  const prevAlive = prev?.lastAliveAt ? Date.parse(prev.lastAliveAt) : undefined;
  const { chats, read } = snapshotReader();
  const newlyFlagged: string[] = [];
  let cleared = 0;

  for (const chat of chats) {
    const leftRunning = chat.runStartedAt !== undefined && !(Date.parse(chat.runStartedAt) >= bootAt) && !isLive(chat);
    const carried = !leftRunning && chat.interruptedByRestartAt !== undefined && !isLive(chat);
    if (!leftRunning && !carried) continue;
    try {
      const excluded = exclusionReason(chat, read);
      if (excluded) {
        chatFileService.setRunState(chat.id, { clear: ["runStartedAt", "interruptedByRestartAt"] });
        cleared++;
        log.info(`Chat ${chat.id} was cut off by the restart but is not flagged (${excluded})`);
        continue;
      }
      if (leftRunning) {
        const at = new Date(estimateCutoff(Date.parse(chat.runStartedAt!), prevAlive, bootAt)).toISOString();
        chatFileService.setRunState(chat.id, { set: { interruptedByRestartAt: at }, clear: ["runStartedAt"] });
        newlyFlagged.push(chat.id);
      }
      flagged.add(chat.id);
    } catch (err) {
      log.warn(`Sweeping chat ${chat.id} for a cut-off run failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  // Which chats would want to hear about each flagged one: lineage
  // ancestors, then whoever holds a callback on it.
  const idOf = (id: string) => read(id)?.id ?? id;
  const waiting = listWaitingCallbacks();
  for (const id of flagged) {
    if (bootInterrupted.has(id)) continue;
    const related = ancestorChatIds(id, read);
    for (const cb of waiting) {
      if (idOf(cb.childChatId) !== id) continue;
      const parent = idOf(cb.parentChatId);
      if (parent !== id && !related.includes(parent)) related.push(parent);
    }
    bootInterrupted.set(id, { chatId: id, title: titleOf(read(id)), relatedParents: related, resolution: "pending" });
  }

  // Callbacks nothing will ever answer: the child is not running (nothing is,
  // yet), not flagged, and not a job's (the job runner may resume it).
  const lost = settleOrphanedCallbacks((cb) => {
    const child = idOf(cb.childChatId);
    return flagged.has(child) || isJobOwned(child, read) || isJobOwned(idOf(cb.parentChatId), read) || sessionRegistry.has(cb.childChatId);
  });

  if (newlyFlagged.length || cleared || lost.length || flagged.size) {
    log.info(
      `Restart sweep: ${newlyFlagged.length} chat(s) newly flagged as cut off, ${flagged.size} flagged in all, ${cleared} cut-off run(s) not flagged, ${lost.length} orphaned callback(s) settled`,
    );
  }
  if (flagged.size) sessionRegistry.bumpVersion();
  return { flagged: newlyFlagged, cleared };
}

// ── Review list ─────────────────────────────────────────────────────

const lastToolMemo = new Map<string, { toolName: string; at?: string } | null>();

function lastToolOf(chat: Chat): { toolName: string; at?: string } | null {
  const key = `${chat.id}:${chat.session_id}`;
  const memo = lastToolMemo.get(key);
  if (memo !== undefined) return memo;
  let found: { toolName: string; at?: string } | null = null;
  try {
    found = lastOpenToolUse(readChatSessionMessages(chat, [chat.session_id])) ?? null;
  } catch {
    // Unreadable transcript: the row simply has no "was running" hint.
  }
  lastToolMemo.set(key, found);
  return found;
}

/** The main repo a worktree folder belongs to, for display (as `findChat` computes it). */
function displayFolderOf(folder: string): { displayFolder?: string } {
  try {
    const { mainRepoPath } = resolveWorktreeToMainRepoCached(folder);
    return mainRepoPath && mainRepoPath !== folder ? { displayFolder: mainRepoPath } : {};
  } catch {
    return {};
  }
}

/** Drop flags whose record has gone (deleted) or lost the field. True when anything was pruned. */
function prune(read: Read): boolean {
  let pruned = false;
  for (const id of [...flagged]) {
    const chat = read(id);
    if (chat?.interruptedByRestartAt) continue;
    noteResolved(id, "dismissed");
    pruned = true;
  }
  if (pruned) sessionRegistry.bumpVersion();
  return pruned;
}

/** The nearest flagged chat that wants to hear about `chatId`, and how many flagged ones are above it. */
function flaggedParentage(chatId: string, within: Set<string>): { parentChatId?: string; depth: number } {
  const related = bootInterrupted.get(chatId)?.relatedParents ?? [];
  const above = related.filter((id) => id !== chatId && within.has(id));
  return { ...(above[0] && { parentChatId: above[0] }), depth: above.length };
}

function relativesOf(chatId: string) {
  return [...bootInterrupted.values()].filter((e) => e.chatId !== chatId && e.relatedParents.includes(chatId));
}

/** The exact text Continue sends `chatId` now. */
export function promptFor(chatId: string): string {
  const relatives = relativesOf(chatId);
  if (!relatives.length) return CONTINUE_PROMPT;
  const pick = (r: string): RestartBriefingChat[] => relatives.filter((e) => e.resolution === r).map((e) => ({ chatId: e.chatId, title: e.title }));
  return buildRestartContinuePrompt({ resumed: pick("continued"), pending: pick("pending"), dismissed: pick("dismissed") });
}

export function listInterrupted(): InterruptedRunsResponse {
  const { read } = snapshotReader();
  prune(read);
  const groups = new Map<string, InterruptedRunGroup>();
  for (const id of flagged) {
    const chat = read(id);
    if (!chat) continue;
    const meta = parseChatMetadataRecord(chat.metadata);
    const tool = lastToolOf(chat);
    const error = continueErrors.get(id);
    const skip = autoSkipReasons.get(id);
    const item: InterruptedChatItem = {
      chatId: id,
      title: titleOf(chat),
      interruptedAt: chat.interruptedByRestartAt!,
      ...flaggedParentage(id, flagged),
      ...(tool && { lastToolName: tool.toolName, ...(tool.at && { lastToolAt: tool.at }) }),
      ...(typeof meta.provider === "string" && meta.provider && { provider: meta.provider }),
      folder: chat.folder,
      ...displayFolderOf(chat.folder),
      ...(chat.workspaceId && { workspaceId: chat.workspaceId }),
      hasInterruptedDescendants: relativesOf(id).length > 0,
      continuePrompt: promptFor(id),
      ...(continuing.has(id) && { continuing: true }),
      ...(error && { continueError: error }),
      ...(skip && { autoContinueSkippedReason: skip }),
    };
    // Lineage, never cwd or workspace: the point is "this tree was cut off".
    const rootId = walkToRootId(id, read);
    let group = groups.get(rootId);
    if (!group) {
      group = { rootChatId: rootId, rootTitle: titleOf(read(rootId)), chats: [] };
      groups.set(rootId, group);
    }
    group.chats.push(item);
  }
  const newest = (g: InterruptedRunGroup) => Math.max(...g.chats.map((c) => Date.parse(c.interruptedAt) || 0));
  const out = [...groups.values()];
  for (const g of out) g.chats.sort((a, b) => a.depth - b.depth || Date.parse(a.interruptedAt) - Date.parse(b.interruptedAt));
  out.sort((a, b) => newest(b) - newest(a));
  return { groups: out, total: out.reduce((n, g) => n + g.chats.length, 0) };
}

// ── Continue and Dismiss ────────────────────────────────────────────

type Validated = { ok: true; chat: Chat } | { ok: false; reason: InterruptedSkipReason };

function validate(chatId: string): Validated {
  const chat = chatFileService.getChat(chatId);
  if (!chat) return { ok: false, reason: "not_found" };
  // Before the flag check: a batch start that has registered already cleared the flag.
  if (continuing.has(chat.id)) return { ok: false, reason: "already_continuing" };
  if (!flagged.has(chat.id)) return { ok: false, reason: "not_interrupted" };
  if (isLive(chat) || sessionRegistry.isStarting(chat.id)) return { ok: false, reason: "running" };
  return { ok: true, chat };
}

function refusalMessage(body: Record<string, unknown>): string {
  const msg = body.message ?? body.error;
  return typeof msg === "string" && msg ? msg : "The chat could not be continued.";
}

async function startOne(chatId: string, origin: "user" | "auto"): Promise<void> {
  try {
    // The user may have sent a message (or dismissed it) while it was queued.
    if (!flagged.has(chatId) || sessionRegistry.has(chatId) || sessionRegistry.isStarting(chatId)) return;
    if (origin === "auto") {
      const n = chatFileService.getChat(chatId)?.restartAutoContinues ?? 0;
      chatFileService.setRunState(chatId, { set: { restartAutoContinues: n + 1 } });
    }
    continueErrors.delete(chatId);
    const prompt = promptFor(chatId);
    // Busy to every idle-triggered sender from here until the run registers.
    const token = sessionRegistry.markStarting(chatId);
    let started = false;
    let timedOut = false;
    try {
      const starting = deps.startChatTurn({ chatId, prompt });
      const timeout = new Promise<"timed_out">((resolve) => {
        const t = setTimeout(() => resolve("timed_out"), deps.startTimeoutMs);
        t.unref?.();
      });
      const result = await Promise.race([starting, timeout]);
      if (result === "timed_out") {
        timedOut = true;
        log.warn(`Continuing ${chatId} did not start within ${deps.startTimeoutMs}ms — moving on; it may still start`);
        starting.then(
          (late) => {
            if (!late.ok) continueErrors.set(chatId, refusalMessage(late.body));
            sessionRegistry.bumpVersion();
          },
          (err) => {
            continueErrors.set(chatId, err instanceof Error ? err.message : String(err));
            sessionRegistry.bumpVersion();
          },
        );
      } else if (!result.ok) {
        continueErrors.set(chatId, refusalMessage(result.body));
        log.info(`Continuing ${chatId} refused (${result.status}): ${refusalMessage(result.body)}`);
      } else {
        started = true;
      }
    } catch (err) {
      continueErrors.set(chatId, err instanceof Error && err.message ? err.message : "The chat could not be continued.");
      log.warn(`Continuing ${chatId} failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      sessionRegistry.clearStarting(chatId, token);
      // Anything held while this read as starting is due again (a held message).
      if (!started && !timedOut && !sessionRegistry.has(chatId)) sessionRegistry.notifyStartAbandoned(chatId);
    }
  } catch (err) {
    log.error(`Continuing ${chatId} failed: ${err instanceof Error ? err.message : err}`);
  } finally {
    continuing.delete(chatId);
    sessionRegistry.bumpVersion();
  }
}

async function runResumeQueue(waves: string[][], origin: "user" | "auto"): Promise<void> {
  for (let i = 0; i < waves.length; i++) {
    if (i > 0) await deps.sleep(deps.waveGapMs);
    await Promise.allSettled(waves[i].map((id) => startOne(id, origin)));
  }
}

/**
 * Continue flagged chats: validated now, started in the background in waves
 * (see the module comment). `origin: "auto"` spends the run's auto-continue.
 */
export function continueInterrupted(chatIds: string[], origin: "user" | "auto" = "user"): ContinueInterruptedResponse {
  const accepted: Chat[] = [];
  const skipped: ContinueInterruptedResponse["skipped"] = [];
  for (const requested of new Set(chatIds)) {
    const v = validate(requested);
    if (!v.ok) skipped.push({ chatId: requested, reason: v.reason });
    else if (accepted.some((c) => c.id === v.chat.id)) continue;
    else accepted.push(v.chat);
  }
  if (!accepted.length) return { accepted: [], skipped };

  for (const c of accepted) continuing.add(c.id);
  const within = new Set(accepted.map((c) => c.id));
  const waves = orderForResume(
    accepted.map((c) => ({ chatId: c.id, depth: flaggedParentage(c.id, within).depth, interruptedAt: c.interruptedByRestartAt! })),
    deps.waveSize,
  );
  sessionRegistry.bumpVersion();
  log.info(`Continuing ${accepted.length} chat(s) cut off by the restart (${origin}), in ${waves.length} wave(s)`);
  const queue = runResumeQueue(waves, origin).catch((err) => {
    log.error(`Continue batch failed: ${err instanceof Error ? err.message : err}`);
  });
  queues.add(queue);
  void queue.finally(() => queues.delete(queue));
  return { accepted: accepted.map((c) => c.id), skipped };
}

/**
 * Dismiss flagged chats: the flag goes, callbacks waiting on them are settled
 * as `interrupted_dismissed`, and the parents (and the chats themselves, whose
 * own callbacks were held for the decision) get their deliveries now.
 */
export function dismissInterrupted(chatIds: string[]): DismissInterruptedResponse {
  const dismissed: string[] = [];
  const skipped: DismissInterruptedResponse["skipped"] = [];
  const wake = new Set<string>();
  let settledCallbacks = 0;
  for (const requested of new Set(chatIds)) {
    const v = validate(requested);
    if (!v.ok) {
      skipped.push({ chatId: requested, reason: v.reason });
      continue;
    }
    const { chat } = v;
    if (dismissed.includes(chat.id)) continue;
    try {
      chatFileService.setRunState(chat.id, { clear: ["interruptedByRestartAt"] });
    } catch (err) {
      log.warn(`Clearing the cut-off flag of ${chat.id} failed: ${err instanceof Error ? err.message : err}`);
    }
    noteResolved(chat.id, "dismissed");
    dismissed.push(chat.id);
    const settled = settleCallbacksForChild([chat.id, chat.session_id].filter(Boolean), "interrupted_dismissed");
    settledCallbacks += settled.length;
    for (const cb of settled) wake.add(cb.parentChatId);
    wake.add(chat.id);
  }
  if (dismissed.length) sessionRegistry.bumpVersion();
  for (const id of wake) {
    void Promise.resolve()
      .then(() => deps.handleChatIdle(id))
      .catch((err) => log.error(`Idle handling for ${id} after a dismiss failed: ${err instanceof Error ? err.message : err}`));
  }
  return { dismissed, skipped, settledCallbacks };
}

// ── Startup recovery ────────────────────────────────────────────────

let recoveryStarted = false;

/**
 * After automation is up: deliver callbacks already ready (until now they
 * waited for some unrelated chat to stop), and — when the setting is on —
 * auto-continue the chats cut off recently enough. Runs once per process.
 */
export async function runStartupRecovery(): Promise<void> {
  if (recoveryStarted) return;
  recoveryStarted = true;

  let delivering = 0;
  for (const parent of parentsWithReadyCallbacks()) {
    delivering++;
    void Promise.resolve()
      .then(() => deps.handleChatIdle(parent))
      .catch((err) => log.error(`Startup delivery to ${parent} failed: ${err instanceof Error ? err.message : err}`));
  }

  const settings = getAgentSettings();
  const maxAgeHours = settings.autoContinueInterruptedMaxAgeHours ?? DEFAULT_AUTO_CONTINUE_MAX_AGE_HOURS;
  const auto = settings.autoContinueInterruptedChats === true && maxAgeHours > 0;
  log.info(
    `Startup recovery: ${delivering} parent(s) with ready callbacks, ${flagged.size} chat(s) cut off by the restart, auto-continue ${auto ? `on (≤ ${maxAgeHours} h)` : "off"}`,
  );
  if (!auto || flagged.size === 0) return;

  await deps.sleep(deps.autoContinueDelayMs);
  const eligible = autoContinueCandidates(maxAgeHours);
  if (eligible.length) continueInterrupted(eligible, "auto");
}

/** Flagged chats the auto-continue may start now; records why it passes the others over. */
function autoContinueCandidates(maxAgeHours: number): string[] {
  const now = deps.now();
  const out: string[] = [];
  for (const id of flagged) {
    const chat = chatFileService.getChat(id);
    if (!chat?.interruptedByRestartAt) continue;
    if (now - Date.parse(chat.interruptedByRestartAt) > maxAgeHours * 3_600_000) autoSkipReasons.set(id, "too_old");
    else if ((chat.restartAutoContinues ?? 0) >= MAX_AUTO_CONTINUES_PER_RUN) autoSkipReasons.set(id, "already_auto_continued");
    else out.push(id);
  }
  if (autoSkipReasons.size) sessionRegistry.bumpVersion();
  return out;
}

/** Tests only. */
export function resetInterruptedRunsForTesting(): void {
  recoveryStarted = false;
  lastToolMemo.clear();
  deps = { ...defaultDeps };
}
