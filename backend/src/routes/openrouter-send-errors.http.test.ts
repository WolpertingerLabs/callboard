/**
 * What a user, a log line and an HTTP error get to see when a request that
 * sends content to OpenRouter fails: transcription, read aloud and the utility
 * completion client (driven through theme generation, the one caller that
 * answers with its error text). Real settings, routes and HTTP servers.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeGateway, json, loopbackOnlyFetch, type GatewayRequest } from "../services/__fixtures__/openrouter-gateway.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-send-errors-"));
process.env.CALLBOARD_DATA_DIR = DATA;

vi.mock("../services/claude.js", () => ({ getActiveSession: () => undefined, getPendingRequest: () => null }));
const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));
vi.mock("../utils/logger.js", async (importOriginal) => {
  const push = (message: string) => void logged.push(String(message));
  return { ...(await importOriginal<object>()), createLogger: () => ({ debug: push, info: push, warn: push, error: push }) };
});

const { voiceRouter } = await import("./voice.js");
const { themesRouter } = await import("./themes.js");
const { resetKeyListsForTesting } = await import("../services/openrouter-key-models.js");
const { resetOpenRouterModelsCacheForTesting } = await import("../services/openrouter-models.js");
const { resetVoiceModelsCacheForTesting } = await import("../services/openrouter-voice-models.js");
const { resetSpeechModelsCacheForTesting } = await import("../services/openrouter-speech-models.js");
const { resetReadAloudCacheForTesting } = await import("../services/read-aloud.js");

const requests: GatewayRequest[] = [];
const gw = new FakeGateway("openrouter", requests);
const refused: string[] = [];
const realFetch = globalThis.fetch;
let server: Server;
let base = "";

beforeAll(async () => {
  await gw.start();
  const app = express();
  app.use(express.json());
  app.use("/voice", voiceRouter);
  app.use("/themes", themesRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  gw.stop();
  rmSync(DATA, { recursive: true, force: true });
});

const KEY = "sk-or-send-path-1234";
const save = (fields: object = {}) =>
  writeFileSync(
    join(DATA, "agent-settings.json"),
    JSON.stringify({
      proxyMode: "local",
      openRouterApiKey: KEY,
      openRouterBaseUrl: gw.v1,
      openRouterUtilityCompletions: true,
      ...fields,
    }),
  );

beforeEach(() => {
  save();
  gw.reset();
  resetKeyListsForTesting();
  resetOpenRouterModelsCacheForTesting();
  resetVoiceModelsCacheForTesting();
  resetSpeechModelsCacheForTesting();
  resetReadAloudCacheForTesting();
  requests.length = logged.length = refused.length = 0;
  vi.stubGlobal("fetch", loopbackOnlyFetch(realFetch, refused));
  // The attempts' 45 s and 60 s ceilings and the backoff between them, shortened.
  const short = (ms?: number) => (ms === 45_000 || ms === 60_000 ? 150 : ms === 500 || ms === 1500 ? 5 : ms);
  const realTimeout = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (fn: () => void, ms?: number, ...args: unknown[]) => realTimeout(fn, short(ms), ...args));
  const realSignal = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => realSignal(short(ms)!));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function wav(): Buffer {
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
}
const post = async (path: string, body: object) => {
  const res = await realFetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
};
/** The three ways content is sent, as a user triggers them. */
const senders: [string, () => Promise<{ status: number; text: string }>][] = [
  [
    "transcription",
    async () => {
      const form = new FormData();
      form.append("audio", new Blob([new Uint8Array(wav())], { type: "audio/wav" }), "a.wav");
      const res = await realFetch(`${base}/voice/transcribe`, { method: "POST", body: form });
      return { status: res.status, text: await res.text() };
    },
  ],
  ["read aloud", () => post("/voice/speech", { text: "Hello." })],
  ["utility completion", () => post("/themes/generate", { name: "probe", description: "blue" })],
];

const upstream = (status: number, message: string) => (_req: unknown, res: ServerResponse) => json(res, status, { error: { code: status, message } });

