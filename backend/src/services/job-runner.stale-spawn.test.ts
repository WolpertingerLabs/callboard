/**
 * Spawns that settle after their attempt is over.
 *
 * A step's spawn awaits `chat_created`, and the run can move on meanwhile: the
 * spawn times out and the step retries, a race is decided, the step re-enters
 * itself, the run fails. Whatever then arrives from the old spawn (its session,
 * its failure, its complete_job_step report) belongs to an attempt that is over
 * and must not land on the current one, and a session it brings must be stopped.
 *
 * The fake sendMessage holds every spawn's emitter, so a test decides exactly
 * when each `chat_created` (or spawn error) arrives. Sessions are registered
 * under the spawn's tracking id until `chat_created`, then under the chat id,
 * as claude.ts does. Reports go through the real complete_job_step tool, built
 * from the jobContext the spawn was given, as the session's would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as JobStoreModule from "./job-store.js";
import type * as JobRunnerModule from "./job-runner.js";
import type * as JobStepToolsModule from "./job-step-tools.js";
import type { sessionRegistry as SessionRegistryType } from "./session-registry.js";

let dataDir: string;
let store: typeof JobStoreModule;
let runner: typeof JobRunnerModule;
let stepTools: typeof JobStepToolsModule;
let registry: typeof SessionRegistryType;
/** Registry ids (tracking ids, then chat ids) of sessions that are running. */
let activeSessions: Set<string>;
let stopCalls: string[];
let chatCounter: number;
/** Every sendMessage call, in order. */
let spawns: { jobContext: JobRunnerModule.JobContext; trackingId: string; emitter: EventEmitter }[];

async function load(dir: string): Promise<void> {
  process.env.CALLBOARD_DATA_DIR = dir;
  vi.resetModules();
  store = await import("./job-store.js");
  stepTools = await import("./job-step-tools.js");
  registry = (await import("./session-registry.js")).sessionRegistry;
  runner = await import("./job-runner.js");
  activeSessions = new Set();
  stopCalls = [];
  chatCounter = 0;
  spawns = [];
  runner.setJobRunnerDeps({
    sendMessage: async (opts) => {
      const emitter = new EventEmitter();
      const trackingId = opts.clientTrackingId!;
      activeSessions.add(trackingId);
      spawns.push({ jobContext: opts.jobContext!, trackingId, emitter });
      return emitter;
    },
    stopSession: (id: string) => {
      stopCalls.push(id);
      return activeSessions.delete(id);
    },
    getActiveSession: (id: string) => (activeSessions.has(id) ? {} : undefined),
  });
  runner.initJobRunner();
}

async function flush(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!predicate()) throw new Error("flush(): condition not met within timeout");
}

/** Let every queued continuation run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Spawn #i's session gets its chat: it moves from its tracking id to the chat
 * id, and `chat_created` is emitted. Even a session stopped by its tracking id
 * is made live again here (the worst case: the stop did not take), so a test
 * sees whether the runner stops it by its chat id too.
 */
function created(i: number): string {
  const chatId = `chat-${++chatCounter}`;
  activeSessions.delete(spawns[i].trackingId);
  activeSessions.add(chatId);
  spawns[i].emitter.emit("event", { type: "chat_created", chatId });
  return chatId;
}

/** Spawn #i fails before `chat_created`. */
function spawnError(i: number): void {
  activeSessions.delete(spawns[i].trackingId);
  spawns[i].emitter.emit("event", { type: "error", content: "simulated spawn failure" });
}

/** Spawn #i's session calls complete_job_step. Resolves with whether the result was recorded. */
async function report(i: number, outputs: Record<string, unknown>): Promise<boolean> {
  const spec = stepTools.buildJobStepToolsSpec(() => spawns[i].jobContext);
  const tool = spec.tools.find((t) => t.name === "complete_job_step")!;
  const result = await tool.handler({ outputs } as never);
  const body = JSON.parse((result.content[0] as { text: string }).text);
  return body.success === true;
}

