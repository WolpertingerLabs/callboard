/**
 * Imported cron jobs and triggers, end to end: the real import route, the real
 * cron/trigger stores and the real scheduler and dispatcher, rooted in a temp
 * data dir. Only node-cron's timer (so a test can see and fire tasks) and the
 * agent executor are stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import AdmZip from "adm-zip";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CronJob, Trigger } from "shared";
import { listenRaw, type RawServer } from "./__fixtures__/raw-http.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-import-automation-"));
process.env.CALLBOARD_DATA_DIR = DATA;

interface FakeTask {
  expr: string;
  fire: () => unknown;
  stopped: boolean;
  destroy(): void;
}
const cronStub = vi.hoisted(() => ({ tasks: [] as FakeTask[], failAfter: Infinity }));
vi.mock("node-cron", async (importOriginal) => {
  const actual = await importOriginal<{ default: { validate: (expr: string) => boolean; createTask: unknown } }>();
  return {
    default: {
      validate: actual.default.validate,
      setLogger: () => {},
      // cronScheduleProblem's never-fires probe: a real, never-started task.
      createTask: actual.default.createTask,
      schedule: (expr: string, fire: () => unknown) => {
        if (cronStub.failAfter-- <= 0) throw new Error("timer refused");
        const task: FakeTask = {
          expr,
          fire,
          stopped: false,
          destroy() {
            task.stopped = true;
          },
        };
        cronStub.tasks.push(task);
        return task;
      },
    },
  };
});
const executeAgent = vi.hoisted(() => vi.fn(async (_opts: Record<string, unknown>) => ({ chatId: "chat-1" })));
vi.mock("../services/agent-executor.js", () => ({ executeAgent }));
const effortCheck = vi.hoisted(() => ({ delayMs: 0 }));
vi.mock("../services/reasoning-capabilities.js", () => ({
  assertStoredReasoningEffort: vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, effortCheck.delayMs))),
  assertReasoningEffort: vi.fn(async () => {}),
}));

const { agentExportImportRouter, workspaceFs } = await import("./agent-export-import.js");
const { createAgent } = await import("../services/agent-file-service.js");
const { createCronJob, listCronJobs } = await import("../services/agent-cron-jobs.js");
const { createTrigger, listTriggers } = await import("../services/agent-triggers.js");
const scheduler = await import("../services/cron-scheduler.js");
const { dispatchEvent } = await import("../services/trigger-dispatcher.js");
const { WORKSPACES_DIR } = await import("../utils/paths.js");
const { agentTriggersRouter } = await import("./agent-triggers.js");

let server: RawServer;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/agents", agentExportImportRouter);
  app.use("/api/agents/:alias/triggers", agentTriggersRouter);
  server = await listenRaw(app);
});

afterAll(async () => {
  scheduler.shutdownScheduler();
  await server.close();
  rmSync(DATA, { recursive: true, force: true });
});

beforeEach(() => {
  scheduler.shutdownScheduler();
  cronStub.tasks.length = 0;
  cronStub.failAfter = Infinity;
  effortCheck.delayMs = 0;
  executeAgent.mockClear();
  rmSync(join(DATA, "agents"), { recursive: true, force: true });
  rmSync(WORKSPACES_DIR, { recursive: true, force: true });
});

const agentDir = (alias: string) => join(DATA, "agents", alias);
const liveTasks = () => cronStub.tasks.filter((t) => !t.stopped);

const job = (overrides: Partial<CronJob> = {}): CronJob => ({
  id: "job-1",
  name: "Nightly report",
  schedule: "0 2 * * *",
  type: "recurring",
  status: "active",
  description: "writes the report",
  action: { type: "start_session", prompt: "write the nightly report" },
  ...overrides,
});

const trigger = (overrides: Partial<Trigger> = {}): Trigger => ({
  id: "trigger-1",
  name: "On deploy",
  description: "",
  status: "active",
  filter: { source: "ci", eventType: "deploy", conditions: [{ field: "env", operator: "equals", value: "prod" }] },
  action: { type: "start_session", prompt: "deployed to {{event.data.env}}" },
  triggerCount: 3,
  ...overrides,
});

function archive(alias: string, files: { cron?: unknown; triggers?: unknown; raw?: Record<string, string>; agent?: Record<string, unknown> } = {}): Buffer {
  const zip = new AdmZip();
  zip.addFile("agent.json", Buffer.from(JSON.stringify({ name: "Imported", alias, description: "d", ...files.agent })));
  zip.addFile("workspace/SOUL.md", Buffer.from("# soul\n"));
  if (files.cron !== undefined) zip.addFile("cron-jobs.json", Buffer.from(JSON.stringify(files.cron)));
  if (files.triggers !== undefined) zip.addFile("triggers.json", Buffer.from(JSON.stringify(files.triggers)));
  for (const [name, text] of Object.entries(files.raw ?? {})) zip.addFile(name, Buffer.from(text));
  return zip.toBuffer();
}

async function upload(zip: Buffer): Promise<{ status: number; body: { error?: string; problems?: string[] } }> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(zip)], { type: "application/zip" }), "agent.zip");
  const res = await fetch(`${server.origin}/api/agents/import`, { method: "POST", body: form });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { error?: string; problems?: string[] } };
}

function expectNothingWritten(alias: string): void {
  expect(existsSync(agentDir(alias))).toBe(false);
  expect(existsSync(join(WORKSPACES_DIR, alias))).toBe(false);
  expect(cronStub.tasks).toHaveLength(0);
}

/** A source agent with one user job and one trigger, scheduled the way the daemon does at startup. */
function makeSourceAgent(alias: string): { userJob: CronJob } {
  createAgent({ name: "Source", alias, description: "d", createdAt: 1 });
  const userJob = createCronJob(alias, { ...job(), id: undefined } as unknown as Omit<CronJob, "id">);
  createTrigger(alias, { ...trigger(), id: undefined } as unknown as Omit<Trigger, "id">);
  scheduler.scheduleAgentJobs(alias, true);
  return { userJob };
}

