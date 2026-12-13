// @vitest-environment jsdom
/**
 * Remembered open/closed action groups, per chat, and the "Agent actions"
 * default. Only explicit toggles are stored; everything else follows the default.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_GROUPS_KEY,
  ACTION_GROUPS_MAX_CHATS,
  ACTION_GROUPS_MAX_KEYS,
  AGENT_ACTIONS_DISPLAY_CHANGE_EVENT,
  getActionGroupStates,
  getAgentActionsDisplay,
  saveActionGroupState,
  saveAgentActionsDisplay,
} from "./localStorage";

const SETTINGS_KEY = "claude-code-settings";

beforeEach(() => localStorage.clear());

describe("action group states", () => {
  it("is empty by default, so every group follows the default", () => {
    expect(getActionGroupStates("chat")).toEqual({});
  });

  it("stores explicit opens and closes, per chat", () => {
    saveActionGroupState("a", "g1", true);
    saveActionGroupState("a", "g2", false);
    saveActionGroupState("b", "g1", false);
    expect(getActionGroupStates("a")).toEqual({ g1: true, g2: false });
    expect(getActionGroupStates("b")).toEqual({ g1: false });
  });

  it("does not touch the settings blob", () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ themeMode: "dark" }));
    saveActionGroupState("a", "g1", true);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!)).toEqual({ themeMode: "dark" });
  });

  it("keeps at most the most recently toggled chats", () => {
    for (let i = 0; i < ACTION_GROUPS_MAX_CHATS + 5; i++) saveActionGroupState(`c${i}`, "g", true, 1000 + i);
    const stored = JSON.parse(localStorage.getItem(ACTION_GROUPS_KEY)!);
    expect(Object.keys(stored)).toHaveLength(ACTION_GROUPS_MAX_CHATS);
    expect(getActionGroupStates("c0")).toEqual({});
    expect(getActionGroupStates(`c${ACTION_GROUPS_MAX_CHATS + 4}`)).toEqual({ g: true });
  });

  it("keeps at most the newest toggles per chat, re-toggling refreshing a key", () => {
    for (let i = 0; i < ACTION_GROUPS_MAX_KEYS; i++) saveActionGroupState("a", `g${i}`, true);
    saveActionGroupState("a", "g0", false); // refreshed: now the newest
    saveActionGroupState("a", "extra", true); // evicts the oldest, g1
    const states = getActionGroupStates("a");
    expect(Object.keys(states)).toHaveLength(ACTION_GROUPS_MAX_KEYS);
    expect(states.g0).toBe(false);
    expect(states.g1).toBeUndefined();
    expect(states.extra).toBe(true);
  });

  it("stays well under 200KB when every chat and key is used, with long keys", () => {
    // Real keys are ~30-40 chars ("t:toolu_…", "<ISO stamp>#thinking"); pad past that.
    const key = (k: number) => `t:toolu_${"k".repeat(36)}${k}`;
    const full = Object.fromEntries(
      Array.from({ length: ACTION_GROUPS_MAX_CHATS + 5 }, (_, c) => [
        `chat-${c}-${"x".repeat(30)}`,
        { at: c, open: Object.fromEntries(Array.from({ length: ACTION_GROUPS_MAX_KEYS }, (_, k) => [key(k), k % 2 === 0])) },
      ]),
    );
    localStorage.setItem(ACTION_GROUPS_KEY, JSON.stringify(full));
    saveActionGroupState(`chat-0-${"x".repeat(30)}`, key(9999), true, 1e12);
    const stored = JSON.parse(localStorage.getItem(ACTION_GROUPS_KEY)!);
    expect(Object.keys(stored)).toHaveLength(ACTION_GROUPS_MAX_CHATS);
    expect(localStorage.getItem(ACTION_GROUPS_KEY)!.length).toBeLessThan(200_000);
  });

  it("drops malformed entries written by another bundle or a hand edit", () => {
    localStorage.setItem(
      ACTION_GROUPS_KEY,
      JSON.stringify({
        good: { at: 1, open: { g: true, bad: "yes", n: 1 } },
        noAt: { open: { g: true } },
        noOpen: { at: 1 },
        arr: [1, 2],
        str: "x",
      }),
    );
    expect(getActionGroupStates("good")).toEqual({ g: true });
    for (const id of ["noAt", "noOpen", "arr", "str"]) expect(getActionGroupStates(id)).toEqual({});
    saveActionGroupState("other", "g", true);
    expect(Object.keys(JSON.parse(localStorage.getItem(ACTION_GROUPS_KEY)!)).sort()).toEqual(["good", "other"]);
  });

  it("survives unparsable JSON", () => {
    localStorage.setItem(ACTION_GROUPS_KEY, "{nope");
    expect(getActionGroupStates("a")).toEqual({});
    saveActionGroupState("a", "g", true);
    expect(getActionGroupStates("a")).toEqual({ g: true });
  });
});

describe("agent actions display", () => {
  it("defaults to collapsed, and ignores unknown values", () => {
    expect(getAgentActionsDisplay()).toBe("collapsed");
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ agentActionsDisplay: "sideways" }));
    expect(getAgentActionsDisplay()).toBe("collapsed");
  });

  it("round-trips and announces the change in this tab", () => {
    const listener = vi.fn();
    window.addEventListener(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, listener);
    saveAgentActionsDisplay("expanded");
    window.removeEventListener(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT, listener);
    expect(getAgentActionsDisplay()).toBe("expanded");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
