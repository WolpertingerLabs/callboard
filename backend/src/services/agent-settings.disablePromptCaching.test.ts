import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSettings } from "shared";
import { sanitizeInheritedAgentEnv } from "../agents/agentEnvPolicy.js";
import { getApiEnvOverrides } from "./agent-settings.js";
import { effectiveSettingsForTest } from "./effective-settings.js";

afterEach(() => vi.unstubAllEnvs());

const MODES: [string, Partial<AgentSettings>][] = [
  ["the claude.ai login", {}],
  ["an API key", { apiKey: "sk-ant" }],
  ["OpenRouter credentials", { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or" }],
  ["a subscription via OpenRouter", { claudeCodeSubscriptionViaOpenRouter: true, openRouterApiKey: "sk-or" }],
];

describe("getApiEnvOverrides: disablePromptCaching", () => {
  it.each(MODES)("sets DISABLE_PROMPT_CACHING=1 with %s", (_mode, settings) => {
    expect(getApiEnvOverrides(effectiveSettingsForTest({ proxyMode: "local", ...settings, disablePromptCaching: true })).DISABLE_PROMPT_CACHING).toBe("1");
  });

  it.each(MODES)("injects nothing when off or unset with %s", (_mode, settings) => {
    expect(getApiEnvOverrides(effectiveSettingsForTest({ proxyMode: "local", ...settings }))).not.toHaveProperty("DISABLE_PROMPT_CACHING");
    expect(getApiEnvOverrides(effectiveSettingsForTest({ proxyMode: "local", ...settings, disablePromptCaching: false }))).not.toHaveProperty(
      "DISABLE_PROMPT_CACHING",
    );
  });

  it("assembled as a chat's env: on beats an exported 0, off keeps an exported 1", () => {
    const chatEnv = (disablePromptCaching: boolean) => ({
      ...sanitizeInheritedAgentEnv(process.env),
      ...getApiEnvOverrides(effectiveSettingsForTest({ proxyMode: "local", disablePromptCaching })),
    });
    vi.stubEnv("DISABLE_PROMPT_CACHING", "0");
    expect(chatEnv(true).DISABLE_PROMPT_CACHING).toBe("1");
    vi.stubEnv("DISABLE_PROMPT_CACHING", "1");
    expect(chatEnv(false).DISABLE_PROMPT_CACHING).toBe("1");
  });
});
