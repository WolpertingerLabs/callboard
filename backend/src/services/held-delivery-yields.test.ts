/**
 * A held-message delivery gives way to any other start on its chat.
 *
 * The delivery starts a turn because the chat went idle; a user sending at
 * that moment starts one because they asked to. Both go through
 * `sendMessage`, whose stop-the-current-run-and-register step stops whichever
 * run is there — so the later of the two used to stop the other's: a held
 * start slowed by its preflight could abort the turn the user had just sent,
 * and a user send landing just after a held start registered cut that run off
 * before the engine saw it while the item was already removed as delivered.
 *
 * Real sendMessage, startChatTurn, held dispatcher, completion handler and
 * registry. Faked: the engine, and the latency of the effort probe
 * (`assertReasoningEffort`, a catalog fetch or Codex CLI probe in
 * production) and of the Claude binary lookup.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentProvider, AgentQuery } from "../agents/ports/AgentProvider.js";
import type { StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-held-yields-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = mkdtempSync(join(tmpdir(), "callboard-held-yields-work-"));
// A named profile the user can switch to.
writeFileSync(
  join(dataDir, "agent-settings.json"),
  JSON.stringify({
    apiProfiles: { "claude-code": [{ id: "cc_alt", name: "Alt", fields: { apiKey: "sk-ant-alt" }, createdAt: "", updatedAt: "" }] },
  }),
);

/** Per-effort probe behaviour: a gate to wait on, or a refusal. */
const probe = vi.hoisted(() => ({ gates: new Map<string, Promise<void>>(), storedGates: new Map<string, Promise<void>>(), refuse: new Set<string>() }));
vi.mock("./reasoning-capabilities.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./reasoning-capabilities.js")>();
  return {
    ...actual,
    assertReasoningEffort: async (input: { effort?: unknown }) => {
      const effort = typeof input.effort === "string" ? input.effort : "";
      const gate = probe.gates.get(effort);
      if (gate) await gate;
      if (probe.refuse.has(effort)) throw new Error(`effort "${effort}" is not supported`);
    },
    // sendMessage's own re-check of the stored effort, after startChatTurn wrote it.
    assertStoredReasoningEffort: async (input: { effort?: unknown }) => {
      const gate = typeof input.effort === "string" ? probe.storedGates.get(input.effort) : undefined;
      if (gate) {
        probe.storedGates.delete(input.effort as string);
        await gate;
      }
    },
  };
});
/** A gate on the Claude binary lookup — after `register`, before the run launches. */
const binary = vi.hoisted(() => ({ gate: null as Promise<void> | null, reached: null as (() => void) | null }));
vi.mock("./claude-binary.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./claude-binary.js")>();
  return {
    ...actual,
    getClaudeCodeExecutablePath: async () => {
      const gate = binary.gate;
      if (gate) {
        binary.gate = null;
        binary.reached?.();
        await gate;
      }
      return actual.getClaudeCodeExecutablePath();
    },
  };
});

const { sendMessage, stopSession } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { startChatTurn } = await import("./chat-turn.js");
const { initHeldMessageDispatcher, cancelHeldDelivery } = await import("./held-message-dispatcher.js");
const { heldMessageService, PAUSE_REASON_STOPPED, PAUSE_REASON_STOPPED_MID_SEND, PAUSE_REASON_BLOCKED, HELD_PROFILE_CHANGED_REASON } =
  await import("./held-message-service.js");
const callbacks = await import("./session-callbacks.js");
const notices = await import("./chat-notices.js");
const { parseChatMetadata } = await import("../utils/chat-metadata.js");

initHeldMessageDispatcher();

/** One engine query: the text it was sent, and how it ended. */
type Run = { text: string; closed: boolean; finish: () => void };

/** Each query parks until released (ends normally) or closed (AbortError). */
function parkedProvider(runs: Run[]): AgentProvider {
  return {
    kind: "claude-code",
    query(opts: any): AgentQuery {
      let release: (() => void) | null = null;
      let aborted = false;
      const run: Run = { text: "", closed: false, finish: () => release?.() };
      runs.push(run);
      if (typeof opts.prompt === "string") run.text = opts.prompt;
      else
        void (async () => {
          for await (const message of opts.prompt as AsyncIterable<unknown>) {
            run.text = JSON.stringify(message);
            break;
          }
        })();
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "session_started", sessionId: opts.options?.resume ?? "s" } as AgentEvent;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          if (aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          yield { type: "result", status: "success" } as AgentEvent;
        },
        accountInfo: async () => null,
        supportedModels: async () => [],
        close: async () => {
          run.closed = true;
          aborted = true;
          release?.();
        },
      };
    },
    buildToolServer: () => ({ mock: true }),
  };
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

