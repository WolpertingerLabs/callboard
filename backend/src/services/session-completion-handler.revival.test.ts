/**
 * A completion callback whose parent chat is gone is dropped, never revived as
 * a new session — whatever the parent was allowed, and whether or not the
 * record carries the ceiling it registered with. A live parent is still
 * resumed (the positive control).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-completion-revival-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
// A throwaway HOME, so the provider session logs planted below (and any the
// code under test reads) live under tmpRoot, never the real ~/.claude.
const fakeHome = join(tmpRoot, "home");
mkdirSync(fakeHome, { recursive: true });
process.env.HOME = fakeHome;

// As in the app, claude.ts loads first and wires the handler and the agent
// executor; both senders are swapped for spies below.
await import("./claude.js");
const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { initSessionCompletionHandler, handleChatIdle } = await import("./session-completion-handler.js");
const { setExecutorMessageSender } = await import("./agent-executor.js");
const callbacks = await import("./session-callbacks.js");
const { createAgent } = await import("./agent-file-service.js");
const { findChat } = await import("../utils/chat-lookup.js");
const { enqueueChatNotice, peekChatNotices } = await import("./chat-notices.js");
const { CLAUDE_PROJECTS_DIR } = await import("../utils/paths.js");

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

/**
 * A Claude Code session log for `sessionId` with no chat record claiming it —
 * what a deleted chat's earlier session leaves behind. `findChat` resolves an
 * id like this from disk; delivery must not.
 */
function plantSessionLog(sessionId: string): void {
  if (!CLAUDE_PROJECTS_DIR.startsWith(fakeHome)) throw new Error("refusing to write outside the fake HOME");
  const dir = join(CLAUDE_PROJECTS_DIR, "-srv-project");
  mkdirSync(dir, { recursive: true });
  const line = { type: "user", sessionId, cwd: "/srv/project", timestamp: "2026-11-01T00:00:00.000Z", uuid: "u1", message: { role: "user", content: "hello" } };
  writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify(line) + "\n");
}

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

describe("a parent with no readable record", () => {
  it("is refused when a deleted chat's older session log still resolves its id", async () => {
    plantSessionLog("deleted-with-log");
    // The precondition the bug needed: the id still resolves through the log.
    expect(findChat("deleted-with-log", false)).toBeTruthy();
    callbacks.registerCompletionCallback({
      childChatId: "kid-a",
      parentChatId: "deleted-with-log",
      parentAgentAlias: "helper",
      ceiling: { permissions: CAPPED, agentAlias: "helper" },
      kind: "spawned",
    });
    callbacks.markChildComplete("kid-a");

    await handleChatIdle("deleted-with-log");

    expect(sessionsStarted()).toEqual([]);
    expect(callbacks.listPendingForParent("deleted-with-log")).toEqual([]);
    expect(chatFileService.getChat("deleted-with-log")).toBeNull();
  });

  it("is refused, and left as it is, when the record cannot be read", async () => {
    plantSessionLog("corrupt-parent");
    const recordPath = join(tmpRoot, "chats", "corrupt-parent.json");
    mkdirSync(join(tmpRoot, "chats"), { recursive: true });
    writeFileSync(recordPath, "{ not json");
    expect(findChat("corrupt-parent", false)).toBeTruthy();
    callbacks.registerCompletionCallback({ childChatId: "kid-b", parentChatId: "corrupt-parent", ceiling: { permissions: CAPPED }, kind: "spawned" });
    callbacks.markChildComplete("kid-b");

    await handleChatIdle("corrupt-parent");

    expect(sessionsStarted()).toEqual([]);
    expect(callbacks.listPendingForParent("corrupt-parent")).toEqual([]);
    expect(readFileSync(recordPath, "utf8")).toBe("{ not json");
    // An unreadable record blocks creating any record it might be; later
    // cases create theirs.
    rmSync(recordPath);
  });

  it("gets none of its notices delivered", async () => {
    plantSessionLog("gone-noticed");
    // A wake notice: queued on an idle chat, it is delivered straight away.
    enqueueChatNotice("gone-noticed", "a notice");
    await handleChatIdle("gone-noticed");
    await new Promise((resolve) => setImmediate(resolve));

    expect(sessionsStarted()).toEqual([]);
    expect(peekChatNotices("gone-noticed")).toEqual([]);
    expect(chatFileService.getChat("gone-noticed")).toBeNull();
  });
});

describe("a live parent that runs as another identity", () => {
  it("is refused when it is a different agent", async () => {
    chatFileService.upsertChat("other-agent-parent", "/tmp/folder", "other-agent-parent", {
      metadata: JSON.stringify({ provider: "claude-code", agentAlias: "other", callerPinned: true }),
    });
    callbacks.registerCompletionCallback({
      childChatId: "kid-c",
      parentChatId: "other-agent-parent",
      parentAgentAlias: "helper",
      ceiling: { permissions: CAPPED, agentAlias: "helper" },
      kind: "spawned",
    });
    callbacks.markChildComplete("kid-c");

    await handleChatIdle("other-agent-parent");

    expect(sessionsStarted()).toEqual([]);
    expect(callbacks.listPendingForParent("other-agent-parent")).toEqual([]);
  });

  it("is refused when a pinned registration would wake an operator chat", async () => {
    chatFileService.upsertChat("operator-parent", "/tmp/folder", "operator-parent", {
      metadata: JSON.stringify({ provider: "claude-code", callerPinned: true }),
    });
    callbacks.registerCompletionCallback({
      childChatId: "kid-d",
      parentChatId: "operator-parent",
      ceiling: { permissions: CAPPED, proxyCaller: "" },
      kind: "spawned",
    });
    callbacks.markChildComplete("kid-d");

    await handleChatIdle("operator-parent");

    expect(sessionsStarted()).toEqual([]);
    expect(callbacks.listPendingForParent("operator-parent")).toEqual([]);
  });

  it("still gets the callbacks whose identity matches", async () => {
    chatFileService.upsertChat("helper-parent", "/tmp/folder", "helper-parent", {
      metadata: JSON.stringify({ provider: "claude-code", agentAlias: "helper", callerPinned: true }),
    });
    callbacks.registerCompletionCallback({
      childChatId: "kid-ok",
      parentChatId: "helper-parent",
      parentAgentAlias: "helper",
      ceiling: { permissions: CAPPED, agentAlias: "helper" },
      kind: "spawned",
    });
    callbacks.registerCompletionCallback({
      childChatId: "kid-bad",
      parentChatId: "helper-parent",
      ceiling: { permissions: CAPPED, agentAlias: "other" },
      kind: "spawned",
    });
    callbacks.markChildComplete("kid-ok");
    callbacks.markChildComplete("kid-bad");

    await handleChatIdle("helper-parent");

    expect(agentRun).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0].chatId).toBe("helper-parent");
    expect(callbacks.listPendingForParent("helper-parent")).toEqual([]);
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
