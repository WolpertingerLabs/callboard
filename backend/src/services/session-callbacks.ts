/**
 * Session Completion Callbacks ("phone home") — durable store.
 *
 * When a session spawns a child session with `onComplete` enabled, we persist a
 * pending callback here. A global completion handler (session-completion-handler.ts)
 * subscribes to the session registry and, when the child session reaches any
 * terminal state, re-invokes the parent chat with a lightweight notification.
 *
 * The store is global (not per-agent) because the registering tools
 * (`start_chat_session`, `continue_chat`) are platform tools available to
 * non-agent sessions too.
 * It is persisted to disk so pending callbacks survive a backend restart — the
 * parent's turn has typically long ended by the time the child finishes.
 *
 * File: ~/.callboard/session-callbacks.json
 *   {
 *     "callbacks": PendingCallback[],
 *     "chatDepths": { [chatId]: number }   // callback-chain depth a chat was re-invoked at
 *   }
 */
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { DATA_DIR, ensureDataDir } from "../utils/paths.js";
import type { DefaultPermissions } from "shared/types/index.js";
import { normalizePermissions } from "shared/types/index.js";
import { getAgentSettings } from "./agent-settings.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("session-callbacks");

const STORE_PATH = join(DATA_DIR, "session-callbacks.json");

/** Loop-safety defaults (overridable via AgentSettings). */
export const DEFAULT_MAX_CALLBACK_CHAIN_DEPTH = 10;
const DEFAULT_MAX_PENDING_CALLBACKS = 25;

/**
 * How the parent came to be waiting on the child — only affects the wording of
 * the notification. Absent on records written before the field existed; treat
 * `undefined` as "spawned".
 */
export type CallbackKind = "spawned" | "continued";

/**
 * The authority the registering chat had when it registered the callback: its
 * effective per-axis permissions (normalized, so every axis is present) and
 * its drawlatch identity (session-caller.ts). Recorded so that nothing done on
 * the callback's behalf can ever claim more than the chat that asked for it.
 *
 * Delivery (session-completion-handler.ts) needs a parent with a stored,
 * readable chat record that runs as the identity recorded here; it resumes
 * that chat under its own stored policy. Otherwise the callback is refused,
 * never revived as a new session. A parent with no readable record refuses a
 * callback with or without a ceiling; a record with no ceiling (written before
 * this field existed) has no identity to compare and is delivered to a live
 * parent as before.
 */
export interface CallbackCeiling {
  permissions: DefaultPermissions;
  /** The registering session's agent, when it was an agent session. */
  agentAlias?: string;
  /** The registering session's `proxyCaller` pin (`""` = none), when it had one. */
  proxyCaller?: string;
}

export interface PendingCallback {
  /** Stable id for this callback registration. */
  id: string;
  /** The child session whose completion we are waiting on. */
  childChatId: string;
  /** The chat to re-invoke (notify) when the child completes. */
  parentChatId: string;
  /**
   * If the parent was an agent session, its alias. A deleted parent is not
   * revived (session-completion-handler.ts); the alias only says whose
   * activity feed records the dropped callback.
   */
  parentAgentAlias?: string;
  /**
   * The registering chat's permission ceiling and identity — see
   * {@link CallbackCeiling}. Absent on records written before it existed.
   */
  ceiling?: CallbackCeiling;
  /** Callback-chain depth of this registration (parent depth + 1). */
  depth: number;
  /** Whether the parent spawned the child or sent it a follow-up. */
  kind?: CallbackKind;
  /** Unix ms timestamp of registration. */
  createdAt: number;
  /**
   * "waiting"  — child session is still running.
   * "ready"    — child has completed; awaiting delivery (parent may be busy).
   */
  status: "waiting" | "ready";
  /**
   * Set when the callback was made ready without the child finishing: a
   * Callboard restart cut it off and the user dismissed it
   * (`interrupted_dismissed`), or it was already not running when the daemon
   * booted and nothing will ever report it (`lost`), or a turn on it failed
   * to start after registering, so it stopped without running
   * (`start_failed`). Only changes the
   * notification's wording. Store-internal; absent ⇒ the child completed.
   */
  outcome?: CallbackOutcome;
}

