import { describe, expect, it } from "vitest";
import type { AgentSettings } from "shared";
import { resolveJobSessionModel } from "./job-session-model.js";
import { effectiveSettingsForTest } from "./effective-settings.js";

const settings = (overrides: Partial<AgentSettings> = {}) => ({ ...overrides }) as AgentSettings;

describe("job-level default model", () => {
  it("applies to steps on the default harness and yields to a step model", () => {
    const defaults = { provider: "codex", model: "gpt-5.5" };
    expect(resolveJobSessionModel({}, defaults, effectiveSettingsForTest(settings()))).toBe("gpt-5.5");
    expect(resolveJobSessionModel({ provider: "codex" }, defaults, effectiveSettingsForTest(settings()))).toBe("gpt-5.5");
    expect(resolveJobSessionModel({ model: "gpt-5.4" }, defaults, effectiveSettingsForTest(settings()))).toBe("gpt-5.4");
    expect(resolveJobSessionModel({}, { model: "opus" }, effectiveSettingsForTest(settings()))).toBe("opus");
  });
  it("never reaches a step that switched to another harness", () => {
    expect(resolveJobSessionModel({ provider: "claude-code" }, { provider: "codex", model: "gpt-5.5" }, effectiveSettingsForTest(settings()))).toBeUndefined();
    expect(resolveJobSessionModel({ provider: "codex" }, { model: "opus" }, effectiveSettingsForTest(settings()))).toBeUndefined();
    expect(resolveJobSessionModel({ provider: "pi" }, { provider: "codex", model: "vendor/slug" }, effectiveSettingsForTest(settings()))).toBeUndefined();
  });
  it("keeps a legacy OpenRouter slug away from native Claude Code and Codex steps", () => {
    // The removed harness documented this field as an OpenRouter slug; a
    // definition written for it can still carry one under a native default.
    expect(resolveJobSessionModel({}, { model: "anthropic/claude-sonnet-4" }, effectiveSettingsForTest(settings()))).toBeUndefined();
    expect(resolveJobSessionModel({ provider: "codex" }, { provider: "codex", model: "openai/gpt-5.5" }, effectiveSettingsForTest(settings()))).toBeUndefined();
    // ...but a slug is the right shape once the harness is routed through OpenRouter.
    expect(
      resolveJobSessionModel(
        {},
        { model: "anthropic/claude-sonnet-4" },
        effectiveSettingsForTest(settings({ claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "k" })),
      ),
    ).toBe("anthropic/claude-sonnet-4");
    expect(
      resolveJobSessionModel(
        { provider: "codex" },
        { provider: "codex", model: "openai/gpt-5.5" },
        effectiveSettingsForTest(settings({ codexUseOpenRouter: true, codexOpenRouterApiKey: "k" })),
      ),
    ).toBe("openai/gpt-5.5");
    // ...and when the Claude subscription is routed through OpenRouter, which resolves slugs too.
    expect(
      resolveJobSessionModel(
        {},
        { model: "anthropic/claude-haiku-5.5" },
        effectiveSettingsForTest(settings({ claudeCodeSubscriptionViaOpenRouter: true, openRouterApiKey: "k" })),
      ),
    ).toBe("anthropic/claude-haiku-5.5");
    // Codex keeps its native reasoning route in that mode, so a slug stays out.
    expect(
      resolveJobSessionModel(
        { provider: "codex" },
        { provider: "codex", model: "openai/gpt-5.5" },
        effectiveSettingsForTest(settings({ codexSubscriptionViaOpenRouter: true, openRouterApiKey: "k" })),
      ),
    ).toBeUndefined();
    // Not while that mode is inert (a manual key replaces the login), nor with the flag off.
    expect(
      resolveJobSessionModel(
        {},
        { model: "anthropic/claude-haiku-5.5" },
        effectiveSettingsForTest(settings({ claudeCodeSubscriptionViaOpenRouter: true, openRouterApiKey: "k", apiKey: "sk-ant" })),
      ),
    ).toBeUndefined();
    expect(resolveJobSessionModel({}, { model: "anthropic/claude-haiku-5.5" }, effectiveSettingsForTest(settings({ openRouterApiKey: "k" })))).toBeUndefined();
    // pi speaks OpenRouter slugs natively.
    expect(resolveJobSessionModel({}, { provider: "pi", model: "vendor/slug" }, effectiveSettingsForTest(settings()))).toBe("vendor/slug");
  });
  it("forwards a cross-harness alias to every step", () => {
    const aliases = settings({ modelAliases: [{ name: "planner", targets: { codex: "gpt-5.5", "claude-code": "opus" } }] } as Partial<AgentSettings>);
    expect(resolveJobSessionModel({ provider: "claude-code" }, { provider: "codex", model: "planner" }, effectiveSettingsForTest(aliases))).toBe("planner");
    expect(resolveJobSessionModel({ provider: "pi" }, { provider: "codex", model: "Planner" }, effectiveSettingsForTest(aliases))).toBe("Planner");
  });
});
