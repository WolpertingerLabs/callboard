/**
 * The boot sweep: which records the previous process left mid-run are
 * flagged, with what cut-off estimate, and which are only cleared.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A native Codex child needs a rollout on disk to be recognised; stand one in by id.
vi.mock("./codex-native-agents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./codex-native-agents.js")>();
  return {
    ...actual,
    nativeAgentForChat: (chatId: string, ...rest: never[]) =>
      chatId === "native" ? { parentThreadId: "t", sessionId: chatId, logPath: "" } : actual.nativeAgentForChat(chatId, ...rest),
  };
});

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-interrupted-sweep-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { resetDaemonHeartbeatForTesting } = await import("./daemon-heartbeat.js");
const { sweepInterruptedRuns, setInterruptedRunsDepsForTesting, resetInterruptedRunsForTesting, estimateCutoff } = await import("./interrupted-runs.js");
const state = await import("./interrupted-runs-state.js");
const callbacks = await import("./session-callbacks.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const BOOT = Date.parse("2026-01-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const heartbeatPath = join(tmpRoot, "daemon-heartbeat.json");
const chatsDir = join(tmpRoot, "chats");

function chat(id: string, meta: Record<string, unknown> = {}, run: { runStartedAt?: string; interruptedByRestartAt?: string } = {}): void {
  chatFileService.upsertChat(id, "/tmp/folder", id, { metadata: JSON.stringify({ provider: "claude-code", ...meta }) });
  if (Object.keys(run).length) chatFileService.setRunState(id, { set: run });
}
const rec = (id: string) => chatFileService.getChat(id)!;

beforeEach(() => {
  for (const f of readdirSync(chatsDir)) rmSync(join(chatsDir, f));
  rmSync(heartbeatPath, { force: true });
  rmSync(join(tmpRoot, "session-callbacks.json"), { force: true });
  resetDaemonHeartbeatForTesting();
  resetInterruptedRunsForTesting();
  state.resetInterruptedStateForTesting();
  setInterruptedRunsDepsForTesting({ bootAt: BOOT });
});

describe("estimateCutoff", () => {
  it("uses the last heartbeat, never before the run started nor after boot", () => {
    expect(estimateCutoff(BOOT - 600_000, BOOT - 60_000, BOOT)).toBe(BOOT - 60_000);
    expect(estimateCutoff(BOOT - 30_000, BOOT - 60_000, BOOT)).toBe(BOOT - 30_000);
    expect(estimateCutoff(BOOT - 600_000, undefined, BOOT)).toBe(BOOT - 600_000);
    expect(estimateCutoff(BOOT - 600_000, BOOT + 60_000, BOOT)).toBe(BOOT);
    expect(estimateCutoff(NaN, BOOT - 60_000, BOOT)).toBe(BOOT - 60_000);
  });
});

describe("sweepInterruptedRuns", () => {
  it("flags a chat whose run predates this boot, estimating from the heartbeat", () => {
    writeFileSync(heartbeatPath, JSON.stringify({ pid: 1, lastAliveAt: iso(BOOT - 120_000) }));
    chat("a", {}, { runStartedAt: iso(BOOT - 3_600_000) });
    const out = sweepInterruptedRuns();
    expect(out.flagged).toEqual(["a"]);
    expect(rec("a").interruptedByRestartAt).toBe(iso(BOOT - 120_000));
    expect(rec("a").runStartedAt).toBeUndefined();
    expect(state.isAwaitingRestartDecision("a")).toBe(true);
  });

  it("falls back to the run's start with no heartbeat", () => {
    chat("a", {}, { runStartedAt: iso(BOOT - 3_600_000) });
    sweepInterruptedRuns();
    expect(rec("a").interruptedByRestartAt).toBe(iso(BOOT - 3_600_000));
  });

  it("never moves updated_at", () => {
    chat("a", {}, { runStartedAt: iso(BOOT - 1000) });
    const before = rec("a").updated_at;
    sweepInterruptedRuns();
    expect(rec("a").updated_at).toBe(before);
  });

  it("clears without flagging: a job's chat, a chat under a job step, an archived child, a retired harness, a native Codex child", () => {
    chat("job", { jobRunId: "run-1" }, { runStartedAt: iso(BOOT - 1000) });
    chat("under-job", { parentChatId: "job" }, { runStartedAt: iso(BOOT - 1000) });
    chat("root");
    chat("archived", { parentChatId: "root", childArchived: true }, { runStartedAt: iso(BOOT - 1000) });
    chat("retired", { provider: "cline" }, { runStartedAt: iso(BOOT - 1000) });
    chat("native", { provider: "codex" }, { runStartedAt: iso(BOOT - 1000) });
    const out = sweepInterruptedRuns();
    expect(out.flagged).toEqual([]);
    expect(out.cleared).toBe(5);
    for (const id of ["job", "under-job", "archived", "retired", "native"]) {
      expect(rec(id).runStartedAt, id).toBeUndefined();
      expect(rec(id).interruptedByRestartAt, id).toBeUndefined();
    }
    expect(state.interruptedCount()).toBe(0);
  });

  it("ignores a run started in this process, and one with a live registry entry", () => {
    chat("fresh", {}, { runStartedAt: iso(BOOT + 1000) });
    chat("live", {}, { runStartedAt: iso(BOOT - 1000) });
    sessionRegistry.register("live", { type: "web", emitter: new EventEmitter() });
    try {
      expect(sweepInterruptedRuns().flagged).toEqual([]);
      expect(rec("fresh").runStartedAt).toBe(iso(BOOT + 1000));
    } finally {
      sessionRegistry.unregister("live");
    }
  });

  it("is idempotent", () => {
    chat("a", {}, { runStartedAt: iso(BOOT - 1000) });
    expect(sweepInterruptedRuns().flagged).toEqual(["a"]);
    const at = rec("a").interruptedByRestartAt;
    expect(sweepInterruptedRuns().flagged).toEqual([]);
    expect(rec("a").interruptedByRestartAt).toBe(at);
    expect(state.interruptedCount()).toBe(1);
  });

  it("picks up a flag nobody resolved before the previous process died", () => {
    chat("old", {}, { interruptedByRestartAt: iso(BOOT - 86_400_000) });
    sweepInterruptedRuns();
    expect(state.isAwaitingRestartDecision("old")).toBe(true);
    expect(rec("old").interruptedByRestartAt).toBe(iso(BOOT - 86_400_000));
  });

  it("relates a flagged chat to its flagged ancestors and its callback parents", () => {
    chat("p", {}, { runStartedAt: iso(BOOT - 1000) });
    chat("c", { parentChatId: "p" }, { runStartedAt: iso(BOOT - 1000) });
    chat("other", {}, { runStartedAt: iso(BOOT - 1000) });
    chat("followed", {}, { runStartedAt: iso(BOOT - 1000) });
    callbacks.registerCompletionCallback({ childChatId: "followed", parentChatId: "other", kind: "continued" });
    sweepInterruptedRuns();
    expect(state.bootInterrupted.get("c")!.relatedParents).toEqual(["p"]);
    expect(state.bootInterrupted.get("followed")!.relatedParents).toEqual(["other"]);
  });

  it("settles waiting callbacks: a flagged child's stay, a lost child's become ready, a job parent's stay", () => {
    chat("parent");
    chat("flagged-child", { parentChatId: "parent" }, { runStartedAt: iso(BOOT - 1000) });
    chat("gone-child", { parentChatId: "parent" });
    chat("job-parent", { jobRunId: "r" });
    chat("job-child", { parentChatId: "job-parent" });
    callbacks.registerCompletionCallback({ childChatId: "flagged-child", parentChatId: "parent", kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "gone-child", parentChatId: "parent", kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "job-child", parentChatId: "job-parent", kind: "spawned" });
    sweepInterruptedRuns();
    const ready = callbacks.getReadyForParent("parent");
    expect(ready.map((c) => [c.childChatId, c.outcome])).toEqual([["gone-child", "lost"]]);
    expect(
      callbacks
        .listWaitingCallbacks()
        .map((c) => c.childChatId)
        .sort(),
    ).toEqual(["flagged-child", "job-child"]);
  });
});
