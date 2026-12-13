/**
 * node-cron 4's validate() accepts some schedules that can never fire
 * (`0 0 L-30 2 *`, `0 0 31W 2 *`, `0 0 L-29 2 *`), and cron.schedule() then
 * throws. Every writer refuses them before storing anything, and the
 * scheduler never throws for one or drops a job's running task because of
 * one. Runs against the real node-cron and a temporary data dir.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import { getTasks } from "node-cron";
import type { CronJob } from "shared";

const DATA = mkdtempSync(join(tmpdir(), "callboard-cron-never-"));
process.env.CALLBOARD_DATA_DIR = DATA;

vi.mock("./agent-executor.js", () => ({ executeAgent: vi.fn(), setExecutorMessageSender: vi.fn() }));
vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));

const { createAgent } = await import("./agent-file-service.js");
const { createCronJob, getCronJob, listCronJobs } = await import("./agent-cron-jobs.js");
const scheduler = await import("./cron-scheduler.js");
const { cronScheduleProblem } = await import("./cron-schedule.js");
const { validateImportedCronJobs } = await import("./automation-schema.js");
const { agentCronJobsRouter } = await import("../routes/agent-cron-jobs.js");
const { buildAgentToolsSpec } = await import("./agent-tools.js");

afterAll(() => {
  scheduler.shutdownScheduler();
  rmSync(DATA, { recursive: true, force: true });
});

const NEVER = ["0 0 L-30 2 *", "0 0 31W 2 *", "0 0 L-29 2 *"];
const ALIAS = "never";
createAgent({ name: "Never", alias: ALIAS, description: "d", createdAt: 1 });

function storedJob(schedule = "0 * * * *"): CronJob {
  return createCronJob(ALIAS, {
    name: "Hourly",
    schedule,
    type: "recurring",
    status: "active",
    description: "d",
    action: { type: "start_session", prompt: "p" },
  } as Omit<CronJob, "id">);
}

async function route(method: "post" | "put", body: Record<string, unknown>, jobId = "none") {
  const layer = (agentCronJobsRouter as any).stack.find(
    (entry: any) => entry.route?.path === (method === "post" ? "/" : "/:jobId") && entry.route.methods[method],
  );
  let status = 200;
  let payload: any;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(value: unknown) {
      payload = value;
      return this;
    },
  };
  await layer.route.stack[0].handle({ params: { alias: ALIAS, jobId }, body } as unknown as Request, res as unknown as Response);
  return { status, body: payload };
}

type Tool = { name: string; handler: (args: never) => Promise<{ content: Array<{ text?: string }> }> };
const ALLOW_ALL = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" } as never;
async function tool(name: string, args: Record<string, unknown>): Promise<string> {
  const tools = buildAgentToolsSpec(ALIAS, () => "agent-chat", { provider: "claude-code", apiProfileId: "default", getPermissions: () => ALLOW_ALL })
    .tools as Tool[];
  const found = tools.find((t) => t.name === name)!;
  return (await found.handler(args as never)).content.map((c) => c.text ?? "").join("");
}

describe("cronScheduleProblem", () => {
  it.each(NEVER)("refuses %s, which validate() accepts, without leaving a task registered", (schedule) => {
    const before = getTasks().size;
    expect(cronScheduleProblem(schedule)).toMatch(/never fires/);
    expect(getTasks().size).toBe(before);
  });

  it("accepts schedules that fire, including rare ones", () => {
    for (const schedule of ["0 9 * * *", "*/30 * * * *", "0 0 29 2 *", "0 0 L * *", "0 0 L-27 2 *", "0 0 15W * *", "@daily"])
      expect(cronScheduleProblem(schedule)).toBeNull();
  });

  it("refuses what validate() refuses, and non-strings", () => {
    expect(cronScheduleProblem("not cron")).toMatch(/not a valid cron expression/);
    expect(cronScheduleProblem(5)).toMatch(/non-empty string/);
    expect(cronScheduleProblem("")).toMatch(/non-empty string/);
    expect(cronScheduleProblem(`${"0 ".repeat(200)}`)).toMatch(/at most 256/);
  });
});

describe("scheduleJob with a schedule that never fires", () => {
  it.each(NEVER)("%s: returns false instead of throwing, and keeps the job's running task", (schedule) => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const before = getTasks().size;

    expect(scheduler.scheduleJob(ALIAS, { ...job, schedule })).toBe(false);
    expect(getTasks().size).toBe(before);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);

    scheduler.cancelJob(ALIAS, job.id);
    expect(getTasks().size).toBe(before - 1);
  });

  it("a job loaded at startup with one is skipped, and the agent's other jobs still schedule", () => {
    const bad = storedJob(NEVER[0]);
    const good = storedJob("0 9 * * *");
    scheduler.scheduleAgentJobs(ALIAS, true);
    expect(scheduler.isJobScheduled(ALIAS, bad.id)).toBe(false);
    expect(scheduler.isJobScheduled(ALIAS, good.id)).toBe(true);
    scheduler.cancelAllJobsForAgent(ALIAS);
  });
});

describe("every writer refuses a schedule that never fires before storing it", () => {
  it.each(NEVER)("POST %s → 400, nothing stored", async (schedule) => {
    const count = listCronJobs(ALIAS).length;
    const result = await route("post", { name: "n", schedule, type: "recurring", description: "d" });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/^schedule .*never fires/);
    expect(listCronJobs(ALIAS)).toHaveLength(count);
  });

  it.each(NEVER)("PUT %s → 400, the stored job and its running task untouched", async (schedule) => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const result = await route("put", { schedule }, job.id);
    expect(result.status).toBe(400);
    expect(getCronJob(ALIAS, job.id)!.schedule).toBe("0 * * * *");
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);
    scheduler.cancelJob(ALIAS, job.id);
  });

  it("PUT with a good schedule replaces the running task (one task, not two)", async () => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const before = getTasks().size;
    const result = await route("put", { schedule: "15 * * * *" }, job.id);
    expect(result.status).toBe(200);
    expect(getTasks().size).toBe(before);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);
    scheduler.cancelJob(ALIAS, job.id);
  });

  it.each(NEVER)("create_cron_job / update_cron_job with %s report the error and store nothing", async (schedule) => {
    const count = listCronJobs(ALIAS).length;
    expect(await tool("create_cron_job", { name: "n", schedule, prompt: "p" })).toMatch(/^Error creating cron job: schedule .*never fires/);
    expect(listCronJobs(ALIAS)).toHaveLength(count);

    const job = storedJob();
    expect(await tool("update_cron_job", { jobId: job.id, schedule })).toMatch(/^Error updating cron job: schedule .*never fires/);
    expect(getCronJob(ALIAS, job.id)!.schedule).toBe("0 * * * *");
  });

  it.each(NEVER)("import refuses %s up front", (schedule) => {
    const job = { id: "j", name: "n", description: "", schedule, type: "recurring", status: "active", action: { type: "start_session" } };
    expect(validateImportedCronJobs([job])).toEqual([expect.stringMatching(/schedule .*never fires/)]);
  });
});
