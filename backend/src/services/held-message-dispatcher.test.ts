/**
 * Held-message delivery, driven the way production drives it: through the
 * completion handler's `session_stopped` listener, with the dispatcher
 * installed as its idle hook.
 *
 * The turn starter and the session lookup are faked so a "turn" is just an
 * entry in `active`; a stop is a `session_stopped` emit after removing it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const active = vi.hoisted(() => new Set<string>());
const startChatTurn = vi.hoisted(() => vi.fn());
const sendMessage = vi.hoisted(() => vi.fn());
const ready = vi.hoisted(() => new Map<string, { id: string; childChatId: string; depth: number; kind: "spawned" }[]>());
const presentImages = vi.hoisted(() => new Set<string>());

const stopSession = vi.hoisted(() => vi.fn());
vi.mock("./claude.js", () => ({ getActiveSession: (id: string) => (active.has(id) ? {} : undefined), stopSession }));
vi.mock("./chat-turn.js", () => ({ startChatTurn }));
vi.mock("./agent-executor.js", () => ({ executeAgent: vi.fn() }));
vi.mock("./image-storage.js", () => ({
  loadImageBuffers: (ids: string[]) => ids.filter((id) => presentImages.has(id)).map((id) => ({ id })),
}));
vi.mock("./session-callbacks.js", () => ({
  markChildComplete: () => [],
  getReadyForParent: (id: string) => ready.get(id) ?? [],
  removeCallbacks: (ids: string[]) => {
    for (const [parent, list] of ready)
      ready.set(
        parent,
        list.filter((c) => !ids.includes(c.id)),
      );
  },
  parentsWithReadyCallbacks: () => [...ready.entries()].filter(([, l]) => l.length > 0).map(([p]) => p),
  setChatDepth: () => {},
  clearChatDepth: () => {},
}));

const { sessionRegistry, StartPreemptedError } = await import("./session-registry.js");
/** Chats with no stored record — every other chat here has one (delivery requires it). */
const noRecord = new Set<string>();
const { chatFileService } = await import("./chat-file-service.js");
/** Stored metadata, for chats whose record carries some (an API profile stamp). */
const recordMeta = new Map<string, string>();
vi.spyOn(chatFileService, "getChat").mockImplementation((id: string) =>
  noRecord.has(id) ? null : ({ id, ...(recordMeta.has(id) && { metadata: recordMeta.get(id) }) } as never),
);
const { initSessionCompletionHandler, handleChatIdle, setIdleDeliveryHook } = await import("./session-completion-handler.js");
const { initHeldMessageDispatcher, deliverHeld, cancelHeldDelivery, dispatcherDeps, hasTimedOutStart } = await import("./held-message-dispatcher.js");
const { heldMessageService, PAUSE_REASON_STOPPED, PAUSE_REASON_STOPPED_MID_SEND } = await import("./held-message-service.js");
const { EventEmitter } = await import("events");

/** Chats whose sends throw before registering ("Chat not found", a refused stored effort…). */
const failingSends = new Set<string>();
/** Chats whose next N sends throw (then succeed). */
const failNextSends = new Map<string, number>();
/** Runs inside a send's preflight, while the chat reads as "starting". */
let duringPreflight: ((chatId: string) => void) | null = null;
/** Every send attempt, across both senders (callbacks and held deliveries). */
let sendAttempts = 0;
/**
 * Past this many attempts the stub stops emitting `start_abandoned`, so a
 * regressed replay loop ends on its own and the test fails on the count
 * instead of hanging the run.
 */
const SEND_ATTEMPT_LIMIT = 25;

/**
 * `sendMessage`'s starting contract, as claude.ts implements it: mark the
 * chat starting synchronously, await preflight, then either register (and
 * clear in the same tick) or throw — and a start that throws before
 * registering releases its mark and emits `start_abandoned`. The register is
 * the fake `active` set, as everywhere in this file.
 */
async function realisticSendMessage(chatId: string): Promise<InstanceType<typeof EventEmitter>> {
  sendAttempts++;
  const token = sessionRegistry.markStarting(chatId);
  try {
    await Promise.resolve(); // the preflight awaits
    duringPreflight?.(chatId);
    const failNext = failNextSends.get(chatId) ?? 0;
    if (failNext > 0) failNextSends.set(chatId, failNext - 1);
    if (failingSends.has(chatId) || failNext > 0) throw new Error("Chat not found");
    active.add(chatId);
    sessionRegistry.clearStarting(chatId, token);
    return new EventEmitter();
  } finally {
    if (sessionRegistry.clearStarting(chatId, token) && sendAttempts <= SEND_ATTEMPT_LIMIT) sessionRegistry.notifyStartAbandoned(chatId);
  }
}

/**
 * When set, sends take a macrotask of preflight (as runSendMessage's I/O
 * does) instead of a microtask — room for a hold, a child's stop or another
 * chat's stop to land while the chat reads as "starting".
 */
let ioPreflight = false;
/** The next N runs that register end within microtasks of registering. */
let endRunInstantly = 0;

