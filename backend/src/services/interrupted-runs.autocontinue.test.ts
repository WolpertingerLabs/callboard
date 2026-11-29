/**
 * Startup recovery: ready callbacks go out at boot, and the opt-in
 * auto-continue resumes recent cut-off chats — each run at most once.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-interrupted-auto-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { initRunMarkerRecorder } = await import("./run-markers.js");
const { resetDaemonHeartbeatForTesting } = await import("./daemon-heartbeat.js");
const ir = await import("./interrupted-runs.js");
const state = await import("./interrupted-runs-state.js");
const callbacks = await import("./session-callbacks.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
initRunMarkerRecorder();

const BOOT = Date.parse("2026-01-01T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const chatsDir = join(tmpRoot, "chats");
const settingsPath = join(tmpRoot, "agent-settings.json");

function chat(id: string, cutOffAgoMs: number, restartAutoContinues?: number): void {
  chatFileService.upsertChat(id, "/tmp/folder", id, { metadata: JSON.stringify({ provider: "claude-code" }) });
  chatFileService.setRunState(id, { set: { runStartedAt: iso(BOOT - cutOffAgoMs), ...(restartAutoContinues && { restartAutoContinues }) } });
}

function settings(s: Record<string, unknown>): void {
  writeFileSync(settingsPath, JSON.stringify({ proxyMode: "local", ...s }));
}

const heartbeatPath = join(tmpRoot, "daemon-heartbeat.json");
/** The previous daemon, as its heartbeat file describes it. */
function previousDaemon(hb: { bootedAt?: number; cleanExit?: boolean }): void {
  writeFileSync(
    heartbeatPath,
    JSON.stringify({
      ...(hb.bootedAt !== undefined && { bootedAt: iso(hb.bootedAt) }),
      ...(hb.cleanExit && { cleanExitAt: iso(BOOT - 60_000) }),
    }),
  );
  resetDaemonHeartbeatForTesting();
}

let started: string[];
let refuse: Set<string>;
let counterAtStart: Map<string, number | undefined>;
const idle = vi.fn(async () => false);

beforeEach(() => {
  for (const id of Object.keys(sessionRegistry.getAll())) sessionRegistry.unregister(id);
  for (const f of readdirSync(chatsDir)) rmSync(join(chatsDir, f));
  rmSync(join(tmpRoot, "session-callbacks.json"), { force: true });
  rmSync(settingsPath, { force: true });
  ir.resetInterruptedRunsForTesting();
  state.resetInterruptedStateForTesting();
  started = [];
  refuse = new Set();
  counterAtStart = new Map();
  // By default the previous daemon exited cleanly an hour after booting.
  previousDaemon({ bootedAt: Date.now() - HOUR, cleanExit: true });
  idle.mockClear();
  ir.setInterruptedRunsDepsForTesting({
    bootAt: BOOT,
    now: () => BOOT,
    sleep: async () => {},
    handleChatIdle: idle,
    transcriptMtimeMs: () => undefined,
    startChatTurn: async ({ chatId }) => {
      counterAtStart.set(chatId, chatFileService.getChat(chatId)?.restartAutoContinues);
      if (refuse.has(chatId)) return { ok: false, status: 409, body: { error: "branch_drift", message: "branch moved" } };
      started.push(chatId);
      const emitter = new EventEmitter();
      sessionRegistry.register(chatId, { type: "web", emitter });
      return { ok: true, emitter };
    },
  });
});

async function recover(): Promise<void> {
  ir.sweepInterruptedRuns();
  await ir.runStartupRecovery();
  await ir.waitForResumeQueuesForTesting();
}

