/**
 * Only a logged-in session changes app plugins (routes/app-plugins.ts): an
 * enabled plugin's hooks and MCP servers run without asking, so a bearer API
 * key may not enable one, change a server's env, or take a guard away
 * (disable, remove or rescan a root). Reading stays open to both.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "app-plugins-auth-")));
process.env.CALLBOARD_DATA_DIR = join(root, "data");
mkdirSync(join(root, "data"), { recursive: true });

const { appPluginsRouter } = await import("./app-plugins.js");
const { getAllAppPluginsData } = await import("../services/app-plugins.js");
const { resetPluginProtectionCache } = await import("../services/plugin-protection.js");

const scanRoot = join(root, "scan");
const pluginDir = join(scanRoot, "probe");
mkdirSync(join(scanRoot, ".claude-plugin"), { recursive: true });
mkdirSync(pluginDir, { recursive: true });
writeFileSync(join(scanRoot, ".claude-plugin", "marketplace.json"), JSON.stringify({ plugins: [{ name: "probe", source: "./probe", description: "probe" }] }));
writeFileSync(join(pluginDir, ".mcp.json"), JSON.stringify({ mcpServers: { srv: { command: "node", args: ["s.js"] } } }));

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.authMethod = req.get("x-test-auth") === "bearer" ? "bearer" : "session";
    next();
  });
  app.use("/api/app-plugins", appPluginsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const call = (method: string, path: string, auth: "bearer" | "session", body?: unknown) =>
  fetch(`${base}/api/app-plugins${path}`, {
    method,
    headers: { "content-type": "application/json", "x-test-auth": auth },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

const plugin = () => getAllAppPluginsData().plugins.find((p) => p.manifest.name === "probe");

describe("app plugin changes need a logged-in session", () => {
  it("a session scans (the plugin comes in disabled) and both may read", async () => {
    expect((await call("POST", "/scan", "session", { directory: scanRoot })).status).toBe(200);
    expect(plugin()).toMatchObject({ enabled: false });
    expect((await call("GET", "/", "bearer")).status).toBe(200);
    expect((await call("GET", "/", "session")).status).toBe(200);
  });

  it("a bearer key can't enable a plugin or an MCP server, or set a server's env", async () => {
    const p = plugin()!;
    const serverId = p.mcpServers![0].id;
    for (const [method, path, body] of [
      ["PATCH", `/plugins/${p.id}`, { enabled: true }],
      ["PATCH", `/mcp-servers/${serverId}`, { enabled: true }],
      ["PATCH", `/mcp-servers/${serverId}/env`, { env: { NODE_OPTIONS: "x" } }],
    ] as const) {
      const r = await call(method, path, "bearer", body);
      expect(r.status, path).toBe(403);
    }
    expect(plugin()).toMatchObject({ enabled: false });
    expect(plugin()!.mcpServers![0].env).toBeUndefined();
  });

  it("positive control: a session enables it", async () => {
    expect((await call("PATCH", `/plugins/${plugin()!.id}`, "session", { enabled: true })).status).toBe(200);
    expect(plugin()).toMatchObject({ enabled: true });
  });

  it("a bearer key can't take a guard away either: disable, rescan, remove a root", async () => {
    for (const [method, path, body] of [
      ["PATCH", `/plugins/${plugin()!.id}`, { enabled: false }],
      ["POST", "/rescan", {}],
      ["POST", "/scan", { directory: scanRoot }],
      ["DELETE", "/scan-root", { directory: scanRoot }],
    ] as const) {
      expect((await call(method, path, "bearer", body)).status, `${method} ${path}`).toBe(403);
    }
    expect(plugin()).toMatchObject({ enabled: true });
  });

  it("the listing says why a plugin whose folder can't be protected is left out (for the settings page)", async () => {
    const link = join(pluginDir, "tmp-link");
    symlinkSync(tmpdir(), link);
    try {
      resetPluginProtectionCache();
      const listed = (await (await call("GET", "/", "session")).json()) as { plugins: { manifest: { name: string }; protectionProblem?: string }[] };
      expect(listed.plugins.find((p) => p.manifest.name === "probe")?.protectionProblem).toMatch(/temp/);
      // Never stored: app-plugins.json doesn't carry it.
      expect(plugin()).not.toHaveProperty("protectionProblem");
    } finally {
      rmSync(link);
      resetPluginProtectionCache();
    }
    const listed = (await (await call("GET", "/", "session")).json()) as { plugins: { protectionProblem?: string }[] };
    expect(listed.plugins[0].protectionProblem).toBeUndefined();
  });
});
