/**
 * PUT /api/agent-settings round-trip for the interrupted-chat auto-continue
 * settings. `autoContinueInterruptedChats` is OFF when absent, so only a real
 * boolean may change it — a stray value must never switch automatic resumes
 * on. The hours are clamped at 0 (= never) and clear on empty input.
 *
 * Same no-supertest style and fan-out stubs as agent-settings.unpin-on-archive.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-auto-continue-setting-route-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const SETTINGS_FILE = join(tmpRoot, "agent-settings.json");

vi.mock("../services/proxy-singleton.js", () => ({
  switchProxyMode: async () => {},
  testRemoteConnection: async () => ({ status: "connected", message: "" }),
  getConfiguredAliases: () => [],
  resetAllClients: () => {},
  resetClient: () => {},
}));
vi.mock("../services/local-daemon.js", () => ({ getLocalDaemonStatus: () => ({}), fetchDaemonHealth: async () => null }));
vi.mock("../services/sdk-info.js", () => ({ refreshSdkInfoCache: async () => {} }));
vi.mock("../services/codex-models.js", () => ({ refreshCodexModelsCache: async () => {} }));

const { agentSettingsRouter } = await import("./agent-settings.js");

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const route = (method: "get" | "put") =>
  (agentSettingsRouter as any).stack.find((layer: any) => layer.route?.path === "/" && layer.route.methods[method]).route.stack.at(-1).handle;

function call(handler: any, body: unknown): Promise<{ code: number; body: any }> {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ code: this.statusCode, body: payload });
        return this;
      },
    };
    void handler({ body, query: {}, headers: {}, socket: {} } as unknown as Request, res as unknown as Response);
  });
}

const put = (body: unknown) => call(route("put"), body);
const onDisk = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf-8"));

beforeEach(() => {
  writeFileSync(SETTINGS_FILE, JSON.stringify({ proxyMode: "local" }, null, 2));
});

describe("PUT /api/agent-settings — autoContinueInterruptedChats", () => {
  it("is absent (off) until set, and stores true and false", async () => {
    expect(onDisk().autoContinueInterruptedChats).toBeUndefined();
    expect((await put({ autoContinueInterruptedChats: true })).body.autoContinueInterruptedChats).toBe(true);
    expect(onDisk().autoContinueInterruptedChats).toBe(true);
    await put({ autoContinueInterruptedChats: false });
    expect(onDisk().autoContinueInterruptedChats).toBe(false);
  });

  it("ignores anything that is not a boolean", async () => {
    for (const bogus of ["true", 1, null, {}, []]) {
      const res = await put({ autoContinueInterruptedChats: bogus });
      expect(res.code, JSON.stringify(bogus)).toBe(200);
      expect(onDisk().autoContinueInterruptedChats, JSON.stringify(bogus)).toBeUndefined();
    }
  });
});

describe("PUT /api/agent-settings — autoContinueInterruptedMaxAgeHours", () => {
  it("stores a number of hours, accepts a numeric string, and clamps negatives to 0", async () => {
    await put({ autoContinueInterruptedMaxAgeHours: 12 });
    expect(onDisk().autoContinueInterruptedMaxAgeHours).toBe(12);
    await put({ autoContinueInterruptedMaxAgeHours: "3" });
    expect(onDisk().autoContinueInterruptedMaxAgeHours).toBe(3);
    await put({ autoContinueInterruptedMaxAgeHours: -5 });
    expect(onDisk().autoContinueInterruptedMaxAgeHours).toBe(0);
  });

  it("clears back to the default on empty input, and survives an unrelated save", async () => {
    await put({ autoContinueInterruptedMaxAgeHours: 12 });
    await put({ openRouterApiKey: "sk-or-test" });
    expect(onDisk().autoContinueInterruptedMaxAgeHours).toBe(12);
    await put({ autoContinueInterruptedMaxAgeHours: "" });
    expect(onDisk().autoContinueInterruptedMaxAgeHours).toBeUndefined();
  });
});
