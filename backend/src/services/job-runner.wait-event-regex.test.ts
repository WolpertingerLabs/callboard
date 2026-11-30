/**
 * Job wait_event filters get the same regex protection as agent triggers:
 * refused at save time when unsafe, never run when a definition saved before
 * that check is spawned, and a listener whose pattern keeps timing out ends
 * its run with the reason instead of leaving it waiting forever.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as JobStoreModule from "./job-store.js";
import type * as JobRunnerModule from "./job-runner.js";
import type * as DispatcherModule from "./trigger-dispatcher.js";

let store: typeof JobStoreModule;
let runner: typeof JobRunnerModule;
let dispatcher: typeof DispatcherModule;
let dir: string;

async function load(reuse?: string): Promise<void> {
  runner?.shutdownJobRunner?.();
  dir = reuse ?? mkdtempSync(join(tmpdir(), "callboard-wait-event-regex-"));
  process.env.CALLBOARD_DATA_DIR = dir;
  vi.resetModules();
  store = await import("./job-store.js");
  runner = await import("./job-runner.js");
  dispatcher = await import("./trigger-dispatcher.js");
  runner.setJobRunnerDeps({
    sendMessage: async () => new EventEmitter(),
    stopSession: () => false,
    getActiveSession: () => undefined,
  });
  runner.initJobRunner();
}

afterEach(() => {
  runner?.shutdownJobRunner?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const waitJob = (value: string) =>
  ({
    name: "waiter",
    steps: [{ id: "wait", type: "wait_event", filter: { source: "hook", conditions: [{ field: "body", operator: "matches", value }] }, timeoutMinutes: 60 }],
  }) as never;

let eventId = 0;
const event = (body: string) => ({ id: ++eventId, source: "hook", eventType: "msg", receivedAt: new Date().toISOString(), data: { body } }) as never;

describe("wait_event regex filters", () => {
  it("refuses an unsafe pattern on create, update and import", async () => {
    await load();
    expect(() => store.createJob(waitJob("^(a+)+$"))).toThrow(/nested quantifiers/);
    const ok = store.createJob(waitJob("^done$"));
    expect(() => store.updateJob(ok.id, waitJob("(a)\\1"))).toThrow(/backreference/);
    expect(() => store.importJobDefinition({ ...(waitJob("(x|xy)+z") as object), id: "imported" })).toThrow(/alternatives/);
  });

  it("matches a safe pattern and moves the run on", async () => {
    await load();
    const job = store.createJob(waitJob("^done$"));
    const { runId } = runner.spawnJobRun(job.id, {});
    expect(store.getRun(runId)!.status).toBe("waiting_event");
    dispatcher.dispatchEvent(event("done"));
    expect(store.getRun(runId)!.status).not.toBe("waiting_event");
  });

  it("a definition saved before the check cannot be spawned", async () => {
    await load();
    const job = store.createJob(waitJob("^done$"));
    // Simulate a definition written before wait_event filters were validated.
    const path = join(dir, "jobs", "definitions", `${job.id}.json`);
    writeFileSync(path, readFileSync(path, "utf8").replace("^done$", "^(a+)+$"));
    expect(() => runner.spawnJobRun(job.id, {})).toThrow(/nested quantifiers/);
  });

  it("a run frozen before the check, resumed after a restart, fails with the reason instead of listening", async () => {
    await load();
    const job = store.createJob(waitJob("^done$"));
    const { runId } = runner.spawnJobRun(job.id, {});
    expect(store.getRun(runId)!.status).toBe("waiting_event");
    // Its frozen definition carries a pattern the check now refuses.
    const path = join(dir, "jobs", "runs", `${runId}.json`);
    writeFileSync(path, readFileSync(path, "utf8").replace("^done$", "^(a+)+$"));

    await load(dir); // restart over the same data dir
    const run = store.getRun(runId)!;
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/unusable filter.*nested quantifiers/);
  });

  it(`a listener whose pattern times out ${3} times stops listening and fails its run with the reason`, async () => {
    await load();
    // Passes the static check, but backtracks for minutes on this input.
    const job = store.createJob(waitJob("^a*a*a*a*b"));
    const { runId } = runner.spawnJobRun(job.id, {});
    const slow = "a".repeat(3000);
    for (let i = 1; i < dispatcher.TRIGGER_TIMEOUT_LIMIT; i++) {
      dispatcher.dispatchEvent(event(slow));
      expect(store.getRun(runId)!.status).toBe("waiting_event");
    }
    dispatcher.dispatchEvent(event(slow));
    const run = store.getRun(runId)!;
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/stopped listening: .*timed out on 3 events/);
    expect(run.history.at(-1)).toMatchObject({ stepId: "wait", result: "failed" });

    // Nothing is left listening: later events cost no regex time.
    const started = performance.now();
    dispatcher.dispatchEvent(event(slow));
    expect(performance.now() - started).toBeLessThan(20);
  });
});
