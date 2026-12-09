/**
 * `startChatTurn` — the shared body of POST /:id/message, also used by the
 * aside auto-start. Its collaborators are stubbed; the tests pin the checks it
 * runs, what it persists, and what it hands `sendMessage`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  chat: null as any,
  branch: "main" as string | null,
  writes: [] as { id: string; fields: Record<string, unknown> }[],
  sends: [] as any[],
  images: [] as unknown[],
  effortError: null as string | null,
  /** Thrown from the effort probe instead of `effortError`. */
  effortThrow: null as Error | null,
  controllable: true,
  /** Called from inside the reasoning-effort probe (the first await). */
  duringEffortCheck: null as null | (() => void),
}));

vi.mock("./chat-file-service.js", () => ({
  chatFileService: {
    // As the real one: by chat id, or by session id (the record's filename).
    getChat: (id: string) => (state.chat && (state.chat.id === id || state.chat.session_id === id) ? state.chat : null),
    updateChatMetadata: (id: string, fields: Record<string, unknown>) => {
      state.writes.push({ id, fields });
      return true;
    },
    upsertChat: () => {
      throw new Error("not expected");
    },
  },
}));
vi.mock("../utils/chat-lookup.js", () => ({ findChatForStatus: () => state.chat, withSessionProvider: (m: string) => m }));
vi.mock("../utils/git.js", () => ({ getGitInfo: () => ({ branch: state.branch }) }));
vi.mock("./codex-native-agents.js", () => ({
  assertNativeAgentControllable: () => {
    if (!state.controllable) throw new Error("native child");
  },
}));
vi.mock("./reasoning-capabilities.js", () => ({
  assertReasoningEffort: async () => {
    state.duringEffortCheck?.();
    if (state.effortThrow) throw state.effortThrow;
    if (state.effortError) throw new Error(state.effortError);
  },
}));
vi.mock("./image-storage.js", () => ({ loadImageBuffers: () => state.images }));
vi.mock("./claude.js", () => ({
  sendMessage: async (opts: unknown) => {
    state.sends.push(opts);
    return { emitter: true };
  },
}));

const { startChatTurn, NOTHING_TO_SEND } = await import("./chat-turn.js");
const interruptedState = await import("./interrupted-runs-state.js");
const { sessionRegistry } = await import("./session-registry.js");

function setChat(meta: Record<string, unknown>) {
  state.chat = { id: "c1", session_id: "s1", folder: "/repo", metadata: JSON.stringify({ provider: "claude-code", ...meta }) };
}

beforeEach(() => {
  state.chat = null;
  state.branch = "main";
  state.writes = [];
  state.sends = [];
  state.images = [];
  state.effortError = null;
  state.effortThrow = null;
  state.controllable = true;
  state.duringEffortCheck = null;
});

