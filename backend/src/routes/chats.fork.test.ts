/**
 * Route-level tests for the metadata stamped on POST /api/chats/:id/fork —
 * specifically the parentage fields (parentChatId/rootChatId) that make the
 * fork a member of its root's card: card membership is derived from the tree,
 * so the fork carrying the tree links IS the card inheritance.
 *
 * The handler is pulled off the router stack and driven with a fake req/res
 * rather than a live HTTP server, matching the no-supertest style in
 * cards.metadata.test.ts. The chat lookup, file service and session provider
 * are stubbed so the test asserts purely on the metadata the route composes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const effortContexts = vi.hoisted(() => vi.fn());
/** Which check the route ran for each call: "explicit" (fail-closed) or "stored". */
const effortChecks = vi.hoisted(() => vi.fn());
/** Set to simulate a Codex route probe that cannot answer (timeout, bad cwd). */
const probeUnknown = vi.hoisted(() => ({ value: false }));

vi.mock("../services/reasoning-capabilities.js", () => {
  const verify = (input: { provider?: string; effort?: unknown; cwd?: string }) => {
    const { provider, effort } = input;
    effortContexts(input);
    if (effort === "ultra" && input.cwd !== "/trusted-project") throw new Error("global base-model does not support ultra");
    if (effort && provider === "claude-code") throw new Error("Reasoning effort is not supported for claude-code");
  };
  return {
    assertReasoningEffort: async (input: { provider?: string; effort?: unknown; cwd?: string }) => {
      effortChecks("explicit");
      if (input.effort && probeUnknown.value) throw new Error(`Reasoning effort "${String(input.effort)}" is not supported for codex/unknown`);
      verify(input);
    },
    assertStoredReasoningEffort: async (input: { provider?: string; effort?: unknown; cwd?: string }) => {
      effortChecks("stored");
      if (probeUnknown.value) return; // cannot verify: the stored value goes through
      verify(input);
    },
  };
});

let parentChat: any;

vi.mock("../utils/chat-lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/chat-lookup.js")>()),
  findChat: () => parentChat,
}));
vi.mock("../services/chat-file-service.js", () => ({
  chatFileService: {
    // walkToRootId validates the parent's stored root before stamping the
    // fork. Return the parent itself and, when its fixture names one, a
    // minimal existing ancestor.
    getChat: (id: string) => {
      if (!parentChat) return null;
      if (id === parentChat.id || id === parentChat.session_id) return parentChat;
      const meta = JSON.parse(parentChat.metadata || "{}");
      if (id === meta.parentChatId || id === meta.forkedFrom || id === meta.rootChatId) {
        return { ...parentChat, id, session_id: id, metadata: "{}" };
      }
      return null;
    },
    // Echoes the composed metadata back so the test can assert on it, plus the
    // top-level workspaceId argument (which is a Chat field, not metadata).
    createChat: (folder: string, sessionId: string, metadata: string, workspaceId?: string) => ({
      id: "fork-chat",
      folder,
      session_id: sessionId,
      metadata,
      ...(workspaceId && { workspaceId }),
    }),
  },
}));
/** Calls recorded by the stub providers, so tests can assert which path ran. */
const calls: { forkSession: unknown[][]; seedSession: unknown[][] } = { forkSession: [], seedSession: [] };

/** History the source provider hands back to the handoff projection. */
let sourceMessages: unknown[] = [
  { role: "user", type: "text", content: "carried question", timestamp: "2026-01-01T00:00:00Z" },
  { role: "assistant", type: "text", content: "carried answer", timestamp: "2026-01-01T00:00:00Z" },
];

