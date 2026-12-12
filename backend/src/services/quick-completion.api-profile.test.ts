/**
 * A utility completion (title, branch name, review, summary) for a Codex or pi
 * chat on a named API profile, with no OpenRouter utility credential, runs on
 * the chat's own harness and profile (runChatModelCompletion), never on the
 * Claude Code SDK under whatever Claude Code profile is active. It drops the
 * Claude-Code-shaped `model` tier, `effort` and `tools` on the way (see the
 * comment at the dispatch in quick-completion.ts). Also: the chat-context
 * fingerprint a send's preflight compares includes the profile.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentSettings, ApiProfile } from "shared";

const runChatModelCompletion = vi.hoisted(() => vi.fn(async (_opts: Record<string, unknown>) => "a title"));
vi.mock("./chat-model-completion.js", () => ({ runChatModelCompletion, ChatModelCompletionError: class ChatModelCompletionError extends Error {} }));
const getAgentProvider = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("the Claude Code SDK must not be reached");
  }),
);
vi.mock("../agents/factory.js", () => ({ getAgentProvider }));

const { quickCompletion } = await import("./quick-completion.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");
const { chatContextFingerprint } = await import("../utils/chat-context.js");

const profile = (id: string, fields: object): ApiProfile => ({ id, name: id, fields, createdAt: "", updatedAt: "" }) as ApiProfile;
const base: AgentSettings = {
  proxyMode: "local",
  apiKey: "sk-ant-regular",
  apiProfiles: {
    codex: [profile("cx_named", { codexAuthMode: "api-key", codexApiKey: "sk-cx" })],
    pi: [profile("pi_named", { piProviderId: "anthropic", piApiKey: "pi-key" })],
  },
};
const chat = (provider: string, apiProfileId?: string) =>
  resolveEffectiveSettings({ kind: "chat", provider, meta: { provider, ...(apiProfileId && { apiProfileId }) } }, base);

describe("utility completions for a chat on a named Codex or pi profile", () => {
  it.each([
    ["codex", "cx_named"],
    ["pi", "pi_named"],
  ])("%s: runs on the chat's own harness, without the model tier, effort or tools", async (provider, id) => {
    runChatModelCompletion.mockClear();
    const settings = chat(provider, id);
    const result = await quickCompletion({ prompt: "title-probe", systemPrompt: "sys", model: "sonnet", effort: "high", tools: ["Read"], settings });
    expect(result.text).toBe("a title");
    expect(runChatModelCompletion).toHaveBeenCalledTimes(1);
    const opts = runChatModelCompletion.mock.calls[0][0];
    expect(opts).toMatchObject({ provider, prompt: "title-probe", systemPrompt: "sys", timeoutMs: 120_000 });
    expect(opts.settings).toBe(settings);
    for (const dropped of ["model", "effort", "tools"]) expect(opts).not.toHaveProperty(dropped);
    expect(getAgentProvider).not.toHaveBeenCalled();
  });

  it("a Default Codex chat still takes the Claude Code SDK path, as before profiles", async () => {
    runChatModelCompletion.mockClear();
    await expect(quickCompletion({ prompt: "p", settings: chat("codex") })).rejects.toThrow(/must not be reached/);
    expect(runChatModelCompletion).not.toHaveBeenCalled();
  });
});

describe("chatContextFingerprint", () => {
  it("changes when the chat's API profile does, so a switch during preflight is caught", () => {
    const record = (meta: object) => ({ id: "c", session_id: "s", folder: "/f", metadata: JSON.stringify(meta) });
    expect(chatContextFingerprint(record({ apiProfileId: "prof_a" }))).not.toBe(chatContextFingerprint(record({ apiProfileId: "prof_b" })));
    expect(chatContextFingerprint(record({ apiProfileId: "prof_a" }))).not.toBe(chatContextFingerprint(record({})));
  });
});
