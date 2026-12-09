/**
 * The API-profile parts of the client: voice requests name their chat (so the
 * server uses that chat's OpenRouter credential), and a profile listing of any
 * other shape — an older daemon — reads as "no profiles", never as data.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { isApiProfilesListing, loadApiProfiles, synthesizeSpeech, transcribeAudio } from "./api";

type Call = [string, RequestInit];

function stubFetch(body: unknown, extra: Record<string, unknown> = {}) {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => body,
    blob: async () => new Blob([]),
    headers: new Headers(),
    ...extra,
  }));
  vi.stubGlobal("fetch", fetcher);
  return () => fetcher.mock.calls as unknown as Call[];
}

afterEach(() => vi.unstubAllGlobals());

const wav = () => new Blob([new Uint8Array([1])], { type: "audio/wav" });

describe("voice requests name their chat", () => {
  it("dictation into a chat sends its id", async () => {
    const calls = stubFetch({ text: "hi", model: "m", durationMs: 1 });
    await transcribeAudio(wav(), undefined, { chatId: "chat-1" });
    const form = calls()[0][1].body as FormData;
    expect(form.get("chatId")).toBe("chat-1");
    expect(form.get("provider")).toBeNull();
  });

  it("dictation into a chat not created yet sends its engine and profile", async () => {
    const calls = stubFetch({ text: "hi", model: "m", durationMs: 1 });
    await transcribeAudio(wav(), undefined, { provider: "pi", apiProfile: "prof_pi" });
    const form = calls()[0][1].body as FormData;
    expect([form.get("chatId"), form.get("provider"), form.get("apiProfile")]).toEqual([null, "pi", "prof_pi"]);
  });

  it("read aloud sends the message's chat id, and nothing when it has none", async () => {
    const calls = stubFetch({});
    await synthesizeSpeech("hello", undefined, { chatId: "chat-1" });
    await synthesizeSpeech("hello");
    expect(JSON.parse(calls()[0][1].body as string)).toEqual({ text: "hello", chatId: "chat-1" });
    expect(JSON.parse(calls()[1][1].body as string)).toEqual({ text: "hello" });
  });
});

describe("the profile listing", () => {
  const good = {
    profiles: { "claude-code": [{ id: "default", name: "Default" }], codex: [{ id: "default", name: "Default" }], pi: [], openrouter: [] },
    active: { "claude-code": "default", codex: "default", pi: "default", openrouter: "default" },
  };

  it("accepts a listing for every provider, and nothing else", () => {
    expect(isApiProfilesListing(good)).toBe(true);
    expect(isApiProfilesListing({})).toBe(false);
    expect(isApiProfilesListing({ ...good, active: { ...good.active, pi: undefined } })).toBe(false);
    expect(isApiProfilesListing({ ...good, profiles: { ...good.profiles, codex: [{ name: "no id" }] } })).toBe(false);
  });

  it("an older daemon's answer loads as null — the profile UI hides itself", async () => {
    stubFetch({ error: "Not found" });
    await expect(loadApiProfiles()).resolves.toBeNull();
    stubFetch(good);
    await expect(loadApiProfiles()).resolves.toEqual(good);
  });
});
