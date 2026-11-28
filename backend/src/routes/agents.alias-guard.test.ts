/**
 * Every `/api/agents/:alias` route — top-level ones and export included, not
 * only the sub-routers behind `requireAgent` — refuses an alias that would
 * resolve outside the agents or workspaces directory, and a symlinked agent or
 * workspace directory. A refused request leaves the whole data dir exactly as
 * it was.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-alias-guard-"));
const dataDir = join(tmpRoot, "data");
process.env.CALLBOARD_DATA_DIR = dataDir;
delete process.env.CALLBOARD_WORKSPACES_DIR;

const cancelAllJobsForAgent = vi.hoisted(() => vi.fn());
vi.mock("../services/cron-scheduler.js", () => ({ cancelAllJobsForAgent, scheduleJob: () => {} }));

const { agentsRouter } = await import("./agents.js");
const { createAgent } = await import("../services/agent-file-service.js");

const agentsDir = join(dataDir, "agents");
const workspacesDir = join(dataDir, "agent-workspaces");

/** A directory outside the agents dir that looks like an agent. */
function plantOutside(dir: string, alias: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent.json"), JSON.stringify({ name: "Outside", alias, description: "outside", createdAt: 0 }));
  writeFileSync(join(dir, "marker.txt"), "keep me");
}

