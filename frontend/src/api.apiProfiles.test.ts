/**
 * The API-profile parts of the client: voice requests name their chat (so the
 * server uses that chat's OpenRouter credential), and a profile listing of any
 * other shape — an older daemon — reads as "no profiles", never as data.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_PROFILES_TIMEOUT_MS,
  ApiProfilesUnavailableError,
  fetchApiProfiles,
  isApiProfilesListing,
  loadApiProfiles,
  synthesizeSpeech,
  transcribeAudio,
} from "./api";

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

  it("fetchApiProfiles tells an older daemon (404, or not a listing) from a failure", async () => {
    stubFetch(good);
    await expect(fetchApiProfiles()).resolves.toEqual({ listing: good });
    // Every route 404s (so /system-info too): not a daemon answering — a failure.
    stubFetch({ error: "Not found" }, { ok: false, status: 404 });
    await expect(fetchApiProfiles()).rejects.toBeInstanceOf(ApiProfilesUnavailableError);
    stubFetch({ something: "else" });
    await expect(fetchApiProfiles()).resolves.toBe("unsupported");
    // Not JSON at all, and /system-info isn't JSON either: something in front
    // of the daemon (a tunnel's error page), not an older daemon.
    stubFetch(null, { json: async () => JSON.parse("<!doctype html>") });
    await expect(fetchApiProfiles()).rejects.toBeInstanceOf(ApiProfilesUnavailableError);
    stubFetch({ error: "boom" }, { ok: false, status: 500 });
    await expect(fetchApiProfiles()).rejects.toBeInstanceOf(ApiProfilesUnavailableError);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(fetchApiProfiles()).rejects.toBeInstanceOf(ApiProfilesUnavailableError);
  });

  it("a 404 or non-listing counts as an older daemon only once /system-info answers as one", async () => {
    const route = (profiles: () => unknown, systemInfo: () => unknown) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => (String(url).endsWith("/agent-settings/profiles") ? profiles() : systemInfo())),
      );
    const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    const html = (status: number) => ({ ok: status < 400, status, json: async () => JSON.parse("<html>") });
    // A daemon from before profiles: the listing is unknown, system-info answers.
    route(
      () => json(404, { error: "Not found" }),
      () => json(200, { version: "1.0.60" }),
    );
    await expect(fetchApiProfiles()).resolves.toBe("unsupported");
    // Its app shell (an HTML 200) for the unknown route: same.
    route(
      () => html(200),
      () => json(200, { version: "1.0.60" }),
    );
    await expect(fetchApiProfiles()).resolves.toBe("unsupported");
    // A proxy answering 404 for everything, or an HTML error page: a failure.
    route(
      () => json(404, {}),
      () => json(404, {}),
    );
    await expect(fetchApiProfiles()).rejects.toBeInstanceOf(ApiProfilesUnavailableError);
    route(
      () => html(200),
      () => html(200),
    );
    await expect(fetchApiProfiles()).rejects.toBeInstanceOf(ApiProfilesUnavailableError);
    // A daemon that says it has profiles but whose listing 404s (a proxy rule): a failure.
    route(
      () => json(404, {}),
      () => json(200, { version: "1.0.80", apiProfiles: true }),
    );
    await expect(fetchApiProfiles()).rejects.toThrow(/has API profiles/);
  });

  it("voice and read aloud for an existing chat send its id with the guard; a 409 api_profile_changed is explained and re-reads the chat", async () => {
    const changed = vi.fn();
    window.addEventListener("callboard:api-profile-changed", changed);
    try {
      const refuse = () =>
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ error: "changed", code: "api_profile_changed", currentApiProfile: "default" }) })),
        );
      refuse();
      await expect(transcribeAudio(new Blob([]), undefined, { chatId: "c1", expectedApiProfile: "prof_hipaa" })).rejects.toThrow(
        /switched to another API profile elsewhere, so the recording wasn't transcribed/,
      );
      const form = (vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
      expect(form.get("chatId")).toBe("c1");
      expect(form.get("expectedApiProfile")).toBe("prof_hipaa");
      expect(changed).toHaveBeenCalledTimes(1);
      refuse();
      await expect(synthesizeSpeech("hello", undefined, { chatId: "c1", expectedApiProfile: "prof_hipaa" })).rejects.toThrow(/so it wasn't read aloud/);
      const body = JSON.parse(String((vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit])[1].body));
      expect(body).toMatchObject({ chatId: "c1", expectedApiProfile: "prof_hipaa" });
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("callboard:api-profile-changed", changed);
    }
  });

  it("fetchApiProfiles gives up after API_PROFILES_TIMEOUT_MS (10 s) with no answer: a failure, not 'no profiles'", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
        ),
      );
      expect(API_PROFILES_TIMEOUT_MS).toBe(10_000);
      const answer = fetchApiProfiles();
      const settled = vi.fn();
      answer.then(settled, settled);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(answer).rejects.toThrow(/did not answer in time/);
    } finally {
      vi.useRealTimers();
    }
  });
});
