/**
 * Parent-routed questions (parent-questions.ts), end to end through the real
 * ask chain: a child's `AskUserQuestion` is raised by `buildAskChain`, its
 * parent lists and answers it through the real callboard tools, and the
 * child's harness promise is what the child agent would receive.
 *
 * Chat records are real files in a throwaway data dir, so the live
 * `questionRouting` re-read, the parent's availability checks and the
 * supersede/detach hooks all see what production would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat } from "shared";
import type { DefaultPermissions, QuestionRouting, StreamEvent } from "shared/types/index.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-parent-questions-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
process.env.LOG_LEVEL = "debug";
const chatsDir = join(tmpRoot, "chats");
mkdirSync(chatsDir, { recursive: true });

const { buildAskChain } = await import("./claude.js");
const { buildCallboardToolsSpec, setCallboardMessageSender } = await import("./callboard-tools.js");
const { pendingRequests, respondToPermission, listAwaitingChatIds, isHeldForParent } = await import("./pending-requests.js");
const { __resetActivityState, startActivity, listActivities } = await import("./chat-activity.js");
const { sessionRegistry } = await import("./session-registry.js");
const { chatFileService } = await import("./chat-file-service.js");
const { clearChatNoticesForTest, peekChatNotices, removeChatNotices } = await import("./chat-notices.js");
const pq = await import("./parent-questions.js");
const { effectiveSettingsForTest } = await import("./effective-settings.js");
const { initSessionCompletionHandler } = await import("./session-completion-handler.js");
const { flagged: restartFlagged } = await import("./interrupted-runs-state.js");
const { enqueueChatNotice, dropChatNotices, recordNoticeDeliveryFailure } = await import("./chat-notices.js");
const { createApiProfile, updateApiProfile } = await import("./api-profiles.js");
const { continueAcrossProfilesRefusal } = await import("./api-profile-choice.js");
const { ROLLUP_DEPS } = await import("./card-rollup.js");
const { buildChatTree } = await import("./chat-lineage.js");
const { openHumanApproval, clearOpenApprovalsForTest } = await import("./pending-requests.js");

// Importing claude.js installed the real completion handler, which delivers
// wake notices by starting a real turn. Never in a test: deliveries are
// recorded, and what happens to them is the test's choice —
//  - "busy" (default): every chat reads as mid-turn, so a notice stays queued;
//  - "throw": the turn fails to start before registering;
//  - "accept": the turn "starts" (nothing runs) and the notice is consumed.
const deliveries: string[] = [];
let engine: "busy" | "throw" | "accept" = "busy";
initSessionCompletionHandler({
  sendMessage: async (opts) => {
    deliveries.push(String(opts.chatId));
    if (engine === "accept") return new EventEmitter();
    throw new Error("no real turns in tests");
  },
  getActiveSession: (() => (engine === "busy" ? { chatId: "busy" } : undefined)) as never,
  stopSession: () => false,
});
import type { PermissionResult } from "../agents/adapters/claude-code/types.js";
import type { ToolDefinition } from "../agents/ports/tools.js";
import type { SendMessageOptions } from "./claude.js";

const ALLOW_ALL: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

const SECRET_QUESTION = "Which colour should the SECRET-QUESTION-TEXT banner be?";
const QUESTIONS = [
  {
    question: SECRET_QUESTION,
    header: "Colour",
    multiSelect: false,
    options: [
      { label: "Red", description: "warm", preview: "<div>preview html</div>" },
      { label: "Blue", description: "cool" },
    ],
  },
];

function writeChat(id: string, metadata: Record<string, unknown>, extra: Partial<Chat> = {}): void {
  const chat = {
    id,
    folder: "/nonexistent/callboard-pq-test",
    session_id: id,
    session_log_path: null,
    metadata: JSON.stringify(metadata),
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
    ...extra,
  } as Chat;
  writeFileSync(join(chatsDir, `${id}.json`), JSON.stringify(chat, null, 2));
}

function readMeta(id: string): Record<string, unknown> {
  try {
    return JSON.parse(JSON.parse(readFileSync(join(chatsDir, `${id}.json`), "utf8")).metadata);
  } catch {
    return {};
  }
}

function setRouting(childId: string, routing: QuestionRouting | undefined): void {
  const meta = readMeta(childId);
  if (routing === undefined) delete meta.questionRouting;
  else meta.questionRouting = routing;
  writeChat(childId, meta);
}

function tool(name: string, callerId: string, apiProfileId?: string): ToolDefinition<any> {
  const spec = buildCallboardToolsSpec(() => callerId, undefined, {
    includeJobTools: false,
    provider: "claude-code",
    ...(apiProfileId && { apiProfileId }),
    getPermissions: () => ALLOW_ALL,
  });
  const found = spec.tools.find((t) => t.name === name);
  if (!found) throw new Error(`${name} not found`);
  return found as ToolDefinition<any>;
}

function payload(result: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(result.content[0].text!);
}

const list = async (caller: string, apiProfileId?: string) => payload(await tool("list_pending_requests", caller, apiProfileId).handler({}));
const respond = async (caller: string, args: Record<string, unknown>, apiProfileId?: string) =>
  payload(await tool("respond_to_request", caller, apiProfileId).handler(args));

/**
 * Raise `toolName` in `childId` through the real ask chain, with the child's
 * routing read live from its stored record as sendMessage's hooks do.
 */