vi.mock("../agents/factory.js", () => ({
  getSessionProviders: () => [
    {
      kind: "claude-code",
      forkSession: (...args: unknown[]) => {
        calls.forkSession.push(args);
        return { logPath: "/tmp/fork.jsonl" };
      },
      seedSession: (...args: unknown[]) => {
        calls.seedSession.push(args);
        return { logPath: "/tmp/seed.jsonl" };
      },
      parseSessionMessages: () => sourceMessages,
      getSessionPreview: () => "preview",
    },
    {
      kind: "codex",
      // No forkSession — Codex has no native fork, which is exactly why a
      // codex→codex fork must fall through to the seed path.
      seedSession: (...args: unknown[]) => {
        calls.seedSession.push(args);
        return { logPath: "/tmp/seed-codex.jsonl" };
      },
      parseSessionMessages: () => sourceMessages,
      getSessionPreview: () => "preview",
    },
    {
      // pi implements seedSession AND forkSession for real —
      // `agents/handoff.roundtrip.test.ts` drives the actual provider. Here it
      // is a stub like the rest, so these cases assert the ROUTE offers it
      // rather than re-proving the provider works.
      kind: "pi",
      forkSession: (...args: unknown[]) => {
        calls.forkSession.push(args);
        return { logPath: "/tmp/fork-pi.jsonl" };
      },
      seedSession: (...args: unknown[]) => {
        calls.seedSession.push(args);
        return { logPath: "/tmp/seed-pi.jsonl" };
      },
      parseSessionMessages: () => sourceMessages,
      getSessionPreview: () => "preview",
    },
    {
      // The ACP harness is retired and its session provider is gone from the
      // real registry. Stubbed here WITH a seedSession anyway, on purpose: it
      // makes the rejection below prove the ROUTE refuses "acp" as a target on
      // the routable allowlist alone, even if something registered a provider
      // under the retired kind.
      kind: "acp",
      seedSession: (...args: unknown[]) => {
        calls.seedSession.push(args);
        return { logPath: "/tmp/seed-acp.jsonl" };
      },
      parseSessionMessages: () => sourceMessages,
      getSessionPreview: () => "preview",
    },
  ],
}));
vi.mock("../services/claude.js", () => ({ hasPendingRequest: () => false }));
vi.mock("../services/session-registry.js", () => ({ sessionRegistry: { notifyMetadata: () => {} } }));

// The fork resolves the source's API profile from the stored settings: a throwaway data dir, never the host's.
process.env.CALLBOARD_DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-fork-test-"));
const { chatsRouter } = await import("./chats.js");
const { createApiProfile } = await import("../services/api-profiles.js");

const forkHandler = (chatsRouter as any).stack.find((layer: any) => layer.route?.path === "/:id/fork" && layer.route.methods.post).route.stack[0].handle as (
  req: Request,
  res: Response,
) => void;

/** Invoke POST /:id/fork and resolve with the status code, the fork's parsed metadata, and the raw record. */
function fork(body: Record<string, unknown> = {}): Promise<{ code: number; meta: any; chat: any }> {
  calls.forkSession = [];
  calls.seedSession = [];
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ code: this.statusCode, meta: payload.metadata ? JSON.parse(payload.metadata) : payload, chat: payload });
        return this;
      },
    };
    forkHandler({ params: { id: "parent-chat" }, body: { timestamp: "2026-01-01T00:00:00Z", ...body } } as unknown as Request, res as unknown as Response);
  });
}

/**
 * Build a parent chat whose metadata is `meta` merged over the defaults.
 * `fields` sets top-level Chat columns (e.g. workspaceId, which is not metadata).
 */
function setParent(meta: Record<string, unknown>, fields: Record<string, unknown> = {}) {
  parentChat = {
    id: "parent-chat",
    folder: "/repo",
    session_id: "session-1",
    session_log_path: "/tmp/parent.jsonl",
    metadata: JSON.stringify({ session_ids: ["session-1"], title: "Parent", ...meta }),
    ...fields,
  };
}

