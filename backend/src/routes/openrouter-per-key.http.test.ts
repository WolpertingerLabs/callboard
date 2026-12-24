/**
 * Every model-list request that names an engine and API profile, end to end:
 * real settings, routes and HTTP servers. The table that matters is which
 * `Authorization` value reached which host and path; the rest is the wire shape.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeGateway, json, loopbackOnlyFetch, rawModel, type GatewayRequest } from "../services/__fixtures__/openrouter-gateway.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-per-key-routes-"));
process.env.CALLBOARD_DATA_DIR = DATA;
process.env.PI_OFFLINE = "1";
const SETTINGS = join(DATA, "agent-settings.json");

vi.mock("../services/claude.js", () => ({ getActiveSession: () => undefined, getPendingRequest: () => null }));
const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));
vi.mock("../utils/logger.js", async (importOriginal) => {
  const push = (message: string) => void logged.push(String(message));
  return { ...(await importOriginal<object>()), createLogger: () => ({ debug: push, info: push, warn: push, error: push }) };
});

const { openRouterRouter } = await import("./openrouter.js");
const { piRouter } = await import("./pi.js");
const { codexRouter } = await import("./codex.js");
const { voiceRouter } = await import("./voice.js");
const { modelsRouter } = await import("./models.js");
const { apiProfilesRouter } = await import("./api-profiles.js");
const { buildCallboardToolsSpec } = await import("../services/callboard-tools.js");
const { resolveEffectiveSettings } = await import("../services/effective-settings.js");
const { getApiEnvOverrides } = await import("../services/agent-settings.js");
const { resetKeyListsForTesting, setKeyListFetchMsForTesting } = await import("../services/openrouter-key-models.js");
const { setListWaitForTesting } = await import("../services/openrouter-list-wait.js");
const { resetOpenRouterModelsCacheForTesting } = await import("../services/openrouter-models.js");
const { resetVoiceModelsCacheForTesting } = await import("../services/openrouter-voice-models.js");
const { resetSpeechModelsCacheForTesting } = await import("../services/openrouter-speech-models.js");
const { resetModelCatalogRefreshForTesting } = await import("../services/model-catalog-refresh.js");
const { getPiModels } = await import("../agents/adapters/pi/modelCatalog.js");

const requests: GatewayRequest[] = [];
const refused: string[] = [];
/** One host per engine, so a key at the wrong one shows. `utility` is the account-wide endpoint. */
const gw = {
  claude: new FakeGateway("claude", requests),
  codex: new FakeGateway("codex", requests),
  pi: new FakeGateway("pi", requests),
  utility: new FakeGateway("utility", requests),
};
const KEYS = {
  claude: "sk-or-claude-default-1111",
  claudeB: "sk-or-claude-b-2222",
  codex: "sk-or-codex-default-3333",
  codexB: "sk-or-codex-b-4444",
  pi: "sk-or-pi-default-5555",
  piAnthropic: "sk-ant-pi-anthropic-6666",
  utility: "sk-or-utility-default-7777",
  utilityB: "sk-or-utility-b-8888",
};

let server: Server;
let base = "";
const realFetch = globalThis.fetch;

