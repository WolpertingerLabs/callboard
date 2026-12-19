/**
 * Session Completion Handler — the "phone home" delivery engine.
 *
 * Subscribes once to the global session registry. Whenever ANY session reaches a
 * terminal state (the registry emits `session_stopped` from the sendMessage
 * `finally` block, covering success, max_turns, max_budget, abort, and error),
 * this handler:
 *
 *   1. Marks any callbacks waiting on that session (as a child) "ready".
 *   2. Attempts delivery to every parent that has ready callbacks and is now idle.
 *      A stopped session is itself a candidate parent — this is how a callback
 *      that was deferred while the parent was busy gets delivered once the parent
 *      finishes its own turn.
 *
 * Delivery re-invokes the parent as a fresh turn with a lightweight notification;
 * the parent reads the child transcript itself. If the parent chat was deleted
 * (no readable record) its callbacks are dropped, never revived as a new
 * session ({@link refuseDelivery}).
 *
 * Chat notices (chat-notices.ts) ride the same path: a notice is due as soon
 * as it is queued, so a chat with one is a delivery candidate exactly like a
 * parent with a ready callback, and both go out in one turn when they meet.
 *
 * Dependencies (sendMessage, getActiveSession) are injected from claude.ts to
 * avoid a circular import, mirroring the setMessageSender pattern used elsewhere.
 */
import type { EventEmitter } from "events";
import { sessionRegistry, StartPreemptedError, type SessionEvent, type StartYield } from "./session-registry.js";
import type { Chat } from "shared";
import { chatFileService } from "./chat-file-service.js";
import { getAgent } from "./agent-file-service.js";
import { identityFromMetadata, inheritedProxyCaller } from "./session-caller.js";
import { parseChatMetadataRecord } from "../utils/chat-metadata.js";
import { appendActivity } from "./agent-activity.js";
import {
  type CallbackKind,
  type CallbackOutcome,
  type PendingCallback,
  markChildComplete,
  settleCallbacksForChild,
  getReadyForParent,
  removeCallbacks,
  parentsWithReadyCallbacks,
  setChatDepth,
  clearChatDepth,
} from "./session-callbacks.js";
import { chatsWithNotices, dropChatNotices, peekChatNotices, recordNoticeDeliveryFailure, removeChatNotices, setChatNoticeWakeup } from "./chat-notices.js";
import { isChatArchived } from "./chat-archived.js";
import { isAwaitingRestartDecision } from "./interrupted-runs-state.js";
import { isShuttingDown } from "./run-markers.js";
import { createLogger } from "../utils/logger.js";
import type { SendMessageOptions } from "./claude.js";
import { toPromptIterable } from "./session-spawn.js";

const log = createLogger("session-completion");

// The real options type, imported type-only: a value import would close the
// cycle this indirection exists to break (the emitted JS has no import).
type MessageSender = (opts: SendMessageOptions) => Promise<EventEmitter>;

type ActiveSessionLookup = (chatId: string) => unknown | undefined;

/**
 * Work that runs first when a chat goes idle, before its completion callbacks:
 * held messages ("Enqueue Send"). Resolves true when it started a turn on
 * the chat — the callbacks then wait for that turn to end, exactly as they
 * wait for any other turn.
 */
export type IdleDeliveryHook = (chatId: string) => Promise<boolean>;

let _sendMessage: MessageSender | null = null;
let _getActiveSession: ActiveSessionLookup | null = null;
let _stopSession: ((chatId: string) => boolean) | null = null;
let _initialized = false;
let _idleHook: IdleDeliveryHook | null = null;

/** Parents currently being delivered to — guards against concurrent double-delivery. */
const delivering = new Set<string>();

/**
 * Chats whose idle handling was skipped because the guard above was held —
 * a stop (or abandoned start) that arrived mid-delivery. Without this the
 * wakeup is simply lost: a held turn that fails within microtasks of
 * registering, or a child finishing while a held delivery is being refused,
 * would leave the next held message and any ready callbacks waiting for some
 * unrelated session to stop. {@link releaseGuard} replays it.
 */
const missedWhileGuarded = new Set<string>();

