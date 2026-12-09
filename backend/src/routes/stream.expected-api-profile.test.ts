/**
 * `expectedApiProfile` on POST /api/chats/:id/message: a tab that believes the
 * chat is on another profile (it was switched elsewhere since the tab loaded)
 * is refused with 409 api_profile_changed before anything happens: no
 * metadata write, no turn start, no starting mark. A match, or no
 * expectation at all (an older bundle), proceeds as before.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const dir = mkdtempSync(join(tmpdir(), "expected-api-profile-"));
process.env.CALLBOARD_DATA_DIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const startChatTurn = vi.hoisted(() => vi.fn(async (_req: Record<string, unknown>) => ({ ok: true as const, emitter: new EventEmitter() })));
vi.mock("../services/chat-turn.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../services/chat-turn.js")>()), startChatTurn }));
vi.mock("../services/claude.js", () => ({
  sendMessage: vi.fn(),
  getActiveSession: () => null,
  stopSession: vi.fn(() => false),
  respondToPermission: () => false,
  hasPendingRequest: () => false,
  getPendingRequest: () => null,
}));

const { chatFileService } = await import("../services/chat-file-service.js");
const { streamRouter } = await import("./stream.js");
const { sessionRegistry } = await import("../services/session-registry.js");
const { stopSession } = await import("../services/claude.js");

const handler = (streamRouter as any).stack.find((layer: any) => layer.route?.path === "/:id/message" && layer.route.methods.post).route.stack[0].handle as (
  req: Request,
  res: Response,
) => Promise<void>;

async function post(id: string, body: Record<string, unknown>) {
  const out = { status: 200, body: undefined as any, streamed: false };
  const res: any = {
    headersSent: false,
    locals: {},
    status: (code: number) => ((out.status = code), res),
    json: (b: unknown) => ((out.body = b), res),
    writeHead: () => ((out.streamed = true), res),
    setHeader: () => res,
    flushHeaders: () => {},
    write: () => true,
    end: () => {},
    on: () => res,
  };
  await handler({ params: { id }, body: { prompt: "hi", ...body }, on: () => {}, headers: {} } as unknown as Request, res as Response);
  return out;
}

let n = 0;
function chat(meta: Record<string, unknown>): { id: string; metadata: string } {
  const c = chatFileService.createChat(dir, `s-${++n}`, JSON.stringify(meta));
  return { id: c.id, metadata: chatFileService.getChat(c.id)!.metadata! };
}

beforeEach(() => {
  startChatTurn.mockClear();
  vi.mocked(stopSession).mockClear();
});

describe("POST /:id/message with expectedApiProfile", () => {
  it("a mismatch is refused before any side effect, and says what the chat is on now", async () => {
    const c = chat({ apiProfileId: "prof_new" });
    const res = await post(c.id, { expectedApiProfile: "prof_old" });
    expect(res).toMatchObject({ status: 409, body: { code: "api_profile_changed", currentApiProfile: "prof_new" } });
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(stopSession).not.toHaveBeenCalled();
    expect(sessionRegistry.isStarting(c.id)).toBe(false);
    expect(chatFileService.getChat(c.id)!.metadata).toBe(c.metadata);
    // An unstamped chat is on Default.
    const plain = chat({});
    expect((await post(plain.id, { expectedApiProfile: "prof_old" })).body).toMatchObject({ code: "api_profile_changed", currentApiProfile: "default" });
  });

  it("an explicit switch whose from-profile is stale is refused the same way; the stamp stays", async () => {
    const c = chat({ apiProfileId: "prof_new" });
    const res = await post(c.id, { apiProfile: "default", expectedApiProfile: "prof_old" });
    expect(res).toMatchObject({ status: 409, body: { code: "api_profile_changed", currentApiProfile: "prof_new" } });
    expect(startChatTurn).not.toHaveBeenCalled();
    expect(chatFileService.getChat(c.id)!.metadata).toBe(c.metadata);
  });

  it("a match proceeds, with or without a switch", async () => {
    const c = chat({ apiProfileId: "prof_new" });
    expect((await post(c.id, { expectedApiProfile: "prof_new" })).streamed).toBe(true);
    expect((await post(c.id, { apiProfile: "default", expectedApiProfile: "prof_new" })).streamed).toBe(true);
    const plain = chat({});
    expect((await post(plain.id, { expectedApiProfile: "default" })).streamed).toBe(true);
    expect(startChatTurn).toHaveBeenCalledTimes(3);
    expect(startChatTurn.mock.calls[1][0]).toMatchObject({ apiProfile: "default" });
  });

  it("omitted: unchanged (older bundles)", async () => {
    const c = chat({ apiProfileId: "prof_new" });
    expect((await post(c.id, {})).streamed).toBe(true);
    expect(startChatTurn).toHaveBeenCalledTimes(1);
  });

  it.each([[42], [""], ["HIPAA"], ["prof_"], ["prof_../x"], [null]])("a malformed expectation (%j) is a 400 before anything", async (value) => {
    const c = chat({});
    expect(await post(c.id, { expectedApiProfile: value })).toMatchObject({ status: 400, body: { code: "INVALID_EXPECTED_API_PROFILE" } });
    expect(startChatTurn).not.toHaveBeenCalled();
  });
});