describe("agent import: malformed automation is refused with nothing written", () => {
  it.each([
    ["cron-jobs.json that is an object", { cron: { not: "an array" } }],
    ["cron-jobs.json that is not JSON", { raw: { "cron-jobs.json": "{ nope" } }],
    ["a cron job with an invalid schedule", { cron: [job({ schedule: "every tuesday" })] }],
    ["a cron job with no action", { cron: [{ ...job(), action: undefined }] }],
    ["a cron job with an unknown status", { cron: [job({ status: "running" as CronJob["status"] })] }],
    ["two cron jobs sharing an id", { cron: [job(), job({ name: "Other" })] }],
    ["a null cron entry", { cron: [null] }],
    ["triggers.json that is an object", { triggers: { not: "an array" } }],
    ["a trigger with no filter", { triggers: [{ ...trigger(), filter: undefined }] }],
    ["a trigger condition with a numeric field", { triggers: [trigger({ filter: { conditions: [{ field: 3 as unknown as string, operator: "exists" }] } })] }],
    ["a trigger with an invalid regex", { triggers: [trigger({ filter: { conditions: [{ field: "x", operator: "matches", value: "(" }] } })] }],
    ["a trigger with a nested-quantifier regex", { triggers: [trigger({ filter: { conditions: [{ field: "x", operator: "matches", value: "^(a+)+$" }] } })] }],
    ["a trigger with a backreference regex", { triggers: [trigger({ filter: { conditions: [{ field: "x", operator: "matches", value: "(a)\\1" }] } })] }],
    ["an agent.json with an invalid time zone", { cron: [job()], agent: { userTimezone: "Not/AZone" } }],
    ["a trigger with a bad debounce window", { triggers: [trigger({ debounce: { enabled: true, windowMs: 5 } })] }],
    ["valid cron jobs but a malformed triggers.json", { cron: [job()], triggers: [{ id: "t" }] }],
  ])("%s", async (_label, files) => {
    const { status, body } = await upload(archive("probe", files));
    expect(status).toBe(400);
    expect(body.error).toMatch(/^Import refused: /);
    expectNothingWritten("probe");
  });
});