function terminal(emitter: { on: (e: string, cb: (v: StreamEvent) => void) => void }) {
  const seen: { event: StreamEvent | null } = { event: null };
  emitter.on("event", (e: StreamEvent) => {
    if (e.type === "done" || e.type === "error") seen.event = e;
  });
  return seen;
}

/** The engine runs, by the text they were sent. */
const sent = (runs: Run[]) =>
  runs.map(
    (r) =>
      (r.text.includes("USER")
        ? "USER"
        : r.text.includes("HELD")
          ? "HELD"
          : r.text.includes("BEHIND")
            ? "BEHIND"
            : r.text.includes("has completed")
              ? "CALLBACK"
              : r.text.includes("CHILD")
                ? "CHILD"
                : "R") + (r.closed ? "(closed)" : ""),
  );
/** The chat's stored effort override. */
const storedEffort = (chatId: string) => parseChatMetadata(chatFileService.getChat(chatId)?.metadata).effort;
/** What the stop route does (POST /:id/stop), minus the HTTP. */
function pressStop(chatId: string): void {
  cancelHeldDelivery(chatId);
  heldMessageService.pause(chatId, PAUSE_REASON_STOPPED);
  if (stopSession(chatId)) chatFileService.markStoppedByUser(chatId);
}

let seq = 0;
/** A chat with turn R running and a message held behind it. */
async function chatWithHeldMessage(held: { effort?: string; apiProfileAtHold?: string } = {}) {
  const chat = chatFileService.createChat(workDir, `hy-${++seq}`, "{}");
  const runs: Run[] = [];
  setAgentProviderForTesting(parkedProvider(runs));
  const r = await sendMessage({ prompt: "R", chatId: chat.id });
  const rEnd = terminal(r);
  await settle();
  heldMessageService.add(chat.id, { text: "HELD message", ...held });
  return { chat, runs, rEnd };
}

/** Resolves on the chat's next `session_stopped`. */
function nextStop(chatId: string): Promise<void> {
  return new Promise((resolve) => {
    const on = (e: { event: string; chatId: string }) => {
      if (e.event === "session_stopped" && e.chatId === chatId) {
        sessionRegistry.off("change", on);
        resolve();
      }
    };
    sessionRegistry.on("change", on);
  });
}

function gate(effort: string): () => void {
  let open!: () => void;
  probe.gates.set(effort, new Promise<void>((resolve) => (open = resolve)));
  return open;
}

afterEach(async () => {
  for (const id of Object.keys(sessionRegistry.getAll())) stopSession(id);
  await settle(50);
  probe.gates.clear();
  probe.storedGates.clear();
  probe.refuse.clear();
  binary.gate = null;
  setAgentProviderForTesting(null);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

describe("a held delivery whose preflight is slower than the user's send", () => {
  for (const via of ["the send route (startChatTurn)", "a direct sendMessage (continue_chat, queue)"] as const) {
    it(`gives way: the user's run survives, the held item goes back in line and is sent after it — ${via}`, async () => {
      const { chat, runs, rEnd } = await chatWithHeldMessage({ effort: "high" });
      const openProbe = gate("high");

      // R ends → the held delivery starts and waits in its effort probe.
      runs[0].finish();
      await settle();
      expect(rEnd.event?.type).toBe("done");
      expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["delivering"]);

      // The user sends now.
      let userEmitter: any;
      if (via === "the send route (startChatTurn)") {
        const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message" });
        expect(turn.ok).toBe(true);
        userEmitter = (turn as { emitter: unknown }).emitter;
      } else {
        userEmitter = await sendMessage({ chatId: chat.id, prompt: "USER message" });
      }
      const userEnd = terminal(userEmitter);
      await settle();

      // The held probe returns: the delivery backs off instead of stopping the user's run.
      openProbe();
      await settle();
      expect(userEnd.event).toBeNull();
      expect(sessionRegistry.get(chat.id)?.emitter).toBe(userEmitter);
      expect(sent(runs)).toEqual(["R", "USER"]);
      expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["queued"]);
      if (via === "the send route (startChatTurn)") {
        // Preempted before its settings write: the user's turn isn't run on the held message's effort.
        expect(parseChatMetadata(chatFileService.getChat(chat.id)?.metadata).effort).toBeUndefined();
      }

      // The user's turn ends → the held message goes out.
      runs[1].finish();
      await settle(600);
      expect(userEnd.event?.type).toBe("done");
      expect((userEnd.event as { reason?: string })?.reason).toBeUndefined();
      expect(sent(runs)).toEqual(["R", "USER", "HELD"]);
      expect(heldMessageService.list(chat.id)).toEqual([]);
    });
  }
});

