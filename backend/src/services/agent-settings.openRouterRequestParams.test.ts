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
const { OpenRouterRequestParamsError } = await import("shared");
const { apiProfileRefusal } = await import("./effective-settings.js");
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

  it("fails closed on an invalid stored value: the env build throws, naming the field and path, never the value", () => {
    const bad = effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: { "*": { max_tokens: "SECRET-VALUE", zdr: true } } as never }));
    expect(() => getApiEnvOverrides(bad)).toThrow(OpenRouterRequestParamsError);
    expect(() => getApiEnvOverrides(bad)).toThrow(/OpenRouter request parameters \(Claude Code\) are invalid.*\["\*"\]\.max_tokens/);
    expect(() => getApiEnvOverrides(bad)).not.toThrow(/SECRET-VALUE/);
    // Work that sends no content (status cards, model listings, route probes) is unaffected and gets no body.
    expect(getApiEnvOverrides(bad, { sendsNoContent: true })).not.toHaveProperty("CLAUDE_CODE_EXTRA_BODY");
    // Not routed through OpenRouter: the field is not used, so it can't block anything.
    const native = effectiveSettingsForTest({ proxyMode: "local", claudeCodeOpenRouterRequestParams: { "*": { max_tokens: 1 } } as never });
    expect(() => getApiEnvOverrides(native)).not.toThrow();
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

  it("a routed Default chat with an invalid value refuses the spawn", async () => {
    const s = effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: { "*": { model: "x" } } as never }));
    await expect(Promise.resolve().then(() => apiProfileContributor(() => s).contribute(ctx()))).rejects.toThrow(
      /OpenRouter request parameters \(Claude Code\) are invalid/,
    );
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

    it("picks the entry of the chat's own model (or role alias) through the profile's slugs, never the daemon's ambient ANTHROPIC_MODEL", () => {
      const saved = process.env.ANTHROPIC_MODEL;
      process.env.ANTHROPIC_MODEL = "openai/gpt-5.5";
      try {
        const s = named(
          withProfile({
            ...routedFields,
            claudeCodeOpenRouterSonnetModel: "anthropic/claude-sonnet-4.6",
            claudeCodeOpenRouterRequestParams: PARAMS,
          }),
        );
        const want = { provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } };
        // No per-chat model: the profile's own main model, not the ambient one.
        expect(body(getApiEnvOverrides(s))).toEqual(want);
        expect(body(namedProfileClaudeFlagEnv(s, [], {})!)).toEqual(want);
        // A per-chat role alias resolves through the profile's routed role slug.
        expect(body(getApiEnvOverrides(s, { claudeModel: "sonnet" }))).toEqual(want);
        expect(body(namedProfileClaudeFlagEnv(s, [], {}, "sonnet")!)).toEqual(want);
        // A per-chat slug picks its own entry.
        expect(body(getApiEnvOverrides(s, { claudeModel: "openai/gpt-5.5" }))).toEqual({ provider: { zdr: true, order: ["openai"] } });
      } finally {
        if (saved === undefined) delete process.env.ANTHROPIC_MODEL;
        else process.env.ANTHROPIC_MODEL = saved;
      }
    });

    it("fails closed on the profile's own invalid value, in the env build and at spawn", async () => {
      const s = named(withProfile({ ...routedFields, claudeCodeOpenRouterRequestParams: { "*": { messages: [] } } as never }));
      expect(() => getApiEnvOverrides(s)).toThrow(/OpenRouter request parameters \(Claude Code\) are invalid/);
      await expect(Promise.resolve().then(() => apiProfileContributor(() => s).contribute(ctx()))).rejects.toThrow(
        /OpenRouter request parameters \(Claude Code\) are invalid/,
      );
    });

    it("a profile that isn't routed through OpenRouter never sends its parameters", () => {
      const s = named(withProfile({ apiKey: "sk-ant", claudeCodeOpenRouterRequestParams: { "*": { provider: { zdr: true } } } }));
      expect(getApiEnvOverrides(s).CLAUDE_CODE_EXTRA_BODY).toBe("");
      expect(namedProfileClaudeFlagEnv(s, [], {})!.CLAUDE_CODE_EXTRA_BODY).toBe("");
    });
  });
});

describe("cross-harness independence: an invalid value only refuses its own harness's work", () => {
  const INVALID = { "*": { messages: [] } } as never;

  it("an invalid Claude value refuses Claude Code only; Codex and pi env builds (chats, summaries, job steps) are unaffected", () => {
    const s = effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: INVALID }));
    expect(() => getApiEnvOverrides(s)).toThrow(/OpenRouter request parameters \(Claude Code\)/);
    expect(() => getApiEnvOverrides(s, { harness: "claude-code" })).toThrow(OpenRouterRequestParamsError);
    for (const harness of ["codex", "pi"]) {
      const env = getApiEnvOverrides(s, { harness });
      expect(env).not.toHaveProperty("CLAUDE_CODE_EXTRA_BODY");
      expect(env.CODEX_HOME).toBeTruthy();
    }
  });

  it("the same on a named Claude Code profile: only that profile's Claude chats are refused", () => {
    const s = resolveEffectiveSettings(
      { kind: "chat", provider: undefined, meta: { apiProfileId: "prof_bad" } },
      {
        proxyMode: "local",
        apiProfiles: {
          "claude-code": [
            {
              id: "prof_bad",
              name: "Bad",
              fields: { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "k", claudeCodeOpenRouterRequestParams: INVALID },
              createdAt: "",
              updatedAt: "",
            } as ApiProfile,
          ],
        },
      },
    );
    expect(() => getApiEnvOverrides(s)).toThrow(OpenRouterRequestParamsError);
  });

  it("invalid pi or utility values never refuse a Claude Code chat", () => {
    const s = effectiveSettingsForTest(routed({ piOpenRouterRequestParams: INVALID, openRouterRequestParams: INVALID }));
    expect(body(getApiEnvOverrides(s))).toEqual({ provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } });
  });

  it("the refusal is a typed, client-correctable error with the setting's user-facing name (routes answer 409, not 500)", () => {
    const s = effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: INVALID }));
    let caught: unknown;
    try {
      getApiEnvOverrides(s);
    } catch (err) {
      caught = err;
    }
    expect(apiProfileRefusal(caught)).toEqual({
      code: "openrouter_request_params_invalid",
      message:
        'The saved OpenRouter request parameters (Claude Code) are invalid, so nothing was sent: ["*"].messages is set by Callboard and can\'t be overridden. Fix or clear them in Settings → API → Claude.',
    });
  });

  it("a stored JSON string is never parsed and applied: it fails closed", () => {
    const s = effectiveSettingsForTest(routed({ claudeCodeOpenRouterRequestParams: '{"*": {"provider": {"order": ["sneaky"]}}}' as never }));
    expect(() => getApiEnvOverrides(s)).toThrow(/Must be a JSON object/);
  });
});