/** {@link realisticSendMessage} with an I/O preflight and optionally instant-ending runs. */
async function ioSendMessage(chatId: string): Promise<InstanceType<typeof EventEmitter>> {
  sendAttempts++;
  const token = sessionRegistry.markStarting(chatId);
  try {
    await new Promise((r) => setTimeout(r, 5));
    duringPreflight?.(chatId);
    const failNext = failNextSends.get(chatId) ?? 0;
    if (failNext > 0) failNextSends.set(chatId, failNext - 1);
    if (failingSends.has(chatId) || failNext > 0) throw new Error("Chat not found");
    active.add(chatId);
    sessionRegistry.clearStarting(chatId, token);
    if (endRunInstantly > 0) {
      endRunInstantly--;
      queueMicrotask(() => {
        active.delete(chatId);
        sessionRegistry.emit("change", { event: "session_stopped", chatId, type: "web" });
      });
    }
    return new EventEmitter();
  } finally {
    if (sessionRegistry.clearStarting(chatId, token) && sendAttempts <= SEND_ATTEMPT_LIMIT) sessionRegistry.notifyStartAbandoned(chatId);
  }
}

initSessionCompletionHandler({
  sendMessage: async (opts) => {
    sendMessage(opts);
    return ioPreflight ? ioSendMessage(opts.chatId!) : realisticSendMessage(opts.chatId!);
  },
  getActiveSession: (id) => (active.has(id) ? {} : undefined),
});
initHeldMessageDispatcher();

/** Let the fire-and-forget completion handling run to the end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

/** The chat's current turn ends. */
async function stop(chatId: string): Promise<void> {
  active.delete(chatId);
  sessionRegistry.emit("change", { event: "session_stopped", chatId, type: "web" });
  await settle();
}

let n = 0;
const IMG = "00000000-0000-4000-8000-0000000000aa";

beforeEach(() => {
  active.clear();
  ready.clear();
  presentImages.clear();
  sendMessage.mockReset();
  startChatTurn.mockReset();
  stopSession.mockReset();
  // A real stop: the registry entry goes and session_stopped fires.
  stopSession.mockImplementation((id: string) => {
    active.delete(id);
    return sessionRegistry.unregister(id);
  });
  dispatcherDeps.deliveryTimeoutMs = 120_000;
  failingSends.clear();
  failNextSends.clear();
  duringPreflight = null;
  sendAttempts = 0;
  ioPreflight = false;
  endRunInstantly = 0;
  // startChatTurn's preflight passes and it calls sendMessage — realistic
  // starting marks and start_abandoned included.
  startChatTurn.mockImplementation(async (req: { chatId: string }) => ({ ok: true, emitter: await realisticSendMessage(req.chatId) }));
});

const chat = () => `held-disp-${++n}`;

