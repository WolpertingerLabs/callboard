/**
 * resolveEffectiveSettings with API profiles: which profile each scope runs on,
 * that a profile replaces ALL of its provider's fields (blank stays blank,
 * never Default's value), that a missing profile fails closed, the OpenRouter
 * link, and pi's prompt-cache fallback. Pure: every case passes its own base
 * settings, so nothing reads disk.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings, ApiProfile } from "shared";

// The few cases that read stored settings read an empty data dir, never the host's.
const dataDir = mkdtempSync(join(tmpdir(), "callboard-effective-profiles-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { ApiProfileConfigError, ApiProfileHandoffError, ApiProfileMissingError, effectiveProvenance, resolveApiProfileSelection, resolveEffectiveSettings } =
  await import("./effective-settings.js");
const { getApiEnvOverrides, isCodexRouteVar, namedProfileClaudeFlagEnv } = await import("./agent-settings.js");
const { isOpenRouterUtilityCompletionEnabled } = await import("./openrouter-completion.js");
const { childApiProfile, continueAcrossProfilesRefusal, resolveJobSessionApiProfile } = await import("./api-profile-choice.js");

const profile = <P extends ApiProfile["fields"]>(id: string, name: string, fields: P, openRouterProfileId?: string): ApiProfile =>
  ({ id, name, fields, ...(openRouterProfileId && { openRouterProfileId }), createdAt: "", updatedAt: "" }) as ApiProfile;

/** Default everywhere, plus one named profile per provider whose fields differ from Default's. */
const base: AgentSettings = {
  proxyMode: "local",
  // Claude Code Default: a direct key on a gateway, caching on.
  apiBaseUrl: "https://regular.example",
  apiKey: "sk-ant-regular",
  model: "opus",
  // Codex Default: api-key mode.
  codexAuthMode: "api-key",
  codexApiKey: "sk-openai-regular",
  codexBaseUrl: "https://openai-regular.example/v1",
  codexModel: "gpt-regular",
  codexHome: "/home/u/.codex",
  codexSandboxMode: "workspace-write",
  // pi Default.
  piProviderId: "anthropic",
  piApiKey: "pi-regular",
  piBaseUrl: "https://pi-regular.example",
  // The old shared switch: pi's Default follows it.
  disablePromptCaching: true,
  // OpenRouter Default: utility completions on.
  openRouterApiKey: "sk-or-default",
  openRouterBaseUrl: "https://or-default.example/api/v1",
  openRouterUtilityCompletions: true,
  apiProfiles: {
    "claude-code": [
      profile("cc_hipaa", "HIPAA", {
        claudeCodeUseOpenRouter: true,
        claudeCodeOpenRouterApiKey: "sk-or-hipaa",
        claudeCodeOpenRouterBaseUrl: "https://hipaa.example/api",
        disablePromptCaching: true,
      }),
      profile("cc_linked", "Linked", { apiKey: "sk-ant-linked" }, "or_hipaa"),
      profile("cc_active_link", "FollowsActive", { apiKey: "sk-ant-follows" }, "active"),
      profile("cc_dead_link", "DeadLink", { apiKey: "sk-ant-dead" }, "or_deleted"),
      profile("cc_legacy_shape", "LegacyShape", { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or-x", model: "opus" }),
    ],
    codex: [
      profile("cx_or", "Codex OR", { codexUseOpenRouter: true, codexOpenRouterApiKey: "sk-or-codex", codexOpenRouterBaseUrl: "https://hipaa.example/api/v1" }),
    ],
    pi: [
      profile("pi_hipaa", "pi HIPAA", {
        piProviderId: "openrouter",
        piApiKey: "pi-hipaa",
        piBaseUrl: "https://hipaa.example/api/v1",
        piDisablePromptCaching: false,
      }),
    ],
    openrouter: [
      profile("or_hipaa", "OR HIPAA", {
        openRouterApiKey: "sk-or-hipaa-utility",
        openRouterBaseUrl: "https://or-hipaa.example/api/v1",
        openRouterUtilityCompletions: true,
      }),
    ],
  },
};

const chat = (provider: string | undefined, apiProfileId?: string) =>
  resolveEffectiveSettings({ kind: "chat", provider, meta: { ...(provider && { provider }), ...(apiProfileId && { apiProfileId }) } }, base);

describe("no profiles: nothing changes", () => {
  const plain: AgentSettings = { proxyMode: "local", apiKey: "sk-ant", disablePromptCaching: true, openRouterApiKey: "sk-or" };
  it.each([{ kind: "background" } as const, { kind: "new-chat", provider: "codex" } as const, { kind: "chat", provider: "pi", meta: {} } as const])(
    "%o resolves to the stored settings, with pi's switch made explicit",
    (scope) => {
      expect(resolveEffectiveSettings(scope, plain)).toEqual({ ...plain, piDisablePromptCaching: true });
    },
  );

  it("builds the same session env as before", () => {
    expect(getApiEnvOverrides(resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} }, plain))).toEqual(
      getApiEnvOverrides(resolveEffectiveSettings({ kind: "background" }, plain)),
    );
  });
});