function ask(childId: string, opts: { toolName?: string; input?: Record<string, unknown>; parent?: string | null; routingThrows?: boolean } = {}) {
  const emitter = new EventEmitter();
  const events: StreamEvent[] = [];
  emitter.on("event", (e: StreamEvent) => events.push(e));
  const controller = new AbortController();
  let key = childId;
  const chain = buildAskChain(emitter, () => key, {
    getSettings: () => ({ modelReview: false, parentAnswers: false }),
    getParentChatId: () => (opts.parent === null ? undefined : (opts.parent ?? (readMeta(childId).parentChatId as string | undefined))),
    getQuestionRouting: () => {
      if (opts.routingThrows) throw new Error("unreadable");
      return (readMeta(childId).questionRouting as QuestionRouting | undefined) ?? "user";
    },
    // As sendMessage's hook: the child's live lineage from its record.
    getContentSource: () => pq.contentSourceForPolicy(readMeta(childId)),
    getApiSettings: () => effectiveSettingsForTest({ proxyMode: "local" }),
    cwd: "/repo",
  });
  const settled: PermissionResult[] = [];
  const promise = chain(opts.toolName ?? "AskUserQuestion", opts.input ?? { questions: QUESTIONS }, { signal: controller.signal, category: null }).then((r) => {
    settled.push(r);
    return r;
  });
  const requestId = (): string => pendingRequests.get(key)?.requestId ?? "";
  return {
    events,
    promise,
    settled,
    controller,
    requestId,
    rekey: (to: string) => {
      const entry = pendingRequests.get(key)!;
      pendingRequests.delete(key);
      key = to;
      pendingRequests.set(to, entry);
    },
  };
}

const flush = () => new Promise<void>((r) => setImmediate(r));
const questionEvents = (events: StreamEvent[]) => events.filter((e) => e.type === "user_question");

let logged: string[] = [];

beforeEach(() => {
  rmSync(chatsDir, { recursive: true, force: true });
  mkdirSync(chatsDir, { recursive: true });
  pendingRequests.clear();
  pq.__resetParentQuestionsForTest();
  clearChatNoticesForTest();
  __resetActivityState();
  // root → parent → child; "other" is unrelated.
  writeChat("root", { title: "root", defaultPermissions: ALLOW_ALL });
  writeChat("parent", { title: "parent", defaultPermissions: ALLOW_ALL, parentChatId: "root" });
  writeChat("child", { title: "child task", defaultPermissions: ALLOW_ALL, parentChatId: "parent", questionRouting: "parent" });
  writeChat("other", { title: "other", defaultPermissions: ALLOW_ALL });
  logged = [];
  deliveries.length = 0;
  engine = "busy";
  restartFlagged.clear();
  const write = process.stdout.write.bind(process.stdout);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: any, ...rest: any[]) => {
    logged.push(String(chunk));
    return (write as any)(chunk, ...rest);
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  pendingRequests.clear();
  clearOpenApprovalsForTest();
  restartFlagged.clear();
  await flush();
  pq.__resetParentQuestionsForTest();
  clearChatNoticesForTest();
});

describe("routing when a question is raised", () => {
  it('"user" mode: asked as usual, visible to the parent but not answerable, nothing woken', async () => {
    setRouting("child", undefined);
    const { events, requestId } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toEqual({ parentChatId: "parent", mode: "user", heldForParent: false });
    expect(listAwaitingChatIds()).toContain("child");
    expect(peekChatNotices("parent")).toHaveLength(0);

    const rows = (await list("parent")).requests;
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "question",
        chatId: "child",
        requestId: requestId(),
        routing: "user",
        status: "with_user",
        canAnswer: false,
        canEscalate: false,
      }),
    ]);
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({
      ok: false,
      error: "question_routed_to_user",
    });
    expect(pendingRequests.has("child")).toBe(true);
  });

  it('"parent" mode: held — out of awaitingInput, parent woken (notice + its wait ended with a fixed note)', async () => {
    engine = "accept";
    let releasedBy: string | undefined;
    startActivity("parent", { kind: "wait", label: "waiting", interruptible: true }, (reason) => (releasedBy = reason));
    const { events } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toEqual({ parentChatId: "parent", mode: "parent", heldForParent: true });
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({ heldForParent: true });
    expect(listAwaitingChatIds()).not.toContain("child");
    expect(isHeldForParent("child")).toBe(true);

    expect(releasedBy).toBe(`${pq.CHILD_QUESTION_RELEASE_PREFIX}child`);
    const note = pq.childQuestionWaitNote(releasedBy)!;
    expect(note).toContain("child chat child has a question");
    expect(note).not.toContain("SECRET-QUESTION-TEXT");
    expect(listActivities("parent")).toHaveLength(0);

    const notices = peekChatNotices("parent");
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain("list_pending_requests");
    expect(notices[0].text).not.toContain("SECRET-QUESTION-TEXT");
    // An idle parent is resumed for it: the notice is delivered and the question stays held for its turn.
    await flush();
    expect(deliveries).toContain("parent");
    expect(isHeldForParent("child")).toBe(true);
    expect(logged.join("")).not.toContain("SECRET-QUESTION-TEXT");
  });

  it("a chat with no parent: no route at all", () => {
    const { events } = ask("child", { parent: null });
    expect(questionEvents(events)[0]).not.toHaveProperty("questionRoute");
    expect(pq.__routeCountForTest()).toBe(0);
  });

  it("an unreadable routing setting leaves the question with the user", () => {
    const { events } = ask("child", { routingThrows: true });
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ mode: "user", heldForParent: false });
    expect(listAwaitingChatIds()).toContain("child");
  });

  it.each([
    ["gone", () => rmSync(join(chatsDir, "parent.json")), pq.FALLBACK_TEXT.parent_gone],
    ["stopped by the user", () => chatFileService.markStoppedByUser("parent"), pq.FALLBACK_TEXT.parent_stopped],
  ])("a parent that is %s is not held for: the user is asked, with the reason", (_label, arrange, reason) => {
    arrange();
    const { events } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toEqual({
      parentChatId: "parent",
      mode: "parent",
      heldForParent: false,
      escalation: { by: "fallback", reason },
    });
    expect(listAwaitingChatIds()).toContain("child");
    expect(peekChatNotices("parent")).toHaveLength(0);
  });

  it("a plan review is listed read-only and refused, never held", async () => {
    const { requestId } = ask("child", { toolName: "ExitPlanMode", input: { plan: "1. do it" } });
    expect(listAwaitingChatIds()).toContain("child");
    const rows = (await list("parent")).requests;
    expect(rows).toEqual([expect.objectContaining({ kind: "plan_review", plan: "1. do it", canAnswer: false, status: "with_user" })]);
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { x: "y" } })).toMatchObject({ error: "plan_review_user_only" });
  });
});

