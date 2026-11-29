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

let started: string[];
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
  counterAtStart = new Map();
  idle.mockClear();
  ir.setInterruptedRunsDepsForTesting({
    bootAt: BOOT,
    now: () => BOOT,
    sleep: async () => {},
    handleChatIdle: idle,
    startChatTurn: async ({ chatId }) => {
      counterAtStart.set(chatId, chatFileService.getChat(chatId)?.restartAutoContinues);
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
  it("delivers callbacks that were already ready", async () => {
    chatFileService.upsertChat("p", "/tmp/folder", "p", { metadata: "{}" });
    callbacks.registerCompletionCallback({ childChatId: "gone", parentChatId: "p", kind: "spawned" });
    await recover();
    await new Promise((r) => setTimeout(r, 0));
    expect(idle).toHaveBeenCalledWith("p");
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
});
