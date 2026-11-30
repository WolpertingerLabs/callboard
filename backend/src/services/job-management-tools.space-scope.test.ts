/**
 * An agent can't file a job's runs into a space that leaves out an app plugin
 * (and so its hooks) that its own chat's space has: create_job, update_job
 * and spawn_job (when the run has no root card) refuse such a
 * `defaults.spaceId`, as the spaces and cards routes refuse an API key
 * (routes/spaces.ts). A space the job already had is left alone, and spaces
 * that keep every plugin are fine.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-job-space-scope-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));
// Starting a run would spawn sessions: recorded instead.
const spawned: string[] = [];
vi.mock("./job-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./job-runner.js")>()),
  spawnJobRun: (jobId: string) => {
    spawned.push(jobId);
    return { runId: "run-1", status: "running", currentStepId: "s" };
  },
}));

const { buildJobManagementTools } = await import("./job-management-tools.js");
const { createSpace } = await import("./space-store.js");
const { chatFileService } = await import("./chat-file-service.js");
const { getJob, createJob } = await import("./job-store.js");

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "allow",
  computerControl: "allow",
  sandboxControl: "allow",
};

const narrow = createSpace({ name: "Narrow", agentScope: { plugins: ["only"] } });
const wide = createSpace({ name: "Wide" });
const narrowChat = chatFileService.createChat("/repos/n", "sess-narrow", JSON.stringify({ spaceId: narrow.id }));

function tools(chatId?: string) {
  const list = buildJobManagementTools({
    getCreatedBy: () => ({ kind: "agent", alias: "a" }) as never,
    via: "chat",
    getPermissions: () => ALLOW,
    ...(chatId && { getChatId: () => chatId }),
  });
  return (name: string, args: Record<string, unknown>) => list.find((t) => t.name === name)!.handler(args as never);
}
const text = (r: { content: unknown[] }) => r.content.map((c) => (c as { text?: string }).text ?? "").join("\n");
let jobN = 0;
const definition = (spaceId?: string, name = `job-${++jobN}`) =>
  JSON.stringify({
    name,
    description: "d",
    steps: [{ id: "s", type: "agent", prompt: "p" }],
    ...(spaceId && { defaults: { spaceId } }),
  });

describe("jobs can't file runs into a space that drops a plugin", () => {
  it("create_job from a chat in the default space (every plugin) refuses a narrower space; a wide one is fine", async () => {
    const call = tools(); // no stored chat: the default space
    expect(text(await call("create_job", { definition_json: definition(narrow.id) }))).toMatch(/leaves out app plugins/);
    const ok = JSON.parse(text(await call("create_job", { definition_json: definition(wide.id) })));
    expect(ok.created).toBe(true);
  });

  it("a chat already in the narrow space may use it (it drops nothing from that chat)", async () => {
    const call = tools(narrowChat.id);
    expect(JSON.parse(text(await call("create_job", { definition_json: definition(narrow.id) }))).created).toBe(true);
  });

  it("update_job refuses a new narrower space but keeps one the job already had", async () => {
    const call = tools();
    const id = JSON.parse(text(await call("create_job", { definition_json: definition() }))).jobId;
    expect(text(await call("update_job", { jobId: id, definition_json: definition(narrow.id, getJob(id)!.name) }))).toMatch(/leaves out app plugins/);
    expect(getJob(id)?.defaults?.spaceId).toBeUndefined();
    // The operator's job, already filed there: an agent's edit that keeps it is fine.
    const operatorJob = createJob(JSON.parse(definition(narrow.id)), { principal: undefined } as never);
    expect(JSON.parse(text(await call("update_job", { jobId: operatorJob.id, definition_json: definition(narrow.id, operatorJob.name) }))).updated).toBe(true);
  });

  it("spawn_job with no root card refuses a job filed into a narrower space; from a chat in that space, or for a wide one, it spawns", async () => {
    const job = createJob(JSON.parse(definition(narrow.id)), { principal: undefined } as never);
    spawned.length = 0;
    expect(text(await tools()("spawn_job", { jobId: job.id }))).toMatch(/leaves out app plugins/);
    expect(spawned).toEqual([]);
    // A chat with a record: the run joins its card and follows its space, so nothing is filed by the job's space.
    await tools(narrowChat.id)("spawn_job", { jobId: job.id });
    const wideJob = createJob(JSON.parse(definition(wide.id)), { principal: undefined } as never);
    await tools()("spawn_job", { jobId: wideJob.id });
    expect(spawned).toEqual([job.id, wideJob.id]);
  });
});
