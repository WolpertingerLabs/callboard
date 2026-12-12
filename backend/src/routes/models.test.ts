/**
 * `POST /api/models/refresh` input validation and payload, plus the optional
 * status fields on the existing model-list GETs. Driven off the router stack
 * with a fake req/res, like the other route suites. Auth and the same-origin
 * check come from `requireAuth` in front of every `/api` router and are tested
 * there.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response, Router } from "express";
/* eslint-disable @typescript-eslint/no-explicit-any -- route bodies are free-form JSON; each case asserts its own shape. */

const mocks = vi.hoisted(() => ({
  refreshModelCatalog: vi.fn(),
  listPiProviderIds: vi.fn(),
  getVisibleCodexCatalogAsync: vi.fn(),
  getOpenRouterCatalogAsync: vi.fn(),
}));

vi.mock("../services/model-catalog-refresh.js", () => ({
  MODEL_CATALOG_PROVIDERS: ["claude-code", "codex", "openrouter", "pi"],
  refreshModelCatalog: mocks.refreshModelCatalog,
}));
vi.mock("../agents/adapters/pi/modelCatalog.js", () => ({ listPiProviderIds: mocks.listPiProviderIds }));
vi.mock("../services/codex-models.js", () => ({ getVisibleCodexCatalogAsync: mocks.getVisibleCodexCatalogAsync }));
vi.mock("../services/openrouter-models.js", () => ({ getOpenRouterCatalogAsync: mocks.getOpenRouterCatalogAsync }));
vi.mock("../services/reasoning-capabilities.js", () => ({ resolveReasoningCapability: vi.fn() }));
vi.mock("../services/effective-settings.js", () => ({ resolveEffectiveSettings: vi.fn() }));

const { modelsRouter, MAX_PI_PROVIDER_ID_LENGTH } = await import("./models.js");
const { codexRouter } = await import("./codex.js");
const { openRouterRouter } = await import("./openrouter.js");

function handler(router: Router, path: string, method: "get" | "post") {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no ${method} handler for ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle as (req: Request, res: Response) => Promise<void>;
}

async function call(router: Router, path: string, method: "get" | "post", body?: unknown) {
  let status = 200;
  let json: Record<string, any> = {};
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: Record<string, any>) {
      json = payload;
      return this;
    },
  } as unknown as Response;
  await handler(router, path, method)({ body, query: {} } as unknown as Request, res);
  return { status, body: json };
}

const refresh = (body: unknown) => call(modelsRouter, "/refresh", "post", body);

beforeEach(() => {
  mocks.refreshModelCatalog.mockReset().mockImplementation(async (provider: string) => ({ provider, refreshed: true, ok: true, fetchedAt: 123 }));
  mocks.listPiProviderIds.mockReset().mockResolvedValue(["anthropic", "openrouter"]);
});

describe("POST /api/models/refresh — validation", () => {
  it.each([
    ["no body", undefined],
    ["an array", ["codex"]],
    ["a string", "codex"],
    ["an unknown provider", { provider: "gemini" }],
    ["a missing provider", {}],
    ["a non-string provider", { provider: 1 }],
  ])("rejects %s", async (_label, body) => {
    const { status } = await refresh(body);
    expect(status).toBe(400);
    expect(mocks.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it.each([
    ["with a provider other than pi", { provider: "codex", piProviderId: "openrouter" }],
    ["that is not a string", { provider: "pi", piProviderId: 42 }],
    ["that is blank", { provider: "pi", piProviderId: "   " }],
    ["that is too long", { provider: "pi", piProviderId: "x".repeat(MAX_PI_PROVIDER_ID_LENGTH + 1) }],
    ["that pi does not ship", { provider: "pi", piProviderId: "https://evil.example/" }],
  ])("rejects a piProviderId %s", async (_label, body) => {
    const { status } = await refresh(body);
    expect(status).toBe(400);
    expect(mocks.refreshModelCatalog).not.toHaveBeenCalled();
  });

  it("refuses an over-long id before consulting the catalog", async () => {
    const { body } = await refresh({ provider: "pi", piProviderId: "x".repeat(MAX_PI_PROVIDER_ID_LENGTH + 1) });
    expect(body.error).toBe("piProviderId is empty or too long");
    expect(mocks.listPiProviderIds).not.toHaveBeenCalled();
  });

  it("accepts a known pi provider id, trimmed", async () => {
    const { status, body } = await refresh({ provider: "pi", piProviderId: "  openrouter " });
    expect(status).toBe(200);
    expect(body).toEqual({ provider: "pi", refreshed: true, ok: true, fetchedAt: 123 });
    expect(mocks.refreshModelCatalog).toHaveBeenCalledWith("pi", { piProviderId: "openrouter" });
  });

  it("accepts pi with no provider id", async () => {
    expect((await refresh({ provider: "pi" })).status).toBe(200);
    expect(mocks.refreshModelCatalog).toHaveBeenCalledWith("pi", { piProviderId: undefined });
  });
});

describe("POST /api/models/refresh — payload", () => {
  it.each(["claude-code", "codex", "openrouter"])("passes %s's result through", async (provider) => {
    const { status, body } = await refresh({ provider });
    expect(status).toBe(200);
    expect(body).toEqual({ provider, refreshed: true, ok: true, fetchedAt: 123 });
  });

  it("never returns error text, even if the service throws", async () => {
    mocks.refreshModelCatalog.mockRejectedValue(new Error("ENOENT /home/someone/.codex/auth.json"));
    const { status, body } = await refresh({ provider: "codex" });
    expect(status).toBe(200);
    expect(body).toEqual({ provider: "codex", refreshed: false, ok: false });
  });
});

describe("model-list GETs carry optional status fields", () => {
  it("codex: fetchedAt and refreshFailed when set", async () => {
    mocks.getVisibleCodexCatalogAsync.mockResolvedValue({ models: [{ id: "m" }], fetchedAt: 5, refreshFailed: true });
    expect((await call(codexRouter, "/models", "get")).body).toEqual({ models: [{ id: "m" }], fetchedAt: 5, refreshFailed: true });
  });

  it("codex: omits both when never fetched and not failed (old shape)", async () => {
    mocks.getVisibleCodexCatalogAsync.mockResolvedValue({ models: [], refreshFailed: false });
    expect((await call(codexRouter, "/models", "get")).body).toEqual({ models: [] });
  });

  it("openrouter: keeps aliases and adds fetchedAt", async () => {
    mocks.getOpenRouterCatalogAsync.mockResolvedValue({ models: [], fetchedAt: 9, refreshFailed: false });
    expect((await call(openRouterRouter, "/models", "get")).body).toEqual({ models: [], aliases: [], fetchedAt: 9 });
  });
});
