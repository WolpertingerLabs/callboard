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
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import { Writable } from "node:stream";
import winston from "winston";
import getLogger from "../utils/logger.js";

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

  describe("a dangling settings symlink (e.g. into a volume that is not mounted)", () => {
    const target = join(tmpRoot, "synced", "agent-settings.json");
    beforeEach(() => {
      rmSync(SETTINGS_FILE, { force: true });
      mkdirSync(join(tmpRoot, "synced"), { recursive: true });
      rmSync(target, { force: true });
      symlinkSync(target, SETTINGS_FILE);
    });

    it("reads as unreadable", async () => {
      expect((await call("get", "/", undefined)).body.settingsFile).toMatchObject({ state: "unreadable", danglingLink: true });
    });

    // An incidental write must not flip the file to readable (and chats back
    // onto whatever it contains) while the real file is out of reach.
    it.each(WRITES.filter(([, path]) => path !== "/"))("%s %s refuses and creates nothing", async (method, path, body) => {
      const res = await call(method, path, body);
      expect(res.code).toBe(503);
      expect(res.body.code).toBe("SETTINGS_UNREADABLE");
      expect(existsSync(target)).toBe(false);
    });

    it.each(WRITES.filter(([, path]) => path === "/favorites"))("%s %s refuses past the route check too", async (method, path, body) => {
      expect((await call(method, path, body, { onlyLast: true })).code).toBe(503);
      expect(existsSync(target)).toBe(false);
    });

    it("the store's default writes and the model-alias MCP tool refuse and create nothing", async () => {
      expect(() => updateAgentSettings({ apiKey: "sk-ant-new" })).toThrow(SettingsUnreadableError);
      expect(() => setDefaultCaller(null)).toThrow(SettingsUnreadableError);
      const tool = buildModelAliasTools().find((t) => t.name === "set_model_alias")!;
      const result = (await (tool.handler as (a: unknown) => Promise<unknown>)({ name: "fast", codex: "gpt-5.5" })) as { content: { text: string }[] };
      expect(JSON.parse(result.content[0].text).error).toMatch(/could not be read.*nothing was saved/);
      expect(existsSync(target)).toBe(false);
    });

    it("the deliberate save (PUT /) creates the link's target, and the file reads ok after", async () => {
      expect((await call("put", "/", { model: "claude-opus-4-8" })).code).toBe(200);
      expect(JSON.parse(readFileSync(target, "utf-8"))).toMatchObject({ model: "claude-opus-4-8" });
      expect((await call("get", "/", undefined)).body.settingsFile).toEqual({ state: "ok" });
    });

    afterEach(() => rmSync(SETTINGS_FILE, { force: true }));
  });
});

describe("the read error never carries file contents", () => {
  // V8 quotes ~10 characters before a bad token, and the token itself: a key
  // followed by a broken token, or an unquoted key, would surface in the error.
  const SECRET = "sk-ant-SECRETabcdefghij0123456789";
  // Every 4-character slice of the secret, so a partial echo is caught too.
  const fragments = Array.from({ length: SECRET.length - 3 }, (_, i) => SECRET.slice(i, i + 4));
  const leaks = (text: string) => fragments.filter((f) => text.includes(f));

  it.each([
    ["a key followed by a broken token", `{"apiKey":"${SECRET}","x":}`],
    ["an unquoted key", `{"apiKey": ${SECRET}}`],
    ["a key then trailing garbage", `{"apiKey":"${SECRET}"}${SECRET}`],
    ["a truncated key", `{"apiKey":"${SECRET}`],
    ["a control character after a key", `{"apiKey":"${SECRET}\u0001"}`],
  ])("%s: GET, every 503, the MCP tool and the log stay clean", async (_label, contents) => {
    writeFileSync(SETTINGS_FILE, contents);
    const logged: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, done) {
        logged.push(String(chunk));
        done();
      },
    });
    const transport = new winston.transports.Stream({ stream: sink });
    getLogger().add(transport);
    try {
      const outputs: string[] = [];
      const get = await call("get", "/", undefined);
      expect(get.body.settingsFile.state).toBe("unreadable");
      expect(get.body.settingsFile.error).toMatch(/^Invalid JSON/);
      outputs.push(JSON.stringify(get.body));
      for (const [method, path, body] of WRITES) outputs.push(JSON.stringify((await call(method, path, body)).body));
      for (const [method, path, body] of WRITES.filter(([, p]) => p !== "/default-caller")) {
        outputs.push(JSON.stringify((await call(method, path, body, { onlyLast: true })).body));
      }
      const tool = buildModelAliasTools().find((t) => t.name === "set_model_alias")!;
      outputs.push(JSON.stringify(await (tool.handler as (a: unknown) => Promise<unknown>)({ name: "fast", codex: "gpt-5.5" })));
      try {
        updateAgentSettings({ model: "x" });
      } catch (err) {
        outputs.push((err as Error).message);
      }
      expect(outputs.join("\n")).toMatch(/could not be read/);
      expect(logged.join("")).toMatch(/Failed to load agent settings: Invalid JSON/);
      expect(leaks(outputs.join("\n"))).toEqual([]);
      expect(leaks(logged.join(""))).toEqual([]);
    } finally {
      getLogger().remove(transport);
    }
  });
});
