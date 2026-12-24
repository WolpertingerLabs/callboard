import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rawModel } from "./__fixtures__/openrouter-gateway.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-list-wait-"));
process.env.CALLBOARD_DATA_DIR = DATA;
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

const { setListWaitForTesting, waitForList } = await import("./openrouter-list-wait.js");
const { createOpenRouterListingCache } = await import("./openrouter-listing-cache.js");
const { OPENROUTER_MODELS_TTL_MS, awaitOpenRouterCatalog, refreshOpenRouterModelsCache, resetOpenRouterModelsCacheForTesting } =
  await import("./openrouter-models.js");

const fetchMock = vi.fn<(url: string) => Promise<Response>>();
const good = (id: string) => Response.json({ data: [rawModel(id)] });
const stall = () => new Promise<Response>(() => {});
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const timed = async (run: () => Promise<unknown>) => {
  const started = performance.now();
  await run();
  return performance.now() - started;
};
let ahead = 0;

beforeEach(() => {
  ahead = 0;
  const real = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  setListWaitForTesting({ coldMs: 1000, staleMs: 100 });
  resetOpenRouterModelsCacheForTesting();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setListWaitForTesting();
});

const inFlight = () => ({ inFlight: stall(), startedAt: Date.now() });

it("a stopped turn didn't time out: the next one still gets its wait", async () => {
  const state: Parameters<typeof waitForList>[0] = inFlight();
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 10);
  await waitForList(state, { known: false, failed: false }, { signal: stop.signal });
  expect(state.gaveUp).toBeFalsy();
});

it.each([
  ["after a failure", { known: false, failed: true }, {}],
  ["after a wait timed out", { known: false, failed: false }, { gaveUp: true }],
  ["longer than a turn for an aged list", { known: true, failed: false }, {}],
])("a picker waits %s", async (_what, seen, extra) => {
  setListWaitForTesting({ coldMs: 150, staleMs: 10 });
  expect(await timed(() => waitForList({ ...inFlight(), ...extra }, seen, { picker: true }))).toBeGreaterThanOrEqual(140);
});

describe("a success makes turns wait again", () => {
  const listing = createOpenRouterListingCache({ path: "/list", label: "things", parse: (raw) => raw });
  beforeEach(() => listing.reset());

  it.each([
    ["a listing", (opts?: object) => listing.await("https://host.example/v1", opts)],
    ["a public catalog", (opts?: object) => awaitOpenRouterCatalog("https://host.example/v1", opts)],
  ])("for %s", async (_what, read) => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await read({ capMs: 10 });
    expect(await timed(read)).toBeLessThan(50); // gave up on it
    answer(good("a"));
    await flush();
    ahead += OPENROUTER_MODELS_TTL_MS + 1;
    fetchMock.mockImplementation(stall);
    expect(await timed(read)).toBeGreaterThanOrEqual(90);
  });
});

describe("a public catalog that takes the account-wide one's answer while its own fetch runs", () => {
  const read = (opts?: object) => awaitOpenRouterCatalog("https://openrouter.ai/api/v1", opts);
  it("keeps it when that fetch fails, and waits again once it ages", async () => {
    let fail: () => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = () => reject(new Error("down")))));
    await read({ capMs: 10 });
    fetchMock.mockImplementationOnce(async () => good("vendor/a"));
    await refreshOpenRouterModelsCache();
    expect((await read()).models).toHaveLength(1);
    fail();
    await flush();
    expect(await read()).toMatchObject({ models: [{ id: "vendor/a" }], refreshFailed: false });
    ahead += OPENROUTER_MODELS_TTL_MS + 1;
    fetchMock.mockImplementation(stall);
    expect(await timed(read)).toBeGreaterThanOrEqual(90);
  });
});
