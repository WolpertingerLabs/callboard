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
  autoContinueSkippedReason?: "too_old" | "already_auto_continued";
}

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

export type InterruptedSkipReason = "not_interrupted" | "not_found" | "running" | "already_continuing";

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
