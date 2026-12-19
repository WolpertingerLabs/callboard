import { EventEmitter } from "events";
import { createLogger } from "../utils/logger.js";

const log = createLogger("session-registry");

export type SessionType = "web" | "cli";

export interface SessionInfo {
  chatId: string;
  type: SessionType;
  startedAt: number;
  /** Only set for web sessions */
  abortController?: AbortController;
  /** Only set for web sessions */
  emitter?: EventEmitter;
  /**
   * Hard-terminates the provider run currently backing this session (kills the
   * CLI subprocess / aborts the in-flight provider request), regardless of how
   * far the event stream has been drained. Only set for web sessions.
   *
   * Aborting {@link SessionInfo.abortController} alone only asks each adapter
   * to unwind cooperatively — the run can stay alive (and keep spending) until
   * it next checks the signal. `stopSession` calls both.
   */
  closeQuery?: () => Promise<void>;
}

export interface SessionEvent {
  event: "session_started" | "session_stopped" | "chat_metadata_updated" | "user_summoned";
  chatId: string;
  type?: SessionType;
  /** Optional payload for metadata/summon events */
  data?: Record<string, unknown>;
  /**
   * On `session_stopped`: the session never ran — its start threw after
   * registering, before the run launched (claude.ts `abandonRegisteredStart`).
   * Daemon-internal; tells the completion handler not to report the stop to
   * a waiting parent as the chat having completed.
   */
  startFailed?: boolean;
}

export interface SummonInfo {
  message: string;
  urgency: "normal" | "urgent";
  createdAt: string;
}

/**
 * Centralized registry of all active chat sessions (both web and CLI).
 *
 * Extends EventEmitter to broadcast "change" events whenever a session
 * starts or stops, enabling real-time status updates across the app.
 */
class SessionRegistry extends EventEmitter {
  private sessions = new Map<string, SessionInfo>();
  private _version = 0;
  private _metadataVersion = 0;
  private _activeSummons = new Map<string, SummonInfo>();

  constructor() {
    super();
    // Each SSE client adds a "change" listener, plus the CLI watcher.
    // Raise the limit to avoid spurious warnings with multiple browser tabs.
    this.setMaxListeners(50);
  }

  /** Session version counter — incremented on register/unregister/migrate, and by {@link bumpVersion} */
  get version(): number {
    return this._version;
  }

  /** Metadata version counter — incremented on metadata/summon changes */
  get metadataVersion(): number {
    return this._metadataVersion;
  }

  /** Current active summons (chatId → summon data) */
  get activeSummons(): Map<string, SummonInfo> {
    return this._activeSummons;
  }

  /**
   * Bump the session version with no session starting or stopping — for state
   * that rides the same poll payload (`awaitingInput`: who is blocked on the
   * human). Deliberately emits nothing: `"change"` listeners act on
   * `session_started` / `session_stopped` specifically, and the poll reads the
   * counter on its next tick anyway.
   */
  bumpVersion(): void {
    this._version++;
  }

  /** Bump metadata version and emit a change event */
  notifyMetadata(chatId: string, data?: Record<string, unknown>): void {
    this._metadataVersion++;
    this.emit("change", { event: "chat_metadata_updated", chatId, data } as SessionEvent);
  }

  /** Register an active summon for a chat */
  addSummon(chatId: string, data: SummonInfo): void {
    this._activeSummons.set(chatId, data);
    this._metadataVersion++;
    this.emit("change", { event: "user_summoned", chatId, data: data as unknown as Record<string, unknown> } satisfies SessionEvent);
  }

  /** Clear summon for a chat */
  clearSummon(chatId: string): void {
    if (this._activeSummons.has(chatId)) {
      this._activeSummons.delete(chatId);
    }
  }

  /**
   * Register a new active session.
   * If a session already exists for this chatId, it is unregistered first
   * (emitting a "session_stopped" event) to avoid leaking resources.
   * Emits a "change" event with { event: "session_started", chatId, type }.
   */
  register(chatId: string, info: Omit<SessionInfo, "chatId" | "startedAt">): void {
    const existing = this.sessions.get(chatId);
    if (existing) {
      log.warn(`register: overwriting existing session for chatId=${chatId} (was type=${existing.type}, now type=${info.type})`);
      this.sessions.delete(chatId);
      this.emit("change", { event: "session_stopped", chatId, type: existing.type } as SessionEvent);
    }

    const session: SessionInfo = {
      chatId,
      startedAt: Date.now(),
      ...info,
    };
    this.sessions.set(chatId, session);
    this._version++;
    log.debug(`Session registered: chatId=${chatId}, type=${info.type}`);

    const event: SessionEvent = { event: "session_started", chatId, type: info.type };
    this.emit("change", event);
  }

  /**
   * Unregister a session (it has completed or been stopped).
   * Emits a "change" event with { event: "session_stopped", chatId, type }.
   * Returns true if a session was actually removed, false if it didn't exist.
   */
  unregister(chatId: string, opts: { startFailed?: boolean } = {}): boolean {
    const session = this.sessions.get(chatId);
    if (!session) return false;

    this.sessions.delete(chatId);
    this._version++;
    log.debug(`Session unregistered: chatId=${chatId}, type=${session.type}`);

    const event: SessionEvent = { event: "session_stopped", chatId, type: session.type, ...(opts.startFailed && { startFailed: true }) };
    this.emit("change", event);
    return true;
  }

