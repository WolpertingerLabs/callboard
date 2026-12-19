/**
 * A job step whose session the previous daemon left mid-run is harvested at
 * boot — but never before the sweep has stopped that daemon's CLI for it
 * (interrupted-runs.ts): an orphan still writing its last words must not be
 * read as the step's output.
 *
 * Same harness as job-runner.execution-key.test.ts: fake claude.ts deps, and a
 * fresh module graph over the same data dir to simulate the reboot.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobStepResult } from "shared";

import type * as JobStoreModule from "./job-store.js";
import type * as JobRunnerModule from "./job-runner.js";
import type * as StateModule from "./interrupted-runs-state.js";

let store: typeof JobStoreModule;
let runner: typeof JobRunnerModule;
let state: typeof StateModule;
let activeSessions: Set<string>;
let chatCounter = 0;

/**
 * complete_job_step from the step session that is live right now: it reports
 * with the execution key its jobContext carries, which is the one on the
 * record it was spawned for.
 */
function reportAsLiveSession(runId: string, stepId: string, result: JobStepResult, branchId?: string): boolean {
  const active = store.getRun(runId)?.activeStep;
  const executionKey = branchId ? active?.parallel?.branches[branchId]?.executionKey : active?.executionKey;
  return store.recordStepResult(runId, stepId, result, { ...(branchId && { branchId }), executionKey });
}

async function load(dir: string, beforeInit?: () => void): Promise<void> {
  process.env.CALLBOARD_DATA_DIR = dir;
  vi.resetModules();
  store = await import("./job-store.js");
  state = await import("./interrupted-runs-state.js");
  runner = await import("./job-runner.js");
  activeSessions = new Set();
  runner.setJobRunnerDeps({
    sendMessage: async () => {
      const chatId = `chat-${++chatCounter}`;
      activeSessions.add(chatId);
      const emitter = new EventEmitter();
      setImmediate(() => emitter.emit("event", { type: "chat_created", chatId }));
      return emitter;
    },
    stopSession: (chatId: string) => activeSessions.delete(chatId),
    getActiveSession: (chatId: string) => (activeSessions.has(chatId) ? {} : undefined),
  });
  beforeInit?.();
  runner.initJobRunner();
}

async function flush(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs && !predicate()) await new Promise((r) => setTimeout(r, 5));
  if (!predicate()) throw new Error("flush(): condition not met within timeout");
}

let dir: string;
afterEach(() => {
  runner?.shutdownJobRunner?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("restart harvest of a step session", () => {
  it("waits for the previous daemon's CLI to be stopped before harvesting", async () => {
    dir = mkdtempSync(join(tmpdir(), "callboard-job-orphan-wait-"));
    await load(dir);
    const job = store.createJob({ name: "one-step", steps: [{ id: "work", type: "agent", prompt: "Do it", outputs: ["result"] }] } as never);
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => !!store.getRun(runId)?.activeStep?.chatId);
    const chatId = store.getRun(runId)!.activeStep!.chatId!;
    // Its result is on disk; the daemon dies before seeing the session end.
    reportAsLiveSession(runId, "work", { status: "success", outputs: { result: "done" } } as never);
    runner.shutdownJobRunner?.();

    let release!: () => void;
    await load(dir, () => {
      state.orphanKillPromises.set(chatId, new Promise<void>((r) => (release = r)));
    });
    // Harvest is held while the kill is pending.
    await new Promise((r) => setTimeout(r, 100));
    expect(store.getRun(runId)!.status).toBe("running");

    release();
    await flush(() => store.getRun(runId)!.status !== "running");
    expect(store.getRun(runId)!.status).toBe("succeeded");
  });
});