describe("POST /api/chats/:id/fork metadata", () => {
  it("links the fork into the parent's tree — which is the card membership", async () => {
    // Cards are lineage: the fork becomes a member of the root's card through
    // parentChatId/rootChatId, with no membership pointer of its own. A stale
    // legacy `cardId` on the parent must NOT be copied — it is inert data.
    setParent({ cardId: "card-42" });
    const res = await fork();
    expect(res.code).toBe(201);
    expect(res.meta.parentChatId).toBe("parent-chat");
    expect(res.meta.rootChatId).toBe("parent-chat");
    expect(res.meta.chatRole).toBe("fork");
    expect(res.meta).not.toHaveProperty("cardId");
  });

  it("carries the grandparent's stamped root onto a fork of a child", async () => {
    setParent({ parentChatId: "grandparent", rootChatId: "grandparent" });
    const res = await fork();
    expect(res.meta.parentChatId).toBe("parent-chat");
    expect(res.meta.rootChatId).toBe("grandparent");
  });

  it("carries the parent's workspace onto the fork", async () => {
    // The fork runs in the parent's folder, so it belongs to the parent's
    // workspace. Without the linkage it would be absent from the set Phase 2's
    // archive cascade interrupts, and would keep running in a directory being
    // removed underneath it. workspaceId is a top-level Chat field, so it is
    // NOT in the metadata blob the rest of this suite asserts on.
    setParent({}, { workspaceId: "ws-abc123" });
    const res = await fork();
    expect(res.code).toBe(201);
    expect(res.chat.workspaceId).toBe("ws-abc123");
    expect(res.meta).not.toHaveProperty("workspaceId");
  });

  it("carries the workspace across a harness handoff too", async () => {
    // The directory does not change on a handoff — only the engine does.
    setParent({}, { workspaceId: "ws-abc123" });
    const res = await fork({ provider: "codex" });
    expect(res.code).toBe(201);
    expect(res.chat.workspaceId).toBe("ws-abc123");
  });

  it("a same-engine fork keeps the source's API profile", async () => {
    const hipaa = createApiProfile("claude-code", { name: "Fork HIPAA" });
    setParent({ apiProfileId: hipaa.id });
    const res = await fork();
    expect(res.code).toBe(201);
    expect(res.meta.apiProfileId).toBe(hipaa.id);
  });

  it("keeps the source's contentOrigin on a same-engine fork and on a fork onto another engine", async () => {
    const origin = { provider: "claude-code", id: "prof_origin" };
    setParent({ contentOrigin: origin });
    expect((await fork()).meta.contentOrigin).toEqual(origin);
    expect((await fork({ provider: "codex", apiProfile: "default" })).meta.contentOrigin).toEqual(origin);
  });

  it("stamps the fork point so the original thread can mark it", async () => {
    setParent({});
    const same = await fork({ timestamp: "2026-02-03T04:05:06.000Z" });
    expect(same.meta.forkedAt).toBe("2026-02-03T04:05:06.000Z");
    // A handoff branches off a message too, and is marked the same way.
    const handoff = await fork({ timestamp: "2026-02-03T04:05:06.000Z", provider: "codex" });
    expect(handoff.meta.chatRole).toBe("engine-switch");
    expect(handoff.meta.forkedAt).toBe("2026-02-03T04:05:06.000Z");
  });

  it("omits workspaceId when the parent has none", async () => {
    setParent({});
    const res = await fork();
    expect(res.chat).not.toHaveProperty("workspaceId");
  });
});

