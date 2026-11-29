/**
 * Run markers — leave a trace on disk for every web run while it is going.
 *
 * Run state lives in memory (`session-registry.ts`), so a process that dies
 * mid-run (a `callboard restart`, a crash, a power loss) takes with it any
 * record that the run was going. This listener writes `Chat.runStartedAt` as a
 * web run registers and removes it as the run unregisters; a marker still
 * there at boot is a run the previous process never finished, which
 * `interrupted-runs.ts` flags for the user.
 *
 * On the registry seam rather than inline in `claude.ts` — the same pattern as
 * the git trail (`git-trail.ts`) — so it mirrors the registry exactly, and can
 * never disagree with the green "running" dot:
 *
 *  - completion, error, abort: the run's `finally` unregisters → stopped;
 *  - user Stop, supersede: `stopSession` unregisters → stopped;
 *  - replacement (`register` over a live entry): stopped, then started;
 *  - a new chat's `migrate(new-… → id)`: stopped(`new-…`) is skipped (there
 *    is no record under a temp id, and looking one up costs `getChat`'s full
 *    directory scan), then started(id) fires after the record exists;
 *  - the stale `finally` of a superseded run doesn't unregister, so it emits
 *    nothing and cannot clear the replacement's marker;
 *  - `cli` sessions are filtered out: Callboard doesn't own those runs.
 *
 * Writes are synchronous, unlike the git trail's `setImmediate`: a crash
 * right after `register` must still leave the marker on disk. Every write is
 * caught — a registry emit runs inside `sendMessage` and must never throw.
 */
import { sessionRegistry, type SessionEvent } from "./session-registry.js";
import { chatFileService, type Chat } from "./chat-file-service.js";
import { noteRunStarted } from "./interrupted-runs-state.js";
import type { ProviderProcessRecord } from "./provider-process.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("run-markers");

let initialized = false;
let frozen = false;

/**
 * The session id (record filename) of each running chat, as resolved when its
 * run registered — so the stop's write reads the record directly instead of
 * `getChat`'s scan of every record, for a chat whose id is not its session id.
 */
const sessionOf = new Map<string, string>();

/**
 * Chats whose run registered in THIS process. The boot sweep treats any other
 * marker as the previous process's, whatever its timestamp says — a clock
 * stepped back across the restart must not hide a cut-off run.
 */
const startedHere = new Set<string>();

/** True when a run for `chatId` registered in this process (chat id or session id). */
export function runStartedInThisProcess(chat: Pick<Chat, "id" | "session_id">): boolean {
  return startedHere.has(chat.id) || startedHere.has(chat.session_id);
}

function onChange(event: SessionEvent): void {
  if (event.type !== "web" || event.chatId.startsWith("new-")) return;
  if (event.event === "session_started") {
    startedHere.add(event.chatId);
    let chat: Chat | null = null;
    try {
      chat = chatFileService.setRunState(event.chatId, { set: { runStartedAt: new Date().toISOString() }, clear: ["interruptedByRestartAt", "runProcess"] });
    } catch (err) {
      warn(event, err);
    }
    if (chat) {
      startedHere.add(chat.id);
      sessionOf.set(event.chatId, chat.session_id);
    }
    // In memory, so even a failed write clears the flag: the chat IS running.
    // The registry may key a run by its session id; flags key by chat id.
    noteRunStarted(chat?.id ?? event.chatId);
  } else if (event.event === "session_stopped") {
    const sessionId = sessionOf.get(event.chatId);
    sessionOf.delete(event.chatId);
    if (frozen) return;
    try {
      chatFileService.setRunState(event.chatId, { clear: ["runStartedAt", "restartAutoContinues", "runProcess"] }, sessionId);
    } catch (err) {
      warn(event, err);
    }
  }
}

function warn(event: SessionEvent, err: unknown): void {
  log.warn(`Recording the run marker of ${event.chatId} (${event.event}) failed: ${err instanceof Error ? err.message : err}`);
}

/**
 * Record the provider subprocess a run spawned (`Chat.runProcess`), so the
 * next boot can stop it if the daemon dies first (provider-process.ts).
 * `getId` is the run's tracking id, read live: a new chat's is a temp `new-…`
 * id until its record exists, so this waits (bounded) for the real one.
 * Dropped when the run is no longer `isCurrent` — a record must never
 * outlive its run.
 */
export function recordRunProcess(getId: () => string, proc: ProviderProcessRecord, isCurrent: () => boolean, deadline = Date.now() + 60_000): void {
  if (!isCurrent()) return;
  const id = getId();
  if (id.startsWith("new-")) {
    if (Date.now() < deadline) setTimeout(() => recordRunProcess(getId, proc, isCurrent, deadline), 250).unref?.();
    return;
  }
  try {
    chatFileService.setRunState(id, { set: { runProcess: proc } }, sessionOf.get(id));
  } catch (err) {
    log.warn(`Recording the provider process of ${id} failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** Install the listener. Idempotent. */
export function initRunMarkerRecorder(): void {
  if (initialized) return;
  initialized = true;
  sessionRegistry.on("change", onChange);
}

/**
 * The daemon is shutting down: from here on a run that stops keeps its
 * marker. A shutdown signal can reach the provider subprocesses too (Ctrl-C
 * in a terminal signals the whole process group; a service manager may signal
 * the whole cgroup), and a run whose subprocess dies unwinds through its
 * `finally` — which would clear the marker of a run the shutdown cut off. The
 * cost: a run that finishes on its own inside the shutdown window is flagged
 * as well.
 */
export function freezeRunMarkers(): void {
  frozen = true;
}

/**
 * True once shutdown has frozen the markers. Completion delivery checks it: a
 * child whose run stops now was cut off by the shutdown, not finished, and its
 * callback must stay `waiting` for the next boot to settle (as a flagged child).
 */
export function isShuttingDown(): boolean {
  return frozen;
}

/** Tests only: forget which runs registered here, keeping the listener installed. */
export function forgetRunsForTesting(): void {
  sessionOf.clear();
  startedHere.clear();
}

/** Tests only. */
export function resetRunMarkersForTesting(): void {
  sessionRegistry.off("change", onChange);
  initialized = false;
  frozen = false;
  sessionOf.clear();
  startedHere.clear();
}
