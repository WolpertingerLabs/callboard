/**
 * The Codex catalog's cache lifetime, driven against a mocked `codex debug
 * models` and a faked clock.
 *
 * The behaviour under test is the one that was missing: this module recorded
 * `fetchedAt` and never read it, so the first answer a daemon got was the only
 * answer it would ever give. That failed in the direction that hurts — install
 * Codex, log in, or upgrade the CLI, and callboard kept serving the static
 * fallback it had picked at boot until someone restarted it.
 *
 * Nothing here spawns a process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `promisify(execFile)` resolves `{ stdout, stderr }` only because Node's real
 * `execFile` carries a `promisify.custom` implementation. A bare `vi.fn()`
 * would lose it and resolve the raw first callback argument, so the module's
 * `const { stdout } = await …` would silently see `undefined` and every test
 * would exercise the fallback path. Re-attaching the symbol keeps the mock
 * honest about the shape the real API promises.
 */
const runCodex = vi.fn<(...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>();

vi.mock("node:child_process", () => {
  const execFile = (() => {
    throw new Error("codex-models must use the promisified form");
  }) as unknown as Record<symbol, unknown>;
  execFile[Symbol.for("nodejs.util.promisify.custom")] = (...args: unknown[]) => runCodex(...args);
  return { execFile };
});

vi.mock("./agent-settings.js", () => ({
  getAgentSettings: vi.fn(() => ({ proxyMode: "local" })),
  getApiEnvOverrides: vi.fn(() => ({})),
  getCodexExecutablePath: vi.fn(() => "/usr/bin/codex"),
}));

import {
  CODEX_MODELS_RETRY_MS,
  CODEX_MODELS_TTL_MS,
  forceRefreshCodexModels,
  getCodexCatalogStatus,
  getCodexModelsAsync,
  getVisibleCodexCatalogAsync,
  refreshCodexModelsCache,
  resetCodexModelsCacheForTesting,
} from "./codex-models.js";
import { getCodexExecutablePath } from "./agent-settings.js";

const mockCodexPath = vi.mocked(getCodexExecutablePath);

/** A `codex debug models` payload listing the given slugs. */
function catalog(...slugs: string[]): { stdout: string; stderr: string } {
  return {
    stdout: JSON.stringify({
      models: slugs.map((slug) => ({ slug, display_name: slug, visibility: "list", supported_in_api: true })),
    }),
    stderr: "",
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetCodexModelsCacheForTesting();
  mockCodexPath.mockReturnValue("/usr/bin/codex");
  runCodex.mockReset();
  runCodex.mockResolvedValue(catalog("gpt-5.5"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  resetCodexModelsCacheForTesting();
});

describe("cache lifetime", () => {
  it("serves a live catalog without re-running the CLI", async () => {
    await getCodexModelsAsync();
    vi.advanceTimersByTime(CODEX_MODELS_TTL_MS - 1);
    await getCodexModelsAsync();
    expect(runCodex).toHaveBeenCalledTimes(1);
  });

  it("re-runs the CLI once the catalog is older than the TTL", async () => {
    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5"]);

    vi.advanceTimersByTime(CODEX_MODELS_TTL_MS);
    runCodex.mockResolvedValue(catalog("gpt-5.5", "gpt-6"));

    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5", "gpt-6"]);
    expect(runCodex).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight run between concurrent callers", async () => {
    await Promise.all([getCodexModelsAsync(), getCodexModelsAsync(), getCodexModelsAsync()]);
    expect(runCodex).toHaveBeenCalledTimes(1);
  });
});

describe("the fallback is not sticky", () => {
  it("retries a failed run on the short window, not the full TTL", async () => {
    // The daemon booted before Codex was installed.
    runCodex.mockRejectedValue(new Error("ENOENT"));
    expect((await getCodexModelsAsync()).length).toBeGreaterThan(0);
    expect(runCodex).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(CODEX_MODELS_RETRY_MS - 1);
    await getCodexModelsAsync();
    expect(runCodex).toHaveBeenCalledTimes(1);

    // The user installs Codex; the next read past the retry window sees it.
    vi.advanceTimersByTime(1);
    runCodex.mockResolvedValue(catalog("gpt-5.5"));
    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5"]);
  });

  it("keeps the last live catalog when a refresh fails, rather than falling back", async () => {
    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5"]);

    vi.advanceTimersByTime(CODEX_MODELS_TTL_MS);
    runCodex.mockRejectedValue(new Error("timed out"));

    // A CLI that hangs once must not cost the user the real list they had.
    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5"]);
    expect(runCodex).toHaveBeenCalledTimes(2);
  });

  it("keeps it across *repeated* failures, not just the first", async () => {
    // The first failure rewrites `source` to "fallback" while keeping the real
    // models. A carry-forward that asks "was the last result live?" instead of
    // "do I have anything?" therefore survives one failure and discards the
    // catalog on the second — a CLI upgrade is easily two failures apart.
    await getCodexModelsAsync();
    runCodex.mockRejectedValue(new Error("mid-upgrade"));

    for (let attempt = 2; attempt <= 4; attempt++) {
      // The first gap has to clear the *live* TTL; every gap after it only has
      // to clear the retry window, because each failure re-stamps the entry as
      // a fallback.
      vi.advanceTimersByTime(attempt === 2 ? CODEX_MODELS_TTL_MS : CODEX_MODELS_RETRY_MS);
      expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5"]);
      expect(runCodex).toHaveBeenCalledTimes(attempt);
    }
  });

  it("does not hand out the shared STATIC_MODELS array", async () => {
    runCodex.mockRejectedValue(new Error("ENOENT"));
    const first = await getCodexModelsAsync();
    first.length = 0; // a caller mutating its own copy must not empty the fallback

    resetCodexModelsCacheForTesting();
    expect((await getCodexModelsAsync()).length).toBeGreaterThan(0);
  });

  it("falls back to models the bundled 0.177 client's catalog actually offers", async () => {
    // A guess, but not a stale one: 0.153.4-era slugs (gpt-5.5 …) are not in
    // the catalog OpenAI serves a 0.177 client, so picking one fails with
    // model_not_found instead of running. gpt-6.3-astra is the 0.177 catalog's
    // default and is not served to 0.172.0.
    runCodex.mockRejectedValue(new Error("ENOENT"));
    const ids = (await getCodexModelsAsync()).map((m) => m.id);
    expect(ids[0]).toBe("gpt-6.3-astra");
    expect(ids).toContain("gpt-6.2-sol");
    expect(ids).not.toContain("gpt-5.5");
  });

  it("does not reject when the binary cannot be resolved", async () => {
    // resolveCodexBin() reads settings and can throw. That happens outside the
    // CLI call, and a rejection would strand the in-flight promise and stop the
    // catalog refreshing for the life of the process.
    mockCodexPath.mockImplementation(() => {
      throw new Error("settings unreadable");
    });

    await expect(getCodexModelsAsync()).resolves.toBeInstanceOf(Array);
    expect(runCodex).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CODEX_MODELS_RETRY_MS);
    mockCodexPath.mockReturnValue("/usr/bin/codex");
    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5"]);
  });
});

describe("refresh", () => {
  it("re-runs immediately even while the cached catalog is fresh", async () => {
    await getCodexModelsAsync();
    runCodex.mockResolvedValue(catalog("gpt-6"));

    expect((await refreshCodexModelsCache()).models.map((m) => m.id)).toEqual(["gpt-6"]);
  });

  it("ignores a run that was already in flight when settings changed", async () => {
    // The wired caller is a settings save, so this race is ordinary: a slow
    // `codex debug models` against the old binary must not land on top of the
    // answer from the new one.
    let releaseOld: (v: { stdout: string; stderr: string }) => void = () => {};
    runCodex.mockReturnValueOnce(new Promise((resolve) => (releaseOld = resolve)));
    const stale = getCodexModelsAsync();

    runCodex.mockResolvedValue(catalog("gpt-6"));
    expect((await refreshCodexModelsCache()).models.map((m) => m.id)).toEqual(["gpt-6"]);

    releaseOld(catalog("gpt-5.5"));
    await stale;

    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-6"]);
  });
});

it("applies the execution environment policy to catalog discovery too", async () => {
  vi.stubEnv("AUTH_PASSWORD_HASH", "sentinel-hash");
  vi.stubEnv("AUTH_PASSWORD_SALT", "sentinel-salt");
  vi.stubEnv("PORT", "sentinel-port");
  vi.stubEnv("OPENAI_BASE_URL", "https://intended.example/v1");
  await getCodexModelsAsync();
  const env = (runCodex.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
  expect(env).not.toHaveProperty("AUTH_PASSWORD_HASH");
  expect(env).not.toHaveProperty("AUTH_PASSWORD_SALT");
  expect(env).not.toHaveProperty("PORT");
  expect(env.OPENAI_BASE_URL).toBe("https://intended.example/v1");
});

describe("manual refresh vs configuration change", () => {
  it("a forced refresh that fails keeps the live list and reports it failed, with the last live time", async () => {
    await getCodexModelsAsync();
    const liveAt = getCodexCatalogStatus().fetchedAt;
    expect(liveAt).toBeDefined();
    expect(getCodexCatalogStatus().refreshFailed).toBe(false);

    vi.advanceTimersByTime(5_000);
    runCodex.mockRejectedValue(new Error("boom"));
    const status = await forceRefreshCodexModels();
    expect(status).toEqual({ fetchedAt: liveAt, refreshFailed: true });
    expect((await getVisibleCodexCatalogAsync()).models.map((m) => m.id)).toEqual(["gpt-5.5"]);
  });

  it("a forced refresh joins a run already in flight", async () => {
    const a = forceRefreshCodexModels();
    const b = forceRefreshCodexModels();
    await Promise.all([a, b]);
    expect(runCodex).toHaveBeenCalledTimes(1);
  });

  it("a forced refresh re-runs the CLI even while the catalog is fresh", async () => {
    await getCodexModelsAsync();
    runCodex.mockResolvedValue(catalog("gpt-5.5", "gpt-6"));
    await forceRefreshCodexModels();
    expect(runCodex).toHaveBeenCalledTimes(2);
    expect((await getCodexModelsAsync()).map((m) => m.id)).toEqual(["gpt-5.5", "gpt-6"]);
  });

  it("after a configuration change, a failure does not carry the previous configuration's list forward", async () => {
    await getCodexModelsAsync();
    runCodex.mockRejectedValue(new Error("boom"));
    await refreshCodexModelsCache();
    const { models, fetchedAt, refreshFailed } = await getVisibleCodexCatalogAsync();
    expect(models.map((m) => m.id)).not.toContain("gpt-5.5");
    expect(fetchedAt).toBeUndefined();
    expect(refreshFailed).toBe(true);
  });
});

describe("a forced refresh reports the current generation", () => {
  it("does not report a superseded run's success after a configuration change", async () => {
    await getCodexModelsAsync();
    let releaseOld!: () => void;
    runCodex.mockImplementationOnce(() => new Promise((r) => (releaseOld = () => r(catalog("old-config")))));
    const press = forceRefreshCodexModels();
    await vi.waitFor(() => expect(runCodex).toHaveBeenCalledTimes(2));
    // Settings save: new generation, whose run fails.
    runCodex.mockRejectedValueOnce(new Error("boom"));
    await refreshCodexModelsCache();
    releaseOld();
    const status = await press;
    expect(status.refreshFailed).toBe(true);
    expect(status.fetchedAt).toBeUndefined();
  });
});