describe("a held delivery preempted inside sendMessage's preflight", () => {
  /** The held start past startChatTurn, waiting in sendMessage's stored-effort check. */
  async function heldInSendMessagePreflight(items: string[] = []) {
    const ctx = await chatWithHeldMessage({ effort: "high" });
    for (const text of items) heldMessageService.add(ctx.chat.id, { text });
    let openStored!: () => void;
    probe.storedGates.set("high", new Promise<void>((resolve) => (openStored = resolve)));
    ctx.runs[0].finish();
    await settle();
    expect(heldMessageService.list(ctx.chat.id)[0]?.state).toBe("delivering");
    return { ...ctx, openStored };
  }

  it("has written none of its settings: a user send without its own runs on the chat's, not the held message's", async () => {
    const { chat, runs, openStored } = await heldInSendMessagePreflight();
    // Not written yet: the held start can still give way.
    expect(storedEffort(chat.id)).toBeUndefined();
    let effortAtUserStart: unknown = "unread";
    const onStart = (e: { event: string; chatId: string }) => {
      if (e.event === "session_started" && e.chatId === chat.id && effortAtUserStart === "unread") effortAtUserStart = storedEffort(chat.id);
    };
    sessionRegistry.on("change", onStart);
    const userEmitter = await sendMessage({ chatId: chat.id, prompt: "USER message" });
    sessionRegistry.off("change", onStart);
    const userEnd = terminal(userEmitter);
    await settle();

    openStored();
    await settle();
    expect(effortAtUserStart).toBeUndefined();
    expect(storedEffort(chat.id)).toBeUndefined();
    expect(userEnd.event).toBeNull();
    expect(sessionRegistry.get(chat.id)?.emitter).toBe(userEmitter);
    expect(sent(runs)).toEqual(["R", "USER"]);
    expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["queued"]);

    // Delivered after the user's turn, its settings written as it commits.
    runs[1].finish();
    await settle(600);
    expect(sent(runs)).toEqual(["R", "USER", "HELD"]);
    expect(storedEffort(chat.id)).toBe("high");
  });

  for (const userSettings of [{ effort: "medium" }, { apiProfile: "cc_alt" }] as const) {
    it(`gives way, not fails, when the user's send writes the chat's settings — ${JSON.stringify(userSettings)}`, async () => {
      const { chat, runs, openStored } = await heldInSendMessagePreflight(["BEHIND message"]);
      const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message", ...userSettings });
      expect(turn.ok).toBe(true);
      openStored();
      await settle();
      // Back in line, and nothing behind it paused as behind a failure.
      expect(heldMessageService.list(chat.id).map((m) => [m.state, m.reason])).toEqual([
        ["queued", undefined],
        ["queued", undefined],
      ]);
      expect(sent(runs)).toEqual(["R", "USER"]);
    });
  }
});

describe("a user send whose own preflight is slow too", () => {
  it("wins from the moment it is asked for, not from when its preflight ends", async () => {
    const { chat, runs } = await chatWithHeldMessage({ effort: "high" });
    const openHeld = gate("high");
    const openUser = gate("medium");

    runs[0].finish();
    await settle();
    const userTurn = startChatTurn({ chatId: chat.id, prompt: "USER message", effort: "medium" });
    await settle();
    // The held probe returns first, while the user's is still out.
    openHeld();
    await settle();
    expect(sent(runs)).toEqual(["R"]);
    expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["queued"]);

    openUser();
    const turn = await userTurn;
    expect(turn.ok).toBe(true);
    await settle();
    expect(sent(runs)).toEqual(["R", "USER"]);
    expect(sessionRegistry.get(chat.id)?.emitter).toBe((turn as { emitter: unknown }).emitter);
  });
});