/** Why a callback is ready although its child never finished — see {@link PendingCallback.outcome}. */
export type CallbackOutcome = "interrupted_dismissed" | "lost" | "start_failed";

interface CallbackStore {
  callbacks: PendingCallback[];
  chatDepths: Record<string, number>;
}

function emptyStore(): CallbackStore {
  return { callbacks: [], chatDepths: {} };
}

function readStore(): CallbackStore {
  if (!existsSync(STORE_PATH)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Partial<CallbackStore>;
    return {
      callbacks: Array.isArray(parsed.callbacks) ? parsed.callbacks : [],
      chatDepths: parsed.chatDepths && typeof parsed.chatDepths === "object" ? parsed.chatDepths : {},
    };
  } catch (err: any) {
    log.error(`Failed to read session-callbacks store: ${err.message}`);
    return emptyStore();
  }
}

function writeStore(store: CallbackStore): void {
  ensureDataDir();
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

// ── Callback CRUD ───────────────────────────────────────────────────

export interface AddCallbackInput {
  childChatId: string;
  parentChatId: string;
  parentAgentAlias?: string;
  ceiling: CallbackCeilingInput;
  depth: number;
  kind?: CallbackKind;
}

/**
 * A {@link CallbackCeiling} as the registering tool reads it. Permissions of
 * `null` (unknown) are stored as the normalized "ask on every axis" they are
 * enforced as.
 */
export type CallbackCeilingInput = Omit<CallbackCeiling, "permissions"> & { permissions: DefaultPermissions | null };

/** A ceiling as stored: every axis present, identity fields only when they are strings. */
function storedCeiling(ceiling: CallbackCeilingInput): CallbackCeiling {
  return {
    permissions: normalizePermissions(ceiling.permissions),
    ...(typeof ceiling.agentAlias === "string" && ceiling.agentAlias && { agentAlias: ceiling.agentAlias }),
    ...(typeof ceiling.proxyCaller === "string" && { proxyCaller: ceiling.proxyCaller }),
  };
}

function addCallback(input: AddCallbackInput): PendingCallback {
  const store = readStore();
  const cb: PendingCallback = {
    id: randomUUID(),
    childChatId: input.childChatId,
    parentChatId: input.parentChatId,
    ...(input.parentAgentAlias ? { parentAgentAlias: input.parentAgentAlias } : {}),
    ceiling: storedCeiling(input.ceiling),
    depth: input.depth,
    ...(input.kind ? { kind: input.kind } : {}),
    createdAt: Date.now(),
    status: "waiting",
  };
  store.callbacks.push(cb);
  writeStore(store);
  return cb;
}

/** Count of registrations not yet delivered (waiting + ready). */
export function countPending(): number {
  return readStore().callbacks.length;
}

// ── Guarded registration ────────────────────────────────────────────

export interface RegisterCallbackInput {
  childChatId: string;
  /** The chat to notify. Undefined when the caller has no chat context. */
  parentChatId?: string;
  parentAgentAlias?: string;
  /** The registering chat's effective permissions and identity, read as it registers. */
  ceiling: CallbackCeilingInput;
  kind: CallbackKind;
}

export interface CallbackRegistration {
  registered: boolean;
  /** Store id of the registration — pass to `removeCallbacks` to roll it back. */
  id?: string;
  /** Human-readable outcome, surfaced to the calling model in the tool result. */
  note?: string;
}

/**
 * Register a phone-home callback, applying the loop-safety limits. Shared by
 * every tool that offers `onComplete` so the two paths cannot drift on how
 * depth and pending counts are enforced.
 *
 * Never throws and never blocks the caller's real work: when a limit is hit the
 * callback is skipped and the reason is returned for the tool to report.
 */
export function registerCompletionCallback(input: RegisterCallbackInput): CallbackRegistration {
  const { childChatId, parentChatId, parentAgentAlias, ceiling, kind } = input;

  if (!parentChatId) {
    return { registered: false, note: "No parent chat context available — cannot register completion callback." };
  }

  const settings = getAgentSettings();
  const maxDepth = settings.maxCallbackChainDepth ?? DEFAULT_MAX_CALLBACK_CHAIN_DEPTH;
  const maxPending = settings.maxPendingCallbacks ?? DEFAULT_MAX_PENDING_CALLBACKS;
  const depth = getChatDepth(parentChatId) + 1;
  // "The session was started" / "The message was sent" — the work itself always
  // goes ahead; only the notification is dropped.
  const sent = kind === "spawned" ? "The session was started" : "The message was sent";

  if (depth > maxDepth) {
    log.warn(`callback depth ${depth} exceeds limit ${maxDepth} for parent ${parentChatId} — skipping callback`);
    return {
      registered: false,
      note: `Callback chain depth limit reached (${maxDepth}). ${sent}, but it will not phone home to avoid runaway loops.`,
    };
  }

  if (countPending() >= maxPending) {
    log.warn(`pending callbacks at limit ${maxPending} — skipping callback for parent ${parentChatId}`);
    return {
      registered: false,
      note: `Pending callback limit reached (${maxPending}). ${sent}, but it will not phone home until existing callbacks drain.`,
    };
  }

  const cb = addCallback({
    childChatId,
    parentChatId,
    ...(parentAgentAlias ? { parentAgentAlias } : {}),
    ceiling,
    depth,
    kind,
  });
  log.info(`Registered on-complete callback (${kind}): child ${childChatId} → parent ${parentChatId} (depth ${depth})`);
  return {
    registered: true,
    id: cb.id,
    note: `This chat will be notified automatically when session ${childChatId} completes.`,
  };
}

/**
 * Mark every callback waiting on `childChatId` as ready for delivery. Returns affected callbacks.
 *
 * Only `waiting` callbacks move, so an `outcome` is never overridden in
 * practice: a dismissed child's callbacks were already made ready by
 * {@link settleCallbacksForChild}, and its later manual resume finds nothing
 * waiting. Should one be waiting with an outcome anyway (a hand edit), it is
 * cleared: the child did finish.
 */
export function markChildComplete(childChatId: string): PendingCallback[] {
  const store = readStore();
  const affected: PendingCallback[] = [];
  for (const cb of store.callbacks) {
    if (cb.childChatId === childChatId && cb.status === "waiting") {
      cb.status = "ready";
      delete cb.outcome;
      affected.push(cb);
    }
  }
  if (affected.length) writeStore(store);
  return affected;
}

/**
 * Make every callback waiting on the child ready with an `outcome`, for a
 * child that will never finish (see {@link PendingCallback.outcome}). Takes
 * every id the child may be registered under — chat id and session id, as
 * {@link removeCallbacksForChild} does. Returns the affected callbacks.
 */
export function settleCallbacksForChild(childIds: string[], outcome: CallbackOutcome): PendingCallback[] {
  const ids = new Set(childIds);
  const store = readStore();
  const affected: PendingCallback[] = [];
  for (const cb of store.callbacks) {
    if (ids.has(cb.childChatId) && cb.status === "waiting") {
      cb.status = "ready";
      cb.outcome = outcome;
      affected.push(cb);
    }
  }
  if (affected.length) writeStore(store);
  return affected;
}

/**
 * Boot-time pass over `waiting` callbacks, before any run can start: none of
 * their children is live, so each is either
 *  - `keep` — will still report: the child is flagged as cut off by the
 *    restart (it reports when its resumed run stops, or as dismissed), or the
 *    parent is a job's (delivering would start a run on a job step outside
 *    the job's control — left as it always was);
 *  - otherwise lost — nothing will ever report it, so it is made ready with
 *    `outcome: "lost"` and the parent is told.
 * Returns the callbacks made ready.
 */
export function settleOrphanedCallbacks(keep: (cb: PendingCallback) => boolean): PendingCallback[] {
  const store = readStore();
  const affected: PendingCallback[] = [];
  for (const cb of store.callbacks) {
    if (cb.status !== "waiting" || keep(cb)) continue;
    cb.status = "ready";
    cb.outcome = "lost";
    affected.push(cb);
  }
  if (affected.length) writeStore(store);
  return affected;
}

/** Every callback ready for delivery. */
export function listReadyCallbacks(): PendingCallback[] {
  return readStore().callbacks.filter((cb) => cb.status === "ready");
}

/** Every callback still waiting on its child. */
export function listWaitingCallbacks(): PendingCallback[] {
  return readStore().callbacks.filter((cb) => cb.status === "waiting");
}

/** All "ready" callbacks targeting the given parent chat. */
export function getReadyForParent(parentChatId: string): PendingCallback[] {
  return readStore().callbacks.filter((cb) => cb.parentChatId === parentChatId && cb.status === "ready");
}

/**
 * Every outstanding callback this chat is the parent of — the children it is
 * still expecting to hear back from, in either state ("waiting" for a child
 * still running, "ready" for one that finished but has not been delivered).
 *
 * This is the read that makes onComplete visible. Without it a parent that
 * spawned three children and ended its turn renders as idle and finished,
 * which is exactly the state a user is most likely to misread as "done".
 */
export function listPendingForParent(parentChatId: string): PendingCallback[] {
  return readStore().callbacks.filter((cb) => cb.parentChatId === parentChatId);
}

/** Remove callbacks by id. */
export function removeCallbacks(ids: string[]): void {
  if (!ids.length) return;
  const store = readStore();
  const idSet = new Set(ids);
  const before = store.callbacks.length;
  store.callbacks = store.callbacks.filter((cb) => !idSet.has(cb.id));
  if (store.callbacks.length !== before) writeStore(store);
}

/**
 * Drop every callback waiting on (or ready from) a child, whichever chat
 * registered it. For a chat split off its parent (chat-detach.ts): it is no
 * longer anyone's child, so its completion must not wake the chat that spawned
 * or followed it up.
 *
 * Takes every id the child may be registered under — its chat id and its
 * session id: `continue_chat` registers whatever id it was called with, which
 * can be the session id. Returns the removed registrations.
 */
export function removeCallbacksForChild(childIds: string[]): PendingCallback[] {
  const ids = new Set(childIds);
  const store = readStore();
  const removed = store.callbacks.filter((cb) => ids.has(cb.childChatId));
  if (!removed.length) return removed;
  store.callbacks = store.callbacks.filter((cb) => !ids.has(cb.childChatId));
  writeStore(store);
  return removed;
}

/**
 * Hand every registration waiting to re-invoke a parent over to another chat,
 * for a parent that was superseded (chat-supersede.ts): the chat that took its
 * place is where the conversation continues, so a child finishing later must
 * report there rather than to the hidden original. `fromIds` are every id the
 * old parent may be registered under (chat id and session id). The old
 * parent's callback-chain depth goes with it, so the depth cap still counts the
 * chain. `include` narrows which registrations move (default: all). Returns
 * the re-pointed registrations.
 */
export function repointCallbacksForParent(fromIds: string[], toChatId: string, include: (cb: PendingCallback) => boolean = () => true): PendingCallback[] {
  const ids = new Set(fromIds);
  const store = readStore();
  const moved = store.callbacks.filter((cb) => ids.has(cb.parentChatId) && include(cb));
  const depth = fromIds.map((id) => store.chatDepths[id]).find((d) => typeof d === "number");
  if (!moved.length && depth === undefined) return moved;
  for (const cb of moved) cb.parentChatId = toChatId;
  if (depth !== undefined && store.chatDepths[toChatId] === undefined) store.chatDepths[toChatId] = depth;
  writeStore(store);
  return moved;
}

/** Distinct parent chat ids that currently have at least one "ready" callback. */
export function parentsWithReadyCallbacks(): string[] {
  const seen = new Set<string>();
  for (const cb of readStore().callbacks) {
    if (cb.status === "ready") seen.add(cb.parentChatId);
  }
  return [...seen];
}

// ── Chat-depth tracking (for chain-depth enforcement) ───────────────

/** Depth at which a chat was (re-)invoked via a callback. Defaults to 0 (root). */
function getChatDepth(chatId: string): number {
  return readStore().chatDepths[chatId] ?? 0;
}

export function setChatDepth(chatId: string, depth: number): void {
  const store = readStore();
  if (store.chatDepths[chatId] === depth) return;
  store.chatDepths[chatId] = depth;
  writeStore(store);
}

export function clearChatDepth(chatId: string): void {
  const store = readStore();
  if (!(chatId in store.chatDepths)) return;
  delete store.chatDepths[chatId];
  writeStore(store);
}
