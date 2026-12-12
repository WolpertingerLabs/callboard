/**
 * The user's OpenRouter request parameters on pi: the `before_provider_request`
 * handler, its composition with the permission gate, and `buildPiExtras`
 * passing the setting through.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-pi-or-params-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { applyPiOpenRouterParams, buildOpenRouterParamsExtension, composePiExtensions } = await import("./openRouterParams.js");
const { buildPiExtras } = await import("../../../services/provider-session-options.js");
const { effectiveSettingsForTest } = await import("../../../services/effective-settings.js");

const PARAMS = {
  "*": { provider: { zdr: true } },
  "anthropic/claude-sonnet-4.6": { provider: { order: ["anthropic"], allow_fallbacks: false } },
};

/** What pi-ai builds for each of OpenRouter's two dialects (abridged). */
const OPENAI_COMPLETIONS_PAYLOAD = {
  model: "google/gemini-3.6-flash",
  messages: [{ role: "user", content: "hi" }],
  stream: true,
  reasoning: { effort: "low" },
  provider: { only: ["google-vertex"] },
};
const ANTHROPIC_MESSAGES_PAYLOAD = {
  model: "anthropic/claude-sonnet-4.6",
  system: [{ type: "text", text: "sys" }],
  messages: [{ role: "user", content: "hi" }],
  max_tokens: 32000,
  stream: true,
  thinking: { type: "enabled", budget_tokens: 1024 },
};

describe("applyPiOpenRouterParams", () => {
  it("merges '*' into an openai-completions payload, deep-merging over a provider object pi already set", () => {
    expect(applyPiOpenRouterParams(PARAMS, { provider: "openrouter", id: "google/gemini-3.6-flash" }, OPENAI_COMPLETIONS_PAYLOAD)).toEqual({
      ...OPENAI_COMPLETIONS_PAYLOAD,
      provider: { only: ["google-vertex"], zdr: true },
    });
  });

  it("merges the request model's own entry into an anthropic-messages payload, leaving what pi owns alone", () => {
    expect(applyPiOpenRouterParams(PARAMS, { provider: "openrouter", id: "anthropic/claude-sonnet-4.6" }, ANTHROPIC_MESSAGES_PAYLOAD)).toEqual({
      ...ANTHROPIC_MESSAGES_PAYLOAD,
      provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false },
    });
  });

  it("leaves the payload as pi built it for any other provider, no params, or a non-object payload", () => {
    expect(applyPiOpenRouterParams(PARAMS, { provider: "anthropic", id: "claude-sonnet-4-6" }, ANTHROPIC_MESSAGES_PAYLOAD)).toBeUndefined();
    expect(applyPiOpenRouterParams(PARAMS, undefined, OPENAI_COMPLETIONS_PAYLOAD)).toBeUndefined();
    expect(applyPiOpenRouterParams(undefined, { provider: "openrouter", id: "x" }, OPENAI_COMPLETIONS_PAYLOAD)).toBeUndefined();
    expect(applyPiOpenRouterParams(PARAMS, { provider: "openrouter", id: "x" }, "not an object")).toBeUndefined();
    expect(applyPiOpenRouterParams({ "a/b": { zdr: true } }, { provider: "openrouter", id: "x/y" }, OPENAI_COMPLETIONS_PAYLOAD)).toBeUndefined();
  });

  it("never lets a protected key through from a hand-edited value", () => {
    const out = applyPiOpenRouterParams(
      { "*": { model: "evil", max_tokens: 1, zdr: true } },
      { provider: "openrouter", id: "m" },
      { model: "m", max_tokens: 9 },
    );
    expect(out).toEqual({ model: "m", max_tokens: 9, zdr: true });
  });
});

/** A stand-in for pi's ExtensionAPI that records handlers by event. */
function fakePi() {
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const api = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
  } as unknown as ExtensionAPI;
  return { api, handlers };
}

describe("the extension", () => {
  it("registers before_provider_request, keyed on the request's model at call time", () => {
    const { api, handlers } = fakePi();
    void buildOpenRouterParamsExtension(PARAMS)!(api);
    const [handler] = handlers.get("before_provider_request")!;
    expect(
      handler(
        { type: "before_provider_request", payload: { model: "anthropic/claude-sonnet-4.6" } },
        { model: { provider: "openrouter", id: "anthropic/claude-sonnet-4.6" } },
      ),
    ).toEqual({
      model: "anthropic/claude-sonnet-4.6",
      provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false },
    });
    expect(handler({ type: "before_provider_request", payload: { model: "x" } }, { model: { provider: "openrouter", id: "x" } })).toEqual({
      model: "x",
      provider: { zdr: true },
    });
  });

  it("is absent when there are no params", () => {
    expect(buildOpenRouterParamsExtension(undefined)).toBeUndefined();
    expect(buildOpenRouterParamsExtension({})).toBeUndefined();
  });

  it("composes with the permission gate: both register, synchronously, and the gate alone is returned as is", () => {
    const gate = (pi: ExtensionAPI) => void pi.on("tool_call", () => undefined);
    expect(composePiExtensions(gate, undefined)).toBe(gate);
    const { api, handlers } = fakePi();
    const result = composePiExtensions(gate, buildOpenRouterParamsExtension(PARAMS))(api);
    expect(result).toBeUndefined();
    expect([...handlers.keys()].sort()).toEqual(["before_provider_request", "tool_call"]);
  });
});

describe("buildPiExtras", () => {
  const ctx = (settings: Parameters<typeof effectiveSettingsForTest>[0]) => ({
    agentSettings: effectiveSettingsForTest(settings),
    folder: dataDir,
    chatModel: undefined,
    chatEffort: undefined,
    getDefaultPermissions: () => null,
    trackingId: "t",
    resumeSessionId: undefined,
    chatId: undefined,
  });

  it("passes piOpenRouterRequestParams through, and only when set", async () => {
    expect((await buildPiExtras(ctx({ proxyMode: "local", piProviderId: "openrouter", piOpenRouterRequestParams: PARAMS }))).openRouterRequestParams).toEqual(
      PARAMS,
    );
    expect(await buildPiExtras(ctx({ proxyMode: "local", piProviderId: "openrouter" }))).not.toHaveProperty("openRouterRequestParams");
    expect(await buildPiExtras(ctx({ proxyMode: "local", piOpenRouterRequestParams: {} }))).not.toHaveProperty("openRouterRequestParams");
  });
});
