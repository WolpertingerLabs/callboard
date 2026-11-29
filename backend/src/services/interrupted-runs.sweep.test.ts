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
const {
  sweepInterruptedRuns,
  setInterruptedRunsDepsForTesting,
  resetInterruptedRunsForTesting,
  estimateCutoff,
  listInterrupted,
  continueInterrupted,
  waitForOrphanKillsForTesting,
} = await import("./interrupted-runs.js");
const { runStartedInThisProcess } = await import("./run-markers.js");
const state = await import("./interrupted-runs-state.js");
const callbacks = await import("./session-callbacks.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const BOOT = Date.parse("2026-01-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const heartbeatPath = join(tmpRoot, "daemon-heartbeat.json");
const chatsDir = join(tmpRoot, "chats");

function chat(
  id: string,
  meta: Record<string, unknown> = {},
  run: { runStartedAt?: string; interruptedByRestartAt?: string; runProcess?: { pid: number; startTime: string; marker: string } } = {},
): void {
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

  it("ignores a chat with a live registry entry, and remembers runs that registered in this process", () => {
    chat("live", {}, { runStartedAt: iso(BOOT - 1000) });
    sessionRegistry.register("live", { type: "web", emitter: new EventEmitter() });
    try {
      expect(sweepInterruptedRuns().flagged).toEqual([]);
      expect(runStartedInThisProcess(rec("live"))).toBe(true);
    } finally {
      sessionRegistry.unregister("live");
    }
  });

  it("flags a previous process's marker even when it is dated after this boot (clock stepped back)", () => {
    chat("skewed", {}, { runStartedAt: iso(BOOT + 3_600_000) });
    expect(sweepInterruptedRuns().flagged).toEqual(["skewed"]);
    // Dated no later than this boot.
    expect(rec("skewed").interruptedByRestartAt).toBe(iso(BOOT));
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
    callbacks.registerCompletionCallback({ childChatId: "followed", parentChatId: "other", ceiling: { permissions: null }, kind: "continued" });
    sweepInterruptedRuns();
    expect(state.bootInterrupted.get("c")!.relatedParents).toEqual(["p"]);
    expect(state.bootInterrupted.get("followed")!.relatedParents).toEqual(["other"]);
  });

  it("settles waiting callbacks: a flagged child's stay, a lost child's become ready, a job parent's stay", () => {
    // Registered during the previous process's lifetime.
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(Date.now() - 60_000), lastAliveAt: iso(Date.now() - 1000) }));
    chat("parent");
    chat("flagged-child", { parentChatId: "parent" }, { runStartedAt: iso(BOOT - 1000) });
    chat("gone-child", { parentChatId: "parent" });
    chat("job-parent", { jobRunId: "r" });
    chat("job-child", { parentChatId: "job-parent" });
    callbacks.registerCompletionCallback({ childChatId: "flagged-child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "gone-child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "job-child", parentChatId: "job-parent", ceiling: { permissions: null }, kind: "spawned" });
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

  it("leaves a waiting callback from before the previous process alone (no lost settlement)", () => {
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(Date.now() + 60_000), lastAliveAt: iso(Date.now() + 120_000) }));
    chat("parent");
    chat("old-child", { parentChatId: "parent" });
    callbacks.registerCompletionCallback({ childChatId: "old-child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    sweepInterruptedRuns();
    expect(callbacks.listWaitingCallbacks().map((c) => c.childChatId)).toEqual(["old-child"]);
    expect(callbacks.getReadyForParent("parent")).toEqual([]);
  });

  it("settles nothing as lost with no previous heartbeat, unless the child had a run marker", () => {
    chat("parent");
    chat("quiet-child", { parentChatId: "parent" });
    chat("cut-child", { parentChatId: "parent", provider: "cline" }, { runStartedAt: iso(BOOT - 1000) }); // cut off, not resumable
    callbacks.registerCompletionCallback({ childChatId: "quiet-child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "cut-child", parentChatId: "parent", ceiling: { permissions: null }, kind: "spawned" });
    sweepInterruptedRuns();
    expect(callbacks.getReadyForParent("parent").map((c) => [c.childChatId, c.outcome])).toEqual([["cut-child", "lost"]]);
    expect(callbacks.listWaitingCallbacks().map((c) => c.childChatId)).toEqual(["quiet-child"]);
  });

  it("never settles as lost for a deleted or archived parent", () => {
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(Date.now() - 60_000), lastAliveAt: iso(Date.now() - 1000) }));
    chat("root");
    chat("archived-parent", { parentChatId: "root", childArchived: true });
    chat("child-a");
    chat("child-b");
    callbacks.registerCompletionCallback({ childChatId: "child-a", parentChatId: "archived-parent", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "child-b", parentChatId: "deleted-parent", ceiling: { permissions: null }, kind: "spawned" });
    sweepInterruptedRuns();
    expect(
      callbacks
        .listWaitingCallbacks()
        .map((c) => c.childChatId)
        .sort(),
    ).toEqual(["child-a", "child-b"]);
  });
});