describe("POST /api/chats/:id/fork cross-harness handoff", () => {
  it("copies the native session log when no target harness is given", async () => {
    setParent({});
    const res = await fork();
    expect(res.code).toBe(201);
    // Same-harness forks keep the high-fidelity path — real tool_use blocks,
    // reasoning and ids survive, which the flattened seed path drops.
    expect(calls.forkSession).toHaveLength(1);
    expect(calls.seedSession).toHaveLength(0);
    expect(res.meta.chatRole).toBe("fork");
    expect(res.meta).not.toHaveProperty("provider");
  });

  it("seeds the target harness and pins it on the fork", async () => {
    setParent({});
    const res = await fork({ provider: "codex" });
    expect(res.code).toBe(201);
    expect(calls.forkSession).toHaveLength(0);
    expect(calls.seedSession).toHaveLength(1);
    expect(res.meta.provider).toBe("codex");
    expect(res.meta.chatRole).toBe("engine-switch");
    expect(res.meta.title).toBe("→ Codex: Parent");
  });

  it("passes the preamble plus carried history to the target's writer", async () => {
    setParent({});
    await fork({ provider: "codex" });
    const [turns, opts] = calls.seedSession[0] as [any[], any];
    expect(turns[0].text).toContain("conversation_handoff");
    expect(turns.map((t) => t.text)).toContain("carried question");
    expect(opts.folder).toBe("/repo");
  });

  it("omits the provider key when handing back to claude-code", async () => {
    // sendMessage treats absent provider as claude-code; writing it explicitly
    // would be redundant metadata that every later read has to normalize.
    setParent({ provider: "codex" });
    const res = await fork({ provider: "claude-code" });
    expect(res.code).toBe(201);
    expect(res.meta).not.toHaveProperty("provider");
    expect(res.meta.chatRole).toBe("engine-switch");
  });

  it("falls back to seeding when the source harness has no native fork", async () => {
    setParent({ provider: "codex" });
    const res = await fork();
    expect(res.code).toBe(201);
    expect(calls.seedSession).toHaveLength(1);
    // Not a harness switch — the chat stays on codex and keeps the fork role.
    expect(res.meta.provider).toBe("codex");
    expect(res.meta.chatRole).toBe("fork");
  });

  it("from a chat on a named API profile, refuses a handoff that names no profile for the target", async () => {
    setParent({ apiProfileId: "prof_hipaa" });
    const refused = await fork({ provider: "codex" });
    expect(refused.code).toBe(400);
    expect(refused.meta.code).toBe("api_profile_handoff_refused");
    expect(refused.meta.error).toMatch(/Pass `apiProfile`/);
    expect(calls.seedSession).toEqual([]);
    // Naming one is a choice: the fork goes ahead on it.
    const chosen = await fork({ provider: "codex", apiProfile: "default" });
    expect(chosen.code).toBe(201);
    expect(chosen.meta.provider).toBe("codex");
    expect(chosen.meta.apiProfileId).toBeUndefined();
  });

  it("expectedApiProfile: a stale tab's fork, handoff or aside is refused before anything is written; a match forks", async () => {
    setParent({ apiProfileId: "prof_new" });
    for (const body of [
      { expectedApiProfile: "prof_old" },
      { expectedApiProfile: "default", provider: "codex", apiProfile: "default" },
      { expectedApiProfile: "prof_old", kind: "aside", forkAtLatest: true, prompt: "q", timestamp: undefined },
    ]) {
      const res = await fork(body);
      expect(res.code).toBe(409);
      expect(res.meta).toMatchObject({ code: "api_profile_changed", currentApiProfile: "prof_new" });
      expect(calls.forkSession).toEqual([]);
      expect(calls.seedSession).toEqual([]);
    }
    expect((await fork({ expectedApiProfile: "prof_x/../y" })).code).toBe(400);
    // A switch landing while the route awaits its effort check is caught by the re-check after it.
    setParent({});
    effortChecks.mockImplementationOnce(() => setParent({ apiProfileId: "prof_switched" }));
    const raced = await fork({ expectedApiProfile: "default" });
    expect(raced.code).toBe(409);
    expect(raced.meta).toMatchObject({ code: "api_profile_changed", currentApiProfile: "prof_switched" });
    expect(calls.forkSession).toEqual([]);
    // Omitted, or matching: forks as before.
    setParent({});
    expect((await fork({ expectedApiProfile: "default" })).code).toBe(201);
    expect((await fork({})).code).toBe(201);
  });

  it("rejects an unknown target harness", async () => {
    setParent({});
    const res = await fork({ provider: "gpt-at-home" });
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain("Unknown target provider");
  });

  it("refuses acp as a target — the harness (OpenCode) was removed", async () => {
    // Not routable any more, so the request never gets as far as looking for a
    // provider — even the stubbed one above, which could seed. Nothing is written.
    setParent({});
    const res = await fork({ provider: "acp" });
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain('Unknown target provider "acp"');
    expect(calls.seedSession).toHaveLength(0);
  });

  it("refuses openrouter as a target — the harness was removed", async () => {
    // Not a "can't be seeded" rejection: `"openrouter"` left
    // ROUTABLE_PROVIDER_KINDS, so the request never gets as far as looking for a
    // provider. Nothing is written either way.
    setParent({});
    const res = await fork({ provider: "openrouter" });
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain('Unknown target provider "openrouter"');
    expect(calls.seedSession).toHaveLength(0);
  });

  it("refuses a chat stamped with the removed openrouter harness as a SOURCE", async () => {
    // ~426 chat records still name it. Without the by-name refusal the internal
    // guard would drop them to "claude-code" and the fork would go looking for a
    // Claude session log that was never written. A named 400 says what happened.
    setParent({ provider: "openrouter" });
    const res = await fork();
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain("OpenRouter");
    expect(res.meta.error).toContain("removed");
    expect(calls.seedSession).toHaveLength(0);
  });

  it("refuses cline as a target — the harness was removed", async () => {
    setParent({});
    const res = await fork({ provider: "cline" });
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain('Unknown target provider "cline"');
    expect(calls.seedSession).toHaveLength(0);
  });

  it("refuses a chat stamped with the removed cline harness as a SOURCE, by name", async () => {
    setParent({ provider: "cline" });
    const res = await fork();
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain("This chat ran on Cline, which has been removed");
    expect(calls.forkSession).toHaveLength(0);
    expect(calls.seedSession).toHaveLength(0);
  });

  it("refuses a chat stamped with the removed acp harness as a SOURCE, by name", async () => {
    setParent({ provider: "acp", acpProviderId: "opencode" });
    const res = await fork();
    expect(res.code).toBe(400);
    expect(res.meta.error).toContain("This chat ran on OpenCode, which has been removed");
    expect(calls.forkSession).toHaveLength(0);
    expect(calls.seedSession).toHaveLength(0);
  });

  it("rejects a handoff when there is no history to carry", async () => {
    setParent({});
    const previous = sourceMessages;
    sourceMessages = [{ role: "assistant", type: "thinking", content: "dropped", timestamp: "2026-01-01T00:00:00Z" }];
    const res = await fork({ provider: "codex" });
    sourceMessages = previous;
    expect(res.code).toBe(400);
    expect(calls.seedSession).toHaveLength(0);
  });
});

