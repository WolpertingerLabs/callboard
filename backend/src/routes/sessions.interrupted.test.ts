/**
 * `interruptedCount` on `GET /api/sessions/poll` — how many chats a restart
 * cut off still wait on the user. Rides with `sessions` under the session
 * version, so a change to it must move that version.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-poll-interrupted-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

vi.mock("../services/claude.js", () => ({ hasPendingRequest: () => false }));

const { sessionsRouter } = await import("./sessions.js");
const state = await import("../services/interrupted-runs-state.js");

const pollHandler = (sessionsRouter as any).stack.find((layer: any) => layer.route?.path === "/poll" && layer.route.methods.get).route.stack[0].handle as (
  req: Request,
  res: Response,
) => void;

function poll(query: Record<string, string> = {}): Promise<any> {
  return new Promise((resolve) => {
    const res = {
      json(payload: any) {
        resolve(payload);
        return this;
      },
    };
    pollHandler({ query } as unknown as Request, res as unknown as Response);
  });
}

beforeEach(() => state.resetInterruptedStateForTesting());

describe("GET /api/sessions/poll — interruptedCount", () => {
  it("comes with sessions, and not without them", async () => {
    const first = await poll({});
    expect(first.sessions).toBeDefined();
    expect(first.interruptedCount).toBe(0);
    const quiet = await poll({ v: String(first.version) });
    expect(quiet).not.toHaveProperty("interruptedCount");
  });

  it("is resent when a flag clears, because that bumps the session version", async () => {
    state.flagged.add("a");
    state.flagged.add("b");
    const before = await poll({});
    expect(before.interruptedCount).toBe(2);
    state.noteRunStarted("a");
    const after = await poll({ v: String(before.version) });
    expect(after.version).not.toBe(before.version);
    expect(after.interruptedCount).toBe(1);
  });
});
