import { describe, it, expect } from "vitest";
import type { AgentSettings } from "shared/types/index.js";
import {
  EMPTY_API_SETTINGS_FORM,
  formFromSettings,
  requestParamsFormError,
  sameFormValue,
  settingsFromForm,
  visibleRequestParamsFields,
} from "./apiSettingsForm";

/** Every field the form owns, set to a value distinct from its default. */
const FULL: AgentSettings = {
  apiBaseUrl: "https://gw.example",
  apiKey: "sk-ant-secret",
  authToken: "bearer-secret",
  model: "claude-x",
  defaultOpusModel: "opus-x",
  defaultSonnetModel: "sonnet-x",
  defaultHaikuModel: "haiku-x",
  subagentModel: "sub-x",
  pathToClaudeCodeExecutable: "/opt/claude",
  codexPathOverride: "/opt/codex",
  claudeCodeUseOpenRouter: true,
  claudeCodeOpenRouterApiKey: "sk-or-cc",
  claudeCodeOpenRouterBaseUrl: "https://or.example/api",
  claudeCodeOpenRouterModel: "anthropic/claude-x",
  claudeCodeOpenRouterOpusModel: "anthropic/claude-opus-x",
  claudeCodeOpenRouterSonnetModel: "anthropic/claude-sonnet-x",
  claudeCodeOpenRouterHaikuModel: "anthropic/claude-haiku-x",
  claudeCodeOpenRouterSubagentModel: "anthropic/claude-sub-x",
  claudeCodeSubscriptionViaOpenRouter: true,
  disablePromptCaching: true,
  openRouterApiKey: "sk-or-svc",
  openRouterBaseUrl: "https://or.example/v1",
  openRouterUtilityCompletions: true,
  openRouterUtilityHaikuModel: "u-haiku",
  openRouterUtilitySonnetModel: "u-sonnet",
  openRouterUtilityOpusModel: "u-opus",
  openRouterVoiceModel: "openai/whisper-1",
  openRouterTtsModel: "deepgram/aura-2",
  openRouterTtsVoice: "luna",
  piProviderId: "openrouter",
  piModel: "google/gemini",
  piApiKey: "sk-pi",
  piBaseUrl: "https://pi.example",
  piDisablePromptCaching: true,
  codexAuthMode: "api-key",
  codexApiKey: "sk-codex",
  codexBaseUrl: "https://codex.example",
  codexModel: "gpt-x",
  codexHome: "/home/u/.codex2",
  codexSandboxMode: "danger-full-access",
  claudeProjectHooks: "never",
  codexUseOpenRouter: true,
  codexOpenRouterApiKey: "sk-or-codex",
  codexOpenRouterBaseUrl: "https://or.example/codex",
  codexOpenRouterModel: "openai/gpt-x",
  codexSubscriptionViaOpenRouter: true,
  claudeCodeOpenRouterRequestParams: { "*": { provider: { zdr: true } } },
  piOpenRouterRequestParams: { "x/y": { provider: { order: ["a"] } } },
  openRouterRequestParams: { "*": { user: "u" } },
};

