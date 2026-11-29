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
import { createLogger } from "../utils/logger.js";

const log = createLogger("run-markers");

let initialized = false;
let frozen = false;

function onChange(event: SessionEvent): void {
  if (event.type !== "web" || event.chatId.startsWith("new-")) return;
  if (event.event === "session_started") {
    let chat: Chat | null = null;
    try {
      chat = chatFileService.setRunState(event.chatId, { set: { runStartedAt: new Date().toISOString() }, clear: ["interruptedByRestartAt"] });
    } catch (err) {
      warn(event, err);
    }
    // In memory, so even a failed write clears the flag: the chat IS running.
    // The registry may key a run by its session id; flags key by chat id.
    noteRunStarted(chat?.id ?? event.chatId);
  } else if (event.event === "session_stopped" && !frozen) {
    try {
      chatFileService.setRunState(event.chatId, { clear: ["runStartedAt", "restartAutoContinues"] });
    } catch (err) {
      warn(event, err);
    }
  }
}

function warn(event: SessionEvent, err: unknown): void {
  log.warn(`Recording the run marker of ${event.chatId} (${event.event}) failed: ${err instanceof Error ? err.message : err}`);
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

/** Tests only. */
export function resetRunMarkersForTesting(): void {
  sessionRegistry.off("change", onChange);
  initialized = false;
  frozen = false;
}