/**
 * Chats whose guard is currently held by a replay, and which kind: `full`
 * (idle hook, then `tryDeliver`) or `hook` (the idle hook only). Whether a
 * wakeup missed during a replay is replayed again depends on it — see
 * {@link releaseGuard}.
 */
const guardHeldByReplay = new Map<string, "full" | "hook">();

/**
 * Chats whose current guard holder started a turn: the idle hook started a
 * held message, or `tryDeliver`'s send of callbacks/notices registered. A
 * replay that did this consumed queued work, which is what bounds a chain of
 * replays — see {@link releaseGuard}.
 */
const startedTurnUnderGuard = new Set<string>();

/**
 * Per chat, the replay scheduled by {@link releaseGuard} and not yet run:
 * `true` for a full one, `false` for the idle hook only. At most one per chat.
 */
const scheduledReplay = new Map<string, boolean>();

/**
 * Per chat, how many guard holds by replays in a row started no turn (a full
 * replay holds the guard twice: its hook, then `tryDeliver`). Every miss
 * comes from a real event, so a chain like that ends on its own after a few
 * links; this is the backstop for one that doesn't.
 */
const replayChain = new Map<string, number>();
const MAX_REPLAY_CHAIN = 8;

/**
 * Chats with a *held-messages-only* miss: an abandoned start met the guard.
 * Replaying full idle handling for it is what looped (the callback send fails
 * again, forever), but dropping it outright strands a held message accepted
 * while that failing start had the chat reading as "starting" — the hold
 * route took it as running, and no stop will ever come for it. So on release
 * only the idle hook is replayed, never `tryDeliver`. That cannot loop: a
 * held delivery that fails marks its item failed and pauses what is queued
 * behind it, so the next replay finds nothing to claim — and
 * {@link MAX_REPLAY_CHAIN} backs that up.
 */
const heldOnlyMissWhileGuarded = new Set<string>();

/**
 * Why idle handling is running, which decides what a held guard means:
 *  - `event` — a session stopped. Arriving while the guard is held, it is a
 *    real missed wakeup and is recorded for replay.
 *  - `abandoned` — a start failed before registering. Arriving while the
 *    guard is held, it is almost always the guard holder's *own* start
 *    failing (tryDeliver's `sendMessage`, or a held delivery's): replaying
 *    full idle handling for it would retry the same failing callback send
 *    forever, in microtasks — the event loop never gets a turn. Ready
 *    callbacks stay ready and retry on the next stop instead; only a
 *    held-messages-only miss is recorded ({@link heldOnlyMissWhileGuarded}).
 *  - `replay` — a recorded miss being replayed.
 */
type IdleOrigin = "event" | "abandoned" | "replay";

/**
 * Take the per-chat guard, or (for a real missed wakeup) note it and refuse.
 * `replay` says which kind of replay is taking it, if one is.
 */
function takeGuard(chatId: string, origin: IdleOrigin, replay: "full" | "hook" = "full"): boolean {
  if (delivering.has(chatId)) {
    if (origin === "abandoned") heldOnlyMissWhileGuarded.add(chatId);
    else missedWhileGuarded.add(chatId);
    return false;
  }
  delivering.add(chatId);
  if (origin === "replay") guardHeldByReplay.set(chatId, replay);
  return true;
}

