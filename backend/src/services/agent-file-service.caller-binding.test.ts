/**
 * An agent's caller binding comes only from the operator's sealed grant store
 * (caller-grants.ts), never from its `agent.json`: a session that can write
 * that file cannot give an agent a caller. The binding is made through the
 * real `PUT /api/agents/:alias` route.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-agent-json-binding-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
delete process.env.CALLBOARD_WORKSPACES_DIR;

vi.mock("./cron-scheduler.js", () => ({ cancelAllJobsForAgent: () => {}, scheduleJob: () => {} }));

const { agentsRouter } = await import("../routes/agents.js");
const { createAgent, getAgent, deleteAgent } = await import("./agent-file-service.js");
const { resolveAgentKeyAlias } = await import("./agent-settings.js");
const { DEFAULT_MCP_LOCAL_DIR } = await import("../utils/paths.js");

function enroll(alias: string): void {
  const dir = join(DEFAULT_MCP_LOCAL_DIR, "keys", "callers", alias);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "signing.pub.pem"), "x");
  writeFileSync(join(dir, "exchange.pub.pem"), "x");
}

const agentJson = (alias: string) => join(tmpRoot, "agents", alias, "agent.json");
function editAgentJson(alias: string, fields: Record<string, unknown>): void {
  writeFileSync(agentJson(alias), JSON.stringify({ ...JSON.parse(readFileSync(agentJson(alias), "utf8")), ...fields }));
}
const bound = (alias: string) => {
  const agent = getAgent(alias);
  return agent && resolveAgentKeyAlias(agent).mcpKeyAlias;
};

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  enroll("ordinary");
  enroll("privileged");
  const app = express();
  app.use(express.json());
  app.use("/api/agents", agentsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  createAgent({ name: "Bound", alias: "bound", description: "d", createdAt: 0 });
  createAgent({ name: "Unbound", alias: "unbound", description: "d", createdAt: 0 });
  const res = await fetch(`${baseUrl}/api/agents/bound`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mcpKeyAlias: "ordinary" }),
  });
  expect(res.status).toBe(200);
});

afterAll(() => {
  server?.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("agent.json carries no caller binding", () => {
  it("the operator's binding is not written into agent.json", () => {
    const raw = JSON.parse(readFileSync(agentJson("bound"), "utf8"));
    for (const key of ["mcpKeyAlias", "mcpKeyAliasLocal", "mcpKeyAliasRemote"]) expect(raw).not.toHaveProperty(key);
    expect(bound("bound")).toBe("ordinary");
  });

  it("a binding written into agent.json is ignored", () => {
    editAgentJson("unbound", { mcpKeyAliasLocal: "privileged", mcpKeyAlias: "privileged" });
    editAgentJson("bound", { mcpKeyAliasLocal: "privileged", mcpKeyAliasRemote: "privileged" });
    expect(bound("unbound")).toBeUndefined();
    expect(bound("bound")).toBe("ordinary");
    expect(getAgent("unbound")).not.toHaveProperty("mcpKeyAliasLocal");
  });

  it("a hand-edited grant store leaves every agent unbound", () => {
    const file = join(tmpRoot, "operator", "caller-grants.json");
    const sealed = JSON.parse(readFileSync(file, "utf8"));
    sealed.grants.unbound = { local: "privileged", grantedAt: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(sealed));
    expect(bound("unbound")).toBeUndefined();
    expect(bound("bound")).toBeUndefined();
  });

  it("an agent deleted and re-created under the same alias starts unbound", async () => {
    const res = await fetch(`${baseUrl}/api/agents/bound`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mcpKeyAlias: "ordinary" }),
    });
    expect(res.status).toBe(200);
    expect(bound("bound")).toBe("ordinary");
    deleteAgent("bound");
    createAgent({ name: "Bound", alias: "bound", description: "d", createdAt: 0 });
    expect(bound("bound")).toBeUndefined();
  });
});
