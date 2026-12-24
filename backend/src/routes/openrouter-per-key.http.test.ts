/**
 * Every model-list request that names an engine and API profile, end to end:
 * real settings, routes and HTTP servers. The table that matters is which
 * `Authorization` value reached which host and path; the rest is the wire shape.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_READ_ALOUD_MODEL, DEFAULT_READ_ALOUD_VOICE, DEFAULT_VOICE_MODEL } from "shared";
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
const { resetVoiceModelsCacheForTesting, resolveVoiceModel } = await import("../services/openrouter-voice-models.js");
const { resetSpeechModelsCacheForTesting, resolveReadAloudChoice } = await import("../services/openrouter-speech-models.js");
const { MIN_MODEL_REFRESH_INTERVAL_MS, resetModelCatalogRefreshForTesting, throttleEntriesForTesting } = await import("../services/model-catalog-refresh.js");
const { clearPiModelCacheForTesting, getPiCatalogStatsForTesting, getPiModels } = await import("../agents/adapters/pi/modelCatalog.js");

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

/** Change the saved settings for one test. */
const save = (fields: object) => writeFileSync(SETTINGS, JSON.stringify({ ...JSON.parse(readFileSync(SETTINGS, "utf-8")), ...fields }));
const background = () => resolveEffectiveSettings({ kind: "background" });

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
    expect(
      keyed()
        .map((r) => [r.host, r.path, r.authorization])
        .sort(),
    ).toEqual([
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
    expect(requests).toHaveLength(2);
    expect(requests).toContainEqual({ host: "codex", path: USER, authorization: `Bearer ${KEYS.codex}` });
    expect(requests).toContainEqual({ host: "codex", path: "/api/v1/models", authorization: undefined });
  });

  it("a list that stalls is given up on after one wait, public list included", async () => {
    setListWaitForTesting({ coldMs: 150 });
    gw.codex.onUser = () => {};
    gw.codex.onPublic = () => {};
    const started = performance.now();
    const { body } = await call("/openrouter/models?provider=codex");
    expect(performance.now() - started).toBeLessThan(400);
    expect(body).toMatchObject({ models: [], list: "public", listReason: "unavailable", refreshFailed: true });
  });

  it.each(["/openrouter/models?provider=openrouter", "/voice/models?apiProfile=", "/voice/speech/models?apiProfile="])(
    "an aged list refused late and a stalled public list still share one wait: %s",
    async (path) => {
      expect((await call(path)).body.list).toBe("key");
      resetSpeechModelsCacheForTesting(); // its voices were just read; the fallback is the cold one
      setListWaitForTesting({ coldMs: 600 });
      gw.utility.onUser = (_req, res) => void setTimeout(() => json(res, 401, {}), 400);
      gw.utility.onPublic = gw.utility.onSpeech = () => {};
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 61 * 60_000 + Math.round(performance.now() - started));
      const started = performance.now();
      const { body } = await call(path);
      const took = performance.now() - started;
      clock.mockRestore();
      expect(body).toMatchObject({ list: "public", listReason: "key-rejected" });
      expect(took).toBeGreaterThan(390);
      expect(took).toBeLessThan(800);
    },
  );

  it.each([
    ["/openrouter/models?provider=openrouter", { id: "vendor/public" }],
    ["/voice/models?apiProfile=", { id: "stt/public" }],
    // Its voices load with the key's list in any case; the prices only with the public one.
    ["/voice/speech/models?apiProfile=", { id: "tts/public", pricePerMillionChars: 3 }],
  ])("a stalled key list still leaves the public one, loaded alongside it: %s", async (path, expected) => {
    setListWaitForTesting({ coldMs: 400 });
    gw.utility.onUser = () => {};
    const slowly = (data: unknown[]) => (_req: unknown, res: Parameters<typeof json>[0]) => void setTimeout(() => json(res, 200, { data }), 60);
    gw.utility.onSpeech = slowly([{ id: "tts/public" }]);
    gw.utility.onPublic = (req, res) =>
      slowly(
        req.url!.includes("speech")
          ? [rawModel("tts/public", { pricing: { prompt: "0.000003" } })]
          : req.url!.includes("transcription")
            ? [{ id: "stt/public" }]
            : [rawModel("vendor/public")],
      )(req, res);
    const { body } = await call(path);
    expect(body).toMatchObject({ list: "public", listReason: "unavailable" });
    expect(body.models).toEqual([expect.objectContaining(expected)]);
  });

  it("logs a configured host's origin and nothing after it", async () => {
    save({ codexOpenRouterBaseUrl: `${gw.codex.origin}/tenant-secret/v1`, openRouterBaseUrl: `${gw.utility.origin}/tenant-secret/v1` });
    await call("/openrouter/models?provider=codex");
    await call("/voice/speech/models?apiProfile=");
    await call("/voice/models");
    expect(logged.join("\n")).toContain(gw.codex.origin);
    expect(logged.join("\n")).toContain(gw.utility.origin);
    expect(logged.join("\n")).not.toContain("tenant-secret");
  });

  it("read-aloud without the public voices says so, rather than that the key allows nothing", async () => {
    gw.utility.onSpeech = (_req, res) => json(res, 503, {});
    gw.utility.keys[KEYS.utility] = { "?output_modalities=speech": [rawModel("tts/allowed")] };
    const { body } = await call("/voice/speech/models?apiProfile=");
    expect(body).toMatchObject({ models: [], list: "public", listReason: "unavailable" });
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

describe("voice and read-aloud defaults", () => {
  const speech = (id: string, voices: string[] | null, formats = ["mp3"]) => ({
    id,
    name: id,
    output_modalities: [
      {
        type: "speech",
        supported_parameters: { voice: voices ? { type: "enum", values: voices } : { type: "unknown" }, response_format: { type: "enum", values: formats } },
      },
    ],
  });
  const allowSpeech = (...ids: string[]) => (gw.utility.keys[KEYS.utility] = { "?output_modalities=speech": ids.map((id) => rawModel(id)) });
  const allowVoice = (transcription: string[], chat: string[] = []) =>
    (gw.utility.keys[KEYS.utility] = {
      "": chat.map((id) => rawModel(id, { architecture: { input_modalities: ["audio"] } })),
      "?output_modalities=transcription": transcription.map((id) => ({ id })),
    });
  beforeEach(() => {
    gw.utility.speech = [
      speech("tts/a-pcm", ["x"], ["pcm"]),
      speech("tts/b-free", null),
      speech("tts/c", ["cora", "cole"]),
      speech(DEFAULT_READ_ALOUD_MODEL, [DEFAULT_READ_ALOUD_VOICE]),
    ];
  });

  it.each([
    ["the fixed default when the key has it", ["a/stt", DEFAULT_VOICE_MODEL], [], DEFAULT_VOICE_MODEL, "transcription"],
    ["else its first transcription model", ["z/stt", "b/stt"], ["a/chat"], "b/stt", "transcription"],
    ["else its first chat model", [], ["z/chat", "a/chat"], "a/chat", "chat"],
    ["the fixed default when it has none", [], [], DEFAULT_VOICE_MODEL, "transcription"],
  ])("voice: %s, the same for Settings and a recording", async (_what, transcription, chat, model, kind) => {
    allowVoice(transcription, chat);
    expect((await call("/voice/models?apiProfile=")).body).toMatchObject({ list: "key", defaultModel: model });
    expect(await resolveVoiceModel(background())).toEqual({ model, kind });
  });

  it.each([
    ["the fixed default when the key has it", ["tts/c", DEFAULT_READ_ALOUD_MODEL], DEFAULT_READ_ALOUD_MODEL, DEFAULT_READ_ALOUD_VOICE],
    ["else the first with mp3 and a known voice", ["tts/a-pcm", "tts/b-free", "tts/c"], "tts/c", "cora"],
    ["else the first with mp3, and no voice", ["tts/a-pcm", "tts/b-free"], "tts/b-free", ""],
    ["the fixed default when it has none", [], DEFAULT_READ_ALOUD_MODEL, DEFAULT_READ_ALOUD_VOICE],
  ])("read aloud: %s, the same for Settings and a message", async (_what, allowed, model, voice) => {
    allowSpeech(...allowed);
    expect((await call("/voice/speech/models?apiProfile=")).body).toMatchObject({ list: "key", defaultModel: model, defaultVoice: voice });
    expect(await resolveReadAloudChoice(background())).toMatchObject({ model, voice: voice || null });
  });

  it.each([
    ["a model that has it", ["tts/b-free", "tts/c", "tts/d"], "cole", "tts/d"],
    ["the default when none does", ["tts/b-free", "tts/c"], "cole", DEFAULT_READ_ALOUD_MODEL],
    ["the default when only a pcm model does", ["tts/a-pcm", "tts/c"], "x", DEFAULT_READ_ALOUD_MODEL],
  ])("read aloud: a saved voice is never changed, so it runs on %s", async (_what, allowed, saved, model) => {
    gw.utility.speech.push(speech("tts/d", ["dora", "cole"]));
    gw.utility.speech = gw.utility.speech.map((m) => (m.id === "tts/c" ? speech("tts/c", ["cora"]) : m));
    allowSpeech(...allowed);
    save({ openRouterTtsVoice: ` ${saved} ` });
    expect((await call("/voice/speech/models?apiProfile=")).body).toMatchObject({ list: "key", defaultModel: model });
    expect(await resolveReadAloudChoice(background())).toMatchObject({ model, voice: saved });
  });

  it("a saved model is used although the key's list lacks it", async () => {
    allowVoice(["b/stt"]);
    save({ openRouterVoiceModel: "mine/stt" });
    expect(await resolveVoiceModel(background())).toMatchObject({ model: "mine/stt" });
    allowSpeech("tts/c"); // a substitute is there to be picked
    save({ openRouterTtsModel: "mine/tts" });
    expect(await resolveReadAloudChoice(background())).toMatchObject({ model: "mine/tts", voice: null });
    save({ openRouterTtsVoice: "mine" });
    expect(await resolveReadAloudChoice(background())).toMatchObject({ model: "mine/tts", voice: "mine" });
  });

  it("stay the fixed ones while the key's list is unknown, and in answers without a profile", async () => {
    allowVoice(["b/stt"]);
    expect((await call("/voice/models")).body.defaultModel).toBe(DEFAULT_VOICE_MODEL);
    gw.utility.onUser = (_req, res) => json(res, 500, {});
    expect((await call("/voice/models?apiProfile=")).body).toMatchObject({ list: "public", defaultModel: DEFAULT_VOICE_MODEL });
    expect(await resolveVoiceModel(background())).toEqual({ model: DEFAULT_VOICE_MODEL, kind: "transcription" });
    expect((await call("/voice/speech/models?apiProfile=")).body).toMatchObject({ list: "public", defaultModel: DEFAULT_READ_ALOUD_MODEL });
    expect(await resolveReadAloudChoice(background())).toMatchObject({ model: DEFAULT_READ_ALOUD_MODEL, voice: DEFAULT_READ_ALOUD_VOICE });
  });
});

describe("two OpenRouter profiles on different hosts", () => {
  const profiles = [
    { id: "or_a", chat: "cc_a", host: "codex" as const, key: "sk-or-host-a-aaaa", tts: "tts/a", stt: "stt/a" },
    { id: "or_c", chat: "cc_c", host: "pi" as const, key: "sk-or-host-c-cccc", tts: "tts/c", stt: "stt/c" },
  ];
  const speech = (id: string) => ({
    id,
    output_modalities: [{ type: "speech", supported_parameters: { voice: { type: "enum", values: [`voice-of-${id}`] } } }],
  });
  const wav = () => {
    const buf = Buffer.alloc(3244);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(3236, 4);
    buf.write("WAVEfmt ", 8, "ascii");
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(16000, 24);
    buf.writeUInt32LE(32000, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write("data", 36, "ascii");
    buf.writeUInt32LE(3200, 40);
    return buf;
  };

  beforeEach(() => {
    save({
      apiProfiles: {
        "claude-code": profiles.map((p) => ({ ...named(p.chat, { apiKey: "sk-ant-x" }), openRouterProfileId: p.id })),
        openrouter: profiles.map((p) => ({ id: p.id, name: p.id, fields: { openRouterApiKey: p.key, openRouterBaseUrl: gw[p.host].v1 } })),
      },
    });
    for (const p of [...profiles, { host: "utility" as const, key: KEYS.utility, tts: "tts/utility", stt: "stt/utility" }]) {
      const g = gw[p.host];
      g.speech = [speech(p.tts)];
      g.publicByQuery["?output_modalities=transcription"] = [{ id: p.stt }];
      g.keys[p.key] = { "?output_modalities=speech": [rawModel(p.tts)], "?output_modalities=transcription": [{ id: p.stt }] };
    }
  });
  /** Every request went to this profile's host, and every key sent was its own. */
  const onlyFor = (p: (typeof profiles)[number]) => {
    expect(new Set(requests.map((r) => r.host))).toEqual(new Set([p.host]));
    expect(new Set(keyed().map((r) => r.authorization))).toEqual(new Set([`Bearer ${p.key}`]));
  };

  it.each(profiles)("reads aloud for a chat on $id: its key picks the model and its host speaks it", async (p) => {
    const res = await realFetch(`${base}/voice/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `Hello from ${p.id}.`, provider: "claude-code", apiProfile: p.chat }),
    });
    expect(res.status).toBe(200);
    expect(gw[p.host].posts).toEqual([
      { path: "/api/v1/audio/speech", authorization: `Bearer ${p.key}`, body: expect.objectContaining({ model: p.tts, voice: `voice-of-${p.tts}` }) },
    ]);
    onlyFor(p);
  });

  it.each(profiles)("transcribes for a chat on $id: its key picks the model and its host transcribes", async (p) => {
    const form = new FormData();
    form.append("audio", new Blob([wav()], { type: "audio/wav" }), "a.wav");
    form.append("provider", "claude-code");
    form.append("apiProfile", p.chat);
    const res = await realFetch(`${base}/voice/transcribe`, { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(gw[p.host].posts).toEqual([
      { path: "/api/v1/audio/transcriptions", authorization: `Bearer ${p.key}`, body: expect.objectContaining({ model: p.stt }) },
    ]);
    onlyFor(p);
  });

  /** Save the same model in both profiles. */
  const saveModel = (fields: object) =>
    save({
      apiProfiles: {
        "claude-code": profiles.map((p) => ({ ...named(p.chat, { apiKey: "sk-ant-x" }), openRouterProfileId: p.id })),
        openrouter: profiles.map((p) => ({ id: p.id, name: p.id, fields: { openRouterApiKey: p.key, openRouterBaseUrl: gw[p.host].v1, ...fields } })),
      },
    });

  it.each(profiles)("asks $id's own host, without the key, how to call a saved voice model", async (p) => {
    saveModel({ openRouterVoiceModel: "mine/stt" });
    gw[p.host].publicByQuery["?output_modalities=transcription"] = [{ id: "mine/stt" }];
    const form = new FormData();
    form.append("audio", new Blob([wav()], { type: "audio/wav" }), "a.wav");
    form.append("provider", "claude-code");
    form.append("apiProfile", p.chat);
    expect((await realFetch(`${base}/voice/transcribe`, { method: "POST", body: form })).status).toBe(200);
    expect(gw[p.host].posts.map((r) => r.path)).toEqual(["/api/v1/audio/transcriptions"]);
    onlyFor(p);
    expect(keyed().map((r) => r.path)).toEqual(["/api/v1/audio/transcriptions"]);
  });

  it("still looks a saved model up, on the account-wide host as before, when the base URL has a query", async () => {
    save({ openRouterVoiceModel: "mine/stt", openRouterBaseUrl: `${gw.utility.v1}?token=x` });
    // Such a base puts every path into its query: a gateway that routes on it.
    gw.utility.onRequest = (req, res) => json(res, 200, { data: req.url!.includes("transcription") ? [{ id: "mine/stt" }] : [] });
    expect(await resolveVoiceModel(background())).toEqual({ model: "mine/stt", kind: "transcription" });
    expect(keyed()).toEqual([]);
  });

  it.each(profiles)("asks $id's own host, without the key, about a saved read-aloud model", async (p) => {
    saveModel({ openRouterTtsModel: "mine/tts" });
    const mine = { ...speech(p.tts), id: "mine/tts" };
    gw[p.host].speech = [mine];
    const speak = () =>
      realFetch(`${base}/voice/speech`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `Saved model on ${p.id}.`, provider: "claude-code", apiProfile: p.chat }),
      });
    expect((await speak()).status).toBe(200);
    expect(gw[p.host].posts.map((r) => r.body)).toEqual([expect.objectContaining({ model: "mine/tts", voice: `voice-of-${p.tts}` })]);
    onlyFor(p);
    expect(keyed().map((r) => r.path)).toEqual(["/api/v1/audio/speech"]);
  });

  it.each(profiles)("lists $id's voices and public models from its own host", async (p) => {
    expect((await call(`/voice/speech/models?apiProfile=${p.id}`)).body).toMatchObject({ list: "key", models: [{ id: p.tts }] });
    resetKeyListsForTesting();
    resetSpeechModelsCacheForTesting();
    gw[p.host].onUser = (_req, res) => json(res, 500, {});
    const speechList = (await call(`/voice/speech/models?apiProfile=${p.id}`)).body;
    expect(speechList).toMatchObject({ list: "public", models: [{ id: p.tts }] });
    const voiceList = (await call(`/voice/models?apiProfile=${p.id}`)).body;
    expect(voiceList).toMatchObject({ list: "public", models: [{ id: p.stt }] });
    onlyFor(p);
  });
});

describe("pi's saved list, narrowed by another key's turn", () => {
  const STORE = join(DATA, "pi-agent", "models-store.json");
  beforeEach(async () => {
    const shared = {
      id: "anthropic/claude-opus-5.5",
      name: "Another key's description",
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: gw.pi.v1,
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 1000,
    };
    mkdirSync(join(DATA, "pi-agent"), { recursive: true });
    writeFileSync(STORE, JSON.stringify({ openrouter: { models: [shared, { ...shared, id: "other-key/private" }], checkedAt: Date.now() } }));
    clearPiModelCacheForTesting();
    // Control: this store is what pi's shared runtime reads.
    expect((await getPiModels("openrouter", gw.pi.v1)).map((m) => m.value)).toContain("other-key/private");
  });
  afterEach(() => {
    rmSync(STORE, { force: true });
    clearPiModelCacheForTesting();
  });

  it("doesn't describe this key's models", async () => {
    const { body } = await call("/pi/models?providerId=openrouter&apiProfile=");
    expect(body.list).toBe("key");
    expect(ids(body)).toContain("anthropic/claude-opus-5.5");
    expect(JSON.stringify(body)).not.toMatch(/Another key|other-key/);
  });

  it("isn't offered as the public list", async () => {
    gw.pi.onUser = (_req, res) => json(res, 401, {});
    const { body } = await call("/pi/models?providerId=openrouter&apiProfile=");
    expect(body).toMatchObject({ list: "public", listReason: "key-rejected" });
    expect(ids(body).length).toBeGreaterThan(50);
    expect(JSON.stringify(body)).not.toMatch(/Another key|other-key/);
  });
});

describe("pi's descriptions", () => {
  it("are all it offers, and nothing is asked, when the settings can't be read", async () => {
    writeFileSync(SETTINGS, "{ not json");
    const { body } = await call("/pi/models?providerId=openrouter&apiProfile=");
    expect(ids(body).length).toBeGreaterThan(50);
    expect(body).toMatchObject({ refreshFailed: true });
    expect(body).not.toHaveProperty("list");
    expect(requests).toEqual([]);
  });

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
    gw.utility.publicModels = [rawModel("anthropic/claude-opus-9.9")]; // another host's, cached first
    await call("/openrouter/models");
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
    ["/codex/reasoning?provider=codex&apiProfile=a&apiProfile=b", 400],
    ["/pi/models?providerId=openrouter&apiProfile=a&apiProfile=b", 400],
    ["/pi/models?providerId=anthropic&apiProfile=a&apiProfile=b", 400],
    ["/voice/models?apiProfile=a&apiProfile=b", 400],
    ["/voice/speech/models?apiProfile=a&apiProfile=b", 400],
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

  it("fetches a list pi and OpenRouter share once, and pi's own catalog with it", async () => {
    save({ piApiKey: KEYS.utility, piBaseUrl: gw.utility.v1 });
    expect((await call("/models/refresh", { provider: "openrouter", surface: "openrouter", apiProfile: "" })).body).toMatchObject({
      refreshed: true,
      ok: true,
    });
    const before = getPiCatalogStatsForTesting().revalidations;
    const pi = await call("/models/refresh", { provider: "pi", piProviderId: "openrouter", apiProfile: "" });
    expect(pi.body).toMatchObject({ refreshed: true, fetchedAt: expect.any(Number) });
    expect(keyed()).toHaveLength(1);
    expect(getPiCatalogStatsForTesting().revalidations).toBe(before + 1);
  });

  it.each([
    ["the key's list", undefined, [{ host: "pi", path: USER, authorization: `Bearer ${KEYS.pi}` }]],
    [
      "its host's public list when the key is refused",
      401,
      [
        { host: "pi", path: USER, authorization: `Bearer ${KEYS.pi}` },
        { host: "pi", path: "/api/v1/models" },
      ],
    ],
  ])("pi's fetches %s, from pi's host", async (_what, status, expected) => {
    if (status) gw.pi.onUser = (_req, res) => json(res, status, {});
    const { body } = await call("/models/refresh", { provider: "pi", piProviderId: "openrouter", apiProfile: "" });
    expect(body).toMatchObject({ refreshed: true });
    expect(requests).toEqual(expected);
  });

  it("forgets presses past their interval", async () => {
    const press = (surface: string, apiProfile: string) => call("/models/refresh", { provider: "openrouter", surface, apiProfile });
    await press("claude-code", "");
    await press("claude-code", "cc_b");
    expect(throttleEntriesForTesting()).toBe(2);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + MIN_MODEL_REFRESH_INTERVAL_MS);
    await press("codex", "");
    clock.mockRestore();
    expect(throttleEntriesForTesting()).toBe(1);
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

  it("says nothing when the settings can't be read", async () => {
    writeFileSync(SETTINGS, "{ not json");
    const { body } = await call("/profiles");
    for (const p of ["claude-code", "codex", "pi"]) {
      expect(body.profiles[p][0]).not.toHaveProperty("usesOpenRouter");
      expect(body.profiles[p][0]).not.toHaveProperty("piProviderId");
    }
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

  it.each([{ apiProfile: "" }, { apiProfile: "  " }, { provider: "claude-code" }, { provider: "claude-code", apiProfile: " " }])(
    "keeps the chat's own profile for %j",
    async (args) => {
      await tool(args, { provider: "claude-code", apiProfileId: "cc_b" });
      expect(keyed()).toEqual([{ host: "claude", path: USER, authorization: `Bearer ${KEYS.claudeB}` }]);
    },
  );

  it("lists for the utility key when the chat's engine isn't on OpenRouter", async () => {
    save({ claudeCodeUseOpenRouter: false });
    expect(JSON.parse(await tool({}, { provider: "claude-code" }))).toMatchObject({ list: "key", total: 2 });
    expect(keyed()).toEqual([{ host: "utility", path: USER, authorization: `Bearer ${KEYS.utility}` }]);
  });

  it("says when a list couldn't be fetched, or the settings read", async () => {
    gw.claude.onUser = gw.claude.onPublic = (_req, res) => json(res, 500, {});
    expect(JSON.parse(await tool({}, { provider: "claude-code" }))).toMatchObject({ total: 0, refreshFailed: true });
    writeFileSync(SETTINGS, "{ not json");
    expect(JSON.parse(await tool({}, { provider: "claude-code" }))).toMatchObject({ total: 0, refreshFailed: true });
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
