// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useActionGroupExpansion } from "./useActionGroupExpansion";
import { ACTION_GROUPS_KEY, getActionGroupStates, saveActionGroupState } from "../utils/localStorage";

afterEach(() => localStorage.clear());

const mount = (defaultOpen = false) => renderHook(({ id, open }) => useActionGroupExpansion(id, open), { initialProps: { id: "c1", open: defaultOpen } });

describe("useActionGroupExpansion", () => {
  it("follows the default until toggled, and remembers only the toggle", () => {
    const { result } = mount();
    expect(result.current.isOpen("a")).toBe(false);
    act(() => result.current.toggle("a"));
    expect(result.current.isOpen("a")).toBe(true);
    expect(getActionGroupStates("c1")).toEqual({ a: true });
  });

  it("lets the tail of a split run take the state of the group the run started in", () => {
    const { result } = mount();
    act(() => result.current.toggle("a"));
    // The user opened A; a screenshot split the run and B is its tail.
    expect(result.current.isOpen("b", "a")).toBe(true);
    // B's own toggle wins over the inheritance, and is stored for B alone.
    act(() => result.current.toggle("b", "a"));
    expect(result.current.isOpen("b", "a")).toBe(false);
    expect(result.current.isOpen("a")).toBe(true);
    expect(getActionGroupStates("c1")).toEqual({ a: true, b: false });
  });

  it("keeps a jump's reveal open through another tab's write, until the user toggles it", () => {
    saveActionGroupState("c1", "a", false);
    const { result } = mount(true);
    expect(result.current.isOpen("a")).toBe(false);
    act(() => result.current.reveal("a"));
    expect(result.current.isOpen("a")).toBe(true);
    // Another tab toggles something: the store is re-read, explicit false and all.
    saveActionGroupState("c1", "other", true);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: ACTION_GROUPS_KEY }));
    });
    expect(result.current.isOpen("a")).toBe(true);
    // The reveal was not stored.
    expect(getActionGroupStates("c1").a).toBe(false);
    // The user's own toggle closes it and drops the reveal.
    act(() => result.current.toggle("a"));
    expect(result.current.isOpen("a")).toBe(false);
  });
});