/** Every path under `root` (symlinks not followed) with file contents. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      const rel = p.slice(root.length);
      if (entry.isSymbolicLink()) out[rel] = "<symlink>";
      else if (entry.isDirectory()) {
        out[rel] = "<dir>";
        walk(p);
      } else out[rel] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  mkdirSync(workspacesDir, { recursive: true });
  // Targets for `../x` (relative to agents/ or agent-workspaces/) and `../../x`.
  plantOutside(join(dataDir, "x"), "x");
  plantOutside(join(tmpRoot, "x"), "x");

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
  cancelAllJobsForAgent.mockClear();
});

const ROUTES: Array<[method: string, suffix: string, body?: unknown]> = [
  ["GET", ""],
  ["PUT", "", { name: "Renamed" }],
  ["PATCH", "/toggle", { enabled: true }],
  ["DELETE", ""],
  ["GET", "/identity-prompt"],
  ["GET", "/system-message-preview"],
  ["GET", "/export"],
];

function call(method: string, alias: string, suffix: string, body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/agents/${alias}${suffix}`, {
    method,
    ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
}

const TRAVERSALS = ["..%2F..%2Fx", "..%2Fx", "%2E%2E%2Fx", "a%2F..%2F..%2Fx"];

describe("traversal aliases", () => {
  const cases = TRAVERSALS.flatMap((alias) => ROUTES.map(([method, suffix, body]) => ({ alias, method, suffix, body })));

  it.each(cases)("$method /:alias$suffix with $alias is a 400 and changes nothing", async ({ alias, method, suffix, body }) => {
    const before = snapshot(tmpRoot);
    const res = await call(method, alias, suffix, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid agent alias" });
    expect(snapshot(tmpRoot)).toEqual(before);
    expect(cancelAllJobsForAgent).not.toHaveBeenCalled();
  });
});

describe("symlinked agent directories", () => {
  const outsideAgent = join(tmpRoot, "outside-agent");
  const outsideWorkspace = join(tmpRoot, "outside-workspace");

  beforeAll(() => {
    // agents/linked -> a directory outside that holds a matching agent.json
    plantOutside(outsideAgent, "linked");
    symlinkSync(outsideAgent, join(agentsDir, "linked"));
    // a real agent whose workspace dir is a symlink to outside
    createAgent({ name: "WS", alias: "ws-linked", description: "fixture", createdAt: 0 });
    plantOutside(outsideWorkspace, "ws-linked");
    symlinkSync(outsideWorkspace, join(workspacesDir, "ws-linked"));
  });

  it.each(ROUTES)("%s /:alias%s on a symlinked agent dir is refused and the target untouched", async (method, suffix, body) => {
    const before = snapshot(tmpRoot);
    const res = await call(method, "linked", suffix, body);
    expect([400, 404]).toContain(res.status);
    expect(snapshot(tmpRoot)).toEqual(before);
    expect(cancelAllJobsForAgent).not.toHaveBeenCalled();
  });

  it("DELETE on a symlinked agent dir is a 400", async () => {
    const res = await call("DELETE", "linked", "");
    expect(res.status).toBe(400);
    expect(lstatSync(join(agentsDir, "linked")).isSymbolicLink()).toBe(true);
  });

  it.each(ROUTES)("%s /:alias%s on a symlinked workspace dir is refused and nothing is written", async (method, suffix, body) => {
    const before = snapshot(tmpRoot);
    const res = await call(method, "ws-linked", suffix, body);
    expect(res.status).toBe(400);
    expect(snapshot(tmpRoot)).toEqual(before);
    expect(cancelAllJobsForAgent).not.toHaveBeenCalled();
  });

  it("GET / still lists the other agents when one workspace is refused", async () => {
    createAgent({ name: "Fine", alias: "fine-agent", description: "fixture", createdAt: 1 });
    const res = await fetch(`${baseUrl}/api/agents`);
    expect(res.status).toBe(200);
    const { agents } = (await res.json()) as { agents: Array<{ alias: string }> };
    const aliases = agents.map((a) => a.alias);
    expect(aliases).toContain("fine-agent");
    expect(aliases).not.toContain("ws-linked");
    expect(aliases).not.toContain("linked");
  });
});

describe("mismatched agent.json alias", () => {
  it("an agent dir whose agent.json names another alias is not found", async () => {
    mkdirSync(join(agentsDir, "forged"), { recursive: true });
    writeFileSync(join(agentsDir, "forged", "agent.json"), JSON.stringify({ name: "F", alias: "fine-agent", description: "d", createdAt: 0 }));
    const before = snapshot(tmpRoot);
    const res = await call("PATCH", "forged", "/toggle", { enabled: true });
    expect(res.status).toBe(404);
    expect(snapshot(tmpRoot)).toEqual(before);
  });
});

describe("valid delete", () => {
  it("removes both the agent dir and the workspace dir", async () => {
    createAgent({ name: "Doomed", alias: "doomed", description: "fixture", createdAt: 0 });
    mkdirSync(join(workspacesDir, "doomed"), { recursive: true });
    writeFileSync(join(workspacesDir, "doomed", "SOUL.md"), "x");
    const res = await call("DELETE", "doomed", "");
    expect(res.status).toBe(200);
    expect(existsSync(join(agentsDir, "doomed"))).toBe(false);
    expect(existsSync(join(workspacesDir, "doomed"))).toBe(false);
    expect(cancelAllJobsForAgent).toHaveBeenCalledWith("doomed");
  });

  it("an unknown agent is a 404 and cancels nothing", async () => {
    const res = await call("DELETE", "no-such-agent", "");
    expect(res.status).toBe(404);
    expect(cancelAllJobsForAgent).not.toHaveBeenCalled();
  });
});

describe("POST / (create)", () => {
  it("with a symlink already at the workspace path is a 400 and leaves no half-made agent", async () => {
    const outsideWs = join(tmpRoot, "outside-create");
    mkdirSync(outsideWs, { recursive: true });
    symlinkSync(outsideWs, join(workspacesDir, "pre-linked"));
    const before = snapshot(tmpRoot);
    const res = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Pre", alias: "pre-linked", description: "d" }),
    });
    expect(res.status).toBe(400);
    expect(snapshot(tmpRoot)).toEqual(before);
    expect(existsSync(join(agentsDir, "pre-linked"))).toBe(false);
  });

  it("creates config, scaffolded workspace and default cron jobs", async () => {
    const res = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "New", alias: "brand-new", description: "d" }),
    });
    expect(res.status).toBe(201);
    expect(existsSync(join(agentsDir, "brand-new", "agent.json"))).toBe(true);
    expect(existsSync(join(agentsDir, "brand-new", "cron-jobs.json"))).toBe(true);
    expect(readdirSync(join(workspacesDir, "brand-new")).length).toBeGreaterThan(0);
  });
});