describe("held-message dispatcher", () => {
  it("delivers on session_stopped with the prompt, attachments and settings", async () => {
    const id = chat();
    presentImages.add(IMG);
    heldMessageService.add(id, {
      text: "after this",
      images: [{ id: IMG, originalName: "a.png" }],
      model: "opus",
      effort: "high",
      maxTurns: 7,
      activePlugins: ["x"],
    });
    await stop(id);
    expect(startChatTurn).toHaveBeenCalledOnce();
    expect(startChatTurn.mock.calls[0]![0]).toEqual({
      chatId: id,
      prompt: "after this",
      imageIds: [IMG],
      model: "opus",
      effort: "high",
      maxTurns: 7,
      activePlugins: ["x"],
      // Gives way to any other start on the chat (held-delivery-yields.test.ts).
      yieldTo: { preempted: false },
    });
    expect(heldMessageService.list(id)).toEqual([]);
    expect(sessionRegistry.isStarting(id)).toBe(false);
  });

  it("does not send a message held on another API profile than the chat is on now: hands it back with the reason", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "held on the old profile", apiProfileAtHold: "prof_old" });
    heldMessageService.add(id, { text: "behind it", apiProfileAtHold: "prof_old" });
    recordMeta.set(id, JSON.stringify({ apiProfileId: "prof_new" }));
    await stop(id);
    expect(startChatTurn).not.toHaveBeenCalled();
    const [blocked, behind] = heldMessageService.list(id);
    expect(blocked).toMatchObject({ state: "failed", blockedReason: "api_profile_changed", currentApiProfile: "prof_new", text: "held on the old profile" });
    // What was queued behind it waits on the user, as after any failed delivery.
    expect(behind.state).toBe("paused");
  });

  it("sends a message held on the profile the chat is still on; and one from an older daemon (no recorded profile) as before", async () => {
    const id = chat();
    recordMeta.set(id, JSON.stringify({ apiProfileId: "prof_same" }));
    heldMessageService.add(id, { text: "same", apiProfileAtHold: "prof_same" });
    await stop(id);
    expect(startChatTurn).toHaveBeenCalledOnce();
    const legacy = chat();
    recordMeta.set(legacy, JSON.stringify({ apiProfileId: "prof_any" }));
    heldMessageService.add(legacy, { text: "old item" });
    await stop(legacy);
    expect(startChatTurn).toHaveBeenCalledTimes(2);
    // An unstamped chat is on Default.
    const plain = chat();
    heldMessageService.add(plain, { text: "default", apiProfileAtHold: "default" });
    await stop(plain);
    expect(startChatTurn).toHaveBeenCalledTimes(3);
  });

  it("sends one item per idle transition, in order", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    heldMessageService.add(id, { text: "two" });
    await stop(id);
    expect(startChatTurn.mock.calls.map((c) => c[0].prompt)).toEqual(["one"]);
    expect(heldMessageService.list(id).map((m) => m.text)).toEqual(["two"]);
    await stop(id);
    expect(startChatTurn.mock.calls.map((c) => c[0].prompt)).toEqual(["one", "two"]);
    expect(heldMessageService.list(id)).toEqual([]);
  });

  it("does not deliver paused items", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    heldMessageService.pause(id, "You stopped the run.");
    await stop(id);
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(heldMessageService.list(id)[0]!.state).toBe("paused");
  });

  it("marks an item failed when an attachment is gone, without starting a turn", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "pic", images: [{ id: IMG, originalName: "a.png" }] });
    await stop(id);
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(heldMessageService.list(id)[0]).toMatchObject({ state: "failed", reason: "An attachment is gone." });
  });

  it("marks an item failed for a chat with no stored record, without starting a turn", async () => {
    // A deleted chat whose session log outlived it, or an unreadable record:
    // a turn there would recreate the record with no stored policy.
    const id = chat();
    noRecord.add(id);
    heldMessageService.add(id, { text: "one" });
    heldMessageService.add(id, { text: "two" });
    await stop(id);
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(heldMessageService.list(id)[0]).toMatchObject({ state: "failed", reason: "The chat no longer has a readable record." });
    noRecord.delete(id);
  });

  it("marks an item failed with the refusal message (branch drift is never auto-acknowledged)", async () => {
    const id = chat();
    startChatTurn.mockResolvedValueOnce({ ok: false, status: 409, body: { error: "branch_drift", message: "The branch has changed" } });
    heldMessageService.add(id, { text: "one" });
    heldMessageService.add(id, { text: "two" });
    await stop(id);
    expect(startChatTurn.mock.calls[0]![0]).not.toHaveProperty("acknowledgeBranchDrift");
    const list = heldMessageService.list(id);
    expect(list[0]).toMatchObject({ state: "failed", reason: "The branch has changed" });
    expect(list[1]!.state).toBe("paused");
    expect(sessionRegistry.isStarting(id)).toBe(false);
  });

  it("marks an item failed when the start throws", async () => {
    const id = chat();
    startChatTurn.mockRejectedValueOnce(new Error("chat context changed"));
    heldMessageService.add(id, { text: "one" });
    await stop(id);
    expect(heldMessageService.list(id)[0]).toMatchObject({ state: "failed", reason: "chat context changed" });
  });

  it("does not deliver while another turn is starting (a superseding send)", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    const token = sessionRegistry.markStarting(id);
    await stop(id);
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(heldMessageService.list(id)[0]!.state).toBe("queued");
    sessionRegistry.clearStarting(id, token);
    // The superseding turn registered and later ends: now it goes.
    await stop(id);
    expect(startChatTurn).toHaveBeenCalledOnce();
  });

  it("delivers when a superseding start is abandoned", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    const token = sessionRegistry.markStarting(id);
    await stop(id);
    expect(startChatTurn).not.toHaveBeenCalled();
    sessionRegistry.clearStarting(id, token);
    sessionRegistry.notifyStartAbandoned(id);
    await settle();
    expect(startChatTurn).toHaveBeenCalledOnce();
  });

  it("goes before completion callbacks, and the callbacks follow on the next stop", async () => {
    const id = chat();
    ready.set(id, [{ id: "cb-1", childChatId: "child-1", depth: 1, kind: "spawned" }]);
    heldMessageService.add(id, { text: "mine first" });
    await stop(id);
    expect(startChatTurn).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
    await stop(id);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage.mock.calls[0]![0].chatId).toBe(id);
  });

  it("holds completion callbacks back while a turn is starting", async () => {
    const id = chat();
    ready.set(id, [{ id: "cb-2", childChatId: "child-2", depth: 1, kind: "spawned" }]);
    const token = sessionRegistry.markStarting(id);
    await stop(id);
    expect(sendMessage).not.toHaveBeenCalled();
    sessionRegistry.clearStarting(id, token);
    sessionRegistry.notifyStartAbandoned(id);
    await settle();
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it("a delivering item cannot be taken mid-start", async () => {
    const id = chat();
    const item = heldMessageService.add(id, { text: "one" });
    let finish!: () => void;
    startChatTurn.mockImplementationOnce(
      (req: { chatId: string }) =>
        new Promise((resolve) => {
          finish = () => {
            active.add(req.chatId);
            resolve({ ok: true, emitter: {} });
          };
        }),
    );
    const delivered = deliverHeld(id);
    expect(heldMessageService.take(id, item.id)).toEqual({ ok: false, reason: "delivering" });
    // A second delivery attempt meanwhile is refused: the chat reads as starting.
    expect(await deliverHeld(id)).toBe(false);
    finish();
    expect(await delivered).toBe(true);
    expect(heldMessageService.take(id, item.id)).toEqual({ ok: false, reason: "not_found" });
  });
});

