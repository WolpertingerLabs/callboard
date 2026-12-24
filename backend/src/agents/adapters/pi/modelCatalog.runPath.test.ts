/**
 * {@link resolvePiModelForRun} — the turn's model, priced on the first turn.
 *
 * Deliberately *not* mocking `openrouter-models`: the bug this guards was in
 * how two real caches interact. A pi turn reads the catalog for its own
 * execution endpoint, a cache nothing warms, while the boot-warmed utility
 * catalog sat full beside it. So the real module runs here against a stubbed
 * `fetch`, the utility catalog is never warmed (it cannot cover for the
 * per-endpoint path), and pi's runtime is real, so the transport assertions
 * are against the catalog pi actually ships.
 *
 * `PI_OFFLINE` keeps pi's own catalog off the network; the only `fetch` a test
 * sees is the OpenRouter `/models` call under test.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-pi-runpath-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
process.env.PI_OFFLINE = "1";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../../utils/logger.js", () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn, error: () => {} }),
}));

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { resolvePiModelForRun } = await import("./modelCatalog.js");
const { buildPiSessionOptions } = await import("./optionsAdapter.js");
const { PiModelRefusalError } = await import("./errors.js");
const { getOpenRouterModelsAsync, resetOpenRouterModelsCacheForTesting } = await import("../../../services/openrouter-models.js");
const { resetKeyListsForTesting, setKeyListFetchMsForTesting } = await import("../../../services/openrouter-key-models.js");
const { setListWaitForTesting } = await import("../../../services/openrouter-list-wait.js");

const DEFAULT_ROOT = "https://openrouter.ai/api/v1";
/**
 * Slugs absent from pi's catalog *by construction*, not by luck. These used to
 * be real-looking ids (`google/gemini-4-argon`, `openrouter/pareto-code`) that
 * pi simply had not bundled yet, and a pi upgrade that bundled them silently
 * moved every case below off the synthesis path. A `callboard-test-` slug no
 * catalog will ever carry; the vendor prefix is kept where the case depends on
 * vendor-sibling templating. The first test asserts all of them are absent.
 */
const NEW_MODEL = "google/callboard-test-not-in-any-catalog";
const UNLISTED_MODEL = "vendor/callboard-test-not-in-any-catalog";
const VARIABLE_PRICED_ROUTER = "callboard-test/variable-priced-router";

/** A `/models` body carrying one model pi does not bundle, priced as OpenRouter lists it. */
function catalogResponse(): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      data: [
        {
          id: NEW_MODEL,
          name: "Google: Callboard Test Model",
          supported_parameters: ["tools", "reasoning"],
          pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001", input_cache_write: "0.0000001875" },
          context_length: 1_048_576,
        },
      ],
    }),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;
let runtime: Awaited<ReturnType<typeof ModelRuntime.create>>;

beforeEach(async () => {
  resetOpenRouterModelsCacheForTesting();
  warn.mockReset();
  fetchMock = vi.fn(async () => catalogResponse());
  vi.stubGlobal("fetch", fetchMock);
  const agentDir = mkdtempSync(join(tmpRoot, "agent-"));
  runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), allowModelNetwork: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setListWaitForTesting();
  resetOpenRouterModelsCacheForTesting();
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.PI_OFFLINE;
});