/** A session ends: the registry reports it stopped. */
function end(chatId: string): void {
  activeSessions.delete(chatId);
  registry.emit("change", { event: "session_stopped", chatId });
}

function branch(runId: string, branchId: string) {
  return store.getRun(runId)!.activeStep?.parallel?.branches[branchId];
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "callboard-stale-spawn-"));
  await load(dataDir);
});

afterEach(() => {
  vi.useRealTimers();
  runner.shutdownJobRunner();
  rmSync(dataDir, { recursive: true, force: true });
});

// ── A spawn the runner gave up waiting for ──────────────────────────────

describe("a step spawn that times out waiting for its session", () => {
  /**
   * Attempt 1's session is slow to start: the runner gives up after 30s and
   * schedules a retry. Attempt 2 starts and is recorded. Returns once it is.
   */
  async function retryAfterTimeout(): Promise<{ runId: string; c2: string }> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({
      name: "agent-retry",
      steps: [{ id: "A", type: "agent", prompt: "x", outputs: ["answer"], retry: { attempts: 2, backoffSeconds: 1 } }] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    vi.advanceTimersByTime(30_000);
    await flush(() => store.getRun(runId)!.status === "sleeping");
    vi.advanceTimersByTime(1_000); // retry backoff
    await flush(() => spawns.length === 2);
    const c2 = created(1);
    await flush(() => store.getRun(runId)!.activeStep?.chatId === c2);
    expect(spawns[0].jobContext.executionKey).not.toBe(spawns[1].jobContext.executionKey);
    return { runId, c2 };
  }

  it("is stopped by its tracking id when the runner gives up, and by its chat id if it starts later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({
      name: "agent-retry",
      steps: [{ id: "A", type: "agent", prompt: "x", outputs: ["answer"], retry: { attempts: 2, backoffSeconds: 1 } }] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    const tracking = spawns[0].trackingId;
    expect(tracking).toMatch(/^new-job-/);

    vi.advanceTimersByTime(30_000);
    await flush(() => store.getRun(runId)!.status === "sleeping");
    expect(stopCalls).toEqual([tracking]);
    expect(activeSessions.has(tracking)).toBe(false);

    // The session starts after all: stopped by its chat id, not recorded on the run.
    const late = created(0);
    await settle();
    expect(stopCalls).toEqual([tracking, late]);
    expect(activeSessions.has(late)).toBe(false);
    expect(store.getRun(runId)!.activeStep?.chatId).toBeUndefined();
    expect(store.getRun(runId)!.status).toBe("sleeping");
  });

  it("leaves no listener behind when the abandoned session ends without a chat", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({ name: "agent-once", steps: [{ id: "A", type: "agent", prompt: "x" }] as never });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    vi.advanceTimersByTime(30_000);
    await flush(() => store.getRun(runId)!.status === "failed");
    expect(store.getRun(runId)!.error).toMatch(/Timed out waiting for step session to start/);

    spawns[0].emitter.emit("event", { type: "done" });
    expect(spawns[0].emitter.listenerCount("event")).toBe(0);
    expect(stopCalls).toEqual([spawns[0].trackingId]);
  });

  it("is stopped by its chat id when chat_created lands right after the timeout, before the runner has handled it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({ name: "agent-once", steps: [{ id: "A", type: "agent", prompt: "x" }] as never });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    // The timeout fires and rejects the wait; the session gets its chat in the
    // same tick, before the rejection reaches any catch.
    vi.advanceTimersByTime(30_000);
    const late = created(0);
    await flush(() => store.getRun(runId)!.status === "failed");
    await settle();
    expect(stopCalls).toContain(late);
    expect(activeSessions.has(late)).toBe(false);
    // Nothing of the runner's is left listening once the session ends.
    spawns[0].emitter.emit("event", { type: "done" });
    expect(spawns[0].emitter.listenerCount("event")).toBe(0);
  });

  it("with no retry, a report already in flight when the run fails is refused, though the record keeps its key", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({ name: "agent-once", steps: [{ id: "A", type: "agent", prompt: "x", outputs: ["answer"] }] as never });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    vi.advanceTimersByTime(30_000);
    await flush(() => store.getRun(runId)!.status === "failed");
    expect(store.getRun(runId)!.activeStep?.executionKey).toBe(spawns[0].jobContext.executionKey);

    expect(await report(0, { answer: "too late" })).toBe(false);
    expect(store.getRun(runId)!.activeStep?.pendingResult).toBeUndefined();
  });

  it("a branch failed by its own spawn timeout refuses its session's report; the live sibling's is still accepted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({
      name: "all-timeout",
      steps: [
        {
          id: "P",
          type: "parallel",
          mode: "all",
          branches: [
            { id: "b1", type: "agent", prompt: "x", outputs: ["answer"] },
            { id: "b2", type: "agent", prompt: "x", outputs: ["answer"] },
          ],
        },
      ] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 2);
    const i1 = spawns.findIndex((s) => s.jobContext.branchId === "b1");
    const i2 = spawns.findIndex((s) => s.jobContext.branchId === "b2");
    const c1 = created(i1);
    await flush(() => branch(runId, "b1")?.chatId === c1);
    vi.advanceTimersByTime(30_000); // only b2 is still waiting
    await flush(() => branch(runId, "b2")?.status === "failed");
    expect(store.getRun(runId)!.status).toBe("running");
    expect(branch(runId, "b2")?.executionKey).toBe(spawns[i2].jobContext.executionKey);

    expect(await report(i2, { answer: "too late" })).toBe(false);
    expect(branch(runId, "b2")?.pendingResult).toBeUndefined();
    expect(await report(i1, { answer: "live" })).toBe(true);
    expect(branch(runId, "b1")?.pendingResult).toEqual({ outputs: { answer: "live" } });

    end(c1);
    await flush(() => store.getRun(runId)!.status === "failed"); // "all" with a failed branch
    expect(store.getRun(runId)!.history.find((h) => h.branchId === "b1")?.outputs).toEqual({ answer: "live" });
  });

  it("cannot report its result into the retry; the retry's own report is the one harvested", async () => {
    const { runId, c2 } = await retryAfterTimeout();
    // Attempt 1's session calls complete_job_step: its key is not the retry's.
    expect(await report(0, { answer: "from attempt 1" })).toBe(false);
    expect(store.getRun(runId)!.activeStep?.pendingResult).toBeUndefined();
    // Attempt 2's own report is accepted.
    expect(await report(1, { answer: "from attempt 2" })).toBe(true);
    // And a stale report after it does not overwrite it.
    expect(await report(0, { answer: "from attempt 1, again" })).toBe(false);

    end(c2);
    await flush(() => store.getRun(runId)!.status === "succeeded");
    const entry = store.getRun(runId)!.history.find((h) => h.stepId === "A" && h.chatId === c2);
    expect(entry?.attempt).toBe(2);
    expect(entry?.outputs).toEqual({ answer: "from attempt 2" });
  });

  it("cannot report into the gap before the retry starts, when the step's record has no key yet", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const job = store.createJob({
      name: "agent-retry",
      steps: [{ id: "A", type: "agent", prompt: "x", outputs: ["answer"], retry: { attempts: 2, backoffSeconds: 60 } }] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    vi.advanceTimersByTime(30_000);
    await flush(() => store.getRun(runId)!.status === "sleeping");
    expect(store.getRun(runId)!.activeStep?.executionKey).toBeUndefined();

    expect(await report(0, { answer: "from attempt 1" })).toBe(false);
    expect(store.getRun(runId)!.activeStep?.pendingResult).toBeUndefined();
  });
});