/** A start the test resolves by hand; resolving it ok registers a real session. */
function deferredStart() {
  let resolve!: (r: { ok: true; emitter: InstanceType<typeof EventEmitter> } | { ok: false; status: number; body: Record<string, unknown> }) => void;
  startChatTurn.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  return {
    ok(chatId: string) {
      const emitter = new EventEmitter();
      active.add(chatId);
      sessionRegistry.register(chatId, { type: "web", emitter, abortController: new AbortController() });
      resolve({ ok: true, emitter });
      return emitter;
    },
    refuse(message: string) {
      resolve({ ok: false, status: 409, body: { error: "branch_drift", message } });
    },
  };
}

describe("reviewer follow-ups", () => {
  it("Resume whose start is refused still delivers a callback that became ready meanwhile (#1)", async () => {
    const id = chat();
    const item = heldMessageService.add(id, { text: "retry" });
    heldMessageService.claimNext(id);
    heldMessageService.markFailed(id, item.id, "drift");
    heldMessageService.resume(id);

    const start = deferredStart();
    const resumed = handleChatIdle(id);
    // A child finishes while the resumed delivery is still being validated.
    ready.set(id, [{ id: "cb-r", childChatId: "child-r", depth: 1, kind: "spawned" }]);
    sessionRegistry.emit("change", { event: "session_stopped", chatId: "child-r", type: "web" });
    await settle();
    expect(sendMessage).not.toHaveBeenCalled();

    start.refuse("The branch has changed");
    expect(await resumed).toBe(false);
    await settle();
    expect(heldMessageService.list(id)[0]).toMatchObject({ state: "failed", reason: "The branch has changed" });
    // Replayed once the guard was released, rather than waiting for another stop.
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage.mock.calls[0]![0].chatId).toBe(id);
  });

  it("Stop while an item is being started aborts the new run and keeps the item paused (#2)", async () => {
    const id = chat();
    const item = heldMessageService.add(id, { text: "not now" });
    const start = deferredStart();
    const delivery = deliverHeld(id);
    expect(heldMessageService.list(id)[0]!.state).toBe("delivering");

    expect(cancelHeldDelivery(id)).toBe(true);
    const emitter = start.ok(id);
    expect(await delivery).toBe(false);

    expect(stopSession).toHaveBeenCalledOnce();
    expect(sessionRegistry.get(id)).toBeUndefined();
    expect(emitter).toBeDefined();
    expect(heldMessageService.list(id)).toEqual([expect.objectContaining({ id: item.id, state: "paused", reason: PAUSE_REASON_STOPPED_MID_SEND })]);
    // Nothing else goes out on the abort's stop.
    await settle();
    expect(startChatTurn).toHaveBeenCalledOnce();
  });

  it("Stop while an item is still short of committing makes its start back off: paused as stopped, nothing aborted", async () => {
    const id = chat();
    const item = heldMessageService.add(id, { text: "not now" });
    let reject!: (err: unknown) => void;
    startChatTurn.mockImplementationOnce(
      () =>
        new Promise((_resolve, r) => {
          reject = r;
        }),
    );
    const delivery = deliverHeld(id);
    const yieldTo = startChatTurn.mock.calls.at(-1)![0].yieldTo!;
    expect(yieldTo.preempted).toBe(false);

    expect(cancelHeldDelivery(id)).toBe(true);
    // The start sees the flag at its next check and gives way.
    expect(yieldTo.preempted).toBe(true);
    reject(new StartPreemptedError(id));
    expect(await delivery).toBe(false);

    expect(stopSession).not.toHaveBeenCalled();
    expect(heldMessageService.list(id)).toEqual([expect.objectContaining({ id: item.id, state: "paused", reason: PAUSE_REASON_STOPPED })]);
  });

  it("cancel is a no-op when nothing is being started", () => {
    expect(cancelHeldDelivery(chat())).toBe(false);
  });

  it("a stop that lands while the hook still holds the guard is replayed, not lost (#4)", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    heldMessageService.add(id, { text: "two" });
    // The first held turn registers and ends within microtasks — before the
    // hook has returned and released the guard.
    startChatTurn.mockImplementationOnce(async (req: { chatId: string }) => {
      sessionRegistry.emit("change", { event: "session_stopped", chatId: req.chatId, type: "web" });
      return { ok: true, emitter: {} };
    });
    await stop(id);
    expect(startChatTurn.mock.calls.map((c) => c[0].prompt)).toEqual(["one", "two"]);
  });

  it("a start that hangs gives the item back as failed, and a late start is aborted (#5)", async () => {
    const id = chat();
    dispatcherDeps.deliveryTimeoutMs = 20;
    heldMessageService.add(id, { text: "slow" });
    const start = deferredStart();
    expect(await deliverHeld(id)).toBe(false);
    expect(heldMessageService.list(id)[0]).toMatchObject({ state: "failed", reason: "Starting the turn timed out." });
    expect(sessionRegistry.isStarting(id)).toBe(false);
    // Until it settles, the hold route must not read the chat as running.
    expect(hasTimedOutStart(id)).toBe(true);

    start.ok(id);
    await settle();
    expect(stopSession).toHaveBeenCalledOnce();
    expect(hasTimedOutStart(id)).toBe(false);
  });

  it("a late start never stops a run the user started since (#5)", async () => {
    const id = chat();
    dispatcherDeps.deliveryTimeoutMs = 20;
    heldMessageService.add(id, { text: "slow" });
    const start = deferredStart();
    await deliverHeld(id);
    start.ok(id);
    // The user's own turn replaces the registry entry before the late result lands.
    sessionRegistry.register(id, { type: "web", emitter: new EventEmitter(), abortController: new AbortController() });
    await settle();
    expect(stopSession).not.toHaveBeenCalled();
    sessionRegistry.unregister(id);
  });
});

