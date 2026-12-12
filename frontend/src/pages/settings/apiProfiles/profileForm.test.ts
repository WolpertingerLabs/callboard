import { describe, expect, it } from "vitest";
import type { AgentSettings } from "shared/types/index.js";
import { formFromSettings } from "../apiSettingsForm";
import {
  DEFAULT_PROFILE_TARGETS,
  StaleProfileSliceError,
  baselinesOf,
  formForTargets,
  loadTarget,
  savedViewFor,
  sliceChanged,
  sliceDirty,
  splitSave,
} from "./profileForm";

/** Settings as GET /api/agent-settings returns them: every key masked, each from its own value. */
const masked: AgentSettings = {
  proxyMode: "local",
  apiKey: "••••DDDD",
  apiBaseUrl: "https://regular.example",
  disablePromptCaching: false,
  codexHome: "/home/u/.codex",
  piApiKey: "••••PPPP",
  apiProfiles: {
    "claude-code": [
      {
        id: "prof_hipaa",
        name: "HIPAA",
        fields: {
          claudeCodeUseOpenRouter: true,
          claudeCodeOpenRouterApiKey: "••••HHHH",
          claudeCodeOpenRouterBaseUrl: "https://hipaa.example/api",
          disablePromptCaching: true,
        },
        openRouterProfileId: "none",
        createdAt: "",
        updatedAt: "",
      },
    ],
    pi: [{ id: "prof_pi", name: "pi HIPAA", fields: { piApiKey: "••••QQQQ" }, createdAt: "", updatedAt: "" }],
  },
} as AgentSettings;