describe("a held delivery and a user send with equal preflight", () => {
  it("never loses the held text: the user's turn runs, and the held message goes out after it or is kept", async () => {
    const { chat, runs } = await chatWithHeldMessage();

    // Send the moment the chat goes idle: the held delivery is already starting.
    const stopped = nextStop(chat.id);
    runs[0].finish();
    await stopped;
    expect(sessionRegistry.isStarting(chat.id)).toBe(true);
    const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message" });
    const userEnd = terminal((turn as { emitter: any }).emitter);
    await settle();

    // Which side of the held start's stop-and-register the user's send lands
    // on is timing: before it, the delivery backs off (queued, sent after the
    // user's turn); after it, its run is cut off and the item is kept, paused.
    // Never removed as delivered with its text unsent.
    expect(sent(runs)).toEqual(["R", "USER"]);
    const [held] = heldMessageService.list(chat.id);
    expect([
      ["queued", undefined],
      ["paused", PAUSE_REASON_STOPPED_MID_SEND],
    ]).toContainEqual([held?.state, held?.reason]);

    runs[1].finish();
    await settle(600);
    expect((userEnd.event as { reason?: string })?.reason).toBeUndefined();
    if (held.state === "queued") {
      expect(sent(runs)).toEqual(["R", "USER", "HELD"]);
      expect(heldMessageService.list(chat.id)).toEqual([]);
    } else {
      expect(sent(runs)).toEqual(["R", "USER"]);
      expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["paused"]);
    }
  });

  it("keeps the item, paused, when the user's send lands after the held start registered", async () => {
    const { chat, runs } = await chatWithHeldMessage();
    // The held start registers, then waits in its post-register setup.
    let openBinary!: () => void;
    binary.gate = new Promise<void>((resolve) => (openBinary = resolve));
    const reached = new Promise<void>((resolve) => (binary.reached = resolve));

    runs[0].finish();
    await reached;
    expect(sessionRegistry.has(chat.id)).toBe(true);

    // The user's send stops that registered run and takes its place.
    const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message" });
    const userEmitter = (turn as { emitter: any }).emitter;
    openBinary();
    await settle(600);

    expect(sessionRegistry.get(chat.id)?.emitter).toBe(userEmitter);
    expect(sent(runs)).toEqual(["R", "USER"]);
    // Not removed as delivered: visibly paused, saying it may already show.
    expect(heldMessageService.list(chat.id).map((m) => [m.state, m.reason])).toEqual([["paused", PAUSE_REASON_STOPPED_MID_SEND]]);
  });
});

describe("a user start that preempts a held delivery and is then refused", () => {
  it("leaves the held message to be delivered", async () => {
    const { chat, runs } = await chatWithHeldMessage({ effort: "high" });
    const openProbe = gate("high");
    probe.refuse.add("bogus");

    runs[0].finish();
    await settle();
    const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message", effort: "bogus" });
    expect(turn.ok).toBe(false);

    openProbe();
    await settle(800);
    expect(sent(runs)).toEqual(["R", "HELD"]);
    expect(heldMessageService.list(chat.id)).toEqual([]);
  });
});

describe("a user send that switches the chat's API profile while a held delivery yields", () => {
  it("hands the held item back instead of sending it on the new profile", async () => {
    const { chat, runs } = await chatWithHeldMessage({ effort: "high", apiProfileAtHold: "default" });
    const openProbe = gate("high");

    runs[0].finish();
    await settle();
    const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message", apiProfile: "cc_alt" });
    expect(turn.ok).toBe(true);
    openProbe();
    await settle();
    expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["queued"]);
    expect(parseChatMetadata(chatFileService.getChat(chat.id)?.metadata).apiProfileId).toBe("cc_alt");

    runs[1].finish();
    await settle(600);
    expect(sent(runs)).toEqual(["R", "USER"]);
    expect(heldMessageService.list(chat.id).map((m) => [m.state, m.reason])).toEqual([["failed", HELD_PROFILE_CHANGED_REASON]]);
  });
});

