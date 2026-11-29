/**
 * Once a chat has a record, every permission read is of that record, live —
 * and when it cannot be read, the session fails closed instead of falling back
 * to its creation-time or session-start policy (which may be allow-all).
 *
 * Driven through the real `sendMessage` for each engine, with a recording
 * provider. Each case starts a chat allow-all (so a fallback to the start
 * value would be visible as "allow"), then changes or damages its record and
 * makes the next decision through what the session was really built with:
 *
 * - the Callboard tool guard every engine's tool servers carry
 *   (`guardSpecByPolicy`, the handler-side check — on Codex the only one);
 * - Claude Code's `canUseTool`, which also says why in its deny;
 * - pi's live getter and its failure note (both passes read them).
 *
 * The runs are `triggered`, i.e. unattended: failing closed denies.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentProvider, AgentQuery, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { ToolCallResult, ToolServerSpec } from "../agents/ports/tools.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-perm-failclosed-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = mkdtempSync(join(tmpdir(), "callboard-perm-failclosed-work-"));

vi.mock("./quick-completion.js", () => ({
  generateChatTitle: async () => null,
  generateBranchName: async () => null,
  quickCompletion: async () => ({ text: "" }),
}));
vi.mock("./codex-execution-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codex-execution-route.js")>()),
  resolveCodexExecutionRoute: async () => ({ route: "codex", injectedOpenRouter: false, mcpServerNames: [] }),
}));
vi.mock("./claude-binary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./claude-binary.js")>()),
  getClaudeCodeExecutablePath: async () => undefined,
}));
vi.mock("./reasoning-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reasoning-capabilities.js")>()),
  assertStoredReasoningEffort: async () => undefined,
}));
// Session-log discovery stands in for a session's logs on disk: a chat named
// here "still has logs", so a resume without a readable record would adopt it.
const discovered = new Map<string, Record<string, unknown>>();
vi.mock("../utils/chat-lookup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/chat-lookup.js")>();
  return { ...actual, findChat: ((id: string, ...rest: unknown[]) => discovered.get(id) ?? (actual.findChat as any)(id, ...rest)) as typeof actual.findChat };
});
vi.mock("./proxy-singleton.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy-singleton.js")>()),
  ensureCallerEnrolled: async () => true,
  fetchProxyRoutes: async () => ({ routes: [], configured: false, stale: false }),
}));

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { chatFileService } = await import("./chat-file-service.js");

afterEach(() => {
  setAgentProviderForTesting(null);
  // Each case damages only its own record: remove what it left unreadable, so
  // no case passes (or fails) because of another's corrupt file.
  for (const f of readdirSync(join(dataDir, "chats"))) {
    try {
      JSON.parse(readFileSync(join(dataDir, "chats", f), "utf8"));
    } catch {
      rmSync(join(dataDir, "chats", f), { force: true });
    }
  }
});
afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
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

type Kind = "claude-code" | "codex" | "pi";

interface Session {
  chatId: string;
  /** The session id this turn's engine reported — the record's filename after it. */
  sessionId: string;
  request: AgentQueryRequest & { options: Record<string, any> };
  specs: ToolServerSpec[];
}

let counter = 0;

