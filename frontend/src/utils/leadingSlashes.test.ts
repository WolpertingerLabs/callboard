// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { collapseLeadingSlashes, normalizeStartupUrl } from "./leadingSlashes";

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

/** Put a `//`-led path in the address bar. A plain `//chat` URL would be another host, so go through a dot segment. */
function openAt(path: string, state: unknown = null) {
  window.history.replaceState(state, "", "/." + path);
}

describe("collapseLeadingSlashes", () => {
  it.each([
    ["//chat/abc", "/chat/abc"],
    ["///chat/abc", "/chat/abc"],
    ["/\\chat/abc", "/chat/abc"],
    ["\\\\chat/abc", "/chat/abc"],
    ["\\chat", "/chat"],
    ["/chat/abc", "/chat/abc"],
    ["/chat//abc", "/chat//abc"],
    ["/", "/"],
    ["", ""],
  ])("%j → %j", (input, expected) => {
    expect(collapseLeadingSlashes(input)).toBe(expected);
  });
});

describe("normalizeStartupUrl", () => {
  it("collapses a `//` path in place, keeping search, hash and history state", () => {
    openAt("//chat/abc?space=stale#m1", { from: "test" });
    expect(window.location.pathname).toBe("//chat/abc");
    const lengthBefore = window.history.length;

    expect(normalizeStartupUrl()).toBe(true);

    expect(window.location.pathname).toBe("/chat/abc");
    expect(window.location.search).toBe("?space=stale");
    expect(window.location.hash).toBe("#m1");
    expect(window.history.state).toEqual({ from: "test" });
    expect(window.history.length).toBe(lengthBefore);
  });

  it("leaves an ordinary path alone", () => {
    window.history.replaceState(null, "", "/chat/abc?space=x");
    expect(normalizeStartupUrl()).toBe(false);
    expect(window.location.pathname + window.location.search).toBe("/chat/abc?space=x");
  });
});
