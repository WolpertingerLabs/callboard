import { describe, expect, it } from "vitest";
import { activeProfileRoutes, settledApiProfile } from "./modelPickerSource";

const NATIVE = activeProfileRoutes({});
const ROUTED = activeProfileRoutes({ claudeCodeUseOpenRouter: true, codexUseOpenRouter: true });
const UNKNOWN = activeProfileRoutes(null);

describe("settledApiProfile", () => {
  it.each(["ready", "unsupported", "failed"] as const)("%s: the profile, whatever is known of the routes", (status) => {
    for (const routes of [NATIVE, ROUTED, UNKNOWN]) for (const id of ["", "default", "prof_a"]) expect(settledApiProfile(status, id, "codex", routes)).toBe(id);
  });

  it("loading: only the active or Default profile of an engine said to run on its own models", () => {
    for (const provider of ["claude-code", "codex"]) {
      expect(["", "default", "prof_a"].map((id) => settledApiProfile("loading", id, provider, NATIVE))).toEqual(["", "default", null]);
      expect(["", "default"].map((id) => settledApiProfile("loading", id, provider, ROUTED))).toEqual([null, null]);
      expect(["", "default"].map((id) => settledApiProfile("loading", id, provider, UNKNOWN))).toEqual([null, null]);
    }
    // /system-info says nothing of pi, whose list may be a key's.
    expect(settledApiProfile("loading", "", "pi", NATIVE)).toBeNull();
  });

  it("each engine goes by its own route", () => {
    const routes = activeProfileRoutes({ codexUseOpenRouter: true });
    expect(settledApiProfile("loading", "", "claude-code", routes)).toBe("");
    expect(settledApiProfile("loading", "", "codex", routes)).toBeNull();
  });
});