describe("editing a named profile on Settings → API", () => {
  it("loads the profile's own fields: its masks, and blank where it sets nothing — never Default's values", () => {
    const form = loadTarget(formFromSettings(masked), masked, "claude-code", "prof_hipaa");
    expect(form.claudeCodeOpenRouterApiKey).toBe("••••HHHH");
    expect(form.claudeCodeUseOpenRouter).toBe(true);
    expect(form.disablePromptCaching).toBe(true);
    expect(form.apiKey).toBe("");
    expect(form.apiBaseUrl).toBe("");
    // Other providers' fields, and global ones, are left as they were.
    expect(form.piApiKey).toBe("••••PPPP");
    expect(form.codexHome).toBe("/home/u/.codex");
  });

  it("an untouched profile is not written at all, and the flat save carries none of its fields", () => {
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    const form = loadTarget(formFromSettings(masked), masked, "claude-code", "prof_hipaa");
    const { flat, profiles } = splitSave(form, targets, baselinesOf(form, targets));
    expect(profiles).toEqual([]);
    // Nothing of the profile's — not even its masks — reaches the Default fields.
    for (const key of ["apiKey", "apiBaseUrl", "claudeCodeOpenRouterApiKey", "disablePromptCaching"]) expect(flat).not.toHaveProperty(key);
    // Global fields and the other providers' Default fields still go out.
    expect(flat).toMatchObject({ codexHome: "/home/u/.codex", piApiKey: "••••PPPP" });
    expect(sliceDirty(form, masked, "claude-code", "prof_hipaa")).toBe(false);
  });

  it("an edited profile gets only the fields that changed — its masked key and untouched blanks stay out", () => {
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    const loaded = loadTarget(formFromSettings(masked), masked, "claude-code", "prof_hipaa");
    const baselines = baselinesOf(loaded, targets);
    const edited = { ...loaded, claudeCodeOpenRouterBaseUrl: "https://hipaa2.example/api" };
    expect(splitSave(edited, targets, baselines).profiles).toEqual([
      { provider: "claude-code", id: "prof_hipaa", fields: { claudeCodeOpenRouterBaseUrl: "https://hipaa2.example/api" } },
    ]);
    expect(sliceChanged(edited, "claude-code", baselines["claude-code"])).toBe(true);
    expect(sliceChanged(loaded, "claude-code", baselines["claude-code"])).toBe(false);
  });

  it("a profile's request parameters load as its own JSON (never Default's) and save to its own route, parsed", () => {
    const settings = {
      ...masked,
      claudeCodeOpenRouterRequestParams: { "*": { provider: { data_collection: "allow" } } },
    } as AgentSettings;
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    const loaded = loadTarget(formFromSettings(settings), settings, "claude-code", "prof_hipaa");
    expect(loaded.claudeCodeOpenRouterRequestParams).toBe("");
    const edited = { ...loaded, claudeCodeOpenRouterRequestParams: '{"*": {"provider": {"zdr": true}}}' };
    const { flat, profiles } = splitSave(edited, targets, baselinesOf(loaded, targets));
    expect(profiles).toEqual([
      { provider: "claude-code", id: "prof_hipaa", fields: { claudeCodeOpenRouterRequestParams: { "*": { provider: { zdr: true } } } } },
    ]);
    expect(flat).not.toHaveProperty("claudeCodeOpenRouterRequestParams");
  });

  it("reformatting a profile's request parameters (whitespace only) is not an unsaved change and writes nothing", () => {
    const settings = {
      ...masked,
      apiProfiles: {
        ...masked.apiProfiles,
        "claude-code": [
          {
            ...masked.apiProfiles!["claude-code"]![0],
            fields: { ...masked.apiProfiles!["claude-code"]![0].fields, claudeCodeOpenRouterRequestParams: { "*": { zdr: true } } },
          },
        ],
      },
    } as AgentSettings;
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    const loaded = loadTarget(formFromSettings(settings), settings, "claude-code", "prof_hipaa");
    const baselines = baselinesOf(loaded, targets);
    const reformatted = { ...loaded, claudeCodeOpenRouterRequestParams: loaded.claudeCodeOpenRouterRequestParams + "\n\n" };
    expect(sliceDirty(reformatted, settings, "claude-code", "prof_hipaa")).toBe(false);
    expect(sliceChanged(reformatted, "claude-code", baselines["claude-code"])).toBe(false);
    expect(splitSave(reformatted, targets, baselines).profiles).toEqual([]);
  });

  it.each([
    ["cleared", ""],
    ["replaced with {}", "{}"],
  ])("a named profile's invalid stored value (a hand-edited string) shows as stored, and %s it is sent as a clear", (_name, draft) => {
    const settings = {
      ...masked,
      apiProfiles: {
        ...masked.apiProfiles,
        "claude-code": [
          {
            ...masked.apiProfiles!["claude-code"]![0],
            fields: { ...masked.apiProfiles!["claude-code"]![0].fields, claudeCodeOpenRouterRequestParams: "oops" },
          },
        ],
      },
    } as unknown as AgentSettings;
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    const loaded = loadTarget(formFromSettings(settings), settings, "claude-code", "prof_hipaa");
    expect(loaded.claudeCodeOpenRouterRequestParams).toBe('"oops"');
    const baselines = baselinesOf(loaded, targets);
    const edited = { ...loaded, claudeCodeOpenRouterRequestParams: draft };
    expect(sliceChanged(edited, "claude-code", baselines["claude-code"])).toBe(true);
    expect(splitSave(edited, targets, baselines).profiles).toEqual([
      { provider: "claude-code", id: "prof_hipaa", fields: { claudeCodeOpenRouterRequestParams: "" } },
    ]);
  });

  it("a slice loaded for another profile is never written to this one", () => {
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    // Loaded as if for a profile the settings did not know yet: every field blank.
    const blank = loadTarget(formFromSettings(masked), masked, "claude-code", "prof_copy");
    expect(blank.claudeCodeOpenRouterApiKey).toBe("");
    expect(() => splitSave(blank, targets, baselinesOf(blank, { ...targets, "claude-code": "prof_copy" }))).toThrow(StaleProfileSliceError);
    expect(() => splitSave(blank, targets, {})).toThrow(StaleProfileSliceError);
  });

  it("with every tab on Default, the save is the flat snapshot, as before profiles", () => {
    const form = formFromSettings(masked);
    const { flat, profiles } = splitSave(form, DEFAULT_PROFILE_TARGETS, baselinesOf(form, DEFAULT_PROFILE_TARGETS));
    expect(profiles).toEqual([]);
    expect(flat).toMatchObject({ apiKey: "••••DDDD", apiBaseUrl: "https://regular.example" });
  });

  it("formForTargets reloads every tab from the saved settings, masks included", () => {
    const targets = { ...DEFAULT_PROFILE_TARGETS, "claude-code": "prof_hipaa" };
    const form = formForTargets(masked, targets);
    expect(form.claudeCodeOpenRouterApiKey).toBe("••••HHHH");
    expect(form.piApiKey).toBe("••••PPPP");
  });

  it("switching back to Default restores Default's masked fields", () => {
    const onProfile = loadTarget(formFromSettings(masked), masked, "claude-code", "prof_hipaa");
    const back = loadTarget(onProfile, masked, "claude-code", "default");
    expect(back.apiKey).toBe("••••DDDD");
    expect(back.claudeCodeOpenRouterApiKey).toBe("");
  });

  it("pi: a named profile shows its own prompt-cache switch; Default shows the old shared one until pi has its own", () => {
    expect(formFromSettings({ ...masked, disablePromptCaching: true }).piDisablePromptCaching).toBe(true);
    expect(formFromSettings({ ...masked, disablePromptCaching: true, piDisablePromptCaching: false }).piDisablePromptCaching).toBe(false);
    const onPi = loadTarget(formFromSettings({ ...masked, disablePromptCaching: true }), { ...masked, disablePromptCaching: true }, "pi", "prof_pi");
    expect(onPi.piDisablePromptCaching).toBe(false);
    expect(onPi.piApiKey).toBe("••••QQQQ");
  });

  it("notices an unsaved edit", () => {
    const form = { ...loadTarget(formFromSettings(masked), masked, "claude-code", "prof_hipaa"), claudeCodeOpenRouterBaseUrl: "https://other.example" };
    expect(sliceDirty(form, masked, "claude-code", "prof_hipaa")).toBe(true);
  });
});

