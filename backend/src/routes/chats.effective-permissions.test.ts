/**
 * `GET /api/chats/:id/permissions` — the chat's EFFECTIVE permissions, the ones
 * its live session decides with. The browser's artifact bridge re-checks it
 * before every storage write, so it must never report looser than the session
 * holds the chat to.
 *
 * The capped-child case runs end to end: a real parent session (mock provider)
 * calls its real `start_chat_session`, the child is started by the real
 * `sendMessage`, and the route's answer for the child is compared both with the
 * ceiling and with what the child's own session enforces on a fileWrite tool.
 *
 * Same no-supertest style as chats.permissions-auth.test.ts: the handler is
 * pulled off the router stack and driven with a fake req/res.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentProvider, AgentQuery } from "../agents/ports/AgentProvider.js";
import type { ToolCallResult, ToolServerSpec } from "../agents/ports/tools.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-eff-perms-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = mkdtempSync(join(tmpdir(), "callboard-eff-perms-work-"));

const { sendMessage } = await import("../services/claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { chatFileService } = await import("../services/chat-file-service.js");
const { chatsRouter } = await import("./chats.js");

const handler = (chatsRouter as any).stack.find((layer: any) => layer.route?.path === "/:id/permissions" && layer.route.methods.get).route.stack[0].handle as (
  req: Request,
  res: Response,
) => void;

function get(id: string): Promise<{ code: number; body: any }> {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ code: this.statusCode, body: payload });
        return this;
      },
    };
    handler({ params: { id } } as unknown as Request, res as unknown as Response);
  });
}

/** A provider that keeps every tool-server spec it builds, gives each run its own session id, and completes the turn. */
function recordingProvider() {
  let runs = 0;
  const provider: AgentProvider = {
    kind: "mock",
    query(req): AgentQuery {
      let ended = false;
      const waiter: { wake: (() => void) | null } = { wake: null };
      const nudge = () => {
        const w = waiter.wake;
        waiter.wake = null;
        w?.();
      };
      const queued: AgentEvent[] = [
        { type: "session_started", sessionId: `s-eff-${++runs}-${Date.now()}` },
        { type: "text", content: "ok" },
        { type: "result", status: "success" },
      ];
      void (async () => {
        for await (const _message of req.prompt as AsyncIterable<unknown>) {
          // content irrelevant here
        }
        ended = true;
        nudge();
      })();
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queued.length > 0) yield queued.shift()!;
            if (ended) return;
            await new Promise<void>((resolve) => {
              waiter.wake = resolve;
            });
          }
        },
        accountInfo: async () => null,
        supportedModels: async () => [],
        close: async () => {
          ended = true;
          nudge();
        },
      };
    },
    buildToolServer: (spec: ToolServerSpec) => {
      // Specs are built before query(); file them under the run being set up.
      pendingSpecs.push(spec);
      return { mock: true };
    },
  };
  let pendingSpecs: ToolServerSpec[] = [];
  return {
    provider,
    /** The specs built since the last call — one session's worth. */
    takeSpecs(): ToolServerSpec[] {
      const out = pendingSpecs;
      pendingSpecs = [];
      return out;
    },
  };
}

function finished(emitter: { on: (e: string, fn: (ev: StreamEvent) => void) => void }): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    let chatId: string | undefined;
    const timer = setTimeout(() => reject(new Error("session did not finish within 15s")), 15_000);
    emitter.on("event", (e: StreamEvent) => {
      if (e.type === "chat_created") chatId = (e as any).chatId;
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve(chatId);
      }
    });
  });
}