  /**
   * Migrate a session from one tracking ID to another (e.g., temp ID → real session ID).
   * Emits stop for old ID and start for new ID.
   */
  migrate(oldId: string, newId: string): void {
    const session = this.sessions.get(oldId);
    if (!session) {
      log.warn(`migrate: no session found for oldId=${oldId}`);
      return;
    }

    this.sessions.delete(oldId);
    const oldType = session.type;

    const newSession: SessionInfo = { ...session, chatId: newId };
    this.sessions.set(newId, newSession);
    this._version++;

    log.debug(`Session migrated: ${oldId} → ${newId}`);

    // Emit stop for old, start for new
    this.emit("change", { event: "session_stopped", chatId: oldId, type: oldType } as SessionEvent);
    this.emit("change", { event: "session_started", chatId: newId, type: newSession.type } as SessionEvent);
  }

  /**
   * Get session info for a specific chat ID.
   */
  get(chatId: string): SessionInfo | undefined {
    return this.sessions.get(chatId);
  }

  /**
   * Check if a session exists for the given chat ID.
   */
  has(chatId: string): boolean {
    return this.sessions.has(chatId);
  }

  /**
   * Get a snapshot of all active sessions.
   * Returns a plain object map of chatId → { type, startedAt }.
   */
  getAll(): Record<string, { type: SessionType; startedAt: number }> {
    const result: Record<string, { type: SessionType; startedAt: number }> = {};
    for (const [chatId, info] of this.sessions) {
      result[chatId] = { type: info.type, startedAt: info.startedAt };
    }
    return result;
  }

  /**
   * Get the number of active sessions.
   */
  get size(): number {
    return this.sessions.size;
  }

  // ── Starting ────────────────────────────────────────────────────────
  //
  // A turn is "starting" from the moment something commits to running one on
  // a chat until its session is registered (or the attempt fails). The window
  // matters because `sendMessage` stops the chat's current run *before* the
  // new one registers — and that stop emits `session_stopped`, which to every
  // idle-triggered sender (completion callbacks, held messages) looks exactly
  // like the chat going idle. Without this, "interrupt and send" would start
  // a second turn in parallel with the one being sent.
  //
  // Tokens, not a flag: two starts can overlap (a held delivery and a user's
  // send), and one finishing must not clear the other.

  private _starting = new Map<string, Set<symbol>>();

  /**
   * Mark `chatId` as having a turn on its way. Returns the token to hand to
   * {@link clearStarting}. Synchronous, so a caller can mark and then stop the
   * old run with no gap an idle check could fall into.
   */
  markStarting(chatId: string): symbol {
    const token = Symbol(chatId);
    let tokens = this._starting.get(chatId);
    if (!tokens) {
      tokens = new Set();
      this._starting.set(chatId, tokens);
    }
    tokens.add(token);
    return token;
  }

  /**
   * Release one start. Returns true when this call released it (false when it
   * was already released, so a register-time clear and a `finally` clear
   * cannot double-count).
   */
  clearStarting(chatId: string, token: symbol): boolean {
    const tokens = this._starting.get(chatId);
    if (!tokens || !tokens.delete(token)) return false;
    if (tokens.size === 0) this._starting.delete(chatId);
    return true;
  }

  /** Whether any turn is on its way to starting on `chatId`. */
  isStarting(chatId: string): boolean {
    return this._starting.has(chatId);
  }

  /**
   * A start that ended without registering a session — the attempt failed
   * before the run began. Nothing emits `session_stopped` for it, yet any
   * idle-triggered work the start had deferred is now due, so this emits
   * `start_abandoned` (deliberately not a `"change"` event: those are relayed
   * to browsers, and this is a daemon-internal signal).
   */
  notifyStartAbandoned(chatId: string): void {
    this.emit("start_abandoned", chatId);
  }

  // ── Yielding starts ─────────────────────────────────────────────────
  //
  // A held-message delivery starts a turn because the chat went idle; a user
  // sending to the chat starts one because they asked to. When the two
  // overlap, the user's wins: whichever reached `sendMessage`'s
  // stop-and-register second would otherwise stop the other's run, so a
  // slow held start could abort the turn the user had just sent.
  //
  // A held delivery registers a {@link StartYield} for its whole start; any
  // other start on the chat preempts it ({@link preemptYieldingStarts}).
  // The held start checks the flag (synchronously) before it writes the
  // chat's settings and again right before it stops the chat's run, and
  // backs off with {@link StartPreemptedError} if it is set.

  private _yielding = new Map<string, Set<StartYield>>();

  /** Register a start that yields to any other start on `chatId` until {@link removeYieldingStart}. */
  addYieldingStart(chatId: string, start: StartYield): void {
    let starts = this._yielding.get(chatId);
    if (!starts) {
      starts = new Set();
      this._yielding.set(chatId, starts);
    }
    starts.add(start);
  }

  removeYieldingStart(chatId: string, start: StartYield): void {
    const starts = this._yielding.get(chatId);
    if (!starts) return;
    starts.delete(start);
    if (starts.size === 0) this._yielding.delete(chatId);
  }

  /** A start that does not yield is on its way on `chatId`: every yielding start there backs off. */
  preemptYieldingStarts(chatId: string): void {
    for (const start of this._yielding.get(chatId) ?? []) start.preempted = true;
  }
}

/** A start that gives way to any other start on its chat (a held-message delivery). Sticky once set. */
export interface StartYield {
  preempted: boolean;
}

/** Thrown by a yielding start that another start preempted before it stopped the chat's run. */
export class StartPreemptedError extends Error {
  constructor(chatId: string) {
    super(`Another turn is starting on chat ${chatId}; this one gave way to it`);
    this.name = "StartPreemptedError";
  }
}

/** Singleton session registry instance */
export const sessionRegistry = new SessionRegistry();