describe("the parent answering", () => {
  it("answers reach the child as an AskUserQuestion result attributed to the parent", async () => {
    const { promise, events, requestId } = ask("child");
    const rows = (await list("parent")).requests;
    expect(rows[0]).toMatchObject({ kind: "question", status: "held_for_parent", canAnswer: true, canEscalate: false });
    // Previews dropped, text kept.
    expect(rows[0].questions[0].options[0]).toEqual({ label: "Red", description: "warm" });

    const id = requestId();
    expect(await respond("parent", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Blue" } })).toEqual({
      ok: true,
      chatId: "child",
      requestId: id,
      action: "answered",
    });
    const result = await promise;
    expect(result).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: QUESTIONS,
        answers: { [SECRET_QUESTION]: "Blue" },
        annotations: { [SECRET_QUESTION]: { notes: "Answered by your parent chat parent on the user's behalf — not by the user" } },
      },
    });
    expect(events.at(-1)).toMatchObject({ promptResolved: { requestId: id, allowed: true, message: "Answered by the parent chat." } });
    await flush();
    expect(pq.__routeCountForTest()).toBe(0);
    expect(peekChatNotices("parent")).toHaveLength(0);
    expect(logged.join("")).not.toContain("SECRET-QUESTION-TEXT");
    expect(logged.join("")).not.toContain("Blue");
  });

  it("only the direct parent may answer — not a grandparent, not an unrelated chat", async () => {
    const { requestId } = ask("child");
    for (const caller of ["root", "other"]) {
      expect(await respond(caller, { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ error: "not_parent" });
      expect((await list(caller)).requests).toEqual([]);
    }
    expect(pendingRequests.has("child")).toBe(true);
  });

  it("a stale requestId reaches nothing", async () => {
    ask("child");
    expect(await respond("parent", { chatId: "child", requestId: "not-the-one", answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({
      ok: false,
      error: "stale_request",
    });
    expect(pendingRequests.has("child")).toBe(true);
  });

  it.each([
    [{}, "Give at least one answer."],
    [{ "Some other question?": "Red" }, "exact text"],
    [{ [SECRET_QUESTION]: "   " }, "non-empty"],
  ])("invalid answers are refused and leave the question open (%j)", async (answers, message) => {
    const { requestId } = ask("child");
    const result = await respond("parent", { chatId: "child", requestId: requestId(), answers });
    expect(result).toMatchObject({ ok: false, error: "invalid_answers" });
    expect(result.message).toContain(message);
    expect(pendingRequests.has("child")).toBe(true);
  });

  it("exactly one action: allow on a question is refused, and answers on a permission prompt too", async () => {
    const { requestId } = ask("child");
    expect(await respond("parent", { chatId: "child", requestId: requestId(), allow: true, reason: "ok" })).toMatchObject({ error: "not_a_permission" });
    expect(await respond("parent", { chatId: "child", requestId: requestId(), allow: true, answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({
      error: "one_action",
    });
    pendingRequests.clear();
    pendingRequests.set("child", {
      toolName: "Bash",
      input: { command: "ls" },
      eventType: "permission_request",
      eventData: {},
      resolve: vi.fn(),
      requestId: "perm-1",
      offeredToParent: "parent",
    });
    expect(await respond("parent", { chatId: "child", requestId: "perm-1", answers: { x: "y" } })).toMatchObject({ error: "not_a_question" });
  });

  it("the content policy applies: a refused read leaves the question open", async () => {
    const { requestId } = ask("child");
    const result = pq.respondToChildQuestion({
      callerChatId: "parent",
      chatId: "child",
      requestId: requestId(),
      answers: { [SECRET_QUESTION]: "Red" },
      admit: () => ({ error: "api_profile_contained", message: "no" }),
    });
    expect(result).toEqual({ ok: false, error: "api_profile_contained", message: "no" });
    expect(pendingRequests.has("child")).toBe(true);
  });

  it("follows a new child's question from its temp id to its session id", async () => {
    const { requestId, rekey, promise } = ask("child");
    const id = requestId();
    rekey("child-session");
    await flush();
    expect(pq.__routeCountForTest()).toBe(1); // the rekey is not a removal
    expect(await respond("parent", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ ok: true });
    await expect(promise).resolves.toMatchObject({ behavior: "allow" });
  });
});

describe("escalating to the user", () => {
  it('"parent_decides": the parent passes it on with a note — the open tab is told, the user is asked, the parent may no longer answer', async () => {
    setRouting("child", "parent_decides");
    const { events, requestId } = ask("child");
    expect((await list("parent")).requests[0]).toMatchObject({ canEscalate: true });
    const id = requestId();
    expect(await respond("parent", { chatId: "child", requestId: id, escalate: true, note: "Your call: brand colours." })).toMatchObject({
      ok: true,
      action: "escalated",
    });
    const last = questionEvents(events).at(-1)!;
    expect(last).toMatchObject({ requestId: id, questions: QUESTIONS });
    expect(last.questionRoute).toEqual({
      parentChatId: "parent",
      mode: "parent_decides",
      heldForParent: false,
      escalation: { by: "parent", reason: pq.PARENT_ESCALATED_TEXT, note: "Your call: brand colours." },
    });
    expect(pendingRequests.get("child")?.eventData.questionRoute).toEqual(last.questionRoute);
    expect(listAwaitingChatIds()).toContain("child");
    expect(peekChatNotices("parent")).toHaveLength(0);
    expect(await respond("parent", { chatId: "child", requestId: id, escalate: true })).toMatchObject({ error: "already_with_user" });
    expect(await respond("parent", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ error: "escalated_to_user" });
    expect((await list("parent")).requests[0]).toMatchObject({ canAnswer: false, status: "with_user" });
  });

  it('"parent" mode may not escalate', async () => {
    const { requestId } = ask("child");
    expect(await respond("parent", { chatId: "child", requestId: requestId(), escalate: true })).toMatchObject({ error: "escalation_not_allowed" });
    expect(isHeldForParent("child")).toBe(true);
  });
});

describe("races — first answer wins, a settled question never acts again", () => {
  it("the human answers first: the parent's answer reaches nothing, the child gets the human's", async () => {
    const { requestId, promise, settled } = ask("child");
    const id = requestId();
    expect(respondToPermission("child", true, { answers: { [SECRET_QUESTION]: "Red" } }, undefined, id).ok).toBe(true);
    expect(await respond("parent", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Blue" } })).toMatchObject({ error: "not_found" });
    await expect(promise).resolves.toMatchObject({ updatedInput: { answers: { [SECRET_QUESTION]: "Red" } } });
    await flush();
    expect(settled).toHaveLength(1);
    expect(pq.__routeCountForTest()).toBe(0);
  });

  it("the parent answers first: the human's answer is refused", async () => {
    const { requestId, promise } = ask("child");
    const id = requestId();
    expect(await respond("parent", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Blue" } })).toMatchObject({ ok: true });
    expect(respondToPermission("child", true, { answers: { [SECRET_QUESTION]: "Red" } }, undefined, id).ok).toBe(false);
    await expect(promise).resolves.toMatchObject({ updatedInput: { answers: { [SECRET_QUESTION]: "Blue" } } });
  });

  it("the deadline hands a held question to the user, and the parent can still answer it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { events, requestId } = ask("child");
    vi.advanceTimersByTime(pq.PARENT_QUESTION_DEADLINE_MS - 1);
    expect(isHeldForParent("child")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({
      heldForParent: false,
      escalation: { by: "fallback", reason: pq.FALLBACK_TEXT.deadline + pq.STILL_ANSWERABLE_SUFFIX },
    });
    expect(listAwaitingChatIds()).toContain("child");
    expect(peekChatNotices("parent")).toHaveLength(0);
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ ok: true });
  });

  it("the deadline just after an answer does nothing: timer cleared, nothing re-sent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { events, requestId } = ask("child");
    expect(vi.getTimerCount()).toBe(1);
    await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } });
    expect(vi.getTimerCount()).toBe(0);
    const before = events.length;
    vi.advanceTimersByTime(pq.PARENT_QUESTION_DEADLINE_MS * 2);
    expect(events.length).toBe(before);
  });

  it("an answer disposes the route at once, in the same tick — not only once the slot's cleanup runs", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { requestId } = ask("child");
    const result = pq.respondToChildQuestion({ callerChatId: "parent", chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } });
    expect(result).toMatchObject({ ok: true });
    // No await: the resolve itself ended the routing.
    expect(vi.getTimerCount()).toBe(0);
    expect(pq.__routeCountForTest()).toBe(0);
    expect(peekChatNotices("parent")).toHaveLength(0);
  });

  it("a question already gone from the slot is never escalated or re-sent, even before its cleanup runs", async () => {
    const { events } = ask("child");
    const before = events.length;
    pendingRequests.delete("child"); // e.g. stopSession: no resolve, cleanup after this tick
    pq.reconcileChildQuestionRouting(["child"], "user"); // same tick
    pq.detachChildQuestions(["child"]);
    expect(events.length).toBe(before);
    await flush();
    expect(pq.__routeCountForTest()).toBe(0);
  });

  it("an aborted question (the child stopped) disposes its route: timer cleared, notice withdrawn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { controller, promise, events } = ask("child");
    expect(peekChatNotices("parent")).toHaveLength(1);
    controller.abort();
    await expect(promise).resolves.toMatchObject({ behavior: "deny", message: "Aborted" });
    expect(vi.getTimerCount()).toBe(0);
    expect(peekChatNotices("parent")).toHaveLength(0);
    const before = events.length;
    vi.advanceTimersByTime(pq.PARENT_QUESTION_DEADLINE_MS);
    expect(events.length).toBe(before);
  });

  it("a slot cleared without resolving (stopSession) disposes the route too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    ask("child");
    pendingRequests.delete("child");
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(pq.__routeCountForTest()).toBe(0);
    expect(peekChatNotices("parent")).toHaveLength(0);
  });

  it("supersede while held: the chat that took the parent's place answers; the old parent may not", async () => {
    writeChat("parent2", { title: "parent v2", defaultPermissions: ALLOW_ALL, parentChatId: "root" });
    const { requestId, events, promise } = ask("child");
    const id = requestId();
    expect(pq.repointQuestionParent(["parent"], "parent2")).toBe(1);
    expect(peekChatNotices("parent")).toHaveLength(0);
    expect(peekChatNotices("parent2")).toHaveLength(1);
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({ parentChatId: "parent2", heldForParent: true });
    expect(await respond("parent", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ error: "not_parent" });
    expect((await list("parent2")).requests).toHaveLength(1);
    expect(await respond("parent2", { chatId: "child", requestId: id, answers: { [SECRET_QUESTION]: "Blue" } })).toMatchObject({ ok: true });
    await expect(promise).resolves.toMatchObject({ updatedInput: { answers: { [SECRET_QUESTION]: "Blue" } } });
  });
});

