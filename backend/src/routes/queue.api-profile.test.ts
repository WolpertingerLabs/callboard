/**
 * A draft for a new chat stores neither its engine nor its API profile, so
 * executing it would start the chat on the active Claude Code profile. Once
 * named profiles exist, `execute-now` refuses such a draft (409
 * API_PROFILE_SCOPE_REQUIRED); drafts for existing chats run on the chat's
 * own profile and are unaffected, as is everything while no named profile
 * exists.
 */
import { afterAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { Request, Response } from "express";

const DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-queue-profile-"));
process.env.CALLBOARD_DATA_DIR = DATA_DIR;
afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

vi.mock("../services/claude.js", () => ({
  sendMessage: vi.fn(async () => new EventEmitter()),
  RetiredProviderError: class RetiredProviderError extends Error {},
}));

const { queueRouter } = await import("./queue.js");
const { sendMessage } = await import("../services/claude.js");
const { createApiProfile, deleteApiProfile } = await import("../services/api-profiles.js");

type Method = "get" | "post";
function call(method: Method, path: string, req: { params?: Record<string, string>; body?: unknown }): Promise<{ code: number; body: any }> {
  const layer = (queueRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle as (req: Request, res: Response) => void;
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      locals: { authMethod: "session" },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ code: this.statusCode, body: payload });
        return this;
      },
    };
    handler({ params: {}, query: {}, body: {}, ...req } as unknown as Request, res as unknown as Response);
  });
}

const draft = async (body: object) => (await call("post", "/", { body: { user_message: "m", ...body } })).body.id as string;
const execute = (id: string) => call("post", "/:id/execute-now", { params: { id } });

it("refuses a new-chat draft once named profiles exist, and runs it otherwise", async () => {
  const noProfiles = await draft({ folder: DATA_DIR });
  expect((await execute(noProfiles)).code).toBe(200);

  const profile = createApiProfile("claude-code", { name: "Draft HIPAA" });
  try {
    vi.mocked(sendMessage).mockClear();
    const newChat = await draft({ folder: DATA_DIR });
    expect(await execute(newChat)).toMatchObject({ code: 409, body: { code: "API_PROFILE_SCOPE_REQUIRED" } });
    expect(sendMessage).not.toHaveBeenCalled();
    // A draft for an existing chat runs on that chat's own profile.
    expect((await execute(await draft({ chat_id: "chat-1" }))).code).toBe(200);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: "chat-1" }));
  } finally {
    deleteApiProfile("claude-code", profile.id);
  }
});
