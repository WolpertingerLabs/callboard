import { useCallback, useEffect, useRef, useState } from "react";
import { continueInterruptedChats, getInterruptedChats } from "../api";
import { errorMessage } from "../utils/errorMessage";
import { PREVIOUS_RUN_ALIVE_TEXT, skipReasonText } from "../utils/interruptedRuns";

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
  flagged,
  sessionActive,
  refreshChat,
}: {
  chatId: string | undefined;
  /** The record says a restart cut the chat off (`interruptedByRestartAt`): read its Review item for the warnings. */
  flagged: boolean;
  /** The chat has a live run (the session poll). */
  sessionActive: boolean;
  /**
   * Re-read the chat record and its transcript: a stale `interruptedByRestartAt`
   * stops offering the button, and a run that started and finished out of
   * this page's sight shows up.
   */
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
      // Transient, not a failure: the old process is being stopped and Continue works in a few seconds.
      const text = reason === "previous_run_alive" ? PREVIOUS_RUN_ALIVE_TEXT : `Not continued: ${skipReasonText(reason)}`;
      set(forId, { phase: "note", text, error: false });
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
          set(
            chatId,
            item.previousRunAlive
              ? { phase: "note", text: PREVIOUS_RUN_ALIVE_TEXT, error: false }
              : item.continueError
                ? { phase: "note", text: `Couldn’t continue: ${item.continueError}`, error: true }
                : IDLE,
          );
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

  // The chat's Review item, for what the record can't say: whether the cut-off
  // run may still be going (`mayStillBeRunning`) or its old process is still
  // being stopped (`previousRunAlive`). Read once per flagged chat, and every
  // few seconds while the old process is being stopped, since that clears on
  // its own. Informational only: the daemon still decides what Continue does.
  const [info, setInfo] = useState<{ forId: string; mayStillBeRunning: boolean; previousRunAlive: boolean } | null>(null);
  const shownInfo = info && info.forId === chatId ? info : null;
  const waitingOnOldProcess = !!shownInfo?.previousRunAlive;
  useEffect(() => {
    if (!flagged || !chatId) return;
    let stopped = false;
    const read = async () => {
      try {
        const list = await getInterruptedChats();
        if (stopped) return;
        const item = list.groups.flatMap((g) => g.chats).find((c) => c.chatId === chatId);
        setInfo({ forId: chatId, mayStillBeRunning: !!item?.mayStillBeRunning, previousRunAlive: !!item?.previousRunAlive });
      } catch {
        // No warning is better than a wrong one; Continue still works.
      }
    };
    void read();
    const timer = waitingOnOldProcess ? setInterval(() => void read(), RESTART_CONTINUE_WATCH_MS) : undefined;
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [flagged, chatId, waitingOnOldProcess]);

  return {
    state: current,
    busy,
    start,
    mayStillBeRunning: !!shownInfo?.mayStillBeRunning,
    previousRunAlive: waitingOnOldProcess,
  };
}