describe("the parent's session stopping", () => {
  const stopParent = (extra: Record<string, unknown> = {}) => sessionRegistry.emit("change", { event: "session_stopped", chatId: "parent", ...extra });

  it("a turn that was told about the question and ended without answering hands it to the user", async () => {
    ask("child");
    await list("parent"); // told
    stopParent();
    expect(isHeldForParent("child")).toBe(true); // decided after the stop is recorded
    await flush();
    expect(isHeldForParent("child")).toBe(false);
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({
      escalation: { reason: pq.FALLBACK_TEXT.parent_did_not_answer + pq.STILL_ANSWERABLE_SUFFIX },
    });
  });

  it("a turn that ended without ever being told leaves it held, and wakes the parent again", async () => {
    ask("child");
    const first = peekChatNotices("parent")[0].id;
    stopParent();
    await flush();
    expect(isHeldForParent("child")).toBe(true);
    const notices = peekChatNotices("parent");
    expect(notices).toHaveLength(1);
    expect(notices[0].id).not.toBe(first);
  });

  it("a turn that took the wake notice and ended without answering hands it to the user", async () => {
    ask("child");
    removeChatNotices("parent", [peekChatNotices("parent")[0].id]); // the completion handler delivered it
    stopParent();
    await flush();
    expect(isHeldForParent("child")).toBe(false);
  });

  it("the user stopping the parent: the notice is withdrawn before delivery could resume it, and the question goes to the user", async () => {
    ask("child");
    stopParent();
    // The Stop route marks the stop right after stopSession emits.
    chatFileService.markStoppedByUser("parent");
    expect(peekChatNotices("parent")).toHaveLength(0); // synchronously, before any delivery
    await flush();
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({ escalation: { reason: pq.FALLBACK_TEXT.parent_stopped } });
    expect(peekChatNotices("parent")).toHaveLength(0);
  });

  it("a parent turn that failed to start hands it to the user (never retried forever)", async () => {
    ask("child");
    stopParent({ startFailed: true });
    await flush();
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({
      escalation: { reason: pq.FALLBACK_TEXT.parent_unreachable + pq.STILL_ANSWERABLE_SUFFIX },
    });
    expect(peekChatNotices("parent")).toHaveLength(0);
  });

  it("another chat stopping changes nothing", async () => {
    ask("child");
    await list("parent");
    sessionRegistry.emit("change", { event: "session_stopped", chatId: "other" });
    await flush();
    expect(isHeldForParent("child")).toBe(true);
  });
});

