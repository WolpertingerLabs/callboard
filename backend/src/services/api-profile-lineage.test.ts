/**
 * Content lineage (`contentOrigin`) and the read side of `contentPolicy`.
 *
 * - A chat an agent starts from a chat bound to a contained profile records
 *   that profile as its `contentOrigin`, and every later agent hand-off from
 *   it must satisfy the origin's policy too: HIPAA → X (open, allowed by
 *   HIPAA) → Default is refused at the second hop, by the session tools and by
 *   job steps.
 * - MCP tools that return another chat's content (read_session_messages,
 *   get_chat_tree, search_chats) refuse or omit a chat on a contained profile,
 *   or carrying a contained origin, unless the caller is on that profile or
 *   one it allows.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiProfileRef } from "shared";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-profile-lineage-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

vi.mock("./claude.js", () => ({ getActiveSession: () => undefined, hasPendingRequest: () => false, getPendingRequest: () => null }));
// The search itself is chat-query.ts's (and its tests'); here, every stored chat matches, and the tool's filter is what's under test.
vi.mock("./chat-query.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chat-query.js")>();
  const { chatFileService: files } = await import("./chat-file-service.js");
  return {
    ...real,
    searchChats: async () => ({
      chats: files.getAllChats().map((c) => ({ chatId: c.id, title: JSON.parse(c.metadata || "{}").title ?? null })),
      total: files.getAllChats().length,
    }),
  };
});

const { buildCallboardToolsSpec, setCallboardMessageSender } = await import("./callboard-tools.js");
const { buildAgentToolsSpec, setMessageSender } = await import("./agent-tools.js");
const { setExecutorMessageSender } = await import("./agent-executor.js");
const store = await import("./job-store.js");
const runner = await import("./job-runner.js");
const { createApiProfile, updateApiProfile } = await import("./api-profiles.js");
const { createAgent } = await import("./agent-file-service.js");
const { chatFileService } = await import("./chat-file-service.js");

const ALLOW_ALL = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" } as never;

let sent: Array<Record<string, unknown>> = [];
const fakeSend = async (opts: unknown) => {
  sent.push(opts as Record<string, unknown>);
  const emitter = new EventEmitter();
  setImmediate(() => emitter.emit("event", { type: "chat_created", chatId: `chat-${sent.length}` }));
  setTimeout(() => emitter.emit("event", { type: "done" }), 30);
  return emitter;
};
runner.setJobRunnerDeps({ sendMessage: fakeSend as never, stopSession: () => true, getActiveSession: () => undefined });
runner.initJobRunner();
setMessageSender(fakeSend as never);
setExecutorMessageSender(fakeSend as never);
setCallboardMessageSender(fakeSend as never);

createAgent({ name: "Helper", alias: "helper", description: "d", createdAt: 0 });
const hipaa = createApiProfile("claude-code", { name: "Lineage HIPAA" });
const x = createApiProfile("claude-code", { name: "Lineage X" });
updateApiProfile("claude-code", x.id, { contentPolicy: "open" });
// HIPAA (contained) allows X; X (open) would allow anything on its own.
updateApiProfile("claude-code", hipaa.id, { allowedHandoffProfiles: [{ provider: "claude-code", id: x.id }] });
const HIPAA_ORIGIN: ApiProfileRef = { provider: "claude-code", id: hipaa.id };

type Tool = { name: string; handler: (args: never) => Promise<{ content: Array<{ text?: string }> }> };
const call = async (tools: Tool[], name: string, args: Record<string, unknown>) => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await tool.handler(args as never)).content.map((c) => c.text ?? "").join("");
};
const chatTools = (apiProfileId: string, contentOrigin?: ApiProfileRef, callerChatId = "caller-chat") =>
  buildCallboardToolsSpec(() => callerChatId, undefined, {
    provider: "claude-code",
    apiProfileId,
    ...(contentOrigin && { contentOrigin }),
    getPermissions: () => ALLOW_ALL,
  }).tools as Tool[];
const agentTools = (apiProfileId: string, contentOrigin?: ApiProfileRef) =>
  buildAgentToolsSpec("helper", () => "agent-chat", {
    provider: "claude-code",
    apiProfileId,
    ...(contentOrigin && { contentOrigin }),
    getPermissions: () => ALLOW_ALL,
  }).tools as Tool[];

async function flush(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 600 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!predicate()) throw new Error("condition not met");
}

beforeEach(() => {
  sent = [];
});

describe("contentOrigin: a contained profile's policy follows its content", () => {
  it("a hand-off from a contained chat records the origin; from an open or Default chat, none", async () => {
    await call(agentTools(hipaa.id), "deploy_agent", { targetAlias: "helper", prompt: "go", apiProfile: x.id });
    await call(chatTools(hipaa.id), "start_chat_session", { prompt: "p", folder: dataDir, apiProfile: x.id });
    expect(sent.map((o) => o.contentOrigin)).toEqual([HIPAA_ORIGIN, HIPAA_ORIGIN]);
    sent = [];
    await call(agentTools(x.id), "deploy_agent", { targetAlias: "helper", prompt: "go" });
    await call(agentTools("default"), "deploy_agent", { targetAlias: "helper", prompt: "go" });
    expect(sent.map((o) => o.contentOrigin)).toEqual([undefined, undefined]);
    // A chat that already has an origin passes it on unchanged.
    sent = [];
    await call(agentTools(x.id, HIPAA_ORIGIN), "deploy_agent", { targetAlias: "helper", prompt: "go" });
    expect(sent[0].contentOrigin).toEqual(HIPAA_ORIGIN);
  });

  it("HIPAA → X (open) → Default is refused at the second hop", async () => {
    for (const text of [
      await call(agentTools(x.id, HIPAA_ORIGIN), "deploy_agent", { targetAlias: "helper", prompt: "go", apiProfile: "default" }),
      await call(chatTools(x.id, HIPAA_ORIGIN), "start_chat_session", { prompt: "p", folder: dataDir, apiProfile: "default" }),
    ]) {
      expect(text).toMatch(/api_profile_contained/);
      expect(text).toMatch(/Lineage HIPAA/);
    }
    expect(sent).toEqual([]);
    // Control: the same hop from an X chat with no contained origin is allowed (X is open).
    await call(agentTools(x.id), "deploy_agent", { targetAlias: "helper", prompt: "go", apiProfile: "default" });
    expect(sent).toHaveLength(1);
  });

  it("a job spawned from such a chat carries the origin; a step on a profile the origin doesn't allow fails", async () => {
    store.createJob({
      id: "lineage-to-default",
      name: "lineage",
      steps: [{ id: "work", type: "agent", prompt: "x", folder: dataDir, apiProfile: "default" }],
    } as never);
    const runId = (JSON.parse(await call(chatTools(x.id, HIPAA_ORIGIN), "spawn_job", { jobId: "lineage-to-default" })) as { runId: string }).runId;
    expect(store.getRun(runId)!.spawnApiProfile).toMatchObject({ apiProfileId: x.id, contentOrigin: HIPAA_ORIGIN });
    await flush(() => store.getRun(runId)?.status === "failed");
    expect(sent).toEqual([]);
  });

  it("a Default chat carrying a contained origin can't save a job naming a profile the origin doesn't allow", async () => {
    const def = JSON.stringify({
      id: "origin-save",
      name: "origin save",
      steps: [{ id: "s", type: "agent", prompt: "x", folder: dataDir, apiProfile: "default" }],
    });
    expect(await call(chatTools("default", HIPAA_ORIGIN), "create_job", { definition_json: def })).toMatch(/api_profile_contained/);
    expect(await call(chatTools("default"), "create_job", { definition_json: def })).toMatch(/"created":true/);
  });

  it("agent-saved automations carry the origin", async () => {
    await call(agentTools(x.id, HIPAA_ORIGIN), "create_cron_job", { name: "n", schedule: "0 3 * * *", prompt: "p" });
    const { listCronJobs } = await import("./agent-cron-jobs.js");
    expect(listCronJobs("helper").at(-1)!.action).toMatchObject({ provider: "claude-code", apiProfile: x.id, contentOrigin: HIPAA_ORIGIN });
  });

  it("continue_chat stays within one lineage", async () => {
    const plainX = chatFileService.createChat(dataDir, "s-plain-x", JSON.stringify({ apiProfileId: x.id }));
    const boundX = chatFileService.createChat(dataDir, "s-bound-x", JSON.stringify({ apiProfileId: x.id, contentOrigin: HIPAA_ORIGIN }));
    // From an X chat bound to HIPAA into an X chat that isn't: refused (the content would lose its lineage).
    expect(await call(chatTools(x.id, HIPAA_ORIGIN), "continue_chat", { chatId: plainX.id, prompt: "p" })).toMatch(/api_profile_handoff_refused/);
    // Into one bound the same way: fine.
    expect(await call(chatTools(x.id, HIPAA_ORIGIN), "continue_chat", { chatId: boundX.id, prompt: "p" })).toMatch(/continued/);
  });
});

describe("reading another chat's content", () => {
  const hipaaChat = chatFileService.createChat(dataDir, "s-read-hipaa", JSON.stringify({ apiProfileId: hipaa.id, title: "LINEAGE-SECRET hipaa title" }));
  const boundX = chatFileService.createChat(
    dataDir,
    "s-read-bound",
    JSON.stringify({ apiProfileId: x.id, contentOrigin: HIPAA_ORIGIN, title: "LINEAGE-SECRET bound title" }),
  );
  const plain = chatFileService.createChat(dataDir, "s-read-plain", JSON.stringify({ title: "LINEAGE-plain title" }));

  it("read_session_messages refuses a contained (or contained-origin) chat to a caller its profile doesn't allow", async () => {
    for (const target of [hipaaChat.id, boundX.id]) {
      expect(await call(chatTools("default"), "read_session_messages", { chatId: target })).toMatch(/api_profile_contained/);
    }
    // On the profile, or one it allows: read as before.
    expect(await call(chatTools(hipaa.id), "read_session_messages", { chatId: hipaaChat.id })).not.toMatch(/api_profile_contained/);
    // An X reader of HIPAA-bound content is allowed (HIPAA allows X), and takes on the binding (see the taint tests).
    const xReader = chatFileService.createChat(dataDir, "s-x-reader-1", JSON.stringify({ apiProfileId: x.id }));
    expect(await call(chatTools(x.id, undefined, xReader.id), "read_session_messages", { chatId: boundX.id })).not.toMatch(/api_profile_contained/);
    expect(await call(chatTools("default"), "read_session_messages", { chatId: plain.id })).not.toMatch(/api_profile_contained/);
  });

  it("search_chats leaves such chats out, and says so", async () => {
    const result = JSON.parse(await call(chatTools("default"), "search_chats", { query: "LINEAGE", space: "all" }));
    expect(JSON.stringify(result.chats)).not.toMatch(/LINEAGE-SECRET/);
    expect(result.chats.map((c: { chatId: string }) => c.chatId)).toContain(plain.id);
    expect(result.withheld).toBeGreaterThanOrEqual(2);
    const onHipaa = JSON.parse(await call(chatTools(hipaa.id), "search_chats", { query: "LINEAGE", space: "all" }));
    expect(onHipaa.chats.map((c: { chatId: string }) => c.chatId)).toEqual(expect.arrayContaining([hipaaChat.id, boundX.id]));
  });

  it("get_chat_tree withholds such a chat's title but keeps the node", async () => {
    const child = chatFileService.createChat(
      dataDir,
      "s-tree-child",
      JSON.stringify({ apiProfileId: hipaa.id, parentChatId: plain.id, rootChatId: plain.id, title: "LINEAGE-SECRET child title" }),
    );
    const tree = JSON.parse(await call(chatTools("default"), "get_chat_tree", { chatId: plain.id, space: "all" }));
    expect(JSON.stringify(tree)).not.toMatch(/LINEAGE-SECRET/);
    expect(tree.contentWithheld).toContain(child.id);
    expect(JSON.stringify(tree)).toContain(child.id);
    const onHipaa = JSON.parse(await call(chatTools(hipaa.id), "get_chat_tree", { chatId: plain.id, space: "all" }));
    expect(JSON.stringify(onHipaa)).toContain("LINEAGE-SECRET child title");
  });
});

describe("reading taints the reader", () => {
  const hipaaChat = chatFileService.createChat(dataDir, "s-taint-hipaa", JSON.stringify({ apiProfileId: hipaa.id }));

  it("a chat on an allowed profile that reads HIPAA content takes the HIPAA origin, so the two-hop leak through a read is refused", async () => {
    const reader = chatFileService.createChat(dataDir, "s-taint-reader", JSON.stringify({ apiProfileId: x.id }));
    expect(await call(chatTools(x.id, undefined, reader.id), "read_session_messages", { chatId: hipaaChat.id })).not.toMatch(/api_profile_contained/);
    expect(JSON.parse(chatFileService.getChat(reader.id)!.metadata!).contentOrigin).toEqual(HIPAA_ORIGIN);
    // Same turn (the tools read the origin live) and later turns alike: a hand-off to Default is now refused.
    expect(await call(chatTools(x.id, undefined, reader.id), "start_chat_session", { prompt: "p", folder: dataDir, apiProfile: "default" })).toMatch(
      /api_profile_contained/,
    );
    expect(sent).toEqual([]);
  });

  it("a reader on the binding profile itself is not re-stamped; one bound to another origin is refused", async () => {
    const own = chatFileService.createChat(dataDir, "s-taint-own", JSON.stringify({ apiProfileId: hipaa.id }));
    await call(chatTools(hipaa.id, undefined, own.id), "read_session_messages", { chatId: hipaaChat.id });
    expect(JSON.parse(chatFileService.getChat(own.id)!.metadata!)).not.toHaveProperty("contentOrigin");
    const other = createApiProfile("claude-code", { name: "Lineage other" });
    updateApiProfile("claude-code", hipaa.id, {
      allowedHandoffProfiles: [
        { provider: "claude-code", id: x.id },
        { provider: "claude-code", id: other.id },
      ],
    });
    const otherOrigin = { provider: "claude-code" as const, id: other.id };
    const bound = chatFileService.createChat(dataDir, "s-taint-bound-other", JSON.stringify({ apiProfileId: x.id, contentOrigin: otherOrigin }));
    expect(await call(chatTools(x.id, otherOrigin, bound.id), "read_session_messages", { chatId: hipaaChat.id })).toMatch(/already carries content bound/);
    expect(JSON.parse(chatFileService.getChat(bound.id)!.metadata!).contentOrigin).toEqual(otherOrigin);
    updateApiProfile("claude-code", hipaa.id, { allowedHandoffProfiles: [{ provider: "claude-code", id: x.id }] });
  });
});

describe("job runs spawned from a governed chat", () => {
  it("list_job_runs and get_job_run withhold inputs, outputs, title and details from a caller the policy refuses", async () => {
    store.createJob({
      id: "lineage-run",
      name: "lineage run",
      inputs: [{ key: "task", required: false }],
      steps: [{ id: "a", type: "agent", prompt: "x", folder: dataDir }],
    } as never);
    const runId = (
      JSON.parse(await call(chatTools(hipaa.id), "spawn_job", { jobId: "lineage-run", inputs: { task: "RUN-SECRET input" } })) as { runId: string }
    ).runId;
    store.setRunTitle(runId, "RUN-SECRET title");
    const fromDefault = JSON.parse(await call(chatTools("default"), "get_job_run", { runId }));
    expect(JSON.stringify(fromDefault)).not.toMatch(/RUN-SECRET/);
    expect(fromDefault.run.contentWithheld).toBeDefined();
    expect(fromDefault.run.status).toBeDefined();
    const listed = JSON.parse(await call(chatTools("default"), "list_job_runs", { jobId: "lineage-run" }));
    expect(JSON.stringify(listed)).not.toMatch(/RUN-SECRET/);
    expect(listed.runs[0]).toMatchObject({ runId, contentWithheld: true });
    // On the profile: in full.
    expect(await call(chatTools(hipaa.id), "get_job_run", { runId })).toMatch(/RUN-SECRET input/);
    expect(await call(chatTools(hipaa.id), "list_job_runs", { jobId: "lineage-run" })).toMatch(/RUN-SECRET title/);
  });
});

describe("job runs whose steps ran on a contained profile", () => {
  /** A finished step of `runId` whose chat ran on HIPAA, with outputs, and the run's outputs carrying them. */
  function addHipaaStep(runId: string, title?: string) {
    const stepChat = chatFileService.createChat(dataDir, `s-step-${runId}`, JSON.stringify({ apiProfileId: hipaa.id }));
    const run = store.getRun(runId)!;
    run.history.push({
      stepId: "a",
      stepType: "agent",
      attempt: 1,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      chatId: stepChat.id,
      result: "completed",
      outputs: { r: "STEP-SECRET output" },
      detail: "STEP-SECRET detail",
    } as never);
    run.outputs = { r: "STEP-SECRET output" };
    store.saveRun(run);
    if (title) store.setRunTitle(runId, title);
  }

  it.each([
    ["spawned from the UI (no spawning chat)", () => runner.spawnJobRun("lineage-steps", { task: "UI input" }).runId],
    [
      "spawned by a Default chat",
      async () =>
        (JSON.parse(await call(chatTools("default"), "spawn_job", { jobId: "lineage-steps", inputs: { task: "UI input" } })) as { runId: string }).runId,
    ],
  ])("%s: the HIPAA step's outputs and details, the run's outputs and its title are withheld from a Default caller", async (_how, spawn) => {
    if (!store.getJob("lineage-steps")) {
      store.createJob({
        id: "lineage-steps",
        name: "lineage steps",
        inputs: [{ key: "task", required: false }],
        steps: [{ id: "a", type: "agent", prompt: "x", folder: dataDir }],
      } as never);
    }
    const runId = await spawn();
    addHipaaStep(runId, "STEP-SECRET title");
    const fromDefault = JSON.parse(await call(chatTools("default"), "get_job_run", { runId }));
    expect(JSON.stringify(fromDefault)).not.toMatch(/STEP-SECRET/);
    expect(fromDefault.run.contentWithheld).toMatch(/ran on an API profile/);
    // The spawning content (inputs) is not the step's: it stays.
    expect(fromDefault.run.inputs).toEqual({ task: "UI input" });
    const listed = JSON.parse(await call(chatTools("default"), "list_job_runs", { jobId: "lineage-steps" }));
    expect(JSON.stringify(listed)).not.toMatch(/STEP-SECRET/);
    // On HIPAA: in full.
    expect(await call(chatTools(hipaa.id), "get_job_run", { runId })).toMatch(/STEP-SECRET output/);
  });
});

describe("cost of the read filters", () => {
  it("search_chats and get_chat_tree never look chats up one by one, and skip the filter when nothing can be governed", async () => {
    const { readPolicyScope } = await import("./api-profile-choice.js");
    const plain = chatFileService.createChat(dataDir, "s-cost-plain", JSON.stringify({ title: "COST plain" }));
    const scan = vi.spyOn(chatFileService, "getChat");
    try {
      await call(chatTools("default"), "search_chats", { query: "COST", space: "all" });
      await call(chatTools("default"), "get_chat_tree", { chatId: plain.id, space: "all" });
      // Only the requested chat and the caller itself (its space): nothing per row or node,
      // although every stored chat is a search row here.
      expect(scan.mock.calls.filter(([id]) => id !== plain.id && id !== "caller-chat")).toEqual([]);
    } finally {
      scan.mockRestore();
    }
    // With named profiles present, a scope is built; with none and no lineage anywhere, none.
    expect(readPolicyScope()).toBeDefined();
  });
});
