import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-agent-settings-promptcache-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const SETTINGS_FILE = join(tmpRoot, "agent-settings.json");

const switchProxyMode = vi.fn(async (_mode: string | undefined) => {});
vi.mock("../services/proxy-singleton.js", () => ({
  switchProxyMode: (mode: string | undefined) => switchProxyMode(mode),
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

const putHandler = (agentSettingsRouter as any).stack.find((layer: any) => layer.route?.path === "/" && layer.route.methods.put).route.stack.at(-1).handle as (
  req: Request,
  res: Response,
) => Promise<void>;

/** Invoke PUT / with a body and resolve with the status code and JSON body. */
function put(body: unknown): Promise<{ code: number; body: any }> {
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
    void putHandler({ body, headers: {}, socket: {} } as unknown as Request, res as unknown as Response);
  });
}

const onDisk = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf-8"));

beforeEach(() => writeFileSync(SETTINGS_FILE, JSON.stringify({ proxyMode: "local" })));

describe("PUT /api/agent-settings: disablePromptCaching", () => {
  it("persists true and an explicit false, and returns it", async () => {
    const on = await put({ disablePromptCaching: true });
    expect(on.code).toBe(200);
    expect(on.body.disablePromptCaching).toBe(true);
    expect(onDisk().disablePromptCaching).toBe(true);
    await put({ disablePromptCaching: false });
    expect(onDisk().disablePromptCaching).toBe(false);
  });

  it("is untouched by a save that omits it, and never stores a non-boolean", async () => {
    await put({ disablePromptCaching: true });
    await put({ model: "opus" });
    expect(onDisk().disablePromptCaching).toBe(true);
    await put({ disablePromptCaching: "yes" });
    expect(onDisk().disablePromptCaching).toBeUndefined();
  });
});