describe("resolvePiModelForRun", () => {
  it("guards slugs pi really does not bundle", () => {
    // Every synthesis case below depends on this. The slugs are test-only, so
    // this should never fail — if it does, the cause is right here.
    const bundled = new Set(runtime.getModels("openrouter").map((m) => m.id));
    for (const slug of [NEW_MODEL, UNLISTED_MODEL, VARIABLE_PRICED_ROUTER]) expect(bundled.has(slug), slug).toBe(false);
  });

  it("prices a model newer than pi's catalog on the first turn of a cold daemon", async () => {
    const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT);

    // pi's cost is USD per million tokens: $2 / $10, cache $0.10 / $0.1875.
    expect(model?.cost.input).toBeCloseTo(2, 10);
    expect(model?.cost.output).toBeCloseTo(10, 10);
    expect(model?.cost.cacheRead).toBeCloseTo(0.1, 10);
    expect(model?.cost.cacheWrite).toBeCloseTo(0.1875, 10);
    expect(model).toMatchObject({ id: NEW_MODEL, contextWindow: 1_048_576, reasoning: true });
    // Fetched from this turn's own endpoint catalog, once.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${DEFAULT_ROOT}/models`);
    expect(warn).not.toHaveBeenCalled();
  });

  it("runs a slug with an OpenRouter preset suffix under that id, priced and sized as its base model", async () => {
    const slug = `${NEW_MODEL}@preset/my-routing`;
    const model = await resolvePiModelForRun(runtime, "openrouter", slug, DEFAULT_ROOT, { catalogWaitMs: 2_000 });
    // The id pi sends is the user's, preset and all; everything else is the base model's.
    expect(model).toMatchObject({ id: slug, contextWindow: 1_048_576, reasoning: true, api: "openai-completions" });
    expect(model?.cost.input).toBeCloseTo(2, 10);
    expect(warn).not.toHaveBeenCalled();
  });

  it("runs a bare @preset slug at once, without waiting on a catalog entry that cannot exist", async () => {
    const started = Date.now();
    const model = await resolvePiModelForRun(runtime, "openrouter", "@preset/my-routing", DEFAULT_ROOT, { catalogWaitMs: 5_000 });
    expect(model).toMatchObject({ id: "@preset/my-routing" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("prices it through a custom endpoint too, which the utility catalog never fetches", async () => {
    const root = "https://or-proxy.example/api/v1";
    const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, root);

    expect(model?.cost.input).toBeCloseTo(2, 10);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${root}/models`]);
  });

  it("routes a non-Anthropic slug through openai-completions, as pi does every bundled sibling", async () => {
    // pi's first OpenRouter model is an anthropic-messages one; templating
    // off it sent Gemini to the Anthropic API.
    expect(runtime.getModels("openrouter")[0]?.api).toBe("anthropic-messages");
    expect(await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT)).toMatchObject({
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: DEFAULT_ROOT,
    });
  });

  it("answers from a snapshot that already carries the slug, without fetching", async () => {
    await getOpenRouterModelsAsync(DEFAULT_ROOT);
    fetchMock.mockClear();

    const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT);
    expect(model?.cost.input).toBeCloseTo(2, 10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("with the turn's key", () => {
    const KEY = "sk-or-run-path";
    const entry = (prompt: string) => ({ id: NEW_MODEL, name: NEW_MODEL, supported_parameters: ["tools"], pricing: { prompt, completion: prompt } });
    /** `/models/user` as given; the public list as ever. */
    const answer = (user: () => Promise<Response> | Response) =>
      fetchMock.mockImplementation(async (url: string) => (String(url).endsWith("/models/user") ? user() : catalogResponse()));
    const authorizations = () => fetchMock.mock.calls.map(([url, init]) => [url, init?.headers?.authorization]).sort();
    beforeEach(() => resetKeyListsForTesting());

    it("prices the model at what that key pays, and sends the key only to /models/user", async () => {
      answer(() => Response.json({ data: [entry("0.000007")] }));
      const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY });
      expect(model?.cost.input).toBeCloseTo(7, 10);
      expect(authorizations()).toEqual([
        [`${DEFAULT_ROOT}/models`, undefined],
        [`${DEFAULT_ROOT}/models/user`, `Bearer ${KEY}`],
      ]);
    });

    it("still runs and prices a model the key's list lacks, from the public entry", async () => {
      answer(() => Response.json({ data: [] }));
      const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY });
      expect(model).toMatchObject({ id: NEW_MODEL });
      expect(model?.cost.input).toBeCloseTo(2, 10);
    });

    it("spends one bound on both lists, not one each", async () => {
      setListWaitForTesting({ coldMs: 300 });
      fetchMock.mockImplementation(() => new Promise(() => {}));
      const started = performance.now();
      const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY, catalogWaitMs: 300 });
      expect(performance.now() - started).toBeLessThan(500);
      expect(model).toMatchObject({ cost: { input: 0 } });
    });

    it.each([true, false])(
      "waits no more than the optional second for the key's price when the public one is in hand, and once per outage (an earlier good list: %s)",
      async (hadList) => {
        setListWaitForTesting({ coldMs: 2000, staleMs: 100 });
        setKeyListFetchMsForTesting(150);
        await getOpenRouterModelsAsync(DEFAULT_ROOT);
        let now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        if (hadList) {
          answer(() => Response.json({ data: [entry("0.000007")] }));
          await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY });
          now += 61 * 60_000;
          await getOpenRouterModelsAsync(DEFAULT_ROOT);
        }
        fetchMock.mockImplementation((url: string, init?: RequestInit) =>
          String(url).endsWith("/models/user")
            ? new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("timeout"))))
            : Promise.resolve(catalogResponse()),
        );
        try {
          const waits: number[] = [];
          for (let turn = 0; turn < 3; turn++) {
            const started = performance.now();
            const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY });
            waits.push(performance.now() - started);
            expect(model?.cost.input).toBeCloseTo(hadList ? 7 : 2, 10);
            await new Promise((resolve) => setTimeout(resolve, 200));
            now += 2 * 60_000;
          }
          expect(waits[0]).toBeGreaterThanOrEqual(90);
          expect(waits[0]).toBeLessThan(500);
          expect(Math.max(...waits.slice(1))).toBeLessThan(75);
        } finally {
          clock.mockRestore();
        }
      },
    );

    it("gives the key's list the optional second, not five, when the public price is in hand", async () => {
      setListWaitForTesting({ coldMs: 3000, staleMs: 60 });
      await getOpenRouterModelsAsync(DEFAULT_ROOT);
      answer(() => new Promise<Response>(() => {}));
      const started = performance.now();
      await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY });
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("waits once, not every turn, when neither list can be had", async () => {
      setListWaitForTesting({ coldMs: 150 });
      setKeyListFetchMsForTesting(200);
      fetchMock.mockImplementation(() => new Promise(() => {}));
      const turn = async () => {
        const started = performance.now();
        await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { apiKey: KEY });
        return performance.now() - started;
      };
      expect(await turn()).toBeGreaterThanOrEqual(140);
      expect(await turn()).toBeLessThan(75);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
      expect(await turn()).toBeLessThan(75);
      clock.mockRestore();
    });

    it("is never used for another pi provider", async () => {
      await resolvePiModelForRun(runtime, "anthropic", "claude-callboard-test", DEFAULT_ROOT, { apiKey: "sk-ant" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("never consults the catalog for a model pi bundles", async () => {
    const bundled = runtime.getModels("openrouter").find((m) => m.id.startsWith("google/"));
    expect(bundled).toBeDefined();

    expect(await resolvePiModelForRun(runtime, "openrouter", bundled!.id, DEFAULT_ROOT)).toEqual(bundled);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives up after the wait, runs the turn anyway, and warns that the cost will read $0", async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));

    const model = await resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { catalogWaitMs: 20 });
    expect(model).toMatchObject({ id: NEW_MODEL, cost: { input: 0, output: 0 } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(NEW_MODEL);
  });

  it("names a configured gateway by origin only in that warning", async () => {
    await resolvePiModelForRun(runtime, "openrouter", UNLISTED_MODEL, "https://gateway.example/tenant-secret/v1");
    const said = warn.mock.calls.flat().join("\n");
    expect(said).toContain("https://gateway.example");
    expect(said).not.toContain("tenant-secret");
  });

  it("warns when the catalog answers but does not list the slug", async () => {
    const model = await resolvePiModelForRun(runtime, "openrouter", UNLISTED_MODEL, DEFAULT_ROOT);
    expect(model?.cost).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(String(warn.mock.calls[0]?.[0])).toContain(UNLISTED_MODEL);
  });

  it("refuses an effort on an unlisted slug by name through the run path, and runs it without one", async () => {
    // The refusal keys on the synthesized object itself (a WeakSet), so this
    // pins that the object resolvePiModelForRun returns is the one
    // buildPiSessionOptions checks: no copy in between, as PiAgentQuery passes it.
    const model = await resolvePiModelForRun(runtime, "openrouter", UNLISTED_MODEL, DEFAULT_ROOT);
    const session = (effort?: string) =>
      buildPiSessionOptions({
        pi: { providerId: "openrouter", model: UNLISTED_MODEL, ...(effort && { effort }) } as never,
        model,
        customTools: [],
        filters: {},
      });

    const refusal = (() => {
      try {
        session("high");
      } catch (err) {
        return err;
      }
    })();
    expect(refusal).toBeInstanceOf(PiModelRefusalError);
    expect(refusal).toMatchObject({ code: "model_not_listed" });
    expect((refusal as Error).message).toContain(UNLISTED_MODEL);
    expect(session("none").model).toBe(model);
    expect(session().model).toBe(model);
  });

  it("bills a variable-priced router's -1 prices as unknown, never as a negative cost", async () => {
    // As OpenRouter lists its variable-priced routers (`openrouter/pareto-code`,
    // `typesafe/jev-router`). Taken at face value, -1 per token is
    // -$1,000,000 per million, and every turn would record a refund. A
    // test-only slug, since pi now bundles some of the real ones.
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        data: [
          {
            id: VARIABLE_PRICED_ROUTER,
            name: "Variable-priced Router",
            supported_parameters: ["tools"],
            pricing: { prompt: "-1", completion: "-1", input_cache_read: "-1", input_cache_write: "NaN" },
          },
        ],
      }),
    }));

    const model = await resolvePiModelForRun(runtime, "openrouter", VARIABLE_PRICED_ROUTER, DEFAULT_ROOT);
    expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(VARIABLE_PRICED_ROUTER);
  });

  it("clamps negative prices on a model pi's registry carries, without touching pi's registry entry", async () => {
    // pi 0.85.1 bundled `openrouter/auto` with OpenRouter's "-1" multiplied
    // through to -1,000,000 per million; a 20k-in / 1k-out turn on it recorded
    // about -$21,000. 1.5 ships it at 0, but a found model with a negative
    // price can still arrive (a models.json entry, a pi.dev catalog, a pi that
    // regresses), so the guard stays and is tested against an injected model
    // rather than whatever pi happens to bundle. Found, not synthesized, so
    // the synthesis guard never sees it.
    const template = runtime.getModels("openrouter").find((m) => m.id.startsWith("google/"))!;
    const id = "callboard-test/negative-priced-router";
    runtime.registerProvider("openrouter", {
      models: [
        {
          id,
          name: "Negative-priced Router",
          api: template.api,
          baseUrl: template.baseUrl,
          reasoning: false,
          input: ["text"],
          cost: { input: -1_000_000, output: -1_000_000, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 16_384,
        },
      ],
    });
    const registered = runtime.getModels("openrouter").find((m) => m.id === id);
    expect(registered?.cost.input).toBeLessThan(0);

    const model = await resolvePiModelForRun(runtime, "openrouter", id, DEFAULT_ROOT);
    expect(model).toMatchObject({ id, provider: "openrouter", api: registered!.api, baseUrl: registered!.baseUrl });
    expect(model?.cost).toEqual({ ...registered!.cost, input: 0, output: 0 });
    // A copy: the registry entry every other lookup on this runtime shares is unchanged.
    expect(model).not.toBe(registered);
    expect(runtime.getModels("openrouter").find((m) => m.id === id)?.cost.input).toBeLessThan(0);
    expect(String(warn.mock.calls[0]?.[0])).toContain(id);
    // Found in pi's registry, so the OpenRouter catalog is never consulted for it.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns pi's entry itself, unwarned, when its prices are sound", async () => {
    const bundled = runtime.getModels("openrouter").find((m) => m.id.startsWith("google/"))!;
    expect(await resolvePiModelForRun(runtime, "openrouter", bundled.id, DEFAULT_ROOT)).toBe(bundled);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ends the wait at once on a stop, without warning about a turn that will not run", async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const stop = new AbortController();

    const started = Date.now();
    const pending = resolvePiModelForRun(runtime, "openrouter", NEW_MODEL, DEFAULT_ROOT, { catalogWaitMs: 10_000, signal: stop.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    stop.abort();

    expect(await pending).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not fetch the OpenRouter catalog for another provider", async () => {
    await resolvePiModelForRun(runtime, "anthropic", "claude-unknown-model", DEFAULT_ROOT);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