describe("startChatTurn", () => {
  it("reads as starting from its first await, and releases that on a refusal (with an abandoned-start signal)", async () => {
    setChat({ lastBranch: "main" });
    let startingDuringCheck = false;
    state.duringEffortCheck = () => (startingDuringCheck = sessionRegistry.isStarting("c1"));
    state.effortError = "bad effort";
    const abandoned: string[] = [];
    const onAbandoned = (id: string) => abandoned.push(id);
    sessionRegistry.on("start_abandoned", onAbandoned);
    try {
      const refused = await startChatTurn({ chatId: "c1", prompt: "hi", effort: "max" });
      expect(refused).toMatchObject({ ok: false, status: 400 });
    } finally {
      sessionRegistry.off("start_abandoned", onAbandoned);
    }
    expect(startingDuringCheck).toBe(true);
    expect(sessionRegistry.isStarting("c1")).toBe(false);
    expect(abandoned).toEqual(["c1"]);
  });

  it("an unreadable settings file is a 503, not a bad request", async () => {
    const { SettingsUnreadableError } = await import("./effective-settings.js");
    setChat({ lastBranch: "main" });
    state.effortThrow = new SettingsUnreadableError("Unexpected end of JSON input");
    const refused = await startChatTurn({ chatId: "c1", prompt: "hi", effort: "max" });
    expect(refused).toMatchObject({ ok: false, status: 503, body: { code: "SETTINGS_UNREADABLE" } });
    expect(state.sends).toEqual([]);
  });

  it("marks the record's chat id even when called with its session id", async () => {
    setChat({ lastBranch: "main" });
    let marked: string[] = [];
    state.duringEffortCheck = () => (marked = ["c1", "s1"].filter((id) => sessionRegistry.isStarting(id)));
    await startChatTurn({ chatId: "s1", prompt: "hi", effort: "high" });
    expect(marked).toEqual(["c1"]);
    expect(sessionRegistry.isStarting("c1")).toBe(false);
  });

  it("releases its starting mark after a successful send too", async () => {
    setChat({ lastBranch: "main" });
    expect((await startChatTurn({ chatId: "c1", prompt: "hi" })).ok).toBe(true);
    expect(sessionRegistry.isStarting("c1")).toBe(false);
  });

  it("refuses while the previous daemon's process for the chat is still being stopped — and sends nothing", async () => {
    setChat({ lastBranch: "main" });
    interruptedState.orphanedRuns.add("c1");
    try {
      const refused = await startChatTurn({ chatId: "c1", prompt: "hi" });
      expect(refused).toMatchObject({ ok: false, status: 409, body: { error: "previous_run_alive" } });
      expect(state.writes).toEqual([]);
      expect(state.sends).toEqual([]);
    } finally {
      interruptedState.orphanedRuns.clear();
    }
  });

  it("records the branch and per-message settings, then sends", async () => {
    setChat({ lastBranch: "main" });
    const result = await startChatTurn({
      chatId: "c1",
      prompt: "hi",
      model: " opus ",
      effort: "",
      activePlugins: ["p"],
      maxTurns: 3,
      requireExplicitCompletion: true,
    });
    expect(result.ok).toBe(true);
    expect(state.writes).toEqual([{ id: "c1", fields: { lastBranch: "main", model: "opus", effort: undefined } }]);
    expect(state.sends).toEqual([
      { chatView: undefined, chatId: "c1", prompt: "hi", imageMetadata: undefined, activePlugins: ["p"], maxTurns: 3, requireExplicitCompletion: true },
    ]);
  });

  it("refuses branch drift unless acknowledged — and sends nothing", async () => {
    setChat({ lastBranch: "feature" });
    const refused = await startChatTurn({ chatId: "c1", prompt: "hi" });
    expect(refused).toMatchObject({ ok: false, status: 409, body: { error: "branch_drift", lastBranch: "feature", currentBranch: "main" } });
    expect(state.writes).toEqual([]);
    expect(state.sends).toEqual([]);

    const acknowledged = await startChatTurn({ chatId: "c1", prompt: "hi", acknowledgeBranchDrift: true });
    expect(acknowledged.ok).toBe(true);
    expect(state.writes[0]!.fields.lastBranch).toBe("main");
  });

  it("refuses a missing chat, a retired harness, a native child and a bad effort", async () => {
    expect(await startChatTurn({ chatId: "c1", prompt: "hi" })).toMatchObject({ ok: false, status: 404 });
    setChat({ provider: "cline" });
    expect(await startChatTurn({ chatId: "c1", prompt: "hi" })).toMatchObject({ ok: false, status: 410, body: { code: "retired_provider" } });
    setChat({});
    state.controllable = false;
    expect(await startChatTurn({ chatId: "c1", prompt: "hi" })).toMatchObject({ ok: false, status: 409, body: { error: "native_child_read_only" } });
    state.controllable = true;
    state.effortError = "no ultra here";
    expect(await startChatTurn({ chatId: "c1", prompt: "hi", effort: "ultra" })).toMatchObject({ ok: false, status: 400, body: { error: "no ultra here" } });
    expect(state.sends).toEqual([]);
  });

  it("refuses when the attachments it was given no longer resolve and there is no text", async () => {
    setChat({});
    expect(await startChatTurn({ chatId: "c1", prompt: "", imageIds: ["gone"] })).toEqual({ ok: false, status: 400, body: NOTHING_TO_SEND });
    expect(state.sends).toEqual([]);
  });
});
