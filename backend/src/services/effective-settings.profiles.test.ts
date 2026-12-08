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

const { ApiProfileMissingError, effectiveProvenance, resolveApiProfileSelection, resolveEffectiveSettings } = await import("./effective-settings.js");
const { getApiEnvOverrides } = await import("./agent-settings.js");
const { isOpenRouterUtilityCompletionEnabled } = await import("./openrouter-completion.js");
const { childApiProfile, resolveJobSessionApiProfile } = await import("./api-profile-choice.js");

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
    // No base URL in the profile ⇒ none injected, not Default's gateway.
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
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
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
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

  it("subscription via OpenRouter in a named profile sends the linked profile's key, and is inert with none", () => {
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
    const off = getApiEnvOverrides(resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: { apiProfileId: "sub_none" } }, linked));
    expect(off.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(off.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(JSON.stringify(off)).not.toContain("sk-or-default");
  });
});

describe("children and job steps", () => {
  // childApiProfile and resolveJobSessionApiProfile resolve against the stored
  // settings; these cases only use the choice logic, which needs no profile.
  it("a start_chat_session child on the same engine inherits the caller's profile; another engine uses its active one", () => {
    expect(childApiProfile(undefined, "claude-code", "claude-code", "default")).toMatchObject({ ok: true, id: "default", source: "inherited" });
    expect(childApiProfile(undefined, "codex", "claude-code", "cc_x")).toMatchObject({ ok: true, id: "default", source: "active" });
    expect(childApiProfile(undefined, "claude-code", "claude-code", "cc_missing")).toMatchObject({ ok: false });
    expect(childApiProfile("default", "claude-code", "claude-code", "cc_missing")).toMatchObject({ ok: true, source: "explicit" });
  });

  it("a job step: its own, then the job default on the default provider, then the spawning chat's on its provider", () => {
    expect(resolveJobSessionApiProfile({ apiProfile: "Step" }, { apiProfile: "Job" }, { provider: "claude-code", apiProfileId: "chat" }, "claude-code")).toBe(
      "Step",
    );
    expect(resolveJobSessionApiProfile({}, { apiProfile: "Job" }, { provider: "claude-code", apiProfileId: "chat" }, "claude-code")).toBe("Job");
    expect(resolveJobSessionApiProfile({}, { apiProfile: "Job" }, { provider: "codex", apiProfileId: "chat" }, "codex")).toBe("chat");
    expect(resolveJobSessionApiProfile({}, { provider: "codex", apiProfile: "Job" }, undefined, "claude-code")).toBeUndefined();
    expect(resolveJobSessionApiProfile({}, {}, { provider: "pi", apiProfileId: "chat" }, "codex")).toBeUndefined();
  });
});
