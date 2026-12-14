/**
 * Stored schedules from before node-cron 4. A job that scheduled under
 * node-cron 3.0.3 must still schedule after the upgrade, and new writes go
 * through one normaliser (cron-schedule.ts). Runs against the real node-cron
 * and cron-parser, with the scheduler's real load path over a temp data dir.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import cron, { getTasks } from "node-cron";
import { CronExpressionParser } from "cron-parser";

const DATA = mkdtempSync(join(tmpdir(), "callboard-cron-v3-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const warnings = vi.hoisted(() => [] as string[]);
vi.mock("../utils/logger.js", () => {
  const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (m: string) => warnings.push(m) };
  return { createLogger: () => logger, default: () => logger };
});
vi.mock("./agent-executor.js", () => ({ executeAgent: vi.fn(), setExecutorMessageSender: vi.fn() }));
vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));

const { createAgent, getAgentDataDir } = await import("./agent-file-service.js");
const { getCronJob, createCronJob } = await import("./agent-cron-jobs.js");
const scheduler = await import("./cron-scheduler.js");
const { normalizeCronSchedule, prepareCronSchedule } = await import("./cron-schedule.js");
const { normalizeImportedCronJob, validateImportedCronJobs } = await import("./automation-schema.js");
const { agentCronJobsRouter } = await import("../routes/agent-cron-jobs.js");
const { buildAgentToolsSpec } = await import("./agent-tools.js");

afterAll(() => {
  scheduler.shutdownScheduler();
  rmSync(DATA, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

/**
 * Schedules node-cron 3.0.3's validate() accepted, checked against 3.0.3
 * itself. Each still schedules after the upgrade, as normalised.
 */
const V3_SCHEDULES_THAT_STILL_RUN = [
  "* * * * *",
  "*/5 * * * *",
  "*/30 * * * *",
  "0 9 * * *",
  "0 9 * * 1-5",
  "0 9 * * MON-FRI",
  "0 9 * * mon",
  "0 9 1 JAN *",
  "30 2 * * 0",
  "0 0 * * 7",
  "0 0 1,15 * *",
  "0-30/10 * * * *",
  "0 0 * * 1-7",
  "0 0 * JAN-MAR *",
  "0 0 1 */2 *",
  "00 09 * * *",
  "*/7 */3 * * *",
  "0 30 9 * * MON",
  "0,30 * * * * *",
  "0  9 * * *",
  // v4 rejects these as stored; the normaliser makes them schedule again.
  "0/15 * * * *",
  "0 0/2 * * *",
  "0 0/15 * * * *",
  "*/10 0/5 * * * *",
  "0/15,7 * * * *",
  "0 0 * * 0/2",
  "0/20 * * * * *",
  "0 9 * * *\n",
  "0 9 * * *\t",
  " 0 9 * * * ",
];
/**
 * Accepted by node-cron 3.0.3, refused now even normalised: impossible dates
 * (they never fired), 7 fields, and two that node-cron 4 would run as
 * something else, which cron-parser (the UI's next run) refuses: a reversed
 * range (v3 ran `5-2` as minutes 2-5) and `15W` (v3 ignored the W and ran on
 * the 15th; v4 means the weekday nearest the 15th).
 */
const V3_SCHEDULES_V4_REFUSES = ["0 0 30 2 *", "0 0 31 4 *", "0 0 31 6 *", "0 0 31 9,11 *", "0 0 9 * * * 2026", "* * * * * * *", "5-2 * * * *", "0 0 15W * *"];
/**
 * Not valid under node-cron 3 either, but node-cron 4's validator accepts them
 * (raw, or as the normaliser would have rewritten an out-of-range `N/S`) and
 * runs them as something else: `13-12` as every month. Refused everywhere.
 */
const OUT_OF_RANGE = ["0 0 * 13/1 *", "0 0 32/1 * *", "70/5 * * * *", "0 0 * * 8/1", "0 0 * 13-12 *"];

