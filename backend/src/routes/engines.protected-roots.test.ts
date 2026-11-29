/**
 * The operator-only re-record route: a logged-in, same-origin browser session
 * only. An API key (what an automation or a leaked token would use) and a
 * cross-origin request are refused before anything is re-recorded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";

const identity = vi.hoisted(() => ({ rebaseline: vi.fn(() => [{ path: "/d", state: "in-place" }]), status: vi.fn(() => [{ path: "/d", state: "moved" }]) }));
vi.mock("../services/protected-root-identity.js", () => ({ rebaselineProtectedRoots: identity.rebaseline, protectedRootStatus: identity.status }));
vi.mock("../services/engine-status.js", () => ({ getEngineStatuses: vi.fn(), refreshEngineStatuses: vi.fn() }));

const { enginesRouter } = await import("./engines.js");

type Layer = { handle: (req: Request, res: Response, next: NextFunction) => unknown };
const stackFor = (path: string, method: "get" | "post"): Layer[] =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (enginesRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route.stack;

async function run(path: string, method: "get" | "post", authMethod: string | undefined, headers: Record<string, string>) {
  let status = 200;
  let body: unknown;
  const res = {
    locals: { authMethod },
    status(c: number) {
      status = c;
      return this;
    },
    json(b: unknown) {
      body = b;
      return this;
    },
  } as unknown as Response;
  const req = { headers, get: (h: string) => headers[h.toLowerCase()] } as unknown as Request;
  for (const layer of stackFor(path, method)) {
    let next = false;
    await layer.handle(req, res, () => void (next = true));
    if (!next) break;
  }
  return { status, body };
}

const SAME_ORIGIN = { origin: "http://localhost:8000", host: "localhost:8000", "sec-fetch-site": "same-origin" };

beforeEach(() => vi.clearAllMocks());

describe("POST /api/engines/protected-roots/rebaseline (operator only)", () => {
  it("a logged-in same-origin session re-records", async () => {
    const r = await run("/protected-roots/rebaseline", "post", "session", SAME_ORIGIN);
    expect(r.status).toBe(200);
    expect(identity.rebaseline).toHaveBeenCalledTimes(1);
  });

  it("an API key is refused, and nothing is re-recorded", async () => {
    const r = await run("/protected-roots/rebaseline", "post", "bearer", SAME_ORIGIN);
    expect(r.status).toBe(403);
    expect(identity.rebaseline).not.toHaveBeenCalled();
  });

  it("a cross-origin (or Origin-less) session request is refused", async () => {
    for (const headers of [{ ...SAME_ORIGIN, origin: "http://evil.example" }, { host: "localhost:8000" }]) {
      const r = await run("/protected-roots/rebaseline", "post", "session", headers as Record<string, string>);
      expect(r.status).toBe(403);
    }
    expect(identity.rebaseline).not.toHaveBeenCalled();
  });

  it("GET status is read-only", async () => {
    const r = await run("/protected-roots", "get", "bearer", {});
    expect(r.body).toEqual({ roots: [{ path: "/d", state: "moved" }] });
    expect(identity.rebaseline).not.toHaveBeenCalled();
  });
});