describe("changes to the child", () => {
  it('switching the child to "user" hands a held question to the user now', async () => {
    const { events } = ask("child");
    setRouting("child", "user");
    pq.reconcileChildQuestionRouting(["child"], "user");
    expect(isHeldForParent("child")).toBe(false);
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({ mode: "user", escalation: { reason: pq.FALLBACK_TEXT.routing_changed } });
  });

  it('a live switch to "user" is honoured by an answer even before reconcile runs', async () => {
    const { requestId } = ask("child");
    setRouting("child", "user");
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({
      error: "question_routed_to_user",
    });
  });

  it("detaching the child hands its question to the user and cuts the parent off", async () => {
    const { requestId } = ask("child");
    expect(pq.detachChildQuestions(["child"])).toBe(1);
    expect(isHeldForParent("child")).toBe(false);
    expect((await list("parent")).requests).toEqual([]);
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ error: "not_parent" });
  });
});

describe("start_chat_session's questionRouting", () => {
  function stubSender(childId: string): SendMessageOptions[] {
    const calls: SendMessageOptions[] = [];
    setCallboardMessageSender(async (opts) => {
      calls.push(opts);
      const emitter = new EventEmitter();
      setTimeout(() => emitter.emit("event", { type: "chat_created", chatId: childId }), 0);
      return emitter;
    });
    return calls;
  }
  const spawn = (args: Record<string, unknown>) =>
    tool("start_chat_session", "parent").handler({ prompt: "go", folder: "/nonexistent/callboard-pq-test", ...args });

  it("a linked Claude Code child gets it", async () => {
    const calls = stubSender("kid");
    const result = payload(await spawn({ questionRouting: "parent_decides" }));
    expect(calls[0].questionRouting).toBe("parent_decides");
    expect(result).toMatchObject({ questionRouting: "parent_decides" });
    expect(result).not.toHaveProperty("questionRoutingNote");
  });

  it("the default is the user, stored as nothing", async () => {
    const calls = stubSender("kid");
    const result = payload(await spawn({}));
    expect(calls[0]).not.toHaveProperty("questionRouting");
    expect(result.questionRouting).toBe("user");
  });

  it.each([
    [{ provider: "codex" }, "has no question tool"],
    [{ independent: true }, "needs the child linked"],
  ])("degrades to the user with a note when it cannot apply (%j)", async (extra, note) => {
    const calls = stubSender("kid");
    const result = payload(await spawn({ questionRouting: "parent", ...extra }));
    expect(calls[0]).not.toHaveProperty("questionRouting");
    expect(result.questionRouting).toBe("user");
    expect(result.questionRoutingNote).toContain(note);
  });
});

describe("a wake that cannot reach the parent hands the question to the user at once", () => {
  it("a delivery turn that throws before it registers: escalated as unreachable, not left for the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    engine = "throw";
    const { events, requestId } = ask("child");
    expect(vi.getTimerCount()).toBe(1);
    await vi.waitFor(() => expect(deliveries).toContain("parent"));
    await flush();
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({
      heldForParent: false,
      escalation: { by: "fallback", reason: pq.FALLBACK_TEXT.parent_unreachable + pq.STILL_ANSWERABLE_SUFFIX },
    });
    expect(listAwaitingChatIds()).toContain("child");
    expect(vi.getTimerCount()).toBe(0); // the deadline went with the hold
    expect(peekChatNotices("parent")).toHaveLength(0);
    // The question is still open; the human answers it.
    expect(respondToPermission("child", true, { answers: { [SECRET_QUESTION]: "Red" } }, undefined, requestId()).ok).toBe(true);
  });

  it("a wake notice dropped undelivered (the parent archived or gone) escalates too", () => {
    const { events } = ask("child");
    expect(dropChatNotices("parent")).toBe(1);
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({ heldForParent: false, escalation: { by: "fallback" } });
  });

  it("a failure of some other notice of the parent's changes nothing", () => {
    ask("child");
    const unrelated = enqueueChatNotice("parent", "something else");
    expect(isHeldForParent("child")).toBe(true);
    recordNoticeDeliveryFailure("parent", [unrelated.id]); // the parent's other notice failed: not this question's wake
    removeChatNotices("parent", [unrelated.id]);
    dropChatNotices("other");
    expect(isHeldForParent("child")).toBe(true);
  });

  it("a failed wake while the parent is running anyway keeps the hold: its next stop decides", async () => {
    const { requestId } = ask("child");
    const token = sessionRegistry.markStarting("parent");
    try {
      dropChatNotices("parent");
      expect(isHeldForParent("child")).toBe(true);
    } finally {
      sessionRegistry.clearStarting("parent", token);
    }
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({ ok: true });
  });
});

