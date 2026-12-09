/**
 * The tools that start or schedule work on a chat's behalf carry the chat's
 * API profile (api-profile-choice.ts): `spawn_job` from a chat or from an
 * agent session records it on the run, and the agent tools (`deploy_agent`,
 * `talk_to_agent`, `create_cron_job`, `create_trigger`) keep a named profile's
 * content on it, refusing a session on another engine unless the caller names
 * a profile.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-profile-tools-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

// callboard-tools imports claude.ts, which registers itself back at load; the
// spec only reaches it for the active-session guard.
vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));

const { buildCallboardToolsSpec, setCallboardMessageSender } = await import("./callboard-tools.js");
const { buildAgentToolsSpec, setMessageSender } = await import("./agent-tools.js");
const { setExecutorMessageSender } = await import("./agent-executor.js");
const store = await import("./job-store.js");
const runner = await import("./job-runner.js");
const { createApiProfile, updateApiProfile } = await import("./api-profiles.js");
const { createAgent } = await import("./agent-file-service.js");
const { listCronJobs } = await import("./agent-cron-jobs.js");
const { listTriggers } = await import("./agent-triggers.js");

const ALLOW_ALL = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" } as never;

/** Every session the tools started, by the options they passed. */
let sent: Array<Record<string, unknown>> = [];
const fakeSend = async (opts: unknown) => {
  sent.push(opts as Record<string, unknown>);
  const emitter = new EventEmitter();
  const chatId = `chat-${sent.length}`;
  setImmediate(() => emitter.emit("event", { type: "chat_created", chatId }));
  // Later: talk_to_agent listens for the end only once the chat exists.
  setTimeout(() => emitter.emit("event", { type: "done" }), 30);
  return emitter;
};
runner.setJobRunnerDeps({ sendMessage: fakeSend as never, stopSession: () => true, getActiveSession: () => undefined });
runner.initJobRunner();
setMessageSender(fakeSend as never);
setCallboardMessageSender(fakeSend as never);
setExecutorMessageSender(fakeSend as never);

createAgent({ name: "Writer", alias: "writer", description: "d", createdAt: 0 });
createAgent({ name: "Helper", alias: "helper", description: "d", createdAt: 0 });
const hipaa = createApiProfile("claude-code", { name: "Tools HIPAA" });
const codexPartner = createApiProfile("codex", { name: "Tools codex partner" });
const openProfile = createApiProfile("claude-code", { name: "Tools open" });
updateApiProfile("claude-code", openProfile.id, { contentPolicy: "open" });
// HIPAA (contained, the default for a new profile) allows its own Codex partner, nothing else.
updateApiProfile("claude-code", hipaa.id, { allowedHandoffProfiles: [{ provider: "codex", id: codexPartner.id }] });
store.createJob({ id: "op", name: "op", steps: [{ id: "work", type: "agent", prompt: "Do it", folder: dataDir }] } as never);

type Tool = { name: string; handler: (args: never) => Promise<{ content: Array<{ text?: string }> }> };
const call = async (tools: Tool[], name: string, args: Record<string, unknown>) => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await tool.handler(args as never)).content.map((c) => c.text ?? "").join("");
};
const chatTools = (apiProfileId: string) =>
  buildCallboardToolsSpec(() => "caller-chat", undefined, { provider: "claude-code", apiProfileId, getPermissions: () => ALLOW_ALL }).tools as Tool[];
const agentTools = (apiProfileId: string) =>
  buildAgentToolsSpec("writer", () => "agent-chat", { provider: "claude-code", apiProfileId, getPermissions: () => ALLOW_ALL }).tools as Tool[];

async function flush(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 600 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!predicate()) throw new Error("condition not met");
}

beforeEach(() => {
  sent = [];
});

describe("spawn_job records the caller's profile on the run", () => {
  it.each([
    ["a chat", chatTools],
    ["an agent session", agentTools],
  ])("from %s", async (_who, tools) => {
    const text = await call(tools(hipaa.id), "spawn_job", { jobId: "op" });
    const runId = (JSON.parse(text) as { runId: string }).runId;
    expect(store.getRun(runId)!.spawnApiProfile).toEqual({ provider: "claude-code", apiProfileId: hipaa.id });
    await flush(() => sent.length > 0);
    expect(sent[0]).toMatchObject({ apiProfile: hipaa.id });
  });
});