describe("savedViewFor: what the tab's status notes judge", () => {
  const withOr = {
    ...masked,
    openRouterApiKey: "••••OOOO",
    apiProfiles: {
      ...masked.apiProfiles,
      openrouter: [{ id: "prof_or", name: "OR HIPAA", fields: { openRouterApiKey: "••••RRRR" }, createdAt: "", updatedAt: "" }],
    },
  } as AgentSettings;

  it("a named profile sees its own routing key, and no OpenRouter credential while its link is none", () => {
    const view = savedViewFor(withOr, "claude-code", "prof_hipaa");
    expect(view.claudeCodeOpenRouterApiKey).toBe("••••HHHH");
    expect(view.apiKey).toBeUndefined();
    expect(view.openRouterApiKey).toBeUndefined();
  });

  it("a linked OpenRouter profile supplies the credential; Default sees the active one", () => {
    const linked = {
      ...withOr,
      apiProfiles: { ...withOr.apiProfiles, "claude-code": [{ ...withOr.apiProfiles!["claude-code"]![0], openRouterProfileId: "prof_or" }] },
    } as AgentSettings;
    expect(savedViewFor(linked, "claude-code", "prof_hipaa").openRouterApiKey).toBe("••••RRRR");
    expect(savedViewFor(withOr, "claude-code", "default").openRouterApiKey).toBe("••••OOOO");
    expect(savedViewFor({ ...withOr, activeApiProfiles: { openrouter: "prof_or" } }, "claude-code", "default").openRouterApiKey).toBe("••••RRRR");
  });
});
