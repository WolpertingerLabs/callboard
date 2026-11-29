/**
 * The in-memory half of interrupted-run recovery (`interrupted-runs.ts`): which
 * chats are flagged right now, and how each chat the boot found cut off has
 * been resolved since.
 *
 * Its own module, importing nothing but the registry, because the two hot
 * readers sit below `claude.ts` in the import graph: the run-marker listener
 * (`run-markers.ts`, installed from `claude.ts`) clears a flag as the chat's
 * next run registers, and completion delivery (`session-completion-handler.ts`)
 * holds a flagged parent's callbacks. `interrupted-runs.ts` reaches
 * `chat-turn.ts` → `claude.ts`, so either importing it would close a cycle.
 *
 * Flags are only *created* at boot, so the sets here are the truth for the
 * life of the process; the record's `interruptedByRestartAt` is what carries a
 * flag nobody resolved into the next boot.
 */
import type { AutoContinueSkipReason } from "shared/types/index.js";
import { sessionRegistry } from "./session-registry.js";

export type InterruptedResolution = "pending" | "continued" | "dismissed";

export interface BootInterruptedEntry {
  chatId: string;
  title: string | null;
  /**
   * Chats that would want to hear about this one: its lineage ancestors,
   * nearest first, then any chat holding a completion callback on it.
   */
  relatedParents: string[];
  resolution: InterruptedResolution;
}

/** Flagged chats: cut off by a restart, not yet continued or dismissed. */
export const flagged = new Set<string>();
/** Every chat this boot found cut off, flagged or since resolved — what a parent's briefing is built from. */
export const bootInterrupted = new Map<string, BootInterruptedEntry>();
/** Chats queued or starting in a Continue batch. */
export const continuing = new Set<string>();
/** The last refusal or failure of each chat's Continue. */
export const continueErrors = new Map<string, string>();
/** Why the startup auto-continue passed a chat over. */
export const autoSkipReasons = new Map<string, AutoContinueSkipReason>();
/**
 * Chats whose previous run's provider process (from the daemon before this
 * one) is still alive and being stopped (provider-process.ts). Nothing may
 * resume them until it is gone: the old process would keep running the same
 * work, and writing to the same transcript, alongside the new run.
 */
export const orphanedRuns = new Set<string>();
/**
 * Cut-off chats for which an outliving process could not be ruled out: no
 * process record (pi, no `/proc`, a run recorded before this existed) and the
 * previous daemon did not exit cleanly. Auto-continue skips them; the Review
 * list warns.
 */
export const uncertainRuns = new Set<string>();

/**
 * Chats whose previous-daemon process survived even SIGKILL (uninterruptible
 * sleep), or couldn't be checked (a /proc read that never answered):
 * unresumable for the rest of this boot. The flag can still be
 * dismissed, and the next boot checks afresh.
 */
export const survivedOrphans = new Set<string>();

/**
 * The sweep's kill of each chat's previous-daemon process, keyed by chat id
 * and by session id. Resolves when it is over, however it ended.
 */
export const orphanKillPromises = new Map<string, Promise<void>>();

/**
 * Resolves once the previous daemon's process for `chatId` (chat or session
 * id) has been stopped — at once when there is none. For the job runner, which
 * harvests and retries step chats the sweep leaves to it: it must not read a
 * transcript the old CLI is still writing.
 */
export function waitForOrphanKill(chatId: string): Promise<void> {
  return orphanKillPromises.get(chatId) ?? Promise.resolve();
}

/** The refusal for a chat whose previous run is still alive. */
export function previousRunAliveMessage(chatId: string): string {
  return survivedOrphans.has(chatId)
    ? `A process from the run Callboard was doing in chat ${chatId} before it restarted is still running or couldn't be checked, so the chat can't be resumed safely this boot. Dismiss it, or restart Callboard once that process is gone.`
    : `The run Callboard was doing in chat ${chatId} before it restarted is still being stopped. Try again in a few seconds.`;
}

/** Thrown when something tries to resume a chat whose previous run is still being stopped. */
export class PreviousRunAliveError extends Error {
  constructor(chatId: string) {
    super(previousRunAliveMessage(chatId));
    this.name = "PreviousRunAliveError";
  }
}

/** Throws {@link PreviousRunAliveError} while `chatId`'s previous-daemon process is alive. Every send path calls it (`sendMessage`). */
export function assertNoOrphanedRun(chatId: string): void {
  if (orphanedRuns.has(chatId)) throw new PreviousRunAliveError(chatId);
}

/** How many chats are waiting on the user's Continue or Dismiss. */
export function interruptedCount(): number {
  return flagged.size;
}

/**
 * True while `chatId` is flagged: completion callbacks and notices for it wait
 * for the user's decision rather than resuming it behind their back.
 */
export function isAwaitingRestartDecision(chatId: string): boolean {
  return flagged.has(chatId);
}

/**
 * A run registered on `chatId`: whatever started it (the user's send, a
 * single-chat Continue, a batch Continue), the chat is no longer waiting on a
 * decision. Bumps the session version so the poll re-sends the count.
 */
export function noteRunStarted(chatId: string): void {
  if (!flagged.delete(chatId)) return;
  const entry = bootInterrupted.get(chatId);
  if (entry) entry.resolution = "continued";
  continueErrors.delete(chatId);
  autoSkipReasons.delete(chatId);
  sessionRegistry.bumpVersion();
}

/** A flag cleared without a run: Dismiss, or a record that disappeared. */
export function noteResolved(chatId: string, resolution: Exclude<InterruptedResolution, "pending">): boolean {
  const had = flagged.delete(chatId);
  const entry = bootInterrupted.get(chatId);
  if (entry) entry.resolution = resolution;
  continueErrors.delete(chatId);
  autoSkipReasons.delete(chatId);
  return had;
}

/** Tests only. */
export function resetInterruptedStateForTesting(): void {
  flagged.clear();
  bootInterrupted.clear();
  continuing.clear();
  continueErrors.clear();
  autoSkipReasons.clear();
  orphanedRuns.clear();
  uncertainRuns.clear();
  survivedOrphans.clear();
  orphanKillPromises.clear();
}
