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
  executablePath: vi.fn(async () => "/fake/claude"),
}));

vi.mock("../agents/factory.js", () => ({ getAgentProvider: () => ({ query: mocks.query }) }));
vi.mock("./claude-binary.js", () => ({ getClaudeCodeExecutablePath: () => mocks.executablePath() }));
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
  mocks.executablePath.mockReset().mockResolvedValue("/fake/claude");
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

describe("restart supersedes, but does not waste, an older fetch", () => {
  /** A query that answers only when released, with its own close() spy. */
  function deferred(id: string) {
    let release!: () => void;
    const closeSpy = vi.fn();
    const q = {
      accountInfo: () => new Promise((r) => (release = () => r({}))),
      supportedModels: async () => [{ value: id, displayName: id, description: "" }],
      close: closeSpy,
    };
    return { q, closeSpy, release: () => release() };
  }

  it("closes the superseded query instead of leaving two CLIs running", async () => {
    const old = deferred("old");
    mocks.query.mockReturnValueOnce(old.q).mockReturnValueOnce(answers("new"));
    void forceRefreshSdkInfo();
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(1));
    await forceRefreshSdkInfo({ restart: true });
    expect(old.closeSpy).toHaveBeenCalled();
  });

  it("an older success that lands while the restart runs is kept, and a failed restart carries it forward flagged", async () => {
    const old = deferred("older-but-good");
    let failNew!: () => void;
    const newer = {
      accountInfo: () => new Promise((_, reject) => (failNew = () => reject(new Error("boom")))),
      supportedModels: async () => [],
      close,
    };
    mocks.query.mockReturnValueOnce(old.q).mockReturnValueOnce(newer);
    const first = forceRefreshSdkInfo();
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(1));
    const second = forceRefreshSdkInfo({ restart: true });
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(2));
    old.release();
    await first;
    expect(getSdkInfoSnapshot()?.models.map((m) => m.value)).toEqual(["older-but-good"]);
    failNew();
    const after = await second;
    expect(after.ok).toBe(false);
    expect(after.models.map((m) => m.value)).toEqual(["older-but-good"]);
  });

  it("an older success never overwrites a newer success", async () => {
    const old = deferred("old");
    mocks.query.mockReturnValueOnce(old.q).mockReturnValueOnce(answers("new"));
    const first = forceRefreshSdkInfo();
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(1));
    await forceRefreshSdkInfo({ restart: true });
    old.release();
    await first;
    expect(getSdkInfoSnapshot()?.models.map((m) => m.value)).toEqual(["new"]);
  });
});

describe("a fetch superseded before its CLI started", () => {
  it("is closed as soon as its query exists, not left running until the timeout", async () => {
    // The first fetch is still resolving the executable path (typical right
    // after a Recheck dropped that cache) when the restart supersedes it.
    let releasePath!: (p: string) => void;
    mocks.executablePath.mockReturnValueOnce(new Promise((r) => (releasePath = r)));
    const lateClose = vi.fn();
    const late = { accountInfo: () => new Promise(() => {}), supportedModels: () => new Promise(() => {}), close: lateClose };
    mocks.query.mockReturnValueOnce(answers("new")).mockReturnValueOnce(late);
    void forceRefreshSdkInfo();
    await forceRefreshSdkInfo({ restart: true });
    releasePath("/fake/claude");
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lateClose).toHaveBeenCalled(), { timeout: 500 });
  });
});
