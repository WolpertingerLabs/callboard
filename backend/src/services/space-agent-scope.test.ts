import { describe, expect, it, vi } from "vitest";

vi.mock("./app-plugins.js", () => ({
  getEnabledAppPlugins: () => [{ id: "a" }, { id: "b" }],
}));

const { appPluginInScope, scopedAppPlugins } = await import("./space-agent-scope.js");

describe("space agent scope: the app-plugin allowlist", () => {
  it("no scope, or no plugin list, admits every plugin", () => {
    expect(appPluginInScope(undefined, "a")).toBe(true);
    expect(appPluginInScope({ skills: ["x"] }, "a")).toBe(true);
    expect(scopedAppPlugins(undefined).map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("an empty list admits none", () => {
    expect(appPluginInScope({ plugins: [] }, "a")).toBe(false);
    expect(scopedAppPlugins({ plugins: [] })).toEqual([]);
  });

  it("a list admits its members only", () => {
    expect(appPluginInScope({ plugins: ["a"] }, "a")).toBe(true);
    expect(appPluginInScope({ plugins: ["a"] }, "b")).toBe(false);
    expect(scopedAppPlugins({ plugins: ["b", "missing"] }).map((p) => p.id)).toEqual(["b"]);
  });
});
