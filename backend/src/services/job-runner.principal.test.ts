/**
 * A job written by an agent (or by a chat pinned to an agent's drawlatch
 * caller) runs only as that agent or with no agent, and a no-agent step gets
 * that principal's caller (none, for an agent) — never another agent's
 * identity and never the default caller. Operator jobs are unchanged.
 *
 * Checked at create/update (job-store `principalViolations`) and again when a
 * step session spawns (a sub-job inherits its parent run's principal).
 * Same harness as job-runner.folder.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as JobStoreModule from "./job-store.js";
import type * as JobRunnerModule from "./job-runner.js";

let dataDir: string;
let store: typeof JobStoreModule;
let runner: typeof JobRunnerModule;
let sent: Array<Record<string, unknown>>;
let chatCounter: number;

async function load(dir: string): Promise<void> {
  process.env.CALLBOARD_DATA_DIR = dir;
  vi.resetModules();
  store = await import("./job-store.js");
  runner = await import("./job-runner.js");
  const { createAgent } = await import("./agent-file-service.js");
  createAgent({ name: "Writer", alias: "writer", description: "d", createdAt: 0 });
  createAgent({ name: "Other", alias: "other", description: "d", createdAt: 0 });

  sent = [];
  chatCounter = 0;
  runner.setJobRunnerDeps({
    sendMessage: async (params) => {
      sent.push(params as never);
      const chatId = `chat-${++chatCounter}`;
      const emitter = new EventEmitter();
      setImmediate(() => emitter.emit("event", { type: "chat_created", chatId }));
      return emitter;
    },
    stopSession: () => true,
    getActiveSession: () => undefined,
  });
  runner.initJobRunner();
}

async function flush(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!predicate()) throw new Error("flush(): condition not met within timeout");
}

const step = (extra: Record<string, unknown> = {}) => ({ id: "work", type: "agent", prompt: "Do it", folder: dataDir, ...extra });

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "callboard-runner-principal-"));
  await load(dataDir);
});

afterEach(() => {
  runner.shutdownJobRunner();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("job principal at create/update", () => {
  it.each([
    ["a step", { steps: [step({ agentAlias: "other" })] }],
    ["defaults", { defaults: { agentAlias: "other" }, steps: [step()] }],
    ["a parallel branch", { steps: [{ id: "par", type: "parallel", mode: "all", branches: [{ id: "b1", type: "agent", prompt: "x", agentAlias: "other" }] }] }],
  ])("refuses an agent-written job naming another agent in %s", (_where, def) => {
    expect(() => store.createJob({ name: "j", ...def } as never, { principal: { agentAlias: "writer" } })).toThrow(/may only run steps as that agent/);
  });

  it("refuses a pinned-chat job naming any agent", () => {
    expect(() => store.createJob({ name: "j", steps: [step({ agentAlias: "writer" })] } as never, { principal: { proxyCaller: "" } })).toThrow(
      /may not run steps as an agent/,
    );
  });

  it("accepts the writer's own agent or no agent, and stores the principal", () => {
    const job = store.createJob({ name: "j", steps: [step({ agentAlias: "writer" }), { ...step(), id: "w2" }] } as never, {
      principal: { agentAlias: "writer" },
    });
    expect(job.principal).toEqual({ agentAlias: "writer" });
  });

  it("an agent updating an operator job takes it over: the job is checked against, and stored with, the agent's principal", () => {
    store.createJob({ name: "op", steps: [step({ agentAlias: "other" })] } as never);
    expect(() => store.updateJob("op", { name: "op", steps: [step({ agentAlias: "other" })] } as never, { principal: { agentAlias: "writer" } })).toThrow(
      /may only run steps/,
    );
    const updated = store.updateJob("op", { name: "op", steps: [step()] } as never, { principal: { agentAlias: "writer" } });
    expect(updated.principal).toEqual({ agentAlias: "writer" });
  });

  it("an operator update clears the principal; an update without the option keeps it", () => {
    store.createJob({ name: "aj", steps: [step()] } as never, { principal: { agentAlias: "writer" } });
    expect(store.updateJob("aj", { name: "aj 2", steps: [step()] } as never).principal).toEqual({ agentAlias: "writer" });
    expect(store.updateJob("aj", { name: "aj 3", steps: [step({ agentAlias: "other" })] } as never, { principal: null }).principal).toBeUndefined();
  });

  it("an operator job may name any agent (unchanged)", () => {
    expect(store.createJob({ name: "free", steps: [step({ agentAlias: "other" })] } as never).principal).toBeUndefined();
  });

  it("the principal is never taken from the payload", () => {
    const job = store.createJob({ name: "forged", steps: [step({ agentAlias: "other" })], principal: { agentAlias: "other" } } as never);
    expect(job.principal).toBeUndefined();
  });
});

describe("job principal when a step session spawns", () => {
  it("an agent-written job's no-agent step gets no caller (never the default one)", async () => {
    const job = store.createJob({ name: "j", steps: [step()] } as never, { principal: { agentAlias: "writer" } });
    runner.spawnJobRun(job.id, {});
    await flush(() => sent.length > 0);
    expect(sent[0].agentAlias).toBeUndefined();
    expect(sent[0].proxyCaller).toBe("");
  });

  it("an agent-written job's step as that agent runs as the agent", async () => {
    const job = store.createJob({ name: "j", steps: [step({ agentAlias: "writer" })] } as never, { principal: { agentAlias: "writer" } });
    runner.spawnJobRun(job.id, {});
    await flush(() => sent.length > 0);
    expect(sent[0].agentAlias).toBe("writer");
    expect("proxyCaller" in sent[0]).toBe(false);
  });

  it("a pinned-chat job's no-agent step runs as the pinned caller", async () => {
    const job = store.createJob({ name: "j", steps: [step()] } as never, { principal: { proxyCaller: "agent-caller" } });
    runner.spawnJobRun(job.id, {});
    await flush(() => sent.length > 0);
    expect(sent[0].proxyCaller).toBe("agent-caller");
  });

  it("an operator job is unchanged: no pin, any agent", async () => {
    const job = store.createJob({ name: "j", steps: [step({ agentAlias: "other" })] } as never);
    runner.spawnJobRun(job.id, {});
    await flush(() => sent.length > 0);
    expect(sent[0].agentAlias).toBe("other");
    expect("proxyCaller" in sent[0]).toBe(false);
  });

  it("a sub-job inherits the parent's principal: an operator child naming another agent fails instead of running", async () => {
    store.createJob({ id: "child", name: "child", steps: [step({ agentAlias: "other" })] } as never);
    const parent = store.createJob({ name: "parent", steps: [{ id: "sub", type: "job", jobId: "child" }] } as never, { principal: { agentAlias: "writer" } });
    const run = runner.spawnJobRun(parent.id, {});
    await flush(() => ["failed", "succeeded", "cancelled"].includes(store.getRun(run.runId)?.status ?? ""));
    expect(store.getRun(run.runId)?.status).toBe("failed");
    expect(sent.some((s) => s.agentAlias === "other")).toBe(false);
  });
});