describe("a stop immediately followed by a new run of the parent", () => {
  const stopParent = () => sessionRegistry.emit("change", { event: "session_stopped", chatId: "parent" });

  it("a told parent starting again is not 'ended its turn without answering'", async () => {
    ask("child");
    await list("parent"); // told
    stopParent();
    const token = sessionRegistry.markStarting("parent"); // e.g. the user's send stopped and restarts it
    try {
      await flush();
      expect(isHeldForParent("child")).toBe(true);
    } finally {
      sessionRegistry.clearStarting("parent", token);
    }
    // Its next real stop decides.
    stopParent();
    await flush();
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({
      escalation: { reason: pq.FALLBACK_TEXT.parent_did_not_answer + pq.STILL_ANSWERABLE_SUFFIX },
    });
  });

  it("a told parent registered again is kept held too", async () => {
    ask("child");
    await list("parent");
    stopParent();
    sessionRegistry.register("parent", { type: "web", emitter: new EventEmitter() } as never);
    try {
      await flush();
      expect(isHeldForParent("child")).toBe(true);
    } finally {
      sessionRegistry.unregister("parent");
    }
  });

  it("a parent running again that was never told is woken again", async () => {
    ask("child");
    const first = peekChatNotices("parent")[0].id;
    stopParent();
    const token = sessionRegistry.markStarting("parent");
    try {
      await flush();
      expect(isHeldForParent("child")).toBe(true);
      expect(peekChatNotices("parent").map((n) => n.id)).not.toContain(first);
      expect(peekChatNotices("parent")).toHaveLength(1);
    } finally {
      sessionRegistry.clearStarting("parent", token);
    }
  });
});

describe("parent availability when the question is raised", () => {
  it("an archived parent: the user is asked, and the parent is not woken", () => {
    writeChat("parent", { title: "parent", defaultPermissions: ALLOW_ALL, parentChatId: "root", childArchived: true });
    const { events } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ heldForParent: false, escalation: { reason: pq.FALLBACK_TEXT.parent_archived } });
    expect(peekChatNotices("parent")).toHaveLength(0);
  });

  it("a parent a restart cut off (awaiting Continue or Dismiss): the user is asked", () => {
    restartFlagged.add("parent");
    const { events } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ heldForParent: false, escalation: { reason: pq.FALLBACK_TEXT.parent_restart_pending } });
    expect(peekChatNotices("parent")).toHaveLength(0);
  });
});

describe("contentPolicy, with real API profiles", () => {
  // Both start contained (the default for a named profile).
  const sealed = createApiProfile("claude-code", { name: "PQ sealed" });
  const outbound = createApiProfile("claude-code", { name: "PQ outbound" });
  updateApiProfile("claude-code", outbound.id, { contentPolicy: "contained" });

  const onProfile = (id: string, profile: string | undefined, extra: Record<string, unknown> = {}) => {
    const meta = { ...readMeta(id), ...extra };
    if (profile) meta.apiProfileId = profile;
    else delete meta.apiProfileId;
    writeChat(id, meta);
  };

  it("a child on a contained profile its parent is not on: the user is asked at once, and the parent can neither list nor answer it", async () => {
    onProfile("child", sealed.id);
    const { events, requestId } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ heldForParent: false, escalation: { reason: pq.FALLBACK_TEXT.parent_cannot_read } });
    expect(pq.FALLBACK_TEXT.parent_cannot_read).not.toMatch(/can still answer/);
    expect(peekChatNotices("parent")).toHaveLength(0);
    expect((await list("parent")).requests).toEqual([]);
    // The read check alone refuses (the hand-off check would say api_profile_handoff_refused).
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } })).toMatchObject({
      ok: false,
      error: "api_profile_contained",
    });
    expect(pendingRequests.has("child")).toBe(true);
  });

  it("parent and child on the same contained profile: held, listed and answered", async () => {
    onProfile("parent", sealed.id);
    onProfile("child", sealed.id);
    const { events, requestId, promise } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ heldForParent: true });
    expect((await list("parent", sealed.id)).requests).toEqual([expect.objectContaining({ chatId: "child", canAnswer: true })]);
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } }, sealed.id)).toMatchObject({ ok: true });
    await expect(promise).resolves.toMatchObject({ behavior: "allow" });
  });

  it("a parent on a contained profile may read a Default child but not answer into it (the hand-off check)", async () => {
    onProfile("parent", outbound.id);
    const { events, requestId } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ heldForParent: false, escalation: { reason: pq.FALLBACK_TEXT.parent_cannot_read } });
    // Readable: listed, as a question with the user.
    expect((await list("parent", outbound.id)).requests).toEqual([expect.objectContaining({ chatId: "child" })]);
    // Refused: the hand-off of its answer into a Default child is what fails.
    expect(
      pq.questionContentRefusal({ provider: "claude-code", apiProfileId: outbound.id }, { provider: "claude-code", apiProfileId: undefined }),
    ).toBeDefined();
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } }, outbound.id)).toMatchObject({
      ok: false,
    });
  });

  it("respond_to_request's hand-off check alone refuses a held question (api_profile_handoff_refused)", async () => {
    // Held (the route was made before the parent moved profile), then the parent moves onto a contained profile.
    const { requestId } = ask("child");
    expect(isHeldForParent("child")).toBe(true);
    onProfile("parent", outbound.id);
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } }, outbound.id)).toMatchObject({
      ok: false,
      error: "api_profile_handoff_refused",
    });
    expect(pendingRequests.has("child")).toBe(true);
  });

  it("the deadline's text never claims the parent can still answer when it can't", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { events } = ask("child");
    onProfile("child", sealed.id); // after the hold: the child's content is now sealed from the parent
    vi.advanceTimersByTime(pq.PARENT_QUESTION_DEADLINE_MS);
    const reason = questionEvents(events).at(-1)!.questionRoute!.escalation!.reason;
    expect(reason).toBe(pq.FALLBACK_TEXT.deadline);
    expect(reason).not.toMatch(/can still answer/);
  });

  it("start_chat_session degrades to the user, with a note, when this chat could not read or answer the child", async () => {
    const calls: SendMessageOptions[] = [];
    setCallboardMessageSender(async (opts) => {
      calls.push(opts);
      const emitter = new EventEmitter();
      setTimeout(() => emitter.emit("event", { type: "chat_created", chatId: "kid" }), 0);
      return emitter;
    });
    const result = payload(
      await tool("start_chat_session", "parent").handler({
        prompt: "go",
        folder: "/nonexistent/callboard-pq-test",
        apiProfile: sealed.id,
        questionRouting: "parent",
      }),
    );
    expect(calls[0].apiProfile).toBe(sealed.id);
    expect(calls[0]).not.toHaveProperty("questionRouting");
    expect(result.questionRouting).toBe("user");
    expect(result.questionRoutingNote).toContain("API profile policy");
  });
});