describe("normalizeCronSchedule", () => {
  it.each([
    ["0/15 * * * *", "0-59/15 * * * *"],
    ["0 0/2 * * *", "0 0-23/2 * * *"],
    ["0 0 1/10 * *", "0 0 1-31/10 * *"],
    ["0 0 * 1/5 *", "0 0 * 1-12/5 *"],
    ["0 0 * * 1/2", "0 0 * * 1-7/2"],
    ["0/20 * * * * *", "0-59/20 * * * * *"],
    ["*/10 0/5 * * * *", "*/10 0-59/5 * * * *"],
    ["0/15,7 * * * *", "0-59/15,7 * * * *"],
    ["  0/15 * * * *\n", "0-59/15 * * * *"],
    ["0 9 * * *\n", "0 9 * * *"],
    ["0  9 * * *", "0  9 * * *"],
    ["*/15 * * * *", "*/15 * * * *"],
    ["0-30/10 * * * *", "0-30/10 * * * *"],
    ["@daily", "@daily"],
    ["0/15 * * *", "0/15 * * *"],
    // An out-of-range start is left alone (and refused), never made a reversed range.
    ["0 0 * 13/1 *", "0 0 * 13/1 *"],
    ["0 0 32/1 * *", "0 0 32/1 * *"],
    ["0 0 0/1 * *", "0 0 0/1 * *"],
    ["70/5 * * * *", "70/5 * * * *"],
    ["0 0 * * 8/1", "0 0 * * 8/1"],
    ["0 0 * 12/1 *", "0 0 * 12-12/1 *"],
    ["0 0 * * 7/1", "0 0 * * 7-7/1"],
  ])("%j → %j", (input, output) => {
    expect(normalizeCronSchedule(input)).toBe(output);
  });

  it.each(["0/15 * * * *", "5/10 * * * *", "0 0/5 * * *", "0 0 1/10 * *", "0 0 * 1/5 *", "0 0 * * 1/2", "0 0 * * 0/2", "0/20 * * * * *"])(
    "%s: node-cron 4 runs the normalised schedule exactly when cron-parser (the UI's next run) says",
    (schedule) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T00:00:30Z") });
      const task = cron.createTask(normalizeCronSchedule(schedule), () => {}, { timezone: "UTC" });
      try {
        const v4 = task.getNextRuns(30).map((d) => d.toISOString());
        const parser = CronExpressionParser.parse(schedule, { tz: "UTC", currentDate: new Date() });
        const ui = Array.from({ length: 30 }, () => parser.next().toDate().toISOString());
        expect(v4).toEqual(ui);
      } finally {
        void task.destroy();
      }
    },
  );
});

describe("the load path over schedules node-cron 3 accepted", () => {
  const ALIAS = "legacy";
  createAgent({ name: "Legacy", alias: ALIAS, description: "d", createdAt: 1, userTimezone: "UTC" });
  const all = [...V3_SCHEDULES_THAT_STILL_RUN, ...V3_SCHEDULES_V4_REFUSES, ...OUT_OF_RANGE];
  const stored = all.map((schedule, i) => ({
    id: `job-${i}`,
    name: `Job ${i}`,
    description: "",
    schedule,
    type: "recurring",
    status: "active",
    action: { type: "start_session", prompt: "p" },
  }));
  // Written by hand, as a v3-era callboard would have left it; no writer runs.
  mkdirSync(getAgentDataDir(ALIAS), { recursive: true });
  writeFileSync(join(getAgentDataDir(ALIAS), "cron-jobs.json"), JSON.stringify(stored, null, 2));

  it("schedules every one that can run, skips the rest with a warning naming the agent and the job, and never throws", () => {
    warnings.length = 0;
    const before = getTasks().size;
    let count = 0;
    expect(() => {
      count = scheduler.scheduleAgentJobs(ALIAS, true);
    }).not.toThrow();

    const notScheduled = stored.filter((job) => !scheduler.isJobScheduled(ALIAS, job.id)).map((job) => job.schedule);
    expect(notScheduled).toEqual([...V3_SCHEDULES_V4_REFUSES, ...OUT_OF_RANGE]);
    // Default jobs (heartbeat, consolidation) are added and scheduled too.
    expect(count).toBe(getTasks().size - before);
    expect(count).toBeGreaterThanOrEqual(V3_SCHEDULES_THAT_STILL_RUN.length);

    for (const schedule of [...V3_SCHEDULES_V4_REFUSES, ...OUT_OF_RANGE]) {
      const job = stored.find((j) => j.schedule === schedule)!;
      expect(warnings).toContainEqual(expect.stringContaining(`Cron job "${job.name}" (${job.id}) of agent ${ALIAS} is not scheduled`));
    }
    // The stored file is left as it was: the scheduler normalises in memory only.
    expect(getCronJob(ALIAS, "job-20")!.schedule).toBe("0/15 * * * *");
    // ...and the UI's next run is the normalised schedule's.
    expect(getCronJob(ALIAS, "job-20")!.nextRun).toBeTypeOf("number");
    scheduler.cancelAllJobsForAgent(ALIAS);
    expect(getTasks().size).toBe(before);
  });
});