describe("agent tools from a chat on a named profile", () => {
  it("deploy_agent and talk_to_agent inherit it on the same engine", async () => {
    await call(agentTools(hipaa.id), "deploy_agent", { targetAlias: "helper", prompt: "go" });
    await call(agentTools(hipaa.id), "talk_to_agent", { targetAlias: "helper", message: "hi" });
    expect(sent).toHaveLength(2);
    for (const opts of sent) expect(opts).toMatchObject({ apiProfile: hipaa.id });
  });

  it("refuse a session on another engine unless a profile is named", async () => {
    for (const [name, args] of [
      ["deploy_agent", { targetAlias: "helper", prompt: "go", provider: "codex" }],
      ["talk_to_agent", { targetAlias: "helper", message: "hi", provider: "codex" }],
    ] as const) {
      expect(await call(agentTools(hipaa.id), name, args)).toMatch(/api_profile_handoff_refused/);
    }
    expect(sent).toEqual([]);
  });

  it("create_cron_job and create_trigger are stamped with the chat's engine and profile", async () => {
    await call(agentTools(hipaa.id), "create_cron_job", { name: "nightly", schedule: "0 3 * * *", prompt: "p" });
    expect(listCronJobs("writer").at(-1)!.action).toMatchObject({ provider: "claude-code", apiProfile: hipaa.id });
    await call(agentTools(hipaa.id), "create_trigger", { name: "t", source: "github", prompt: "p" });
    expect(listTriggers("writer").at(-1)!.action).toMatchObject({ provider: "claude-code", apiProfile: hipaa.id });
  });

  it("generate_theme is refused (it runs on the active profile, for no chat)", async () => {
    expect(await call(agentTools(hipaa.id), "generate_theme", { name: "x", description: "y" })).toMatch(/named API profile/);
  });

  it("unchanged from a chat on Default", async () => {
    await call(agentTools("default"), "deploy_agent", { targetAlias: "helper", prompt: "go", provider: "codex" });
    expect(sent[0]).toMatchObject({ provider: "codex", apiProfile: "default" });
    await call(agentTools("default"), "create_cron_job", { name: "plain", schedule: "0 3 * * *", prompt: "p" });
    expect(listCronJobs("writer").at(-1)!.action).toEqual({ type: "start_session", prompt: "p" });
  });
});

describe("a contained profile keeps an agent's hand-offs on it", () => {
  it("an explicit other profile is refused for every session-starting tool; nothing is sent", async () => {
    const refused = [
      await call(chatTools(hipaa.id), "start_chat_session", { prompt: "p", folder: dataDir, apiProfile: "default" }),
      await call(agentTools(hipaa.id), "deploy_agent", { targetAlias: "helper", prompt: "go", apiProfile: "default" }),
      await call(agentTools(hipaa.id), "talk_to_agent", { targetAlias: "helper", message: "hi", provider: "codex", apiProfile: "default" }),
    ];
    for (const text of refused) expect(text).toMatch(/api_profile_contained/);
    expect(sent).toEqual([]);
  });

  it("its own profile and the profiles it allows are fine; an open profile allows any", async () => {
    await call(agentTools(hipaa.id), "deploy_agent", { targetAlias: "helper", prompt: "go", apiProfile: hipaa.id });
    await call(agentTools(hipaa.id), "deploy_agent", { targetAlias: "helper", prompt: "go", provider: "codex", apiProfile: codexPartner.id });
    await call(agentTools(openProfile.id), "deploy_agent", { targetAlias: "helper", prompt: "go", provider: "codex", apiProfile: "default" });
    expect(sent.map((o) => [o.provider, o.apiProfile])).toEqual([
      ["claude-code", hipaa.id],
      ["codex", codexPartner.id],
      ["codex", "default"],
    ]);
  });

  it("create_job refuses a step naming a profile it doesn't allow", async () => {
    const def = (apiProfile: string, provider = "claude-code") =>
      JSON.stringify({
        id: `c-${apiProfile}-${provider}`,
        name: `c ${apiProfile} ${provider}`,
        steps: [{ id: "s", type: "agent", prompt: "x", folder: dataDir, provider, apiProfile }],
      });
    expect(await call(chatTools(hipaa.id), "create_job", { definition_json: def("default") })).toMatch(/api_profile_contained/);
    expect(await call(chatTools(hipaa.id), "create_job", { definition_json: def(codexPartner.id, "codex") })).toMatch(/"created":true/);
    expect(await call(chatTools("default"), "create_job", { definition_json: def("default") })).toMatch(/"created":true/);
    // update_job too: rewriting the allowed job to point at Default is refused.
    expect(await call(chatTools(hipaa.id), "update_job", { jobId: `c-${codexPartner.id}-codex`, definition_json: def("default") })).toMatch(
      /api_profile_contained/,
    );
  });

  it("a job step on a profile it doesn't allow fails at run time, even in a job someone else wrote", async () => {
    store.createJob({
      id: "to-default",
      name: "to default",
      steps: [{ id: "work", type: "agent", prompt: "Do it", folder: dataDir, apiProfile: "default" }],
    } as never);
    const runId = (JSON.parse(await call(chatTools(hipaa.id), "spawn_job", { jobId: "to-default" })) as { runId: string }).runId;
    await flush(() => store.getRun(runId)?.status === "failed");
    expect(JSON.stringify(store.getRun(runId))).toMatch(/api_profile_contained|keeps its content on that profile/);
    expect(sent).toEqual([]);
  });
});
