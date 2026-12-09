import { describe, expect, it } from "vitest";
import type { ApiProfilesListing } from "shared/types/index.js";
import { chooseApiProfile, hasProfileChoice } from "./apiProfileChoice";

const listing: ApiProfilesListing = {
  profiles: {
    "claude-code": [
      { id: "default", name: "Regular" },
      { id: "prof_hipaa", name: "HIPAA", openRouterProfileId: "none" },
      { id: "prof_eu", name: "EU", openRouterProfileId: "none" },
    ],
    codex: [{ id: "default", name: "Default" }],
    pi: [
      { id: "default", name: "Default" },
      { id: "prof_pi", name: "pi HIPAA" },
    ],
    openrouter: [{ id: "default", name: "Default" }],
  },
  active: { "claude-code": "prof_eu", codex: "default", pi: "default", openrouter: "default" },
};

describe("chooseApiProfile: space default → last choice → active", () => {
  it("with nothing remembered, starts on the active profile", () => {
    expect(chooseApiProfile({ listing, provider: "claude-code" })).toEqual({ id: "prof_eu" });
    expect(chooseApiProfile({ listing, provider: "pi" })).toEqual({ id: "default" });
  });

  it("the last choice beats the active profile — including an explicit Default", () => {
    expect(chooseApiProfile({ listing, provider: "claude-code", remembered: "prof_hipaa" })).toEqual({ id: "prof_hipaa" });
    expect(chooseApiProfile({ listing, provider: "claude-code", remembered: "default" })).toEqual({ id: "default" });
  });

  it("the space default beats the last choice", () => {
    expect(chooseApiProfile({ listing, provider: "claude-code", spaceDefault: "prof_hipaa", remembered: "default" })).toEqual({ id: "prof_hipaa" });
  });

  it("a deleted remembered profile falls back to the active one and says so", () => {
    const choice = chooseApiProfile({ listing, provider: "claude-code", remembered: "prof_deleted" });
    expect(choice.id).toBe("prof_eu");
    expect(choice.notice).toMatch(/you used last no longer exists.*EU \(the active profile\)/);
  });

  it("a deleted space default falls through to a live last choice, and says so", () => {
    const choice = chooseApiProfile({ listing, provider: "claude-code", spaceDefault: "prof_gone", remembered: "prof_hipaa" });
    expect(choice).toEqual({ id: "prof_hipaa", notice: expect.stringMatching(/space's default API profile no longer exists.*HIPAA/) });
  });

  it("a stale active profile reads as Default", () => {
    expect(chooseApiProfile({ listing: { ...listing, active: { ...listing.active, pi: "prof_gone" } }, provider: "pi" })).toEqual({ id: "default" });
  });

  it("each provider is chosen from its own profiles", () => {
    expect(chooseApiProfile({ listing, provider: "codex", remembered: "prof_hipaa" }).id).toBe("default");
  });

  it("there is a choice only when a provider has more than Default", () => {
    expect(hasProfileChoice(listing, "claude-code")).toBe(true);
    expect(hasProfileChoice(listing, "codex")).toBe(false);
    expect(hasProfileChoice(null, "claude-code")).toBe(false);
  });
});
