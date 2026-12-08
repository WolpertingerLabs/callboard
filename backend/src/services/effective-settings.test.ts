import { describe, expect, it, vi } from "vitest";
import type { AgentSettings } from "shared";

const stored: AgentSettings = {
  proxyMode: "local",
  apiBaseUrl: "https://gateway.example",
  apiKey: "sk-ant-stored",
  disablePromptCaching: true,
  codexAuthMode: "api-key",
  codexApiKey: "sk-openai-stored",
  piProviderId: "anthropic",
  piApiKey: "pi-stored",
  openRouterApiKey: "sk-or-stored",
};

vi.mock("./agent-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-settings.js")>()),
  getAgentSettings: () => stored,
}));

const { resolveEffectiveSettings } = await import("./effective-settings.js");
const { getApiEnvOverrides } = await import("./agent-settings.js");

const SCOPES = [
  { kind: "background" },
  { kind: "new-chat", provider: undefined },
  { kind: "new-chat", provider: "codex" },
  { kind: "chat", provider: "pi", meta: { provider: "pi", model: "x" } },
  { kind: "chat", provider: undefined, meta: {} },
] as const;

describe("resolveEffectiveSettings with no profiles", () => {
  it.each(SCOPES)("resolves %o to the stored settings, plus pi's resolved prompt-cache switch", (scope) => {
    // With no profiles, the only addition: pi's Default follows the old shared switch.
    expect(resolveEffectiveSettings(scope)).toEqual({ ...stored, piDisablePromptCaching: true });
  });

  it("uses a base the caller already read instead of reading again", () => {
    const base: AgentSettings = { proxyMode: "remote", apiKey: "other" };
    expect(resolveEffectiveSettings({ kind: "background" }, base)).toEqual(base);
  });

  it("every scope builds the same session env as the stored settings always did", () => {
    const expected = getApiEnvOverrides(resolveEffectiveSettings({ kind: "background" }));
    expect(expected).toMatchObject({ ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_API_KEY: "sk-ant-stored", DISABLE_PROMPT_CACHING: "1" });
    for (const scope of SCOPES) expect(getApiEnvOverrides(resolveEffectiveSettings(scope))).toEqual(expected);
  });
});
