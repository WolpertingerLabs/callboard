/**
 * `PUT /api/agents/:alias` (the agent's Overview page) is the one writer of the
 * agent ↔ drawlatch caller binding. It binds only a caller enrolled in the
 * active mode, clears on `""`, and accepts the agent's current binding
 * unchanged, so saving other fields still works after that caller's keys go.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-put-caller-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
delete process.env.CALLBOARD_WORKSPACES_DIR;

vi.mock("../services/cron-scheduler.js", () => ({ cancelAllJobsForAgent: () => {}, scheduleJob: () => {} }));

const { agentsRouter } = await import("./agents.js");
const { createAgent, getAgent } = await import("../services/agent-file-service.js");
const { DEFAULT_MCP_LOCAL_DIR } = await import("../utils/paths.js");

function enroll(alias: string): void {
  const dir = join(DEFAULT_MCP_LOCAL_DIR, "keys", "callers", alias);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "signing.pub.pem"), "x");
  writeFileSync(join(dir, "exchange.pub.pem"), "x");
}

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  enroll("enrolled");
  // keys directory exists but is incomplete: not an enrolled caller
  mkdirSync(join(DEFAULT_MCP_LOCAL_DIR, "keys", "callers", "half"), { recursive: true });
  writeFileSync(join(DEFAULT_MCP_LOCAL_DIR, "keys", "callers", "half", "signing.pub.pem"), "x");
  const app = express();
  app.use(express.json());
  app.use("/api/agents", agentsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  createAgent({ name: "Bot", alias: "bot", description: "d", createdAt: 0 });
  // bound to a caller whose keys have since been removed
  createAgent({ name: "Stale", alias: "stale", description: "d", createdAt: 0, mcpKeyAliasLocal: "gone" });
});

async function put(
  alias: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: { error?: string; agent?: { mcpKeyAlias?: string; name?: string } } }> {
  const res = await fetch(`${baseUrl}/api/agents/${alias}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

describe("PUT /api/agents/:alias caller binding", () => {
  it.each(["not-enrolled", "half"])("refuses a caller that isn't enrolled (%s) and stores nothing", async (caller) => {
    const res = await put("bot", { mcpKeyAlias: caller, name: "Renamed" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No enrolled caller/);
    expect(getAgent("bot")).toEqual({ name: "Bot", alias: "bot", description: "d", createdAt: 0 });
  });

  it("refuses a non-string value", async () => {
    const res = await put("bot", { mcpKeyAlias: 42 });
    expect(res.status).toBe(400);
    expect(getAgent("bot")?.mcpKeyAliasLocal).toBeUndefined();
  });

  it("binds an enrolled caller", async () => {
    const res = await put("bot", { mcpKeyAlias: "enrolled" });
    expect(res.status).toBe(200);
    expect(res.body.agent?.mcpKeyAlias).toBe("enrolled");
    expect(getAgent("bot")?.mcpKeyAliasLocal).toBe("enrolled");
  });

  it('clears with ""', async () => {
    const res = await put("stale", { mcpKeyAlias: "" });
    expect(res.status).toBe(200);
    expect(getAgent("stale")?.mcpKeyAliasLocal).toBeUndefined();
  });

  it("accepts the current, now stale, binding unchanged so other fields still save", async () => {
    const res = await put("stale", { mcpKeyAlias: "gone", name: "Stale 2" });
    expect(res.status).toBe(200);
    const agent = getAgent("stale")!;
    expect(agent.name).toBe("Stale 2");
    expect(agent.mcpKeyAliasLocal).toBe("gone");
  });

  it("leaves the binding alone when mcpKeyAlias is omitted", async () => {
    await put("bot", { mcpKeyAlias: "enrolled" });
    const res = await put("bot", { name: "Bot 2" });
    expect(res.status).toBe(200);
    expect(getAgent("bot")?.mcpKeyAliasLocal).toBe("enrolled");
  });
});
