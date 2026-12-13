/**
 * One `codex exec` per thread at a time (threadWriter.ts).
 *
 * A follow-up message to a running Codex chat aborts the running turn without
 * waiting and resumes the thread at once. The real CLI keeps the thread's
 * writer lock until its graceful SIGTERM shutdown finishes (about 2 s with a
 * tool call in flight), and a resume that arrives first is refused with
 * "thread … already has an active writer", so the new message is lost. These
 * tests drive a fake SDK whose aborted "process" keeps its stream open until
 * told to exit, which is what the real SDK does: its event generator ends only
 * after the child's `exit`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Codex, ThreadEvent } from "@openai/codex-sdk";
import { CodexAgentQuery } from "./CodexAgentQuery.js";
import {
  CODEX_THREAD_BUSY_MESSAGE,
  CODEX_THREAD_WRITER_TIMING,
  currentThreadWriter,
  registerThreadWriter,
  resetThreadWriters,
  threadWriterCount,
} from "./threadWriter.js";
import type { AgentEvent } from "../../ports/events.js";

vi.mock("../../../services/agent-settings.js", () => ({ getAgentSettings: () => ({}) }));

const T = "01a26d40-e2b7-7e30-a9b9-a370fb8255b8";
const OTHER = "01a26d41-07cf-70b0-92a9-cfcd563f81e5";
const MODELS = [{ value: "gpt-5.5", displayName: "GPT-5.5", description: "" }];

type Behaviour = (signal: AbortSignal) => AsyncIterable<ThreadEvent>;

/** The SDK's throw for a refused resume, shaped like the real CLI's stderr. */
function conflictError(): Error {
  return new Error(
    "Codex Exec exited with code 1: ERROR codex_core::session: Failed to create session: thread-store conflict: " +
      `thread ${T} already has an active writer\nError: thread/resume: thread/resume failed: thread ${T} already has an active writer (code -32600)\n`,
  );
}

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

interface Spawn {
  kind: "start" | "resume";
  threadId?: string;
  prompt: string;
}

/**
 * A Codex stub that plays one scripted behaviour per spawn and records the
 * spawns. Like the real SDK, `runStreamed` only hands back a generator and the
 * "process" starts on the stream's first read: that is when a spawn is counted
 * and its behaviour picked. `gate`, when set, holds `runStreamed` itself open
 * until it resolves.
 */
function fakeCodex(behaviours: Behaviour[], opts: { gate?: Promise<void> } = {}): { codex: Codex; spawns: Spawn[]; runStreamedCalls: () => number } {
  const spawns: Spawn[] = [];
  let calls = 0;
  const thread = (kind: "start" | "resume", threadId?: string) => ({
    runStreamed: async (input: unknown, runOpts: { signal: AbortSignal }) => {
      calls++;
      await opts.gate;
      let inner: AsyncIterator<ThreadEvent> | null = null;
      const start = (): AsyncIterator<ThreadEvent> => {
        spawns.push({ kind, threadId, prompt: String(input) });
        const next = behaviours.shift();
        if (!next) throw new Error("unexpected spawn");
        return next(runOpts.signal)[Symbol.asyncIterator]();
      };
      const events: AsyncIterable<ThreadEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            inner ??= start();
            return inner.next();
          },
        }),
      };
      return { events };
    },
  });
  return {
    codex: { startThread: () => thread("start"), resumeThread: (id: string) => thread("resume", id) } as unknown as Codex,
    spawns,
    runStreamedCalls: () => calls,
  };
}

/**
 * A turn on thread `id` that runs until aborted, and after the abort keeps its
 * stream open until `exited` resolves: the CLI's graceful shutdown.
 */
function liveTurn(id: string, exited: Promise<void>): Behaviour {
  return (signal) =>
    (async function* () {
      yield { type: "thread.started", thread_id: id } as ThreadEvent;
      yield { type: "turn.started" } as ThreadEvent;
      await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
      await exited;
      throw abortError();
    })();
}

/** A turn on thread `id` that completes at once. */
function quickTurn(id: string): Behaviour {
  return () =>
    (async function* () {
      yield { type: "thread.started", thread_id: id } as ThreadEvent;
      yield { type: "turn.started" } as ThreadEvent;
      yield { type: "item.completed", item: { id: "i0", type: "agent_message", text: "PONG" } } as ThreadEvent;
      yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } as ThreadEvent;
    })();
}

