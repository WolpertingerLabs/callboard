/**
 * While the settings file exists but cannot be read, every settings write is
 * refused and leaves the file byte for byte as it was. The store's fallback is
 * `{ proxyMode: "local" }`, and a save merges into it: one re-entered key from
 * a blank-looking Settings page would replace every stored key, alias and
 * routing setting with defaults. GET says the file is unreadable, so the page
 * can show that instead of blank fields.
 *
 * The route stacks are run in order (session auth skipped), so the refusal is
 * tested as a request meets it; the final handlers are also called alone, to
 * show the store refuses even when the route-level check is bypassed (a file
 * going bad between the check and the save).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-agent-settings-unreadable-"));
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
const { updateAgentSettings, setDefaultCaller, SettingsUnreadableError } = await import("../services/agent-settings.js");
const { buildModelAliasTools } = await import("../services/model-alias-tools.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

// A truncated file: what a torn in-place write or a hand edit leaves.
const GARBAGE = '{\n  "proxyMode": "local",\n  "apiKey": "sk-ant-stored",\n  "modelAliases": [{"name": "fast", "targ';

beforeEach(() => {
  rmSync(SETTINGS_FILE, { force: true });
  writeFileSync(SETTINGS_FILE, GARBAGE);
});

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: (...a: any[]) => unknown }[] } };
const handles = (method: string, path: string) =>
  ((agentSettingsRouter as any).stack as Layer[]).find((l) => l.route?.path === path && l.route.methods[method])!.route!.stack.map((s) => s.handle);

/** Run a route's handlers in order, as Express would, skipping session auth. */
function call(method: string, path: string, body: unknown, opts: { onlyLast?: boolean } = {}): Promise<{ code: number; body: any }> {
  const chain = handles(method, path).filter((h) => h.name !== "requireSessionAuth");
  const run = opts.onlyLast ? chain.slice(-1) : chain;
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
    const req = { body, query: {}, headers: {}, socket: {}, params: {} } as unknown as Request;
    const step = (i: number) => void run[i](req, res as unknown as Response, () => step(i + 1));
    step(0);
  });
}

const WRITES: [string, string, unknown][] = [
  ["put", "/", { apiKey: "sk-ant-new" }],
  ["put", "/favorites", { favoriteSkills: ["a"] }],
  ["patch", "/favorites", { skills: { add: ["a"] } }],
  ["put", "/default-caller", { alias: null }],
];

describe("settings writes while the file is unreadable", () => {
  it.each(WRITES)("%s %s answers 503 SETTINGS_UNREADABLE and leaves the file untouched", async (method, path, body) => {
    const res = await call(method, path, body);
    expect(res.code).toBe(503);
    expect(res.body.code).toBe("SETTINGS_UNREADABLE");
    expect(res.body.error).toMatch(/nothing was saved/);
    expect(readFileSync(SETTINGS_FILE, "utf-8")).toBe(GARBAGE);
  });

  it.each(WRITES.filter(([, path]) => path !== "/default-caller"))(
    "%s %s refuses even past the route check (the store refuses)",
    async (method, path, body) => {
      const res = await call(method, path, body, { onlyLast: true });
      expect(res.code).toBe(503);
      expect(readFileSync(SETTINGS_FILE, "utf-8")).toBe(GARBAGE);
    },
  );

  it("the store's writers throw the typed error and write nothing", () => {
    expect(() => updateAgentSettings({ apiKey: "sk-ant-new" })).toThrow(SettingsUnreadableError);
    expect(() => setDefaultCaller(null)).toThrow(SettingsUnreadableError);
    expect(readFileSync(SETTINGS_FILE, "utf-8")).toBe(GARBAGE);
  });

  it("the model-alias MCP tool reports the error and writes nothing", async () => {
    const tool = buildModelAliasTools().find((t) => t.name === "set_model_alias")!;
    const result = (await (tool.handler as (a: unknown) => Promise<unknown>)({ name: "fast", codex: "gpt-5.5" })) as {
      content: { text: string }[];
    };
    expect(JSON.parse(result.content[0].text).error).toMatch(/could not be read.*nothing was saved/);
    expect(readFileSync(SETTINGS_FILE, "utf-8")).toBe(GARBAGE);
  });

  it("GET says the file is unreadable, and why", async () => {
    const res = await call("get", "/", undefined);
    expect(res.code).toBe(200);
    expect(res.body.settingsFile).toMatchObject({ state: "unreadable", error: expect.any(String) });
    expect(res.body.apiKey).toBeUndefined();
  });

  it("GET reports ok for a readable file, and a save then goes through", async () => {
    writeFileSync(SETTINGS_FILE, JSON.stringify({ proxyMode: "local", apiKey: "sk-ant-stored" }));
    expect((await call("get", "/", undefined)).body.settingsFile).toEqual({ state: "ok" });
    expect((await call("put", "/favorites", { favoriteSkills: ["a"] })).code).toBe(200);
    expect(JSON.parse(readFileSync(SETTINGS_FILE, "utf-8"))).toMatchObject({ apiKey: "sk-ant-stored", favoriteSkills: ["a"] });
  });

  it("a dangling symlink reads as unreadable but may be saved through (nothing stored yet)", async () => {
    rmSync(SETTINGS_FILE);
    mkdirSync(join(tmpRoot, "synced"), { recursive: true });
    const target = join(tmpRoot, "synced", "agent-settings.json");
    rmSync(target, { force: true });
    symlinkSync(target, SETTINGS_FILE);
    expect((await call("get", "/", undefined)).body.settingsFile).toMatchObject({ state: "unreadable", danglingLink: true });
    // The first save creates the file the link points at.
    expect((await call("put", "/favorites", { favoriteSkills: ["a"] })).code).toBe(200);
    expect(JSON.parse(readFileSync(target, "utf-8"))).toMatchObject({ favoriteSkills: ["a"] });
    expect((await call("get", "/", undefined)).body.settingsFile).toEqual({ state: "ok" });
    rmSync(SETTINGS_FILE);
  });
});