describe("respond_to_request on a permission prompt", () => {
  it("allow needs a non-blank reason, checked at runtime", async () => {
    const resolve = vi.fn();
    pendingRequests.set("child", {
      toolName: "Bash",
      input: { command: "ls" },
      eventType: "permission_request",
      eventData: {},
      resolve,
      requestId: "perm-1",
      offeredToParent: "parent",
    });
    expect(await respond("parent", { chatId: "child", requestId: "perm-1", allow: true, reason: "   " })).toMatchObject({
      ok: false,
      error: "reason_required",
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(pendingRequests.has("child")).toBe(true);
  });
});

describe("status displays leave a held question out — but never an open approval", () => {
  const findNode = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return undefined;
    if (node.id === id || node.chatId === id) return node;
    for (const value of Object.values(node)) {
      const found = Array.isArray(value) ? value.map((v) => findNode(v, id)).find(Boolean) : findNode(value, id);
      if (found) return found;
    }
    return undefined;
  };

  it("the chat tree: held reads as not waiting; with the user, waiting", () => {
    ask("child");
    expect(findNode(buildChatTree("parent"), "child")?.status).not.toBe("waiting");
    pq.reconcileChildQuestionRouting(["child"], "user");
    expect(findNode(buildChatTree("parent"), "child")?.status).toBe("waiting");
  });

  it("the card rollup: no pending kind while held, a question once with the user", () => {
    ask("child");
    expect(ROLLUP_DEPS.pendingKindOf("child", "child")).toBeUndefined();
    pq.reconcileChildQuestionRouting(["child"], "user");
    expect(ROLLUP_DEPS.pendingKindOf("child", "child")).toBe("question");
  });

  it("the card rollup: an open computer-control approval beside a held question still shows", () => {
    ask("child");
    openHumanApproval("child", { toolName: "mcp__computer_use__cu_action", input: { summary: "Click" } }, () => {});
    expect(ROLLUP_DEPS.pendingKindOf("child", "child")).toBe("permission");
    expect(listAwaitingChatIds()).toContain("child");
    expect(findNode(buildChatTree("parent"), "child")?.status).toBe("waiting");
  });
});

describe("hardening", () => {
  it("the escalation note loses control and bidi-override characters", () => {
    expect(pq.sanitizeNote("a\u0000b\u001bc\u202Ed\u2066e\u200Ff\u0085g\n\th")).toBe("a b c d e f g h");
    expect(pq.sanitizeNote("x".repeat(600))).toHaveLength(500);
  });

  it("an escalation note reaches the user sanitized", async () => {
    setRouting("child", "parent_decides");
    const { events, requestId } = ask("child");
    await respond("parent", { chatId: "child", requestId: requestId(), escalate: true, note: "please\u202E look" });
    expect(questionEvents(events).at(-1)!.questionRoute!.escalation!.note).toBe("please look");
  });

  it("a question whose text is __proto__ is answered as an own key, not a prototype", async () => {
    const questions = [{ question: "__proto__", header: "P", multiSelect: false, options: [{ label: "A", description: "a" }] }];
    const { requestId, promise } = ask("child", { input: { questions } });
    expect(await respond("parent", { chatId: "child", requestId: requestId(), answers: JSON.parse('{"__proto__":"A"}') })).toMatchObject({ ok: true });
    const result: any = await promise;
    expect(Object.getPrototypeOf(result.updatedInput.answers)).toBeNull();
    expect(Object.hasOwn(result.updatedInput.answers, "__proto__")).toBe(true);
    expect(result.updatedInput.answers.__proto__).toBe("A");
    expect(Object.getPrototypeOf(result.updatedInput.annotations)).toBeNull();
  });

  it("the child's own annotations are kept when they are plain objects, and ignored otherwise", async () => {
    const { requestId, promise } = ask("child", {
      input: { questions: QUESTIONS, annotations: { [SECRET_QUESTION]: "not an object", other: { notes: "kept" }, junk: "a string", list: ["an array"] } },
    });
    await respond("parent", { chatId: "child", requestId: requestId(), answers: { [SECRET_QUESTION]: "Red" } });
    const result: any = await promise;
    expect(result.updatedInput.annotations[SECRET_QUESTION]).toEqual({ notes: "Answered by your parent chat parent on the user's behalf — not by the user" });
    expect(result.updatedInput.annotations.other).toEqual({ notes: "kept" });
    expect(Object.keys(result.updatedInput.annotations).sort()).toEqual([SECRET_QUESTION, "other"].sort());
  });
});

describe("round 2: a kept stop whose new start is abandoned", () => {
  const stopParent = () => sessionRegistry.emit("change", { event: "session_stopped", chatId: "parent" });
  /** The reviewer's N1: a told parent is stopped by sendMessage's stopSession, the stop is kept, and the new start fails before register. */
  async function keptThenAbandoned(opts: { told?: boolean; anotherStart?: boolean } = {}) {
    if (opts.told !== false) await list("parent");
    stopParent();
    const token = sessionRegistry.markStarting("parent");
    await flush();
    expect(isHeldForParent("child")).toBe(true); // kept
    const other = opts.anotherStart ? sessionRegistry.markStarting("parent") : undefined;
    sessionRegistry.clearStarting("parent", token);
    sessionRegistry.notifyStartAbandoned("parent");
    await flush();
    return () => other && sessionRegistry.clearStarting("parent", other);
  }

  it("N1: the abandoned start re-runs the stop decision — told, so it goes to the user now, not at the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { events } = ask("child");
    await keptThenAbandoned();
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({
      heldForParent: false,
      escalation: { by: "fallback", reason: pq.FALLBACK_TEXT.parent_did_not_answer + pq.STILL_ANSWERABLE_SUFFIX },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the wake notice already taken (not told otherwise) decides the same way", async () => {
    ask("child");
    removeChatNotices("parent", [peekChatNotices("parent")[0].id]); // delivered: its turn is the one now stopping
    await keptThenAbandoned({ told: false });
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({
      escalation: { reason: pq.FALLBACK_TEXT.parent_did_not_answer + pq.STILL_ANSWERABLE_SUFFIX },
    });
  });

  it("the user having stopped it by then: parent_stopped", async () => {
    ask("child");
    await list("parent");
    stopParent();
    const token = sessionRegistry.markStarting("parent");
    await flush();
    chatFileService.markStoppedByUser("parent");
    sessionRegistry.clearStarting("parent", token);
    sessionRegistry.notifyStartAbandoned("parent");
    await flush();
    expect(pendingRequests.get("child")?.eventData.questionRoute).toMatchObject({ escalation: { reason: pq.FALLBACK_TEXT.parent_stopped } });
  });

  it("another start still on the parent keeps it held for that one", async () => {
    ask("child");
    const release = await keptThenAbandoned({ anotherStart: true });
    try {
      expect(isHeldForParent("child")).toBe(true);
    } finally {
      release();
    }
  });

  it("an abandoned start on the parent with no kept stop changes nothing", async () => {
    ask("child");
    await list("parent");
    sessionRegistry.notifyStartAbandoned("parent");
    await flush();
    expect(isHeldForParent("child")).toBe(true);
  });

  it("only an abandoned start on the parent itself re-decides", async () => {
    ask("child");
    await list("parent");
    stopParent();
    const token = sessionRegistry.markStarting("parent");
    await flush();
    sessionRegistry.clearStarting("parent", token);
    sessionRegistry.notifyStartAbandoned("other");
    await flush();
    expect(isHeldForParent("child")).toBe(true);
    sessionRegistry.notifyStartAbandoned("parent");
    await flush();
    expect(isHeldForParent("child")).toBe(false);
  });
});

describe("round 2: parent_unreachable's text and the notice queue cap", () => {
  it("a wake notice pushed out of the parent's full queue is reported, and the question goes to the user — saying the parent can still answer", () => {
    const { events } = ask("child");
    const wake = peekChatNotices("parent")[0].id;
    for (let i = 0; i < 20; i++) enqueueChatNotice("parent", `filler ${i}`);
    expect(peekChatNotices("parent").map((n) => n.id)).not.toContain(wake);
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({
      heldForParent: false,
      escalation: { by: "fallback", reason: pq.FALLBACK_TEXT.parent_unreachable + pq.STILL_ANSWERABLE_SUFFIX },
    });
  });

  it("parent_unreachable does not claim the parent can still answer when its live mode is user", () => {
    const { events } = ask("child");
    setRouting("child", "user"); // live, before any reconcile
    dropChatNotices("parent");
    expect(questionEvents(events).at(-1)!.questionRoute!.escalation!.reason).toBe(pq.FALLBACK_TEXT.parent_unreachable);
  });
});

describe("round 2: questionContentRefusal's read half on its own", () => {
  it("refuses when only the read check does (shared contained origin, both on Default)", () => {
    const origin = createApiProfile("claude-code", { name: "PQ origin" });
    const ref = { provider: "claude-code" as const, id: origin.id };
    const parent = { provider: "claude-code", apiProfileId: undefined, contentOrigin: ref };
    const child = { provider: "claude-code", apiProfileId: undefined, contentOrigin: ref };
    expect(continueAcrossProfilesRefusal(parent, child)).toBeUndefined(); // the hand-off half allows it
    expect(pq.questionContentRefusal(parent, child)).toBeDefined();
  });
});

describe("round 2: detaching a child whose question is with the user", () => {
  it("re-sends it without questionRoute, so the tab drops the parent line", async () => {
    setRouting("child", undefined);
    const { events, requestId } = ask("child");
    expect(questionEvents(events)[0].questionRoute).toMatchObject({ mode: "user" });
    expect(pq.detachChildQuestions(["child"])).toBe(1);
    const last = questionEvents(events).at(-1)!;
    expect(questionEvents(events)).toHaveLength(2);
    expect(last).toMatchObject({ requestId: requestId(), questions: QUESTIONS });
    expect(last).not.toHaveProperty("questionRoute");
    expect(pendingRequests.get("child")?.eventData).not.toHaveProperty("questionRoute");
    expect((await list("parent")).requests).toEqual([]);
    // Idempotent: a second detach sends nothing.
    pq.detachChildQuestions(["child"]);
    expect(questionEvents(events)).toHaveLength(2);
  });

  it("a held question still goes to the user with the detached reason", () => {
    const { events } = ask("child");
    pq.detachChildQuestions(["child"]);
    expect(questionEvents(events)).toHaveLength(2);
    expect(questionEvents(events).at(-1)!.questionRoute).toMatchObject({ escalation: { reason: pq.FALLBACK_TEXT.detached } });
  });

  it("a plan review is never re-sent as a question (detach or supersede)", () => {
    writeChat("parent2", { title: "parent v2", defaultPermissions: ALLOW_ALL, parentChatId: "root" });
    const { events } = ask("child", { toolName: "ExitPlanMode", input: { plan: "1. do it" } });
    expect(pq.repointQuestionParent(["parent"], "parent2")).toBe(1);
    pq.detachChildQuestions(["child"]);
    expect(questionEvents(events)).toHaveLength(0);
    expect(events.filter((e) => e.type === "plan_review")).toHaveLength(1);
  });
});
