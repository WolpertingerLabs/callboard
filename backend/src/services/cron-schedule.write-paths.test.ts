/**
 * Schedules node-cron 4 can't run, and every writer: nothing is stored that
 * the scheduler can't schedule, a schedule is checked in the agent's time zone
 * (the one it will run in), and the store and the scheduler never disagree,
 * even when scheduling fails after the store was written. Runs against the
 * real node-cron and a temporary data dir.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import cron, { getTasks, type ScheduledTask } from "node-cron";
import { CronExpressionParser } from "cron-parser";
import type { CronJob } from "shared";

const DATA = mkdtempSync(join(tmpdir(), "callboard-cron-never-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const executeAgent = vi.hoisted(() => vi.fn());
vi.mock("./agent-executor.js", () => ({ executeAgent, setExecutorMessageSender: vi.fn() }));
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
afterEach(() => {
  vi.restoreAllMocks();
  scheduler.cancelAllJobsForAgent(ALIAS);
});

const TZ = "America/New_York";
/**
 * Refused before anything is stored. `L-n` and `nW` are accepted by
 * validate(); cron-parser (the UI's next run) can't read them. The last two
 * land only on New York's skipped spring-forward hour (the second Sunday of
 * March, 02:30), so they never fire in the agent's zone, though they do in UTC.
 */
const REFUSED = ["0 0 L-30 2 *", "0 0 31W 2 *", "0 0 L-29 2 *", "30 2 * 3 0#2", "30 2 8-14 3 0"];
const ALIAS = "never";
createAgent({ name: "Never", alias: ALIAS, description: "d", createdAt: 1, userTimezone: TZ });

