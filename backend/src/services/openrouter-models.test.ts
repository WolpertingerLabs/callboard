/**
 * The OpenRouter model catalog's cache lifetime, driven against a mocked
 * `fetch` and fake timers.
 *
 * The behaviour under test is the one that used to be absent: this daemon runs
 * for days, so "fetched once at startup" meant a model released on Tuesday was
 * invisible to a process started on Monday. Everything here is about *when* the
 * next fetch happens — that a warm entry is reused, that an hour old one is
 * not, that a failure retries in a minute instead of pinning an empty list, and
 * that a failed refresh never costs us models we already had.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSettings } from "shared";

vi.mock("./agent-settings.js", () => ({
  getAgentSettings: vi.fn((): AgentSettings => ({ proxyMode: "local" })),
}));

/** Settings with OpenRouter configured, so the periodic refresh is in scope. */
const usingOpenRouter: AgentSettings = { proxyMode: "local", openRouterApiKey: "sk-or-test" };

/** Settings for a user who never touches OpenRouter. */
const notUsingOpenRouter: AgentSettings = { proxyMode: "local" };

// Real by default; individual tests make it throw to exercise the "bad
// configured endpoint" path, which is the one behaviour change inside
// fetchOpenRouterModels and is otherwise unreachable through a fetch mock.
vi.mock("./openrouter-endpoint.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openrouter-endpoint.js")>()),
  resolveOpenRouterApiUrl: vi.fn((path: string) => `https://openrouter.ai/api/v1${path}`),
}));

import {
  OPENROUTER_MODELS_RETRY_MS,
  OPENROUTER_MODELS_TTL_MS,
  forceRefreshOpenRouterModels,
  getOpenRouterCatalogAsync,
  getOpenRouterCatalogStatus,
  getLatestAnthropicRoleModels,
  getOpenRouterModelsAsync,
  getOpenRouterModelsSnapshot,
  initOpenRouterModelsCache,
  refreshOpenRouterModelsCache,
  resetOpenRouterModelsCacheForTesting,
  stopOpenRouterModelsRefresh,
} from "./openrouter-models.js";
import { resolveOpenRouterApiUrl } from "./openrouter-endpoint.js";
import { getAgentSettings } from "./agent-settings.js";

const mockResolveUrl = vi.mocked(resolveOpenRouterApiUrl);
const mockGetAgentSettings = vi.mocked(getAgentSettings);

/** A /models response listing the given tool-calling slugs. */
function modelsBody(...ids: string[]): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      data: ids.map((id) => ({ id, name: id, supported_parameters: ["tools"], pricing: { prompt: "0.000003", completion: "0.000015" } })),
    }),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  resetOpenRouterModelsCacheForTesting();
  mockResolveUrl.mockImplementation((path: string) => `https://openrouter.ai/api/v1${path}`);
  mockGetAgentSettings.mockReturnValue(usingOpenRouter);
  fetchMock = vi.fn().mockResolvedValue(modelsBody("anthropic/claude-opus-4.8"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetOpenRouterModelsCacheForTesting();
});

