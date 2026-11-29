/**
 * The prompts that pick a cut-off run back up.
 *
 * Both are ordinary user messages — every harness accepts one, and the model
 * needs it in its context — and the transcript recognises them by their text
 * to render a compact "Continued" divider instead of a bubble. No wire field
 * is involved in that, so an older bundle just shows the prompt as the user
 * message it is.
 *
 * Shared because the daemon sends them too: the restart recovery
 * (`backend/src/services/interrupted-runs.ts`) continues chats on the user's
 * behalf, and the transcript must recognise what it sent.
 */
import { withoutRideAlongBlock } from "./rideAlong.js";

/**
 * Sent by the Continue button. Says outright that the stop was not a request
 * to stop — otherwise the model tends to treat the interruption as the user's
 * answer and ask what to do next — and covers the tool call the stop cut off,
 * whose result is an "interrupted" error rather than its output.
 *
 * Never reword this in place: transcripts recognise it by exact text (see
 * `isContinuePrompt` in `frontend/src/utils/continueAfterInterrupt.ts`). Add
 * the new wording to {@link CONTINUE_PROMPTS} and keep the old one there.
 */
export const CONTINUE_PROMPT =
  "Your previous turn was interrupted, but that was not a request to stop. Resume the task you were working on from exactly where you left off. If a tool call was cut off before it finished, run it again.";

/** Every wording {@link CONTINUE_PROMPT} has had, so older transcripts still render compactly. */
export const CONTINUE_PROMPTS: ReadonlySet<string> = new Set([CONTINUE_PROMPT]);

/**
 * The fixed first line of every restart briefing ({@link buildRestartContinuePrompt}).
 * The rest of a briefing varies with the chats it lists, so this line is what
 * {@link isRestartContinuePrompt} recognises. Never reword it in place.
 */
export const RESTART_CONTINUE_HEAD = "Callboard restarted while your previous turn was running, which cut it off. That was not a request to stop.";

/** A chat a restart briefing names. */
export interface RestartBriefingChat {
  chatId: string;
  title: string | null;
}

function listChats(chats: RestartBriefingChat[]): string {
  return chats.map((c) => (c.title ? `- "${c.title}" (${c.chatId})` : `- ${c.chatId}`)).join("\n");
}

/**
 * The prompt that continues a cut-off chat whose relatives (the chats it
 * started or messaged) were cut off by the same restart. It tells the model
 * which of them have been resumed — so it neither starts them again nor
 * stops waiting on them — and which have not. Empty sections are omitted; with
 * all three empty it is the head and the resume line alone.
 */
export function buildRestartContinuePrompt({
  resumed,
  pending,
  dismissed,
}: {
  resumed: RestartBriefingChat[];
  pending: RestartBriefingChat[];
  dismissed: RestartBriefingChat[];
}): string {
  const parts = [
    RESTART_CONTINUE_HEAD,
    "Resume the task from where you left off. If a tool call was cut off, run it again — except any that started or messaged the chats below.",
  ];
  if (resumed.length) {
    parts.push(
      `These chats you were working with were cut off by the same restart and have been resumed:\n${listChats(resumed)}\n` +
        "Do not start or message them again. If you were waiting on them, keep waiting: onComplete callbacks you registered still stand; otherwise check with get_session_status and the `wait` tool.",
    );
  }
  if (pending.length) parts.push(`Also cut off, not resumed yet (the user may resume them):\n${listChats(pending)}`);
  if (dismissed.length) {
    parts.push(`Cut off and not resumed (dismissed by the user):\n${listChats(dismissed)}\nThey will not finish; decide whether you still need their work.`);
  }
  return parts.join("\n\n");
}

/** True when `text` (a user message's content) is a restart briefing, ride-along notices aside. */
export function isRestartContinuePrompt(text: string): boolean {
  return withoutRideAlongBlock(text).trimStart().startsWith(RESTART_CONTINUE_HEAD);
}