beforeAll(async () => {
  await Promise.all(Object.values(gw).map((g) => g.start()));
  const app = express();
  app.use(express.json());
  app.use("/openrouter", openRouterRouter);
  app.use("/pi", piRouter);
  app.use("/codex", codexRouter);
  app.use("/voice", voiceRouter);
  app.use("/models", modelsRouter);
  app.use("/profiles", apiProfilesRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubGlobal("fetch", loopbackOnlyFetch(realFetch, refused));
});
afterAll(() => {
  server.close();
  for (const g of Object.values(gw)) g.stop();
  vi.unstubAllGlobals();
  delete process.env.PI_OFFLINE;
  rmSync(DATA, { recursive: true, force: true });
});

const named = (id: string, fields: object) => ({ id, name: id.toUpperCase(), fields, openRouterProfileId: "none", createdAt: "", updatedAt: "" });

beforeEach(() => {
  writeFileSync(
    SETTINGS,
    JSON.stringify({
      proxyMode: "local",
      openRouterApiKey: KEYS.utility,
      openRouterBaseUrl: gw.utility.v1,
      claudeCodeUseOpenRouter: true,
      claudeCodeOpenRouterApiKey: KEYS.claude,
      claudeCodeOpenRouterBaseUrl: `${gw.claude.origin}/api`,
      codexUseOpenRouter: true,
      codexOpenRouterApiKey: KEYS.codex,
      codexOpenRouterBaseUrl: gw.codex.v1,
      piApiKey: KEYS.pi,
      piBaseUrl: gw.pi.v1,
      apiProfiles: {
        "claude-code": [
          named("cc_b", { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: KEYS.claudeB, claudeCodeOpenRouterBaseUrl: `${gw.claude.origin}/api` }),
          named("cc_nokey", { claudeCodeUseOpenRouter: true }),
          named("cc_native", { apiKey: "sk-ant-native-9999" }),
        ],
        codex: [named("cx_b", { codexUseOpenRouter: true, codexOpenRouterApiKey: KEYS.codexB, codexOpenRouterBaseUrl: gw.codex.v1 })],
        pi: [named("pi_anthropic", { piProviderId: "anthropic", piApiKey: KEYS.piAnthropic, piBaseUrl: gw.pi.v1 })],
        openrouter: [{ id: "or_b", name: "OR B", fields: { openRouterApiKey: KEYS.utilityB, openRouterBaseUrl: gw.utility.v1 }, createdAt: "", updatedAt: "" }],
      },
    }),
  );
  for (const [name, g] of Object.entries(gw)) {
    g.reset();
    g.publicModels = [rawModel("vendor/public"), rawModel(`vendor/public-${name}`), rawModel("anthropic/claude-opus-5.6")];
    // Each key may use one model of its own, named after it.
    for (const key of Object.values(KEYS)) g.keys[key] = { "": [rawModel(`only/${key.slice(-4)}`), rawModel("anthropic/claude-opus-5.5")] };
  }
  resetKeyListsForTesting();
  resetOpenRouterModelsCacheForTesting();
  resetVoiceModelsCacheForTesting();
  resetSpeechModelsCacheForTesting();
  resetModelCatalogRefreshForTesting();
  requests.length = refused.length = logged.length = 0;
});

async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await realFetch(
    `${base}${path}`,
    body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  const text = await res.text();
  for (const key of Object.values(KEYS)) {
    expect(text).not.toContain(key);
    expect(logged.join("\n")).not.toContain(key);
  }
  return { status: res.status, body: JSON.parse(text) };
}
const ids = (body: any) => body.models.map((m: any) => m.id ?? m.value);
const keyed = () => requests.filter((r) => r.authorization !== undefined);
const USER = "/api/v1/models/user";

describe("each surface and profile asks its own host with its own key", () => {
  it.each([
    ["/openrouter/models?provider=claude-code", "claude", KEYS.claude],
    ["/openrouter/models?provider=claude-code&apiProfile=cc_b", "claude", KEYS.claudeB],
    ["/openrouter/models?provider=codex", "codex", KEYS.codex],
    ["/openrouter/models?provider=codex&apiProfile=cx_b", "codex", KEYS.codexB],
    ["/openrouter/models?provider=openrouter", "utility", KEYS.utility],
    ["/openrouter/models?provider=openrouter&apiProfile=or_b", "utility", KEYS.utilityB],
    ["/pi/models?providerId=openrouter&apiProfile=", "pi", KEYS.pi],
  ])("%s", async (path, host, key) => {
    const { status, body } = await call(path);
    expect(status).toBe(200);
    expect(body).toMatchObject({ list: "key", fetchedAt: expect.any(Number) });
    expect(body).not.toHaveProperty("listReason");
    // Exactly the key's own: pi's bundled catalog adds nothing either.
    expect(ids(body).sort()).toEqual(["anthropic/claude-opus-5.5", `only/${key.slice(-4)}`]);
    expect(keyed()).toEqual([{ host, path: USER, authorization: `Bearer ${key}` }]);
    expect(refused).toEqual([]);
  });

  it("lists voice models from the two lists of the profile's key", async () => {
    gw.utility.keys[KEYS.utilityB] = {
      "": [rawModel("chat/audio", { architecture: { input_modalities: ["text", "audio"] } }), rawModel("chat/text")],
      "?output_modalities=transcription": [{ id: "stt/allowed", name: "STT" }],
    };
    const { body } = await call("/voice/models?apiProfile=or_b");
    expect(body.list).toBe("key");
    expect(ids(body)).toEqual(["stt/allowed", "chat/audio"]);
    expect(requests.map((r) => [r.host, r.path, r.authorization]).sort()).toEqual([
      ["utility", USER, `Bearer ${KEYS.utilityB}`],
      ["utility", `${USER}?output_modalities=transcription`, `Bearer ${KEYS.utilityB}`],
    ]);
  });

  it("lists read-aloud models as the public voices this key may use, at its price", async () => {
    gw.utility.speech = [
      { id: "tts/allowed", name: "Allowed" },
      { id: "tts/blocked", name: "Blocked" },
    ];
    gw.utility.publicByQuery["?output_modalities=speech"] = [rawModel("tts/allowed", { pricing: { prompt: "0.000001" } })];
    gw.utility.keys[KEYS.utility] = { "?output_modalities=speech": [rawModel("tts/allowed", { pricing: { prompt: "0.000009" } })] };
    const publicList = (await call("/voice/speech/models")).body;
    expect(ids(publicList)).toEqual(["tts/allowed", "tts/blocked"]);
    expect(publicList).not.toHaveProperty("list");
    expect(keyed()).toEqual([]);

    const { body } = await call("/voice/speech/models?apiProfile=");
    expect(body.list).toBe("key");
    expect(ids(body)).toEqual(["tts/allowed"]);
    expect(body.models[0].pricePerMillionChars).toBeCloseTo(9);
    expect(keyed()).toEqual([{ host: "utility", path: `${USER}?output_modalities=speech`, authorization: `Bearer ${KEYS.utility}` }]);
  });
});

describe("a key that must not be sent", () => {
  it("pi's key for another provider goes nowhere, whichever way its profile is asked for", async () => {
    await call("/pi/models?providerId=anthropic&apiProfile=pi_anthropic");
    const { body } = await call("/pi/models?providerId=openrouter&apiProfile=pi_anthropic");
    expect(body).toMatchObject({ list: "public", listReason: "no-key" });
    await call("/models/refresh", { provider: "pi", piProviderId: "openrouter", apiProfile: "pi_anthropic" });
    expect(keyed()).toEqual([]);
    expect(requests.some((r) => r.authorization?.includes(KEYS.piAnthropic))).toBe(false);
  });

  it("requests without the new parameters stay public and keyless", async () => {
    const or = (await call("/openrouter/models")).body;
    expect(ids(or)).toContain("vendor/public-utility");
    expect(Object.keys(or).sort()).toEqual(["aliases", "fetchedAt", "models"]);
    const pi = (await call("/pi/models?providerId=openrouter")).body;
    expect(pi).not.toHaveProperty("list");
    expect(await call("/voice/models").then((r) => Object.keys(r.body).sort())).toEqual(["defaultModel", "models"]);
    await call("/models/refresh", { provider: "openrouter" });
    expect(requests.length).toBeGreaterThan(0);
    expect(keyed()).toEqual([]);
  });
});

describe("when the key's list can't be had", () => {
  it("says no-key for a profile without one, or not on OpenRouter", async () => {
    for (const id of ["cc_nokey", "cc_native"]) {
      const { body } = await call(`/openrouter/models?provider=claude-code&apiProfile=${id}`);
      expect(body).toMatchObject({ list: "public", listReason: "no-key" });
      expect(body).not.toMatchObject({ roleDefaults: { opus: expect.anything() } });
    }
    expect(keyed()).toEqual([]);
  });

  it.each([
    [401, "key-rejected"],
    [404, "unsupported"],
    [500, "unavailable"],
  ])("HTTP %s offers the same host's public list as %s", async (status, listReason) => {
    gw.codex.onUser = (req, res) => json(res, status, { error: `echo ${req.headers.authorization}` });
    const { body } = await call("/openrouter/models?provider=codex");
    expect(body).toMatchObject({ list: "public", listReason });
    expect(ids(body)).toContain("vendor/public-codex");
    expect(requests).toEqual([
      { host: "codex", path: USER, authorization: `Bearer ${KEYS.codex}` },
      { host: "codex", path: "/api/v1/models", authorization: undefined },
    ]);
  });

  it("pi's picker doesn't wait past the bound, and falls back to pi's catalog plus the public list", async () => {
    setListWaitForTesting({ coldMs: 100 });
    setKeyListFetchMsForTesting(5000);
    gw.pi.onUser = () => {};
    const { body } = await call("/pi/models?providerId=openrouter&apiProfile=");
    expect(body).toMatchObject({ list: "public", listReason: "unavailable", refreshFailed: true });
    expect(ids(body).length).toBeGreaterThan(50);
  });

  it("voice falls back whole when only one of its two lists is refused", async () => {
    gw.utility.onUser = (req, res) => (req.url!.includes("transcription") ? json(res, 404, {}) : json(res, 200, { data: [rawModel("only/chat")] }));
    const { body } = await call("/voice/models?apiProfile=");
    expect(body).toMatchObject({ list: "public", listReason: "unsupported" });
  });
});

describe("pi's descriptions", () => {
  it("are kept for a model both lists have; the ids are the key's", async () => {
    const bundled = (await getPiModels("openrouter", gw.pi.v1)).find((m) => m.reasoningEfforts?.length);
    gw.pi.keys[KEYS.pi] = { "": [rawModel(bundled!.value), rawModel("only/new")] };
    const { body } = await call("/pi/models?providerId=openrouter&apiProfile=");
    expect(body.models).toHaveLength(2);
    expect(body.models).toContainEqual(bundled);
  });
});

describe("roleDefaults", () => {
  it.each(["", "cc_b"])("are what the env builder sets for profile %j", async (id) => {
    gw.claude.keys[KEYS.claudeB] = { "": [rawModel("anthropic/claude-opus-4.8"), rawModel("anthropic/claude-sonnet-4.6")] };
    const { body } = await call(`/openrouter/models?provider=claude-code&apiProfile=${id}`);
    const env = getApiEnvOverrides(resolveEffectiveSettings({ kind: "new-chat", provider: "claude-code", ...(id && { profile: id }) }));
    expect(body.roleDefaults.opus).toBe(id ? "anthropic/claude-opus-4.8" : "anthropic/claude-opus-5.5");
    expect(body.roleDefaults).toEqual(
      JSON.parse(
        JSON.stringify({ opus: env.ANTHROPIC_DEFAULT_OPUS_MODEL, sonnet: env.ANTHROPIC_DEFAULT_SONNET_MODEL, haiku: env.ANTHROPIC_DEFAULT_HAIKU_MODEL }),
      ),
    );
  });

  it("agree with the env builder on the public fallback too", async () => {
    gw.claude.onUser = (_req, res) => json(res, 500, {});
    await call("/openrouter/models"); // the public catalog the env builder reads
    const { body } = await call("/openrouter/models?provider=claude-code");
    const env = getApiEnvOverrides(resolveEffectiveSettings({ kind: "new-chat", provider: "claude-code" }));
    expect(body.roleDefaults).toEqual({ opus: "anthropic/claude-opus-5.6" });
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("anthropic/claude-opus-5.6");
  });

  it("are only sent for Claude Code", async () => {
    expect((await call("/openrouter/models?provider=codex")).body).not.toHaveProperty("roleDefaults");
  });
});

describe("requests that can't be answered", () => {
  it.each([
    ["/openrouter/models?provider=pi", 400],
    ["/openrouter/models?apiProfile=cc_b", 400],
    ["/openrouter/models?provider=codex&apiProfile=a&apiProfile=b", 400],
    ["/openrouter/models?provider=codex&apiProfile=cc_b", 409], // another provider's profile
    ["/pi/models?providerId=openrouter&apiProfile=gone", 409],
    ["/voice/models?apiProfile=gone", 409],
    ["/voice/speech/models?apiProfile=gone", 409],
    ["/codex/reasoning?provider=claude-code&apiProfile=gone", 409],
  ])("%s → %s, and asks nobody", async (path, status) => {
    const res = await call(path);
    expect(res.status).toBe(status);
    expect(res.body.error).toEqual(expect.any(String));
    if (status === 409) expect(res.body.code).toEqual(expect.any(String));
    expect(requests).toEqual([]);
  });
});

describe("POST /api/models/refresh", () => {
  it("refreshes only the named profile's list, throttled per key", async () => {
    const press = (apiProfile: string) => call("/models/refresh", { provider: "openrouter", surface: "claude-code", apiProfile });
    expect((await press("")).body).toMatchObject({ provider: "openrouter", refreshed: true, ok: true });
    expect((await press("")).body).toMatchObject({ refreshed: false, retryAfterMs: expect.any(Number) });
    expect((await press("cc_b")).body).toMatchObject({ refreshed: true, ok: true });
    expect(requests).toEqual([
      { host: "claude", path: USER, authorization: `Bearer ${KEYS.claude}` },
      { host: "claude", path: USER, authorization: `Bearer ${KEYS.claudeB}` },
    ]);
  });

  it("refuses a surface or profile it has no use for", async () => {
    expect((await call("/models/refresh", { provider: "codex", surface: "codex" })).status).toBe(400);
    expect((await call("/models/refresh", { provider: "openrouter", surface: "pi" })).status).toBe(400);
    expect((await call("/models/refresh", { provider: "openrouter", apiProfile: "cc_b" })).status).toBe(400);
    expect((await call("/models/refresh", { provider: "openrouter", surface: "codex", apiProfile: "gone" })).status).toBe(409);
    expect(requests).toEqual([]);
  });
});

describe("GET /api/agent-settings/profiles", () => {
  it("says which profiles run on OpenRouter models", async () => {
    const { body } = await call("/profiles");
    const flags = (p: string) => Object.fromEntries(body.profiles[p].map((r: any) => [r.id, r.usesOpenRouter]));
    expect(flags("claude-code")).toEqual({ default: true, cc_b: true, cc_nokey: true, cc_native: false });
    expect(flags("codex")).toEqual({ default: true, cx_b: true });
    expect(body.profiles.pi.map((r: any) => [r.id, r.usesOpenRouter, r.piProviderId])).toEqual([
      ["default", true, "openrouter"],
      ["pi_anthropic", false, "anthropic"],
    ]);
    expect(body.profiles.openrouter[0]).not.toHaveProperty("usesOpenRouter");
  });
});

describe("list_openrouter_models", () => {
  async function tool(args: object, caller?: { provider: "claude-code" | "codex" | "pi"; apiProfileId?: string }) {
    const spec = buildCallboardToolsSpec(() => "chat", undefined, { includeJobTools: false, ...caller });
    const result: any = await spec.tools.find((t) => t.name === "list_openrouter_models")!.handler(args as never);
    for (const key of Object.values(KEYS)) expect(result.content[0].text).not.toContain(key);
    return result.content[0].text as string;
  }

  it("lists for the calling chat's own key", async () => {
    const out = JSON.parse(await tool({}, { provider: "claude-code", apiProfileId: "cc_b" }));
    expect(out).toMatchObject({ list: "key", total: 2 });
    expect(keyed()).toEqual([{ host: "claude", path: USER, authorization: `Bearer ${KEYS.claudeB}` }]);
  });

  it("never falls back to the account key for a chat whose profile links none", async () => {
    const out = JSON.parse(await tool({}, { provider: "claude-code", apiProfileId: "cc_native" }));
    expect(out).toMatchObject({ list: "public", listReason: "no-key" });
    expect(keyed()).toEqual([]);
  });

  it("lists for the engine and profile it is given, by name", async () => {
    const out = JSON.parse(await tool({ provider: "codex", apiProfile: "CX_B" }, { provider: "claude-code" }));
    expect(out.list).toBe("key");
    expect(keyed()).toEqual([{ host: "codex", path: USER, authorization: `Bearer ${KEYS.codexB}` }]);
  });

  it("refuses a profile that doesn't exist", async () => {
    expect(await tool({ provider: "codex", apiProfile: "gone" })).toMatch(/^Error: /);
    expect(requests).toEqual([]);
  });
});

it("listing models never rewrites the settings", async () => {
  const before = readFileSync(SETTINGS, "utf-8");
  await call("/openrouter/models?provider=claude-code");
  await call("/models/refresh", { provider: "openrouter", surface: "codex" });
  expect(readFileSync(SETTINGS, "utf-8")).toBe(before);
});