describe("cache lifetime", () => {
  it("serves a warm entry without re-fetching", async () => {
    await getOpenRouterModelsAsync();
    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS - 1);
    await getOpenRouterModelsAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("re-fetches once the entry is older than the TTL", async () => {
    expect(await getOpenRouterModelsAsync()).toEqual([expect.objectContaining({ id: "anthropic/claude-opus-4.8" })]);

    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.9"));

    expect(await getOpenRouterModelsAsync()).toEqual([expect.objectContaining({ id: "anthropic/claude-opus-4.9" })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight fetch between concurrent callers", async () => {
    await Promise.all([getOpenRouterModelsAsync(), getOpenRouterModelsAsync(), getOpenRouterModelsAsync()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight fetch when a burst races the same expiry", async () => {
    // A different branch through ensureOpenRouterModels than the cold-start
    // burst above: here `cache` is set but stale, so a thundering herd at the
    // TTL boundary must still collapse to one request.
    await getOpenRouterModelsAsync();
    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);

    await Promise.all([getOpenRouterModelsAsync(), getOpenRouterModelsAsync(), getOpenRouterModelsAsync()]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("picks up a newly-released role model without a restart", async () => {
    await getOpenRouterModelsAsync();
    expect(getLatestAnthropicRoleModels().opus).toBe("anthropic/claude-opus-4.8");

    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.8", "anthropic/claude-opus-4.9"));
    await getOpenRouterModelsAsync();

    expect(getLatestAnthropicRoleModels().opus).toBe("anthropic/claude-opus-4.9");
  });
});

describe("context length", () => {
  /** A /models response with explicit context lengths on one entry. */
  function bodyWith(entry: Record<string, unknown>): Response {
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ data: [{ id: "a/b", name: "A B", supported_parameters: ["tools"], ...entry }] }),
    } as unknown as Response;
  }

  it("prefers the routed provider's window over the model's nominal one", async () => {
    // The nominal window is the model's maximum; `top_provider` is what the
    // backend the request actually lands on will honour. Advertising the larger
    // one would let pi fill a context the provider then rejects.
    fetchMock.mockResolvedValue(bodyWith({ context_length: 1_000_000, top_provider: { context_length: 262_144 } }));
    expect((await getOpenRouterModelsAsync())[0]?.contextLength).toBe(262_144);
  });

  it("falls back to the nominal window when the provider reports none", async () => {
    fetchMock.mockResolvedValue(bodyWith({ context_length: 200_000, top_provider: { context_length: null } }));
    expect((await getOpenRouterModelsAsync())[0]?.contextLength).toBe(200_000);
  });

  it("omits the field entirely when the entry carries no usable window", async () => {
    // Absent rather than zero: consumers substitute their own default for an
    // unknown window, and pi treats a zero one as "compact immediately".
    fetchMock.mockResolvedValue(bodyWith({ context_length: 0 }));
    expect((await getOpenRouterModelsAsync())[0]).not.toHaveProperty("contextLength");
  });
});

describe("cache pricing", () => {
  function bodyWith(pricing: Record<string, unknown>): Response {
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ data: [{ id: "a/b", name: "A B", supported_parameters: ["tools"], pricing }] }),
    } as unknown as Response;
  }

  it("carries the cached-input read and write prices through", async () => {
    // pi bills cached tokens at these for a model it has to synthesize; without
    // them every cache hit on such a model is recorded as free.
    fetchMock.mockResolvedValue(bodyWith({ prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001", input_cache_write: "0.0000001875" }));
    expect((await getOpenRouterModelsAsync())[0]).toMatchObject({ cacheReadPrice: "0.0000001", cacheWritePrice: "0.0000001875" });
  });

  it("omits them for a model that advertises no prompt caching", async () => {
    fetchMock.mockResolvedValue(bodyWith({ prompt: "0.000002", completion: "0.00001" }));
    const [model] = await getOpenRouterModelsAsync();
    expect(model).not.toHaveProperty("cacheReadPrice");
    expect(model).not.toHaveProperty("cacheWritePrice");
  });
});

describe("input modalities", () => {
  function bodyWith(entry: Record<string, unknown>): Response {
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ data: [{ id: "a/b", name: "A B", supported_parameters: ["tools"], ...entry }] }),
    } as unknown as Response;
  }

  it("carries architecture.input_modalities through, for finding audio-capable models", async () => {
    fetchMock.mockResolvedValue(bodyWith({ architecture: { input_modalities: ["text", "image", "audio"] } }));
    expect((await getOpenRouterModelsAsync())[0]?.inputModalities).toEqual(["text", "image", "audio"]);
  });

  it("omits the field when the entry carries no architecture, or a malformed one", async () => {
    fetchMock.mockResolvedValue(bodyWith({}));
    expect((await getOpenRouterModelsAsync())[0]).not.toHaveProperty("inputModalities");
    resetOpenRouterModelsCacheForTesting();
    fetchMock.mockResolvedValue(bodyWith({ architecture: { input_modalities: "audio" } }));
    expect((await getOpenRouterModelsAsync())[0]).not.toHaveProperty("inputModalities");
  });
});

describe("failure handling", () => {
  it("retries a failed fetch after the retry window, not the full TTL", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    expect(await getOpenRouterModelsAsync()).toEqual([]);

    // Still inside the retry window: no second attempt.
    vi.advanceTimersByTime(OPENROUTER_MODELS_RETRY_MS - 1);
    expect(await getOpenRouterModelsAsync()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.8"));
    expect(await getOpenRouterModelsAsync()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the last known-good models when a refresh fails", async () => {
    await getOpenRouterModelsAsync();
    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);
    fetchMock.mockRejectedValue(new Error("offline"));

    expect(await getOpenRouterModelsAsync()).toEqual([expect.objectContaining({ id: "anthropic/claude-opus-4.8" })]);
    // Without this the test passes against the old fetch-once code, which would
    // return the same list by never refreshing at all — the bug, not the fix.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives an HTTP error response the short retry window, not the full TTL", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: "Server Error", json: async () => ({}) } as unknown as Response);
    expect(await getOpenRouterModelsAsync()).toEqual([]);

    vi.advanceTimersByTime(OPENROUTER_MODELS_RETRY_MS);
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.8"));

    expect(await getOpenRouterModelsAsync()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not reject when the configured endpoint is unresolvable", async () => {
    // The real failure this covers: resolveOpenRouterApiUrl throwing, which is
    // why it was moved inside the try. A rejection here would strand
    // fetchPromise and stop the cache refreshing for the process lifetime.
    mockResolveUrl.mockImplementation(() => {
      throw new Error("bad base url");
    });

    await expect(getOpenRouterModelsAsync()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    // The module must still recover once the endpoint is valid again.
    vi.advanceTimersByTime(OPENROUTER_MODELS_RETRY_MS);
    mockResolveUrl.mockImplementation((path: string) => `https://openrouter.ai/api/v1${path}`);
    expect(await getOpenRouterModelsAsync()).toHaveLength(1);
  });
});

describe("snapshot reads", () => {
  it("answers from the stale entry but triggers a background refresh", async () => {
    await getOpenRouterModelsAsync();
    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.9"));

    // Synchronous callers can't await, so this read is still the old list...
    expect(getOpenRouterModelsSnapshot()).toEqual([expect.objectContaining({ id: "anthropic/claude-opus-4.8" })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // ...but it kicked off the fetch that makes the next one current.
    await vi.waitFor(() => expect(getOpenRouterModelsSnapshot()).toEqual([expect.objectContaining({ id: "anthropic/claude-opus-4.9" })]));
  });

  it("is empty before the first fetch resolves", () => {
    expect(getOpenRouterModelsSnapshot()).toEqual([]);
  });

  it("collapses a burst of stale snapshot reads into one fetch", async () => {
    // This is the hot synchronous path — the env builder calls it per chat
    // launch. N reads while stale must not become N requests.
    await getOpenRouterModelsAsync();
    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);

    for (let i = 0; i < 5; i++) getOpenRouterModelsSnapshot();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

/**
 * Await the warm-up without touching the fake clock. `vi.waitFor` advances
 * timers to poll, which would stamp `fetchedAt` after the interval's origin and
 * make the interval tests measure the wrong thing; awaiting the shared
 * in-flight promise settles the same fetch and costs no extra request.
 */
async function initAndWarm(): Promise<void> {
  initOpenRouterModelsCache();
  await getOpenRouterModelsAsync();
}

describe("periodic refresh", () => {
  afterEach(() => stopOpenRouterModelsRefresh());

  it("re-fetches on the interval with no reader at all", async () => {
    await initAndWarm();

    // Nobody reads the cache from here on. Read-triggered TTL expiry alone can
    // never fire, so without the interval the env builder would serve the
    // boot-time catalog for the life of the daemon.
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.9"));
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the synchronous role-model defaults current without a restart", async () => {
    await initAndWarm();
    expect(getLatestAnthropicRoleModels().opus).toBe("anthropic/claude-opus-4.8");

    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.8", "anthropic/claude-opus-4.9"));
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);

    // The point of the timer: this sync read is current, not one refresh behind.
    expect(getLatestAnthropicRoleModels().opus).toBe("anthropic/claude-opus-4.9");
  });

  it("refreshes every period, not every other one", async () => {
    // Guards the reason the interval forces rather than asks. `fetchedAt` is
    // stamped when a fetch *resolves*, so it always lands after the tick that
    // started it — by exactly the fetch's latency. A freshness-checking tick
    // therefore finds the entry still fresh, skips, and refreshes only on the
    // following tick, silently doubling the period.
    //
    // The latency has to be modelled explicitly: a mock that resolves instantly
    // stamps `fetchedAt` at the interval's own origin, which is the one case
    // where checking freshness happens to work. Without this the test passes
    // against the bug.
    const LATENCY_MS = 5_000;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => setTimeout(() => resolve(modelsBody("anthropic/claude-opus-4.8")), LATENCY_MS)));

    initOpenRouterModelsCache();
    await vi.advanceTimersByTimeAsync(LATENCY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    for (let i = 2; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(i);
    }
  });

  it("starts only one interval however many times init is called", async () => {
    await initAndWarm();
    initOpenRouterModelsCache();
    initOpenRouterModelsCache();

    // `advanceTimersByTimeAsync` is load-bearing, not stylistic: it drains
    // microtasks *between* callbacks scheduled at the same timestamp, so three
    // un-guarded intervals would each start a fetch (4 calls). The synchronous
    // `advanceTimersByTime` lets them all dedup into one in-flight promise,
    // which would make this test pass with the double-start guard removed.
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops fetching once the refresh is shut down", async () => {
    await initAndWarm();

    stopOpenRouterModelsRefresh();
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS * 3);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("periodic refresh is gated on OpenRouter being configured", () => {
  afterEach(() => stopOpenRouterModelsRefresh());

  it("still warms the cache at boot for a user with no OpenRouter config", async () => {
    // The picker has to be populated the first time Settings → API is opened,
    // which is before any key exists. Only the recurring cost is gated.
    mockGetAgentSettings.mockReturnValue(notUsingOpenRouter);

    initOpenRouterModelsCache();
    expect(await getOpenRouterModelsAsync()).toHaveLength(1);
  });

  it("ticks silently for a user who never touches OpenRouter", async () => {
    mockGetAgentSettings.mockReturnValue(notUsingOpenRouter);
    await initAndWarm();

    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS * 5);

    // ~690KB a pop; five hours of it buys this user nothing, since the sync
    // env builder skips the catalog outright without a key.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resumes on the next tick once OpenRouter is configured", async () => {
    mockGetAgentSettings.mockReturnValue(notUsingOpenRouter);
    await initAndWarm();
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Nothing notifies this module; the tick just re-reads settings.
    mockGetAgentSettings.mockReturnValue(usingOpenRouter);
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["openRouterApiKey", { openRouterApiKey: "sk-or-x" }],
    ["claudeCodeUseOpenRouter", { claudeCodeUseOpenRouter: true }],
    ["codexUseOpenRouter", { codexUseOpenRouter: true }],
    ["claudeCodeOpenRouterApiKey", { claudeCodeOpenRouterApiKey: "sk-or-x" }],
    ["codexOpenRouterApiKey", { codexOpenRouterApiKey: "sk-or-x" }],
  ])("counts %s as OpenRouter being in use", async (_label, extra) => {
    mockGetAgentSettings.mockReturnValue({ proxyMode: "local", ...extra } as AgentSettings);
    await initAndWarm();

    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not count a leftover legacy alias map as OpenRouter being in use", async () => {
    // Nothing in `openRouterModelAliases` is served or resolved any more (#465),
    // so on its own it is no reason to pull 690KB an hour.
    mockGetAgentSettings.mockReturnValue({ proxyMode: "local", openRouterModelAliases: { fast: "anthropic/claude-haiku-4.5" } });
    await initAndWarm();

    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a blank key as not configured", async () => {
    mockGetAgentSettings.mockReturnValue({ proxyMode: "local", openRouterApiKey: "   " });
    await initAndWarm();

    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips the tick instead of crashing when settings cannot be read", async () => {
    await initAndWarm();
    // Not a torn JSON read — readAgentSettings already swallows those and
    // returns defaults. The path that actually throws is ensureDataDir()'s
    // mkdirSync, which sits outside that guard: EACCES on a permissions change,
    // EROFS on a remount. Out of a timer callback that is an uncaught
    // exception, i.e. a dead daemon rather than a skipped refresh.
    mockGetAgentSettings.mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied, mkdir"), { code: "EACCES" });
    });

    // A rejection here fails the await — which is the whole assertion.
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mockGetAgentSettings.mockReturnValue(usingOpenRouter);
    await vi.advanceTimersByTimeAsync(OPENROUTER_MODELS_TTL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("refresh", () => {
  it("drops the cached models rather than carrying them to the new host", async () => {
    await getOpenRouterModelsAsync();
    fetchMock.mockRejectedValue(new Error("offline"));

    // The old host's models must not survive a base-URL change.
    expect((await refreshOpenRouterModelsCache()).models).toEqual([]);
  });

  it("ignores a fetch that was already in flight when the host changed", async () => {
    let releaseOld: (r: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (releaseOld = resolve)));
    const old = getOpenRouterModelsAsync();

    fetchMock.mockResolvedValue(modelsBody("newhost/model"));
    const refreshed = await refreshOpenRouterModelsCache();
    expect(refreshed.models).toEqual([expect.objectContaining({ id: "newhost/model" })]);

    releaseOld(modelsBody("oldhost/model"));
    await old;

    expect(getOpenRouterModelsSnapshot()).toEqual([expect.objectContaining({ id: "newhost/model" })]);
  });
});

describe("reasoning metadata", () => {
  beforeEach(() => resetOpenRouterModelsCacheForTesting());
  afterEach(() => {
    resetOpenRouterModelsCacheForTesting();
    vi.unstubAllGlobals();
  });
  it("retains per-model metadata without inferring from supported_parameters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { id: "absent", supported_parameters: ["tools", "reasoning"] },
            { id: "null", supported_parameters: ["tools"], reasoning: { supported_efforts: null, mandatory: true } },
            { id: "empty", supported_parameters: ["tools"], reasoning: { supported_efforts: [] } },
            { id: "omitted", supported_parameters: ["tools"], reasoning: { default_enabled: true } },
            null,
          ],
        }),
      }),
    );
    const models = await getOpenRouterModelsAsync();
    expect(models.find((m) => m.id === "absent")?.reasoning).toBeUndefined();
    expect(models.find((m) => m.id === "null")?.reasoning).toEqual({ supportedEfforts: null, mandatory: true });
    expect(models.find((m) => m.id === "empty")?.reasoning).toEqual({ supportedEfforts: [] });
    expect(models.find((m) => m.id === "omitted")?.reasoning).toEqual({ defaultEnabled: true });
  });
});

it("invalidates capabilities immediately when the configured gateway changes", async () => {
  resetOpenRouterModelsCacheForTesting();
  mockResolveUrl.mockReturnValue("https://gateway-one.invalid/models");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(modelsBody("old/model")).mockRejectedValueOnce(new Error("offline")));
  expect((await getOpenRouterModelsAsync()).map((m) => m.id)).toEqual(["old/model"]);
  mockResolveUrl.mockReturnValue("https://gateway-two.invalid/models");
  expect(await getOpenRouterModelsAsync()).toEqual([]);
  resetOpenRouterModelsCacheForTesting();
  mockResolveUrl.mockImplementation((path: string) => `https://openrouter.ai/api/v1${path}`);
  vi.unstubAllGlobals();
});

describe("execution endpoint scoped catalogs", () => {
  beforeEach(() => {
    resetOpenRouterModelsCacheForTesting();
    vi.useFakeTimers();
    mockResolveUrl.mockReturnValue("https://utility.invalid/v1/models");
  });
  afterEach(() => {
    resetOpenRouterModelsCacheForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mockResolveUrl.mockImplementation((path: string) => `https://openrouter.ai/api/v1${path}`);
  });
  it("isolates utility and independent custom execution endpoints including utility changes", async () => {
    const fetcher = vi.fn(async (url: string) => modelsBody(url));
    vi.stubGlobal("fetch", fetcher);
    expect((await getOpenRouterModelsAsync())[0].id).toBe("https://utility.invalid/v1/models");
    expect((await getOpenRouterModelsAsync("https://codex.invalid/api/v1/"))[0].id).toBe("https://codex.invalid/api/v1/models");
    expect((await getOpenRouterModelsAsync("https://pi.invalid/v1"))[0].id).toBe("https://pi.invalid/v1/models");
    mockResolveUrl.mockReturnValue("https://new-utility.invalid/v1/models");
    await getOpenRouterModelsAsync();
    await refreshOpenRouterModelsCache();
    const count = fetcher.mock.calls.length;
    expect((await getOpenRouterModelsAsync("https://codex.invalid/api/v1"))[0].id).toBe("https://codex.invalid/api/v1/models");
    expect(fetcher).toHaveBeenCalledTimes(count);
  });
  it("single-flights per endpoint and cannot carry another endpoint forward on failure", async () => {
    let resolve!: (response: Response) => void;
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((r) => {
            resolve = r;
          }),
      )
      .mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetcher);
    const first = getOpenRouterModelsAsync("https://first.invalid/v1");
    const second = getOpenRouterModelsAsync("https://first.invalid/v1/");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await getOpenRouterModelsAsync("https://second.invalid/v1")).toEqual([]);
    resolve(modelsBody("first-only"));
    expect(await first).toEqual(await second);
    vi.advanceTimersByTime(OPENROUTER_MODELS_TTL_MS);
    expect((await getOpenRouterModelsAsync("https://first.invalid/v1"))[0].id).toBe("first-only");
    const count = fetcher.mock.calls.length;
    await getOpenRouterModelsAsync("https://first.invalid/v1");
    expect(fetcher).toHaveBeenCalledTimes(count);
    vi.advanceTimersByTime(OPENROUTER_MODELS_RETRY_MS);
    await getOpenRouterModelsAsync("https://first.invalid/v1");
    expect(fetcher).toHaveBeenCalledTimes(count + 1);
    expect(await getOpenRouterModelsAsync("https://second.invalid/v1")).toEqual([]);
  });
  it("fails closed for malformed explicit roots rather than using utility settings", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    for (const base of ["", "not-a-url", "file:///tmp/catalog", "https://user:pass@host/v1", "https://host/v1?token=x"]) {
      expect(await getOpenRouterModelsAsync(base)).toEqual([]);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it("explicit snapshots warm and refresh only their own execution catalog", async () => {
  resetOpenRouterModelsCacheForTesting();
  const fetcher = vi.fn().mockResolvedValueOnce(modelsBody("custom-only"));
  vi.stubGlobal("fetch", fetcher);
  expect(getOpenRouterModelsSnapshot("https://custom.invalid/v1/")).toEqual([]);
  await getOpenRouterModelsAsync("https://custom.invalid/v1");
  expect(getOpenRouterModelsSnapshot("https://custom.invalid/v1").map((m) => m.id)).toEqual(["custom-only"]);
  expect(getOpenRouterModelsSnapshot("garbage")).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe("https://custom.invalid/v1/models");
  resetOpenRouterModelsCacheForTesting();
  vi.unstubAllGlobals();
});

describe("manual refresh vs configuration change", () => {
  const failing = { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({}) } as unknown as Response;

  it("a forced refresh that fails keeps the last good list and its timestamp, and reports failure", async () => {
    await getOpenRouterModelsAsync();
    const okAt = getOpenRouterCatalogStatus().fetchedAt;
    expect(okAt).toBeDefined();
    vi.advanceTimersByTime(5_000);
    fetchMock.mockResolvedValue(failing);
    expect(await forceRefreshOpenRouterModels()).toEqual({ fetchedAt: okAt, refreshFailed: true });
    expect((await getOpenRouterCatalogAsync()).models.map((m) => m.id)).toEqual(["anthropic/claude-opus-4.8"]);
  });

  it("a forced refresh fetches even while fresh, and joins one in flight", async () => {
    await getOpenRouterModelsAsync();
    await Promise.all([forceRefreshOpenRouterModels(), forceRefreshOpenRouterModels()]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("after a configuration change, a failure carries nothing forward", async () => {
    await getOpenRouterModelsAsync();
    fetchMock.mockResolvedValue(failing);
    await refreshOpenRouterModelsCache();
    expect(await getOpenRouterCatalogAsync()).toEqual({ models: [], refreshFailed: true });
  });

  it("an execution endpoint's forced refresh keeps that endpoint's own last good list", async () => {
    const base = "https://gateway.example/api/v1";
    await getOpenRouterModelsAsync(base);
    fetchMock.mockResolvedValue(failing);
    const status = await forceRefreshOpenRouterModels(base);
    expect(status.refreshFailed).toBe(true);
    expect(status.fetchedAt).toBeDefined();
    expect(await getOpenRouterModelsAsync(base)).toHaveLength(1);
    // The utility catalog was never touched by the endpoint's refresh.
    expect(getOpenRouterCatalogStatus()).toEqual({ refreshFailed: false });
  });

  it("refuses to fetch an execution endpoint that is not a plain http(s) URL", async () => {
    expect(await forceRefreshOpenRouterModels("file:///etc/passwd")).toEqual({ refreshFailed: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a forced refresh reports the current generation", () => {
  it("does not report a superseded fetch's success after the endpoint changed", async () => {
    await getOpenRouterModelsAsync();
    let releaseOld!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise((r) => (releaseOld = () => r(modelsBody("old-host/model")))));
    const press = forceRefreshOpenRouterModels();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, statusText: "x", json: async () => ({}) } as unknown as Response);
    await refreshOpenRouterModelsCache();
    releaseOld();
    expect(await press).toEqual({ refreshFailed: true });
  });

  it("a utility fetch seeds an execution endpoint at the same URL instead of fetching it twice", async () => {
    const base = "https://openrouter.ai/api/v1";
    await getOpenRouterModelsAsync(base);
    fetchMock.mockResolvedValue(modelsBody("anthropic/claude-opus-4.8", "new/model"));
    await forceRefreshOpenRouterModels();
    const calls = fetchMock.mock.calls.length;
    expect((await getOpenRouterModelsAsync(base)).map((m) => m.id)).toContain("new/model");
    expect(fetchMock.mock.calls.length).toBe(calls);
  });
});

describe("copying the main list into an execution endpoint's", () => {
  it("copies only a success: a failed main fetch leaves the endpoint's own last good list", async () => {
    const base = "https://openrouter.ai/api/v1";
    // The endpoint has a good list of its own; the main list has none yet.
    expect(await getOpenRouterModelsAsync(base)).toHaveLength(1);
    fetchMock.mockResolvedValue({ ok: false, status: 503, statusText: "x", json: async () => ({}) } as unknown as Response);
    expect((await forceRefreshOpenRouterModels()).refreshFailed).toBe(true);
    expect(getOpenRouterCatalogStatus(base).refreshFailed).toBe(false);
    expect(await getOpenRouterModelsAsync(base)).toHaveLength(1);
  });
});
