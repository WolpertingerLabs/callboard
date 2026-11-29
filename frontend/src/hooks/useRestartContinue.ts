import { useCallback, useEffect, useRef, useState } from "react";
import { continueInterruptedChats, getInterruptedChats } from "../api";
import { errorMessage } from "../utils/errorMessage";
import { skipReasonText } from "../utils/interruptedRuns";

/** How often the Review list is re-read while an accepted Continue has not started yet. */
export const RESTART_CONTINUE_WATCH_MS = 2_000;

export type RestartContinueState =
  /** Nothing in flight: the button is clickable. */
  | { phase: "idle" }
  /** The request is out. */
  | { phase: "requesting" }
  /** The daemon accepted it; the run has not registered yet. */
  | { phase: "pending" }
  /** What the last attempt came to, shown beside the button. */
  | { phase: "note"; text: string; error: boolean };

const IDLE: RestartContinueState = { phase: "idle" };

/**
 * The single-chat Continue for a chat a Callboard restart cut off.
 *
 * It goes through the same endpoint as the Review list
 * (`POST /api/chats/interrupted/continue` with this one id), so the daemon
 * chooses the prompt (the restart briefing or the plain one), applies every
 * refusal the batch applies, and knows when the chat is already queued. The
 * page never sends a prompt of its own here: the run the daemon starts is
 * picked up like any other run started elsewhere, through the session poll
 * (`useIsSessionActive` → the page's stream connect).
 *
 * After a 202 the start happens in the background and can still be refused
 * (branch drift, a retired harness). So while the run has not registered the
 * hook re-reads the list: the chat leaving the list means it was resolved,
 * and a `continueError` without `continuing` means it was refused.
 */
export function useRestartContinue({
  chatId,
  sessionActive,
  refreshChat,
}: {
  chatId: string | undefined;
  /** The chat has a live run (the session poll). */
  sessionActive: boolean;
  /** Re-read the chat record, so a stale `interruptedByRestartAt` stops offering the button. */
  refreshChat: () => void;
}) {
  const [state, setState] = useState<{ forId: string | undefined; value: RestartContinueState }>({ forId: chatId, value: IDLE });
  const current = state.forId === chatId ? state.value : IDLE;
  const chatIdRef = useRef(chatId);
  const refreshRef = useRef(refreshChat);
  useEffect(() => {
    chatIdRef.current = chatId;
    refreshRef.current = refreshChat;
  });

  const set = useCallback((forId: string | undefined, value: RestartContinueState) => {
    // A reply for a chat the page has left is not this chat's state.
    if (chatIdRef.current === forId) setState({ forId, value });
  }, []);

  const start = useCallback(async () => {
    const forId = chatIdRef.current;
    if (!forId) return;
    set(forId, { phase: "requesting" });
    try {
      const res = await continueInterruptedChats([forId]);
      const reason = res.accepted.includes(forId) ? null : (res.skipped.find((s) => s.chatId === forId)?.reason ?? "not_interrupted");
      // Accepted, or someone else's Continue is already starting it: either
      // way, wait for that run (see the watch below).
      if (reason === null || reason === "already_continuing") {
        set(forId, { phase: "pending" });
        return;
      }
      if (reason === "not_interrupted" || reason === "not_found") refreshRef.current();
      set(forId, { phase: "note", text: `Not continued: ${skipReasonText(reason)}`, error: false });
    } catch (err) {
      set(forId, { phase: "note", text: errorMessage(err, "Failed to continue"), error: true });
    }
  }, [set]);

  const pending = current.phase === "pending";
  const busy = pending || current.phase === "requesting";

  // The run registered: the page attaches to it, and the button goes with the flag.
  useEffect(() => {
    if (busy && sessionActive) set(chatId, IDLE);
  }, [busy, sessionActive, chatId, set]);

  // Accepted but not running yet: find out whether it started, was resolved, or was refused.
  useEffect(() => {
    if (!pending || sessionActive || !chatId) return;
    let stopped = false;
    const check = async () => {
      try {
        const list = await getInterruptedChats();
        if (stopped) return;
        const item = list.groups.flatMap((g) => g.chats).find((c) => c.chatId === chatId);
        if (!item) {
          // Started and already done, or resolved elsewhere: the record says which.
          refreshRef.current();
          set(chatId, IDLE);
        } else if (!item.continuing) {
          set(chatId, item.continueError ? { phase: "note", text: `Couldn’t continue: ${item.continueError}`, error: true } : IDLE);
        }
      } catch {
        // Try again on the next tick; the request already went through.
      }
    };
    const timer = setInterval(() => void check(), RESTART_CONTINUE_WATCH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [pending, sessionActive, chatId, set]);

  return { state: current, busy, start };
}
