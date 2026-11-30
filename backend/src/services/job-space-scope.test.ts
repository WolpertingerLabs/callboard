/**
 * Where a job's runs land (job-space-scope.ts), not just `defaults.spaceId`:
 * a run with no root card is filed by the requested space when live, else by
 * the folder rules for each step's folder.
 *
 * - The agent tools and the REST routes (an API key) refuse a job whose runs
 *   would land in a space that leaves out a plugin of the writer's space, by
 *   any route: `defaults.folder` or a step's folder matching that space's
 *   folder rule, an unknown or archived `defaults.spaceId`, or a sub-job that
 *   lands there. Controls: a wide space, a session, the job's existing spaces.
 * - At run time, a step whose folder is only known then (an input template)
 *   is filed into the job's own space when its folder would land it in a
 *   narrower one; a folder the definition names stands.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-job-landing-")));
process.env.CALLBOARD_DATA_DIR = join(tmpRoot, "data");
mkdirSync(join(tmpRoot, "data"), { recursive: true });
const narrowDir = join(tmpRoot, "narrow-work");
const wideDir = join(tmpRoot, "wide-work");
for (const d of [narrowDir, wideDir]) mkdirSync(d, { recursive: true });

vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));

const { buildJobManagementTools } = await import("./job-management-tools.js");
const { jobsRouter } = await import("../routes/jobs.js");
const { createSpace, updateSpace } = await import("./space-store.js");
const { createJob, getJob } = await import("./job-store.js");
const runner = await import("./job-runner.js");
const { runLandingSpace } = await import("./job-space-scope.js");

const narrow = createSpace({ name: "Narrow", agentScope: { plugins: ["only"] }, folderRules: [narrowDir] });
const wide = createSpace({ name: "Wide", folderRules: [wideDir] });
const archived = createSpace({ name: "Old" });
updateSpace(archived.id, { archived: true });

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "allow",
  computerControl: "allow",
  sandboxControl: "allow",
};

const tool = buildJobManagementTools({ getCreatedBy: () => ({ kind: "agent", alias: "a" }) as never, via: "chat", getPermissions: () => ALLOW });
const call = (name: string, args: Record<string, unknown>) => tool.find((t) => t.name === name)!.handler(args as never);
const text = (r: { content: unknown[] }) => r.content.map((c) => (c as { text?: string }).text ?? "").join("\n");

let n = 0;
const job = (extra: Record<string, unknown> = {}, steps: Record<string, unknown>[] = [{ id: "s", type: "agent", prompt: "p" }]) => ({
  name: `landing-${++n}`,
  description: "d",
  steps,
  ...extra,
});

/** The three routes into a narrower space the reviewer named, plus a sub-job that lands there. */
const VARIANTS: [string, () => Record<string, unknown>][] = [
  ["defaults.folder matching the narrow space's folder rule", () => job({ defaults: { folder: narrowDir } })],
  ["an unknown defaults.spaceId", () => job({ defaults: { spaceId: "sp_nope", folder: wideDir } })],
  ["an archived defaults.spaceId", () => job({ defaults: { spaceId: archived.id, folder: wideDir } })],
  ["steps[0].folder matching the narrow space's folder rule", () => job({}, [{ id: "s", type: "agent", prompt: "p", folder: narrowDir }])],
  [
    "a sub-job whose runs land in the narrow space",
    () => {
      const child = createJob(job({ defaults: { folder: narrowDir } }) as never, { principal: undefined } as never);
      return job({}, [{ id: "s", type: "job", jobId: child.id }]);
    },
  ],
];

describe("agent tools: a job's runs can't land in a narrower space by any route", () => {
  it.each(VARIANTS)("create_job refuses %s", async (_what, make) => {
    expect(text(await call("create_job", { definition_json: JSON.stringify(make()) }))).toMatch(/Refused/);
  });

  it.each(VARIANTS)("update_job refuses a change to %s", async (_what, make) => {
    const id = JSON.parse(text(await call("create_job", { definition_json: JSON.stringify(job()) }))).jobId;
    const def = { ...make(), name: getJob(id)!.name };
    expect(text(await call("update_job", { jobId: id, definition_json: JSON.stringify(def) }))).toMatch(/Refused/);
  });

  it.each(VARIANTS)("spawn_job (no root card) refuses an operator job with %s", async (_what, make) => {
    const j = createJob(make() as never, { principal: undefined } as never);
    expect(text(await call("spawn_job", { jobId: j.id }))).toMatch(/Refused/);
  });

  it("controls: a wide folder, a live wide space, and an operator job's existing narrow landing kept on update", async () => {
    for (const def of [
      job({ defaults: { folder: wideDir } }),
      job({ defaults: { spaceId: wide.id } }),
      job({}, [{ id: "s", type: "agent", prompt: "p", folder: wideDir }]),
    ])
      expect(JSON.parse(text(await call("create_job", { definition_json: JSON.stringify(def) }))).created).toBe(true);
    const op = createJob(job({ defaults: { folder: narrowDir } }) as never, { principal: undefined } as never);
    const same = { ...job({ defaults: { folder: narrowDir } }), name: op.name, description: "edited" };
    expect(JSON.parse(text(await call("update_job", { jobId: op.id, definition_json: JSON.stringify(same) }))).updated).toBe(true);
  });
});