describe("which profile a scope runs on", () => {
  it("an unstamped chat runs on Default even while a named profile is active", () => {
    const s = resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} }, { ...base, activeApiProfiles: { "claude-code": "cc_hipaa" } });
    expect(s.apiKey).toBe("sk-ant-regular");
    expect(s.claudeCodeUseOpenRouter).toBeUndefined();
  });

  it("a new chat naming no profile runs on the active one; naming one wins, by id or by name in any case", () => {
    const active = { ...base, activeApiProfiles: { "claude-code": "cc_hipaa" } };
    expect(resolveApiProfileSelection({ kind: "new-chat", provider: undefined }, active).profileId).toBe("cc_hipaa");
    expect(resolveApiProfileSelection({ kind: "new-chat", provider: "claude-code", profile: "linked" }, active).profileId).toBe("cc_linked");
    expect(resolveApiProfileSelection({ kind: "new-chat", provider: "claude-code", profile: "cc_linked" }, active).profileId).toBe("cc_linked");
    expect(resolveApiProfileSelection({ kind: "new-chat", provider: "claude-code", profile: "default" }, active).profileId).toBe("default");
  });

  it("fails closed on a deleted or unknown profile — never Default", () => {
    expect(() => chat(undefined, "cc_deleted")).toThrow(ApiProfileMissingError);
    expect(() => chat(undefined, "cc_deleted")).toThrow(/no longer exists/);
    expect(() => resolveEffectiveSettings({ kind: "new-chat", provider: "codex", profile: "Nope" }, base)).toThrow(ApiProfileMissingError);
    // A stale active profile fails a new chat on that provider closed too.
    expect(() => resolveEffectiveSettings({ kind: "new-chat", provider: "pi" }, { ...base, activeApiProfiles: { pi: "pi_gone" } })).toThrow(
      ApiProfileMissingError,
    );
  });

  it("a profile of another provider's is not found", () => {
    expect(() => resolveEffectiveSettings({ kind: "new-chat", provider: "codex", profile: "HIPAA" }, base)).toThrow(ApiProfileMissingError);
  });

  it("records what it resolved", () => {
    const s = chat(undefined, "cc_hipaa");
    expect(effectiveProvenance(s)).toEqual({
      harness: "claude-code",
      profileId: "cc_hipaa",
      profileName: "HIPAA",
      // No stored policy on a named profile reads as contained.
      contained: true,
      openRouterProfileId: "none",
      namedProviders: ["claude-code", "openrouter"],
    });
  });
});

