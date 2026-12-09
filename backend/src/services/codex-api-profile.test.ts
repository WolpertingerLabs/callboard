/**
 * A Codex chat on a named API profile: what actually reaches the Codex SDK —
 * the `new Codex(...)` options (`apiKey`, `baseUrl`, the injected
 * `[model_providers.openrouter]` config) and the subprocess env — comes from
 * the chat's profile, and a field the profile leaves blank is never filled in
 * from Default. Built by the production path (`buildCodexExtras` →
 * `translateCodexOptions`); only the config probe is stubbed, and it answers
 * from the real settings predicate so the routing decision stays real.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings, ApiProfile } from "shared";

vi.mock("./codex-execution-route.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./codex-execution-route.js")>();
  const { isCodexRoutedThroughOpenRouter, isCodexSubscriptionRoutedThroughOpenRouter } = await import("../agents/adapters/codex/codexAuth.js");
  return {
    ...real,
    resolveCodexExecutionRoute: async (settings: import("./effective-settings.js").EffectiveSettings) => {
      const injectedOpenRouter = isCodexRoutedThroughOpenRouter(settings);
      return {
        route: injectedOpenRouter ? "openrouter" : "codex",
        endpoint: injectedOpenRouter ? settings.codexOpenRouterBaseUrl : "https://api.openai.com/v1",
        injectedOpenRouter,
        subscriptionViaOpenRouter: !injectedOpenRouter && isCodexSubscriptionRoutedThroughOpenRouter(settings),
        uiAliasPresence: { "callboard-ui": false, callboard_ui: false },
        mcpServerNames: [],
        developerInstructions: null,
      };
    },
  };
});
vi.mock("./codex-sandbox-probe.js", () => ({ probeCodexSandboxProfile: async () => ({ supported: false }) }));

const { buildCodexExtras } = await import("./provider-session-options.js");
const { translateCodexOptions } = await import("../agents/adapters/codex/optionsAdapter.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");
const { getApiEnvOverrides } = await import("./agent-settings.js");

const profile = (id: string, fields: ApiProfile["fields"]): ApiProfile => ({ id, name: id, fields, createdAt: "", updatedAt: "" });

const base: AgentSettings = {
  proxyMode: "local",
  codexAuthMode: "api-key",
  codexApiKey: "sk-openai-regular",
  codexBaseUrl: "https://openai-regular.example/v1",
  codexModel: "gpt-regular",
  apiProfiles: {
    codex: [
      profile("cx_hipaa", {
        codexUseOpenRouter: true,
        codexOpenRouterApiKey: "sk-or-codex-hipaa",
        codexOpenRouterBaseUrl: "https://hipaa.example/api/v1",
        codexOpenRouterModel: "openai/gpt-hipaa",
      }),
      profile("cx_keyless", { codexAuthMode: "api-key" }),
      profile("cx_login", { codexAuthMode: "subscription" }),
      profile("cx_key", { codexAuthMode: "api-key", codexApiKey: "sk-openai-mine" }),
    ],
  },
};

const ALL_ALLOW = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
} as const;
const folder = mkdtempSync(join(tmpdir(), "callboard-codex-profile-"));

async function sdkOptionsFor(apiProfileId?: string) {
  const settings = resolveEffectiveSettings({ kind: "chat", provider: "codex", meta: { provider: "codex", ...(apiProfileId && { apiProfileId }) } }, base);
  const codex = await buildCodexExtras({
    agentSettings: settings,
    folder,
    chatModel: undefined,
    chatEffort: undefined,
    getDefaultPermissions: () => ALL_ALLOW,
    trackingId: "t",
    codexRoute: undefined,
  });
  // What claude.ts hands the adapter: the session env plus the extras.
  const env = getApiEnvOverrides(settings);
  return { env, ...translateCodexOptions({ codex, env, cwd: folder }) };
}

describe("a Codex chat on a named profile", () => {
  it("routes through the profile's OpenRouter endpoint with its key and model, and none of Default's api-key settings", async () => {
    const { codexOpts, env, model } = await sdkOptionsFor("cx_hipaa");
    expect(codexOpts.config?.model_provider).toBe("openrouter");
    expect((codexOpts.config?.model_providers as Record<string, Record<string, unknown>>).openrouter).toMatchObject({
      base_url: "https://hipaa.example/api/v1",
      env_key: "OPENROUTER_API_KEY",
      wire_api: "responses",
    });
    expect(env.OPENROUTER_API_KEY).toBe("sk-or-codex-hipaa");
    expect(codexOpts.env?.OPENROUTER_API_KEY).toBe("sk-or-codex-hipaa");
    expect(model).toBe("openai/gpt-hipaa");
    expect(codexOpts.apiKey).toBeUndefined();
    expect(codexOpts.baseUrl).toBeUndefined();
    expect(JSON.stringify({ codexOpts, env })).not.toMatch(/sk-openai-regular|openai-regular\.example|gpt-regular/);
  });

  it("a profile in api-key mode without a key refuses to start rather than borrow Default's key", async () => {
    await expect(sdkOptionsFor("cx_keyless")).rejects.toThrow(/is in API-key mode but has no OpenAI API key/);
  });

  it("a native-mode profile pins its endpoints on the command line, so a global config.toml can't redirect it", async () => {
    const login = (await sdkOptionsFor("cx_login")).codexOpts.config;
    expect(login).toMatchObject({
      model_provider: "openai",
      openai_base_url: "https://chatgpt.com/backend-api/codex",
      chatgpt_base_url: "https://chatgpt.com/backend-api/",
    });
    // Every named profile keeps prompts out of a config.toml telemetry exporter.
    expect(login).toMatchObject({ otel: { log_user_prompt: false } });
    expect((await sdkOptionsFor("cx_hipaa")).codexOpts.config).toMatchObject({ otel: { log_user_prompt: false } });
    const key = await sdkOptionsFor("cx_key");
    expect(key.codexOpts.config).toMatchObject({ model_provider: "openai", openai_base_url: "https://api.openai.com/v1" });
    expect(key.codexOpts.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("control: a Default chat runs api-key mode on Default's key and endpoint", async () => {
    const { codexOpts, model } = await sdkOptionsFor();
    expect(codexOpts.apiKey).toBe("sk-openai-regular");
    expect(codexOpts.baseUrl).toBe("https://openai-regular.example/v1");
    expect(model).toBe("gpt-regular");
    expect(codexOpts.config?.model_providers).toBeUndefined();
    // Default leaves the user's config.toml in charge, as before profiles.
    for (const key of ["model_provider", "openai_base_url", "chatgpt_base_url", "otel"]) expect(codexOpts.config).not.toHaveProperty(key);
  });
});