describe("runStartupRecovery", () => {
  it("delivers callbacks the previous process left ready", async () => {
    chatFileService.upsertChat("p", "/tmp/folder", "p", { metadata: "{}" });
    callbacks.registerCompletionCallback({ childChatId: "gone", parentChatId: "p", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.markChildComplete("gone");
    await recover();
    await new Promise((r) => setTimeout(r, 0));
    expect(idle).toHaveBeenCalledWith("p");
  });

  it("does not deliver ready callbacks from before the previous process, or with no heartbeat at all", async () => {
    chatFileService.upsertChat("p", "/tmp/folder", "p", { metadata: "{}" });
    callbacks.registerCompletionCallback({ childChatId: "gone", parentChatId: "p", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.markChildComplete("gone");
    previousDaemon({ bootedAt: Date.now() + HOUR, cleanExit: true }); // registered before that process booted
    await recover();
    await new Promise((r) => setTimeout(r, 0));
    expect(idle).not.toHaveBeenCalled();

    ir.resetInterruptedRunsForTesting();
    ir.setInterruptedRunsDepsForTesting({ bootAt: BOOT, now: () => BOOT, sleep: async () => {}, handleChatIdle: idle });
    rmSync(heartbeatPath, { force: true });
    resetDaemonHeartbeatForTesting();
    await recover();
    await new Promise((r) => setTimeout(r, 0));
    expect(idle).not.toHaveBeenCalled();
  });

  it("never delivers at startup to a deleted or archived parent", async () => {
    chatFileService.upsertChat("root", "/tmp/folder", "root", { metadata: "{}" });
    chatFileService.upsertChat("archived", "/tmp/folder", "archived", { metadata: JSON.stringify({ parentChatId: "root", childArchived: true }) });
    callbacks.registerCompletionCallback({ childChatId: "c1", parentChatId: "archived", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.registerCompletionCallback({ childChatId: "c2", parentChatId: "deleted", ceiling: { permissions: null }, kind: "spawned" });
    callbacks.markChildComplete("c1");
    callbacks.markChildComplete("c2");
    await recover();
    await new Promise((r) => setTimeout(r, 0));
    expect(idle).not.toHaveBeenCalled();
  });

  it("does not auto-continue by default", async () => {
    chat("a", HOUR);
    await recover();
    expect(started).toEqual([]);
    expect(state.isAwaitingRestartDecision("a")).toBe(true);
  });

  it("auto-continues chats cut off within the window, and records why it passed the others over", async () => {
    settings({ autoContinueInterruptedChats: true, autoContinueInterruptedMaxAgeHours: 2 });
    chat("recent", HOUR);
    chat("old", 3 * HOUR);
    await recover();
    expect(started).toEqual(["recent"]);
    expect(state.isAwaitingRestartDecision("old")).toBe(true);
    expect(ir.listInterrupted().groups[0].chats[0]).toMatchObject({ chatId: "old", autoContinueSkippedReason: "too_old" });
  });

  it("uses the 6-hour default window", async () => {
    settings({ autoContinueInterruptedChats: true });
    chat("five", 5 * HOUR);
    chat("seven", 7 * HOUR);
    await recover();
    expect(started).toEqual(["five"]);
  });

  it("never auto-continues with a window of 0", async () => {
    settings({ autoContinueInterruptedChats: true, autoContinueInterruptedMaxAgeHours: 0 });
    chat("a", 1000);
    await recover();
    expect(started).toEqual([]);
  });

  it("spends the run's one auto-continue before starting it; a clean stop gives it back", async () => {
    settings({ autoContinueInterruptedChats: true });
    chat("a", HOUR);
    await recover();
    expect(counterAtStart.get("a")).toBe(1);
    expect(chatFileService.getChat("a")!.restartAutoContinues).toBe(1);
    sessionRegistry.unregister("a");
    expect(chatFileService.getChat("a")!.restartAutoContinues).toBeUndefined();
  });

  it("does not auto-continue a run that was already auto-continued once", async () => {
    settings({ autoContinueInterruptedChats: true });
    chat("again", HOUR, 1);
    await recover();
    expect(started).toEqual([]);
    expect(state.autoSkipReasons.get("again")).toBe("already_auto_continued");
  });

  it("a refused auto-continue keeps the run's one try and says why", async () => {
    settings({ autoContinueInterruptedChats: true });
    chat("drift", HOUR);
    refuse.add("drift");
    await recover();
    expect(counterAtStart.get("drift")).toBe(1); // spent before the start…
    expect(chatFileService.getChat("drift")!.restartAutoContinues).toBeUndefined(); // …and refunded
    expect(state.autoSkipReasons.get("drift")).toBe("auto_continue_refused");
    expect(state.isAwaitingRestartDecision("drift")).toBe(true);
  });

  it("waits for the previous daemon's process to be stopped, and skips a chat whose process survives", async () => {
    settings({ autoContinueInterruptedChats: true });
    chatFileService.upsertChat("stuck", "/tmp/folder", "stuck", { metadata: JSON.stringify({ provider: "claude-code" }) });
    chatFileService.setRunState("stuck", { set: { runStartedAt: iso(BOOT - HOUR), runProcess: { pid: 9, startTime: "1", marker: "m" } } });
    chatFileService.upsertChat("stopped", "/tmp/folder", "stopped", { metadata: JSON.stringify({ provider: "claude-code" }) });
    chatFileService.setRunState("stopped", { set: { runStartedAt: iso(BOOT - HOUR), runProcess: { pid: 10, startTime: "1", marker: "n" } } });
    const alive = new Set([9, 10]);
    ir.setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      now: () => BOOT,
      // A real (if tiny) timer: the bounded wait races the kills, which settle first.
      sleep: () => new Promise((r) => setTimeout(r, 20)),
      handleChatIdle: idle,
      transcriptMtimeMs: () => undefined,
      isProcessAlive: (rec) => alive.has(rec.pid),
      terminateOrphan: async (rec) => {
        if (rec.pid === 9) return false; // survives
        alive.delete(rec.pid);
        return true;
      },
      startChatTurn: async ({ chatId }) => {
        started.push(chatId);
        const emitter = new EventEmitter();
        sessionRegistry.register(chatId, { type: "web", emitter });
        return { ok: true, emitter };
      },
    });
    await recover();
    expect(started).toEqual(["stopped"]);
    expect(state.autoSkipReasons.get("stuck")).toBe("previous_run_alive");
  });

  it("skips a chat it can't vouch for: no process record after an unclean exit", async () => {
    settings({ autoContinueInterruptedChats: true });
    previousDaemon({ bootedAt: Date.now() - HOUR }); // no cleanExitAt
    chat("unknown", HOUR);
    await recover();
    expect(started).toEqual([]);
    expect(state.autoSkipReasons.get("unknown")).toBe("may_still_be_running");
  });

  it("waits for a live entry on the old transcript (the CLI watcher's) to lapse, then continues", async () => {
    settings({ autoContinueInterruptedChats: true });
    chat("watched", HOUR);
    ir.sweepInterruptedRuns();
    // The CLI watcher saw the old process's last transcript writes.
    sessionRegistry.register("watched", { type: "cli" });
    let slept = 0;
    ir.setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      now: () => BOOT,
      handleChatIdle: idle,
      transcriptMtimeMs: () => undefined,
      sleep: async (ms) => {
        slept += ms;
        // …and it times out a few seconds later.
        if (slept >= 3000 && sessionRegistry.has("watched")) sessionRegistry.unregister("watched");
      },
      startChatTurn: async ({ chatId }) => {
        started.push(chatId);
        const emitter = new EventEmitter();
        sessionRegistry.register(chatId, { type: "web", emitter });
        return { ok: true, emitter };
      },
    });
    await ir.runStartupRecovery();
    await ir.waitForResumeQueuesForTesting();
    expect(started).toEqual(["watched"]);
  });

  it("leaves a chat whose live entry never lapses for the user", async () => {
    settings({ autoContinueInterruptedChats: true });
    chat("stays", HOUR);
    ir.sweepInterruptedRuns();
    sessionRegistry.register("stays", { type: "cli" });
    ir.setInterruptedRunsDepsForTesting({
      bootAt: BOOT,
      now: () => BOOT,
      handleChatIdle: idle,
      transcriptMtimeMs: () => undefined,
      sleep: async () => {},
      idleWaitMs: 5000,
    });
    await ir.runStartupRecovery();
    expect(started).toEqual([]);
    expect(state.autoSkipReasons.get("stays")).toBe("may_still_be_running");
    sessionRegistry.unregister("stays");
  });
});
