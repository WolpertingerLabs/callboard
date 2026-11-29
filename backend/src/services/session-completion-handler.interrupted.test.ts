/**
 * Completion delivery around a restart: a parent the restart cut off holds
 * its callbacks for the user's decision, and a callback whose child never
 * finished says so instead of "has completed".
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-completion-interrupted-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

// As in the app, claude.ts loads first: the handler's imports reach it, and it
// initialises the handler at load. The init below then swaps in the mock.
await import("./claude.js");
const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { initSessionCompletionHandler, handleChatIdle, buildNotification } = await import("./session-completion-handler.js");
const state = await import("./interrupted-runs-state.js");
const callbacks = await import("./session-callbacks.js");
const runMarkers = await import("./run-markers.js");
const ir = await import("./interrupted-runs.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const sendMessage = vi.fn(async (_opts: { chatId?: string; prompt: unknown }) => new EventEmitter());
initSessionCompletionHandler({ sendMessage: sendMessage as never, getActiveSession: (id) => sessionRegistry.get(id) });

async function promptText(prompt: unknown): Promise<string> {
  if (typeof prompt === "string") return prompt;
  let text = "";
  for await (const m of prompt as AsyncIterable<{ message?: { content?: unknown } }>) {
    const c = m.message?.content;
    text += typeof c === "string" ? c : JSON.stringify(c);
  }
  return text;
}

beforeEach(() => {
  rmSync(join(tmpRoot, "session-callbacks.json"), { force: true });
  state.resetInterruptedStateForTesting();
  sendMessage.mockClear();
  chatFileService.upsertChat("parent", "/tmp/folder", "parent", { metadata: JSON.stringify({ provider: "claude-code" }) });
});

describe("a flagged parent's callbacks", () => {
  it("wait for the decision, then deliver once it is dismissed", async () => {
    callbacks.registerCompletionCallback({ childChatId: "child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.markChildComplete("child");
    state.flagged.add("parent");

    await handleChatIdle("parent");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(callbacks.getReadyForParent("parent")).toHaveLength(1);

    state.noteResolved("parent", "dismissed");
    await handleChatIdle("parent");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0].chatId).toBe("parent");
    expect(callbacks.getReadyForParent("parent")).toHaveLength(0);
  });

  it("deliver with the cut-off wording for a dismissed child", async () => {
    callbacks.registerCompletionCallback({ childChatId: "child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.settleCallbacksForChild(["child"], "interrupted_dismissed");
    await handleChatIdle("parent");
    const text = await promptText(sendMessage.mock.calls[0][0].prompt);
    expect(text).toContain('Session "child" was cut off when Callboard restarted and was not resumed (dismissed by the user)');
    expect(text).not.toContain("has completed");
  });
});

describe("buildNotification", () => {
  it("is unchanged for completed children", () => {
    expect(buildNotification(["c1"], ["spawned"])).toBe(
      '🔔 A session you spawned has completed: "c1".\n\n' +
        "Use the read_session_messages tool with each chatId above to review the results, and get_session_status to confirm how each session finished. " +
        "Then continue with whatever work depends on these results. If nothing further is needed, you can stop.",
    );
  });

  it("lists completed and cut-off children apart in a mixed batch", () => {
    const text = buildNotification(["done", "dismissed", "lost"], ["spawned", "spawned", "continued"], [undefined, "interrupted_dismissed", "lost"]);
    const lines = text.split("\n");
    expect(lines[0]).toBe('🔔 A session you spawned has completed: "done".');
    expect(lines[1]).toContain('Session "dismissed" was cut off when Callboard restarted and was not resumed (dismissed by the user).');
    expect(lines[2]).toContain(
      'Session "lost" was cut off when Callboard restarted and was not resumed (it had already stopped reporting — likely an earlier restart).',
    );
    expect(lines[2]).toContain("Read its transcript with read_session_messages");
  });
});

describe("a child stopping during a shutdown", () => {
  it("leaves its callback waiting, and the next boot settles it as a flagged child's", async () => {
    chatFileService.upsertChat("kid", "/tmp/folder", "kid", { metadata: JSON.stringify({ provider: "claude-code", parentChatId: "parent" }) });
    callbacks.registerCompletionCallback({ childChatId: "kid", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    sessionRegistry.register("kid", { type: "web", emitter: new EventEmitter() });
    runMarkers.freezeRunMarkers();
    try {
      // The shutdown signal reached the CLI too: the run unwinds and unregisters.
      sessionRegistry.unregister("kid");
      await new Promise((r) => setTimeout(r, 10));
      expect(sendMessage).not.toHaveBeenCalled();
      expect(callbacks.listWaitingCallbacks().map((c) => c.childChatId)).toEqual(["kid"]);
      expect(chatFileService.getChat("kid")!.runStartedAt).toEqual(expect.any(String)); // frozen
    } finally {
      // The next process: nothing frozen, nothing started here yet.
      runMarkers.resetRunMarkersForTesting();
      runMarkers.initRunMarkerRecorder();
    }
    ir.resetInterruptedRunsForTesting();
    ir.sweepInterruptedRuns();
    expect(state.isAwaitingRestartDecision("kid")).toBe(true);
    expect(callbacks.listWaitingCallbacks().map((c) => c.childChatId)).toEqual(["kid"]);
    expect(callbacks.getReadyForParent("parent")).toEqual([]);
  });

  it("delivers nothing while shutting down", async () => {
    callbacks.registerCompletionCallback({ childChatId: "child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.markChildComplete("child");
    runMarkers.freezeRunMarkers();
    try {
      await handleChatIdle("parent");
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      runMarkers.resetRunMarkersForTesting();
      runMarkers.initRunMarkerRecorder();
    }
  });
});