describe("every writer stores the normalised schedule", () => {
  const ALIAS = "writer";
  createAgent({ name: "Writer", alias: ALIAS, description: "d", createdAt: 1, userTimezone: "UTC" });
  const base = () =>
    createCronJob(ALIAS, {
      name: "n",
      description: "d",
      schedule: "0 * * * *",
      type: "recurring",
      status: "paused",
      action: { type: "start_session" },
    } as never);

  async function route(method: "post" | "put", body: Record<string, unknown>, jobId = "none") {
    const layer = (agentCronJobsRouter as any).stack.find(
      (entry: any) => entry.route?.path === (method === "post" ? "/" : "/:jobId") && entry.route.methods[method],
    );
    let payload: any;
    let status = 200;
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
    return (await tools.find((t) => t.name === name)!.handler(args as never)).content.map((c) => c.text ?? "").join("");
  }

  it("POST and PUT", async () => {
    const created = await route("post", { name: "n", schedule: " 0/15 * * * *\n", type: "recurring", description: "d", status: "paused" });
    expect(created.status).toBe(201);
    expect(created.body.job.schedule).toBe("0-59/15 * * * *");

    const job = base();
    const updated = await route("put", { schedule: "0 9 * * *\n" }, job.id);
    expect(updated.status).toBe(200);
    expect(getCronJob(ALIAS, job.id)!.schedule).toBe("0 9 * * *");
  });

  it("create_cron_job and update_cron_job", async () => {
    const created = JSON.parse(await tool("create_cron_job", { name: "t", schedule: "0 0/2 * * *\n", prompt: "p" }));
    expect(getCronJob(ALIAS, created.id)!.schedule).toBe("0 0-23/2 * * *");
    scheduler.cancelJob(ALIAS, created.id);

    const job = base();
    await tool("update_cron_job", { jobId: job.id, schedule: "  30 8 * * 1-5  " });
    expect(getCronJob(ALIAS, job.id)!.schedule).toBe("30 8 * * 1-5");
  });

  it("import", () => {
    const entry = { id: "x", name: "n", description: "", schedule: "0/15 * * * *\n", type: "recurring", status: "active", action: { type: "start_session" } };
    expect(validateImportedCronJobs([entry], "UTC")).toEqual([]);
    expect(normalizeImportedCronJob(entry, "new").schedule).toBe("0-59/15 * * * *");
  });

  it("prepareCronSchedule refuses what normalising can't rescue", () => {
    expect(prepareCronSchedule("0 0 30 2 *", "UTC")).toEqual({ ok: false, error: expect.stringMatching(/^schedule "0 0 30 2 \*" is not a valid/) });
    expect(prepareCronSchedule("  \n", "UTC")).toEqual({ ok: false, error: "schedule must be a non-empty string" });
    for (const schedule of OUT_OF_RANGE)
      expect(prepareCronSchedule(schedule, "UTC")).toEqual({ ok: false, error: expect.stringMatching(/^schedule .* is not a valid cron expression/) });
  });
});
