/**
 * Words for the codes the interrupted-runs endpoints send back. Both fall
 * back to the code itself, so a reason a newer daemon adds still says
 * something specific instead of nothing.
 */
import type { InterruptedSkipReason } from "shared/types/interruptedRuns.js";

const SKIP_REASON_TEXT: Record<InterruptedSkipReason, string> = {
  not_interrupted: "no longer cut off",
  not_found: "chat not found",
  // Also what the daemon says just after a boot while the CLI watcher still
  // sees the cut-off run's transcript being written — so not "already
  // running", which reads as if Callboard had started it.
  running: "it is running right now, or its transcript is still being written — try again shortly",
  already_continuing: "already being continued",
  previous_run_alive: "the previous run is still shutting down — try again in a few seconds",
};

const words = (code: string) => code.replace(/_/g, " ");

/** Why Continue or Dismiss skipped a chat (`skipped[].reason`). */
export function skipReasonText(reason: string): string {
  return SKIP_REASON_TEXT[reason as InterruptedSkipReason] ?? words(reason);
}

const AUTO_SKIP_TEXT: Record<string, string> = {
  too_old: "cut off too long ago",
  already_auto_continued: "it was already resumed once after a restart",
  auto_continue_refused: "it was tried but refused; you can continue it yourself",
  previous_run_alive: "the previous run was still shutting down",
  may_still_be_running: "it may still be running from before the restart",
};

/** Why the startup auto-continue passed a chat over (`autoContinueSkippedReason`). */
export function autoSkipReasonText(reason: string): string {
  return `Not resumed automatically: ${AUTO_SKIP_TEXT[reason] ?? words(reason)}`;
}

/** Said for `previous_run_alive`, wherever it comes from: transient, not a failure. */
export const PREVIOUS_RUN_ALIVE_TEXT = "The previous run is still shutting down — try again in a few seconds.";

/**
 * Said when the previous run's process won't go away: it survived stopping or
 * couldn't be checked (`previousRunSurvived`), or re-reading gave up waiting for it
 * ({@link OLD_PROCESS_MAX_READS}). Retrying won't help this boot.
 */
export const PREVIOUS_RUN_STUCK_TEXT =
  "The previous run's process may still be running (it hasn't stopped, or couldn't be checked). Dismiss this chat, or restart Callboard once it's gone.";

/** How often a client re-reads the list while an old process is being stopped… */
export const OLD_PROCESS_READ_MS = 2_000;
/** …and how many times (30 s) before it stops and says {@link PREVIOUS_RUN_STUCK_TEXT}. */
export const OLD_PROCESS_MAX_READS = 15;

/** Said for `mayStillBeRunning`: Callboard couldn't check that the cut-off run's process is gone. */
export const MAY_STILL_BE_RUNNING_TEXT = "May still be running from before the restart — check before continuing.";

/** When a Review list showing `mayStillBeRunning` reads once more: past the CLI watcher's ~30 s after boot. */
export const MAY_STILL_BE_RUNNING_REREAD_MS = 30_000;
