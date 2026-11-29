/**
 * The interrupted-chat routes: registered before `/:id` (so "interrupted" is
 * never read as a chat id), body validation, and the response shapes. The
 * service behind them is mocked here; interrupted-runs*.test.ts cover it.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

/* eslint-disable @typescript-eslint/no-explicit-any */

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-chats-interrupted-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const service = vi.hoisted(() => ({
  listInterrupted: vi.fn(() => ({ groups: [{ rootChatId: "r", rootTitle: "Root", chats: [] }], total: 0 })),
  continueInterrupted: vi.fn((ids: string[]) => ({
    accepted: ids.slice(0, 1),
    skipped: ids.slice(1).map((chatId) => ({ chatId, reason: "not_interrupted" })),
  })),
  dismissInterrupted: vi.fn((ids: string[]) => ({ dismissed: ids, skipped: [], settledCallbacks: 2 })),
}));
vi.mock("../services/interrupted-runs.js", () => ({ ...service, MAX_INTERRUPTED_BATCH: 200 }));

const { chatsRouter } = await import("./chats.js");

const layers = (chatsRouter as any).stack as any[];
const indexOf = (method: string, path: string) => layers.findIndex((l) => l.route?.path === path && l.route.methods[method]);
const handler = (method: string, path: string) => layers[indexOf(method, path)].route.stack.at(-1).handle;

function call(method: string, path: string, body?: unknown): Promise<{ code: number; body: any }> {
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
    void handler(method, path)({ body, query: {}, params: {}, headers: {} } as unknown as Request, res as unknown as Response);
  });
}

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockClear();
});

describe("/api/chats/interrupted routes", () => {
  it("are registered before /:id", () => {
    const byId = indexOf("get", "/:id");
    expect(byId).toBeGreaterThan(-1);
    for (const [method, path] of [
      ["get", "/interrupted"],
      ["post", "/interrupted/continue"],
      ["post", "/interrupted/dismiss"],
    ]) {
      const i = indexOf(method, path);
      expect(i, `${method} ${path}`).toBeGreaterThan(-1);
      expect(i, `${method} ${path}`).toBeLessThan(byId);
    }
  });

  it("GET lists through the service", async () => {
    const res = await call("get", "/interrupted");
    expect(res.code).toBe(200);
    expect(res.body).toEqual({ groups: [{ rootChatId: "r", rootTitle: "Root", chats: [] }], total: 0 });
  });

  it.each([
    ["no body", undefined],
    ["no chatIds", {}],
    ["not an array", { chatIds: "a" }],
    ["empty", { chatIds: [] }],
    ["a non-string", { chatIds: ["a", 1] }],
    ["an empty string", { chatIds: [""] }],
    ["over 200", { chatIds: Array.from({ length: 201 }, (_, i) => `c${i}`) }],
  ])("continue and dismiss refuse %s with 400", async (_label, body) => {
    for (const path of ["/interrupted/continue", "/interrupted/dismiss"]) {
      const res = await call("post", path, body);
      expect(res.code, path).toBe(400);
    }
    expect(service.continueInterrupted).not.toHaveBeenCalled();
    expect(service.dismissInterrupted).not.toHaveBeenCalled();
  });

  it("continue answers 202 with the service's accepted/skipped, ids deduplicated", async () => {
    const res = await call("post", "/interrupted/continue", { chatIds: ["a", "b", "a"] });
    expect(res.code).toBe(202);
    expect(service.continueInterrupted).toHaveBeenCalledWith(["a", "b"], "user");
    expect(res.body).toEqual({ accepted: ["a"], skipped: [{ chatId: "b", reason: "not_interrupted" }] });
  });

  it("dismiss answers 200 with dismissed/skipped/settledCallbacks", async () => {
    const res = await call("post", "/interrupted/dismiss", { chatIds: ["a"] });
    expect(res.code).toBe(200);
    expect(res.body).toEqual({ dismissed: ["a"], skipped: [], settledCallbacks: 2 });
  });
});
