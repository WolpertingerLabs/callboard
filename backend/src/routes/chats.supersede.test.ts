/**
 * POST /api/chats/:id/continue-from, /compress/preview and /compress — over a
 * real (temp-dir) chat store with stub session providers, so the tree the
 * routes leave behind is read back through the real lineage code.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-supersede-route-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const running = vi.hoisted(() => new Set<string>());
const calls = vi.hoisted(() => ({ fork: [] as unknown[][], compress: [] as unknown[][], seed: [] as unknown[][], completion: [] as any[] }));
const completionReply = vi.hoisted(() => ({ value: "THE SUMMARY" as string | Error }));

const logLines = vi.hoisted(() => [] as string[]);
vi.mock("../utils/logger.js", () => {
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      logLines.push(`${level} ${args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" ")}`);
  return { createLogger: () => ({ debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") }) };
});
vi.mock("../services/list-caches.js", () => ({ clearListCaches: () => {} }));
vi.mock("../services/claude.js", () => ({ getActiveSession: () => null, hasPendingRequest: () => false, getPendingRequest: () => null }));
vi.mock("../services/session-registry.js", () => ({ sessionRegistry: { has: (id: string) => running.has(id), notifyMetadata: () => {} } }));
vi.mock("../services/chat-model-completion.js", () => ({
  // describeHarnessFailure (the route's failure log) checks instanceof against it.
  ChatModelCompletionError: class ChatModelCompletionError extends Error {},
  runChatModelCompletion: async (opts: any) => {
    calls.completion.push(opts);
    if (completionReply.value instanceof Error) throw completionReply.value;
    return completionReply.value;
  },
}));

const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
const history: Record<string, unknown>[] = [
  { role: "user", type: "text", content: "q1", timestamp: t(0) },
  { role: "assistant", type: "text", content: "a1", timestamp: t(1) },
  { role: "user", type: "text", content: "q2", timestamp: t(10) },
  { role: "assistant", type: "text", content: "a2", timestamp: t(11) },
];
vi.mock("../agents/factory.js", () => ({
  getSessionProviders: () => [
    {
      kind: "claude-code",
      forkSession: (...args: unknown[]) => (calls.fork.push(args), { logPath: "/tmp/x.jsonl" }),
      compressSession: (...args: unknown[]) => (calls.compress.push(args), { logPath: "/tmp/x.jsonl" }),
      parseSessionMessages: () => history,
      getSessionPreview: () => "preview",
    },
    {
      // No native writer: compression goes through flattened turns + seedSession.
      kind: "codex",
      seedSession: (...args: unknown[]) => (calls.seed.push(args), { logPath: "/tmp/y.jsonl" }),
      parseSessionMessages: () => history,
      getSessionPreview: () => "preview",
    },
  ],
  getSessionProvider: () => null,
}));

const { chatsRouter } = await import("./chats.js");
const { chatFileService } = await import("../services/chat-file-service.js");
const { buildChatTree } = await import("../services/chat-lineage.js");

/** The fingerprint a preview at this point would return — what a client sends back on commit. */
async function previewFingerprint(id: string, timestamp: string, direction: "before" | "after"): Promise<string> {
  const res = await call("/:id/compress/preview", id, { timestamp, direction });
  expect(res.status).toBe(200);
  return res.body.fingerprint;
}

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

function handler(path: string) {
  return (chatsRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post).route.stack[0].handle as (
    req: Request,
    res: Response,
  ) => unknown;
}
function call(path: string, id: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      on() {},
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
    };
    void handler(path)({ query: {}, params: { id }, body } as unknown as Request, res as unknown as Response);
  });
}

const created: string[] = [];
function makeChat(meta: Record<string, unknown> = {}) {
  const chat = chatFileService.createChat("/repos/supersede-route", `s-${Math.random().toString(36).slice(2)}`, JSON.stringify(meta));
  created.push(chat.session_id);
  return chat;
}
const metaOf = (id: string) => JSON.parse(chatFileService.getChat(id)!.metadata);

afterEach(() => {
  for (const chat of chatFileService.getAllChats()) chatFileService.deleteChat(chat.session_id);
  created.length = 0;
  running.clear();
  calls.fork.length = calls.compress.length = calls.seed.length = calls.completion.length = 0;
  completionReply.value = "THE SUMMARY";
});