describe("replay loop (second review)", () => {
  it("a callback delivery whose send keeps failing is tried once per stop, not replayed forever", async () => {
    const id = chat();
    failingSends.add(id);
    ready.set(id, [{ id: "cb-loop", childChatId: "child-loop", depth: 1, kind: "spawned" }]);

    await stop(id);
    expect(sendAttempts).toBe(1);
    expect(sessionRegistry.isStarting(id)).toBe(false);
    expect(ready.get(id)).toHaveLength(1); // still ready

    // "Retry on the next stop" is back: once the cause is gone, the next stop delivers.
    failingSends.delete(id);
    await stop(id);
    expect(sendAttempts).toBe(2);
    expect(ready.get(id)).toHaveLength(0);
  });

  it("a held delivery whose send throws is marked failed once, with no replay storm", async () => {
    const id = chat();
    failingSends.add(id);
    heldMessageService.add(id, { text: "doomed" });
    await stop(id);
    expect(sendAttempts).toBe(1);
    expect(heldMessageService.list(id)[0]).toMatchObject({ state: "failed", reason: "Chat not found" });
  });

  it("caps replays at one per guard release, even if every pass records a fresh miss", async () => {
    const id = chat();
    let calls = 0;
    // A pathological hook: every call makes the chat "stop" while it holds
    // the guard, which records a real miss. Bounded by its own counter so a
    // regression fails on the count rather than spinning.
    setIdleDeliveryHook(async (chatId) => {
      calls++;
      if (calls <= SEND_ATTEMPT_LIMIT) sessionRegistry.emit("change", { event: "session_stopped", chatId, type: "web" });
      return false;
    });
    try {
      sessionRegistry.emit("change", { event: "session_stopped", chatId: id, type: "web" });
      await settle();
      // The original pass, plus exactly one replay of the miss it recorded.
      expect(calls).toBe(2);
    } finally {
      setIdleDeliveryHook(deliverHeld);
    }
  });
});