const textOf = (r: ToolCallResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

afterEach(() => {
  setAgentProviderForTesting(null);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

describe("GET /api/chats/:id/permissions", () => {
  it("404 for an unknown chat", async () => {
    expect(await get("no-such-chat")).toEqual({ code: 404, body: { error: "Chat not found" } });
  });

  it("null for a chat stored with no permissions", async () => {
    const chat = chatFileService.upsertChat("eff-none", workDir, "sess-eff-none", { metadata: JSON.stringify({}) });
    expect(await get(chat.id)).toEqual({ code: 200, body: { defaultPermissions: null } });
  });

  it("normalized: a legacy record's missing control axes read as deny, unknown keys are dropped", async () => {
    const legacy = { fileRead: "allow", fileWrite: "ask", codeExecution: "deny", webAccess: "allow", extra: "allow" };
    const chat = chatFileService.upsertChat("eff-legacy", workDir, "sess-eff-legacy", { metadata: JSON.stringify({ defaultPermissions: legacy }) });
    expect((await get(chat.id)).body.defaultPermissions).toEqual({
      fileRead: "allow",
      fileWrite: "ask",
      codeExecution: "deny",
      webAccess: "allow",
      browserControl: "deny",
      computerControl: "deny",
      sandboxControl: "deny",
    });
  });

  it("a start_chat_session child reports the parent's ceiling — the policy its own session enforces, and live", async () => {
    const { provider, takeSpecs } = recordingProvider();
    setAgentProviderForTesting(provider, "claude-code");
    const parent: DefaultPermissions = {
      fileRead: "allow",
      fileWrite: "deny",
      codeExecution: "ask",
      webAccess: "deny",
      browserControl: "allow",
      computerControl: "deny",
      sandboxControl: "deny",
    };
    const parentChatId = await finished(await sendMessage({ prompt: "hello", folder: workDir, defaultPermissions: parent, triggered: true } as any));
    expect(parentChatId).toBeTruthy();
    const parentSpecs = takeSpecs();
    const start = parentSpecs.find((s) => s.name === "callboard-tools")?.tools.find((t) => t.name === "start_chat_session");
    if (!start) throw new Error("callboard-tools start_chat_session was not built");

    // The child asks for nothing: it would be allow-all, but is capped at the parent.
    const started = JSON.parse(textOf(await start.handler({ prompt: "child task", folder: workDir })));
    const childChatId: string = started.chatId;
    expect(childChatId).toBeTruthy();
    // Let the child's first turn finish, so the record is settled.
    await new Promise<void>((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        const meta = JSON.parse(chatFileService.getChat(childChatId)?.metadata || "{}");
        if (meta.defaultPermissions) return resolve();
        if (Date.now() - t0 > 15_000) return reject(new Error("child record never got its permissions"));
        setTimeout(tick, 20);
      };
      tick();
    });

    const capped = { ...parent, codeExecution: "ask", browserControl: "deny" };
    expect(await get(childChatId)).toEqual({ code: 200, body: { defaultPermissions: capped } });

    // The child's own session holds it to the same policy: a fileWrite tool is denied.
    const childSpecs = takeSpecs();
    const del = childSpecs.find((s) => s.name === "callboard-tools")?.tools.find((t) => t.name === "delete_storage_key");
    if (!del) throw new Error("child callboard-tools delete_storage_key was not built");
    expect(JSON.parse(textOf(await del.handler({ key: "k", confirm: true })))).toMatchObject({ error: "permission_policy", category: "fileWrite" });

    // Both read the record live: loosen it and both follow.
    chatFileService.updateChatMetadata(childChatId, { defaultPermissions: { ...capped, fileWrite: "allow" } });
    expect((await get(childChatId)).body.defaultPermissions.fileWrite).toBe("allow");
    expect(textOf(await del.handler({ key: "k", confirm: true }))).not.toContain("permission_policy");
  });

  // The artifact bridge caps a render by this answer and refuses when it cannot
  // be had, so an unreadable policy must be an error — never null (ask), which
  // still lets an approved write through.
  it("500 when the record, its metadata or its permissions cannot be read; 404 for an unknown id meanwhile", async () => {
    const broken = ["eff-bad-file", "eff-bad-meta", "eff-bad-perms"];
    chatFileService.upsertChat("eff-bad-meta", workDir, "eff-bad-meta", { metadata: "{}" });
    const meta = JSON.parse(readFileSync(join(dataDir, "chats", "eff-bad-meta.json"), "utf8"));
    writeFileSync(join(dataDir, "chats", "eff-bad-meta.json"), JSON.stringify({ ...meta, metadata: "{ not json" }));
    chatFileService.upsertChat("eff-bad-perms", workDir, "eff-bad-perms", { metadata: JSON.stringify({ defaultPermissions: "allow" }) });
    writeFileSync(join(dataDir, "chats", "eff-bad-file.json"), "{ not json");
    try {
      for (const id of broken) expect((await get(id)).code).toBe(500);
      // An id no readable record has is still a 404 while another file is
      // unreadable: the bridge gives a chat it cannot find no access at all.
      expect(await get("no-such-chat")).toEqual({ code: 404, body: { error: "Chat not found" } });
    } finally {
      for (const id of broken) rmSync(join(dataDir, "chats", `${id}.json`), { force: true });
    }
  });
});