describe("POST /:id/continue-from", () => {
  it("forks natively and puts the new chat in the original's place", async () => {
    const chat = makeChat({ title: "Work", model: "opus", defaultPermissions: { fileRead: "allow" }, agentAlias: "forge" });
    const res = await call("/:id/continue-from", chat.id, { timestamp: t(1) });
    expect(res.status).toBe(201);
    const n = res.body.chat;
    expect(calls.fork).toHaveLength(1);
    expect(calls.fork[0]![1]).toBe(t(1));
    expect(metaOf(n.id)).toMatchObject({ title: "Work", model: "opus", defaultPermissions: { fileRead: "allow" }, agentAlias: "forge" });
    expect(metaOf(n.id)).not.toHaveProperty("provider");
    expect(res.body.original).toMatchObject({ id: chat.id });
    expect(metaOf(chat.id)).toMatchObject({ parentChatId: n.id, chatRole: "superseded", forkedAt: t(1) });
    expect(buildChatTree(chat.id)!.rootChatId).toBe(n.id);
  });

  it("validates and refuses", async () => {
    const chat = makeChat({});
    expect((await call("/:id/continue-from", chat.id, {})).status).toBe(400);
    expect((await call("/:id/continue-from", chat.id, { timestamp: "not a date" })).status).toBe(400);
    expect((await call("/:id/continue-from", "nope", { timestamp: t(1) })).status).toBe(404);
    running.add(chat.id);
    expect((await call("/:id/continue-from", chat.id, { timestamp: t(1) })).status).toBe(409);
    running.clear();
    expect((await call("/:id/continue-from", makeChat({ provider: "openrouter" }).id, { timestamp: t(1) })).status).toBe(400);
    expect((await call("/:id/continue-from", makeChat({ provider: "acp", acpProviderId: "x" }).id, { timestamp: t(1) })).status).toBe(400);
    // Nothing was written for any refusal.
    expect(calls.fork).toHaveLength(0);
  });
});

describe("POST /:id/compress/preview", () => {
  it("summarises the right span on the chat's own provider and model", async () => {
    const chat = makeChat({ provider: "codex", model: "gpt-5.5", effort: "high" });
    const res = await call("/:id/compress/preview", chat.id, { timestamp: t(10), direction: "before" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ summary: "THE SUMMARY", chunks: 1, provider: "codex", model: "gpt-5.5" });
    expect(calls.completion[0]).toMatchObject({ provider: "codex", model: "gpt-5.5", effort: "high" });
    expect(calls.completion[0].prompt).toContain("User: q1");
    expect(calls.completion[0].prompt).not.toContain("User: q2");
    // Nothing is written by a preview.
    expect(chatFileService.getAllChats()).toHaveLength(1);
  });

  it("400s when there is nothing to compress, 502s when the model fails", async () => {
    const chat = makeChat({});
    expect((await call("/:id/compress/preview", chat.id, { timestamp: t(0), direction: "before" })).status).toBe(400);
    expect((await call("/:id/compress/preview", chat.id, { timestamp: t(11), direction: "after" })).status).toBe(400);
    expect((await call("/:id/compress/preview", chat.id, { timestamp: t(1), direction: "sideways" })).status).toBe(400);
    completionReply.value = new Error("rate limited");
    const failed = await call("/:id/compress/preview", chat.id, { timestamp: t(1), direction: "after" });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain("rate limited");
  });

  it("logs a failed summary without the provider's text, which can echo the transcript", async () => {
    // The response still says why (it goes back to the user who asked); the
    // server log gets the error's class only.
    const marker = "MARKER-compress-transcript-echo";
    const chat = makeChat({});
    logLines.length = 0;
    completionReply.value = new Error(`The model did not answer: 422 {"detail":[{"input":"${marker}"}]}`);
    const failed = await call("/:id/compress/preview", chat.id, { timestamp: t(1), direction: "after" });
    expect(failed.status).toBe(502);
    expect(logLines.some((l) => l.startsWith(`error Compression summary for ${chat.id} failed: Error`))).toBe(true);
    for (const line of logLines) expect(line).not.toContain(marker);
  });
});