/**
 * Release the guard and replay a wakeup that arrived while it was held: a
 * full one (idle hook, then `tryDeliver`) for a missed stop, the idle hook
 * only for a missed abandoned start. The replay runs from `setImmediate`, so
 * it always yields to I/O and timers, and at most one is pending per chat — a
 * later miss only upgrades a pending hook-only replay to a full one.
 *
 * A miss recorded while a *replay* held the guard is replayed again when:
 *  - the replay started a turn (a held message, or a callback/notice send
 *    that registered). Every such link consumes queued work, so the chain is
 *    bounded by the work queued — and a turn that ends within microtasks of
 *    registering (its stop landing during the replay) no longer strands the
 *    next held message or a ready callback;
 *  - the miss is held-messages-only: a hook pass claims an item, which a
 *    failure marks failed, or finds none, so it cannot sustain a chain. This
 *    keeps a message held while a replay's start was failing (the hold route
 *    saw "starting") from waiting for an unrelated stop;
 *  - the replay was hook-only: it has no `tryDeliver` tail, so a stop missed
 *    during it (a child finishing) would otherwise leave its ready callback
 *    on an idle chat until some session anywhere stopped.
 *
 * What is still dropped, with a warning: a full wakeup — a stop, Resume, a
 * notice's wakeup, Dismiss of an interrupted run, or a replay finding the
 * guard held — missed while a full replay's `tryDeliver` held the guard and
 * started no turn. (Missed during its hook half, it is harmless: the
 * `tryDeliver` half follows at once.) That replay's own pass found nothing to
 * start, or every start it tried was refused or failed; replaying it again is
 * the loop that dropping it prevents (a failing callback send retried
 * forever). What stays queued is a callback or notice that became due during
 * the replay; it is retried the next time idle handling runs for the chat
 * (its next stop, any session's stop for a ready callback, Resume, a newly
 * queued notice), as after any failed callback send. A held message is not
 * stranded this way: the failing send's own abandoned start is a
 * held-messages-only miss, which gets its hook-only replay.
 *
 * Bounded: a link that starts no turn either used up a held item (a start
 * that fails marks it failed) or needs a fresh miss from outside the chain
 * (another session stopping, a user's abandoned start), so such chains end
 * within a few links. {@link MAX_REPLAY_CHAIN} is the hard backstop: past
 * that many replay guard holds in a row that started no turn, a miss is
 * dropped as above. Each link is a separate `setImmediate`, so even then
 * nothing spins.
 */
function releaseGuard(chatId: string): void {
  delivering.delete(chatId);
  const replayKind = guardHeldByReplay.get(chatId);
  guardHeldByReplay.delete(chatId);
  const startedTurn = startedTurnUnderGuard.delete(chatId);
  const full = missedWhileGuarded.delete(chatId);
  const heldOnly = heldOnlyMissWhileGuarded.delete(chatId);
  // Replay guard holds in a row that started no turn, ending with this one.
  // Carried through a hold that missed nothing: a full replay holds the guard
  // twice (hook, then tryDeliver), and its quiet hook half must not reset it.
  const links = replayKind && !startedTurn ? (replayChain.get(chatId) ?? 0) + 1 : 0;
  if (links) replayChain.set(chatId, links);
  else replayChain.delete(chatId);
  if (!full && !heldOnly) return;
  const replayFull = full && (replayKind !== "full" || startedTurn);
  if (!replayFull && !heldOnly) {
    log.warn(`Idle wakeup for ${chatId} missed during a replay that started no turn — not replaying again; it retries on the next stop`);
    return;
  }
  if (links > MAX_REPLAY_CHAIN) {
    log.warn(`Idle wakeup for ${chatId} missed after ${links} replay passes in a row that started no turn — not replaying again; it retries on the next stop`);
    return;
  }
  const pending = scheduledReplay.get(chatId);
  if (pending !== undefined) {
    if (replayFull) scheduledReplay.set(chatId, true);
    return;
  }
  scheduledReplay.set(chatId, replayFull);
  setImmediate(() => {
    const asFull = scheduledReplay.get(chatId);
    scheduledReplay.delete(chatId);
    const replay = asFull ? handleChatIdle(chatId, "replay") : runIdleHook(chatId, "replay", "hook");
    void replay
      .catch((err) => {
        log.error(`Replayed idle handling for ${chatId} failed: ${err?.message ?? err}`);
      })
      // Nothing pending and nobody holding the guard: the chain ended here
      // (this replay scheduled no other, or took no guard at all). This only
      // keeps the map bounded — the cap does not depend on it, since every
      // chain's first link is scheduled by a non-replay holder, whose release
      // resets the count. The guard check is load-bearing, though: a replay
      // can settle while another replay of the same chain holds the guard
      // (one scheduled by a full replay's hook half, firing during its
      // tryDeliver send). Clearing then would restart the count mid-chain on
      // every cycle and the cap would never fire.
      .finally(() => scheduledReplay.has(chatId) || delivering.has(chatId) || replayChain.delete(chatId));
  });
}

