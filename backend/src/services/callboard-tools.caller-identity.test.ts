/**
 * A session started from an agent's context keeps that context's drawlatch
 * identity (session-caller.ts):
 *
 * - `start_chat_session` from an agent pins the child to the agent's resolved
 *   caller (`""` for an unbound agent); from a pinned chat, to its pin; from
 *   an operator chat, nothing (unchanged: the child uses the default caller).
 * - `continue_chat` from an agent or pinned chat refuses a non-agent chat
 *   that runs as a different caller (an operator chat would hand over the
 *   default caller).
 * - `create_job` / `update_job` from an agent context write the job under its
 *   principal.
 *
 * Same harness as callboard-tools.start-chat.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat } from "shared";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-tools-identity-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const chatsDir = join(tmpRoot, "chats");
mkdirSync(chatsDir, { recursive: true });

vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));

const { buildCallboardToolsSpec, setCallboardMessageSender } = await import("./callboard-tools.js");
const { createAgent } = await import("./agent-file-service.js");
const { getJob } = await import("./job-store.js");
const { setCallerGrant } = await import("./caller-grants.js");

createAgent({ name: "Bound", alias: "bound", description: "d", createdAt: 0 });
setCallerGrant("bound", "local", "agent-caller");
createAgent({ name: "Unbound", alias: "unbound", description: "d", createdAt: 0 });

const ALLOW_ALL = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" } as never;

function writeChat(id: string, metadata: Record<string, unknown>): void {
  const chat = {
    id,
    folder: tmpRoot,
    session_id: id,
    session_log_path: null,
    metadata: JSON.stringify(metadata),
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
  } as Chat;
  writeFileSync(join(chatsDir, `${id}.json`), JSON.stringify(chat, null, 2));
}

function tools(agentAlias?: string, proxyCaller?: string) {
  const spec = buildCallboardToolsSpec(
    () => "caller-chat",
    () => agentAlias,
    { includeJobTools: true, provider: "claude-code", getPermissions: () => ALLOW_ALL, getProxyCaller: () => proxyCaller },
  );
  return async (name: string, args: Record<string, unknown>) => {
    const found = spec.tools.find((t) => t.name === name);
    if (!found) throw new Error(`tool ${name} not found`);
    const result = await found.handler(args as never);
    return (result.content as Array<{ text: string }>).map((c) => c.text).join("");
  };
}

function stubSender(): Array<Record<string, unknown>> {
  const calls: Array<Record<string, unknown>> = [];
  setCallboardMessageSender(async (opts) => {
    calls.push(opts as never);
    const emitter = new EventEmitter();
    setTimeout(() => emitter.emit("event", { type: "chat_created", chatId: "child-chat" }), 0);
    return emitter;
  });
  return calls;
}

writeChat("caller-chat", {});

describe("start_chat_session child identity", () => {
  it.each([
    ["an unbound agent", "unbound", undefined, ""],
    ["a bound agent", "bound", undefined, "agent-caller"],
    ["a chat pinned to a caller", undefined, "agent-caller", "agent-caller"],
    ["a chat pinned to no caller", undefined, "", ""],
  ])("a child of %s is pinned to its caller", async (_label, agentAlias, proxyCaller, expected) => {
    const calls = stubSender();
    await tools(agentAlias, proxyCaller)("start_chat_session", { prompt: "go", folder: tmpRoot });
    expect(calls).toHaveLength(1);
    expect(calls[0].proxyCaller).toBe(expected);
    expect(calls[0].agentAlias).toBeUndefined();
  });

  it("a child of an operator chat is unchanged (no pin: the default caller applies)", async () => {
    const calls = stubSender();
    await tools()("start_chat_session", { prompt: "go", folder: tmpRoot });
    expect(calls).toHaveLength(1);
    expect("proxyCaller" in calls[0]).toBe(false);
  });
});

describe("continue_chat identity ceiling", () => {
  writeChat("operator-chat", {});
  writeChat("child-of-bound", { proxyCaller: "agent-caller" });
  writeChat("child-of-unbound", { proxyCaller: "" });
  writeChat("agent-chat", { agentAlias: "bound" });

  it.each([
    ["an unbound agent", "unbound", undefined, "operator-chat"],
    ["a bound agent", "bound", undefined, "operator-chat"],
    ["a bound agent", "bound", undefined, "child-of-unbound"],
    ["an unbound agent", "unbound", undefined, "child-of-bound"],
    ["a pinned chat", undefined, "", "operator-chat"],
  ])("%s cannot continue %s", async (_label, agentAlias, proxyCaller, target) => {
    const calls = stubSender();
    const text = await tools(agentAlias, proxyCaller)("continue_chat", { chatId: target, prompt: "go" });
    expect(text).toMatch(/caller_identity_ceiling/);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["a bound agent", "bound", undefined, "child-of-bound"],
    ["an unbound agent", "unbound", undefined, "child-of-unbound"],
    ["a pinned chat", undefined, "agent-caller", "child-of-bound"],
    ["an agent (agent-to-agent is the documented path)", "unbound", undefined, "agent-chat"],
    ["an operator chat (unchanged)", undefined, undefined, "operator-chat"],
    ["an operator chat (unchanged)", undefined, undefined, "child-of-bound"],
  ])("%s may continue %s", async (_label, agentAlias, proxyCaller, target) => {
    const calls = stubSender();
    const text = await tools(agentAlias, proxyCaller)("continue_chat", { chatId: target, prompt: "go" });
    expect(text).not.toMatch(/caller_identity_ceiling/);
    expect(calls).toHaveLength(1);
  });
});

describe("continue_chat on a legacy child (no stored pin) uses the caller derived from its lineage", () => {
  writeChat("unbound-agent-chat", { agentAlias: "unbound" });
  writeChat("legacy-child-of-unbound", { parentChatId: "unbound-agent-chat" });
  writeChat("operator-root", {});
  writeChat("legacy-child-of-operator", { parentChatId: "operator-root" });

  it("an agent may continue its own legacy child", async () => {
    const calls = stubSender();
    const text = await tools("unbound")("continue_chat", { chatId: "legacy-child-of-unbound", prompt: "go" });
    expect(text).not.toMatch(/caller_identity_ceiling/);
    expect(calls).toHaveLength(1);
  });

  it("an agent may not continue an operator's legacy child, nor another agent its child", async () => {
    for (const [agent, target] of [
      ["unbound", "legacy-child-of-operator"],
      ["bound", "legacy-child-of-unbound"],
    ]) {
      const calls = stubSender();
      expect(await tools(agent)("continue_chat", { chatId: target, prompt: "go" })).toMatch(/caller_identity_ceiling/);
      expect(calls).toHaveLength(0);
    }
  });
});

describe("job tools write under the session's principal", () => {
  const def = (name: string, agentAlias?: string) =>
    JSON.stringify({ name, steps: [{ id: "s", type: "agent", prompt: "p", ...(agentAlias && { agentAlias }) }] });

  it("an agent-created job naming another agent is refused", async () => {
    const text = await tools("unbound")("create_job", { definition_json: def("agent-job-other", "bound") });
    expect(text).toMatch(/may only run steps as that agent/);
    expect(getJob("agent-job-other")).toBeFalsy();
  });

  it("an agent-created job with no agent is stored under the agent's principal", async () => {
    await tools("unbound")("create_job", { definition_json: def("agent-job-none") });
    expect(getJob("agent-job-none")?.principal).toEqual({ agentAlias: "unbound" });
  });

  it("a pinned chat's job is stored under its caller", async () => {
    await tools(undefined, "agent-caller")("create_job", { definition_json: def("pinned-job") });
    expect(getJob("pinned-job")?.principal).toEqual({ proxyCaller: "agent-caller" });
  });

  it("an agent cannot rewrite an operator job to run as another agent", async () => {
    await tools()("create_job", { definition_json: def("operator-job", "bound") });
    expect(getJob("operator-job")?.principal).toBeUndefined();
    const text = await tools("unbound")("update_job", { jobId: "operator-job", definition_json: def("operator-job", "bound") });
    expect(text).toMatch(/may only run steps as that agent/);
    expect(getJob("operator-job")?.version).toBe(1);
  });
});
