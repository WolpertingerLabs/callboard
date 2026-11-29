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
export const autoSkipReasons = new Map<string, "too_old" | "already_auto_continued">();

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
}