/**
 * Install the idle hook (held-message delivery). Registered from server
 * bootstrap rather than claude.ts: the dispatcher reaches `sendMessage`
 * through chat-turn.ts, which imports claude.js, so claude.ts registering it
 * would close an import cycle.
 */
export function setIdleDeliveryHook(fn: IdleDeliveryHook | null): void {
  _idleHook = fn;
}

/** Busy for the purposes of idle-triggered delivery: running, or a turn on its way. */
function isBusy(chatId: string): boolean {
  return sessionRegistry.isStarting(chatId) || Boolean(_getActiveSession && _getActiveSession(chatId));
}

/**
 * Wire up the global completion listener. Safe to call once; subsequent calls
 * only refresh the injected dependencies.
 */
export function initSessionCompletionHandler(deps: {
  sendMessage: MessageSender;
  getActiveSession: ActiveSessionLookup;
  stopSession?: (chatId: string) => boolean;
}): void {
  _sendMessage = deps.sendMessage;
  _getActiveSession = deps.getActiveSession;
  _stopSession = deps.stopSession ?? null;

  if (_initialized) return;
  _initialized = true;

  // A notice queued on an idle chat is due now; on a busy one, the stop below
  // picks it up. Through handleChatIdle so held messages keep going first.
  setChatNoticeWakeup((chatId) => handleChatIdle(chatId));

  sessionRegistry.on("change", (event: SessionEvent) => {
    if (event.event !== "session_stopped") return;
    // Shutting down (run-markers.ts froze the markers): a run stopping now was
    // cut off by the shutdown — its subprocess got the same signal — not
    // finished. Its callbacks stay `waiting`, and the next boot settles them
    // as a flagged child's; telling the parent "has completed", or starting a
    // parent turn mid-shutdown, would both be wrong.
    if (isShuttingDown()) return;
    // Fire-and-forget; never let a delivery failure crash the registry emit.
    void handleSessionStopped(event.chatId, event.startFailed === true).catch((err) => {
      log.error(`Completion handling for ${event.chatId} failed: ${err?.message ?? err}`);
    });
  });

  // A start that failed before registering: the stop it superseded fired
  // while the chat read as "starting", so anything that stop deferred is due.
  sessionRegistry.on("start_abandoned", (chatId: string) => {
    if (isShuttingDown()) return;
    void handleChatIdle(chatId, "abandoned").catch((err) => {
      log.error(`Idle handling for ${chatId} after an abandoned start failed: ${err?.message ?? err}`);
    });
  });

  log.info("Session completion handler initialized");
}

async function handleSessionStopped(stoppedChatId: string, startFailed = false): Promise<void> {
  // 1. Promote callbacks waiting on this (child) session to "ready" — as
  //    completed, unless the stop is of a start that failed before its run
  //    launched: the parent is told the turn never ran, not that it finished.
  if (startFailed) settleCallbacksForChild([stoppedChatId], "start_failed");
  else markChildComplete(stoppedChatId);

  // 2. Re-attempt delivery for every parent that has ready callbacks, plus the
  //    stopped chat itself (it may be a parent that just freed up). tryDeliver
  //    no-ops when a parent is still busy or has nothing ready.
  //    The stopped chat's held messages go first: a message the user held for
  //    "when this turn ends" is theirs to have answered next, and if one
  //    starts a turn, the callbacks wait for that turn's stop like any other.
  const startedHeld = await runIdleHook(stoppedChatId, "event");
  const candidates = new Set<string>([...parentsWithReadyCallbacks(), ...chatsWithNotices()]);
  if (startedHeld) candidates.delete(stoppedChatId);
  else candidates.add(stoppedChatId);

  for (const parentChatId of candidates) {
    await tryDeliver(parentChatId, "event");
  }
}

/**
 * Idle handling for one chat that went idle without (or after) a session
 * stopping: an abandoned start, a replayed wakeup, or the user resuming held
 * messages. Held messages first, then completion callbacks — the same order
 * and the same guard as a stop. Resolves true when a held message started a
 * turn. Exported for `POST /chats/:id/held/resume` (origin `event`: the
 * user asking is as real a wakeup as a stop).
 */
