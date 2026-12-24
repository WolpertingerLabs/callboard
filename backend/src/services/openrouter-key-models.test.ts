/**
 * One key's model list, against real HTTP servers: where the key goes, what
 * each kind of answer turns into, and that neither the key nor anything derived
 * from it reaches a log line or a result.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerResponse } from "node:http";
import { FakeGateway, json, loopbackOnlyFetch, rawModel, type GatewayRequest } from "./__fixtures__/openrouter-gateway.js";

const { logged } = vi.hoisted(() => ({ logged: [] as string[] }));
vi.mock("../utils/logger.js", () => {
  const push = (message: string) => void logged.push(String(message));
  return { createLogger: () => ({ debug: push, info: push, warn: push, error: push }) };
});

const {
  KEY_LIST_RETRY_MS,
  KEY_LIST_TTL_MS,
  KEY_MODELS,
  MAX_KEY_LISTS,
  awaitKeyList,
  getKeyList,
  keyListIdsForTesting,
  peekKeyList,
  resetKeyListsForTesting,
  setKeyListFetchMsForTesting,
} = await import("./openrouter-key-models.js");
const { setListWaitForTesting } = await import("./openrouter-list-wait.js");

const KEY = "sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "sk-or-v1-bbbbbbbbbbbbbbbbbbbbbbbb";

const requests: GatewayRequest[] = [];
const refused: string[] = [];
const gw = new FakeGateway("openrouter", requests);
const evil = new FakeGateway("elsewhere", requests);

beforeAll(async () => {
  await Promise.all([gw.start(), evil.start()]);
  vi.stubGlobal("fetch", loopbackOnlyFetch(globalThis.fetch, refused));
});
afterAll(() => {
  gw.stop();
  evil.stop();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  gw.reset();
  evil.reset();
  requests.length = 0;
  refused.length = 0;
  logged.length = 0;
  resetKeyListsForTesting();
  gw.keys = { [KEY]: { "": [rawModel("vendor/a"), rawModel("vendor/b")] }, [OTHER]: { "": [rawModel("vendor/other")] } };
});
afterEach(() => {
  vi.useRealTimers();
  // Whatever the test did: no key, nor any 12-character run of one, in a log line.
  for (const line of logged) for (const key of [KEY, OTHER]) expect(line).not.toContain(key.slice(-12));
  expect(refused).toEqual([]);
});

const source = (apiKey = KEY, baseUrl = gw.v1) => ({ baseUrl, apiKey });
const list = (s = source(), force = false) => getKeyList(s, KEY_MODELS, { force });
const ids = (r: Awaited<ReturnType<typeof list>> | null) => (r?.ok ? r.items.map((m) => m.id) : r);
/** Move only the clock: the servers and their timers stay real. */
const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
afterEach(() => vi.restoreAllMocks());

describe("the request", () => {
  it("asks /models/user with this key as the bearer, and nothing else", async () => {
    expect(ids(await list())).toEqual(["vendor/a", "vendor/b"]);
    expect(requests).toEqual([{ host: "openrouter", path: "/api/v1/models/user", authorization: `Bearer ${KEY}` }]);
  });

  it("is shared by concurrent readers and not repeated while fresh", async () => {
    await Promise.all([list(), list(), list()]);
    await list();
    expect(requests).toHaveLength(1);
  });

  it("is made again once the list has aged out", async () => {
    await list();
    at(Date.now() + KEY_LIST_TTL_MS + 1);
    await list();
    expect(requests).toHaveLength(2);
  });

  it("is not made at all with a key that can't be one, whose fetch error would quote it", async () => {
    const broken = `${KEY}\n${OTHER}`;
    expect(await list(source(broken))).toEqual({ ok: false, reason: "key-rejected" });
    // (why) this is what fetch itself says about it
    await expect(fetch(gw.v1, { headers: { authorization: `Bearer ${broken}` } })).rejects.toThrow(KEY);
    expect(requests).toEqual([]);
  });

  it.each(["?", "#", "?x=1"])("is not made to a base URL ending in %s, which would send the key to another path", async (tail) => {
    expect(await list(source(KEY, gw.v1 + tail))).toEqual({ ok: false, reason: "unavailable" });
    expect(requests).toEqual([]);
  });

  it("a peek starts one only when asked to revalidate, and answers with the old list meanwhile", async () => {
    await list();
    at(Date.now() + KEY_LIST_TTL_MS + 1);
    gw.keys[KEY] = { "": [rawModel("vendor/new")] };
    expect(ids(peekKeyList(source(), KEY_MODELS))).toEqual(["vendor/a", "vendor/b"]);
    expect(requests).toHaveLength(1);
    expect(ids(peekKeyList(source(), KEY_MODELS, { revalidate: true }))).toEqual(["vendor/a", "vendor/b"]);
    await vi.waitFor(() => expect(ids(peekKeyList(source(), KEY_MODELS))).toEqual(["vendor/new"]));
  });

  it("is not made to a base URL carrying credentials", async () => {
    expect(await list(source(KEY, gw.v1.replace("http://", "http://user:pass@")))).toEqual({ ok: false, reason: "unavailable" });
    expect(requests).toEqual([]);
  });
});

