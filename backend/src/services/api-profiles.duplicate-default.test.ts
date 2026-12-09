/**
 * "Duplicate Default" makes a named profile that runs exactly like Default:
 * same harness fields, and the same OpenRouter credential. Default uses the
 * active OpenRouter profile, so the copy links that one by id (never
 * "active", which could drift, and never "none", which would drop
 * subscription-via-OpenRouter routing, utility completions, voice and read
 * aloud, and send the subscription straight to Anthropic / OpenAI).
 *
 * The session env of the copy is a named profile's (every credential variable
 * set explicitly, the other harness's blanked, the endpoint named), so it is
 * compared on what Default's env actually sets for the harness: each such
 * variable has the same value in the copy's.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PROFILE_FIELDS, type HarnessApiProfileProvider } from "shared";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-duplicate-default-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { createApiProfile, updateApiProfile, setActiveApiProfile } = await import("./api-profiles.js");
const {
  updateAgentSettings,
  getApiEnvOverrides,
  isClaudeCodeRoutedThroughOpenRouter,
  isClaudeCodeSubscriptionRoutedThroughOpenRouter,
  isCodexSubscriptionRoutedThroughOpenRouter,
} = await import("./agent-settings.js");
const { isCodexRoutedThroughOpenRouter } = await import("../agents/adapters/codex/codexAuth.js");
const { isOpenRouterUtilityCompletionEnabled } = await import("./openrouter-completion.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");

const OWN_VARS: Record<HarnessApiProfileProvider, RegExp> = {
  "claude-code": /^(ANTHROPIC_|CLAUDE_CODE_|DISABLE_PROMPT_CACHING)/,
  codex: /^(OPENAI_|CODEX_API_KEY|OPENROUTER_API_KEY)/,
  pi: /^$/, // pi runs in-process and takes its config as fields, not env
};

const chat = (provider: HarnessApiProfileProvider, apiProfileId?: string) =>
  resolveEffectiveSettings({ kind: "chat", provider, meta: { provider, ...(apiProfileId && { apiProfileId }) } });

function expectSameAsDefault(provider: HarnessApiProfileProvider, copyId: string) {
  const dflt = chat(provider);
  const copy = chat(provider, copyId);
  const pick = (s: object, fields: readonly string[]) => Object.fromEntries(fields.map((f) => [f, (s as Record<string, unknown>)[f]]));
  expect(pick(copy, API_PROFILE_FIELDS[provider])).toEqual(pick(dflt, API_PROFILE_FIELDS[provider]));
  // The utility, voice and read-aloud credential.
  expect(pick(copy, API_PROFILE_FIELDS.openrouter)).toEqual(pick(dflt, API_PROFILE_FIELDS.openrouter));
  expect(isOpenRouterUtilityCompletionEnabled(copy)).toBe(isOpenRouterUtilityCompletionEnabled(dflt));
  expect(isClaudeCodeRoutedThroughOpenRouter(copy)).toBe(isClaudeCodeRoutedThroughOpenRouter(dflt));
  expect(isClaudeCodeSubscriptionRoutedThroughOpenRouter(copy)).toBe(isClaudeCodeSubscriptionRoutedThroughOpenRouter(dflt));
  expect(isCodexRoutedThroughOpenRouter(copy)).toBe(isCodexRoutedThroughOpenRouter(dflt));
  expect(isCodexSubscriptionRoutedThroughOpenRouter(copy)).toBe(isCodexSubscriptionRoutedThroughOpenRouter(dflt));
  const dfltEnv = getApiEnvOverrides(dflt);
  const copyEnv = getApiEnvOverrides(copy);
  for (const [name, value] of Object.entries(dfltEnv)) if (OWN_VARS[provider].test(name) && value) expect([name, copyEnv[name]]).toEqual([name, value]);
}

describe("a duplicate of Default resolves exactly as Default", () => {
  it("Claude Code, subscription via OpenRouter on the active OpenRouter profile; stays put when the active one changes", () => {
    const orWork = createApiProfile("openrouter", { name: "OR work" });
    updateApiProfile("openrouter", orWork.id, { fields: { openRouterApiKey: "sk-or-work", openRouterUtilityCompletions: true } });
    setActiveApiProfile("openrouter", orWork.id);
    updateAgentSettings({ claudeCodeSubscriptionViaOpenRouter: true, disablePromptCaching: true, openRouterApiKey: "sk-or-default" });

    const copy = createApiProfile("claude-code", { name: "Copy", copyFrom: "default" });
    expect(copy.openRouterProfileId).toBe(orWork.id);
    expect(isClaudeCodeSubscriptionRoutedThroughOpenRouter(chat("claude-code", copy.id))).toBe(true);
    expect(getApiEnvOverrides(chat("claude-code", copy.id)).ANTHROPIC_CUSTOM_HEADERS).toBe("x-api-key: sk-or-work");
    expectSameAsDefault("claude-code", copy.id);

    // Linked by id: making another OpenRouter profile active doesn't move the copy.
    setActiveApiProfile("openrouter", "default");
    expect(chat("claude-code", copy.id).openRouterApiKey).toBe("sk-or-work");
  });

  it("Claude Code on the Default OpenRouter profile links Default", () => {
    setActiveApiProfile("openrouter", "default");
    updateAgentSettings({
      claudeCodeSubscriptionViaOpenRouter: false,
      apiKey: "sk-ant-mine",
      apiBaseUrl: "https://gw.example",
      openRouterUtilityCompletions: true,
    });
    const copy = createApiProfile("claude-code", { name: "Copy 2", copyFrom: "default" });
    expect(copy.openRouterProfileId).toBe("default");
    expectSameAsDefault("claude-code", copy.id);
  });

  it("Codex, ChatGPT subscription via OpenRouter", () => {
    setActiveApiProfile("openrouter", "default");
    updateAgentSettings({ codexAuthMode: "subscription", codexSubscriptionViaOpenRouter: true, openRouterApiKey: "sk-or-default" });
    const copy = createApiProfile("codex", { name: "Codex copy", copyFrom: "default" });
    expect(isCodexSubscriptionRoutedThroughOpenRouter(chat("codex", copy.id))).toBe(true);
    expectSameAsDefault("codex", copy.id);
  });

  it("Codex in api-key mode, and pi", () => {
    updateAgentSettings({
      codexAuthMode: "api-key",
      codexApiKey: "sk-openai-mine",
      codexBaseUrl: "https://openai.example/v1",
      piApiKey: "pi-mine",
      piProviderId: "anthropic",
    });
    expectSameAsDefault("codex", createApiProfile("codex", { name: "Codex key copy", copyFrom: "default" }).id);
    expectSameAsDefault("pi", createApiProfile("pi", { name: "pi copy", copyFrom: "default" }).id);
  });
});
