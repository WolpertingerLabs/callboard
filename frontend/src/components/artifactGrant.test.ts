import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { USER_OWNER, recheckGrant, type ArtifactOwner } from "./artifactGrant";
import { createSharedLookup, RateLimitedError } from "./artifactBudget";
import { artifactPolicyCeiling, getArtifact, getChatPermissions } from "../api";
import type { Artifact, DefaultPermissions, RenderArtifactToolResult } from "../api";

/**
 * `recheckGrant` through the REAL `getArtifact` (global fetch stubbed), so the
 * response shapes are the ones the browser sees. The line it must hold: only
 * the API's own "not found" (or a changed artifact) lowers the grant; failing
 * to look — aborted, a 5xx, a 404 page that is not the API's answer, the
 * budget — throws, so the bridge refuses that one request and keeps the grant.
 */

const SHA = "a".repeat(64);
const data: RenderArtifactToolResult = {
  type: "render_artifact",
  artifact_id: "cramhouse",
  version: 3,
  sha256: SHA,
  name: "Cramhouse",
  content_type: "html",
  storage_key: "birds",
  storage_access: "readwrite",
};
const artifact = (over: Partial<Artifact> = {}): Artifact => ({
  id: "cramhouse",
  name: "Cramhouse",
  contentType: "html",
  storageAccess: "readwrite",
  currentVersion: 3,
  created: "c",
  updated: "u",
  versions: [{ version: 3, created: "c", size: 10, sha256: SHA }],
  ...over,
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A fresh lookup per call, so every case really asks the (stubbed) server. */
const check = () => recheckGrant(data, SHA, USER_OWNER, 0, null, { artifact: createSharedLookup((id) => getArtifact(id)) });

describe("recheckGrant — transient failures keep the grant (throw), definitive answers lower it", () => {
  it("unchanged → the grant stands", async () => {
    fetchMock.mockResolvedValue(json(200, { artifact: artifact() }));
    await expect(check()).resolves.toBe("readwrite");
  });

  it.each([
    ["an aborted request", () => Promise.reject(new DOMException("The operation was aborted.", "AbortError"))],
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 500", () => Promise.resolve(json(500, { error: "boom" }))],
    ["a 429 from the server's own limiter", () => Promise.resolve(json(429, { error: "Too many requests, please try again later." }))],
    ["a 404 that is not the API's (a proxy's HTML page)", () => Promise.resolve(new Response("<h1>Not Found</h1>", { status: 404, headers: { "content-type": "text/html" } }))],
  ])("%s → throws (not 'none')", async (_label, respond) => {
    fetchMock.mockImplementation(respond);
    await expect(check()).rejects.toThrow();
  });

  it("the budget refusing the fetch → throws RateLimitedError, nothing fetched", async () => {
    await expect(
      recheckGrant(data, SHA, USER_OWNER, 0, { spend: () => false, retryAfterMs: () => 0, available: () => 0 }, { artifact: createSharedLookup((id) => getArtifact(id)) }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the API's own 404 (the artifact was deleted) → none", async () => {
    fetchMock.mockResolvedValue(json(404, { error: "Artifact not found: cramhouse" }));
    await expect(check()).resolves.toBe("none");
  });

  it("declared access lowered → the lower grant", async () => {
    fetchMock.mockResolvedValue(json(200, { artifact: artifact({ storageAccess: "read" }) }));
    await expect(check()).resolves.toBe("read");
    fetchMock.mockResolvedValue(json(200, { artifact: artifact({ storageAccess: "none" }) }));
    await expect(check()).resolves.toBe("none");
  });

  it("replaced (sha differs from the served bytes) or the version pruned → none", async () => {
    fetchMock.mockResolvedValue(json(200, { artifact: artifact({ versions: [{ version: 3, created: "c", size: 10, sha256: "b".repeat(64) }] }) }));
    await expect(check()).resolves.toBe("none");
    fetchMock.mockResolvedValue(json(200, { artifact: artifact({ versions: [{ version: 4, created: "c", size: 10, sha256: SHA }] }) }));
    await expect(check()).resolves.toBe("none");
  });
});

const ALLOW_ALL: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};
const withWrite = (fileWrite: DefaultPermissions["fileWrite"], fileRead: DefaultPermissions["fileRead"] = "allow"): DefaultPermissions => ({
  ...ALLOW_ALL,
  fileRead,
  fileWrite,
});

describe("artifactPolicyCeiling — what a chat's live permissions leave a render", () => {
  it.each([
    // perms, writeApproved, ceiling
    [ALLOW_ALL, false, "readwrite"],
    [ALLOW_ALL, true, "readwrite"],
    [withWrite("ask"), false, "read"],
    [withWrite("ask"), true, "readwrite"],
    [withWrite("deny"), false, "read"],
    [withWrite("deny"), true, "read"],
    [withWrite("allow", "deny"), true, "none"],
    [withWrite("deny", "deny"), false, "none"],
    [withWrite("allow", "ask"), false, "readwrite"],
    [null, false, "read"],
    [null, true, "readwrite"],
  ] as const)("%j, approved=%s → %s", (perms, approved, expected) => {
    expect(artifactPolicyCeiling(perms, approved)).toBe(expected);
  });

  it("a malformed level fails closed", () => {
    expect(artifactPolicyCeiling({ ...ALLOW_ALL, fileRead: "yes" as never }, true)).toBe("none");
    expect(artifactPolicyCeiling({ ...ALLOW_ALL, fileWrite: "yes" as never }, true)).toBe("read");
  });
});

/**
 * The chat owner's half of the re-check, through the REAL getArtifact and
 * getChatPermissions (fetch routed by URL).
 */
describe("recheckGrant — a render in a chat is capped by that chat's live permissions", () => {
  let policy: () => Promise<Response>;
  beforeEach(() => {
    policy = () => Promise.resolve(json(200, { defaultPermissions: ALLOW_ALL }));
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/chats/")) return policy();
      return Promise.resolve(json(200, { artifact: artifact() }));
    });
  });
  const chat = (chatId = "chat-1"): ArtifactOwner => ({ kind: "chat", chatId });
  const recheck = (owner: ArtifactOwner, result: RenderArtifactToolResult = data) =>
    recheckGrant(result, SHA, owner, 0, null, {
      artifact: createSharedLookup((id) => getArtifact(id)),
      policy: createSharedLookup((id) => getChatPermissions(id)),
    });
  const policyCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/chats/"));

  it("allow-all → readwrite, marker or not (renders from before the fix keep writing)", async () => {
    await expect(recheck(chat())).resolves.toBe("readwrite");
    await expect(recheck(chat(), { ...data, storage_write_approved: true })).resolves.toBe("readwrite");
    expect(String(policyCalls()[0][0])).toContain("/chats/chat-1/permissions");
  });

  it("File Write deny → read, even with the marker", async () => {
    policy = () => Promise.resolve(json(200, { defaultPermissions: withWrite("deny") }));
    await expect(recheck(chat(), { ...data, storage_write_approved: true })).resolves.toBe("read");
  });

  it("File Read deny → none", async () => {
    policy = () => Promise.resolve(json(200, { defaultPermissions: withWrite("allow", "deny") }));
    await expect(recheck(chat())).resolves.toBe("none");
  });

  it("File Write ask → readwrite only when the render was granted through File Write", async () => {
    policy = () => Promise.resolve(json(200, { defaultPermissions: withWrite("ask") }));
    await expect(recheck(chat())).resolves.toBe("read");
    await expect(recheck(chat(), { ...data, storage_write_approved: true })).resolves.toBe("readwrite");
  });

  it("a chat with no permissions (null) reads as ask", async () => {
    policy = () => Promise.resolve(json(200, { defaultPermissions: null }));
    await expect(recheck(chat())).resolves.toBe("read");
  });

  it("no chat id → none, without asking", async () => {
    await expect(recheck({ kind: "chat" })).resolves.toBe("none");
    expect(policyCalls()).toHaveLength(0);
  });

  it("the API's own 404 (no such chat) → none", async () => {
    policy = () => Promise.resolve(json(404, { error: "Chat not found" }));
    await expect(recheck(chat())).resolves.toBe("none");
  });

  it.each([
    ["a 500", () => Promise.resolve(json(500, { error: "boom" }))],
    ["a 404 that is not the API's", () => Promise.resolve(new Response("<h1>Not Found</h1>", { status: 404, headers: { "content-type": "text/html" } }))],
    ["a body with no permissions field", () => Promise.resolve(json(200, {}))],
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s → throws (the bridge refuses that request, keeps the grant)", async (_label, respond) => {
    policy = respond;
    await expect(recheck(chat())).rejects.toThrow();
  });

  it("the policy check spends from the same budget", async () => {
    let tokens = 1;
    const budget = { spend: () => tokens-- > 0, retryAfterMs: () => 0, available: () => Math.max(0, tokens) };
    await expect(
      recheckGrant(data, SHA, chat(), 0, budget, {
        artifact: createSharedLookup((id) => getArtifact(id)),
        policy: createSharedLookup((id) => getChatPermissions(id)),
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(policyCalls()).toHaveLength(0);
  });

  it("a user owner never consults a chat's policy", async () => {
    policy = () => Promise.resolve(json(200, { defaultPermissions: withWrite("deny", "deny") }));
    await expect(recheck(USER_OWNER)).resolves.toBe("readwrite");
    expect(policyCalls()).toHaveLength(0);
  });

  it("nothing left to cap (artifact lowered to none) → none without a policy fetch", async () => {
    fetchMock.mockImplementation((url: string) =>
      String(url).includes("/chats/") ? policy() : Promise.resolve(json(200, { artifact: artifact({ storageAccess: "none" }) })),
    );
    await expect(recheck(chat())).resolves.toBe("none");
    expect(policyCalls()).toHaveLength(0);
  });
});