describe("POST /api/chats/:id/fork model and effort", () => {
  it("does not carry the source harness's model across a switch", async () => {
    // Model ids are per-harness: "claude-opus-5" is meaningless to Codex, and
    // an effort scale doesn't transfer either.
    setParent({ model: "claude-opus-5", effort: "high" });
    const res = await fork({ provider: "codex" });
    expect(res.meta).not.toHaveProperty("model");
    expect(res.meta).not.toHaveProperty("effort");
  });

  it("accepts a model and effort for the new harness", async () => {
    // Codex honors metadata.model too (its config block prefers the per-chat
    // override over the global codexModel default), so it must not be dropped.
    setParent({});
    const res = await fork({ provider: "codex", model: "gpt-5.6", effort: "high" });
    expect(res.meta.effort).toBe("high");
    expect(res.meta.model).toBe("gpt-5.6");
  });

  it("rejects effort when the target harness has no reasoning control", async () => {
    setParent({});
    const res = await fork({ provider: "claude-code", model: "opus", effort: "high" });
    expect(res.code).toBe(400);
    expect(calls.seedSession).toEqual([]);
    expect(calls.forkSession).toEqual([]);
  });

  it("keeps model and effort on a same-harness fork", async () => {
    setParent({ model: "claude-opus-5" });
    const res = await fork();
    expect(res.meta.model).toBe("claude-opus-5");
  });

  it("never carries model routing onto a fork — the feature is gone with its harness", async () => {
    setParent({ provider: "codex", modelRouting: true, modelRoutingRankId: "rank-1" });
    const res = await fork({ provider: "claude-code" });
    expect(res.meta).not.toHaveProperty("modelRouting");
    expect(res.meta).not.toHaveProperty("modelRoutingRankId");
  });
});

