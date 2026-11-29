/**
 * Continue, Dismiss, the briefing a parent gets, and the pure helpers.
 * `startChatTurn` and `handleChatIdle` are injected, so no engine runs; a
 * "started" turn is a registry entry, which is what clears a flag for real.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedMessage } from "shared/types/index.js";
import { CONTINUE_PROMPT, RESTART_CONTINUE_HEAD } from "shared/types/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-interrupted-runs-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { initRunMarkerRecorder } = await import("./run-markers.js");
const ir = await import("./interrupted-runs.js");
const state = await import("./interrupted-runs-state.js");
const callbacks = await import("./session-callbacks.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
initRunMarkerRecorder();

const BOOT = Date.parse("2026-01-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const chatsDir = join(tmpRoot, "chats");

function chat(id: string, meta: Record<string, unknown> = {}, runStartedAt = iso(BOOT - 1000)): void {
  chatFileService.upsertChat(id, "/tmp/folder", id, { metadata: JSON.stringify({ provider: "claude-code", title: `T-${id}`, ...meta }) });
  chatFileService.setRunState(id, { set: { runStartedAt } });
}

type Start = { chatId: string; prompt: string };
let starts: Start[];
let refuse: Map<string, Record<string, unknown>>;
let beforeStart: ((req: Start) => void) | undefined;
const idle = vi.fn(async () => false);

async function fakeStart(req: Start) {
  beforeStart?.(req);
  starts.push(req);
  const body = refuse.get(req.chatId);
  if (body) return { ok: false as const, status: 409, body };
  const emitter = new EventEmitter();
  sessionRegistry.register(req.chatId, { type: "web", emitter });
  return { ok: true as const, emitter };
}

beforeEach(() => {
  for (const id of Object.keys(sessionRegistry.getAll())) sessionRegistry.unregister(id);
  for (const f of readdirSync(chatsDir)) rmSync(join(chatsDir, f));
  rmSync(join(tmpRoot, "session-callbacks.json"), { force: true });
  ir.resetInterruptedRunsForTesting();
  state.resetInterruptedStateForTesting();
  starts = [];
  refuse = new Map();
  beforeStart = undefined;
  idle.mockClear();
  ir.setInterruptedRunsDepsForTesting({ bootAt: BOOT, startChatTurn: fakeStart, handleChatIdle: idle, sleep: async () => {}, waveSize: 3 });
});

describe("orderForResume", () => {
  it("puts leaves first, oldest cut-off first, in waves of one depth", () => {
    const at = (s: number) => iso(BOOT - s * 1000);
    const waves = ir.orderForResume(
      [
        { chatId: "root", depth: 0, interruptedAt: at(10) },
        { chatId: "child-new", depth: 1, interruptedAt: at(1) },
        { chatId: "child-old", depth: 1, interruptedAt: at(5) },
        { chatId: "grandchild", depth: 2, interruptedAt: at(1) },
        { chatId: "other", depth: 0, interruptedAt: at(20) },
      ],
      3,
    );
    expect(waves).toEqual([["grandchild"], ["child-old", "child-new"], ["other", "root"]]);
  });

  it("caps each wave at the wave size", () => {
    const items = ["a", "b", "c", "d"].map((chatId) => ({ chatId, depth: 0, interruptedAt: iso(BOOT) }));
    expect(ir.orderForResume(items, 3)).toEqual([["a", "b", "c"], ["d"]]);
  });
});

describe("lastOpenToolUse", () => {
  const m = (p: Partial<ParsedMessage>): ParsedMessage => ({ role: "assistant", type: "text", content: "", ...p });
  it("is the last tool call with no result", () => {
    const messages = [
      m({ type: "tool_use", toolName: "Read", toolUseId: "1", timestamp: "t1" }),
      m({ type: "tool_result", toolUseId: "1", role: "user" }),
      m({ type: "tool_use", toolName: "Bash", toolUseId: "2", timestamp: "t2" }),
      m({ type: "text", content: "…" }),
    ];
    expect(ir.lastOpenToolUse(messages)).toEqual({ toolName: "Bash", at: "t2" });
  });
  it("is nothing when every call has its result", () => {
    expect(ir.lastOpenToolUse([m({ type: "tool_use", toolName: "Read", toolUseId: "1" }), m({ type: "tool_result", toolUseId: "1" })])).toBeUndefined();
  });
});

describe("promptFor", () => {
  it("is exactly CONTINUE_PROMPT for a chat with no cut-off relatives", () => {
    chat("solo");
    ir.sweepInterruptedRuns();
    expect(ir.promptFor("solo")).toBe(CONTINUE_PROMPT);
  });

  it("briefs a parent on which children were resumed, are pending, or were dismissed", async () => {
    chat("p");
    chat("c1", { parentChatId: "p" });
    chat("c2", { parentChatId: "p" });
    chat("c3", { parentChatId: "p" });
    ir.sweepInterruptedRuns();
    expect(ir.promptFor("p").startsWith(RESTART_CONTINUE_HEAD)).toBe(true);

    ir.continueInterrupted(["c1"]);
    await ir.waitForResumeQueuesForTesting();
    ir.dismissInterrupted(["c3"]);
    const prompt = ir.promptFor("p");
    expect(prompt).toContain('have been resumed:\n- "T-c1" (c1)');
    expect(prompt).toContain('not resumed yet (the user may resume them):\n- "T-c2" (c2)');
    expect(prompt).toContain('(dismissed by the user):\n- "T-c3" (c3)');
  });

  it("is computed at start time, so children started in earlier waves count as resumed", async () => {
    chat("p");
    chat("c", { parentChatId: "p" });
    ir.sweepInterruptedRuns();
    ir.continueInterrupted(["p", "c"]);
    await ir.waitForResumeQueuesForTesting();
    expect(starts.map((s) => s.chatId)).toEqual(["c", "p"]);
    expect(starts[0].prompt).toBe(CONTINUE_PROMPT);
    expect(starts[1].prompt).toContain('have been resumed:\n- "T-c" (c)');
  });
});

describe("continueInterrupted", () => {
  it("reports skip reasons", async () => {
    chat("ok");
    chat("busy");
    chat("again");
    chatFileService.upsertChat("plain", "/tmp/folder", "plain", { metadata: "{}" });
    ir.sweepInterruptedRuns();
    sessionRegistry.register("busy", { type: "web", emitter: new EventEmitter() });
    // Flag survives the register only because the test re-adds it: a real
    // register clears it. Here it stands for "flagged, but a run is live".
    state.flagged.add("busy");
    const first = ir.continueInterrupted(["again"]);
    expect(first.accepted).toEqual(["again"]);
    const res = ir.continueInterrupted(["ok", "missing", "plain", "busy", "again", "ok"]);
    expect(res.accepted).toEqual(["ok"]);
    expect(res.skipped).toEqual([
      { chatId: "missing", reason: "not_found" },
      { chatId: "plain", reason: "not_interrupted" },
      { chatId: "busy", reason: "running" },
      { chatId: "again", reason: "already_continuing" },
    ]);
    await ir.waitForResumeQueuesForTesting();
  });

  it("a refusal keeps the flag and records continueError", async () => {
    chat("drift");
    ir.sweepInterruptedRuns();
    refuse.set("drift", { error: "branch_drift", message: 'The branch has changed from "a" to "b"' });
    ir.continueInterrupted(["drift"]);
    await ir.waitForResumeQueuesForTesting();
    expect(state.isAwaitingRestartDecision("drift")).toBe(true);
    const item = ir.listInterrupted().groups[0].chats[0];
    expect(item.continueError).toBe('The branch has changed from "a" to "b"');
    expect(item.continuing).toBeUndefined();
  });

  it("a start that throws keeps the flag and records the error", async () => {
    chat("boom");
    ir.sweepInterruptedRuns();
    beforeStart = () => {
      throw new Error("chat context changed");
    };
    ir.continueInterrupted(["boom"]);
    await ir.waitForResumeQueuesForTesting();
    expect(state.isAwaitingRestartDecision("boom")).toBe(true);
    expect(state.continueErrors.get("boom")).toBe("chat context changed");
  });

  it("skips a chat the user messaged while it was queued", async () => {
    chat("a");
    chat("b");
    chat("c");
    chat("d");
    ir.sweepInterruptedRuns();
    beforeStart = (req) => {
      // While the first wave starts, the user sends to "d" themselves.
      if (req.chatId === "a") sessionRegistry.register("d", { type: "web", emitter: new EventEmitter() });
    };
    ir.continueInterrupted(["a", "b", "c", "d"]);
    await ir.waitForResumeQueuesForTesting();
    expect(starts.map((s) => s.chatId).sort()).toEqual(["a", "b", "c"]);
    expect(state.interruptedCount()).toBe(0);
  });

  it("a started run clears the flag through the registry, and bumps the session version", async () => {
    chat("a");
    ir.sweepInterruptedRuns();
    const before = sessionRegistry.version;
    ir.continueInterrupted(["a"]);
    await ir.waitForResumeQueuesForTesting();
    expect(state.isAwaitingRestartDecision("a")).toBe(false);
    expect(chatFileService.getChat("a")!.interruptedByRestartAt).toBeUndefined();
    expect(chatFileService.getChat("a")!.runStartedAt).toEqual(expect.any(String));
    expect(sessionRegistry.version).toBeGreaterThan(before);
  });
});

describe("dismissInterrupted", () => {
  const plain = (id: string, meta: Record<string, unknown> = {}) =>
    chatFileService.upsertChat(id, "/tmp/folder", id, { metadata: JSON.stringify({ provider: "claude-code", ...meta }) });
  const woken = () => idle.mock.calls.map((c) => (c as unknown as [string])[0]).sort();

  it("clears the flag, settles callbacks waiting on the chat, and wakes only their parents", async () => {
    plain("parent"); // not cut off itself
    chat("child", { parentChatId: "parent" });
    callbacks.registerCompletionCallback({ childChatId: "child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    ir.sweepInterruptedRuns();
    const res = ir.dismissInterrupted(["child", "parent"]);
    expect(res).toEqual({ dismissed: ["child"], skipped: [{ chatId: "parent", reason: "not_interrupted" }], settledCallbacks: 1 });
    expect(chatFileService.getChat("child")!.interruptedByRestartAt).toBeUndefined();
    expect(state.isAwaitingRestartDecision("child")).toBe(false);
    expect(callbacks.getReadyForParent("parent").map((c) => c.outcome)).toEqual(["interrupted_dismissed"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(woken()).toEqual(["parent"]);
  });

  it("never wakes the dismissed chat itself, even when it holds a ready callback", async () => {
    chat("dismissed-parent");
    plain("finished-child", { parentChatId: "dismissed-parent" });
    callbacks.registerCompletionCallback({ childChatId: "finished-child", parentChatId: "dismissed-parent", ceiling: { permissions: null }, kind: "spawned" });
    ir.sweepInterruptedRuns();
    callbacks.markChildComplete("finished-child"); // e.g. a child continued and finished meanwhile
    ir.dismissInterrupted(["dismissed-parent"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(woken()).toEqual([]);
    // Still there, for the chat's next stop.
    expect(callbacks.getReadyForParent("dismissed-parent")).toHaveLength(1);
  });

  it("also settles a child that a previous-daemon process is still being stopped for", () => {
    chat("orphaned");
    ir.sweepInterruptedRuns();
    state.orphanedRuns.add("orphaned");
    expect(ir.dismissInterrupted(["orphaned"]).dismissed).toEqual(["orphaned"]);
  });
});

describe("a start that outlasts its timeout", () => {
  it("keeps the chat reading as starting until it settles", async () => {
    chat("slow");
    ir.sweepInterruptedRuns();
    let finish!: () => void;
    const late = new Promise<void>((r) => (finish = r));
    ir.setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      sleep: async () => {},
      handleChatIdle: idle,
      startTimeoutMs: 5,
      startChatTurn: async () => {
        await late;
        return { ok: false, status: 409, body: { error: "branch_drift", message: "late refusal" } };
      },
    });
    ir.continueInterrupted(["slow"]);
    await ir.waitForResumeQueuesForTesting();
    // The queue moved on, but the start is still in flight.
    expect(sessionRegistry.isStarting("slow")).toBe(true);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(sessionRegistry.isStarting("slow")).toBe(false);
    expect(state.continueErrors.get("slow")).toBe("late refusal");
  });
});

describe("listInterrupted", () => {
  it("groups by lineage root with depth and parent, and prunes deleted chats", () => {
    chat("root");
    chat("kid", { parentChatId: "root" });
    chat("solo");
    ir.sweepInterruptedRuns();
    chatFileService.deleteChat("solo");
    const res = ir.listInterrupted();
    expect(res.total).toBe(2);
    expect(res.groups).toHaveLength(1);
    const [group] = res.groups;
    expect(group.rootChatId).toBe("root");
    expect(group.rootTitle).toBe("T-root");
    expect(group.chats.map((c) => [c.chatId, c.depth, c.parentChatId, c.hasInterruptedDescendants])).toEqual([
      ["root", 0, undefined, true],
      ["kid", 1, "root", false],
    ]);
    expect(group.chats[1].continuePrompt).toBe(CONTINUE_PROMPT);
    expect(state.interruptedCount()).toBe(2);
  });
});
