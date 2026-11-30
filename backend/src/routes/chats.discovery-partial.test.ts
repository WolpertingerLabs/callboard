/**
 * GET /api/chats reports a partial transcript discovery (M-16 follow-up).
 *
 * A discovery walk that stops at its entry or time budget returns what it has,
 * flagged `partial`. The list used to drop that flag on both of its paths, so
 * the sidebar showed a short list with no explanation. The response now carries
 * optional `partial` / `warnings` — on the paginated single-provider path and
 * on the whole-corpus drain — and omits them when discovery was complete.
 *
 * Same no-supertest style as chats.preview.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

process.env.CALLBOARD_DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-list-partial-"));

let partial = false;
let discoveryCalls: number[] = [];

vi.mock("../services/chat-file-service.js", () => ({
  chatFileService: { getAllChats: () => [], getChat: () => null },
}));
vi.mock("../services/claude.js", () => ({ hasPendingRequest: () => false, getPendingRequest: () => null, getActiveSession: () => null }));
vi.mock("../services/session-registry.js", () => ({ sessionRegistry: { has: () => false, notifyMetadata: () => {} } }));
vi.mock("../utils/git.js", () => ({ getGitInfo: () => ({ isGitRepo: false }), resolveBranch: () => ({ ok: true, folder: "/srv/proj" }) }));

const IDS = Array.from({ length: 30 }, (_, i) => `s-${String(i).padStart(3, "0")}`);

vi.mock("../agents/factory.js", () => ({
  getSessionProviders: () => [
    {
      kind: "claude-code",
      eligibleDiscoveryPages: true,
      discoverSessions: async ({ limit, offset }: { limit: number; offset: number }) => {
        discoveryCalls.push(limit);
        const sessions = IDS.map((sessionId, i) => ({
          sessionId,
          folder: "/srv/proj",
          displayFolder: "/srv/proj",
          filePath: `/logs/${sessionId}.jsonl`,
          createdAt: new Date(2026, 0, 1, 0, IDS.length - i),
          updatedAt: new Date(2026, 0, 1, 0, IDS.length - i),
        }));
        return {
          sessions: sessions.slice(offset, offset + limit),
          total: sessions.length,
          ...(partial && { partial: true, warnings: ["transcript discovery stopped after reading 250000 entries"] }),
        };
      },
      getSessionPreview: () => null,
    },
  ],
}));

const { chatsRouter } = await import("./chats.js");
const listHandler = (chatsRouter as any).stack.find((layer: any) => layer.route?.path === "/" && layer.route.methods.get).route.stack[0].handle as (
  req: Request,
  res: Response,
) => Promise<void>;

function listChats(query: Record<string, string>): Promise<any> {
  return new Promise((resolve) => {
    const res = {
      status() {
        return this;
      },
      json(payload: any) {
        resolve(payload);
        return this;
      },
    };
    void listHandler({ query: { ...query, cached: "false" } } as unknown as Request, res as unknown as Response);
  });
}

beforeEach(() => {
  partial = false;
  discoveryCalls = [];
});

const EXPECTED = ["claude-code: discovery coverage incomplete", "claude-code: transcript discovery stopped after reading 250000 entries"];

describe("GET /api/chats partial discovery", () => {
  it("paginated single-provider path: reports partial and why", async () => {
    partial = true;
    const body = await listChats({ limit: "10" });
    expect(discoveryCalls).toEqual([10]); // the page path, not the drain
    expect(body.chats).toHaveLength(10);
    expect(body.partial).toBe(true);
    expect(body.warnings).toEqual(EXPECTED);
  });

  it("drain path (whole-corpus post-filters): reports partial and why", async () => {
    partial = true;
    const body = await listChats({ limit: "10", excludeTriggered: "true", includeLineage: "true" });
    expect(discoveryCalls).toEqual([Number.MAX_SAFE_INTEGER]);
    expect(body.partial).toBe(true);
    expect(body.warnings).toEqual(EXPECTED);
  });

  it("positive control: a complete discovery carries neither field, on either path", async () => {
    for (const query of [{ limit: "10" }, { limit: "10", excludeTriggered: "true" }] as Record<string, string>[]) {
      const body = await listChats(query);
      expect(body.chats).toHaveLength(10);
      expect(body).not.toHaveProperty("partial");
      expect(body).not.toHaveProperty("warnings");
    }
  });
});