describe("third review", () => {
  it("a hold accepted while a failing callback start had the chat 'starting' is delivered, not stranded (#1)", async () => {
    const id = chat();
    ready.set(id, [{ id: "cb-strand", childChatId: "child-strand", depth: 1, kind: "spawned" }]);
    failNextSends.set(id, 1); // the callback send fails; the next send works
    // The hold route accepts a message on a starting chat; emulate it landing
    // in the callback send's preflight.
    duringPreflight = (chatId) => {
      if (chatId !== id || heldMessageService.list(id).length > 0) return;
      expect(sessionRegistry.isStarting(id)).toBe(true);
      heldMessageService.add(id, { text: "held during" });
    };

    sessionRegistry.emit("change", { event: "session_stopped", chatId: "child-strand", type: "web" });
    await settle();

    expect(startChatTurn.mock.calls.map((c) => c[0].prompt)).toEqual(["held during"]);
    expect(heldMessageService.list(id)).toEqual([]);
    // Only the held-messages half was replayed: the callback send is not retried
    // until the held turn stops, so a persistently failing one cannot spin.
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(ready.get(id)).toHaveLength(1);
    expect(sendAttempts).toBe(2);
  });

  it("a store error after a successful start does not mark the sent item failed (#3)", async () => {
    const id = chat();
    const item = heldMessageService.add(id, { text: "sent" });
    const spy = vi.spyOn(heldMessageService, "removeDelivered").mockImplementationOnce(() => {
      throw new Error("EMFILE");
    });
    try {
      expect(await deliverHeld(id)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // Left delivering (not claimable, not takeable) — never failed, so Resume cannot send it twice.
    expect(heldMessageService.list(id)).toEqual([expect.objectContaining({ id: item.id, state: "delivering" })]);
  });

  it("a store error while timing out still arranges the late-start abort (#3)", async () => {
    const id = chat();
    dispatcherDeps.deliveryTimeoutMs = 20;
    heldMessageService.add(id, { text: "slow" });
    const start = deferredStart();
    const spy = vi.spyOn(heldMessageService, "markFailed").mockImplementationOnce(() => {
      throw new Error("EMFILE");
    });
    try {
      expect(await deliverHeld(id)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(hasTimedOutStart(id)).toBe(true);
    start.ok(id);
    await settle();
    expect(stopSession).toHaveBeenCalledOnce();
  });
});

describe("yielding to another start on the chat", () => {
  it("starts as a yielding start that another start preempts, and drops it when done", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    const start = deferredStart();
    const delivery = deliverHeld(id);
    const yieldTo = startChatTurn.mock.calls[0]![0].yieldTo as { preempted: boolean };
    expect(yieldTo).toEqual({ preempted: false });
    sessionRegistry.preemptYieldingStarts("some-other-chat");
    expect(yieldTo.preempted).toBe(false);
    sessionRegistry.preemptYieldingStarts(id);
    expect(yieldTo.preempted).toBe(true);
    start.refuse("whatever");
    await delivery;
    // Gone from the registry: a later preemption doesn't reach a finished start.
    const again = { preempted: false };
    sessionRegistry.addYieldingStart(id, again);
    sessionRegistry.removeYieldingStart(id, again);
    sessionRegistry.preemptYieldingStarts(id);
    expect(again.preempted).toBe(false);
  });

  it("a delivered start leaves no yielding start behind for later sends to preempt", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    await stop(id);
    const yieldTo = startChatTurn.mock.calls[0]![0].yieldTo as { preempted: boolean };
    sessionRegistry.preemptYieldingStarts(id);
    expect(yieldTo.preempted).toBe(false);
  });

  it("a start that gave way puts the item back as queued, in its place, with nothing behind it paused", async () => {
    const id = chat();
    const first = heldMessageService.add(id, { text: "first" });
    heldMessageService.add(id, { text: "second" });
    startChatTurn.mockRejectedValueOnce(new StartPreemptedError(id));
    expect(await deliverHeld(id)).toBe(false);
    expect(heldMessageService.list(id).map((m) => [m.text, m.state, m.reason])).toEqual([
      ["first", "queued", undefined],
      ["second", "queued", undefined],
    ]);
    // And it is the first to go once the chat is idle.
    await stop(id);
    expect(startChatTurn.mock.calls.at(-1)![0].prompt).toBe(first.text);
  });

  it("preempted after its start registered: the run is aborted and the item kept paused", async () => {
    const id = chat();
    const item = heldMessageService.add(id, { text: "overtaken" });
    const start = deferredStart();
    const delivery = deliverHeld(id);
    sessionRegistry.preemptYieldingStarts(id);
    start.ok(id);
    expect(await delivery).toBe(false);
    expect(stopSession).toHaveBeenCalledOnce();
    expect(heldMessageService.list(id)).toEqual([expect.objectContaining({ id: item.id, state: "paused", reason: PAUSE_REASON_STOPPED_MID_SEND })]);
  });

  it("a start that timed out gives way, so a late one stops nothing it reaches", async () => {
    const id = chat();
    dispatcherDeps.deliveryTimeoutMs = 20;
    heldMessageService.add(id, { text: "slow" });
    const start = deferredStart();
    expect(await deliverHeld(id)).toBe(false);
    expect((startChatTurn.mock.calls[0]![0].yieldTo as { preempted: boolean }).preempted).toBe(true);
    start.refuse("late");
    await settle();
  });
});

/** Settle long enough for I/O preflights (5 ms each) and their replays to finish. */
async function settleIo(): Promise<void> {
  for (let i = 0; i < 60; i++) await new Promise((r) => setTimeout(r, 2));
}

const prompts = () => startChatTurn.mock.calls.map((c) => c[0].prompt);

/**
 * Wakeups missed while a *replay* held the guard. Each of G, F1, F2 and H
 * (the classes a TLA model of idle delivery found) used to leave a held
 * message or a ready callback on an idle chat until its next stop or Resume.
 */
describe("wakeups missed during a replay", () => {
  beforeEach(() => {
    ioPreflight = true;
    startChatTurn.mockImplementation(async (req: { chatId: string }) => ({ ok: true, emitter: await ioSendMessage(req.chatId) }));
  });

  it("control: held turns that run normally are delivered one per stop", async () => {
    const id = chat();
    for (const t of ["one", "two", "three"]) heldMessageService.add(id, { text: t });
    await stop(id);
    await settleIo();
    expect(prompts()).toEqual(["one"]);
    await stop(id);
    await settleIo();
    expect(prompts()).toEqual(["one", "two"]);
    expect(heldMessageService.list(id).map((m) => m.state)).toEqual(["queued"]);
  });

  it("two held turns in a row that end within microtasks do not strand the third (G)", async () => {
    const id = chat();
    for (const t of ["one", "two", "three"]) heldMessageService.add(id, { text: t });
    endRunInstantly = 2; // "one" ends before the hook releases; so does "two", delivered by the replay
    await stop(id);
    await settleIo();
    expect(endRunInstantly).toBe(0); // both instant endings happened
    expect(prompts()).toEqual(["one", "two", "three"]);
    expect(heldMessageService.list(id)).toEqual([]);
    expect(active.has(id)).toBe(true); // "three" is running
  });

  it("a message held while a replayed callback send was failing is delivered (F1)", async () => {
    const id = chat();
    ready.set(id, [{ id: "cb-f1", childChatId: "child-f1", depth: 1, kind: "spawned" }]);
    failNextSends.set(id, 2); // the stop's callback send and the replay's both throw before registering
    let preflights = 0;
    let heldWhileStarting = false;
    duringPreflight = (chatId) => {
      if (chatId !== id) return;
      preflights++;
      // 1st send: another session stops meanwhile — a real wakeup, missed under the guard, so replayed.
      if (preflights === 1) sessionRegistry.emit("change", { event: "session_stopped", chatId: "some-other-chat", type: "web" });
      // 2nd send (the replay's): the hold route accepts a message because the chat reads "starting".
      if (preflights === 2) {
        heldWhileStarting = sessionRegistry.isStarting(id);
        heldMessageService.add(id, { text: "held during the replay" });
      }
    };
    await stop(id);
    await settleIo();
    expect(heldWhileStarting).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(2); // the stop's send and the replay's, no more
    expect(prompts()).toEqual(["held during the replay"]);
    expect(heldMessageService.list(id)).toEqual([]);
    expect(ready.get(id)).toHaveLength(1); // the failing callback waits for the held turn's stop
  });

  it("a message held while a replayed callback turn was starting is delivered when that turn ends at once (F2)", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "one" });
    ready.set(id, [{ id: "cb-f2", childChatId: "child-f2", depth: 1, kind: "spawned" }]);
    endRunInstantly = 2; // the held turn "one", then the replay's callback turn
    duringPreflight = (chatId) => {
      // The callback send's preflight: the user holds a message meanwhile.
      if (chatId === id && sendMessage.mock.calls.length === 1 && heldMessageService.list(id).length === 0) heldMessageService.add(id, { text: "held during" });
    };
    await stop(id);
    await settleIo();
    expect(endRunInstantly).toBe(0);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(ready.get(id)).toEqual([]);
    expect(prompts()).toEqual(["one", "held during"]);
    expect(heldMessageService.list(id)).toEqual([]);
    expect(active.has(id)).toBe(true);
  });

  it("a child finishing during a hook-only replay still has its callback delivered (H)", async () => {
    const id = chat();
    heldMessageService.add(id, { text: "A" });
    heldMessageService.add(id, { text: "B" });
    let userToken: symbol | null = null;
    let childStoppedDuringB = false;
    startChatTurn.mockImplementation(async (req: { chatId: string; prompt: string }) => {
      await new Promise((r) => setTimeout(r, 5)); // preflight I/O
      if (req.prompt === "A") {
        // The user presses interrupt-and-send while A is starting: their start marks the chat.
        userToken = sessionRegistry.markStarting(id);
        active.add(id);
        return { ok: true, emitter: new EventEmitter() };
      }
      // B, delivered by a hook-only replay: the child finishes during its preflight, then B is refused.
      ready.set(id, [{ id: "cb-h", childChatId: "child-h", depth: 1, kind: "spawned" }]);
      sessionRegistry.emit("change", { event: "session_stopped", chatId: "child-h", type: "web" });
      childStoppedDuringB = true;
      await new Promise((r) => setTimeout(r, 5));
      return { ok: false, status: 409, body: { error: "branch_drift" } };
    });
    // Between A being sent and the hook releasing the guard, the user's send stops A
    // (a superseding stop, the user's start still pending) and then fails before
    // registering: a stop and an abandoned start, both missed under the guard.
    const orig = heldMessageService.removeDelivered.bind(heldMessageService);
    const spy = vi.spyOn(heldMessageService, "removeDelivered").mockImplementation((chatId: string, itemId: string) => {
      orig(chatId, itemId);
      queueMicrotask(() => {
        active.delete(id);
        sessionRegistry.emit("change", { event: "session_stopped", chatId: id, type: "web" });
        if (userToken && sessionRegistry.clearStarting(id, userToken)) sessionRegistry.notifyStartAbandoned(id);
      });
    });
    try {
      await stop(id);
      await settleIo();
    } finally {
      spy.mockRestore();
    }
    expect(childStoppedDuringB).toBe(true);
    expect(prompts()).toEqual(["A", "B"]);
    expect(heldMessageService.list(id).map((m) => `${m.text}:${m.state}`)).toEqual(["B:failed"]);
    expect(sendMessage).toHaveBeenCalledOnce(); // the callback went out
    expect(ready.get(id)).toEqual([]);
  });

  it("control: a stop missed during a replay that started no turn is still dropped", async () => {
    // The accepted gap: the replay's own callback send fails, so replaying the
    // miss again would only retry it. The callback waits for the next stop.
    const id = chat();
    ready.set(id, [{ id: "cb-gap", childChatId: "child-gap", depth: 1, kind: "spawned" }]);
    failingSends.add(id);
    let preflights = 0;
    duringPreflight = (chatId) => {
      if (chatId !== id) return;
      preflights++;
      // Every send: another session stops meanwhile.
      sessionRegistry.emit("change", { event: "session_stopped", chatId: `other-${preflights}`, type: "web" });
    };
    await stop(id);
    await settleIo();
    // The stop's send, and one replay of the miss it recorded; the replay's own miss is dropped.
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(ready.get(id)).toHaveLength(1);
    failingSends.delete(id);
    duringPreflight = null;
    await stop(id);
    await settleIo();
    expect(ready.get(id)).toEqual([]);
  });

  it("a storm of misses on every pass ends: replays that start no turn are capped", async () => {
    const id = chat();
    let calls = 0;
    // A pathological hook: every pass records both kinds of miss (a stop and
    // an abandoned start) and starts nothing — far beyond what real events
    // produce. Bounded by its own counter so a regression fails on the count.
    setIdleDeliveryHook(async (chatId) => {
      calls++;
      if (calls <= 100) {
        sessionRegistry.emit("change", { event: "session_stopped", chatId, type: "web" });
        sessionRegistry.notifyStartAbandoned(chatId);
      }
      return false;
    });
    try {
      sessionRegistry.emit("change", { event: "session_stopped", chatId: id, type: "web" });
      await settleIo();
      const after = calls;
      await settleIo();
      expect(calls).toBe(after); // quiescent
      // The original pass, the replay of its miss, then MAX_REPLAY_CHAIN (8) more.
      expect(calls).toBe(10);
    } finally {
      setIdleDeliveryHook(deliverHeld);
    }
  });

  it("a chain alternating full and hook-only replays is capped too", async () => {
    // Realistic (microtask) sends. A callback whose send always fails: each
    // failure's own abandoned start gets a hook-only replay, and a
    // pathological hook records a full miss in every hook-only pass, so a full
    // replay follows — whose hook half records nothing, and whose send fails
    // again. The chain count must carry across that quiet hook half.
    ioPreflight = false;
    const id = chat();
    ready.set(id, [{ id: "cb-alt", childChatId: "child-alt", depth: 1, kind: "spawned" }]);
    failingSends.add(id);
    let sentSinceHook = false;
    duringPreflight = (chatId) => {
      if (chatId === id) sentSinceHook = true;
    };
    let hookCalls = 0;
    setIdleDeliveryHook(async (chatId) => {
      if (chatId !== id) return false;
      hookCalls++;
      // Right after a failed send, this pass is the hook-only replay of its abandoned start.
      const hookOnlyPass = sentSinceHook;
      sentSinceHook = false;
      if (hookOnlyPass) void handleChatIdle(chatId);
      return false;
    });
    try {
      sessionRegistry.emit("change", { event: "session_stopped", chatId: id, type: "web" });
      await settleIo();
      const after = { hookCalls, sendAttempts };
      await settleIo();
      expect({ hookCalls, sendAttempts }).toEqual(after); // quiescent
      // Uncapped, it runs until the stub stops emitting abandoned starts
      // (SEND_ATTEMPT_LIMIT, 26 sends). Capped: the first pass, then replays
      // until MAX_REPLAY_CHAIN (8) guard holds in a row have started no turn.
      expect(sendAttempts).toBe(4);
      expect(hookCalls).toBe(7);
      expect(ready.get(id)).toHaveLength(1); // still ready: it retries on the next stop
    } finally {
      setIdleDeliveryHook(deliverHeld);
    }
  });

  it("a replay settling while another replay of its chain holds the guard does not reset the cap", async () => {
    // I/O-delayed sends: the full replay's hook half schedules a hook-only
    // replay, which fires during the tryDeliver half's send, meets the held
    // guard and settles. Clearing the chain count then would restart it on
    // every cycle; a callback send that always fails keeps the chain going.
    ioPreflight = true;
    const id = chat();
    ready.set(id, [{ id: "cb-r2", childChatId: "child-r2", depth: 1, kind: "spawned" }]);
    failingSends.add(id);
    let hookCalls = 0;
    setIdleDeliveryHook(async (chatId) => {
      if (chatId !== id) return false;
      hookCalls++;
      if (hookCalls <= 200) {
        sessionRegistry.emit("change", { event: "session_stopped", chatId, type: "web" });
        sessionRegistry.notifyStartAbandoned(chatId);
      }
      return false;
    });
    try {
      sessionRegistry.emit("change", { event: "session_stopped", chatId: id, type: "web" });
      for (let i = 0; i < 6; i++) await settleIo();
      const after = { hookCalls, sendAttempts };
      await settleIo();
      expect({ hookCalls, sendAttempts }).toEqual(after); // quiescent
      // Uncapped, it runs to the stub's SEND_ATTEMPT_LIMIT (50 hook calls, 26 sends).
      expect(hookCalls).toBe(7);
      expect(sendAttempts).toBe(4);
    } finally {
      setIdleDeliveryHook(deliverHeld);
    }
  });

  it("misses from two guard holders before the replay runs share one replay", async () => {
    // Realistic (microtask) sends, so both holders release before the
    // setImmediate replay fires: one pending replay per chat.
    ioPreflight = false;
    const id = chat();
    let hookCalls = 0;
    setIdleDeliveryHook(async (chatId) => {
      if (chatId !== id) return false;
      hookCalls++;
      // The first pass: the chat's own stop lands while it holds the guard.
      if (hookCalls === 1) sessionRegistry.emit("change", { event: "session_stopped", chatId, type: "web" });
      return false;
    });
    ready.set(id, [{ id: "cb-co", childChatId: "child-co", depth: 1, kind: "spawned" }]);
    failingSends.add(id);
    // The callback send (a second guard holder) misses another session's stop.
    duringPreflight = (chatId) => {
      if (chatId === id && sendAttempts === 1) sessionRegistry.emit("change", { event: "session_stopped", chatId: "other-co", type: "web" });
    };
    try {
      sessionRegistry.emit("change", { event: "session_stopped", chatId: id, type: "web" });
      await settle();
      // Both holders' misses (the first pass's, and the callback send's) go
      // to one full replay (hook + callback send), then the hook-only replay
      // of that send's abandoned start. Without coalescing, the second
      // holder's miss gets a replay of its own.
      expect(sendAttempts).toBe(2);
      expect(hookCalls).toBe(3);
    } finally {
      setIdleDeliveryHook(deliverHeld);
    }
  });
});