describe("REST: an API key can't either; a session can", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      res.locals.authMethod = req.get("x-test-auth") === "bearer" ? "bearer" : "session";
      next();
    });
    app.use("/api/jobs", jobsRouter);
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => server.close());
  const rest = (method: string, path: string, auth: "bearer" | "session", body?: unknown) =>
    fetch(`${base}/api/jobs${path}`, { method, headers: { "content-type": "application/json", "x-test-auth": auth }, body: JSON.stringify(body ?? {}) });

  it.each(VARIANTS)("POST, PUT and spawn refuse %s for an API key", async (_what, make) => {
    expect((await rest("POST", "/", "bearer", make())).status).toBe(403);
    const plain = (await (await rest("POST", "/", "bearer", job())).json()).job;
    expect((await rest("PUT", `/${plain.id}`, "bearer", { ...make(), name: plain.name })).status).toBe(403);
    const opJob = createJob(make() as never, { principal: undefined } as never);
    expect((await rest("POST", `/${opJob.id}/spawn`, "bearer", {})).status).toBe(403);
  });

  it("controls: a session may create it, and a wide folder is fine for an API key", async () => {
    expect((await rest("POST", "/", "session", job({ defaults: { folder: narrowDir } }))).status).toBe(201);
    expect((await rest("POST", "/", "bearer", job({ defaults: { folder: wideDir } }))).status).toBe(201);
  });
});

describe("run time: a folder only known when the step runs", () => {
  const sent: { folder?: string; spaceId?: string }[] = [];
  beforeAll(() => {
    runner.setJobRunnerDeps({
      sendMessage: async (params: { folder?: string; spaceId?: string }) => {
        sent.push({ folder: params.folder, spaceId: params.spaceId });
        const emitter = new EventEmitter();
        setImmediate(() => emitter.emit("event", { type: "chat_created", chatId: `chat-${sent.length}` }));
        return emitter;
      },
      stopSession: () => true,
      getActiveSession: () => undefined,
    } as never);
    runner.initJobRunner();
  });
  afterAll(() => runner.shutdownJobRunner());
  const flush = async (pred: () => boolean) => {
    for (let i = 0; i < 600 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(pred()).toBe(true);
  };

  it("a run whose input names a folder in the narrow space is filed into the job's own space instead", async () => {
    const j = createJob(
      job({ inputs: [{ key: "dir", required: true }] }, [{ id: "s", type: "agent", prompt: "p", folder: "{{inputs.dir}}" }]) as never,
      {
        principal: undefined,
      } as never,
    );
    sent.length = 0;
    runner.spawnJobRun(j.id, { dir: narrowDir });
    await flush(() => sent.length > 0);
    expect(sent[0]).toMatchObject({ folder: narrowDir, spaceId: "default" });
  });

  it("controls: a folder the definition names, or a wide input folder, files as the folder rules say", async () => {
    const operator = createJob(job({}, [{ id: "s", type: "agent", prompt: "p", folder: narrowDir }]) as never, { principal: undefined } as never);
    sent.length = 0;
    runner.spawnJobRun(operator.id, {});
    await flush(() => sent.length > 0);
    expect(sent[0]).toMatchObject({ spaceId: narrow.id });
    const templated = createJob(
      job({ inputs: [{ key: "dir", required: true }] }, [{ id: "s", type: "agent", prompt: "p", folder: "{{inputs.dir}}" }]) as never,
      {
        principal: undefined,
      } as never,
    );
    sent.length = 0;
    runner.spawnJobRun(templated.id, { dir: wideDir });
    await flush(() => sent.length > 0);
    expect(sent[0]).toMatchObject({ spaceId: wide.id });
    expect(runLandingSpace(getJob(templated.id)!, narrowDir, "r")).toBe("default");
  });
});

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