// ── recordStepResult: which attempt a result is for ─────────────────────

describe("recordStepResult — the reporting session's key must be the record's", () => {
  let handMade = 0;
  /** A run whose activeStep is set by hand: `key` on the step, `branchKey` on branch b (when given). */
  function runWith(key: string | undefined, branchKey?: string | undefined, withBranch = false): string {
    const job = store.createJob({ name: `hand-made-${++handMade}`, steps: [{ id: "A", type: "agent", prompt: "x" }] as never });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    const run = store.getRun(runId)!;
    run.activeStep = {
      stepId: "A",
      attempt: 1,
      startedAt: new Date().toISOString(),
      ...(key && { executionKey: key }),
      ...(withBranch && {
        parallel: {
          mode: "all" as const,
          branches: {
            b: { branchId: "b", status: "running" as const, attempt: 1, startedAt: new Date().toISOString(), ...(branchKey && { executionKey: branchKey }) },
          },
        },
      }),
    };
    store.saveRun(run);
    return runId;
  }

  it("accepts the current attempt's key and refuses any other", () => {
    const runId = runWith("r:A:2");
    expect(store.recordStepResult(runId, "A", { summary: "stale" }, { executionKey: "r:A:1" })).toBe(false);
    expect(store.recordStepResult(runId, "A", { summary: "no key" }, { executionKey: undefined })).toBe(false);
    expect(store.getRun(runId)!.activeStep?.pendingResult).toBeUndefined();
    expect(store.recordStepResult(runId, "A", { summary: "fresh" }, { executionKey: "r:A:2" })).toBe(true);
    expect(store.getRun(runId)!.activeStep?.pendingResult).toEqual({ summary: "fresh" });
  });

  it("refuses a keyed report against a record without a key; keeps the step-id check for a keyless spawn on a keyless record", () => {
    const runId = runWith(undefined);
    expect(store.recordStepResult(runId, "A", { summary: "keyed" }, { executionKey: "r:A:1" })).toBe(false);
    expect(store.recordStepResult(runId, "A", { summary: "legacy" }, { executionKey: undefined })).toBe(true);
    expect(store.getRun(runId)!.activeStep?.pendingResult).toEqual({ summary: "legacy" });
  });

  it("refuses a result for a decided attempt even under its own key: a terminal run, or a terminal branch", () => {
    for (const status of ["failed", "cancelled", "succeeded"] as const) {
      const runId = runWith("r:A:1");
      const run = store.getRun(runId)!;
      run.status = status;
      store.saveRun(run);
      expect(store.recordStepResult(runId, "A", { summary: "late" }, { executionKey: "r:A:1" })).toBe(false);
      expect(store.getRun(runId)!.activeStep?.pendingResult).toBeUndefined();
    }
    for (const status of ["completed", "failed", "cancelled"] as const) {
      const runId = runWith("r:A:1", "r:A:1:b", true);
      const run = store.getRun(runId)!;
      run.activeStep!.parallel!.branches.b.status = status;
      store.saveRun(run);
      expect(store.recordStepResult(runId, "A", { summary: "late" }, { branchId: "b", executionKey: "r:A:1:b" })).toBe(false);
      expect(store.getRun(runId)!.activeStep?.parallel?.branches.b.pendingResult).toBeUndefined();
    }
  });

  it("accepts a live branch's report, starting or running", () => {
    for (const status of ["starting", "running"] as const) {
      const runId = runWith("r:A:1", "r:A:1:b", true);
      const run = store.getRun(runId)!;
      run.activeStep!.parallel!.branches.b.status = status;
      store.saveRun(run);
      expect(store.recordStepResult(runId, "A", { summary: "live" }, { branchId: "b", executionKey: "r:A:1:b" })).toBe(true);
    }
  });

  it("compares a branch report with the branch's key", () => {
    const runId = runWith("r:A:2", "r:A:2:b", true);
    expect(store.recordStepResult(runId, "A", { summary: "stale" }, { branchId: "b", executionKey: "r:A:1:b" })).toBe(false);
    expect(store.recordStepResult(runId, "A", { summary: "step key" }, { branchId: "b", executionKey: "r:A:2" })).toBe(false);
    expect(store.recordStepResult(runId, "A", { summary: "fresh" }, { branchId: "b", executionKey: "r:A:2:b" })).toBe(true);
    expect(store.getRun(runId)!.activeStep?.parallel?.branches.b.pendingResult).toEqual({ summary: "fresh" });
  });
});