describe("a held delivery the user stopped, then sent over", () => {
  it("stays stopped: paused, not re-queued behind the user's turn", async () => {
    const { chat, runs } = await chatWithHeldMessage({ effort: "high" });
    const openProbe = gate("high");
    runs[0].finish();
    await settle();
    expect(heldMessageService.list(chat.id)[0]?.state).toBe("delivering");

    pressStop(chat.id);
    const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message" });
    expect(turn.ok).toBe(true);
    openProbe();
    await settle();
    expect(heldMessageService.list(chat.id).map((m) => [m.state, m.reason])).toEqual([["paused", PAUSE_REASON_STOPPED]]);

    runs[1].finish();
    await settle(600);
    expect(sent(runs)).toEqual(["R", "USER"]);
    expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["paused"]);
  });
});

describe("a held delivery the user stopped in its preflight, with no send", () => {
  it("backs off before it writes or starts anything: paused as stopped, its effort never stored", async () => {
    const { chat, runs } = await chatWithHeldMessage({ effort: "high" });
    heldMessageService.add(chat.id, { text: "BEHIND message" });
    const openProbe = gate("high");
    runs[0].finish();
    await settle();
    expect(heldMessageService.list(chat.id)[0]?.state).toBe("delivering");

    pressStop(chat.id);
    openProbe();
    await settle(600);
    expect(sent(runs)).toEqual(["R"]);
    expect(storedEffort(chat.id)).toBeUndefined();
    expect(sessionRegistry.has(chat.id)).toBe(false);
    expect(chatFileService.getChat(chat.id)?.stoppedByUserAt).toBeUndefined();
    // Never reached the engine, so not "may already appear in the chat".
    expect(heldMessageService.list(chat.id).map((m) => [m.text, m.state, m.reason])).toEqual([
      ["HELD message", "paused", PAUSE_REASON_STOPPED],
      ["BEHIND message", "paused", PAUSE_REASON_STOPPED],
    ]);
  });
});

describe("a held delivery cut off after it registered, with more held behind it", () => {
  it("pauses what is behind it too, so nothing overtakes it", async () => {
    const { chat, runs } = await chatWithHeldMessage();
    heldMessageService.add(chat.id, { text: "BEHIND message" });
    let openBinary!: () => void;
    binary.gate = new Promise<void>((resolve) => (openBinary = resolve));
    const reached = new Promise<void>((resolve) => (binary.reached = resolve));
    runs[0].finish();
    await reached;

    const turn = await startChatTurn({ chatId: chat.id, prompt: "USER message" });
    expect(turn.ok).toBe(true);
    openBinary();
    await settle(600);
    expect(heldMessageService.list(chat.id).map((m) => [m.text, m.state, m.reason])).toEqual([
      ["HELD message", "paused", PAUSE_REASON_STOPPED_MID_SEND],
      ["BEHIND message", "paused", PAUSE_REASON_BLOCKED],
    ]);

    runs[1].finish();
    await settle(600);
    expect(sent(runs)).toEqual(["R", "USER"]);
  });
});