describe("a named profile replaces every field of its provider: blank stays blank", () => {
  it("Claude Code: the HIPAA env, with none of Default's credentials, endpoint or model", () => {
    const env = getApiEnvOverrides(chat(undefined, "cc_hipaa"));
    expect(env.ANTHROPIC_BASE_URL).toBe("https://hipaa.example/api");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("sk-or-hipaa");
    expect(env.ANTHROPIC_API_KEY).toBe("");
    expect(env.DISABLE_PROMPT_CACHING).toBe("1");
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
    // The Anthropic and OpenRouter side. (The same env also carries the Codex
    // variables for the Codex harness — unchanged by profiles, and never sent
    // by Claude Code.)
    const anthropic = Object.entries(env).filter(([k]) => k.startsWith("ANTHROPIC_") || k.startsWith("OPENROUTER_"));
    expect(JSON.stringify(anthropic)).not.toMatch(/regular|sk-or-default/);
  });

  it("Claude Code: a profile without caching off sends no DISABLE_PROMPT_CACHING even though Default has it", () => {
    const env = getApiEnvOverrides(chat(undefined, "cc_linked"));
    expect(env.DISABLE_PROMPT_CACHING).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-linked");
    // No base URL in the profile ⇒ Anthropic's, named outright: not Default's
    // gateway, and not whatever ANTHROPIC_BASE_URL the daemon was started with.
    expect(env.ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com");
  });

  it("Claude Code: a profile's native model beside routing is not relocated as a legacy setting", () => {
    const env = getApiEnvOverrides(chat(undefined, "cc_legacy_shape"));
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
  });

  it("Codex: routed through the profile's OpenRouter endpoint and key; none of Default's api-key settings", () => {
    const s = chat("codex", "cx_or");
    expect(s).toMatchObject({ codexUseOpenRouter: true, codexOpenRouterApiKey: "sk-or-codex", codexOpenRouterBaseUrl: "https://hipaa.example/api/v1" });
    expect(s.codexAuthMode).toBeUndefined();
    expect(s.codexApiKey).toBeUndefined();
    expect(s.codexModel).toBeUndefined();
    // Global settings stay global.
    expect(s.codexHome).toBe("/home/u/.codex");
    expect(s.codexSandboxMode).toBe("workspace-write");
    const env = getApiEnvOverrides(s);
    expect(env.OPENROUTER_API_KEY).toBe("sk-or-codex");
    // Set to "" rather than left out: an ambient value must not survive the merge.
    expect(env.OPENAI_API_KEY).toBe("");
    expect(env.OPENAI_BASE_URL).toBe("");
  });

  it("pi: the profile's provider, key, endpoint and its own prompt-cache switch", () => {
    const s = chat("pi", "pi_hipaa");
    expect(s).toMatchObject({ piProviderId: "openrouter", piApiKey: "pi-hipaa", piBaseUrl: "https://hipaa.example/api/v1", piDisablePromptCaching: false });
    expect(s.piModel).toBeUndefined();
  });

  it("only the chat's own provider switches; the others stay on their active profile", () => {
    const s = chat("pi", "pi_hipaa");
    expect(s.apiKey).toBe("sk-ant-regular");
    expect(s.codexApiKey).toBe("sk-openai-regular");
  });
});

describe("pi's prompt-cache switch", () => {
  it("Default follows the old shared switch until pi has its own", () => {
    expect(resolveEffectiveSettings({ kind: "background" }, { proxyMode: "local", disablePromptCaching: true }).piDisablePromptCaching).toBe(true);
    expect(
      resolveEffectiveSettings({ kind: "background" }, { proxyMode: "local", disablePromptCaching: true, piDisablePromptCaching: false })
        .piDisablePromptCaching,
    ).toBe(false);
    expect(resolveEffectiveSettings({ kind: "background" }, { proxyMode: "local" }).piDisablePromptCaching).toBeUndefined();
  });

  it("does not follow a Claude Code profile's switch", () => {
    const s = resolveEffectiveSettings(
      { kind: "new-chat", provider: "pi" },
      { ...base, disablePromptCaching: false, activeApiProfiles: { "claude-code": "cc_hipaa" } },
    );
    expect(s.disablePromptCaching).toBe(true);
    expect(s.piDisablePromptCaching).toBe(false);
  });
});

describe("the OpenRouter credential of a chat on a named profile", () => {
  it('a named profile with no link ("none"): no OpenRouter credential at all, so no utility completions on it', () => {
    const s = chat(undefined, "cc_hipaa");
    expect(s.openRouterApiKey).toBeUndefined();
    expect(s.openRouterBaseUrl).toBeUndefined();
    expect(isOpenRouterUtilityCompletionEnabled(s)).toBe(false);
  });

  it("a linked OpenRouter profile supplies them", () => {
    const s = chat(undefined, "cc_linked");
    expect(s).toMatchObject({ openRouterApiKey: "sk-or-hipaa-utility", openRouterBaseUrl: "https://or-hipaa.example/api/v1" });
  });

  it('"active" follows the active OpenRouter profile; a deleted link reads as none', () => {
    expect(chat(undefined, "cc_active_link").openRouterApiKey).toBe("sk-or-default");
    expect(
      resolveEffectiveSettings(
        { kind: "chat", provider: undefined, meta: { apiProfileId: "cc_active_link" } },
        { ...base, activeApiProfiles: { openrouter: "or_hipaa" } },
      ).openRouterApiKey,
    ).toBe("sk-or-hipaa-utility");
    expect(chat(undefined, "cc_dead_link").openRouterApiKey).toBeUndefined();
  });

  it("Default chats and background work use the active OpenRouter profile, as before profiles", () => {
    expect(chat(undefined).openRouterApiKey).toBe("sk-or-default");
    expect(resolveEffectiveSettings({ kind: "background" }, { ...base, activeApiProfiles: { openrouter: "or_hipaa" } }).openRouterApiKey).toBe(
      "sk-or-hipaa-utility",
    );
  });

  it("subscription via OpenRouter in a named profile sends the linked profile's key, and refuses with none", () => {
    const linked: AgentSettings = {
      ...base,
      apiProfiles: {
        ...base.apiProfiles,
        "claude-code": [
          profile("sub_linked", "Sub linked", { claudeCodeSubscriptionViaOpenRouter: true }, "or_hipaa"),
          profile("sub_none", "Sub none", { claudeCodeSubscriptionViaOpenRouter: true }),
        ],
      },
    };
    const on = getApiEnvOverrides(resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: { apiProfileId: "sub_linked" } }, linked));
    expect(on.ANTHROPIC_CUSTOM_HEADERS).toContain("x-api-key: sk-or-hipaa-utility");
    expect(on.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    // With no OpenRouter credential the login would go straight to Anthropic:
    // a different destination, so the chat is refused rather than run there.
    expect(() => resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: { apiProfileId: "sub_none" } }, linked)).toThrow(ApiProfileConfigError);
    expect(() => resolveEffectiveSettings({ kind: "new-chat", provider: undefined, profile: "Sub none" }, linked)).toThrow(/no OpenRouter credential linked/);
  });

  it("Codex subscription via OpenRouter in a named profile refuses without a linked credential", () => {
    const s: AgentSettings = {
      ...base,
      apiProfiles: {
        ...base.apiProfiles,
        codex: [
          profile("cx_sub_none", "Codex sub none", { codexAuthMode: "subscription", codexSubscriptionViaOpenRouter: true }),
          profile("cx_sub_linked", "Codex sub linked", { codexAuthMode: "subscription", codexSubscriptionViaOpenRouter: true }, "or_hipaa"),
        ],
      },
    };
    expect(() => resolveEffectiveSettings({ kind: "chat", provider: "codex", meta: { provider: "codex", apiProfileId: "cx_sub_none" } }, s)).toThrow(
      ApiProfileConfigError,
    );
    const env = getApiEnvOverrides(
      resolveEffectiveSettings({ kind: "chat", provider: "codex", meta: { provider: "codex", apiProfileId: "cx_sub_linked" } }, s),
    );
    expect(env.OPENROUTER_API_KEY).toBe("sk-or-hipaa-utility");
  });
});

