/**
 * Chats whose run a Callboard restart, crash or power loss cut off — the
 * Review list behind `GET /api/chats/interrupted`, and the answers to its
 * Continue and Dismiss actions.
 *
 * A chat is listed while `Chat.interruptedByRestartAt` is set: from the boot
 * that found its run left registered by the previous process until its next
 * run registers or the user dismisses it.
 */

/** One cut-off chat in the Review list. */
export interface InterruptedChatItem {
  chatId: string;
  title: string | null;
  /** Estimated cut-off time — `Chat.interruptedByRestartAt`. */
  interruptedAt: string;
  /** The nearest ancestor that is also cut off, when there is one. */
  parentChatId?: string;
  /** How many cut-off ancestors are above this chat (0 for the top of a group). */
  depth: number;
  /** The last tool call in the current session with no result — what the run was doing when it died. */
  lastToolName?: string;
  lastToolAt?: string;
  provider?: string;
  folder: string;
  displayFolder?: string;
  /** Opaque — never parse it back into a path. */
  workspaceId?: string;
  /** True when relatives of this chat were cut off too: Continue sends it the restart briefing instead of `CONTINUE_PROMPT`. */
  hasInterruptedDescendants: boolean;
  /** The exact text Continue would send this chat now. */
  continuePrompt: string;
  /** Queued or starting in a Continue batch. */
  continuing?: boolean;
  /** Why the last Continue of this chat was refused or failed. In memory only: gone after a restart. */
  continueError?: string;
  /** Why the startup auto-continue passed this chat over, when it was on. Informational. */
  autoContinueSkippedReason?: AutoContinueSkipReason;
  /**
   * The previous daemon's provider process for this chat is still running and
   * is being stopped. Continue refuses the chat (`previous_run_alive`) until
   * it is gone, so the work can't run twice.
   */
  previousRunAlive?: boolean;
  /**
   * Set with {@link previousRunAlive} when stopping that process failed (it
   * survived SIGKILL, or its liveness couldn't be checked): it stays alive for
   * the rest of this boot, so retrying won't help. Dismiss the chat, or restart
   * Callboard once the process is gone. Absent while it is still being stopped.
   */
  previousRunSurvived?: true;
  /**
   * Whether the previous run's process might still be running could not be
   * checked (no process record: pi, a platform without `/proc`, or a run from
   * before this was recorded), and the previous daemon did not shut down
   * cleanly or the transcript has been written since this boot. Also set
   * while the CLI watcher reports the chat's transcript active (a stopped
   * CLI's last writes, typically for ~30 s after boot), when Continue skips
   * the chat as `running`. Continue is otherwise allowed, but the client should
   * warn that the cut-off work may still be going. Auto-continue skips such a
   * chat.
   */
  mayStillBeRunning?: boolean;
}

/**
 * Why the startup auto-continue passed a chat over:
 *  - `too_old`: cut off longer ago than the configured window;
 *  - `already_auto_continued`: this run was already auto-continued once;
 *  - `auto_continue_refused`: the auto-continue was attempted but refused (branch drift, a lock) — its one try is not spent;
 *  - `previous_run_alive`: the previous daemon's process for it was still running;
 *  - `may_still_be_running`: that could not be ruled out (see `mayStillBeRunning`).
 */
export type AutoContinueSkipReason = "too_old" | "already_auto_continued" | "auto_continue_refused" | "previous_run_alive" | "may_still_be_running";

/** Cut-off chats of one lineage tree, grouped under its root. */
export interface InterruptedRunGroup {
  rootChatId: string;
  rootTitle: string | null;
  chats: InterruptedChatItem[];
}

export interface InterruptedRunsResponse {
  groups: InterruptedRunGroup[];
  total: number;
}

/** `previous_run_alive`: the previous daemon's provider process for the chat is still being stopped — retry in a few seconds. */
export type InterruptedSkipReason = "not_interrupted" | "not_found" | "running" | "already_continuing" | "previous_run_alive";

/** `POST /api/chats/interrupted/continue` (202): the starts run in the background. */
export interface ContinueInterruptedResponse {
  accepted: string[];
  skipped: { chatId: string; reason: InterruptedSkipReason }[];
}

/** `POST /api/chats/interrupted/dismiss`. */
export interface DismissInterruptedResponse {
  dismissed: string[];
  skipped: { chatId: string; reason: InterruptedSkipReason }[];
  /** Completion callbacks that were waiting on a dismissed chat and are now due to their parents. */
  settledCallbacks: number;
}
