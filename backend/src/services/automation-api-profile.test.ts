/**
 * Every path that starts a session from a saved automation passes the
 * action's API profile on to the executor: a scheduled cron job, a manual
 * "run now", a trigger, and a debounced trigger batch. Real stores on a temp
 * data dir; node-cron and the agent executor are stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoredEvent } from "shared";
import { listenRaw, type RawServer } from "../routes/__fixtures__/raw-http.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-automation-profile-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const executeAgent = vi.hoisted(() => vi.fn(async (_opts: Record<string, unknown>) => ({ chatId: "chat-1" })));
vi.mock("./agent-executor.js", () => ({ executeAgent }));
vi.mock("./reasoning-capabilities.js", () => ({ assertReasoningEffort: vi.fn(async () => {}), assertStoredReasoningEffort: vi.fn(async () => {}) }));
/** The callbacks node-cron was handed, by schedule. */
const scheduled = vi.hoisted(() => [] as Array<() => unknown>);
vi.mock("node-cron", () => ({
  default: {
    validate: () => true,
    setLogger: () => {},
    // cronScheduleProblem's never-fires probe: a task that always has a next run.
    createTask: () => ({ getNextRuns: () => [new Date()], destroy: () => {} }),
    schedule: (_expr: string, fn: () => unknown) => {
      scheduled.push(fn);
      return { destroy: () => {} };
    },
  },
}));

const { createAgent } = await import("./agent-file-service.js");
const { createCronJob } = await import("./agent-cron-jobs.js");
const { createTrigger } = await import("./agent-triggers.js");
const { scheduleJob } = await import("./cron-scheduler.js");
const { dispatchEvent } = await import("./trigger-dispatcher.js");
const { shutdownDebounce } = await import("./trigger-debounce.js");
const { createApiProfile } = await import("./api-profiles.js");
const { agentCronJobsRouter } = await import("../routes/agent-cron-jobs.js");

let server: RawServer;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/agents/:alias/cron-jobs", agentCronJobsRouter);
  server = await listenRaw(app);
});
afterAll(async () => {
  await server.close();
  rmSync(DATA, { recursive: true, force: true });
});
beforeEach(() => executeAgent.mockClear());

createAgent({ name: "Auto", alias: "auto", description: "d", createdAt: 0 });
const hipaa = createApiProfile("claude-code", { name: "Automation HIPAA" });
const action = { type: "start_session" as const, prompt: "p", apiProfile: hipaa.id };

const event = (id: string): StoredEvent => ({ id, source: "github", eventType: "push", data: {}, receivedAt: Date.now() }) as unknown as StoredEvent;

describe("an automation's API profile reaches the session", () => {
  it("a scheduled cron job", async () => {
    const job = createCronJob("auto", { name: "c", schedule: "* * * * *", type: "recurring", status: "active", description: "", action });
    scheduled.length = 0;
    scheduleJob("auto", job);
    await scheduled[0]();
    expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ triggeredBy: "cron", apiProfile: hipaa.id }));
  });

  it("a cron job run by hand", async () => {
    const job = createCronJob("auto", { name: "manual", schedule: "0 0 1 1 *", type: "recurring", status: "paused", description: "", action });
    const res = await fetch(`${server.origin}/api/agents/auto/cron-jobs/${job.id}/run`, { method: "POST" });
    expect(res.status).toBeLessThan(300);
    await vi.waitFor(() => expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ apiProfile: hipaa.id })));
  });

  it("a trigger, and a debounced trigger's batch", async () => {
    createTrigger("auto", { name: "now", description: "", status: "active", filter: { source: "github" }, action, triggerCount: 0 });
    dispatchEvent(event("e1"));
    await vi.waitFor(() => expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ triggeredBy: "trigger", apiProfile: hipaa.id })));

    executeAgent.mockClear();
    createTrigger("auto", {
      name: "batched",
      description: "",
      status: "active",
      filter: { source: "gitlab" },
      action,
      triggerCount: 0,
      debounce: { enabled: true, windowMs: 60_000 },
    });
    dispatchEvent({ ...event("e2"), source: "gitlab" } as StoredEvent);
    shutdownDebounce(); // flushes the pending batch now
    await vi.waitFor(() =>
      expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ debounced: true }), apiProfile: hipaa.id })),
    );
  });
});
