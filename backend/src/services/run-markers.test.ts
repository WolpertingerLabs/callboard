/**
 * The run marker mirrors the session registry: `runStartedAt` is on a record
 * for exactly as long as a web run is registered, whatever ends it — and
 * writing it never moves `updated_at` and never throws out of the emit.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

const probe = vi.hoisted(() => ({ chatsDir: "", readdirCalls: 0 }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (probe.chatsDir && String(args[0]) === probe.chatsDir) probe.readdirCalls++;
      return actual.readdirSync(...args);
    },
  };
});

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-run-markers-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
probe.chatsDir = join(tmpRoot, "chats");

const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { initRunMarkerRecorder, freezeRunMarkers, resetRunMarkersForTesting } = await import("./run-markers.js");
const state = await import("./interrupted-runs-state.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

let n = 0;
function makeChat(extra: Record<string, unknown> = {}): string {
  const id = `chat-${++n}`;
  chatFileService.upsertChat(id, "/tmp/folder", id, { metadata: "{}", updated_at: "2020-01-01T00:00:00.000Z" });
  if (Object.keys(extra).length) chatFileService.setRunState(id, { set: extra });
  return id;
}

const web = () => ({ type: "web" as const, emitter: new EventEmitter(), abortController: new AbortController() });

beforeEach(() => {
  resetRunMarkersForTesting();
  state.resetInterruptedStateForTesting();
  initRunMarkerRecorder();
});
afterEach(() => {
  for (const id of Object.keys(sessionRegistry.getAll())) sessionRegistry.unregister(id);
  resetRunMarkersForTesting();
});

describe("run markers", () => {
  it("register sets runStartedAt and clears interruptedByRestartAt; unregister clears the marker and the auto-continue count", () => {
    const id = makeChat({ interruptedByRestartAt: "2020-01-02T00:00:00.000Z", restartAutoContinues: 1 });
    sessionRegistry.register(id, web());
    let rec = chatFileService.getChat(id)!;
    expect(rec.runStartedAt).toEqual(expect.any(String));
    expect(rec.interruptedByRestartAt).toBeUndefined();
    expect(rec.restartAutoContinues).toBe(1);

    sessionRegistry.unregister(id);
    rec = chatFileService.getChat(id)!;
    expect(rec.runStartedAt).toBeUndefined();
    expect(rec.restartAutoContinues).toBeUndefined();
  });

  it("never moves updated_at", () => {
    const id = makeChat();
    sessionRegistry.register(id, web());
    sessionRegistry.unregister(id);
    expect(chatFileService.getChat(id)!.updated_at).toBe("2020-01-01T00:00:00.000Z");
  });

  it("the stop's write reads the record by session id, with no scan, for a chat whose id is not its session id", () => {
    const created = chatFileService.createChat("/tmp/folder", `sess-${++n}`);
    expect(created.id).not.toBe(created.session_id);
    sessionRegistry.register(created.id, web());
    expect(chatFileService.getChat(created.id)!.runStartedAt).toEqual(expect.any(String));
    probe.readdirCalls = 0;
    sessionRegistry.unregister(created.id);
    expect(probe.readdirCalls).toBe(0);
    expect(chatFileService.getChatBySessionId(created.session_id)!.runStartedAt).toBeUndefined();
  });

  it("ignores CLI sessions", () => {
    const id = makeChat();
    sessionRegistry.register(id, { type: "cli" });
    expect(chatFileService.getChat(id)!.runStartedAt).toBeUndefined();
  });

  it("migrate(new-… → id): no lookup for the temp id, a marker on the real one", () => {
    const id = makeChat();
    sessionRegistry.register("new-123", web());
    probe.readdirCalls = 0;
    sessionRegistry.migrate("new-123", id);
    expect(probe.readdirCalls).toBe(0);
    expect(chatFileService.getChat(id)!.runStartedAt).toEqual(expect.any(String));
  });

  it("a register over a live entry clears, then sets", () => {
    const id = makeChat();
    sessionRegistry.register(id, web());
    const first = chatFileService.getChat(id)!.runStartedAt;
    const spy = vi.spyOn(chatFileService, "setRunState");
    sessionRegistry.register(id, web());
    expect(spy.mock.calls.map((c) => c[1])).toEqual([
      { clear: ["runStartedAt", "restartAutoContinues", "runProcess"] },
      { set: { runStartedAt: expect.any(String) }, clear: ["interruptedByRestartAt", "runProcess"] },
    ]);
    spy.mockRestore();
    expect(chatFileService.getChat(id)!.runStartedAt).toEqual(expect.any(String));
    expect(first).toEqual(expect.any(String));
  });

  it("the stale finally of a superseded run leaves the replacement's marker", () => {
    const id = makeChat();
    const old = web();
    sessionRegistry.register(id, old);
    const replacement = web();
    sessionRegistry.register(id, replacement);
    // The old run's guarded finally: the entry is no longer its own, so it does not unregister.
    if (sessionRegistry.get(id)?.emitter === old.emitter) sessionRegistry.unregister(id);
    expect(chatFileService.getChat(id)!.runStartedAt).toEqual(expect.any(String));
  });

  it("a failing write never propagates out of the registry emit", () => {
    const id = makeChat();
    const spy = vi.spyOn(chatFileService, "setRunState").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => sessionRegistry.register(id, web())).not.toThrow();
    expect(() => sessionRegistry.unregister(id)).not.toThrow();
    spy.mockRestore();
  });

  it("a run registering clears the in-memory flag and bumps the session version", () => {
    const id = makeChat({ interruptedByRestartAt: "2020-01-02T00:00:00.000Z" });
    state.flagged.add(id);
    state.bootInterrupted.set(id, { chatId: id, title: null, relatedParents: [], resolution: "pending" });
    const before = sessionRegistry.version;
    sessionRegistry.register(id, web());
    expect(state.isAwaitingRestartDecision(id)).toBe(false);
    expect(state.bootInterrupted.get(id)!.resolution).toBe("continued");
    // register bumps once itself; noteRunStarted once more.
    expect(sessionRegistry.version).toBe(before + 2);
  });

  it("frozen for shutdown: a stop keeps the marker", () => {
    const id = makeChat();
    sessionRegistry.register(id, web());
    freezeRunMarkers();
    sessionRegistry.unregister(id);
    expect(chatFileService.getChat(id)!.runStartedAt).toEqual(expect.any(String));
  });
});