/**
 * The target Phase 5 admitted (alongside the since-retired Cline).
 *
 * The provider implements `seedSession` and `forkSession`, and round-trips
 * a real handoff (`agents/handoff.roundtrip.test.ts` drives the actual files).
 * What was missing was the *offer*: `ForkProvider` never named it, so the
 * capability existed and the UI refused it. These cases pin the route half.
 */
describe("POST /api/chats/:id/fork — pi is a handoff target", () => {
  it.each([["pi", "pi"]])("hands a claude-code chat off to %s", async (kind, label) => {
    setParent({});
    const res = await fork({ provider: kind });
    expect(res.code).toBe(201);
    expect(calls.seedSession).toHaveLength(1);
    expect(res.meta.provider).toBe(kind);
    expect(res.meta.chatRole).toBe("engine-switch");
    expect(res.meta.title).toBe(`→ ${label}: Parent`);
  });

  it.each(["pi"])("takes the high-fidelity native path for a same-harness %s fork", async (kind) => {
    setParent({ provider: kind });
    const res = await fork();
    expect(res.code).toBe(201);
    // It has a native fork, so it should not fall through to the flattened
    // seed path the way Codex does.
    expect(calls.forkSession).toHaveLength(1);
    expect(calls.seedSession).toHaveLength(0);
    expect(res.meta.chatRole).toBe("fork");
  });

  it.each(["pi"])("hands a %s chat back out to another harness", async (kind) => {
    setParent({ provider: kind });
    const res = await fork({ provider: "codex" });
    expect(res.code).toBe(201);
    expect(calls.seedSession).toHaveLength(1);
    expect(res.meta.provider).toBe("codex");
  });

  it.each(["pi"])("passes the preamble and carried history to %s's writer", async (kind) => {
    setParent({});
    await fork({ provider: kind });
    const [turns] = calls.seedSession[0] as [Array<{ text: string }>, unknown];
    expect(turns[0].text).toContain("conversation_handoff");
    expect(turns.map((t) => t.text)).toContain("carried question");
  });
});

it("fork validates inherited ultra against its trusted project, not the global model", async () => {
  setParent({ provider: "codex", effort: "ultra" }, { folder: "/trusted-project" });
  const result = await fork();
  expect(result.code).toBe(201);
  expect(effortContexts).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "codex", effort: "ultra", cwd: "/trusted-project" }));
  expect(result.meta.effort).toBe("ultra");
});

describe("fork effort checks: explicit selections fail closed, inherited values resume", () => {
  afterEach(() => {
    probeUnknown.value = false;
  });
  it("forks a chat whose inherited effort the probe cannot verify, as resume would", async () => {
    probeUnknown.value = true;
    setParent({ provider: "codex", effort: "high" });
    const result = await fork();
    expect(result.code).toBe(201);
    expect(result.meta.effort).toBe("high");
    expect(effortChecks).toHaveBeenLastCalledWith("stored");
  });
  it("still refuses an effort named in the request when it cannot be verified", async () => {
    probeUnknown.value = true;
    setParent({ provider: "codex", effort: "high" });
    const result = await fork({ effort: "xhigh" });
    expect(result.code).toBe(400);
    expect(effortChecks).toHaveBeenLastCalledWith("explicit");
    expect(calls.forkSession).toEqual([]);
  });
  it("treats clearing the effort as an explicit selection", async () => {
    setParent({ provider: "codex", effort: "ultra" });
    const result = await fork({ effort: "" });
    expect(result.code).toBe(201);
    expect(result.meta.effort).toBeUndefined();
    expect(effortChecks).toHaveBeenLastCalledWith("explicit");
  });
});