describe("a completion callback delivered as the user sends", () => {
  /** Parent P idle with a callback waiting on child C's running turn. */
  async function parentWaitingOnChild() {
    const parent = chatFileService.createChat(workDir, `hy-${++seq}`, "{}");
    const child = chatFileService.createChat(workDir, `hy-${++seq}`, "{}");
    const runs: Run[] = [];
    setAgentProviderForTesting(parkedProvider(runs));
    const childRun = await sendMessage({ prompt: "CHILD work", chatId: child.id });
    terminal(childRun);
    await settle();
    expect(
      callbacks.registerCompletionCallback({ childChatId: child.id, parentChatId: parent.id, ceiling: { permissions: null }, kind: "spawned" }).registered,
    ).toBe(true);
    return { parent, child, runs };
  }

  it("gives way while in its preflight: the user's run survives, and the callback is delivered after it", async () => {
    const { parent, runs } = await parentWaitingOnChild();
    // The delivery to the parent will wait in sendMessage's stored-effort check.
    chatFileService.updateChatMetadata(parent.id, { effort: "slowcb" });
    let openStored!: () => void;
    probe.storedGates.set("slowcb", new Promise<void>((resolve) => (openStored = resolve)));

    runs[0].finish(); // the child's turn ends → delivery to the parent starts
    await settle();
    expect(sessionRegistry.isStarting(parent.id)).toBe(true);
    const turn = await startChatTurn({ chatId: parent.id, prompt: "USER message" });
    expect(turn.ok).toBe(true);
    const userEnd = terminal((turn as { emitter: any }).emitter);
    await settle();

    openStored();
    await settle();
    expect(userEnd.event).toBeNull();
    expect(sessionRegistry.get(parent.id)?.emitter).toBe((turn as { emitter: unknown }).emitter);
    expect(sent(runs)).toEqual(["CHILD", "USER"]);
    expect(callbacks.getReadyForParent(parent.id)).toHaveLength(1);

    runs[1].finish();
    await settle(600);
    expect(sent(runs)).toEqual(["CHILD", "USER", "CALLBACK"]);
    expect(callbacks.listPendingForParent(parent.id)).toEqual([]);
  });

  it("cut off after it registered: kept, and delivered after the user's turn", async () => {
    const { parent, runs } = await parentWaitingOnChild();
    let openBinary!: () => void;
    binary.gate = new Promise<void>((resolve) => (openBinary = resolve));
    const reached = new Promise<void>((resolve) => (binary.reached = resolve));

    runs[0].finish();
    await reached;
    expect(sessionRegistry.has(parent.id)).toBe(true);
    const turn = await startChatTurn({ chatId: parent.id, prompt: "USER message" });
    const userEmitter = (turn as { emitter: unknown }).emitter;
    openBinary();
    await settle(600);
    expect(sessionRegistry.get(parent.id)?.emitter).toBe(userEmitter);
    expect(callbacks.getReadyForParent(parent.id)).toHaveLength(1);

    runs.at(-1)!.finish();
    await settle(600);
    expect(sent(runs).filter((r) => r === "CALLBACK")).toEqual(["CALLBACK"]);
    expect(callbacks.listPendingForParent(parent.id)).toEqual([]);
  });

  it("gives way in its preflight to a user start that is then refused: delivered without waiting for another stop", async () => {
    const { parent, runs } = await parentWaitingOnChild();
    chatFileService.updateChatMetadata(parent.id, { effort: "slowcb" });
    let openStored!: () => void;
    probe.storedGates.set("slowcb", new Promise<void>((resolve) => (openStored = resolve)));
    probe.refuse.add("bogus");

    runs[0].finish();
    await settle();
    expect(sessionRegistry.isStarting(parent.id)).toBe(true);
    // The user's send preempts the delivery, then is refused (its
    // `start_abandoned` lands while the delivery still holds the guard).
    const turn = await startChatTurn({ chatId: parent.id, prompt: "USER message", effort: "bogus" });
    expect(turn.ok).toBe(false);

    openStored();
    await settle(800);
    // No other session stops anywhere: the guard's replay is what delivers it.
    expect(sent(runs)).toEqual(["CHILD", "CALLBACK"]);
    expect(callbacks.listPendingForParent(parent.id)).toEqual([]);
  });

  it("a wake notice whose delivery gives way keeps its attempts, and goes out once after the user's turn", async () => {
    const parent = chatFileService.createChat(workDir, `hy-${++seq}`, "{}");
    const runs: Run[] = [];
    setAgentProviderForTesting(parkedProvider(runs));
    terminal(await sendMessage({ prompt: "R", chatId: parent.id }));
    await settle();
    chatFileService.updateChatMetadata(parent.id, { effort: "slowcb" });
    notices.enqueueChatNotice(parent.id, "WAKE NOTICE", { wake: true });
    let openStored!: () => void;
    probe.storedGates.set("slowcb", new Promise<void>((resolve) => (openStored = resolve)));

    runs[0].finish(); // R ends → the notice's delivery starts, and waits in its preflight
    await settle();
    expect(sessionRegistry.isStarting(parent.id)).toBe(true);
    const turnStarting = startChatTurn({ chatId: parent.id, prompt: "USER message" });
    await settle(50);
    openStored();
    const turn = await turnStarting;
    expect(turn.ok).toBe(true);
    await settle();
    // Giving way is not a failed delivery: no attempt spent.
    expect(notices.peekChatNotices(parent.id).map((n) => n.attempts)).toEqual([0]);

    runs.at(-1)!.finish();
    await settle(800);
    expect(runs.map((r) => (r.text.includes("WAKE NOTICE") ? "NOTICE" : r.text.includes("USER") ? "USER" : "R"))).toEqual(["R", "USER", "NOTICE"]);
    expect(notices.peekChatNotices(parent.id)).toEqual([]);
  });
});
