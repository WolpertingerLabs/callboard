/**
 * The Continue button shown under a transcript whose last run the user
 * stopped: when it is offered, and the prompt that picks the work back up.
 *
 * The prompt is an ordinary user message — every harness accepts one, and the
 * model needs it in its context — and the transcript recognises it by its
 * exact text to render a compact "Continued" divider instead of a bubble. No
 * wire field is involved in that, so an older bundle just shows the prompt as
 * the user message it is.
 */
import type { ParsedMessage } from "../api";
import { withoutRideAlongBlock } from "shared/types/rideAlong.js";

// The prompt text lives in shared (the daemon's restart recovery sends it too);
// re-exported so the page and its tests keep importing it from here.
export { CONTINUE_PROMPT } from "shared/types/continuePrompt.js";
import { CONTINUE_PROMPTS, RESTART_CONTINUE_HEAD, buildRestartContinuePrompt, type RestartBriefingChat } from "shared/types/continuePrompt.js";
import type { Chat } from "shared/types/index.js";

type PromptCandidate = Pick<ParsedMessage, "role" | "type" | "content" | "imageIds">;

/** A plain text user message with no images: the only shape a Continue prompt is ever sent in. */
function isPlainUserText(message: PromptCandidate): boolean {
  return message.role === "user" && message.type === "text" && !message.imageIds?.length;
}

/**
 * True when a user message is a Continue prompt (ride-along notices aside):
 * the Continue button's {@link CONTINUE_PROMPT}, or a restart briefing the
 * daemon sent a chat whose relatives were cut off too.
 */
export function isContinuePrompt(message: PromptCandidate): boolean {
  if (!isPlainUserText(message)) return false;
  const content = message.content ?? "";
  return CONTINUE_PROMPTS.has(withoutRideAlongBlock(content).trim()) || parseRestartBriefing(content) !== null;
}

/** True when a user message is exactly a restart briefing — the "Continued after Callboard restarted" divider. */
export function isRestartContinueMessage(message: PromptCandidate): boolean {
  return isPlainUserText(message) && parseRestartBriefing(message.content ?? "") !== null;
}

/** The chats a restart briefing names, by section, as their titles (or ids when untitled). */
export interface RestartBriefingSummary {
  resumed: string[];
  pending: string[];
  dismissed: string[];
}

type BriefingLists = Record<keyof RestartBriefingSummary, RestartBriefingChat[]>;

/**
 * Read a restart briefing back into the chats it lists, or null when `text`
 * (ride-along notices aside) is not exactly one.
 *
 * "Exactly" is checked by rebuilding: the lists read out of the sections are
 * fed back through the daemon's own `buildRestartContinuePrompt`, and the
 * result must equal the text. So a briefing with anything else in it — a
 * user's words merged into the same turn, a wording this bundle doesn't know
 * — is not hidden behind the divider; it renders as the message it is.
 */
export function parseRestartBriefing(text: string): BriefingLists | null {
  const body = withoutRideAlongBlock(text).trim();
  if (!body.startsWith(RESTART_CONTINUE_HEAD)) return null;
  const lists: BriefingLists = { resumed: [], pending: [], dismissed: [] };
  for (const section of body.split(/\n\n+/)) {
    const key = section.startsWith("These chats you were working with")
      ? "resumed"
      : section.startsWith("Also cut off, not resumed yet")
        ? "pending"
        : section.startsWith("Cut off and not resumed")
          ? "dismissed"
          : null;
    if (!key) continue;
    for (const line of section.split("\n")) {
      if (!line.startsWith("- ")) continue;
      const item = line.slice(2);
      // `- "Title" (id)` or `- id`; an id never holds parentheses.
      const titled = /^"(.*)" \(([^()]*)\)$/.exec(item);
      lists[key].push(titled ? { chatId: titled[2], title: titled[1] } : { chatId: item, title: null });
    }
  }
  return buildRestartContinuePrompt(lists) === body ? lists : null;
}

/** The chats a restart briefing names, for the divider's small print; empty lists for anything that isn't one. */
export function summarizeRestartBriefing(text: string): RestartBriefingSummary {
  const lists = parseRestartBriefing(text);
  const names = (chats: RestartBriefingChat[] = []) => chats.map((c) => c.title ?? c.chatId);
  return { resumed: names(lists?.resumed), pending: names(lists?.pending), dismissed: names(lists?.dismissed) };
}

/**
 * Whether a Callboard restart, crash or power loss cut the chat's last run
 * off, so there is work to Continue. The record's flag alone: the daemon
 * clears it authoritatively when the chat's next run registers (whoever
 * starts it), and its cut-off time is only an estimate — it can be earlier
 * than the cut-off run's own prompt — so no transcript timestamp is compared.
 */
export function endsWithRestartCutoff(chat: Pick<Chat, "interruptedByRestartAt"> | null | undefined): boolean {
  return !!chat?.interruptedByRestartAt;
}

// The page's notice for a run that ended aborted. Appended whenever the run's
// terminal event reports `aborted`, or the page settles a stop locally.
export const INTERRUPTED_MESSAGE = "Session was interrupted.";

/**
 * The page's local notice row for a run that ended aborted. Never persisted:
 * every tab watching the chat appends it after the refetched transcript, for
 * any abort — a user's Stop, but also a job cancel, a superseded job attempt,
 * a workspace teardown, a held message's Send now, or a newer message from
 * another tab or MCP. So it says nothing about who stopped the run, and the
 * Continue button does not read it (see {@link endsWithUserStop}). It carries
 * the parsers' `interrupted` subtype and renders as the same plain divider.
 */
export const INTERRUPTED_NOTICE: ParsedMessage = { role: "system", type: "system", subtype: "interrupted", content: INTERRUPTED_MESSAGE };

/**
 * Whether the user stopped the chat's last run, so there is work to Continue.
 *
 * Driven by `stoppedByUserAt` on the chat record alone. The daemon's Stop
 * route sets it — only when a human's Stop cancelled a live run — and the
 * chat's next run clears it, so it survives a reload, which no harness's
 * session log does for Callboard's own Stop. A user prompt timestamped after
 * it means a later turn happened whose clearing this page has not seen yet.
 *
 * The live case needs nothing else: the Stop route writes the flag in the
 * same tick as it aborts the run, before the run's terminal event can be
 * emitted, and every path that ends a run on the page (the terminal event's
 * refetch, the stop controller's settle and delayed resync) refetches the
 * chat record after that.
 *
 * What deliberately does not count:
 * - the page's {@link INTERRUPTED_NOTICE}, which every abort appends — a
 *   job cancel would otherwise offer to resume the cancelled step;
 * - the parsers' persisted `interrupted` markers: the Claude Code CLI writes
 *   "[Request interrupted by user for tool use]" when a permission is
 *   denied, and "that was not a request to stop… run it again" would undo
 *   the denial.
 */
export function endsWithUserStop(messages: readonly ParsedMessage[], stoppedByUserAt: string | undefined): boolean {
  if (!stoppedByUserAt) return false;
  const stoppedAt = Date.parse(stoppedByUserAt);
  if (Number.isNaN(stoppedAt)) return false;
  return !messages.some((m) => m.role === "user" && m.type === "text" && !!m.timestamp && Date.parse(m.timestamp) > stoppedAt);
}