describe("agent import: a failure after the agent is created rolls everything back", () => {
  it("a scheduling failure removes the agent, its automation and its workspace, and leaves no task running", async () => {
    cronStub.failAfter = 1; // the imported job schedules, the first default job does not
    const { status } = await upload(archive("probe", { cron: [job()], triggers: [trigger()] }));
    expect(status).toBe(500);
    expect(existsSync(agentDir("probe"))).toBe(false);
    expect(existsSync(join(WORKSPACES_DIR, "probe"))).toBe(false);
    expect(cronStub.tasks).toHaveLength(1);
    expect(liveTasks()).toHaveLength(0);
  });

  it("a data dir that already existed (without agent.json) is put back as it was", async () => {
    mkdirSync(agentDir("probe"), { recursive: true });
    writeFileSync(join(agentDir("probe"), "triggers.json"), "[]");
    writeFileSync(join(agentDir("probe"), "notes.txt"), "keep me");
    cronStub.failAfter = 0;
    const { status } = await upload(archive("probe", { cron: [job()], triggers: [trigger()] }));
    expect(status).toBe(500);
    expect(readdirSync(agentDir("probe")).sort()).toEqual(["notes.txt", "triggers.json"]);
    expect(readFileSync(join(agentDir("probe"), "triggers.json"), "utf8")).toBe("[]");
    expect(liveTasks()).toHaveLength(0);
  });
});

describe("agent import: cloning an agent", () => {
  it("gives every job and trigger a new id and never cancels the source agent's tasks", async () => {
    const { userJob } = makeSourceAgent("source");
    const sourceTasks = liveTasks();
    expect(sourceTasks).toHaveLength(3); // the user job plus both defaults

    // Export the source and import it under a new alias: the ordinary clone.
    const exported = Buffer.from(await (await fetch(`${server.origin}/api/agents/source/export`)).arrayBuffer());
    const zip = new AdmZip();
    for (const entry of new AdmZip(exported).getEntries()) {
      const data = entry.entryName === "agent.json" ? Buffer.from(JSON.stringify({ name: "Clone", alias: "clone", description: "d" })) : entry.getData();
      zip.addFile(entry.entryName, data);
    }
    expect(zip.getEntries().map((e) => e.entryName)).toEqual(expect.arrayContaining(["cron-jobs.json", "triggers.json"]));
    const { status, body } = await upload(zip.toBuffer());
    expect(body.error).toBeUndefined();
    expect(status).toBe(201);

    expect(sourceTasks.every((t) => !t.stopped)).toBe(true);
    expect(liveTasks()).toHaveLength(6);

    const sourceIds = new Set([...listCronJobs("source").map((j) => j.id), ...listTriggers("source").map((t) => t.id)]);
    const cloneJobs = listCronJobs("clone");
    const cloneTriggers = listTriggers("clone");
    expect(cloneJobs).toHaveLength(3);
    expect(cloneTriggers).toHaveLength(1);
    for (const { id } of [...cloneJobs, ...cloneTriggers]) expect(sourceIds.has(id)).toBe(false);
    for (const j of cloneJobs) expect(scheduler.isJobScheduled("clone", j.id)).toBe(true);
    expect(scheduler.isJobScheduled("source", userJob.id)).toBe(true);
  });
});