/** One turn on `kind`; `beforeSession` runs inside the run, before the session id arrives. */
async function turn(kind: Kind, sendOpts: Record<string, unknown>, beforeSession?: () => void): Promise<Session> {
  const sessionId = `sess-${kind}-${++counter}`;
  const requests: Session["request"][] = [];
  const specs: ToolServerSpec[] = [];
  const provider: AgentProvider = {
    kind: "mock",
    query(req): AgentQuery {
      requests.push(req as Session["request"]);
      let ended = false;
      const waiter: { wake: (() => void) | null } = { wake: null };
      const nudge = () => {
        const w = waiter.wake;
        waiter.wake = null;
        w?.();
      };
      void (async () => {
        if (typeof req.prompt !== "string") for await (const _m of req.prompt as AsyncIterable<unknown>) void _m;
        ended = true;
        nudge();
      })();
      let started = false;
      return {
        async *[Symbol.asyncIterator]() {
          if (!started) {
            started = true;
            beforeSession?.();
            yield { type: "session_started", sessionId } as AgentEvent;
            yield { type: "result", status: "success" } as AgentEvent;
          }
          for (;;) {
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
      specs.push(spec);
      return { mock: true };
    },
  };
  setAgentProviderForTesting(provider, kind);
  const base = sendOpts.chatId ? {} : { folder: workDir, provider: kind === "claude-code" ? undefined : kind, defaultPermissions: ALLOW_ALL };
  const emitter = await sendMessage({ prompt: "hello", triggered: true, ...base, ...sendOpts } as never);
  let chatId = (sendOpts.chatId as string) ?? "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("session did not finish within 15s")), 15_000);
    emitter.on("event", (e: StreamEvent) => {
      if (e.type === "chat_created" && e.chatId) chatId = e.chatId;
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  expect(requests.length).toBeGreaterThanOrEqual(1);
  return { chatId, sessionId, request: requests[0], specs };
}

const recordPath = (chatId: string) => join(dataDir, "chats", `${chatId}.json`);

function setStoredPermissions(chatId: string, value: unknown): void {
  const chat = chatFileService.getChat(chatId)!;
  const meta = JSON.parse(chat.metadata || "{}");
  meta.defaultPermissions = value;
  writeFileSync(recordPath(chatId), JSON.stringify({ ...chat, metadata: JSON.stringify(meta) }));
}

/** A fileRead-gated Callboard tool, through the guard the session built. */
async function probeGuard(session: Session): Promise<"ran" | "refused"> {
  const spec = session.specs.find((s) => s.name === "callboard-tools");
  const tool = spec?.tools.find((t) => t.name === "list_jobs");
  if (!tool) throw new Error("callboard-tools list_jobs was not built");
  const result = (await tool.handler({} as never)) as ToolCallResult;
  const text = result.content.map((c) => ("text" in c ? c.text : "")).join("");
  return text.includes('"error":"permission_policy"') ? "refused" : "ran";
}

/** Each engine's own live view of the policy. */
async function engineView(kind: Kind, session: Session): Promise<{ denied: boolean; note?: string }> {
  const options = session.request.options;
  if (kind === "claude-code") {
    const result = await options.canUseTool("Bash", { command: "true" }, { signal: new AbortController().signal });
    return { denied: result.behavior === "deny", note: result.behavior === "deny" ? result.message : undefined };
  }
  if (kind === "pi") {
    const perms = options.pi.getPermissions() as DefaultPermissions | null;
    return { denied: perms?.codeExecution === "deny", note: options.pi.getPermissionFailure?.() };
  }
  // Codex: no per-call harness gate; its getter is the guard's.
  return { denied: (await probeGuard(session)) === "refused" };
}

describe.each<Kind>(["claude-code", "codex", "pi"])("%s", (kind) => {
  it("keeps a readable record's policy (positive control)", async () => {
    const session = await turn(kind, {});
    expect(await probeGuard(session)).toBe("ran");
    expect((await engineView(kind, session)).denied).toBe(false);
    if (kind === "codex") expect(session.request.options.codex.permissions.codeExecution).toBe("allow");
  });

  it("applies a change made during the run to the next call", async () => {
    const session = await turn(kind, {});
    expect(await probeGuard(session)).toBe("ran");
    setStoredPermissions(session.chatId, { ...ALLOW_ALL, fileRead: "deny", codeExecution: "deny" });
    expect(await probeGuard(session)).toBe("refused");
    expect((await engineView(kind, session)).denied).toBe(true);
    // ...and back: the read is live both ways.
    setStoredPermissions(session.chatId, ALLOW_ALL);
    expect(await probeGuard(session)).toBe("ran");
  });

  it("fails closed when the record stops parsing — never back to allow-all", async () => {
    const session = await turn(kind, {});
    writeFileSync(recordPath(session.chatId), "{ not json");
    expect(await probeGuard(session)).toBe("refused");
    const view = await engineView(kind, session);
    expect(view.denied).toBe(true);
    if (kind !== "codex") expect(view.note).toMatch(/stored permissions could not be read/);
  });

  it("fails closed when the metadata does not parse", async () => {
    const session = await turn(kind, {});
    const chat = JSON.parse(readFileSync(recordPath(session.chatId), "utf8"));
    writeFileSync(recordPath(session.chatId), JSON.stringify({ ...chat, metadata: "{ not json" }));
    expect(await probeGuard(session)).toBe("refused");
    expect((await engineView(kind, session)).denied).toBe(true);
  });

  it("fails closed when defaultPermissions is not an object", async () => {
    const session = await turn(kind, {});
    setStoredPermissions(session.chatId, "allow");
    expect(await probeGuard(session)).toBe("refused");
    expect((await engineView(kind, session)).denied).toBe(true);
  });

  it("refuses to resume a corrupt record, and leaves it in place", async () => {
    const first = await turn(kind, {});
    writeFileSync(recordPath(first.chatId), "{ not json");
    await expect(turn(kind, { chatId: first.chatId })).rejects.toThrow(/could not be read/);
    expect(readFileSync(recordPath(first.chatId), "utf8")).toBe("{ not json");
  });

  it("does not rewrite a record that breaks mid-run from the session-start snapshot", async () => {
    const first = await turn(kind, {});
    const resumed = await turn(kind, { chatId: first.chatId }, () => writeFileSync(recordPath(first.chatId), "{ not json"));
    expect(readFileSync(recordPath(first.chatId), "utf8")).toBe("{ not json");
    expect(await probeGuard(resumed)).toBe("refused");
  });
});

describe("attended runs", () => {
  it("fail closed to ask, not deny, and say why (pi's getter, which both its passes read)", async () => {
    const pi = await turn("pi", { triggered: false });
    writeFileSync(recordPath(pi.chatId), "{ not json");
    const perms = pi.request.options.pi.getPermissions() as DefaultPermissions;
    expect(perms).toMatchObject({ fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask", computerControl: "deny" });
    expect(pi.request.options.pi.getPermissionFailure()).toMatch(/asked about/);
  });
});

/**
 * A chat whose session id changed after creation is filed under the later
 * session id but keeps its original id. Every path that could create a record
 * for it must find it by id across all files — and, when a file that might be
 * it cannot be read, refuse rather than write a second record.
 */
describe.each<Kind>(["claude-code", "codex", "pi"])("%s: a record refiled under a later session id", (kind) => {
  const recordsWithId = (id: string) =>
    readdirSync(join(dataDir, "chats"))
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        try {
          return JSON.parse(readFileSync(join(dataDir, "chats", f), "utf8")).id === id ? [f] : [];
        } catch {
          return [];
        }
      });

  it("resumes normally, keeping its id and policy (positive control)", async () => {
    const first = await turn(kind, {});
    const second = await turn(kind, { chatId: first.chatId });
    expect(recordsWithId(first.chatId)).toEqual([`${second.sessionId}.json`]);
    const third = await turn(kind, { chatId: first.chatId });
    expect(recordsWithId(first.chatId)).toEqual([`${third.sessionId}.json`]);
    expect(await probeGuard(third)).toBe("ran");
  });

  it("refuses to resume when the refiled file is corrupt, writing no second record — and a repair leaves exactly one", async () => {
    const first = await turn(kind, {});
    const second = await turn(kind, { chatId: first.chatId });
    const refiled = recordPath(second.sessionId);
    const good = readFileSync(refiled, "utf8");
    writeFileSync(refiled, "{ not json");
    // Its original session's logs are still discoverable.
    discovered.set(first.chatId, { id: first.chatId, folder: workDir, session_id: first.chatId, metadata: "{}", _from_filesystem: true });
    try {
      await expect(turn(kind, { chatId: first.chatId })).rejects.toThrow(/could not be read/);
      expect(readFileSync(refiled, "utf8")).toBe("{ not json");
      expect(recordsWithId(first.chatId)).toEqual([]);

      writeFileSync(refiled, good);
      expect(recordsWithId(first.chatId)).toEqual([`${second.sessionId}.json`]);
      const resumed = await turn(kind, { chatId: first.chatId });
      expect(recordsWithId(first.chatId)).toHaveLength(1);
      expect(await probeGuard(resumed)).toBe("ran");
    } finally {
      discovered.delete(first.chatId);
    }
  });

  it("does not recreate a record deleted mid-run", async () => {
    const first = await turn(kind, {});
    const resumed = await turn(kind, { chatId: first.chatId }, () => rmSync(recordPath(first.chatId)));
    expect(recordsWithId(first.chatId)).toEqual([]);
    expect(await probeGuard(resumed)).toBe("refused");
  });
});