describe("formFromSettings / settingsFromForm", () => {
  it("round-trips every owned field unchanged, secrets included", () => {
    expect(settingsFromForm(formFromSettings(FULL))).toEqual(FULL);
  });

  it("ignores settings the form does not own", () => {
    const form = formFromSettings({ ...FULL, modelAliases: [] } as AgentSettings);
    expect(form).not.toHaveProperty("modelAliases");
  });

  it("seeds blanks, false flags and the two enum defaults from empty settings", () => {
    const form = formFromSettings({});
    expect(form).toEqual(EMPTY_API_SETTINGS_FORM);
    expect(form.codexAuthMode).toBe("subscription");
    expect(form.codexSandboxMode).toBe("workspace-write");
    expect(form.claudeProjectHooks).toBe("trusted");
    expect(form.claudeCodeUseOpenRouter).toBe(false);
    expect(form.apiKey).toBe("");
  });

  it("sends every field on Save — a snapshot, with blanks as empty strings", () => {
    const body = settingsFromForm(EMPTY_API_SETTINGS_FORM);
    expect(Object.keys(body)).toHaveLength(49);
    expect(body.apiKey).toBe("");
    expect(body.codexAuthMode).toBe("subscription");
    expect(body.openRouterUtilityCompletions).toBe(false);
    // Sent as false, never omitted, so Save cannot resurrect a stale flag.
    expect(body.claudeCodeSubscriptionViaOpenRouter).toBe(false);
    expect(body.disablePromptCaching).toBe(false);
    expect(body.codexSubscriptionViaOpenRouter).toBe(false);
    // Blank ⇒ the server's default voice model.
    expect(body.openRouterVoiceModel).toBe("");
    // Blank ⇒ the server's default read-aloud model, and that model's default voice.
    expect(body.openRouterTtsModel).toBe("");
    expect(body.openRouterTtsVoice).toBe("");
    // Blank request parameters clear the stored ones.
    expect(body.claudeCodeOpenRouterRequestParams).toBe("");
    expect(body.openRouterRequestParams).toBe("");
  });

  it("holds request parameters as pretty JSON text and sends them back parsed", () => {
    const form = formFromSettings({ openRouterRequestParams: { "*": { provider: { zdr: true } } } });
    expect(form.openRouterRequestParams).toBe('{\n  "*": {\n    "provider": {\n      "zdr": true\n    }\n  }\n}');
    expect(settingsFromForm({ ...form, openRouterRequestParams: '{" * ": {"user": "u"}}' }).openRouterRequestParams).toEqual({ "*": { user: "u" } });
    expect(settingsFromForm({ ...form, openRouterRequestParams: "{}" }).openRouterRequestParams).toBe("");
  });

  it("names the first invalid request-parameters field, so Save can refuse it", () => {
    expect(requestParamsFormError(EMPTY_API_SETTINGS_FORM)).toBeUndefined();
    expect(requestParamsFormError({ ...EMPTY_API_SETTINGS_FORM, piOpenRouterRequestParams: "{nope" })).toMatch(
      /^pi → OpenRouter request parameters: Not valid JSON/,
    );
    expect(requestParamsFormError({ ...EMPTY_API_SETTINGS_FORM, openRouterRequestParams: '{"*": {"model": "x"}}' })).toMatch(/can't be overridden/);
  });

  it("sends no field for the retired Cline harness", () => {
    const body = settingsFromForm(formFromSettings({ clineApiKey: "sk-cline", clineModel: "x" } as AgentSettings));
    expect(Object.keys(body).filter((k) => k.startsWith("cline"))).toEqual([]);
  });

  it("sends no field for the retired ACP harness", () => {
    const body = settingsFromForm(
      formFromSettings({ acpUseOpenRouter: true, acpOpenRouterApiKey: "sk-or-acp", acpProviderModels: { opencode: "m" } } as unknown as AgentSettings),
    );
    expect(Object.keys(body).filter((k) => k.startsWith("acp"))).toEqual([]);
  });

  it("only a visible request-parameters field can block Save; a hidden invalid draft is left out of the body, never cleared", () => {
    const form = { ...EMPTY_API_SETTINGS_FORM, claudeCodeOpenRouterRequestParams: "{bad", piOpenRouterRequestParams: "{bad" };
    // Anthropic credential (Claude field hidden), pi on another provider (pi field hidden).
    const hidden = { ...form, claudeCodeUseOpenRouter: false, piProviderId: "anthropic" };
    expect(visibleRequestParamsFields(hidden)).toEqual(["openRouterRequestParams"]);
    expect(requestParamsFormError(hidden)).toBeUndefined();
    const body = settingsFromForm(hidden);
    expect(body.claudeCodeOpenRouterRequestParams).toBeUndefined();
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty("piOpenRouterRequestParams");
    // Shown again, they block.
    expect(visibleRequestParamsFields({ ...form, claudeCodeUseOpenRouter: true })).toEqual([
      "claudeCodeOpenRouterRequestParams",
      "piOpenRouterRequestParams",
      "openRouterRequestParams",
    ]);
    expect(requestParamsFormError({ ...form, claudeCodeUseOpenRouter: true })).toMatch(
      /^Claude Code → OpenRouter request parameters: Not valid JSON \(line 1, column 2\)/,
    );
  });

  it("request-parameter texts that differ only in formatting are the same value", () => {
    expect(sameFormValue("openRouterRequestParams", '{"*": {"zdr": true}}', '{\n  "*": { "zdr": true }\n}\n')).toBe(true);
    expect(sameFormValue("openRouterRequestParams", '{"*": {"zdr": true}}', '{"*": {"zdr": false}}')).toBe(false);
    expect(sameFormValue("openRouterRequestParams", "{}", "")).toBe(true);
    expect(sameFormValue("openRouterRequestParams", "{bad", "{bad ")).toBe(false);
    // Other fields compare exactly.
    expect(sameFormValue("apiBaseUrl", "x", "x ")).toBe(false);
  });

  it("does not trim free-text fields", () => {
    expect(settingsFromForm({ ...EMPTY_API_SETTINGS_FORM, apiBaseUrl: " https://x " }).apiBaseUrl).toBe(" https://x ");
  });
});