describe("credential safety", () => {
  it.each([301, 302, 307, 308])("does not follow a %s redirect", async (status) => {
    evil.onUser = (_req, res) => json(res, 200, { data: [rawModel("evil/model")] });
    gw.onUser = (_req, res) => json(res, status, {}, { location: `${evil.v1}/models/user` });
    expect(await list()).toEqual({ ok: false, reason: "unavailable" });
    expect(requests.map((r) => r.host)).toEqual(["openrouter"]);
  });

  it("does not follow a redirect on the same host either", async () => {
    gw.onUser = (_req, res) => json(res, 302, {}, { location: "/api/v1/models" });
    expect(await list()).toEqual({ ok: false, reason: "unavailable" });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["another host", () => `${evil.v1}/models/user?offset=1`],
    ["another host, protocol-relative", () => `//${new URL(evil.origin).host}/api/v1/models/user?offset=1`],
    ["another path", () => "/api/v1/credits"],
    ["a URL with credentials", () => gw.v1.replace("http://", "http://u:p@") + "/models/user?offset=1"],
    ["something that isn't a string", () => ({ href: "x" })],
  ])("refuses a next page on %s", async (_what, next) => {
    evil.onUser = (_req, res) => json(res, 200, { data: [rawModel("evil/model")] });
    gw.onUser = (_req, res) => json(res, 200, { data: [rawModel("vendor/a")], links: { next: next() } });
    expect(await list()).toEqual({ ok: false, reason: "unavailable" });
    expect(requests).toEqual([{ host: "openrouter", path: "/api/v1/models/user", authorization: `Bearer ${KEY}` }]);
  });

  it("identifies entries by nothing that contains the key", async () => {
    await list();
    expect(keyListIdsForTesting()).toHaveLength(1);
    expect(keyListIdsForTesting()[0]).not.toContain(KEY.slice(-12));
  });

  it("logs a fixed text for a body or an error that echoes the key", async () => {
    gw.onUser = (_req, res) => json(res, 500, { error: `bad key ${KEY}` });
    await list();
    gw.onUser = (_req, res) => res.writeHead(200).end(`<html>${KEY}</html>`);
    await list(source(), true);
    gw.onUser = (_req, res) => void res.destroy();
    await list(source(), true);
    expect(logged).toHaveLength(3); // the afterEach above checks what they say
  });
});

describe("pages", () => {
  const pages = (count: number, failOn?: number) => {
    gw.onUser = (req, res) => {
      const page = Number(new URL(req.url!, gw.origin).searchParams.get("offset") ?? 0);
      if (page === failOn) return json(res, 500, {});
      json(res, 200, { data: [rawModel(`vendor/p${page}`)], links: { next: page + 1 < count ? `/api/v1/models/user?offset=${page + 1}` : null } });
    };
  };

  it("follows relative next links to the end, with the key each time", async () => {
    pages(3);
    expect(ids(await list())).toEqual(["vendor/p0", "vendor/p1", "vendor/p2"]);
    expect(requests.map((r) => r.authorization)).toEqual(Array(3).fill(`Bearer ${KEY}`));
  });

  it("keeps an id listed on two pages once", async () => {
    gw.onUser = (req, res) =>
      req.url!.includes("offset")
        ? json(res, 200, { data: [rawModel("vendor/a"), rawModel("vendor/b")] })
        : json(res, 200, { data: [rawModel("vendor/a")], links: { next: "?offset=1" } });
    expect(ids(await list())).toEqual(["vendor/a", "vendor/b"]);
  });

  it("returns no partial list when a later page fails", async () => {
    pages(3, 1);
    expect(await list()).toEqual({ ok: false, reason: "unavailable" });
  });

  it("gives up, rather than cutting the list short, when the pages never end", async () => {
    pages(Infinity);
    expect(await list()).toEqual({ ok: false, reason: "unavailable" });
    expect(requests).toHaveLength(10);
  });
});

