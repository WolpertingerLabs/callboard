import { useCallback, useEffect, useRef, useState } from "react";
import { continueInterruptedChats, getInterruptedChats } from "../api";
import { errorMessage } from "../utils/errorMessage";
import { OLD_PROCESS_MAX_READS, OLD_PROCESS_READ_MS, skipReasonText } from "../utils/interruptedRuns";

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

  // The chat's old-process state; see the effect that reads it, further down.
  const [info, setInfo] = useState<OldProcessInfo | null>(null);
  /** A Continue answer said the old process is alive: show it, and (unless it survived) re-read with a fresh bound. */
  const noteOldProcess = useCallback((forId: string, survived: boolean) => {
    setInfo((prev) => ({
      forId,
      mayStillBeRunning: prev?.forId === forId ? prev.mayStillBeRunning : false,
      previousRunAlive: true,
      survived,
      gaveUp: false,
    }));
  }, []);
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
      // The old process is being stopped: not a note of its own, but the
      // item state below, which re-reads until it clears (and the message
      // goes with it) or stops at the bound and says it is stuck.
      if (reason === "previous_run_alive") {
        noteOldProcess(forId, false);
        set(forId, IDLE);
        return;
      }
      if (reason === "not_interrupted" || reason === "not_found") refreshRef.current();
      set(forId, { phase: "note", text: `Not continued: ${skipReasonText(reason)}`, error: false });
    } catch (err) {
      set(forId, { phase: "note", text: errorMessage(err, "Failed to continue"), error: true });
    }
  }, [set, noteOldProcess]);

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
          if (item.previousRunAlive) noteOldProcess(chatId, !!item.previousRunSurvived);
          set(chatId, !item.previousRunAlive && item.continueError ? { phase: "note", text: `Couldn’t continue: ${item.continueError}`, error: true } : IDLE);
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
  }, [pending, sessionActive, chatId, set, noteOldProcess]);

  // The chat's Review item, for what the record can't say: whether the cut-off
  // run may still be going (`mayStillBeRunning`) or its old process is still
  // being stopped (`previousRunAlive`). Informational only: the daemon still
  // decides what Continue does.
  //
  // Read once per flagged chat, again whenever the chat's session comes or
  // goes (the CLI watcher's hold on a just-cut-off transcript ends that way,
  // and `mayStillBeRunning` with it), and every few seconds while the old
  // process is being stopped — but at most OLD_PROCESS_MAX_READS times, and
  // not at all once the daemon says it survived (`previousRunSurvived`): a
  // process that won't die stays for the whole boot, and so would the reads.
  const shownInfo = info && info.forId === chatId ? info : null;
  const polling = !!shownInfo?.previousRunAlive && !shownInfo.survived && !shownInfo.gaveUp;
  useEffect(() => {
    if (!flagged || !chatId) return;
    let stopped = false;
    let reads = 0;
    const read = async () => {
      try {
        const list = await getInterruptedChats();
        if (stopped) return;
        const item = list.groups.flatMap((g) => g.chats).find((c) => c.chatId === chatId);
        const alive = !!item?.previousRunAlive;
        setInfo((prev) => ({
          forId: chatId,
          mayStillBeRunning: !!item?.mayStillBeRunning,
          previousRunAlive: alive,
          survived: alive && !!item?.previousRunSurvived,
          // Once given up on, stay given up while it is still alive: a page
          // left open shouldn't start the clock again on every session change.
          gaveUp: alive && !!(prev?.forId === chatId && prev.gaveUp),
        }));
      } catch {
        // No warning is better than a wrong one; Continue still works.
      }
    };
    void read();
    const timer = polling
      ? setInterval(() => {
          if (++reads >= OLD_PROCESS_MAX_READS) {
            clearInterval(timer);
            setInfo((prev) => (prev && prev.forId === chatId && prev.previousRunAlive ? { ...prev, gaveUp: true } : prev));
            return;
          }
          void read();
        }, OLD_PROCESS_READ_MS)
      : undefined;
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [flagged, chatId, polling, sessionActive]);

  return {
    state: current,
    busy,
    start,
    mayStillBeRunning: !!shownInfo?.mayStillBeRunning,
    /** `stopping`: being stopped, try again shortly. `stuck`: it survived, or we stopped waiting for it. */
    oldProcess: !shownInfo?.previousRunAlive ? null : shownInfo.survived || shownInfo.gaveUp ? ("stuck" as const) : ("stopping" as const),
  };
}

interface OldProcessInfo {
  forId: string;
  mayStillBeRunning: boolean;
  previousRunAlive: boolean;
  survived: boolean;
  gaveUp: boolean;
}