describe("POST /:id/compress", () => {
  it("writes natively on Claude Code and supersedes with the pre-compression role", async () => {
    const chat = makeChat({ title: "Long one" });
    const fingerprint = await previewFingerprint(chat.id, t(10), "before");
    const res = await call("/:id/compress", chat.id, { timestamp: t(10), direction: "before", summary: "  edited summary  ", fingerprint });
    expect(res.status).toBe(201);
    expect(calls.compress[0]![1]).toMatchObject({ cutoffTimestamp: t(10), direction: "before", summary: "edited summary" });
    expect(metaOf(res.body.chat.id)).toMatchObject({ title: "Long one", supersedes: { chatId: chat.id, kind: "compress-before" } });
    expect(metaOf(chat.id)).toMatchObject({ chatRole: "pre-compression", title: "Before compression: Long one", parentChatId: res.body.chat.id });
  });

  it("seeds flattened turns on a harness without a native writer", async () => {
    const chat = makeChat({ provider: "codex" });
    const fingerprint = await previewFingerprint(chat.id, t(1), "after");
    const res = await call("/:id/compress", chat.id, { timestamp: t(1), direction: "after", summary: "what happened later", fingerprint });
    expect(res.status).toBe(201);
    const turns = calls.seed[0]![0] as { role: string; text: string }[];
    expect(turns.map((x) => x.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[2]!.text).toContain("what happened later");
    expect(metaOf(res.body.chat.id)).toMatchObject({ provider: "codex" });
  });

  it("requires a summary and refuses an empty side", async () => {
    const chat = makeChat({});
    expect((await call("/:id/compress", chat.id, { timestamp: t(1), direction: "after", summary: "   ", fingerprint: "f" })).status).toBe(400);
    expect((await call("/:id/compress", chat.id, { timestamp: t(1), direction: "after", summary: "x" })).status).toBe(400);
    expect((await call("/:id/compress", chat.id, { timestamp: t(11), direction: "after", summary: "x", fingerprint: "f" })).status).toBe(400);
    expect(calls.compress).toHaveLength(0);
  });

  it.each(["after", "before"] as const)("409s (summary_stale) when the %s span changed since the preview", async (direction) => {
    const chat = makeChat({});
    const at = direction === "after" ? t(1) : t(10);
    const fingerprint = await previewFingerprint(chat.id, at, direction);
    // More conversation (after), or a rewritten earlier message (before).
    const change =
      direction === "after"
        ? () => history.push({ role: "user", type: "text", content: "q3", timestamp: t(20) })
        : () => (history[0] = { ...history[0], content: "q1, edited" });
    const saved = history.map((m) => ({ ...m }));
    change();
    try {
      const res = await call("/:id/compress", chat.id, { timestamp: at, direction, summary: "s", fingerprint });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("summary_stale");
      expect(calls.compress).toHaveLength(0);
    } finally {
      history.splice(0, history.length, ...saved);
    }
  });
});

describe("expectedParentChatId precondition", () => {
  it("409s when the chat moved since the client saw it, so two tabs cannot nest N1 → N2 → C", async () => {
    const chat = makeChat({ title: "Work" });
    const first = await call("/:id/continue-from", chat.id, { timestamp: t(1), expectedParentChatId: null });
    expect(first.status).toBe(201);
    // The second tab still believes the chat is a root.
    const second = await call("/:id/continue-from", chat.id, { timestamp: t(1), expectedParentChatId: null });
    expect(second.status).toBe(409);
    const fingerprint = await previewFingerprint(chat.id, t(1), "after");
    expect((await call("/:id/compress", chat.id, { timestamp: t(1), direction: "after", summary: "s", fingerprint, expectedParentChatId: null })).status).toBe(
      409,
    );
    expect(calls.fork).toHaveLength(1);
    // The current parent passes.
    expect((await call("/:id/continue-from", chat.id, { timestamp: t(1), expectedParentChatId: first.body.chat.id })).status).toBe(201);
  });
});

describe("parentAnswers", () => {
  it("carries over to the chat that takes the original's slot", async () => {
    const parent = makeChat({});
    const chat = makeChat({ parentChatId: parent.id, rootChatId: parent.id, chatRole: "subagent", parentAnswers: true });
    const res = await call("/:id/continue-from", chat.id, { timestamp: t(1) });
    expect(metaOf(res.body.chat.id)).toMatchObject({ parentChatId: parent.id, parentAnswers: true });
  });
});

describe("questionRouting", () => {
  it("carries over to the chat that takes the original's slot: it answers to the same parent", async () => {
    const parent = makeChat({});
    const chat = makeChat({ parentChatId: parent.id, rootChatId: parent.id, chatRole: "subagent", questionRouting: "parent_decides" });
    const res = await call("/:id/continue-from", chat.id, { timestamp: t(1) });
    expect(metaOf(res.body.chat.id)).toMatchObject({ parentChatId: parent.id, questionRouting: "parent_decides" });
  });

  it("carries nothing for a chat whose questions go to the user", async () => {
    const parent = makeChat({});
    const chat = makeChat({ parentChatId: parent.id, rootChatId: parent.id, questionRouting: "bogus" });
    const res = await call("/:id/continue-from", chat.id, { timestamp: t(1) });
    expect(metaOf(res.body.chat.id)).not.toHaveProperty("questionRouting");
  });
});

describe("gitTrail", () => {
  const trail = [{ cwd: "/repos/supersede-route.gone", repoPath: "/repos/supersede-route", branch: "feat/gone", firstSeen: t(0), lastSeen: t(1) }];

  it("carries over to the chat that continues the conversation", async () => {
    const chat = makeChat({ gitTrail: trail });
    const res = await call("/:id/continue-from", chat.id, { timestamp: t(1) });
    expect(metaOf(res.body.chat.id).gitTrail).toEqual(trail);
  });

  it("carries over through a compress", async () => {
    const chat = makeChat({ gitTrail: trail });
    const fingerprint = await previewFingerprint(chat.id, t(10), "before");
    const res = await call("/:id/compress", chat.id, { timestamp: t(10), direction: "before", summary: "s", fingerprint });
    expect(res.status).toBe(201);
    expect(metaOf(res.body.chat.id).gitTrail).toEqual(trail);
  });

  it("adds none to a chat that had none", async () => {
    const chat = makeChat({});
    const res = await call("/:id/continue-from", chat.id, { timestamp: t(1) });
    expect(metaOf(res.body.chat.id)).not.toHaveProperty("gitTrail");
  });
});
