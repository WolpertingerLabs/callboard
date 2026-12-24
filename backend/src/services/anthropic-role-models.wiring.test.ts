/**
 * The catalog's role-model defaults reach the env builder: loading
 * `openrouter-surface-models.ts` registers its lookup with `anthropic-role-models.ts`,
 * and `getApiEnvOverrides` fills a stored-key routed config's blank
 * `ANTHROPIC_DEFAULT_*_MODEL` fields from it — but not an env-routed one's,
 * whose own vars are not ours to replace. Real modules end to end; only
 * `fetch` is stubbed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings } from "shared";

const DATA = mkdtempSync(join(tmpdir(), "callboard-role-models-"));
process.env.CALLBOARD_DATA_DIR = DATA;
writeFileSync(join(DATA, "agent-settings.json"), JSON.stringify({ proxyMode: "local", openRouterApiKey: "sk-or-catalog" }));

const { getApiEnvOverrides } = await import("./agent-settings.js");
await import("./openrouter-surface-models.js"); // registers the lookup
const { refreshOpenRouterModelsCache, resetOpenRouterModelsCacheForTesting, stopOpenRouterModelsRefresh } = await import("./openrouter-models.js");
const { effectiveSettingsForTest } = await import("./effective-settings.js");

const CATALOG = ["anthropic/claude-opus-4.8", "anthropic/claude-opus-4.9", "anthropic/claude-sonnet-4.6", "anthropic/claude-haiku-4.5", "openai/gpt-5"];

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) =>
      String(url).endsWith("/user")
        ? new Response(null, { status: 503 })
        : {
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({ data: CATALOG.map((id) => ({ id, name: id, supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" } })) }),
          },
    ),
  );
  await refreshOpenRouterModelsCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  stopOpenRouterModelsRefresh();
  resetOpenRouterModelsCacheForTesting();
  vi.unstubAllGlobals();
  rmSync(DATA, { recursive: true, force: true });
});

const routed = (extra?: Partial<AgentSettings>): AgentSettings => ({ proxyMode: "local", claudeCodeUseOpenRouter: true, ...extra });

describe("catalog role-model defaults → getApiEnvOverrides", () => {
  it("fills a stored-key routed config's blank roles from the warm catalog", () => {
    const env = getApiEnvOverrides(effectiveSettingsForTest(routed({ claudeCodeOpenRouterApiKey: "sk-or-test" })));
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("anthropic/claude-opus-4.9");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("anthropic/claude-sonnet-4.6");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("anthropic/claude-haiku-4.5");
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("anthropic/claude-sonnet-4.6");
  });

  it("keeps a role the user set", () => {
    const env = getApiEnvOverrides(
      effectiveSettingsForTest(routed({ claudeCodeOpenRouterApiKey: "sk-or-test", claudeCodeOpenRouterOpusModel: "anthropic/claude-opus-4.8" })),
    );
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("anthropic/claude-opus-4.8");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("anthropic/claude-sonnet-4.6");
  });

  it("fills nothing for an env-routed config (no stored key)", () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://openrouter.ai/api");
    const env = getApiEnvOverrides(effectiveSettingsForTest(routed()));
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });
});