describe("provider processes the previous daemon left running", () => {
  const proc = { pid: 4242, startTime: "123", marker: "m-1" };

  it("stops a live one, refuses Continue until it is gone, and clears the record", async () => {
    let alive = true;
    let release!: () => void;
    const killed = new Promise<void>((r) => (release = r));
    setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      isProcessAlive: () => alive,
      terminateOrphan: async () => {
        await killed;
        alive = false;
        return true;
      },
    });
    chat("orphaned", {}, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns();
    // Kept on disk until the kill is confirmed: a daemon dying mid-kill still knows at the next boot.
    expect(rec("orphaned").runProcess).toEqual(proc);
    expect(state.orphanedRuns.has("orphaned")).toBe(true);
    expect(continueInterrupted(["orphaned"])).toEqual({ accepted: [], skipped: [{ chatId: "orphaned", reason: "previous_run_alive" }] });
    expect(listInterrupted().groups[0].chats[0]).toMatchObject({ chatId: "orphaned", previousRunAlive: true });
    expect(() => state.assertNoOrphanedRun("orphaned")).toThrow(state.PreviousRunAliveError);

    release();
    await waitForOrphanKillsForTesting();
    expect(state.orphanedRuns.has("orphaned")).toBe(false);
    expect(rec("orphaned").runProcess).toBeUndefined(); // confirmed gone: the record goes
    expect(listInterrupted().groups[0].chats[0].previousRunAlive).toBeUndefined();
    expect(listInterrupted().groups[0].chats[0].previousRunSurvived).toBeUndefined();
  });

  it("stops one for a chat that is not flagged too (a job's), without flagging it", async () => {
    const terminate = vi.fn(async () => true);
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, isProcessAlive: () => true, terminateOrphan: terminate });
    chat("job-step", { jobRunId: "r" }, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns();
    await waitForOrphanKillsForTesting();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(state.interruptedCount()).toBe(0);
  });

  it("does nothing for a recorded process that is no longer the previous run's", async () => {
    const terminate = vi.fn(async () => true);
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, isProcessAlive: () => false, terminateOrphan: terminate });
    chat("dead", {}, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns();
    // Refused until the (asynchronous) check has looked: fail closed…
    expect(state.orphanedRuns.has("dead")).toBe(true);
    await waitForOrphanKillsForTesting();
    expect(rec("dead").runProcess).toBeUndefined(); // nothing alive: the record goes
    // …and released once it found nothing alive.
    expect(terminate).not.toHaveBeenCalled();
    expect(state.orphanedRuns.size).toBe(0);
    expect(state.uncertainRuns.size).toBe(0);
  });

  it("marks a chat with no process record as uncertain after an unclean exit, not after a clean one", () => {
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, transcriptMtimeMs: () => undefined });
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(BOOT - 7200_000), lastAliveAt: iso(BOOT - 60_000) }));
    chat("pi-chat", { provider: "pi" }, { runStartedAt: iso(BOOT - 1000) });
    sweepInterruptedRuns();
    expect(state.uncertainRuns.has("pi-chat")).toBe(true);
    expect(listInterrupted().groups[0].chats[0].mayStillBeRunning).toBe(true);

    resetDaemonHeartbeatForTesting();
    resetInterruptedRunsForTesting();
    state.resetInterruptedStateForTesting();
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, transcriptMtimeMs: () => undefined });
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(BOOT - 7200_000), lastAliveAt: iso(BOOT - 60_000), cleanExitAt: iso(BOOT - 60_000) }));
    chat("pi-chat-2", { provider: "pi" }, { runStartedAt: iso(BOOT - 1000) });
    sweepInterruptedRuns();
    expect(state.uncertainRuns.size).toBe(0);
    expect(
      listInterrupted()
        .groups.flatMap((g) => g.chats)
        .find((c) => c.chatId === "pi-chat-2")!.mayStillBeRunning,
    ).toBeUndefined();
  });

  it("warns when the transcript was written after this boot, even after a clean exit", () => {
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, transcriptMtimeMs: () => BOOT + 5000 });
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(BOOT - 7200_000), lastAliveAt: iso(BOOT - 60_000), cleanExitAt: iso(BOOT - 60_000) }));
    chat("written", { provider: "codex" }, { runStartedAt: iso(BOOT - 1000) });
    sweepInterruptedRuns();
    expect(listInterrupted().groups[0].chats[0].mayStillBeRunning).toBe(true);
  });

  it("does not warn for a recorded process that was stopped, even though its last words reached the transcript after boot", async () => {
    let alive = true;
    setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      transcriptMtimeMs: () => BOOT + 2000,
      isProcessAlive: () => alive,
      terminateOrphan: async () => {
        alive = false;
        return true;
      },
    });
    chat("stopped", {}, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns();
    await waitForOrphanKillsForTesting();
    expect(listInterrupted().groups[0].chats[0].mayStillBeRunning).toBeUndefined();
  });

  it("a process that survives SIGKILL keeps the chat refused, with a message that points to Dismiss or a restart", async () => {
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, isProcessAlive: () => true, terminateOrphan: async () => false });
    chat("stuck", {}, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns();
    expect(state.previousRunAliveMessage("stuck")).toMatch(/still being stopped/);
    // While it is being stopped: alive, not (yet) survived.
    expect(listInterrupted().groups[0].chats[0].previousRunSurvived).toBeUndefined();
    await waitForOrphanKillsForTesting();
    // Survived: the list says so, so a client stops re-reading and stops saying "try again".
    expect(listInterrupted().groups[0].chats[0]).toMatchObject({ chatId: "stuck", previousRunAlive: true, previousRunSurvived: true });
    expect(state.orphanedRuns.has("stuck")).toBe(true);
    expect(state.previousRunAliveMessage("stuck")).toMatch(/still running or couldn.t be checked.*Dismiss it, or restart/);
    expect(() => state.assertNoOrphanedRun("stuck")).toThrow(/still running or couldn.t be checked/);
    await state.waitForOrphanKill("stuck"); // settled, for the job runner
  });

  it("says mayStillBeRunning while the CLI watcher holds the chat (Continue says running)", () => {
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, transcriptMtimeMs: () => undefined });
    writeFileSync(heartbeatPath, JSON.stringify({ bootedAt: iso(BOOT - 7200_000), lastAliveAt: iso(BOOT - 60_000), cleanExitAt: iso(BOOT - 60_000) }));
    chat("watched", {}, { runStartedAt: iso(BOOT - 1000) });
    sweepInterruptedRuns();
    expect(listInterrupted().groups[0].chats[0].mayStillBeRunning).toBeUndefined();
    sessionRegistry.register("watched", { type: "cli" });
    try {
      expect(listInterrupted().groups[0].chats[0].mayStillBeRunning).toBe(true);
      expect(continueInterrupted(["watched"]).skipped).toEqual([{ chatId: "watched", reason: "running" }]);
    } finally {
      sessionRegistry.unregister("watched");
    }
  });

  it("keeps the record until the kill is confirmed; a kill that never settles blocks neither this boot nor the next, which retries it", async () => {
    setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      isProcessAlive: () => true,
      terminateOrphan: () => new Promise<boolean>(() => {}), // a hung kill
    });
    chat("hang", {}, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns(); // returns: nothing in the check or the kill runs synchronously
    await new Promise((r) => setTimeout(r, 10));
    expect(rec("hang").runProcess).toEqual(proc);
    expect(state.orphanedRuns.has("hang")).toBe(true);

    // The daemon dies mid-kill. The next boot still knows about the orphan
    // (the chat is now only a carried flag), and isn't blocked by it either.
    resetInterruptedRunsForTesting();
    state.resetInterruptedStateForTesting();
    const terminate = vi.fn(async () => true);
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, isProcessAlive: () => true, terminateOrphan: terminate });
    sweepInterruptedRuns();
    expect(state.orphanedRuns.has("hang")).toBe(true);
    expect(state.isAwaitingRestartDecision("hang")).toBe(true);
    await waitForOrphanKillsForTesting();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(state.orphanedRuns.has("hang")).toBe(false);
    expect(rec("hang").runProcess).toBeUndefined();
  });

  it("retries an unconfirmed kill for a chat that was never flagged (a job's), without flagging it", async () => {
    const terminate = vi.fn(async () => true);
    setInterruptedRunsDepsForTesting({ bootAt: BOOT, isProcessAlive: () => true, terminateOrphan: terminate });
    // Only the record is left: an earlier boot cleared the marker, then died mid-kill.
    chat("job-left", { jobRunId: "r" }, { runProcess: proc });
    sweepInterruptedRuns();
    await waitForOrphanKillsForTesting();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(state.interruptedCount()).toBe(0);
    expect(rec("job-left").runProcess).toBeUndefined();
  });

  it("never clears a newer run's record when an older kill is confirmed", async () => {
    let release!: () => void;
    setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      isProcessAlive: () => true,
      terminateOrphan: () => new Promise<boolean>((r) => (release = () => r(true))),
    });
    chat("moved-on", {}, { runStartedAt: iso(BOOT - 1000), runProcess: proc });
    sweepInterruptedRuns();
    await new Promise((r) => setTimeout(r, 0));
    const newer = { pid: 5151, startTime: "9", marker: "m-newer" };
    chatFileService.setRunState("moved-on", { set: { runProcess: newer } });
    release();
    await waitForOrphanKillsForTesting();
    expect(rec("moved-on").runProcess).toEqual(newer);
  });
});
