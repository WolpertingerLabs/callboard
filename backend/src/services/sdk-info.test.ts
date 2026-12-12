/**
 * The Claude model list's refresh rules (`sdk-info.ts`), against a fake Agent
 * SDK query. Nothing here spawns a process.
 *
 * The rule under test: "look again" ({@link forceRefreshSdkInfo} — the picker's
 * Refresh list and the engine card's Recheck) keeps the previous models when
 * the fetch fails, while a configuration change ({@link refreshSdkInfoCache})
 * never presents the previous configuration's list as current.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock("../agents/factory.js", () => ({ getAgentProvider: () => ({ query: mocks.query }) }));
vi.mock("./claude-binary.js", () => ({ getClaudeCodeExecutablePath: async () => "/fake/claude" }));
vi.mock("./claude-executable-options.js", () => ({ claudeExecutableOptions: () => ({}) }));
vi.mock("./agent-settings.js", () => ({ getApiEnvOverrides: () => ({}) }));
vi.mock("./effective-settings.js", () => ({ resolveEffectiveSettings: () => ({}) }));

const { SDK_INFO_TIMEOUT_MS, forceRefreshSdkInfo, getSdkInfoAsync, getSdkInfoSnapshot, refreshSdkInfoCache, resetSdkInfoCacheForTesting } =
  await import("./sdk-info.js");

const close = vi.fn();

/** A query whose init data resolves to these model ids. */
function answers(...ids: string[]) {
  return {
    accountInfo: async () => ({ email: "a@example.com" }),
    supportedModels: async () => ids.map((value) => ({ value, displayName: value, description: "" })),
    close,
  };
}

/** A query whose init data rejects with a message that must stay in the log. */
function fails(message = "spawn /secret/path/claude ENOENT") {
  return {
    accountInfo: async () => {
      throw new Error(message);
    },
    supportedModels: async () => [],
    close,
  };
}

/** A query that never answers. */
function hangs() {
  return { accountInfo: () => new Promise(() => {}), supportedModels: () => new Promise(() => {}), close };
}

beforeEach(() => {
  resetSdkInfoCacheForTesting();
  mocks.query.mockReset();
  close.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  resetSdkInfoCacheForTesting();
});

describe("forceRefreshSdkInfo — same configuration", () => {
  it("replaces the list and stamps modelsFetchedAt on success", async () => {
    mocks.query.mockReturnValueOnce(answers("claude-a"));
    const first = await getSdkInfoAsync();
    expect(first.ok).toBe(true);
    mocks.query.mockReturnValueOnce(answers("claude-a", "claude-b"));
    const second = await forceRefreshSdkInfo();
    expect(second.models.map((m) => m.value)).toEqual(["claude-a", "claude-b"]);
    expect(second.modelsFetchedAt).toBeGreaterThanOrEqual(first.modelsFetchedAt!);
  });

  it("keeps the previous models, and their timestamp, when the fetch fails", async () => {
    mocks.query.mockReturnValueOnce(answers("claude-a"));
    const good = await getSdkInfoAsync();
    mocks.query.mockReturnValueOnce(fails());
    const after = await forceRefreshSdkInfo();
    expect(after.ok).toBe(false);
    expect(after.models.map((m) => m.value)).toEqual(["claude-a"]);
    expect(after.modelsFetchedAt).toBe(good.modelsFetchedAt);
    // Account info is never carried: the engine card must not keep saying "configured".
    expect(after.account).toBeNull();
    expect(getSdkInfoSnapshot()).toBe(after);
  });

  it("joins a fetch already in flight instead of spawning a second", async () => {
    mocks.query.mockReturnValue(answers("claude-a"));
    const a = forceRefreshSdkInfo();
    const b = forceRefreshSdkInfo();
    expect(a).toBe(b);
    await a;
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("with restart, starts a new fetch, and the superseded one cannot overwrite it", async () => {
    let releaseOld!: () => void;
    const oldQuery = {
      accountInfo: () => new Promise((r) => (releaseOld = () => r({}))),
      supportedModels: async () => [{ value: "old-path-model", displayName: "", description: "" }],
      close,
    };
    mocks.query.mockReturnValueOnce(oldQuery).mockReturnValueOnce(answers("new-path-model"));
    const old = forceRefreshSdkInfo();
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(1));
    const fresh = await forceRefreshSdkInfo({ restart: true });
    releaseOld();
    await old;
    expect(fresh.models.map((m) => m.value)).toEqual(["new-path-model"]);
    expect(getSdkInfoSnapshot()?.models.map((m) => m.value)).toEqual(["new-path-model"]);
  });

  it("times out a query that never answers, closes it, and keeps the list", async () => {
    mocks.query.mockReturnValueOnce(answers("claude-a"));
    await getSdkInfoAsync();
    vi.useFakeTimers();
    mocks.query.mockReturnValueOnce(hangs());
    const pending = forceRefreshSdkInfo();
    await vi.advanceTimersByTimeAsync(SDK_INFO_TIMEOUT_MS + 1);
    const after = await pending;
    expect(after.ok).toBe(false);
    expect(after.models.map((m) => m.value)).toEqual(["claude-a"]);
    expect(close).toHaveBeenCalled();
  });
});

describe("refreshSdkInfoCache — configuration changed", () => {
  it("does not carry the previous configuration's models across a failed fetch", async () => {
    mocks.query.mockReturnValueOnce(answers("claude-a"));
    await getSdkInfoAsync();
    mocks.query.mockReturnValueOnce(fails());
    const after = await refreshSdkInfoCache();
    expect(after.ok).toBe(false);
    expect(after.models).toEqual([]);
    expect(after.modelsFetchedAt).toBeUndefined();
  });

  it("drops a fetch that started under the previous configuration", async () => {
    let releaseOld!: () => void;
    mocks.query
      .mockReturnValueOnce({
        accountInfo: () => new Promise((r) => (releaseOld = () => r({}))),
        supportedModels: async () => [{ value: "old-config", displayName: "", description: "" }],
        close,
      })
      .mockReturnValueOnce(answers("new-config"));
    const old = getSdkInfoAsync();
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(1));
    await refreshSdkInfoCache();
    releaseOld();
    await old;
    expect(getSdkInfoSnapshot()?.models.map((m) => m.value)).toEqual(["new-config"]);
  });
});