describe("agent import: positive control", () => {
  it("imports cron jobs and triggers that then run", async () => {
    const { status } = await upload(archive("probe", { cron: [job({ lastRun: 5, nextRun: 6 })], triggers: [trigger({ lastTriggered: 7 })] }));
    expect(status).toBe(201);

    const jobs = listCronJobs("probe");
    const imported = jobs.find((j) => j.name === "Nightly report")!;
    expect(imported.id).not.toBe("job-1");
    expect(imported.lastRun).toBeUndefined();
    expect(
      jobs
        .filter((j) => j.isDefault)
        .map((j) => j.name)
        .sort(),
    ).toEqual(["Heartbeat", "Memory Consolidation"]);
    expect(liveTasks()).toHaveLength(3);
    for (const j of jobs) expect(scheduler.isJobScheduled("probe", j.id)).toBe(true);

    const [importedTrigger] = listTriggers("probe");
    expect(importedTrigger.id).not.toBe("trigger-1");
    expect(importedTrigger.triggerCount).toBe(0);
    expect(importedTrigger.lastTriggered).toBeUndefined();

    // The imported job's timer fires the agent with its prompt.
    const task = liveTasks().find((t) => t.expr === "0 2 * * *")!;
    await task.fire();
    expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ agentAlias: "probe", prompt: "write the nightly report", triggeredBy: "cron" }));

    // The imported trigger fires on a matching event.
    executeAgent.mockClear();
    dispatchEvent({ id: 1, source: "ci", eventType: "deploy", receivedAt: new Date().toISOString(), data: { env: "prod" } } as never);
    expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ agentAlias: "probe", prompt: "deployed to prod", triggeredBy: "trigger" }));
  });

  it("an archive that arrives disabled is imported but not scheduled", async () => {
    const zip = new AdmZip(archive("probe", { cron: [job()] }));
    zip.updateFile("agent.json", Buffer.from(JSON.stringify({ name: "Imported", alias: "probe", description: "d", enabled: false })));
    expect((await upload(zip.toBuffer())).status).toBe(201);
    expect(listCronJobs("probe")).toHaveLength(3);
    expect(cronStub.tasks).toHaveLength(0);
  });
});

describe("scheduler: jobs are keyed by (agent, job id)", () => {
  it("the same job id on two agents schedules, runs and cancels independently", () => {
    for (const alias of ["aa", "bb"]) createAgent({ name: alias, alias, description: "d", createdAt: 1 });
    expect(scheduler.scheduleJob("aa", job())).toBe(true);
    const [aaTask] = liveTasks();
    expect(scheduler.scheduleJob("bb", job())).toBe(true);
    expect(aaTask.stopped).toBe(false);
    expect(liveTasks()).toHaveLength(2);

    scheduler.cancelJob("bb", "job-1");
    expect(aaTask.stopped).toBe(false);
    expect(scheduler.isJobScheduled("aa", "job-1")).toBe(true);
    expect(scheduler.isJobScheduled("bb", "job-1")).toBe(false);

    scheduler.cancelAllJobsForAgent("bb");
    expect(aaTask.stopped).toBe(false);
  });
});

