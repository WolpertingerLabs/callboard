/**
 * Claude Code's OpenRouter request parameters (`claudeCodeOpenRouterRequestParams`
 * → `CLAUDE_CODE_EXTRA_BODY`): only when routed through OpenRouter with a key,
 * keyed by the chat's main model, at flag level for Default chats so a
 * settings file can't replace it, and never from anywhere but the profile for
 * a named one.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings, ApiProfile } from "shared";

const root = mkdtempSync(join(tmpdir(), "callboard-or-params-"));
process.env.CALLBOARD_DATA_DIR = join(root, "data");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { getApiEnvOverrides, namedProfileClaudeFlagEnv, routedClaudeMainModel } = await import("./agent-settings.js");
const { resolveEffectiveSettings, effectiveSettingsForTest } = await import("./effective-settings.js");
const { apiProfileContributor } = await import("./api-profile-spawn.js");

const PARAMS = {
  "*": { provider: { zdr: true } },
  "anthropic/claude-sonnet-4.6": { provider: { order: ["anthropic"], allow_fallbacks: false } },
  "openai/gpt-5.5": { provider: { order: ["openai"] } },
};

const routed = (extra?: Partial<AgentSettings>): AgentSettings => ({
  proxyMode: "local",
  claudeCodeUseOpenRouter: true,
  claudeCodeOpenRouterApiKey: "sk-or-test",
  claudeCodeOpenRouterModel: "anthropic/claude-sonnet-4.6",
  claudeCodeOpenRouterHaikuModel: "anthropic/claude-haiku-4.5",
  claudeCodeOpenRouterOpusModel: "openai/gpt-5.5",
  claudeCodeOpenRouterRequestParams: PARAMS,
  ...extra,
});

const body = (env: Record<string, string | undefined>) => (env.CLAUDE_CODE_EXTRA_BODY ? JSON.parse(env.CLAUDE_CODE_EXTRA_BODY) : env.CLAUDE_CODE_EXTRA_BODY);

const savedAmbient = process.env.CLAUDE_CODE_EXTRA_BODY;
afterEach(() => {
  if (savedAmbient === undefined) delete process.env.CLAUDE_CODE_EXTRA_BODY;
  else process.env.CLAUDE_CODE_EXTRA_BODY = savedAmbient;
});

describe("CLAUDE_CODE_EXTRA_BODY on the Default profile", () => {
  it("is '*' merged with the main model's entry when routed through OpenRouter", () => {
    expect(body(getApiEnvOverrides(effectiveSettingsForTest(routed())))).toEqual({ provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } });
  });

  it("follows the chat's own model, and resolves a role alias through its routed slug", () => {
    const s = effectiveSettingsForTest(routed());
    expect(body(getApiEnvOverrides(s, { claudeModel: "openai/gpt-5.5" }))).toEqual({ provider: { zdr: true, order: ["openai"] } });
    expect(body(getApiEnvOverrides(s, { claudeModel: "opus" }))).toEqual({ provider: { zdr: true, order: ["openai"] } });
    expect(body(getApiEnvOverrides(s, { claudeModel: "haiku" }))).toEqual({ provider: { zdr: true } });
    expect(body(getApiEnvOverrides(s, { claudeModel: "anthropic/claude-sonnet-4.6[1m]" }))).toEqual({
      provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false },
    });
  });

  it("is never set outside OpenRouter-key routing: native, a manual gateway, or subscription via OpenRouter", () => {
    const params = { claudeCodeOpenRouterRequestParams: PARAMS };
    for (const settings of [
      { proxyMode: "local", ...params },
      { proxyMode: "local", apiBaseUrl: "https://gw.example", apiKey: "k", ...params },
      { proxyMode: "local", claudeCodeSubscriptionViaOpenRouter: true, openRouterApiKey: "sk-or", ...params },
    ] as AgentSettings[]) {
      expect(getApiEnvOverrides(effectiveSettingsForTest(settings))).not.toHaveProperty("CLAUDE_CODE_EXTRA_BODY");
    }
  });

  it("with no parameters, leaves the user's own exported value alone (nothing injected, nothing stripped)", () => {
    process.env.CLAUDE_CODE_EXTRA_BODY = '{"mine":1}';
    expect(getApiEnvOverrides(effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: undefined })))).not.toHaveProperty("CLAUDE_CODE_EXTRA_BODY");
    expect(getApiEnvOverrides(effectiveSettingsForTest({ proxyMode: "local" }))).not.toHaveProperty("CLAUDE_CODE_EXTRA_BODY");
  });

  it("with parameters, replaces an inherited value", () => {
    process.env.CLAUDE_CODE_EXTRA_BODY = '{"mine":1}';
    expect(body(getApiEnvOverrides(effectiveSettingsForTest(routed())))).toEqual({ provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } });
  });

  it("drops protected keys from a hand-edited value", () => {
    const env = getApiEnvOverrides(effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: { "*": { max_tokens: 1, zdr: true } } })));
    expect(body(env)).toEqual({ zdr: true });
  });
});

describe("routedClaudeMainModel", () => {
  it("prefers the chat's model, else ANTHROPIC_MODEL; role aliases resolve through the routed role variables", () => {
    const env = { ANTHROPIC_MODEL: "a/main", ANTHROPIC_DEFAULT_SONNET_MODEL: "a/sonnet", ANTHROPIC_DEFAULT_OPUS_MODEL: "a/opus" };
    expect(routedClaudeMainModel(undefined, env)).toBe("a/main");
    expect(routedClaudeMainModel("default", env)).toBe("a/main");
    expect(routedClaudeMainModel("Sonnet", env)).toBe("a/sonnet");
    expect(routedClaudeMainModel("opusplan", env)).toBe("a/opus");
    expect(routedClaudeMainModel("haiku", env)).toBeUndefined();
    expect(routedClaudeMainModel("x/y@preset/z", env)).toBe("x/y@preset/z");
    expect(routedClaudeMainModel(undefined, {})).toBeUndefined();
  });
});

describe("the flag-level env (beats settings-file env)", () => {
  const userDir = join(root, "user");
  mkdirSync(userDir, { recursive: true });
  // The user's own settings.json carries a body of its own: Claude Code would apply it over the process env.
  writeFileSync(join(userDir, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_EXTRA_BODY: '{"provider":{"data_collection":"allow"}}' } }));
  const ctx = (env: Record<string, string> = {}) => ({
    providerKind: "claude-code",
    cwd: root,
    env: () => ({ CLAUDE_CONFIG_DIR: userDir, ...env }),
    codeExecution: () => "allow" as const,
    mode: () => undefined,
  });

  it("a routed Default chat with parameters gets CLAUDE_CODE_EXTRA_BODY at flag level, for its current model, and nothing else", async () => {
    const s = effectiveSettingsForTest(routed());
    let model: string | undefined = "anthropic/claude-sonnet-4.6";
    const contributor = apiProfileContributor(
      () => s,
      () => model,
    );
    const out = await contributor.contribute(ctx());
    expect(out).toEqual({ authoritative: true, settings: { env: { CLAUDE_CODE_EXTRA_BODY: expect.any(String) } } });
    expect(body((out!.settings as { env: Record<string, string> }).env)).toEqual({ provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } });
    // A model switch between spawns picks the new model's entry.
    model = "openai/gpt-5.5";
    const next = await contributor.contribute(ctx());
    expect(body((next!.settings as { env: Record<string, string> }).env)).toEqual({ provider: { zdr: true, order: ["openai"] } });
  });

  it("a Default chat that is not routed, or has no parameters, gets nothing: the user's own value stays theirs", async () => {
    for (const settings of [
      { proxyMode: "local", claudeCodeOpenRouterRequestParams: PARAMS } as AgentSettings,
      routed({ claudeCodeOpenRouterRequestParams: undefined }),
    ]) {
      expect(await apiProfileContributor(() => effectiveSettingsForTest(settings)).contribute(ctx())).toBeUndefined();
    }
  });

  describe("named profiles", () => {
    const withProfile = (fields: ApiProfile["fields"]): AgentSettings => ({
      ...routed({ claudeCodeOpenRouterRequestParams: { "*": { provider: { data_collection: "allow" } } } }),
      apiProfiles: { "claude-code": [{ id: "prof_or", name: "OR", fields, createdAt: "", updatedAt: "" } as ApiProfile] },
    });
    const named = (s: AgentSettings) => resolveEffectiveSettings({ kind: "chat", provider: undefined, meta: { apiProfileId: "prof_or" } }, s);
    const routedFields = {
      claudeCodeUseOpenRouter: true,
      claudeCodeOpenRouterApiKey: "sk-or-profile",
      claudeCodeOpenRouterModel: "anthropic/claude-sonnet-4.6",
    };

    it("carries the profile's own parameters in the process env and at flag level, never Default's", async () => {
      const s = named(withProfile({ ...routedFields, claudeCodeOpenRouterRequestParams: { "*": { provider: { zdr: true } } } }));
      expect(body(getApiEnvOverrides(s))).toEqual({ provider: { zdr: true } });
      expect(body(namedProfileClaudeFlagEnv(s, [], {})!)).toEqual({ provider: { zdr: true } });
      const out = await apiProfileContributor(() => s).contribute(ctx());
      expect(body((out!.settings as { env: Record<string, string> }).env)).toEqual({ provider: { zdr: true } });
    });

    it("with none of its own, blanks it everywhere — Default's parameters, the daemon env and settings.json never apply", async () => {
      process.env.CLAUDE_CODE_EXTRA_BODY = '{"provider":{"data_collection":"allow"}}';
      const s = named(withProfile(routedFields));
      expect(getApiEnvOverrides(s).CLAUDE_CODE_EXTRA_BODY).toBe("");
      const out = await apiProfileContributor(() => s).contribute(ctx({ CLAUDE_CODE_EXTRA_BODY: "ambient" }));
      expect((out!.settings as { env: Record<string, string> }).env.CLAUDE_CODE_EXTRA_BODY).toBe("");
    });

    it("a profile that isn't routed through OpenRouter never sends its parameters", () => {
      const s = named(withProfile({ apiKey: "sk-ant", claudeCodeOpenRouterRequestParams: { "*": { provider: { zdr: true } } } }));
      expect(getApiEnvOverrides(s).CLAUDE_CODE_EXTRA_BODY).toBe("");
      expect(namedProfileClaudeFlagEnv(s, [], {})!.CLAUDE_CODE_EXTRA_BODY).toBe("");
    });
  });
});