function storedJob(schedule = "0 * * * *", extra: Partial<CronJob> = {}): CronJob {
  return createCronJob(ALIAS, {
    name: "Hourly",
    schedule,
    type: "recurring",
    status: "active",
    description: "d",
    action: { type: "start_session", prompt: "OLD" },
    ...extra,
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

/** The next call to cron.schedule throws, as it would for a schedule that can't run in the agent's zone by the time it is scheduled. */
function failNextSchedule(): void {
  vi.spyOn(cron, "schedule").mockImplementationOnce(() => {
    throw new Error("Could not find next matching date within reasonable time range");
  });
}

describe("cronScheduleProblem", () => {
  it.each(REFUSED)("refuses %s without leaving a task registered", (schedule) => {
    const before = getTasks().size;
    expect(cronScheduleProblem(schedule, TZ)).toMatch(/never fires|not a valid cron expression/);
    expect(getTasks().size).toBe(before);
  });

  it("checks in the given time zone: a schedule on a zone's skipped hour never fires there, and does elsewhere", () => {
    expect(cronScheduleProblem("30 2 * 3 0#2", TZ)).toBe(`"30 2 * 3 0#2" never fires in ${TZ} (no date matches it)`);
    expect(cronScheduleProblem("30 2 * 3 0#2", "UTC")).toBeNull();
    expect(cronScheduleProblem("30 1 * 3 0L", "Europe/London")).toMatch(/never fires in Europe\/London/);
    expect(cronScheduleProblem("30 1 * 3 0L", "UTC")).toBeNull();
    expect(cronScheduleProblem("0 9 * * *", "Not/AZone")).toMatch(/isn't a time zone/);
  });

  it("accepts schedules that fire, including rare ones", () => {
    for (const schedule of ["0 9 * * *", "*/30 * * * *", "0 0 29 2 *", "0 0 L * *", "0 0 * * 5L", "0 0 * * 1#2", "0 0 ? * *", "@daily"])
      expect(cronScheduleProblem(schedule, TZ)).toBeNull();
  });

  it("refuses what validate() or cron-parser refuses, and non-strings", () => {
    expect(cronScheduleProblem("not cron", TZ)).toMatch(/not a valid cron expression/);
    // validate() accepts these; cron-parser refuses them, and so does this.
    for (const schedule of ["0 0 * 13-12 *", "5-2 * * * *", "@midnight", "0 0 LW * *", "0 0 15W * *"])
      expect(cronScheduleProblem(schedule, TZ)).toMatch(/not a valid cron expression/);
    expect(cronScheduleProblem(5, TZ)).toMatch(/non-empty string/);
    expect(cronScheduleProblem("", TZ)).toMatch(/non-empty string/);
    expect(cronScheduleProblem(`${"0 ".repeat(200)}`, TZ)).toMatch(/at most 256/);
  });
});

describe("scheduleJob", () => {
  it.each(REFUSED)("%s: returns false instead of throwing, and keeps the job's running task", (schedule) => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const before = getTasks().size;

    expect(scheduler.scheduleJob(ALIAS, { ...job, schedule })).toBe(false);
    expect(getTasks().size).toBe(before);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);

    scheduler.cancelJob(ALIAS, job.id);
    expect(getTasks().size).toBe(before - 1);
  });

  it("when cron.schedule itself fails after a good schedule, the old task is left exactly as it was", () => {
    // Replace-after-start: the old task is cancelled only once the new one is
    // running. (Cancelling first would leave nothing scheduled here.)
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const before = getTasks().size;
    failNextSchedule();
    expect(scheduler.scheduleJobOrError(ALIAS, { ...job, schedule: "15 * * * *" })).toMatch(/could not be scheduled/);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);
    expect(getTasks().size).toBe(before);
  });

  it("schedules the task in the agent's zone (neither UTC nor the server's)", () => {
    createAgent({ name: "Tokyo", alias: "tokyo", description: "d", createdAt: 1, userTimezone: "Asia/Tokyo" });
    const job = createCronJob("tokyo", {
      name: "Nine",
      schedule: "0 9 * * *",
      type: "recurring",
      status: "active",
      description: "d",
      action: { type: "start_session" },
    } as Omit<CronJob, "id">);
    const before = new Set(getTasks().values());
    expect(scheduler.scheduleJob("tokyo", job)).toBe(true);
    const task = [...getTasks().values()].find((t) => !before.has(t))!;
    const tokyoNine = CronExpressionParser.parse("0 9 * * *", { tz: "Asia/Tokyo" }).next().toDate().getTime();
    expect(task.getNextRun()?.getTime()).toBe(tokyoNine);
    expect(getCronJob("tokyo", job.id)!.nextRun).toBe(tokyoNine);
    scheduler.cancelAllJobsForAgent("tokyo");
  });

  it("a job loaded at startup that can't run is skipped, and the agent's other jobs still schedule", () => {
    const bad = storedJob(REFUSED[3]);
    const good = storedJob("0 9 * * *");
    scheduler.scheduleAgentJobs(ALIAS, true);
    expect(scheduler.isJobScheduled(ALIAS, bad.id)).toBe(false);
    expect(scheduler.isJobScheduled(ALIAS, good.id)).toBe(true);
  });
});

describe("every writer refuses, in the agent's time zone, before storing", () => {
  it.each(REFUSED)("POST %s → 400, nothing stored", async (schedule) => {
    const count = listCronJobs(ALIAS).length;
    const result = await route("post", { name: "n", schedule, type: "recurring", description: "d" });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/^schedule "/);
    expect(listCronJobs(ALIAS)).toHaveLength(count);
  });

  it.each(REFUSED)("PUT %s → 400, the stored job and its running task untouched", async (schedule) => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const result = await route("put", { schedule, action: { type: "start_session", prompt: "NEW" } }, job.id);
    expect(result.status).toBe(400);
    expect(getCronJob(ALIAS, job.id)).toMatchObject({ schedule: "0 * * * *", action: { prompt: "OLD" } });
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);
  });

  it("PUT with a good schedule replaces the running task (one task, not two)", async () => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const before = getTasks().size;
    const result = await route("put", { schedule: "15 * * * *" }, job.id);
    expect(result.status).toBe(200);
    expect(getTasks().size).toBe(before);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);
  });

  it.each(REFUSED)("create_cron_job / update_cron_job with %s report the error and store nothing", async (schedule) => {
    const count = listCronJobs(ALIAS).length;
    expect(await tool("create_cron_job", { name: "n", schedule, prompt: "p" })).toMatch(/^Error creating cron job: schedule "/);
    expect(listCronJobs(ALIAS)).toHaveLength(count);

    const job = storedJob();
    expect(await tool("update_cron_job", { jobId: job.id, schedule })).toMatch(/^Error updating cron job: schedule "/);
    expect(getCronJob(ALIAS, job.id)!.schedule).toBe("0 * * * *");
  });

  it.each(REFUSED)("import into a New York agent refuses %s up front", (schedule) => {
    const job = { id: "j", name: "n", description: "", schedule, type: "recurring", status: "active", action: { type: "start_session" } };
    expect(validateImportedCronJobs([job], TZ)).toEqual([expect.stringMatching(/schedule "/)]);
  });

  it("import checks in the imported agent's zone", () => {
    const job = { id: "j", name: "n", description: "", schedule: "30 2 * 3 0#2", type: "recurring", status: "active", action: { type: "start_session" } };
    expect(validateImportedCronJobs([job], "UTC")).toEqual([]);
    expect(validateImportedCronJobs([job], TZ)).toEqual([expect.stringMatching(/never fires in America\/New_York/)]);
  });
});

describe("an update whose result would be active is checked on its effective schedule before anything is written", () => {
  /** A job as a v3-era callboard could have left it: a schedule node-cron 4 can't run, and a stale nextRun. */
  function legacyJob(status: "active" | "paused") {
    return storedJob("0 0 30 2 *", { status, nextRun: 1234 });
  }

  it("PUT re-activating a stored never-firing job → 400, the store untouched, nothing scheduled", async () => {
    const job = legacyJob("paused");
    const result = await route("put", { status: "active" }, job.id);
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/^schedule "0 0 30 2 \*" .*; fix the schedule or pause the job$/);
    expect(getCronJob(ALIAS, job.id)).toEqual(job);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(false);
  });

  it("PUT renaming such a job: allowed while it stays paused, refused while it would be active", async () => {
    const paused = legacyJob("paused");
    const ok = await route("put", { name: "Renamed" }, paused.id);
    expect(ok.status).toBe(200);
    expect(getCronJob(ALIAS, paused.id)).toMatchObject({ name: "Renamed", status: "paused" });
    // Paused means no next run to show.
    expect(getCronJob(ALIAS, paused.id)!.nextRun).toBeUndefined();

    const active = legacyJob("active");
    const refused = await route("put", { name: "Renamed" }, active.id);
    expect(refused.status).toBe(400);
    expect(getCronJob(ALIAS, active.id)).toEqual(active);

    // Pausing it is always allowed, and fixing its schedule re-activates it.
    expect((await route("put", { status: "paused" }, active.id)).status).toBe(200);
    expect((await route("put", { status: "active", schedule: "0 9 * * *" }, active.id)).status).toBe(200);
    expect(scheduler.isJobScheduled(ALIAS, active.id)).toBe(true);
  });

  it("update_cron_job: the same rules", async () => {
    const paused = legacyJob("paused");
    expect(await tool("update_cron_job", { jobId: paused.id, status: "active" })).toMatch(
      /^Error updating cron job: schedule .*fix the schedule or pause the job/,
    );
    expect(getCronJob(ALIAS, paused.id)).toEqual(paused);
    expect(await tool("update_cron_job", { jobId: paused.id, name: "Renamed" })).not.toMatch(/^Error/);

    const active = legacyJob("active");
    expect(await tool("update_cron_job", { jobId: active.id, name: "Renamed" })).toMatch(/^Error updating cron job: schedule/);
    expect(getCronJob(ALIAS, active.id)).toEqual(active);
  });
});

describe("nextRun is cleared whenever a job ends up not scheduled", () => {
  it("when it is paused", async () => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    expect(getCronJob(ALIAS, job.id)!.nextRun).toBeTypeOf("number");
    expect((await route("put", { status: "paused" }, job.id)).status).toBe(200);
    expect(getCronJob(ALIAS, job.id)!.nextRun).toBeUndefined();
  });

  it("when it is skipped at load", () => {
    const job = storedJob("0 0 30 2 *", { nextRun: 1234 });
    scheduler.scheduleAgentJobs(ALIAS, true);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(false);
    expect(getCronJob(ALIAS, job.id)!.nextRun).toBeUndefined();
  });

  it("when its agent is disabled at load", () => {
    const job = storedJob("0 9 * * *", { nextRun: 1234 });
    scheduler.scheduleAgentJobs(ALIAS, false);
    expect(getCronJob(ALIAS, job.id)!.nextRun).toBeUndefined();
  });
});

describe("when scheduling still fails after the store was written (a fault: the checks above make it unreachable from input)", () => {
  it("PUT: 422, the old task (old schedule, old prompt) is cancelled, and the job is stored paused with no nextRun", async () => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    failNextSchedule();
    const result = await route("put", { schedule: "15 * * * *", action: { type: "start_session", prompt: "NEW" } }, job.id);
    expect(result.status).toBe(422);
    expect(result.body.error).toMatch(/saved but paused/);
    expect(getCronJob(ALIAS, job.id)).toMatchObject({ schedule: "15 * * * *", status: "paused", action: { prompt: "NEW" } });
    expect(getCronJob(ALIAS, job.id)!.nextRun).toBeUndefined();
    expect(result.body.job).toMatchObject({ status: "paused" });
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(false);
  });

  it("POST: 400, and the job isn't kept", async () => {
    const count = listCronJobs(ALIAS).length;
    failNextSchedule();
    const result = await route("post", { name: "n", schedule: "15 * * * *", type: "recurring", description: "d" });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/not created/);
    expect(listCronJobs(ALIAS)).toHaveLength(count);
  });

  it("update_cron_job and create_cron_job: an error, the old task cancelled, a new job not kept", async () => {
    const job = storedJob();
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    failNextSchedule();
    expect(await tool("update_cron_job", { jobId: job.id, schedule: "15 * * * *" })).toMatch(/^Error updating cron job: .*saved but paused/);
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(false);
    expect(getCronJob(ALIAS, job.id)).toMatchObject({ status: "paused" });
    expect(getCronJob(ALIAS, job.id)!.nextRun).toBeUndefined();

    const count = listCronJobs(ALIAS).length;
    failNextSchedule();
    expect(await tool("create_cron_job", { name: "n", schedule: "15 * * * *", prompt: "p" })).toMatch(/^Error creating cron job: .*not created/);
    expect(listCronJobs(ALIAS)).toHaveLength(count);
  });
});

describe("a run that finishes after its job was replaced", () => {
  it("leaves the new task scheduled and doesn't write its own schedule's nextRun or mark the job completed", async () => {
    let finish!: () => void;
    executeAgent.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ chatId: "c" }))));
    const job = storedJob("0 9 * * *", { type: "one-off" });
    const before = new Set(getTasks().values());
    expect(scheduler.scheduleJob(ALIAS, job)).toBe(true);
    const oldTask = [...getTasks().values()].find((t) => !before.has(t)) as ScheduledTask;

    const run = oldTask.execute();
    await vi.waitFor(() => expect(executeAgent).toHaveBeenCalled());

    // Replaced while the old run is still in flight.
    expect(scheduler.scheduleJob(ALIAS, { ...job, schedule: "0 12 * * *" })).toBe(true);
    const nextRun = getCronJob(ALIAS, job.id)!.nextRun;
    expect(nextRun).toBe(CronExpressionParser.parse("0 12 * * *", { tz: TZ }).next().toDate().getTime());

    finish();
    await run;
    expect(scheduler.isJobScheduled(ALIAS, job.id)).toBe(true);
    expect(getCronJob(ALIAS, job.id)).toMatchObject({ status: "active", nextRun });
  });
});