// ── A branch spawn failure from an earlier attempt ──────────────────────

describe("a parallel branch spawn that fails after its step re-entered itself", () => {
  it("does not fail the new attempt's live branch", async () => {
    const job = store.createJob({
      name: "race-loop",
      steps: [
        {
          id: "P",
          type: "parallel",
          mode: "race",
          next: "P", // a step that loops back into itself (a gate loop behaves the same)
          branches: [
            { id: "b1", type: "agent", prompt: "x", outputs: ["answer"] },
            { id: "b2", type: "agent", prompt: "x", outputs: ["answer"] },
          ],
        },
      ] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 2);
    const at = (from: number, b: string) => spawns.findIndex((s, i) => i >= from && s.jobContext.branchId === b);

    // Attempt 1: b1 wins while b2's spawn is still waiting for chat_created.
    const c1 = created(at(0, "b1"));
    await flush(() => branch(runId, "b1")?.status === "running");
    expect(await report(at(0, "b1"), { answer: "1" })).toBe(true);
    end(c1);
    await flush(() => spawns.length === 4); // attempt 2 started

    // Attempt 2's b2 starts and is recorded.
    const c4 = created(at(2, "b2"));
    await flush(() => branch(runId, "b2")?.chatId === c4);

    // Attempt 1's b2 spawn finally fails: it is not attempt 2's b2.
    spawnError(at(0, "b2"));
    await settle();
    expect(branch(runId, "b2")).toMatchObject({ status: "running", chatId: c4 });
    expect(activeSessions.has(c4)).toBe(true);
    expect(store.getRun(runId)!.history.filter((h) => h.branchId === "b2" && h.result === "error")).toEqual([]);

    // Attempt 2's b1 does fail to spawn; b2 goes on to win attempt 2.
    spawnError(at(2, "b1"));
    await flush(() => branch(runId, "b1")?.status === "failed");
    expect(store.getRun(runId)!.status).toBe("running");
    expect(await report(at(2, "b2"), { answer: "2" })).toBe(true);
    end(c4);
    await flush(() => spawns.length === 6); // attempt 3: attempt 2 resolved with b2 the winner
    const winners = store
      .getRun(runId)!
      .history.filter((h) => h.stepId === "P" && h.stepType === "parallel")
      .map((h) => h.outputs?._winner);
    expect(winners).toEqual(["b1", "b2"]);
  });

  it("still fails the branch of its own attempt", async () => {
    const job = store.createJob({
      name: "all-fail",
      steps: [
        {
          id: "P",
          type: "parallel",
          mode: "all",
          branches: [
            { id: "b1", type: "agent", prompt: "x" },
            { id: "b2", type: "agent", prompt: "x" },
          ],
        },
      ] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 2);
    const c1 = created(spawns.findIndex((s) => s.jobContext.branchId === "b1"));
    await flush(() => branch(runId, "b1")?.chatId === c1);
    spawnError(spawns.findIndex((s) => s.jobContext.branchId === "b2"));
    await flush(() => branch(runId, "b2")?.status === "failed");
    expect(branch(runId, "b2")?.detail).toMatch(/spawn failed: simulated spawn failure/);
    end(c1);
    await flush(() => store.getRun(runId)!.status === "failed");
  });
});

// ── A race loser whose session arrives after the run failed ─────────────

describe("a race loser whose spawn settles after the run has ended", () => {
  it("is stopped, and its branch stays cancelled", async () => {
    const job = store.createJob({
      name: "race-then-fail",
      steps: [
        {
          id: "P",
          type: "parallel",
          mode: "race",
          branches: [
            { id: "b1", type: "agent", prompt: "x", outputs: ["answer"] },
            { id: "b2", type: "agent", prompt: "x", outputs: ["answer"] },
          ],
        },
        { id: "Z", type: "agent", prompt: "next" },
      ] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 2);
    const i1 = spawns.findIndex((s) => s.jobContext.branchId === "b1");
    const i2 = spawns.findIndex((s) => s.jobContext.branchId === "b2");
    const c1 = created(i1);
    await flush(() => branch(runId, "b1")?.status === "running");

    // The run has outlived maxDurationHours (default 168h): the winner's
    // enterStep("Z") fails the run, which leaves activeStep (and its keys) in place.
    const run = store.getRun(runId)!;
    run.createdAt = new Date(Date.now() - 200 * 3_600_000).toISOString();
    store.saveRun(run);
    expect(await report(i1, { answer: "42" })).toBe(true);
    end(c1);
    await flush(() => store.getRun(runId)!.status === "failed");
    expect(branch(runId, "b2")?.status).toBe("cancelled");

    // b2's spawn was still in flight; its session starts now.
    const c2 = created(i2);
    await settle();
    expect(stopCalls).toContain(c2);
    expect(activeSessions.has(c2)).toBe(false);
    expect(store.getRun(runId)!.status).toBe("failed");
    expect(branch(runId, "b2")).toMatchObject({ status: "cancelled" });
    expect(branch(runId, "b2")?.chatId).toBeUndefined();
  });

  // The two halves of the guard, each on its own: the race above trips both.

  it("a step session whose run failed while it was starting is stopped, even under its own key", async () => {
    const job = store.createJob({ name: "agent-once", steps: [{ id: "A", type: "agent", prompt: "x" }] as never });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 1);
    // As failRun leaves it: terminal, with activeStep (and its key) in place.
    const run = store.getRun(runId)!;
    run.status = "failed";
    run.error = "failed while the step was starting";
    store.saveRun(run);

    const c = created(0);
    await settle();
    expect(stopCalls).toEqual([c]);
    expect(store.getRun(runId)!.activeStep?.chatId).toBeUndefined();
  });

  it("a branch already decided is not revived by its session, even on a running run", async () => {
    const job = store.createJob({
      name: "all-decided",
      steps: [
        {
          id: "P",
          type: "parallel",
          mode: "all",
          branches: [
            { id: "b1", type: "agent", prompt: "x" },
            { id: "b2", type: "agent", prompt: "x" },
          ],
        },
      ] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 2);
    const run = store.getRun(runId)!;
    run.activeStep!.parallel!.branches.b2.status = "cancelled";
    store.saveRun(run);

    const c2 = created(spawns.findIndex((s) => s.jobContext.branchId === "b2"));
    await settle();
    expect(stopCalls).toEqual([c2]);
    expect(branch(runId, "b2")).toMatchObject({ status: "cancelled" });
    expect(branch(runId, "b2")?.chatId).toBeUndefined();
    expect(store.getRun(runId)!.status).toBe("running");
  });

  it("a branch still in its race is adopted as before", async () => {
    const job = store.createJob({
      name: "race-normal",
      steps: [
        {
          id: "P",
          type: "parallel",
          mode: "race",
          branches: [
            { id: "b1", type: "agent", prompt: "x", outputs: ["answer"] },
            { id: "b2", type: "agent", prompt: "x", outputs: ["answer"] },
          ],
        },
      ] as never,
    });
    const runId = runner.spawnJobRun(job.id, {}).runId;
    await flush(() => spawns.length === 2);
    const i1 = spawns.findIndex((s) => s.jobContext.branchId === "b1");
    const i2 = spawns.findIndex((s) => s.jobContext.branchId === "b2");
    const c1 = created(i1);
    const c2 = created(i2);
    await flush(() => branch(runId, "b1")?.chatId === c1 && branch(runId, "b2")?.chatId === c2);
    expect(stopCalls).toEqual([]);
    expect(await report(i2, { answer: "b2 wins" })).toBe(true);
    end(c2);
    await flush(() => store.getRun(runId)!.status === "succeeded");
    expect(stopCalls).toEqual([c1]); // the loser, stopped by the race as before
  });
});
