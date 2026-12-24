import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOpenRouterListingCache } from "./openrouter-listing-cache.js";

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [{ id: "a" }] })));
const cache = createOpenRouterListingCache({ path: "/list", label: "things", parse: (raw) => raw.map((m) => m.id) });
const host = (n: number) => `https://host-${n}.example/v1`;

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  cache.reset();
});
afterEach(() => vi.unstubAllGlobals());

it("keeps one listing per host", async () => {
  for (const n of [1, 2, 1, 2]) expect((await cache.get(host(n))).items).toEqual(["a"]);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${host(1)}/list`, `${host(2)}/list`]);
});

it("holds eight hosts and drops the least recently used", async () => {
  for (let n = 0; n < 8; n++) await cache.get(host(n));
  await cache.get(host(0));
  await cache.get(host(8)); // drops 1, not 0
  fetchMock.mockClear();
  await cache.get(host(0));
  expect(fetchMock).not.toHaveBeenCalled();
  await cache.get(host(1));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