describe("a corrupt automation file on disk affects only its own agent", () => {
  function corruptAgent(alias: string, file: "cron-jobs.json" | "triggers.json", text: string): void {
    createAgent({ name: alias, alias, description: "d", createdAt: 1 });
    writeFileSync(join(agentDir(alias), file), text);
  }

  it.each([
    ["an object", '{"not":"an array"}'],
    ["invalid JSON", "{ nope"],
  ])("initScheduler still schedules every other agent when one cron-jobs.json is %s, and leaves that file alone", (_label, text) => {
    corruptAgent("broken", "cron-jobs.json", text);
    makeSourceAgent("healthy");
    scheduler.shutdownScheduler();
    cronStub.tasks.length = 0;

    scheduler.initScheduler();
    expect(listCronJobs("healthy").every((j) => scheduler.isJobScheduled("healthy", j.id))).toBe(true);
    expect(liveTasks()).toHaveLength(3);
    expect(listCronJobs("broken")).toEqual([]);
    expect(readFileSync(join(agentDir("broken"), "cron-jobs.json"), "utf8")).toBe(text);
    expect(() => createCronJob("broken", job())).toThrow(/corrupt/);
    expect(readFileSync(join(agentDir("broken"), "cron-jobs.json"), "utf8")).toBe(text);
  });

  it("malformed entries are skipped while the file's good entries still run", () => {
    createAgent({ name: "mixed", alias: "mixed", description: "d", createdAt: 1 });
    const good = job({ id: "good" });
    writeFileSync(join(agentDir("mixed"), "cron-jobs.json"), JSON.stringify([null, 7, { id: "x", schedule: 5 }, good, job({ id: "good", name: "dup" })]));
    scheduler.initScheduler();
    expect(scheduler.isJobScheduled("mixed", "good")).toBe(true);
    // Defaults were added, and the malformed entries are kept on disk for repair.
    const stored = JSON.parse(readFileSync(join(agentDir("mixed"), "cron-jobs.json"), "utf8")) as unknown[];
    expect(stored.slice(0, 3)).toEqual([null, 7, { id: "x", schedule: 5 }]);
    expect(listCronJobs("mixed").map((j) => j.name)).toEqual(["Nightly report", "Heartbeat", "Memory Consolidation"]);
  });

  it("dispatchEvent still reaches every other agent when one triggers.json is corrupt", () => {
    corruptAgent("aa-broken", "triggers.json", '{"not":"an array"}');
    createAgent({ name: "zz", alias: "zz-broken-entries", description: "d", createdAt: 1 });
    writeFileSync(
      join(agentDir("zz-broken-entries"), "triggers.json"),
      JSON.stringify([{ id: "t", status: "active", filter: { conditions: [{ field: 1 }] }, action: {} }]),
    );
    makeSourceAgent("healthy");

    dispatchEvent({ id: 1, source: "ci", eventType: "deploy", receivedAt: new Date().toISOString(), data: { env: "prod" } } as never);
    expect(executeAgent).toHaveBeenCalledTimes(1);
    expect(executeAgent).toHaveBeenCalledWith(expect.objectContaining({ agentAlias: "healthy" }));
  });
});