export async function handleChatIdle(chatId: string, origin: IdleOrigin = "event"): Promise<boolean> {
  if (await runIdleHook(chatId, origin)) return true;
  await tryDeliver(chatId, origin);
  return false;
}

/**
 * Run the idle hook for `chatId`, under the same per-chat guard as callback
 * delivery so the two can never both start a turn on one chat. Never throws.
 */
async function runIdleHook(chatId: string, origin: IdleOrigin, replay: "full" | "hook" = "full"): Promise<boolean> {
  if (!_idleHook) return false;
  if (isBusy(chatId) || !takeGuard(chatId, origin, replay)) return false;
  try {
    const started = await _idleHook(chatId);
    if (started) startedTurnUnderGuard.add(chatId);
    return started;
  } catch (err: unknown) {
    log.error(`Idle delivery for ${chatId} failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    releaseGuard(chatId);
  }
}

async function tryDeliver(parentChatId: string, origin: IdleOrigin): Promise<void> {
  if (delivering.has(parentChatId)) {
    takeGuard(parentChatId, origin); // held: records the miss, or not, by origin
    return;
  }

  let ready = getReadyForParent(parentChatId);
  let notices = peekChatNotices(parentChatId);
  // Sending into an archived chat un-archives it (sendMessage reopens the
  // tree). A completion callback is the agent's own delegated work and keeps
  // that behaviour; a notice is the daemon's, so it is dropped instead.
  if (notices.length && isChatArchived(parentChatId)) {
    log.info(`Chat ${parentChatId} is archived — dropping ${dropChatNotices(parentChatId)} undelivered notice(s) rather than reopening it`);
    notices = [];
  }
  if (ready.length === 0 && notices.length === 0) return;

  // Parent is mid-turn, or a turn is on its way (a superseding send, a held
  // message being started) — defer. It will be retried when the parent (or
  // any session) next stops.
  //
  // A parent a restart cut off waits the same way, for the user's Continue
  // or Dismiss (interrupted-runs.ts): delivering would resume it behind
  // their back, whether or not they chose to. Continue starts it, and these
  // deliver when that turn stops; Dismiss calls handleChatIdle for it.
  if (isBusy(parentChatId) || isAwaitingRestartDecision(parentChatId) || isShuttingDown()) return;

  if (!takeGuard(parentChatId, origin)) return;
  try {
    // Only a stored, readable chat record counts as a live parent. Not
    // findChat: with no record it resolves the id from the provider's session
    // logs on disk, and sending there would recreate the record — reviving a
    // deleted chat (whose older session's log outlived it) or overwriting an
    // unreadable one, either way with no stored permissions or identity.
    const record = storedChatRecord(parentChatId);

    if (!record) {
      // A notice describes this chat's own state (its computer-control
      // session, its open approvals), which went with the chat.
      if (notices.length) log.warn(`Chat ${parentChatId} has no readable record — dropping ${dropChatNotices(parentChatId)} undelivered notice(s)`);
      if (ready.length === 0) return;
      // Nothing is revived in its place: a replacement would be a new session
      // started on the callback's say-so, with no policy of its own to run
      // under. The child's transcript stays where it is; the deletion was the
      // user's. Refused alike with or without a recorded ceiling.
      refuseDelivery(parentChatId, ready, "parent_gone");
      removeCallbacks(ready.map((c) => c.id));
      clearChatDepth(parentChatId);
      return;
    }

    // A callback whose recorded identity is not the chat it would wake is
    // refused rather than delivered: it would run as some other identity than
    // the one that asked for it.
    const mismatched = ready.filter((c) => !identityMatchesCeiling(parentChatId, record, c));
    if (mismatched.length) {
      refuseDelivery(parentChatId, mismatched, "identity_mismatch");
      removeCallbacks(mismatched.map((c) => c.id));
      ready = ready.filter((c) => !mismatched.includes(c));
      if (ready.length === 0 && notices.length === 0) return;
    }

    const ids = ready.map((c) => c.id);
    const childChatIds = ready.map((c) => c.childChatId);
    const depth = ready.length ? Math.max(...ready.map((c) => c.depth)) : 0;
    const callbackPrompt = ready.length
      ? buildNotification(
          childChatIds,
          ready.map((c) => c.kind ?? "spawned"),
          ready.map((c) => c.outcome),
        )
      : "";
    const noticeIds = notices.map((n) => n.id);

    // Resume the existing parent chat as a fresh turn, under its own policy.
    const prompt = [callbackPrompt, ...notices.map((n) => n.text)].filter(Boolean).join("\n\n---\n\n");
    // Idle-triggered, like a held message: it gives way to any other start on
    // the parent (the user's own send), which would otherwise be stopped by
    // this one if this reached sendMessage's stop-and-register second.
    const yieldTo: StartYield = { preempted: false };
    sessionRegistry.addYieldingStart(parentChatId, yieldTo);
    let emitter: EventEmitter;
    try {
      emitter = await _sendMessage!({ chatId: parentChatId, prompt: toPromptIterable(prompt), maxTurns: 200, yieldTo });
    } finally {
      sessionRegistry.removeYieldingStart(parentChatId, yieldTo);
    }
    if (yieldTo.preempted) {
      // The other start arrived after this one registered: it is stopping
      // this run, which may never have reached the engine. Stop it here too
      // (only if it is still this run), and keep the callbacks and notices
      // for when that start's turn ends — never removed as delivered.
      if (sessionRegistry.get(parentChatId)?.emitter === emitter) _stopSession?.(parentChatId);
      log.info(`Delivery to parent ${parentChatId} overtaken by another start as it began — kept for that turn's end`);
      return;
    }
    startedTurnUnderGuard.add(parentChatId);
    if (ready.length) setChatDepth(parentChatId, depth);
    removeCallbacks(ids);
    removeChatNotices(parentChatId, noticeIds);
    log.info(`Delivered ${ids.length} completion(s) and ${noticeIds.length} notice(s) to chat ${parentChatId}${ready.length ? ` (depth ${depth})` : ""}`);
  } catch (err: any) {
    if (err instanceof StartPreemptedError) {
      // Gave way to another start before stopping anything: not a failure.
      // Everything stays ready and goes out when that start's turn ends —
      // or, if that start is refused, on the guard's replay: its
      // `start_abandoned` reaches us under this guard as a held-only miss
      // (it isn't our own failing send), so record a full one here.
      missedWhileGuarded.add(parentChatId);
      log.info(`Delivery to parent ${parentChatId} gave way to another start — kept for that turn's end`);
      return;
    }
    // Leave callbacks in "ready" (and notices queued) so they retry on a
    // future session stop — notices only up to their attempt cap.
    log.error(`Delivery to parent ${parentChatId} failed: ${err.message}`);
    if (notices.length)
      recordNoticeDeliveryFailure(
        parentChatId,
        notices.map((n) => n.id),
      );
  } finally {
    releaseGuard(parentChatId);
  }
}