const theme = (details: string) => ({ status: 502, body: expect.objectContaining({ details }) });
const voice = (status: number, error: string, code: string) => ({ status, body: { error, code } });
const parsed = ({ status, text }: { status: number; text: string }) => ({ status, body: JSON.parse(text) as unknown });

describe("the provider's own explanation still reaches the user", () => {
  it.each([
    [401, "Unauthorized", "No auth credentials found"],
    [402, "Payment Required", "Insufficient credits"],
    [429, "Too Many Requests", "Rate limit exceeded"],
  ])("HTTP %s", async (status, statusText, message) => {
    gw.onPost = upstream(status, message);
    const [transcription, speech, utility] = await Promise.all(senders.map(([, run]) => run().then(parsed)));
    expect(transcription).toEqual(voice(502, `Transcription failed: ${message}`, "TRANSCRIPTION_FAILED"));
    expect(speech).toEqual(voice(502, `Read aloud failed: ${message}`, "SPEECH_FAILED"));
    expect(utility).toEqual(theme(`OpenRouter HTTP ${status} ${statusText} — ${JSON.stringify({ error: { code: status, message } })}`));
  });

  it("a timeout", async () => {
    gw.onPost = () => {};
    const [transcription, speech, utility] = await Promise.all(senders.map(([, run]) => run().then(parsed)));
    expect(transcription).toEqual(voice(504, "Transcription timed out", "TRANSCRIPTION_TIMEOUT"));
    expect(speech).toEqual(voice(504, "Read aloud timed out", "SPEECH_TIMEOUT"));
    expect(utility).toEqual(theme("OpenRouter completion timed out after 60000ms"));
  });
});

describe.each(senders)("%s", (_what, run) => {
  /** Neither the response nor any log line may hold `secret`. */
  const nowhere = (text: string, secret: string) => {
    expect(text).not.toContain(secret);
    expect(logged.join("\n")).not.toContain(secret);
  };

  it.each(["marker-a\nmarker-b", "marker-a marker-b", "marker-a\u2028marker-b"])(
    "refuses a saved key that can't be one, without quoting it: %j",
    async (key) => {
      save({ openRouterApiKey: key });
      const { status, text } = await run();
      expect(status).toBe(502);
      expect(text).toContain("saved OpenRouter API key");
      nowhere(text, "marker-");
      expect(gw.posts).toEqual([]);
    },
  );

  it.each([
    ["a password", (v1: string) => v1.replace("://", "://user:marker-pw@")],
    ["a query", (v1: string) => `${v1}?token=marker-query`],
    ["a bare ?", (v1: string) => `${v1}?`],
  ])("refuses a base URL with %s, without quoting it", async (_part, change) => {
    save({ openRouterBaseUrl: change(gw.v1) });
    const { status, text } = await run();
    expect(status).toBe(502);
    expect(text).toContain("saved OpenRouter base URL");
    nowhere(text, "marker-");
    expect(requests.filter((r) => r.authorization)).toEqual([]);
    expect(gw.posts).toEqual([]);
  });

  it("reports an unreachable host by the kind of failure, not its address", async () => {
    const closed = new FakeGateway("closed", []);
    await closed.start();
    const url = closed.v1;
    closed.stop();
    save({ openRouterBaseUrl: `${url}/marker-path` });
    const { status, text } = await run();
    expect(status).toBe(502);
    expect(text).toContain("OpenRouter could not be reached (TypeError ECONNREFUSED)");
    nowhere(text, "marker-path");
  });

  it("never repeats what fetch says", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("marker-fetch", { cause: new Error("marker-cause") });
    });
    const { status, text } = await run();
    expect(status).toBe(502);
    expect(text).toContain("OpenRouter could not be reached (TypeError)");
    nowhere(text, "marker-");
  });

  it("never quotes a reply it can't read", async () => {
    gw.onPost = (_req, res) => void res.writeHead(200, { "content-type": "application/octet-stream" }).end("marker-body");
    const { status, text } = await run();
    expect(status).toBe(502);
    nowhere(text, "marker-");
  });
});
