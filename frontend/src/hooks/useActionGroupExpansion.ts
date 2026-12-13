import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ACTION_GROUPS_KEY,
  AGENT_ACTIONS_DISPLAY_CHANGE_EVENT,
  SETTINGS_STORAGE_KEY,
  getActionGroupStates,
  getAgentActionsDisplay,
  saveActionGroupState,
  type AgentActionsDisplay,
} from "../utils/localStorage";

/**
 * The "Agent actions" General setting, live: follows saves in this tab (the
 * change event) and in others (the `storage` event), so a mounted chat re-flows
 * when the setting changes.
 */
export function useAgentActionsDisplay(): AgentActionsDisplay {
  const [mode, setMode] = useState(getAgentActionsDisplay);
  useEffect(() => {
    const refresh = () => setMode(getAgentActionsDisplay());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === SETTINGS_STORAGE_KEY) refresh();
    };
    window.addEventListener(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return mode;
}

export interface ActionGroupExpansion {
  /**
   * Whether a group is open: a jump's reveal, else its own remembered state,
   * else that of the group its run started in (`inheritsFrom`, see
   * `ActionGroup.inheritsFrom`), else the default.
   */
  isOpen: (key: string, inheritsFrom?: string) => boolean;
  /** An explicit user toggle: remembered for this chat in this browser. */
  toggle: (key: string, inheritsFrom?: string) => void;
  /**
   * Open a group for navigation (a jump to a row inside it). Not remembered:
   * only the user's own clicks are, so a jump does not rewrite their choices.
   */
  reveal: (key: string) => void;
}

/**
 * Which action groups are open in one chat: the user's explicit toggles for
 * that chat (per browser), else `defaultOpen`. `chatId` undefined (a chat not
 * yet created) keeps toggles in memory only.
 */
export function useActionGroupExpansion(chatId: string | undefined, defaultOpen: boolean): ActionGroupExpansion {
  const [stored, setStored] = useState<{ chatId: string | undefined; open: Record<string, boolean> }>(() => ({
    chatId,
    open: chatId ? getActionGroupStates(chatId) : {},
  }));
  // Groups a jump opened. Kept apart from `stored` and ranked above it, so a
  // re-read of the store (another tab's toggle) can't close one under the
  // flash; the user's own toggle of that group clears it.
  const [revealed, setRevealed] = useState<{ chatId: string | undefined; keys: ReadonlySet<string> }>(() => ({ chatId, keys: new Set() }));

  // Re-read on a chat switch during render, so the first paint of the new chat
  // already has its states (an effect would flash the previous chat's).
  let states = stored.open;
  if (stored.chatId !== chatId) {
    states = chatId ? getActionGroupStates(chatId) : {};
    setStored({ chatId, open: states });
  }
  const revealedKeys = revealed.chatId === chatId ? revealed.keys : null;

  // Another tab toggling a group in this chat.
  useEffect(() => {
    if (!chatId) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === ACTION_GROUPS_KEY) setStored({ chatId, open: getActionGroupStates(chatId) });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [chatId]);

  const isOpen = useCallback(
    (key: string, inheritsFrom?: string) =>
      !!revealedKeys?.has(key) || (states[key] ?? (inheritsFrom !== undefined ? states[inheritsFrom] : undefined) ?? defaultOpen),
    [states, revealedKeys, defaultOpen],
  );

  // Through a ref, so `toggle` keeps one identity per chat and the memoised
  // summary rows it is handed don't all re-render on every toggle.
  const isOpenRef = useRef(isOpen);
  useLayoutEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);
  const toggle = useCallback(
    (key: string, inheritsFrom?: string) => {
      const next = !isOpenRef.current(key, inheritsFrom);
      if (chatId) saveActionGroupState(chatId, key, next);
      setStored((prev) => ({ chatId, open: { ...(prev.chatId === chatId ? prev.open : {}), [key]: next } }));
      setRevealed((prev) => {
        if (prev.chatId !== chatId || !prev.keys.has(key)) return prev;
        const keys = new Set(prev.keys);
        keys.delete(key);
        return { chatId, keys };
      });
    },
    [chatId],
  );

  const reveal = useCallback(
    (key: string) => {
      setRevealed((prev) => {
        const keys = prev.chatId === chatId ? prev.keys : new Set<string>();
        if (keys.has(key)) return prev;
        return { chatId, keys: new Set(keys).add(key) };
      });
    },
    [chatId],
  );

  return { isOpen, toggle, reveal };
}
