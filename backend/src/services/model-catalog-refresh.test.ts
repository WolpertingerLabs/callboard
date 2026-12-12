/**
 * `refreshModelCatalog` — the throttle, single-flight, timeout and Recheck
 * rules in front of every provider's catalog refresh. The catalog services
 * themselves are mocked; their own carry-forward rules are tested beside them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sdk: { fetchedAt: 0 as number | undefined, ok: true },
  forceRefreshSdkInfo: vi.fn(),
  forceRefreshCodexModels: vi.fn(),
  getCodexCatalogStatus: vi.fn(),
  forceRefreshOpenRouterModels: vi.fn(),
  getOpenRouterCatalogStatus: vi.fn(),
  forceRevalidatePiCatalog: vi.fn(),
  getPiCatalogStatus: vi.fn(),
  recheck: [] as Array<() => void>,
}));

vi.mock("./sdk-info.js", () => ({
  forceRefreshSdkInfo: mocks.forceRefreshSdkInfo,
  getSdkInfoSnapshot: () => ({ account: null, models: [], fetchedAt: 0, ok: mocks.sdk.ok, modelsFetchedAt: mocks.sdk.fetchedAt }),
}));
vi.mock("./codex-models.js", () => ({ forceRefreshCodexModels: mocks.forceRefreshCodexModels, getCodexCatalogStatus: mocks.getCodexCatalogStatus }));
vi.mock("./openrouter-models.js", () => ({
  forceRefreshOpenRouterModels: mocks.forceRefreshOpenRouterModels,
  getOpenRouterCatalogStatus: mocks.getOpenRouterCatalogStatus,
}));
vi.mock("../agents/adapters/pi/modelCatalog.js", () => ({
  forceRevalidatePiCatalog: mocks.forceRevalidatePiCatalog,
  getPiCatalogStatus: mocks.getPiCatalogStatus,
}));
vi.mock("./effective-settings.js", () => ({ resolveEffectiveSettings: () => ({ piBaseUrl: "https://pi-gateway.example/api/v1" }) }));
vi.mock("./engine-status.js", () => ({ onEngineRecheck: (fn: () => void) => mocks.recheck.push(fn) }));

const { MIN_MODEL_REFRESH_INTERVAL_MS, OVERALL_TIMEOUT_MS, refreshModelCatalog, resetModelCatalogRefreshForTesting } =
  await import("./model-catalog-refresh.js");

const T0 = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetModelCatalogRefreshForTesting();
  mocks.sdk.fetchedAt = T0 - 60_000;
  mocks.sdk.ok = true;
  mocks.forceRefreshSdkInfo.mockReset().mockImplementation(async () => {
    mocks.sdk.fetchedAt = Date.now();
  });
  mocks.forceRefreshCodexModels.mockReset().mockImplementation(async () => ({ fetchedAt: Date.now(), refreshFailed: false }));
  mocks.getCodexCatalogStatus.mockReset().mockReturnValue({ fetchedAt: T0 - 60_000, refreshFailed: false });
  mocks.forceRefreshOpenRouterModels.mockReset().mockImplementation(async () => ({ fetchedAt: Date.now(), refreshFailed: false }));
  mocks.getOpenRouterCatalogStatus.mockReset().mockReturnValue({ fetchedAt: T0 - 60_000, refreshFailed: false });
  mocks.forceRevalidatePiCatalog.mockReset().mockImplementation(async () => ({ fetchedAt: Date.now(), refreshFailed: false }));
  mocks.getPiCatalogStatus.mockReset().mockReturnValue({ fetchedAt: T0 - 60_000, refreshFailed: false });
});
afterEach(() => vi.useRealTimers());

describe("refreshModelCatalog", () => {
  it("refreshes and reports the new fetchedAt", async () => {
    expect(await refreshModelCatalog("codex")).toEqual({ provider: "codex", refreshed: true, ok: true, fetchedAt: T0 });
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1);
  });

  it("reports a failure as ok:false with the carried-forward time, and no error text", async () => {
    mocks.forceRefreshCodexModels.mockResolvedValue({ fetchedAt: T0 - 60_000, refreshFailed: true });
    const result = await refreshModelCatalog("codex");
    expect(result).toEqual({ provider: "codex", refreshed: true, ok: false, fetchedAt: T0 - 60_000 });
  });

  it("turns an unexpected rejection into ok:false without leaking its message", async () => {
    mocks.forceRefreshOpenRouterModels.mockRejectedValue(new Error("sk-or-secret at /home/someone"));
    const result = await refreshModelCatalog("openrouter");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("joins a refresh already in flight", async () => {
    const [a, b] = await Promise.all([refreshModelCatalog("codex"), refreshModelCatalog("codex")]);
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1);
    expect([a.refreshed, b.refreshed]).toEqual([true, false]);
    expect(b.fetchedAt).toBe(T0);
  });

  it("throttles per provider, answering with the current status and retryAfterMs", async () => {
    await refreshModelCatalog("codex");
    mocks.getCodexCatalogStatus.mockReturnValue({ fetchedAt: T0, refreshFailed: false });
    vi.advanceTimersByTime(3_000);
    expect(await refreshModelCatalog("codex")).toEqual({
      provider: "codex",
      refreshed: false,
      ok: true,
      fetchedAt: T0,
      retryAfterMs: MIN_MODEL_REFRESH_INTERVAL_MS - 3_000,
    });
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1);
    // Another provider is not held back by codex's window.
    expect((await refreshModelCatalog("openrouter")).refreshed).toBe(true);
  });

  it("refreshes again once the window has passed", async () => {
    await refreshModelCatalog("codex");
    vi.advanceTimersByTime(MIN_MODEL_REFRESH_INTERVAL_MS);
    expect((await refreshModelCatalog("codex")).refreshed).toBe(true);
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(2);
  });

  it("answers within the overall timeout when a fetch hangs, as failed with the current list", async () => {
    mocks.forceRefreshCodexModels.mockReturnValue(new Promise(() => {}));
    const pending = refreshModelCatalog("codex");
    await vi.advanceTimersByTimeAsync(OVERALL_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ provider: "codex", refreshed: true, ok: false, fetchedAt: T0 - 60_000 });
  });

  it("claude-code refreshes the SDK info and reports its models' timestamp", async () => {
    expect(await refreshModelCatalog("claude-code")).toEqual({ provider: "claude-code", refreshed: true, ok: true, fetchedAt: T0 });
  });

  it("pi refreshes pi's catalog and the overlay for pi's own endpoint (never a caller-supplied URL)", async () => {
    await refreshModelCatalog("pi", { piProviderId: "openrouter" });
    expect(mocks.forceRevalidatePiCatalog).toHaveBeenCalledTimes(1);
    expect(mocks.forceRefreshOpenRouterModels).toHaveBeenCalledWith("https://pi-gateway.example/api/v1");
  });

  it("pi on openrouter reports a failed overlay as a failed refresh", async () => {
    mocks.getPiCatalogStatus.mockReturnValue({ fetchedAt: T0, refreshFailed: false });
    mocks.getOpenRouterCatalogStatus.mockReturnValue({ fetchedAt: T0 - 60_000, refreshFailed: true });
    expect((await refreshModelCatalog("pi", { piProviderId: "openrouter" })).ok).toBe(false);
    vi.advanceTimersByTime(MIN_MODEL_REFRESH_INTERVAL_MS);
    // Another pi provider does not use the overlay, so its failure is not theirs.
    expect((await refreshModelCatalog("pi", { piProviderId: "anthropic" })).ok).toBe(true);
  });
});

describe("Recheck", () => {
  it("registers with the engine card's Recheck and refreshes every catalog", async () => {
    expect(mocks.recheck).toHaveLength(1);
    mocks.recheck[0]();
    await vi.waitFor(() => expect(mocks.forceRevalidatePiCatalog).toHaveBeenCalledTimes(1));
    expect(mocks.forceRefreshSdkInfo).toHaveBeenCalledTimes(1);
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1);
    // Once for the utility catalog, once for pi's overlay endpoint.
    expect(mocks.forceRefreshOpenRouterModels).toHaveBeenCalledTimes(2);
  });

  it("a picker press right after Recheck is served Recheck's fresh result as 'checked moments ago'", async () => {
    mocks.recheck[0]();
    await vi.waitFor(() => expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1));
    mocks.getCodexCatalogStatus.mockReturnValue({ fetchedAt: T0, refreshFailed: false });
    // Let Recheck's refresh settle, so the press meets the throttle, not the in-flight join.
    await vi.advanceTimersByTimeAsync(2_000);

    const press = await refreshModelCatalog("codex");
    expect(press).toMatchObject({ provider: "codex", refreshed: false, ok: true, fetchedAt: T0 });
    expect(press.retryAfterMs).toBeGreaterThan(0);
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1);
  });

  it("a picker press while Recheck's refresh is still running joins it", async () => {
    let release!: () => void;
    mocks.forceRefreshCodexModels.mockReturnValueOnce(new Promise((r) => (release = () => r({ fetchedAt: Date.now(), refreshFailed: false }))));
    mocks.recheck[0]();
    const press = refreshModelCatalog("codex");
    release();
    expect(await press).toMatchObject({ refreshed: false, ok: true, fetchedAt: T0 });
    expect(mocks.forceRefreshCodexModels).toHaveBeenCalledTimes(1);
  });
});