/** A resume the CLI refuses at thread/resume: no event, then the SDK's throw. */
function refusedResume(): Behaviour {
  return () => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(conflictError()),
    }),
  });
}

function query(codex: Codex, resumeId: string | null, prompt = "hi"): CodexAgentQuery {
  return new CodexAgentQuery({ codex, resumeId, threadOptions: {}, prompt, models: async () => MODELS });
}

/** Drain a query, collecting its events and whatever it threw. */
async function run(q: CodexAgentQuery): Promise<{ events: AgentEvent[]; error: unknown }> {
  const events: AgentEvent[] = [];
  try {
    for await (const event of q) events.push(event);
    return { events, error: null };
  } catch (error) {
    return { events, error };
  }
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await tick(5);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const results = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: "result" }> => e.type === "result");

describe("CodexAgentQuery — one codex exec per thread", () => {
  const savedTiming = { ...CODEX_THREAD_WRITER_TIMING, retryDelaysMs: [...CODEX_THREAD_WRITER_TIMING.retryDelaysMs] };
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    // The rollout tail resolves CODEX_HOME; never let it look at a real one.
    home = mkdtempSync(join(tmpdir(), "codex-thread-writer-"));
    prevHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    resetThreadWriters();
    CODEX_THREAD_WRITER_TIMING.releaseWaitMs = 5_000;
    CODEX_THREAD_WRITER_TIMING.retryDelaysMs = [10, 10, 10];
  });

  afterEach(() => {
    Object.assign(CODEX_THREAD_WRITER_TIMING, savedTiming, { retryDelaysMs: [...savedTiming.retryDelaysMs] });
    resetThreadWriters();
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  /** Start a turn on `threadId` that is live (spawned, not yet aborted). */
  async function startLive(codex: Codex, spawns: unknown[], resumeId: string | null) {
    const q = query(codex, resumeId);
    const done = run(q);
    const before = spawns.length;
    await until(() => spawns.length === before + 1);
    await tick(10); // let thread.started reach the pump
    return { q, done };
  }

  it("a follow-up resume waits for the interrupted run's process to exit", async () => {
    const exit = deferred();
    const { codex, spawns } = fakeCodex([liveTurn(T, exit.promise), quickTurn(T)]);
    const first = await startLive(codex, spawns, T);

    // What sendMessage does: stop the running turn without waiting, then start the next at once.
    void first.q.close();
    const second = run(query(codex, T));
    await tick(100);
    expect(spawns).toHaveLength(1); // the old process is still shutting down: no resume yet

    exit.resolve();
    const { events, error } = await second;
    expect(error).toBeNull();
    expect(spawns).toHaveLength(2);
    expect(results(events).map((r) => r.status)).toEqual(["success"]);
    await first.done;
    expect(threadWriterCount()).toBe(0);
  });

  it("also waits on a new thread whose id arrived in thread.started", async () => {
    const exit = deferred();
    const { codex, spawns } = fakeCodex([liveTurn(T, exit.promise), quickTurn(T)]);
    const first = await startLive(codex, spawns, null);
    expect(currentThreadWriter(T)).toBeDefined();

    void first.q.close();
    const second = run(query(codex, T));
    await tick(100);
    expect(spawns).toHaveLength(1);

    exit.resolve();
    expect((await second).error).toBeNull();
    expect(spawns.map(({ kind, threadId }) => ({ kind, threadId }))).toEqual([
      { kind: "start", threadId: undefined },
      { kind: "resume", threadId: T },
    ]);
    await first.done;
  });

  it("does not make a different thread wait", async () => {
    const exit = deferred();
    const { codex, spawns } = fakeCodex([liveTurn(T, exit.promise), quickTurn(OTHER)]);
    const first = await startLive(codex, spawns, T);
    void first.q.close();

    const { error } = await run(query(codex, OTHER));
    expect(error).toBeNull();
    expect(spawns.map((s) => s.threadId)).toEqual([T, OTHER]);
    exit.resolve();
    await first.done;
  });

  it("removes a thread's entry once it settles, never a newer run's", async () => {
    const older = deferred();
    const newer = deferred();
    registerThreadWriter(T, older.promise);
    const olderEntry = currentThreadWriter(T);
    registerThreadWriter(T, newer.promise);
    const newerEntry = currentThreadWriter(T);
    expect(newerEntry).not.toBe(olderEntry);

    older.resolve();
    await olderEntry;
    expect(currentThreadWriter(T)).toBe(newerEntry);

    newer.resolve();
    await newerEntry;
    expect(currentThreadWriter(T)).toBeUndefined();
    expect(threadWriterCount()).toBe(0);
  });

  it("keeps the follow-up's entry when the interrupted run exits after it registered", async () => {
    const exit = deferred();
    const { codex, spawns } = fakeCodex([liveTurn(T, exit.promise), liveTurn(T, Promise.resolve())]);
    const first = await startLive(codex, spawns, T);
    void first.q.close();
    const q2 = query(codex, T);
    const second = run(q2);
    await tick(20);

    exit.resolve();
    await first.done;
    await until(() => spawns.length === 2);
    // The interrupted run settled; the running follow-up still holds the thread.
    expect(currentThreadWriter(T)).toBeDefined();

    await q2.close();
    await second;
    await until(() => threadWriterCount() === 0);
  });

  it("retries a resume refused before any event, and the prompt goes out once", async () => {
    const { codex, spawns } = fakeCodex([refusedResume(), quickTurn(T)]);
    const { events, error } = await run(query(codex, T));
    expect(error).toBeNull();
    expect(spawns).toHaveLength(2);
    // One turn's worth of events: the refused attempt contributed nothing.
    expect(events.filter((e) => e.type === "session_started")).toHaveLength(1);
    expect(results(events).map((r) => r.status)).toEqual(["success"]);
  });

  it("ends in the not-sent message when the thread stays held", async () => {
    const { codex, spawns } = fakeCodex([refusedResume(), refusedResume(), refusedResume(), refusedResume()]);
    const { events, error } = await run(query(codex, T));
    expect(error).toBeNull();
    expect(spawns).toHaveLength(CODEX_THREAD_WRITER_TIMING.retryDelaysMs.length + 1);
    expect(results(events)).toEqual([{ type: "result", status: "error", reason: CODEX_THREAD_BUSY_MESSAGE }]);
    expect(CODEX_THREAD_BUSY_MESSAGE).not.toMatch(/active writer|code -32600/);
    expect(threadWriterCount()).toBe(0);
  });

  it("never retries a conflict that comes after the run emitted something", async () => {
    const late: Behaviour = () =>
      (async function* () {
        yield { type: "thread.started", thread_id: T } as ThreadEvent;
        throw conflictError();
      })();
    const { codex, spawns } = fakeCodex([late, quickTurn(T)]);
    const { error } = await run(query(codex, T));
    expect(spawns).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
  });

  it("never retries a new thread's failure", async () => {
    const { codex, spawns } = fakeCodex([refusedResume(), quickTurn(T)]);
    const { error } = await run(query(codex, null));
    expect(spawns).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
  });

  it("a previous process that never exits: bounded wait, retries, then the not-sent message", async () => {
    CODEX_THREAD_WRITER_TIMING.releaseWaitMs = 100;
    const never = new Promise<void>(() => {});
    const { codex, spawns } = fakeCodex([liveTurn(T, never), refusedResume(), refusedResume(), refusedResume(), refusedResume()]);
    const first = await startLive(codex, spawns, T);
    void first.q.close();

    const started = Date.now();
    const { events, error } = await run(query(codex, T));
    expect(error).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(spawns).toHaveLength(1 + CODEX_THREAD_WRITER_TIMING.retryDelaysMs.length + 1);
    expect(results(events)).toEqual([{ type: "result", status: "error", reason: CODEX_THREAD_BUSY_MESSAGE }]);
  });

  it("an abort while waiting for the previous process ends promptly, spawning nothing", async () => {
    CODEX_THREAD_WRITER_TIMING.releaseWaitMs = 60_000;
    const never = new Promise<void>(() => {});
    const { codex, spawns } = fakeCodex([liveTurn(T, never)]);
    const first = await startLive(codex, spawns, T);
    void first.q.close();

    const q2 = query(codex, T);
    const second = run(q2);
    await tick(30);
    const aborted = Date.now();
    await q2.close();
    const { events, error } = await second;
    expect(Date.now() - aborted).toBeLessThan(1_000);
    expect(error).toBeNull();
    expect(events).toEqual([]);
    expect(spawns).toHaveLength(1);
  });

  it("an abort during a retry backoff ends promptly", async () => {
    CODEX_THREAD_WRITER_TIMING.retryDelaysMs = [60_000];
    const { codex, spawns } = fakeCodex([refusedResume(), quickTurn(T)]);
    const q = query(codex, T);
    const pending = run(q);
    await until(() => spawns.length === 1);
    await tick(20);
    const aborted = Date.now();
    await q.close();
    const { events, error } = await pending;
    expect(Date.now() - aborted).toBeLessThan(1_000);
    expect(error).toBeNull();
    expect(events).toEqual([]);
    expect(spawns).toHaveLength(1);
    expect(threadWriterCount()).toBe(0);
  });

  it("A/B/C: a run aborted while waiting still holds its place until the run it waited on exits", async () => {
    const exitA = deferred();
    const { codex, spawns } = fakeCodex([liveTurn(T, exitA.promise), quickTurn(T)]);
    const a = await startLive(codex, spawns, T);

    // B interrupts A and waits for it; C interrupts B before A has exited.
    void a.q.close();
    const qB = query(codex, T, "B");
    const b = run(qB);
    await tick(20);
    await qB.close();
    expect(await b).toEqual({ events: [], error: null });

    const c = run(query(codex, T, "C"));
    await tick(100);
    expect(spawns).toHaveLength(1); // only A: C must not resume while A still holds the thread

    exitA.resolve();
    const { error } = await c;
    expect(error).toBeNull();
    expect(spawns.map((s) => s.prompt)).toEqual(["hi", "C"]);
    await a.done;
    await until(() => threadWriterCount() === 0);
  });

  it("an abort before the stream's first read spawns no process", async () => {
    const gate = deferred();
    const { codex, spawns, runStreamedCalls } = fakeCodex([quickTurn(T)], { gate: gate.promise });
    const q = query(codex, T);
    const pending = run(q);
    await until(() => runStreamedCalls() === 1);

    await q.close();
    gate.resolve();
    expect(await pending).toEqual({ events: [], error: null });
    expect(spawns).toHaveLength(0);
    expect(threadWriterCount()).toBe(0);
  });

  it("a refused run keeps the thread while it retries: a later run queues behind it", async () => {
    CODEX_THREAD_WRITER_TIMING.retryDelaysMs = [150];
    const { codex, spawns } = fakeCodex([refusedResume(), quickTurn(T), quickTurn(T)]);
    const b = run(query(codex, T, "B"));
    await until(() => spawns.length === 1);
    await tick(20); // B is in its backoff now

    const c = run(query(codex, T, "C"));
    await tick(60);
    expect(spawns.map((s) => s.prompt)).toEqual(["B"]);

    expect((await b).error).toBeNull();
    expect((await c).error).toBeNull();
    expect(spawns.map((s) => s.prompt)).toEqual(["B", "B", "C"]);
  });

  it("B/C/D: a stream that never ends costs only the run right after it one timeout", async () => {
    CODEX_THREAD_WRITER_TIMING.releaseWaitMs = 150;
    const never = new Promise<void>(() => {});
    const { codex, spawns } = fakeCodex([liveTurn(T, never), quickTurn(T), quickTurn(T), quickTurn(T)]);
    const a = await startLive(codex, spawns, T);
    void a.q.close();

    const timed = async (prompt: string) => {
      const started = Date.now();
      const { error } = await run(query(codex, T, prompt));
      expect(error).toBeNull();
      return Date.now() - started;
    };
    expect(await timed("B")).toBeGreaterThanOrEqual(140); // B waits A out
    expect(await timed("C")).toBeLessThan(100); // C and D do not inherit A's hang
    expect(await timed("D")).toBeLessThan(100);
    expect(spawns.map((s) => s.prompt)).toEqual(["hi", "B", "C", "D"]);
    // A never ends, yet nothing stays registered.
    await until(() => threadWriterCount() === 0);
  });
});
