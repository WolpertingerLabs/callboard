/**
 * Words for the codes the interrupted-runs endpoints send back. Both fall
 * back to the code itself, so a reason a newer daemon adds still says
 * something specific instead of nothing.
 */
import type { InterruptedSkipReason } from "shared/types/interruptedRuns.js";

const SKIP_REASON_TEXT: Record<InterruptedSkipReason, string> = {
  not_interrupted: "no longer cut off",
  not_found: "chat not found",
  running: "already running",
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

/** Said for `mayStillBeRunning`: Callboard couldn't check that the cut-off run's process is gone. */
export const MAY_STILL_BE_RUNNING_TEXT = "May still be running from before the restart — check before continuing.";