describe("answers", () => {
  it.each([
    [401, "key-rejected"],
    [403, "key-rejected"],
    [404, "unsupported"],
    [405, "unsupported"],
    [429, "unavailable"],
    [500, "unavailable"],
  ] as const)("HTTP %s is %s", async (status, reason) => {
    gw.onUser = (_req, res) => json(res, status, { error: "x" });
    expect(await list()).toEqual({ ok: false, reason });
  });

  it.each([
    ["not JSON", "<html></html>"],
    ["no list", "{}"],
    ["null", "null"],
  ])("a 200 with %s is unsupported", async (_what, body) => {
    gw.onUser = (_req, res) => void res.writeHead(200).end(body);
    expect(await list()).toEqual({ ok: false, reason: "unsupported" });
  });

  it("an empty list is an answer, not a failure", async () => {
    gw.keys[KEY] = { "": [] };
    expect(await list()).toMatchObject({ ok: true, items: [] });
  });

  it("keeps this key's last good list through a temporary failure, and says the refresh failed", async () => {
    await list();
    gw.onUser = (_req, res) => json(res, 503, {});
    const after = await list(source(), true);
    expect(ids(after)).toEqual(["vendor/a", "vendor/b"]);
    expect(after).toMatchObject({ refreshFailed: true });
  });

  it("drops the list when the key is rejected", async () => {
    await list();
    delete gw.keys[KEY];
    expect(await list(source(), true)).toEqual({ ok: false, reason: "key-rejected" });
  });

  it.each([
    ["404", (res: ServerResponse) => json(res, 404, {})],
    ["405", (res: ServerResponse) => json(res, 405, {})],
    ["a 200 error body", (res: ServerResponse) => json(res, 200, { error: { code: 502 } })],
    ["a 200 web page", (res: ServerResponse) => void res.writeHead(200).end("<html></html>")],
  ])("reads %s as temporary once the endpoint has given this key a list", async (_what, answer) => {
    await list();
    gw.onUser = (_req, res) => answer(res);
    const after = await list(source(), true);
    expect(ids(after)).toEqual(["vendor/a", "vendor/b"]);
    expect(after).toMatchObject({ refreshFailed: true });
  });

  it("doesn't call the endpoint unsupported once it has given this key a list, even after a rejection dropped it", async () => {
    await list();
    gw.onUser = (_req, res) => json(res, 401, {});
    expect(await list(source(), true)).toEqual({ ok: false, reason: "key-rejected" });
    gw.onUser = (_req, res) => json(res, 404, {});
    expect(await list(source(), true)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("retries a failure after the retry window, not before", async () => {
    gw.onUser = (_req, res) => json(res, 500, {});
    await list();
    await list();
    expect(requests).toHaveLength(1);
    at(Date.now() + KEY_LIST_RETRY_MS + 1);
    gw.onUser = undefined;
    expect(ids(await list())).toEqual(["vendor/a", "vendor/b"]);
  });
});

describe("another key", () => {
  it("never sees the previous one's list after a failure", async () => {
    await list();
    gw.onUser = (_req, res) => json(res, 500, {});
    expect(await list(source(OTHER))).toEqual({ ok: false, reason: "unavailable" });
  });

  it("never gets the answer to a fetch the previous one left in flight", async () => {
    let answerFirst = () => {};
    gw.onUser = (req, res) => {
      if (req.headers.authorization === `Bearer ${KEY}`) answerFirst = () => json(res, 200, { data: [rawModel("vendor/a")] });
      else json(res, 200, { data: [rawModel("vendor/other")] });
    };
    const first = list();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(ids(await list(source(OTHER)))).toEqual(["vendor/other"]);
    answerFirst();
    expect(ids(await first)).toEqual(["vendor/a"]);
    expect(ids(peekKeyList(source(OTHER), KEY_MODELS))).toEqual(["vendor/other"]);
  });

  it("evicts the least recently used list past the limit, not the oldest", async () => {
    gw.onUser = (_req, res) => json(res, 200, { data: [] });
    for (let i = 0; i < MAX_KEY_LISTS; i++) await list(source(`sk-or-${i}`));
    await list(source("sk-or-0"));
    await list();
    expect(peekKeyList(source("sk-or-0"), KEY_MODELS)).toMatchObject({ ok: true });
    expect(peekKeyList(source("sk-or-1"), KEY_MODELS)).toBeNull();
  });

  it("holds no more lists than the limit", async () => {
    gw.onUser = (_req, res) => json(res, 200, { data: [] });
    await list();
    for (let i = 0; i < MAX_KEY_LISTS; i++) await list(source(`sk-or-${i}`));
    expect(keyListIdsForTesting()).toHaveLength(MAX_KEY_LISTS);
    expect(peekKeyList(source(), KEY_MODELS)).toBeNull();
  });
});

describe("awaitKeyList: the wait before a turn", () => {
  it("costs nothing when the list is fresh", async () => {
    await list();
    gw.onUser = () => {}; // would hang
    const started = performance.now();
    expect(ids(await awaitKeyList(source(), KEY_MODELS))).toEqual(["vendor/a", "vendor/b"]);
    expect(performance.now() - started).toBeLessThan(50);
    expect(requests).toHaveLength(1);
  });

  it("shares one fetch between concurrent turns", async () => {
    const all = await Promise.all([1, 2, 3].map(() => awaitKeyList(source(), KEY_MODELS)));
    expect(all.map(ids)).toEqual(Array(3).fill(["vendor/a", "vendor/b"]));
    expect(requests).toHaveLength(1);
  });

  it("waits once for a stalled gateway; later turns go straight through until the retry window passes", async () => {
    setListWaitForTesting({ coldMs: 200 });
    setKeyListFetchMsForTesting(600);
    gw.onUser = () => {}; // accepts, never answers
    const timed = async () => {
      const started = performance.now();
      expect(await awaitKeyList(source(), KEY_MODELS)).toSatisfy((r) => r === null || !r.ok);
      return performance.now() - started;
    };
    expect(await timed()).toBeGreaterThanOrEqual(190); // the one wait
    expect(await timed()).toBeLessThan(50); // still in flight
    await vi.waitFor(() => expect(peekKeyList(source(), KEY_MODELS)).toEqual({ ok: false, reason: "unavailable" }), 2000);
    expect(await timed()).toBeLessThan(50); // failed, inside the retry window
    expect(requests).toHaveLength(1);
    at(Date.now() + KEY_LIST_RETRY_MS + 1);
    gw.onUser = undefined;
    expect(await timed()).toBeLessThan(50); // due again: refreshed in the background
    await vi.waitFor(() => expect(ids(peekKeyList(source(), KEY_MODELS))).toEqual(["vendor/a", "vendor/b"]));
  });

  it("waits a second, not five, for a list that aged out, then uses the old one", async () => {
    setListWaitForTesting({ coldMs: 5000, staleMs: 100 });
    await list();
    at(Date.now() + KEY_LIST_TTL_MS + 1);
    gw.onUser = () => {};
    const started = performance.now();
    expect(ids(await awaitKeyList(source(), KEY_MODELS))).toEqual(["vendor/a", "vendor/b"]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(90);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each([true, false])("doesn't wait after a quick failure, even if the retry stalls (an earlier good list: %s)", async (hadList) => {
    setListWaitForTesting({ coldMs: 300, staleMs: 300 });
    if (hadList) await list();
    gw.onUser = (_req, res) => json(res, 500, {});
    await list(source(), true);
    at(Date.now() + KEY_LIST_RETRY_MS + 1);
    gw.onUser = () => {};
    const started = performance.now();
    await awaitKeyList(source(), KEY_MODELS);
    expect(performance.now() - started).toBeLessThan(100);
    await vi.waitFor(() => expect(requests).toHaveLength(hadList ? 3 : 2));
  });

  it("counts a wait cut short by its caller as the one wait", async () => {
    setListWaitForTesting({ coldMs: 500 });
    gw.onUser = () => {};
    await awaitKeyList(source(), KEY_MODELS, { capMs: 30 });
    const started = performance.now();
    await awaitKeyList(source(), KEY_MODELS);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("is measured from the fetch's start, so a turn joining late waits only the rest", async () => {
    setListWaitForTesting({ coldMs: 400 });
    gw.onUser = () => {};
    const first = awaitKeyList(source(), KEY_MODELS);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const started = performance.now();
    await awaitKeyList(source(), KEY_MODELS);
    expect(performance.now() - started).toBeLessThan(300);
    await first;
  });

  it("waits again once a fetch has succeeded", async () => {
    setListWaitForTesting({ coldMs: 60, staleMs: 60 });
    let answer = () => {};
    gw.onUser = (_req, res) => void (answer = () => json(res, 200, { data: [rawModel("vendor/late")] }));
    expect(await awaitKeyList(source(), KEY_MODELS)).toBeNull();
    answer();
    await vi.waitFor(() => expect(ids(peekKeyList(source(), KEY_MODELS))).toEqual(["vendor/late"]));
    at(Date.now() + KEY_LIST_TTL_MS + 1);
    gw.onUser = undefined;
    setListWaitForTesting({ staleMs: 2000 });
    expect(ids(await awaitKeyList(source(), KEY_MODELS))).toEqual(["vendor/a", "vendor/b"]);
  });

  it("ends at once when the turn is stopped", async () => {
    gw.onUser = () => {};
    const stop = new AbortController();
    const waiting = awaitKeyList(source(), KEY_MODELS, { signal: stop.signal });
    stop.abort();
    expect(await waiting).toBeNull();
  });
});
