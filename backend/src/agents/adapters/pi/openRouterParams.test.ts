/**
 * The user's OpenRouter request parameters on pi: the `before_provider_request`
 * handler, its composition with the permission gate, and `buildPiExtras`
 * passing the setting through.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-pi-or-params-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { applyPiOpenRouterParams, applyPiOpenRouterParamsToRuntime } = await import("./openRouterParams.js");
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

  it("refuses a hand-edited protected key rather than drop it", () => {
    expect(() => applyPiOpenRouterParams({ "*": { model: "evil", zdr: true } }, { provider: "openrouter", id: "m" }, { model: "m" })).toThrow(
      /\["\*"\]\.model is set by Callboard/,
    );
  });
});

/** A runtime whose streamSimple records what pi-ai would do with the options: run onPayload on the built payload. */
function fakeRuntime(built: Record<string, unknown>) {
  const sent: unknown[] = [];
  const runtime = {
    streamSimple: (async (model: { provider: string; id: string }, _context: unknown, options?: { onPayload?: (p: unknown, m: unknown) => unknown }) => {
      const next = await options?.onPayload?.(built, model);
      sent.push(next === undefined ? built : next);
      return {};
    }) as never,
  };
  return { runtime, sent };
}

describe("applyPiOpenRouterParamsToRuntime", () => {
  const or = (id: string) => ({ provider: "openrouter", id });

  it("applies the entry of each request's own model, including requests that pass no onPayload (compaction, summaries)", async () => {
    const { runtime, sent } = fakeRuntime({ model: "x", messages: [] });
    applyPiOpenRouterParamsToRuntime(runtime as never, PARAMS);
    await (runtime.streamSimple as unknown as (...a: unknown[]) => Promise<unknown>)(or("anthropic/claude-sonnet-4.6"), {}, {});
    await (runtime.streamSimple as unknown as (...a: unknown[]) => Promise<unknown>)(or("google/gemini-3.6-flash"), {}, undefined);
    expect(sent).toEqual([
      { model: "x", messages: [], provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } },
      { model: "x", messages: [], provider: { zdr: true } },
    ]);
  });

  it("keys on the model of the request itself (onPayload's), not the one the stream was opened with", async () => {
    // A routed or switched request: streamSimple is called with one model, the payload is built for another.
    const sent: unknown[] = [];
    const runtime = {
      streamSimple: (async (_model: unknown, _context: unknown, options?: { onPayload?: (p: unknown, m: unknown) => unknown }) => {
        const next = await options?.onPayload?.({ model: "x" }, or("anthropic/claude-sonnet-4.6"));
        sent.push(next);
        return {};
      }) as never,
    };
    applyPiOpenRouterParamsToRuntime(runtime as never, PARAMS);
    await (runtime.streamSimple as unknown as (...a: unknown[]) => Promise<unknown>)(or("google/gemini-3.6-flash"), {}, {});
    expect(sent).toEqual([{ model: "x", provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false } }]);
  });

  it("runs the caller's onPayload first and merges over its result", async () => {
    const { runtime, sent } = fakeRuntime({ model: "x" });
    applyPiOpenRouterParamsToRuntime(runtime as never, PARAMS);
    const prior = async (payload: unknown) => ({ ...(payload as object), provider: { only: ["a"] }, hook: true });
    await (runtime.streamSimple as unknown as (...a: unknown[]) => Promise<unknown>)(or("m"), {}, { onPayload: prior });
    expect(sent).toEqual([{ model: "x", hook: true, provider: { only: ["a"], zdr: true } }]);
  });

  it("leaves other providers' requests, and the caller's result, untouched; is a no-op without params", async () => {
    const { runtime, sent } = fakeRuntime({ model: "x" });
    applyPiOpenRouterParamsToRuntime(runtime as never, PARAMS);
    const prior = async () => ({ model: "x", hook: true });
    await (runtime.streamSimple as unknown as (...a: unknown[]) => Promise<unknown>)({ provider: "anthropic", id: "claude" }, {}, { onPayload: prior });
    expect(sent).toEqual([{ model: "x", hook: true }]);

    const bare = fakeRuntime({ model: "x" });
    const original = bare.runtime.streamSimple;
    applyPiOpenRouterParamsToRuntime(bare.runtime as never, undefined);
    applyPiOpenRouterParamsToRuntime(bare.runtime as never, {});
    expect(bare.runtime.streamSimple).toBe(original);
  });

  it("fails closed: an invalid value rejects the request instead of sending it without the params", async () => {
    const { runtime, sent } = fakeRuntime({ model: "x" });
    applyPiOpenRouterParamsToRuntime(runtime as never, { "*": { model: "SECRET-VALUE" } });
    await expect((runtime.streamSimple as unknown as (...a: unknown[]) => Promise<unknown>)(or("m"), {}, {})).rejects.toThrow(
      /OpenRouter request parameters \(pi\) are invalid, so nothing was sent/,
    );
    expect(sent).toEqual([]);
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

  it("is not refused by an invalid Claude Code or utility value: each only blocks its own work", async () => {
    const invalid = { "*": { messages: [] } } as never;
    const extras = await buildPiExtras(
      ctx({
        proxyMode: "local",
        piProviderId: "openrouter",
        piOpenRouterRequestParams: PARAMS,
        claudeCodeOpenRouterRequestParams: invalid,
        openRouterRequestParams: invalid,
      }),
    );
    expect(extras.openRouterRequestParams).toEqual(PARAMS);
  });

  it("refuses a stored JSON string rather than parse and apply it", async () => {
    await expect(buildPiExtras(ctx({ proxyMode: "local", piOpenRouterRequestParams: JSON.stringify(PARAMS) as never }))).rejects.toThrow(
      /Must be a JSON object/,
    );
  });

  it("refuses the turn when the stored value is invalid, naming the field and path, never the value", async () => {
    await expect(buildPiExtras(ctx({ proxyMode: "local", piOpenRouterRequestParams: { "*": { messages: "SECRET-VALUE" } } as never }))).rejects.toThrow(
      /^The saved OpenRouter request parameters \(pi\) are invalid, so nothing was sent: \["\*"\]\.messages is set by Callboard/,
    );
  });
});