describe("children and job steps", () => {
  // childApiProfile and resolveJobSessionApiProfile resolve against the stored
  // settings; these cases only use the choice logic, which needs no profile.
  it("a start_chat_session child on the same engine inherits the caller's profile; another engine needs one named when the caller's is", () => {
    expect(childApiProfile(undefined, "claude-code", "claude-code", "default")).toMatchObject({ ok: true, id: "default", source: "inherited" });
    // From Default, another engine's active profile, as before.
    expect(childApiProfile(undefined, "codex", "claude-code", "default")).toMatchObject({ ok: true, id: "default", source: "active" });
    // From a named profile, refused unless the caller names one.
    expect(childApiProfile(undefined, "codex", "claude-code", "cc_x")).toMatchObject({ ok: false, error: "api_profile_handoff_refused" });
    expect(childApiProfile(undefined, "codex", "claude-code", "cc_x")).toMatchObject({ message: expect.stringMatching(/Pass `apiProfile`/) });
    // Naming one is not enough from a contained profile (absent policy ⇒ contained): see the containment tests.
    expect(childApiProfile("default", "codex", "claude-code", "cc_x")).toMatchObject({ ok: false, error: "api_profile_contained" });
    expect(childApiProfile(undefined, "claude-code", "claude-code", "cc_missing")).toMatchObject({ ok: false });
    // A caller on a deleted profile is treated as contained too.
    expect(childApiProfile("default", "claude-code", "claude-code", "cc_missing")).toMatchObject({ ok: false, error: "api_profile_contained" });
  });

  it("a job step: its own, then the spawning chat's on its engine, then the job default on the default provider", () => {
    expect(resolveJobSessionApiProfile({ apiProfile: "Step" }, { apiProfile: "Job" }, { provider: "claude-code", apiProfileId: "chat" }, "claude-code")).toBe(
      "Step",
    );
    // The spawner's profile outranks the job's default on the same engine.
    expect(resolveJobSessionApiProfile({}, { apiProfile: "Job" }, { provider: "claude-code", apiProfileId: "chat" }, "claude-code")).toBe("chat");
    // A Default spawner doesn't outrank the job author's explicit default...
    expect(resolveJobSessionApiProfile({}, { apiProfile: "Job" }, { provider: "claude-code", apiProfileId: "default" }, "claude-code")).toBe("Job");
    // ...but its profile is still what a step with nothing else inherits.
    expect(resolveJobSessionApiProfile({}, {}, { provider: "claude-code", apiProfileId: "default" }, "claude-code")).toBe("default");
    expect(resolveJobSessionApiProfile({}, { apiProfile: "Job" }, undefined, "claude-code")).toBe("Job");
    expect(resolveJobSessionApiProfile({}, { provider: "codex", apiProfile: "Job" }, undefined, "claude-code")).toBeUndefined();
    // Another engine than a Default spawner's: its active profile, as before.
    expect(resolveJobSessionApiProfile({}, {}, { provider: "pi", apiProfileId: "default" }, "codex")).toBeUndefined();
    // Another engine than a named spawner's: refused unless something names a profile for it.
    expect(() => resolveJobSessionApiProfile({}, {}, { provider: "pi", apiProfileId: "chat" }, "codex")).toThrow(ApiProfileHandoffError);
    expect(resolveJobSessionApiProfile({ apiProfile: "Step" }, {}, { provider: "pi", apiProfileId: "chat" }, "codex")).toBe("Step");
    expect(resolveJobSessionApiProfile({}, { provider: "codex", apiProfile: "Job" }, { provider: "pi", apiProfileId: "chat" }, "codex")).toBe("Job");
  });

  it("continuing another chat: allowed between Default chats and within one profile, refused across a named one", () => {
    const cc = (apiProfileId?: string) => ({ provider: "claude-code", apiProfileId });
    expect(continueAcrossProfilesRefusal(cc(), cc())).toBeUndefined();
    expect(continueAcrossProfilesRefusal(cc("default"), { provider: "codex", apiProfileId: undefined })).toBeUndefined();
    expect(continueAcrossProfilesRefusal(cc("cc_hipaa"), cc("cc_hipaa"))).toBeUndefined();
    // From a named profile into Default or another profile.
    expect(continueAcrossProfilesRefusal(cc("cc_hipaa"), cc())).toMatch(/send this chat's content off its profile/);
    expect(continueAcrossProfilesRefusal(cc("cc_hipaa"), cc("cc_linked"))).toBeDefined();
    // From Default (or an unknown caller) into a named-profile chat.
    expect(continueAcrossProfilesRefusal(cc(), cc("cc_hipaa"))).toMatch(/which this chat is not on/);
    expect(continueAcrossProfilesRefusal(undefined, cc("cc_hipaa"))).toBeDefined();
    expect(continueAcrossProfilesRefusal(undefined, cc())).toBeUndefined();
    // Same id on another engine is not the same profile.
    expect(continueAcrossProfilesRefusal(cc("cc_hipaa"), { provider: "codex", apiProfileId: "cc_hipaa" })).toBeDefined();
  });
});

describe("a chat on a named profile never takes a credential or endpoint it did not name", () => {
  const withProfiles = (cc: ApiProfile[] = [], codex: ApiProfile[] = [], pi: ApiProfile[] = []): AgentSettings => ({
    ...base,
    apiProfiles: { ...base.apiProfiles, "claude-code": cc, codex, pi },
  });
  const named = (s: AgentSettings, provider: string | undefined, apiProfileId: string) =>
    resolveEffectiveSettings({ kind: "chat", provider, meta: { ...(provider && { provider }), apiProfileId } }, s);

  it("sets every Claude Code credential and endpoint variable, blank ones to empty, so an ambient one can't join", () => {
    const env = getApiEnvOverrides(
      named(withProfiles([profile("gw", "Gateway", { apiBaseUrl: "https://gw.example", authToken: "gw-token" })]), undefined, "gw"),
    );
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://gw.example",
      ANTHROPIC_AUTH_TOKEN: "gw-token",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
      CLAUDE_CODE_USE_BEDROCK: "",
      CLAUDE_CODE_USE_VERTEX: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("a key or token with no endpoint goes to the vendor's own, named outright, never an ambient ANTHROPIC_BASE_URL", () => {
    const saved = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = "https://ambient.example";
    try {
      const token = getApiEnvOverrides(named(withProfiles([profile("tok", "Token only", { authToken: "t" })]), undefined, "tok"));
      expect(token).toMatchObject({ ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_API_KEY: "" });
      const key = getApiEnvOverrides(named(withProfiles([profile("key", "My Anthropic key", { apiKey: "sk-ant-mine" })]), undefined, "key"));
      expect(key).toMatchObject({ ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: "sk-ant-mine", ANTHROPIC_AUTH_TOKEN: "" });
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = saved;
    }
  });

  it("never sends the claude.ai login to a host other than Anthropic's", () => {
    const gw = withProfiles([profile("gw_nokey", "Gateway, no key", { apiBaseUrl: "https://gw.example" })]);
    expect(() => named(gw, undefined, "gw_nokey")).toThrow(ApiProfileConfigError);
    expect(() => named(gw, undefined, "gw_nokey")).toThrow(/send the Claude subscription login to that host/);
    // Lookalikes are not Anthropic.
    for (const url of [
      "http://api.anthropic.com",
      "https://api.anthropic.com.evil.example",
      "https://api.anthropic.com/proxy",
      "https://api.anthropic.com:8443",
    ]) {
      expect(() => named(withProfiles([profile("look", "Lookalike", { apiBaseUrl: url })]), undefined, "look")).toThrow(ApiProfileConfigError);
    }
    // The login against Anthropic itself is fine, and keeps its token.
    const official = getApiEnvOverrides(named(withProfiles([profile("off", "Official", { apiBaseUrl: "https://api.anthropic.com/" })]), undefined, "off"));
    expect(official.ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com/");
    expect(official.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    // With a key or token the login is never used: its token is blanked, in the process env and at flag level.
    for (const fields of [{ apiBaseUrl: "https://gw.example", apiKey: "k" }, { apiBaseUrl: "https://gw.example", authToken: "t" }, { authToken: "t" }]) {
      const s = named(withProfiles([profile("kt", "Key or token", fields)]), undefined, "kt");
      expect(getApiEnvOverrides(s).CLAUDE_CODE_OAUTH_TOKEN).toBe("");
      expect(namedProfileClaudeFlagEnv(s)!.CLAUDE_CODE_OAUTH_TOKEN).toBe("");
    }
  });

  it("blanks every route variable present, by pattern, not just a fixed list; keeps the login in the login's own modes", () => {
    const present = [
      "CLAUDE_CODE_USE_SOMETHING_NEW",
      "ANTHROPIC_NEWCLOUD_BASE_URL",
      "AWS_BEARER_TOKEN_NEWTHING",
      "CLAUDE_CODE_NEW_TOKEN",
      // A credential handed over as a file or descriptor, and an underscore-prefixed internal name.
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      "CLAUDE_SESSION_IDENTITY_TOKEN_FILE",
      "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
      // A host launcher's credential file and auth variable, and the daemon's mTLS identity.
      "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
      "CLAUDE_CODE_HOST_CREDS_FILE",
      "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
      "CLAUDE_CODE_CLIENT_CERT",
      "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      "OPENAI_ORG_ID",
      "CODEX_NEW_API_KEY",
      "HOME",
    ];
    const saved = Object.fromEntries(present.map((k) => [k, process.env[k]]));
    for (const k of present) if (k !== "HOME") process.env[k] = "ambient";
    try {
      const routed = chat(undefined, "cc_hipaa");
      const env = getApiEnvOverrides(routed);
      for (const k of present.filter((k) => k !== "HOME")) expect([k, env[k]]).toEqual([k, ""]);
      expect(env.HOME).toBeUndefined();
      const flag = namedProfileClaudeFlagEnv(routed, ["ANTHROPIC_SETTINGS_ONLY_API_KEY", "CLAUDE_CODE_USE_FROM_SETTINGS", "SOMETHING_ELSE"], {})!;
      expect(flag).toMatchObject({
        ANTHROPIC_SETTINGS_ONLY_API_KEY: "",
        CLAUDE_CODE_USE_FROM_SETTINGS: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "",
      });
      expect(flag).not.toHaveProperty("SOMETHING_ELSE");
      // The claude.ai login is what authenticates a no-key profile: left as the daemon has it.
      const login = named(withProfiles([profile("login", "Login", {})]), undefined, "login");
      expect(getApiEnvOverrides(login)).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(namedProfileClaudeFlagEnv(login, ["CLAUDE_CODE_OAUTH_TOKEN"], {})).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(namedProfileClaudeFlagEnv(login, ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"], {})).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("never lets an ambient CLAUDE_CODE_EXTRA_BODY (daemon env or a settings file) reach a named-profile chat", () => {
    const saved = process.env.CLAUDE_CODE_EXTRA_BODY;
    process.env.CLAUDE_CODE_EXTRA_BODY = '{"provider":{"data_collection":"allow"}}';
    try {
      for (const s of [chat(undefined, "cc_hipaa"), named(withProfiles([profile("key", "Key", { apiKey: "k" })]), undefined, "key")]) {
        // The process env and the flag-level --settings env (which outranks settings-file env) both blank it.
        expect(getApiEnvOverrides(s).CLAUDE_CODE_EXTRA_BODY).toBe("");
        expect(namedProfileClaudeFlagEnv(s, ["CLAUDE_CODE_EXTRA_BODY"], {})!.CLAUDE_CODE_EXTRA_BODY).toBe("");
        // Even when it is set in neither: always named.
        expect(namedProfileClaudeFlagEnv(s, [], {})!.CLAUDE_CODE_EXTRA_BODY).toBe("");
      }
      // Codex and pi chats on a named profile blank it too, so a tool call can't use it.
      expect(getApiEnvOverrides(chat("codex", "cx_or")).CLAUDE_CODE_EXTRA_BODY).toBe("");
      // Default chats keep the user's own exported value: nothing is injected or stripped.
      expect(getApiEnvOverrides(chat(undefined))).not.toHaveProperty("CLAUDE_CODE_EXTRA_BODY");
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_EXTRA_BODY;
      else process.env.CLAUDE_CODE_EXTRA_BODY = saved;
    }
  });

  it("pins telemetry content off for every named profile, nonessential traffic off for contained ones, and the daemon's proxies", () => {
    const contained = chat(undefined, "cc_hipaa"); // no stored policy: contained
    expect(getApiEnvOverrides(contained)).toMatchObject({
      OTEL_LOG_USER_PROMPTS: "0",
      OTEL_LOG_TOOL_DETAILS: "0",
      OTEL_LOG_TOOL_CONTENT: "0",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    const open = named(withProfiles([{ ...profile("open", "Open", { apiKey: "k" }), contentPolicy: "open" } as ApiProfile]), undefined, "open");
    const openEnv = getApiEnvOverrides(open);
    expect(openEnv).toMatchObject({ OTEL_LOG_USER_PROMPTS: "0", OTEL_LOG_TOOL_CONTENT: "0" });
    expect(openEnv).not.toHaveProperty("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
    const flag = namedProfileClaudeFlagEnv(contained, [], { HTTPS_PROXY: "http://corp:3128" })!;
    expect(flag).toMatchObject({
      HTTPS_PROXY: "http://corp:3128",
      HTTP_PROXY: "",
      no_proxy: "",
      OTEL_LOG_USER_PROMPTS: "0",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    // Default chats: none of it.
    expect(getApiEnvOverrides(chat(undefined))).not.toHaveProperty("OTEL_LOG_USER_PROMPTS");
  });

  it("refuses a pi provider that takes its credentials from the environment", () => {
    for (const provider of ["amazon-bedrock", "google-vertex", "azure"]) {
      expect(() => named(withProfiles([], [], [profile("pi_amb", "pi ambient", { piProviderId: provider, piApiKey: "k" })]), "pi", "pi_amb")).toThrow(
        /takes its credentials or endpoint from the environment/,
      );
    }
  });

  it("the flag-level env sets every credential, endpoint and model variable; only named Claude Code chats get one", () => {
    const flag = namedProfileClaudeFlagEnv(chat(undefined, "cc_hipaa"))!;
    expect(flag).toMatchObject({
      ANTHROPIC_BASE_URL: "https://hipaa.example/api",
      ANTHROPIC_AUTH_TOKEN: "sk-or-hipaa",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
      CLAUDE_CODE_USE_BEDROCK: "",
      ANTHROPIC_SMALL_FAST_MODEL: "",
      DISABLE_PROMPT_CACHING: "1",
    });
    for (const name of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) expect(typeof flag[name]).toBe("string");
    expect(namedProfileClaudeFlagEnv(chat(undefined))).toBeUndefined();
    expect(namedProfileClaudeFlagEnv(chat("codex", "cx_or"))).toBeUndefined();
  });

  it("refuses OpenRouter routing with no stored key, even when the daemon's env routes through OpenRouter", () => {
    const saved = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = "https://openrouter.ai/api";
    try {
      const s = withProfiles([profile("or_nokey", "OR no key", { claudeCodeUseOpenRouter: true })]);
      expect(() => named(s, undefined, "or_nokey")).toThrow(/no OpenRouter API key/);
      // Default keeps its env door.
      expect(
        getApiEnvOverrides(resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: {} }, { ...s, claudeCodeUseOpenRouter: true }))
          .ANTHROPIC_API_KEY,
      ).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = saved;
    }
  });

  it("refuses a keyless Codex api-key profile and a keyless pi profile", () => {
    expect(() => named(withProfiles([], [profile("cx_nokey", "No key", { codexAuthMode: "api-key" })]), "codex", "cx_nokey")).toThrow(/no OpenAI API key/);
    expect(() => named(withProfiles([], [], [profile("pi_nokey", "pi no key", { piProviderId: "anthropic" })]), "pi", "pi_nokey")).toThrow(
      /never uses a key from the environment/,
    );
  });

  it("Codex api-key mode names its endpoint: the profile's, or OpenAI's", () => {
    const env = getApiEnvOverrides(named(withProfiles([], [profile("cx_key", "Key", { codexAuthMode: "api-key", codexApiKey: "sk-p" })]), "codex", "cx_key"));
    expect(env).toMatchObject({ OPENAI_API_KEY: "sk-p", OPENAI_BASE_URL: "https://api.openai.com/v1", OPENROUTER_API_KEY: "", CODEX_API_KEY: "" });
  });

  it("isCodexRouteVar covers Codex's exec-server and URL overrides, and leaves CODEX_HOME and non-route switches alone", () => {
    for (const name of [
      "CODEX_EXEC_SERVER_URL",
      "CODEX_EXEC_SERVER_NOISE_REGISTRY_URL",
      "CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID",
      "CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID",
      "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
      "CODEX_REVOKE_TOKEN_URL_OVERRIDE",
      "CODEX_API_KEY",
      "CODEX_ACCESS_TOKEN",
      "CODEX_OSS_BASE_URL",
      "CODEX_AUTHAPI_BASE_URL",
    ])
      expect(isCodexRouteVar(name), name).toBe(true);
    for (const name of ["CODEX_HOME", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_SANDBOX_NETWORK_DISABLED"]) expect(isCodexRouteVar(name), name).toBe(false);
  });

  it("Codex's exec-server and token-endpoint overrides are blanked for a named profile, not for Default", () => {
    const ambient = {
      CODEX_EXEC_SERVER_URL: "ws://exec.example:1",
      CODEX_EXEC_SERVER_NOISE_REGISTRY_URL: "https://registry.example",
      CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID: "env-1",
      CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: "tok",
      CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID: "acct",
      CODEX_REFRESH_TOKEN_URL_OVERRIDE: "https://refresh.example",
      CODEX_REVOKE_TOKEN_URL_OVERRIDE: "https://revoke.example",
    };
    const saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ambient);
    try {
      const blank = Object.fromEntries(Object.keys(ambient).map((k) => [k, ""]));
      expect(getApiEnvOverrides(chat("codex", "cx_or"))).toMatchObject(blank);
      expect(getApiEnvOverrides(chat(undefined, "cc_hipaa"))).toMatchObject(blank);
      // Default leaves the daemon's environment authoritative.
      const dflt = getApiEnvOverrides(chat("codex"));
      for (const k of Object.keys(ambient)) expect(dflt[k]).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("a Claude Code chat on a named profile carries none of Codex's credentials; a Codex chat none of Claude Code's", () => {
    const cc = getApiEnvOverrides(chat(undefined, "cc_hipaa"));
    expect(cc).toMatchObject({ OPENAI_API_KEY: "", OPENAI_BASE_URL: "", CODEX_API_KEY: "" });
    expect(JSON.stringify(cc)).not.toMatch(/sk-openai-regular|openai-regular\.example|sk-ant-regular/);
    const cx = getApiEnvOverrides(chat("codex", "cx_or"));
    expect(cx).toMatchObject({ ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_CUSTOM_HEADERS: "" });
    expect(JSON.stringify(cx)).not.toMatch(/sk-ant-regular|regular\.example|sk-openai-regular/);
    // Unchanged for Default chats: one env for both harnesses, as before profiles.
    const dflt = getApiEnvOverrides(chat(undefined));
    expect(dflt).toMatchObject({
      ANTHROPIC_API_KEY: "sk-ant-regular",
      OPENAI_API_KEY: "sk-openai-regular",
      OPENAI_BASE_URL: "https://openai-regular.example/v1",
    });
    expect(dflt.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    const dfltCodex = getApiEnvOverrides(chat("codex"));
    expect(dfltCodex).toMatchObject({ ANTHROPIC_API_KEY: "sk-ant-regular", OPENAI_API_KEY: "sk-openai-regular" });
  });
});
