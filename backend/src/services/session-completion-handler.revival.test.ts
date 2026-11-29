/**
 * A completion callback whose parent chat is gone is dropped, never revived as
 * a new session — whatever the parent was allowed, and whether or not the
 * record carries the ceiling it registered with. A live parent is still
 * resumed (the positive control).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-completion-revival-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

// As in the app, claude.ts loads first and wires the handler and the agent
// executor; both senders are swapped for spies below.
await import("./claude.js");
const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { initSessionCompletionHandler, handleChatIdle } = await import("./session-completion-handler.js");
const { setExecutorMessageSender } = await import("./agent-executor.js");
const callbacks = await import("./session-callbacks.js");
const { createAgent } = await import("./agent-file-service.js");

// A real, enabled agent: the parent alias the callbacks name must resolve, or
// a revival attempt would fail for want of an agent and prove nothing.
createAgent({ name: "Helper", alias: "helper", description: "d", createdAt: 0 });

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const STORE = join(tmpRoot, "session-callbacks.json");

/** Sends into an existing chat (the handler's delivery path). */
const sendMessage = vi.fn(async (_opts: Record<string, unknown>) => new EventEmitter());
/** Any agent run started anywhere — which is how a revival used to happen. */
const agentRun = vi.fn(async (_opts: Record<string, unknown>) => {
  const emitter = new EventEmitter();
  setImmediate(() => emitter.emit("event", { type: "chat_created", chatId: "revived" }));
  return emitter;
});
initSessionCompletionHandler({ sendMessage: sendMessage as never, getActiveSession: (id) => sessionRegistry.get(id) });
setExecutorMessageSender(agentRun as never);

const CAPPED: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "ask",
  codeExecution: "deny",
  webAccess: "deny",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

beforeEach(() => {
  rmSync(STORE, { force: true });
  sendMessage.mockClear();
  agentRun.mockClear();
});

/** Every session start the handler could make: none, for a refused revival. */
function sessionsStarted(): Record<string, unknown>[] {
  return [...sendMessage.mock.calls, ...agentRun.mock.calls].map((c) => c[0]);
}

describe("a deleted parent's callbacks", () => {
  it("start no session for a capped agent parent's child", async () => {
    callbacks.registerCompletionCallback({
      childChatId: "capped-child",
      parentChatId: "deleted-agent-parent",
      parentAgentAlias: "helper",
      ceiling: { permissions: CAPPED, agentAlias: "helper" },
      kind: "spawned",
    });
    callbacks.markChildComplete("capped-child");

    await handleChatIdle("deleted-agent-parent");

    expect(sessionsStarted()).toEqual([]);
    // Dropped, not left to retry into a revival on the next stop.
    expect(callbacks.listPendingForParent("deleted-agent-parent")).toEqual([]);
  });

  it("start no session even when the parent was allow-all", async () => {
    callbacks.registerCompletionCallback({
      childChatId: "child",
      parentChatId: "deleted-open-parent",
      parentAgentAlias: "helper",
      ceiling: {
        permissions: {
          fileRead: "allow",
          fileWrite: "allow",
          codeExecution: "allow",
          webAccess: "allow",
          browserControl: "deny",
          computerControl: "deny",
          sandboxControl: "deny",
        },
        agentAlias: "helper",
      },
      kind: "spawned",
    });
    callbacks.markChildComplete("child");

    await handleChatIdle("deleted-open-parent");

    expect(sessionsStarted()).toEqual([]);
    expect(callbacks.listPendingForParent("deleted-open-parent")).toEqual([]);
  });

  it("refuse a legacy record that has no ceiling", async () => {
    // Written before ceilings were recorded: unknown authority.
    writeFileSync(
      STORE,
      JSON.stringify({
        callbacks: [
          {
            id: "legacy-1",
            childChatId: "legacy-child",
            parentChatId: "deleted-legacy-parent",
            parentAgentAlias: "helper",
            depth: 1,
            createdAt: 1,
            status: "ready",
          },
        ],
        chatDepths: {},
      }),
    );

    await handleChatIdle("deleted-legacy-parent");

    expect(sessionsStarted()).toEqual([]);
    expect(callbacks.listPendingForParent("deleted-legacy-parent")).toEqual([]);
  });
});

describe("a live parent's callbacks (positive control)", () => {
  it("resume the parent chat itself, under its own stored policy", async () => {
    chatFileService.upsertChat("live-parent", "/tmp/folder", "live-parent", {
      metadata: JSON.stringify({ provider: "claude-code", defaultPermissions: CAPPED }),
    });
    callbacks.registerCompletionCallback({ childChatId: "kid", parentChatId: "live-parent", ceiling: { permissions: CAPPED }, kind: "spawned" });
    callbacks.markChildComplete("kid");

    await handleChatIdle("live-parent");

    expect(agentRun).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const opts = sendMessage.mock.calls[0][0];
    expect(opts.chatId).toBe("live-parent");
    // No permissions handed in: the resumed chat runs under what it has.
    expect(opts.defaultPermissions).toBeUndefined();
    expect(callbacks.listPendingForParent("live-parent")).toEqual([]);
  });
});

describe("the recorded ceiling", () => {
  it("round-trips through the store", () => {
    callbacks.registerCompletionCallback({
      childChatId: "c",
      parentChatId: "p",
      parentAgentAlias: "helper",
      ceiling: { permissions: CAPPED, agentAlias: "helper", proxyCaller: "" },
      kind: "continued",
    });

    const [stored] = JSON.parse(readFileSync(STORE, "utf8")).callbacks;
    const expected = {
      permissions: CAPPED,
      agentAlias: "helper",
      proxyCaller: "",
    };
    expect(stored.ceiling).toEqual(expected);
    expect(callbacks.listPendingForParent("p")[0].ceiling).toEqual(expected);
  });

  it("records unknown permissions as ask on every built-in axis", () => {
    callbacks.registerCompletionCallback({ childChatId: "c2", parentChatId: "p2", ceiling: { permissions: null }, kind: "spawned" });

    expect(callbacks.listPendingForParent("p2")[0].ceiling).toEqual({
      permissions: {
        fileRead: "ask",
        fileWrite: "ask",
        codeExecution: "ask",
        webAccess: "ask",
        browserControl: "deny",
        computerControl: "deny",
        sandboxControl: "deny",
      },
    });
  });
});
