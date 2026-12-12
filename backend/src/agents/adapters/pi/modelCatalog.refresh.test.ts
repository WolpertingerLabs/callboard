/**
 * pi's catalog under an explicit refresh — the picker's "Refresh list" and the
 * engine card's Recheck — against pi's real bundled catalog, offline.
 *
 * pi's runtime holds no credentials, so no configuration change invalidates
 * it; a failed refresh leaves pi's previous snapshot in place, and the status
 * must say it failed while keeping the last good timestamp.
 */
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-pi-refresh-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
process.env.PI_OFFLINE = "1";

vi.mock("../../../services/openrouter-models.js", () => ({
  getOpenRouterModelsSnapshot: () => [],
}));

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { clearPiModelCacheForTesting, forceRevalidatePiCatalog, getPiCatalogStatus, getPiModels, getPiCatalogStatsForTesting } =
  await import("./modelCatalog.js");

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.PI_OFFLINE;
});
beforeEach(() => clearPiModelCacheForTesting());
afterEach(() => vi.restoreAllMocks());

describe("forceRevalidatePiCatalog", () => {
  it("reports nothing loaded before the first read", () => {
    expect(getPiCatalogStatus()).toEqual({ refreshFailed: false });
  });

  it("builds a cold catalog, refreshes it, and reports when", async () => {
    const before = Date.now();
    const status = await forceRevalidatePiCatalog();
    expect(status.refreshFailed).toBe(false);
    expect(status.fetchedAt).toBeGreaterThanOrEqual(before);
    expect(getPiCatalogStatsForTesting().revalidations).toBe(1);
  });

  it("revalidates even while the catalog is fresh, and joins one in flight", async () => {
    await getPiModels("openrouter");
    await Promise.all([forceRevalidatePiCatalog(), forceRevalidatePiCatalog()]);
    expect(getPiCatalogStatsForTesting().revalidations).toBe(1);
  });

  it("a failed refresh keeps the list and its last good time, and reports failure", async () => {
    const models = await getPiModels("openrouter");
    const { fetchedAt } = getPiCatalogStatus();
    expect(fetchedAt).toBeDefined();
    vi.spyOn(ModelRuntime.prototype, "refresh").mockResolvedValue({ aborted: true, errors: new Map() } as never);
    const status = await forceRevalidatePiCatalog();
    expect(status).toEqual({ fetchedAt, refreshFailed: true });
    expect((await getPiModels("openrouter")).length).toBe(models.length);
  });
});
