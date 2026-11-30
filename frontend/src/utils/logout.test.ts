import { describe, expect, it, vi } from "vitest";
import { performLogout } from "./logout";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fetchSequence(...answers: (Response | Error)[]) {
  const calls: string[] = [];
  const impl = vi.fn(async (url: RequestInfo | URL) => {
    calls.push(String(url));
    const next = answers.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("performLogout", () => {
  it("is signed out when the server accepts the logout", async () => {
    const { impl, calls } = fetchSequence(json(200, { ok: true }));
    expect(await performLogout(impl)).toEqual({ signedOut: true });
    expect(calls).toEqual(["/api/auth/logout"]);
  });

  it("stays signed in, with the server's reason, when the logout is refused and the session is still valid", async () => {
    const { impl, calls } = fetchSequence(json(403, { error: "Refused: not this server's origin.", code: "cross_origin" }), json(200, { authenticated: true }));
    expect(await performLogout(impl)).toEqual({ signedOut: false, error: "Refused: not this server's origin." });
    expect(calls).toEqual(["/api/auth/logout", "/api/auth/check"]);
  });

  it("is signed out when the logout failed but the session is gone anyway", async () => {
    const { impl } = fetchSequence(json(429, { error: "Too many requests" }), json(200, { authenticated: false }));
    expect(await performLogout(impl)).toEqual({ signedOut: true });
  });

  it("does not claim success when it cannot tell whether the session survived", async () => {
    const { impl } = fetchSequence(new Response("<html>", { status: 502 }), new Error("offline"));
    const result = await performLogout(impl);
    expect(result.signedOut).toBe(false);
  });

  it("is signed out when the server could not be reached at all (as before)", async () => {
    const { impl } = fetchSequence(new Error("offline"));
    expect(await performLogout(impl)).toEqual({ signedOut: true });
  });
});
