/**
 * node-cron 4 keeps every task it creates in a module-level registry until the
 * task is destroyed; stop() alone leaves it there. Rescheduling, cancelling and
 * shutting down must therefore destroy, or each reschedule leaks a task. Runs
 * against the real node-cron, which the other scheduler tests stub out.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTasks } from "node-cron";
import type { CronJob } from "shared";

const DATA = mkdtempSync(join(tmpdir(), "callboard-cron-registry-"));
process.env.CALLBOARD_DATA_DIR = DATA;

vi.mock("./agent-executor.js", () => ({ executeAgent: vi.fn() }));

const { createAgent } = await import("./agent-file-service.js");
const { createCronJob } = await import("./agent-cron-jobs.js");
const scheduler = await import("./cron-scheduler.js");

afterAll(() => {
  scheduler.shutdownScheduler();
  rmSync(DATA, { recursive: true, force: true });
});

describe("cron scheduler: node-cron task registry", () => {
  it("leaves no task registered after rescheduling, cancelling or shutting down", () => {
    createAgent({ name: "Registry", alias: "registry", description: "d", createdAt: 1 });
    const job = createCronJob("registry", {
      name: "Hourly",
      schedule: "0 * * * *",
      type: "recurring",
      status: "active",
      action: { type: "start_session", prompt: "p" },
    } as unknown as Omit<CronJob, "id">);
    const baseline = getTasks().size;

    for (let i = 0; i < 5; i++) expect(scheduler.scheduleJob("registry", job)).toBe(true);
    expect(getTasks().size).toBe(baseline + 1);

    scheduler.cancelJob("registry", job.id);
    expect(getTasks().size).toBe(baseline);

    scheduler.scheduleJob("registry", job);
    scheduler.shutdownScheduler();
    expect(getTasks().size).toBe(baseline);
  });
});