describe("agent import: concurrent imports of one alias", () => {
  it("exactly one succeeds, and only the winner's jobs are scheduled", async () => {
    effortCheck.delayMs = 50; // both requests are inside the effort check at once
    const withEffort = (prompt: string) => [job({ action: { type: "start_session", prompt, provider: "codex", effort: "high" } })];
    const results = await Promise.all([upload(archive("race", { cron: withEffort("first") })), upload(archive("race", { cron: withEffort("second") }))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);

    const stored = listCronJobs("race");
    expect(stored).toHaveLength(3);
    expect(liveTasks()).toHaveLength(3);
    for (const j of stored) expect(scheduler.isJobScheduled("race", j.id)).toBe(true);

    // Every live task runs a stored job: fire them all and check the prompts.
    for (const task of liveTasks()) await task.fire();
    const winnerPrompt = stored.find((j) => !j.isDefault)!.action.prompt;
    const fired = executeAgent.mock.calls.map(([opts]) => opts.prompt as string);
    expect(fired).toContain(winnerPrompt);
    expect(fired).not.toContain(winnerPrompt === "first" ? "second" : "first");
  });
});

describe("agent import: size, time zone and data-dir checks", () => {
  it("refuses an automation file over the byte cap", async () => {
    const random = (n: number) =>
      Array.from({ length: n }, () => Math.random().toString(36).slice(2))
        .join("")
        .slice(0, n);
    const cron = Array.from({ length: 6 }, (_, i) => job({ id: `j${i}`, action: { type: "start_session", prompt: random(190_000) } }));
    const { status, body } = await upload(archive("probe", { cron }));
    expect(status).toBe(400);
    expect(body.error).toMatch(/limit is 1048576/);
    expectNothingWritten("probe");
  });

  it("imports an agent with a valid time zone", async () => {
    expect((await upload(archive("probe", { cron: [job()], agent: { userTimezone: "Europe/London" } }))).status).toBe(201);
    expect(liveTasks()).toHaveLength(3);
  });

  it("refuses to adopt a leftover data dir holding a symlink, and never follows it", async () => {
    const outside = mkdtempSync(join(tmpdir(), "callboard-import-automation-outside-"));
    try {
      writeFileSync(join(outside, "victim.json"), "untouched");
      mkdirSync(agentDir("probe"), { recursive: true });
      symlinkSync(join(outside, "victim.json"), join(agentDir("probe"), "cron-jobs.json"));
      const { status } = await upload(archive("probe", { cron: [job()] }));
      expect(status).toBe(400);
      expect(readFileSync(join(outside, "victim.json"), "utf8")).toBe("untouched");
      expect(existsSync(join(agentDir("probe"), "agent.json"))).toBe(false);
      expect(cronStub.tasks).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a rollback of a new data dir leaves anything unexpected in place rather than deleting recursively", async () => {
    cronStub.failAfter = 0;
    const unlink = workspaceFs.unlinkSync;
    // Something else appears in the dir mid-import (simulated at the first rollback unlink).
    let planted = false;
    workspaceFs.unlinkSync = ((path: string) => {
      if (!planted && path.startsWith(agentDir("probe"))) {
        planted = true;
        writeFileSync(join(agentDir("probe"), "stray.txt"), "stray");
      }
      return unlink(path);
    }) as typeof unlink;
    try {
      expect((await upload(archive("probe", { cron: [job()] }))).status).toBe(500);
    } finally {
      workspaceFs.unlinkSync = unlink;
    }
    expect(readdirSync(agentDir("probe"))).toEqual(["stray.txt"]);
  });
});

describe("trigger routes refuse unsafe regexes", () => {
  const post = (alias: string, body: unknown, method = "POST", id = "") =>
    fetch(`${server.origin}/api/agents/${alias}/triggers${id}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it.each(["^(a+)+$", "(x|x)*y", "(a)\\1", "("])("refuses %s on create and on update", async (pattern) => {
    createAgent({ name: "t", alias: "tr", description: "d", createdAt: 1 });
    const filter = { conditions: [{ field: "x", operator: "matches", value: pattern }] };
    const created = await post("tr", { name: "n", filter });
    expect(created.status).toBe(400);
    expect(listTriggers("tr")).toEqual([]);

    const ok = await post("tr", { name: "n", filter: { conditions: [{ field: "x", operator: "matches", value: "^deploy-[a-z]+$" }] } });
    expect(ok.status).toBe(201);
    const { trigger: saved } = (await ok.json()) as { trigger: Trigger };
    const updated = await post("tr", { filter }, "PUT", `/${saved.id}`);
    expect(updated.status).toBe(400);
    expect(getTriggerFilter("tr", saved.id)).toEqual({ conditions: [{ field: "x", operator: "matches", value: "^deploy-[a-z]+$" }] });
  });

  const getTriggerFilter = (alias: string, id: string) => listTriggers(alias).find((t) => t.id === id)?.filter;

  it("a stored unsafe pattern (from before the check) never runs, and dispatch carries on", () => {
    createAgent({ name: "t", alias: "tr", description: "d", createdAt: 1 });
    writeFileSync(
      join(agentDir("tr"), "triggers.json"),
      JSON.stringify([trigger({ filter: { conditions: [{ field: "body", operator: "matches", value: "^(a+)+$" }] } })]),
    );
    const started = Date.now();
    dispatchEvent({ id: 1, source: "ci", eventType: "deploy", receivedAt: new Date().toISOString(), data: { body: "a".repeat(40) + "!" } } as never);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(executeAgent).not.toHaveBeenCalled();
  });
});