/**
 * The parent's stored chat record, or null when there is none or it cannot be
 * read. Never the session-log fallback `findChat` has — see `tryDeliver`.
 * Exported for the held-message dispatcher, which needs the same answer.
 */
export function storedChatRecord(chatId: string): Chat | null {
  try {
    return chatFileService.getChat(chatId);
  } catch (err: unknown) {
    log.warn(`Could not read the record of chat ${chatId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Whether the chat a callback would wake runs as the identity recorded when
 * the callback was registered (`PendingCallback.ceiling`): the same agent, or
 * for a non-agent chat the same `proxyCaller` pin (none = operator). A
 * callback with no recorded ceiling (registered before it existed) has
 * nothing to compare and is delivered as before, to the chat's own record.
 */
function identityMatchesCeiling(chatId: string, record: Chat, cb: PendingCallback): boolean {
  if (!cb.ceiling) return true;
  const meta = parseChatMetadataRecord(record.metadata);
  const { agentAlias } = identityFromMetadata(meta);
  if (cb.ceiling.agentAlias || agentAlias) return cb.ceiling.agentAlias === agentAlias;
  return inheritedProxyCaller(chatId, meta) === cb.ceiling.proxyCaller;
}

type RefusalReason = "parent_gone" | "identity_mismatch";

/**
 * Record that callbacks were dropped instead of delivered.
 *
 * A deleted parent used to be revived as a fresh agent chat, through the
 * generic agent run — unattended allow-all whatever the registering chat was
 * allowed. Nothing is started now; the agent's activity feed says what was
 * dropped, so its operator can see it — skipped for an agent that no longer
 * exists, whose data directory the note would otherwise recreate.
 */
function refuseDelivery(parentChatId: string, refused: PendingCallback[], reason: RefusalReason): void {
  const childChatIds = refused.map((c) => c.childChatId);
  const legacy = refused.filter((c) => !c.ceiling).length;
  const why = reason === "parent_gone" ? "has no readable record (deleted or unreadable)" : "no longer runs as the identity that registered them";
  log.warn(
    `Parent chat ${parentChatId} ${why} — dropping ${refused.length} completion callback(s) for ${childChatIds.join(", ")} without starting a session` +
      (legacy ? ` (${legacy} recorded no permission ceiling)` : ""),
  );
  const message =
    reason === "parent_gone"
      ? "Completion callback not delivered: the chat that registered it was deleted, so no session was started for it."
      : "Completion callback not delivered: the chat that registered it no longer runs as the same identity.";
  for (const agentAlias of new Set(refused.map((c) => c.parentAgentAlias).filter((a): a is string => !!a))) {
    if (!getAgent(agentAlias)) continue;
    try {
      appendActivity(agentAlias, { type: "system", message, metadata: { phoneHome: true, refused: reason, originalParentChatId: parentChatId, childChatIds } });
    } catch (err: unknown) {
      log.warn(`Could not record the dropped callback for agent "${agentAlias}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The callback prompt. Exported for tests.
 *
 * `outcomes[i]` is set for a child that never finished (see
 * `PendingCallback.outcome`); those are listed apart from the completed ones,
 * so the parent is never told cut-off work completed.
 */
export function buildNotification(childChatIds: string[], kinds: CallbackKind[], outcomes: (CallbackOutcome | undefined)[] = []): string {
  const done: number[] = [];
  const cutOff: number[] = [];
  childChatIds.forEach((_, i) => (outcomes[i] ? cutOff : done).push(i));
  const parts: string[] = [];
  if (done.length)
    parts.push(
      completedHeader(
        done.map((i) => childChatIds[i]),
        done.map((i) => kinds[i]),
      ),
    );
  for (const i of cutOff) parts.push(cutOffLine(childChatIds[i], outcomes[i]!));
  const guidance = done.length
    ? "Use the read_session_messages tool with each chatId above to review the results, and get_session_status to confirm how each session finished. " +
      "Then continue with whatever work depends on these results. If nothing further is needed, you can stop."
    : "If nothing further is needed, you can stop.";
  return [...parts, "", guidance].join("\n");
}

function completedHeader(childChatIds: string[], kinds: CallbackKind[]): string {
  const list = childChatIds.map((id) => `"${id}"`).join(", ");
  // A batch can mix the two — the parent spawned one child and sent a follow-up
  // to another, and both finished while it was busy. Only claim what is true.
  const uniform = kinds.every((k) => k === kinds[0]) ? kinds[0] : undefined;
  const one = uniform === "continued" ? "A session you sent a follow-up to" : uniform === "spawned" ? "A session you spawned" : "A session you are waiting on";
  const many = uniform === "continued" ? "sessions you sent follow-ups to" : uniform === "spawned" ? "sessions you spawned" : "sessions you are waiting on";
  return childChatIds.length === 1 ? `🔔 ${one} has completed: ${list}.` : `🔔 ${childChatIds.length} ${many} have completed: ${list}.`;
}

function cutOffLine(childChatId: string, outcome: CallbackOutcome): string {
  if (outcome === "start_failed") {
    return (
      `🔔 Session "${childChatId}" did not run: its turn failed to start, so nothing was done. ` +
      "Check get_session_status or read_session_messages, and send to it again if the work is still needed."
    );
  }
  const why = outcome === "interrupted_dismissed" ? "dismissed by the user" : "it had already stopped reporting — likely an earlier restart";
  return (
    `🔔 Session "${childChatId}" was cut off when Callboard restarted and was not resumed (${why}). ` +
    "Read its transcript with read_session_messages to see how far it got, and decide whether to redo that work."
  );
}
