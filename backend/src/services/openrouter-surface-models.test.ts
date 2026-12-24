/**
 * Whose key lists the models, and what fills Claude Code's blank role models.
 * Real settings file, real resolver and env builders, real HTTP servers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings } from "shared";
import { FakeGateway, loopbackOnlyFetch, rawModel, type GatewayRequest } from "./__fixtures__/openrouter-gateway.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-surface-models-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const { resolveEffectiveSettings } = await import("./effective-settings.js");
const { getApiEnvOverrides } = await import("./agent-settings.js");
const { openRouterModelSource, resolveOpenRouterModelSource } = await import("./openrouter-model-source.js");
const { claudeRoleDefaults, getSurfaceCatalog, warmClaudeRoleDefaults } = await import("./openrouter-surface-models.js");
const { resetKeyListsForTesting, setKeyListTimingForTesting } = await import("./openrouter-key-models.js");
const { refreshOpenRouterModelsCache, resetOpenRouterModelsCacheForTesting, stopOpenRouterModelsRefresh } = await import("./openrouter-models.js");

const requests: GatewayRequest[] = [];
const refused: string[] = [];
const gw = new FakeGateway("openrouter", requests);
const anthropic = (...versions: string[]) => versions.map((v) => rawModel(`anthropic/claude-${v}`));
const NEWEST = anthropic("opus-5.6", "sonnet-5.6", "haiku-5.5");

const save = (s: Partial<AgentSettings>) =>
  writeFileSync(join(DATA, "agent-settings.json"), JSON.stringify({ proxyMode: "local", openRouterBaseUrl: gw.v1, ...s }));
const chatSettings = (profile?: string) => resolveEffectiveSettings({ kind: "new-chat", provider: "claude-code", ...(profile && { profile }) });
const claude = (key: string, extra: Partial<AgentSettings> = {}): Partial<AgentSettings> => ({
  claudeCodeUseOpenRouter: true,
  claudeCodeOpenRouterApiKey: key,
  claudeCodeOpenRouterBaseUrl: `${gw.origin}/api`,
  ...extra,
});
const roles = (profile?: string) => {
  const env = getApiEnvOverrides(chatSettings(profile));
  return [env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.CLAUDE_CODE_SUBAGENT_MODEL];
};

beforeAll(async () => {
  await gw.start();
  vi.stubGlobal("fetch", loopbackOnlyFetch(globalThis.fetch, refused));
});
afterAll(() => {
  gw.stop();
  stopOpenRouterModelsRefresh();
  vi.unstubAllGlobals();
  rmSync(DATA, { recursive: true, force: true });
});
beforeEach(async () => {
  gw.reset();
  gw.publicModels = [...NEWEST, rawModel("vendor/public")];
  save({});
  resetKeyListsForTesting();
  resetOpenRouterModelsCacheForTesting();
  await refreshOpenRouterModelsCache(); // the boot warm-up: the public list
  requests.length = 0;
  refused.length = 0;
});

describe("the key and host per surface", () => {
  const OR = "https://openrouter.ai/api/v1";
  const from = (s: Partial<AgentSettings>, surface: "claude-code" | "codex" | "pi" | "openrouter") => {
    save({ openRouterBaseUrl: undefined, ...s });
    return resolveOpenRouterModelSource(surface);
  };

  it("adds /v1 to Claude Code's Anthropic-style root, once", () => {
    expect(from({ claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "k" }, "claude-code")).toEqual({ baseUrl: OR, apiKey: "k" });
    expect(
      from({ claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "k", claudeCodeOpenRouterBaseUrl: "https://eu.example/api/" }, "claude-code"),
    ).toEqual({
      baseUrl: "https://eu.example/api/v1",
      apiKey: "k",
    });
    expect(
      from({ claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "k", claudeCodeOpenRouterBaseUrl: "https://eu.example/api/v1" }, "claude-code"),
    ).toEqual({
      baseUrl: "https://eu.example/api/v1",
      apiKey: "k",
    });
  });

  it("uses no engine's key while that engine isn't on OpenRouter", () => {
    expect(from({ claudeCodeOpenRouterApiKey: "k", apiKey: "sk-ant" }, "claude-code")).toEqual({ baseUrl: OR });
    expect(from({ codexOpenRouterApiKey: "k", codexApiKey: "sk-oai" }, "codex")).toEqual({ baseUrl: OR });
  });

  it("never takes a pi key for a provider other than openrouter", () => {
    expect(from({ piApiKey: "k" }, "pi")).toEqual({ baseUrl: OR, apiKey: "k" });
    expect(from({ piProviderId: "openrouter", piApiKey: "k" }, "pi")).toEqual({ baseUrl: OR, apiKey: "k" });
    expect(from({ piProviderId: "anthropic", piApiKey: "sk-ant", piBaseUrl: "https://a.example" }, "pi")).toEqual({ baseUrl: OR });
  });

  it("never borrows one surface's key for another", () => {
    const only = { openRouterApiKey: "account", claudeCodeUseOpenRouter: true, codexUseOpenRouter: true };
    for (const surface of ["claude-code", "codex", "pi"] as const) expect(from(only, surface)?.apiKey).toBeUndefined();
  });

  it("answers nothing, and fetches nothing, when the settings can't be read", async () => {
    writeFileSync(join(DATA, "agent-settings.json"), "{ not json");
    const source = resolveOpenRouterModelSource("codex");
    expect(source).toBeNull();
    expect(await getSurfaceCatalog(source)).toEqual({ models: [], refreshFailed: true });
    expect(requests).toEqual([]);
  });
});

describe("Claude Code's blank role models", () => {
  it("are the newest this key can use, not the newest there are", async () => {
    save(claude("k-old"));
    gw.keys["k-old"] = { "": anthropic("opus-5.4", "opus-5.5", "sonnet-5.6") };
    await warmClaudeRoleDefaults(chatSettings());
    // No Haiku allowed ⇒ none set: the public pick is one this key can't use.
    expect(roles()).toEqual(["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.6", undefined, "anthropic/claude-sonnet-5.6"]);
  });

  it("stay unset for a key allowed no Anthropic model", async () => {
    save(claude("k-none"));
    gw.keys["k-none"] = { "": [rawModel("vendor/x")] };
    await warmClaudeRoleDefaults(chatSettings());
    expect(roles()).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("differ per profile, each asked with its own key", async () => {
    save({
      ...claude("k-default"),
      apiProfiles: {
        "claude-code": [{ id: "prof_b", name: "B", fields: claude("k-b"), openRouterProfileId: "none", createdAt: "", updatedAt: "" }],
      },
    } as Partial<AgentSettings>);
    gw.keys = { "k-default": { "": anthropic("opus-5.5") }, "k-b": { "": anthropic("opus-4.8") } };
    await Promise.all([warmClaudeRoleDefaults(chatSettings()), warmClaudeRoleDefaults(chatSettings("prof_b"))]);
    expect(roles()[0]).toBe("anthropic/claude-opus-5.5");
    expect(roles("prof_b")[0]).toBe("anthropic/claude-opus-4.8");
    expect(requests.map((r) => r.authorization).sort()).toEqual(["Bearer k-b", "Bearer k-default"]);
  });

  it("never replace a model the user saved, even one the key's list lacks", async () => {
    save(claude("k-old", { claudeCodeOpenRouterOpusModel: "anthropic/claude-opus-5.6" }));
    gw.keys["k-old"] = { "": anthropic("opus-5.5", "sonnet-5.5") };
    await warmClaudeRoleDefaults(chatSettings());
    expect(roles().slice(0, 2)).toEqual(["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.5"]);
  });

  it("fall back to the public list's while the key's isn't known", () => {
    save(claude("k-cold"));
    expect(roles()[0]).toBe("anthropic/claude-opus-5.6");
  });

  it("don't hold a turn past the bound when the gateway stalls", async () => {
    setKeyListTimingForTesting({ waitMs: 100, fetchMs: 5000 });
    save(claude("k-stall"));
    gw.onUser = () => {};
    const started = performance.now();
    await warmClaudeRoleDefaults(chatSettings());
    expect(performance.now() - started).toBeLessThan(1000);
    expect(roles()[0]).toBe("anthropic/claude-opus-5.6");
  });

  it("ask for no list when every role is filled in, or Claude Code isn't on its OpenRouter key", async () => {
    const all = {
      claudeCodeOpenRouterOpusModel: "a",
      claudeCodeOpenRouterSonnetModel: "b",
      claudeCodeOpenRouterHaikuModel: "c",
      claudeCodeOpenRouterSubagentModel: "d",
    };
    save(claude("k", all));
    await warmClaudeRoleDefaults(chatSettings());
    save({ apiKey: "sk-ant", claudeCodeOpenRouterApiKey: "k" });
    await warmClaudeRoleDefaults(chatSettings());
    expect(claudeRoleDefaults(chatSettings())).toEqual({});
    expect(requests).toEqual([]);
  });
});

describe("the public fallback", () => {
  it("comes from the same host, without the key", async () => {
    save({ codexUseOpenRouter: true, codexOpenRouterApiKey: "k-gone", codexOpenRouterBaseUrl: gw.v1 });
    const source = openRouterModelSource(resolveEffectiveSettings({ kind: "new-chat", provider: "codex" }), "codex");
    const catalog = await getSurfaceCatalog(source);
    expect(catalog).toMatchObject({ list: "public", listReason: "key-rejected", refreshFailed: false });
    expect(catalog.models.map((m) => m.id)).toContain("vendor/public");
    expect(requests).toEqual([
      { host: "openrouter", path: "/api/v1/models/user", authorization: "Bearer k-gone" },
      { host: "openrouter", path: "/api/v1/models", authorization: undefined },
    ]);
  });
});
