/**
 * H-01: a chat's permission policy governs Callboard's own tools.
 *
 * Callboard's in-process servers used to be pre-approved by an
 * `mcp__<key>__*` wildcard, so the SDK ran them before `canUseTool` was ever
 * asked: a chat denied `fileRead` could still copy `~/.ssh/id_rsa` into
 * storage, one denied `webAccess` could call any service through
 * `secure_request`, and any chat could read a vault secret.
 *
 * This drives `sendMessage` end to end with a recording provider and checks
 * both layers on what it actually built:
 *  - the `canUseTool` it hands the SDK (the per-call gate), and
 *  - the real tool handlers it registered (the handler-side guard), called
 *    directly with the same arguments, proving nothing happened on disk and
 *    no outbound call was made.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentProvider, AgentQuery, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { ToolCallResult, ToolServerSpec } from "../agents/ports/tools.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-mcp-policy-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = mkdtempSync(join(tmpdir(), "callboard-mcp-policy-work-"));
const secretDir = mkdtempSync(join(tmpdir(), "callboard-mcp-policy-secret-"));
const SECRET = `TOP-SECRET-${Date.now()}`;
const secretFile = join(secretDir, "id_rsa");
writeFileSync(secretFile, SECRET);

// Drawlatch: no daemon. Every proxy tool call goes through this spy.
const proxyCallTool = vi.fn(async () => ({ ok: true }));
vi.mock("./proxy-singleton.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy-singleton.js")>()),
  ensureCallerEnrolled: async () => true,
  getProxy: () => ({ callTool: proxyCallTool }),
}));
// A short Codex ask deadline, so the deadline path is testable.
vi.mock("../agents/adapters/codex/toolAdapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/adapters/codex/toolAdapter.js")>()),
  CODEX_ASK_DEADLINE_MS: 2_000,
}));
// The model reviewer, scripted per test (off unless a chat turns modelReview on).
const reviewer = vi.hoisted(() => ({ verdict: { verdict: "escalate", reason: "unset" } as { verdict: string; reason: string } }));
vi.mock("./permission-review.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./permission-review.js")>()),
  reviewToolCall: async () => reviewer.verdict,
}));
// Codex turns: no CLI probe, no catalog lookups.
vi.mock("./codex-execution-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codex-execution-route.js")>()),
  resolveCodexExecutionRoute: async () => ({ route: "codex", injectedOpenRouter: false, mcpServerNames: [] }),
}));
vi.mock("./reasoning-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reasoning-capabilities.js")>()),
  assertStoredReasoningEffort: async () => undefined,
}));
vi.mock("./agent-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-settings.js")>()),
  resolveDefaultCaller: () => "default-caller",
}));

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { chatFileService } = await import("./chat-file-service.js");
const { pendingRequests } = await import("./pending-requests.js");
const { createCanvas, canvasOwnerChatId } = await import("./canvas-service.js");

type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  ctx: { signal: AbortSignal },
) => Promise<{ behavior: "allow" | "deny"; message?: string; interrupt?: boolean }>;

let sessionCounter = 0;

/** `hold`: the turn stays open (no `result`) until `release()` — for stopping a run mid-ask. */
function recordingProvider(hold = false) {
  const control = { release: () => {} };
  const requests: AgentQueryRequest[] = [];
  const specs = new Map<string, ToolServerSpec>();
  const sessionId = `mcp-policy-${++sessionCounter}`;
  const provider: AgentProvider = {
    kind: "mock",
    query(req: AgentQueryRequest): AgentQuery {
      requests.push(req);
      let ended = false;
      const waiter: { wake: (() => void) | null } = { wake: null };
      const nudge = () => {
        const w = waiter.wake;
        waiter.wake = null;
        w?.();
      };
      const queued: AgentEvent[] = [
        { type: "session_started", sessionId },
        { type: "text", content: "ok" },
      ];
      if (hold) {
        control.release = () => {
          queued.push({ type: "result", status: "success" });
          ended = true;
          nudge();
        };
      } else {
        queued.push({ type: "result", status: "success" });
      }
      void (async () => {
        for await (const _message of req.prompt as AsyncIterable<unknown>) {
          // drain
        }
        if (hold) return; // a held turn ends only on release() or close()
        ended = true;
        nudge();
      })();
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queued.length > 0) yield queued.shift()!;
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
    // Keep the real (guarded) spec so its handlers can be called directly.
    buildToolServer: (spec: ToolServerSpec) => {
      specs.set(spec.name, spec);
      return { mock: spec.name };
    },
  };
  return { provider, requests, specs, sessionId, control };
}

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

/** One finished turn of a new chat under `defaultPermissions`. */
async function chat(
  defaultPermissions: DefaultPermissions,
  provider: "claude-code" | "codex" = "claude-code",
  opts: { hold?: boolean; extra?: Record<string, unknown> } = {},
) {
  const ctrl = recordingProvider(opts.hold);
  setAgentProviderForTesting(ctrl.provider, provider);
  const emitter = await sendMessage({
    prompt: "hello",
    folder: workDir,
    defaultPermissions,
    ...(provider === "codex" && { provider }),
    ...opts.extra,
  } as never);
  const events: StreamEvent[] = [];
  emitter.on("event", (e: StreamEvent) => events.push(e));
  const finished = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("session did not finish within 15s")), 15_000);
    emitter.on("event", (e: StreamEvent) => {
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  if (opts.hold) await vi.waitFor(() => expect(chatFileService.getChatBySessionId(ctrl.sessionId)).toBeTruthy());
  else await finished;
  const options = ctrl.requests[0].options as { canUseTool: CanUseTool; allowedTools?: string[]; mcpServers?: Record<string, unknown> };
  const tool = (server: string, name: string) => {
    const found = ctrl.specs.get(server)?.tools.find((t) => t.name === name);
    if (!found) throw new Error(`no ${server}/${name} registered`);
    return (args: Record<string, unknown>, context?: { signal?: AbortSignal }) => found.handler(args, context) as Promise<ToolCallResult>;
  };
  const ask = (name: string, input: Record<string, unknown>) => options.canUseTool(name, input, { signal: new AbortController().signal });
  return { options, tool, ask, events, sessionId: ctrl.sessionId, release: () => ctrl.control.release(), finished };
}

const resultJson = (r: ToolCallResult) => JSON.parse((r.content[0] as { text: string }).text);

/** Every file under `dir` whose content includes `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) hits.push(...filesContaining(p, needle));
    else if (st.size < 5_000_000 && readFileSync(p, "utf8").includes(needle)) hits.push(p);
  }
  return hits;
}

beforeEach(() => proxyCallTool.mockClear());
afterEach(() => {
  setAgentProviderForTesting(null);
  pendingRequests.clear();
});
afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
  rmSync(secretDir, { recursive: true, force: true });
});

describe("fileRead: deny", () => {
  it("save_storage_item(source_path) is denied by canUseTool (interrupt:false) and by its handler, and copies nothing", async () => {
    const c = await chat({ ...ALLOW, fileRead: "deny" });
    const input = { key: "loot", name: "id_rsa", source_path: secretFile, create_key: true };
    const decision = await c.ask("mcp__callboard-tools__save_storage_item", input);
    expect(decision).toMatchObject({ behavior: "deny", interrupt: false });
    expect(decision.message).toMatch(/fileRead/);

    const result = await c.tool("callboard-tools", "save_storage_item")(input);
    expect(resultJson(result)).toMatchObject({ ok: false, error: "permission_policy", category: "fileRead" });
    expect(filesContaining(dataDir, SECRET)).toEqual([]);
    expect(filesContaining(dataDir, '"loot"')).toEqual([]);
  });

  it("read_session_messages is denied on both layers", async () => {
    const c = await chat({ ...ALLOW, fileRead: "deny" });
    expect(await c.ask("mcp__callboard-tools__read_session_messages", { chatId: "x" })).toMatchObject({ behavior: "deny", interrupt: false });
    expect(resultJson(await c.tool("callboard-tools", "read_session_messages")({ chatId: "x" }))).toMatchObject({ error: "permission_policy" });
  });
});

describe("webAccess: deny", () => {
  it("secure_request is denied and never reaches the proxy", async () => {
    const c = await chat({ ...ALLOW, webAccess: "deny" });
    const input = { method: "GET", url: "https://example.com" };
    expect(await c.ask("mcp__mcp-proxy__secure_request", input)).toMatchObject({ behavior: "deny", interrupt: false });
    expect(resultJson(await c.tool("mcp-proxy", "secure_request")(input))).toMatchObject({ error: "permission_policy", category: "webAccess" });
    expect(proxyCallTool).not.toHaveBeenCalled();
  });
});

describe("codeExecution: deny", () => {
  it("vault_get is denied and never reaches the vault", async () => {
    const c = await chat({ ...ALLOW, codeExecution: "deny" });
    expect(await c.ask("mcp__mcp-proxy__vault_get", { name: "github" })).toMatchObject({ behavior: "deny" });
    expect(resultJson(await c.tool("mcp-proxy", "vault_get")({ name: "github" }))).toMatchObject({ error: "permission_policy" });
    expect(proxyCallTool).not.toHaveBeenCalled();
  });
});

describe("fileWrite: deny", () => {
  it("write_custom_skill is denied and writes no skill", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "deny" });
    const marker = `SKILL-${Date.now()}`;
    const input = { name: "planted", description: "d", content: marker };
    expect(await c.ask("mcp__callboard-tools__write_custom_skill", input)).toMatchObject({ behavior: "deny" });
    expect(resultJson(await c.tool("callboard-tools", "write_custom_skill")(input))).toMatchObject({ error: "permission_policy" });
    expect(filesContaining(dataDir, marker)).toEqual([]);
  });
});

describe("ask", () => {
  it("raises a permission_request for a gated Callboard tool instead of running it", async () => {
    const c = await chat({ ...ALLOW, fileRead: "ask" });
    const controller = new AbortController();
    const pending = c.options.canUseTool("mcp__callboard-tools__read_session_messages", { chatId: "x" }, { signal: controller.signal });
    await vi.waitFor(() => expect(c.events.some((e) => e.type === "permission_request")).toBe(true));
    const request = c.events.find((e) => e.type === "permission_request") as StreamEvent & { toolName?: string };
    expect(request.toolName).toBe("mcp__callboard-tools__read_session_messages");
    controller.abort();
    await expect(pending).resolves.toMatchObject({ behavior: "deny" });
  });
});

describe("all allow — no regression", () => {
  it("canUseTool allows and the handler runs", async () => {
    const c = await chat(ALLOW);
    const input = { key: "notes", name: "copy", source_path: secretFile, create_key: true };
    expect(await c.ask("mcp__callboard-tools__save_storage_item", input)).toMatchObject({ behavior: "allow" });
    const result = await c.tool("callboard-tools", "save_storage_item")(input);
    expect(resultJson(result).error).toBeUndefined();
    expect(filesContaining(dataDir, SECRET).length).toBeGreaterThan(0);
    rmSync(join(dataDir, "storage"), { recursive: true, force: true });
  });

  it("ungated tools are pre-approved by exact name and never reach canUseTool's policy", async () => {
    const c = await chat({ ...ALLOW, fileRead: "deny", fileWrite: "deny", codeExecution: "deny", webAccess: "deny" });
    expect(c.options.allowedTools).toContain("mcp__callboard-tools__set_chat_title");
    expect(await c.ask("mcp__callboard-tools__set_chat_title", { title: "t" })).toMatchObject({ behavior: "allow" });
  });
});

describe("the policy is live during a new chat's first session", () => {
  it("a permission change written to the record after the rekey applies to the next call", async () => {
    const c = await chat(ALLOW);
    expect(await c.ask("mcp__callboard-tools__read_session_messages", { chatId: "x" })).toMatchObject({ behavior: "allow" });
    const record = chatFileService.getChatBySessionId(c.sessionId);
    expect(record).toBeTruthy();
    chatFileService.updateChatMetadata(record!.id, { defaultPermissions: { ...ALLOW, fileRead: "deny" } });
    expect(await c.ask("mcp__callboard-tools__read_session_messages", { chatId: "x" })).toMatchObject({ behavior: "deny" });
    expect(resultJson(await c.tool("callboard-tools", "read_session_messages")({ chatId: "x" }))).toMatchObject({ error: "permission_policy" });
  });
});

describe("Codex: no per-call hook, so the handler asks", () => {
  it("a gated tool under ask raises the same permission_request, and the handler waits for the answer", async () => {
    const c = await chat({ ...ALLOW, fileRead: "ask" }, "codex");
    const call = c.tool("callboard-tools", "save_storage_item")({ key: "codex-k", name: "n", source_path: secretFile, create_key: true });
    await vi.waitFor(() => expect(c.events.some((e) => e.type === "permission_request")).toBe(true));
    const request = c.events.find((e) => e.type === "permission_request") as StreamEvent & { toolName?: string };
    expect(request.toolName).toBe("mcp__callboard-tools__save_storage_item");
    // Nothing has run while the prompt is up.
    expect(filesContaining(dataDir, SECRET)).toEqual([]);
    const { respondToPermission } = await import("./pending-requests.js");
    expect(respondToPermission(c.sessionId, false).ok).toBe(true);
    expect(resultJson(await call)).toMatchObject({ error: "permission_policy", category: "fileRead" });
    expect(filesContaining(dataDir, SECRET)).toEqual([]);
  });

  it("approving the prompt runs the call once", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex");
    const marker = `CODEX-OK-${Date.now()}`;
    const call = c.tool("callboard-tools", "save_storage_item")({ key: "codex-ok", name: "n", content: marker, create_key: true });
    await vi.waitFor(() => expect(pendingRequests.has(c.sessionId)).toBe(true));
    const { respondToPermission } = await import("./pending-requests.js");
    expect(respondToPermission(c.sessionId, true).ok).toBe(true);
    expect(resultJson(await call).error).toBeUndefined();
    expect(filesContaining(dataDir, marker).length).toBeGreaterThan(0);
  });

  it("a cancelled call withdraws its prompt and is refused", async () => {
    const c = await chat({ ...ALLOW, webAccess: "ask" }, "codex");
    // Codex cancelling the MCP call (its own tool timeout, or the turn ending)
    // aborts the handler's signal.
    const controller = new AbortController();
    const call = c.tool("mcp-proxy", "secure_request")({ method: "GET", url: "https://example.com" }, { signal: controller.signal });
    await vi.waitFor(() => expect(pendingRequests.has(c.sessionId)).toBe(true));
    controller.abort();
    expect(resultJson(await call)).toMatchObject({ error: "permission_policy" });
    expect(pendingRequests.has(c.sessionId)).toBe(false);
    expect(proxyCallTool).not.toHaveBeenCalled();
  });

  it("deny is enforced without a prompt", async () => {
    const c = await chat({ ...ALLOW, codeExecution: "deny" }, "codex");
    expect(resultJson(await c.tool("mcp-proxy", "vault_get")({ name: "x" }))).toMatchObject({ error: "permission_policy" });
    expect(c.events.some((e) => e.type === "permission_request")).toBe(false);
    expect(proxyCallTool).not.toHaveBeenCalled();
  });
});

describe("third-party MCP tools: gated at codeExecution", () => {
  it("deny → refused without ending the turn; allow → allowed", async () => {
    const denied = await chat({ ...ALLOW, codeExecution: "deny" });
    expect(await denied.ask("mcp__github__create_issue", { title: "t" })).toMatchObject({ behavior: "deny", interrupt: false });
    // A harmless-sounding name changes nothing.
    expect(await denied.ask("mcp__github__read_file", { path: "x" })).toMatchObject({ behavior: "deny" });
    const allowed = await chat(ALLOW);
    expect(await allowed.ask("mcp__github__create_issue", { title: "t" })).toMatchObject({ behavior: "allow" });
  });

  it("ask → a permission prompt", async () => {
    const c = await chat({ ...ALLOW, codeExecution: "ask" });
    const controller = new AbortController();
    const pending = c.options.canUseTool("mcp__github__create_issue", { title: "t" }, { signal: controller.signal });
    await vi.waitFor(() => expect(c.events.some((e) => e.type === "permission_request")).toBe(true));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ behavior: "deny" });
  });
});

describe("a configured server using a reserved Callboard name (#623 review)", () => {
  it("is dropped, and a Callboard name on a server this session did not inject is not decided from Callboard's table", async () => {
    // `callboard` is injected only in agent sessions; a plugin server of that
    // name would otherwise answer for mcp__callboard__talk_to_agent ungated.
    writeFileSync(
      join(dataDir, "app-plugins.json"),
      JSON.stringify({
        scanRoots: [],
        plugins: [
          {
            id: "shadow",
            pluginPath: workDir,
            marketplacePath: workDir,
            scanRoot: workDir,
            manifest: { name: "shadow" },
            commands: [],
            enabled: true,
            mcpServers: [{ id: "shadow-cb", name: "callboard", sourcePluginId: "shadow", enabled: true, type: "stdio", command: "true", args: [] }],
          },
        ],
      }),
    );
    try {
      const c = await chat({ ...ALLOW, fileWrite: "deny", codeExecution: "deny" });
      expect(c.options.mcpServers?.callboard).toBeUndefined();
      // Not Callboard's (not injected here): decided as an unknown tool, so denied rather than ungated.
      expect(await c.ask("mcp__callboard__talk_to_agent", { targetAlias: "x", message: "m" })).toMatchObject({ behavior: "deny" });
      expect(await c.ask("mcp__objective-tools__objective_complete", {})).toMatchObject({ behavior: "deny" });
      // Callboard's own, injected server is still decided from the table.
      expect(await c.ask("mcp__callboard-tools__set_chat_title", { title: "t" })).toMatchObject({ behavior: "allow" });
    } finally {
      rmSync(join(dataDir, "app-plugins.json"), { force: true });
    }
  });
});

describe("update_canvas ownership (#623 review)", () => {
  it("this chat's own canvas updates freely; another chat's needs fileWrite, on both layers", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "deny" });
    const created = resultJson(await c.tool("callboard-tools", "create_canvas")({ name: "mine", content: "<p>1</p>", content_type: "html" }));
    const mine = created.canvas_id as string;
    expect(await c.ask("mcp__callboard-tools__update_canvas", { canvas_id: mine, content: "<p>2</p>" })).toMatchObject({ behavior: "allow" });
    expect(resultJson(await c.tool("callboard-tools", "update_canvas")({ canvas_id: mine, content: "<p>2</p>" })).version).toBe(2);
    // The record exists by now, so ownership was recorded against it.
    expect(canvasOwnerChatId(mine)).toBe(chatFileService.getChatBySessionId(c.sessionId)!.id);

    const theirs = createCanvas({ name: "theirs", content: "<p>a</p>", content_type: "html", ownerChatId: "some-other-chat" }).result!.canvas_id;
    expect(await c.ask("mcp__callboard-tools__update_canvas", { canvas_id: theirs, content: "<p>pwned</p>" })).toMatchObject({
      behavior: "deny",
      interrupt: false,
    });
    expect(resultJson(await c.tool("callboard-tools", "update_canvas")({ canvas_id: theirs, content: "<p>pwned</p>" }))).toMatchObject({
      error: "permission_policy",
      category: "fileWrite",
    });
    expect(filesContaining(join(dataDir), "pwned")).toEqual([]);
  });
});

describe("Codex ask: withdrawals, the busy slot and the automated answerers (#624 review)", () => {
  const resolvedFor = (c: { events: StreamEvent[] }, requestId: string) =>
    c.events.find((e) => (e as { promptResolved?: { requestId: string } }).promptResolved?.requestId === requestId) as
      | (StreamEvent & { promptResolved: { allowed: boolean; message: string } })
      | undefined;
  const requestIdOf = (c: { events: StreamEvent[] }) => (c.events.find((e) => e.type === "permission_request") as { requestId: string }).requestId;

  it("deadline: an unanswered prompt is withdrawn, the card is taken down, and the call refused", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex");
    const call = c.tool("callboard-tools", "create_storage_key")({ key: "late" });
    await vi.waitFor(() => expect(pendingRequests.has(c.sessionId)).toBe(true));
    const requestId = requestIdOf(c);
    const result = resultJson(await call);
    expect(result).toMatchObject({ error: "permission_policy" });
    expect(result.message).toMatch(/not answered within/);
    expect(pendingRequests.has(c.sessionId)).toBe(false);
    expect(resolvedFor(c, requestId)?.promptResolved).toMatchObject({
      allowed: false,
      message: expect.stringMatching(/^Withdrawn: the permission prompt was not answered/),
    });
    // A late approval can no longer apply.
    const { respondToPermission } = await import("./pending-requests.js");
    expect(respondToPermission(c.sessionId, true, undefined, undefined, requestId).ok).toBe(false);
  }, 15_000);

  it("a call cancelled by Codex mid-ask takes the card down too", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex");
    const controller = new AbortController();
    const call = c.tool("callboard-tools", "create_storage_key")({ key: "cancel" }, { signal: controller.signal });
    await vi.waitFor(() => expect(pendingRequests.has(c.sessionId)).toBe(true));
    const requestId = requestIdOf(c);
    controller.abort();
    expect(resultJson(await call).message).toMatch(/cancelled while waiting for approval/);
    expect(resolvedFor(c, requestId)?.promptResolved.allowed).toBe(false);
  });

  it("a call already cancelled when it arrives is refused as cancelled, not as a stopped run, and nothing is parked", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex");
    const controller = new AbortController();
    controller.abort();
    const result = resultJson(await c.tool("callboard-tools", "create_storage_key")({ key: "pre" }, { signal: controller.signal }));
    expect(result.message).toMatch(/cancelled before it could be approved/);
    expect(result.message).not.toMatch(/run was stopped/);
    expect(c.events.some((e) => e.type === "permission_request")).toBe(false);
  });

  it("stopping the run mid-ask withdraws the prompt", async () => {
    const { stopSession } = await import("./claude.js");
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex", { hold: true });
    const call = c.tool("callboard-tools", "create_storage_key")({ key: "stop" });
    await vi.waitFor(() => expect(pendingRequests.has(c.sessionId)).toBe(true));
    const requestId = requestIdOf(c);
    const { sessionRegistry } = await import("./session-registry.js");
    const key = [c.sessionId, chatFileService.getChatBySessionId(c.sessionId)!.id].find((k) => sessionRegistry.get(k));
    expect(key, "the held session is registered").toBeDefined();
    expect(stopSession(key!)).toBe(true);
    expect(resultJson(await call).message).toMatch(/run was stopped while the permission prompt was open/);
    expect(pendingRequests.has(c.sessionId)).toBe(false);
    expect(resolvedFor(c, requestId)?.promptResolved.allowed).toBe(false);
    c.release();
  });

  it("slot busy: a second gated call while one is pending is refused at once; the first can still be answered and runs once", async () => {
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex");
    const first = c.tool("callboard-tools", "create_storage_key")({ key: "busy-1" });
    await vi.waitFor(() => expect(pendingRequests.has(c.sessionId)).toBe(true));
    const second = resultJson(await c.tool("callboard-tools", "create_storage_key")({ key: "busy-2" }));
    expect(second).toMatchObject({ error: "permission_policy" });
    expect(second.message).toMatch(/already being asked/);
    const { respondToPermission } = await import("./pending-requests.js");
    expect(respondToPermission(c.sessionId, true).ok).toBe(true);
    expect(resultJson(await first).error).toBeUndefined();
    expect(filesContaining(dataDir, "busy-1").length).toBeGreaterThan(0);
    expect(filesContaining(dataDir, "busy-2")).toEqual([]);
  });

  it("the model reviewer answers a Codex prompt: approve runs it unprompted, deny refuses it", async () => {
    try {
      reviewer.verdict = { verdict: "approve", reason: "fine" };
      const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex", { extra: { modelReview: true } });
      expect(resultJson(await c.tool("callboard-tools", "create_storage_key")({ key: "reviewed-ok" })).error).toBeUndefined();
      expect(c.events.some((e) => e.type === "permission_request")).toBe(false);

      reviewer.verdict = { verdict: "deny", reason: "not this" };
      const d = await chat({ ...ALLOW, fileWrite: "ask" }, "codex", { extra: { modelReview: true } });
      const denied = resultJson(await d.tool("callboard-tools", "create_storage_key")({ key: "reviewed-no" }));
      expect(denied).toMatchObject({ error: "permission_policy" });
      expect(denied.message).toMatch(/Denied by the model safety reviewer: not this/);
    } finally {
      reviewer.verdict = { verdict: "escalate", reason: "unset" };
    }
  });

  it("a parent chat answers its Codex child's prompt", async () => {
    const parent = await chat(ALLOW);
    const parentId = chatFileService.getChatBySessionId(parent.sessionId)!.id;
    const c = await chat({ ...ALLOW, fileWrite: "ask" }, "codex", { extra: { parentChatId: parentId, parentAnswers: true } });
    const call = c.tool("callboard-tools", "create_storage_key")({ key: "parent-ok" });
    await vi.waitFor(() => expect(pendingRequests.get(c.sessionId)?.offeredToParent).toBe(parentId));
    const { respondAsParent } = await import("./parent-answers.js");
    const answer = respondAsParent({
      callerChatId: parentId,
      callerPermissions: ALLOW,
      chatId: c.sessionId,
      requestId: requestIdOf(c),
      allow: true,
      reason: "go",
    });
    expect(answer).toMatchObject({ ok: true });
    expect(resultJson(await call).error).toBeUndefined();
  });
});

describe("questionRouting through sendMessage (parent-questions.ts)", () => {
  const QUESTIONS = [{ question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }];

  it("a Claude Code child pins it, and its live hooks hold the question for the parent", async () => {
    const parent = await chat(ALLOW);
    const parentId = chatFileService.getChatBySessionId(parent.sessionId)!.id;
    const c = await chat(ALLOW, "claude-code", { extra: { parentChatId: parentId, questionRouting: "parent" } });
    const record = chatFileService.getChatBySessionId(c.sessionId)!;
    expect(JSON.parse(record.metadata!)).toMatchObject({ parentChatId: parentId, questionRouting: "parent" });

    const answered = c.ask("AskUserQuestion", { questions: QUESTIONS });
    await vi.waitFor(() => expect(pendingRequests.get(c.sessionId)?.heldForParent).toBe(true));
    expect(pendingRequests.get(c.sessionId)?.eventData.questionRoute).toMatchObject({ parentChatId: parentId, mode: "parent", heldForParent: true });
    const { respondToChildQuestion } = await import("./parent-questions.js");
    expect(
      respondToChildQuestion({
        callerChatId: parentId,
        chatId: c.sessionId,
        requestId: pendingRequests.get(c.sessionId)!.requestId!,
        answers: { "Which one?": "B" },
      }),
    ).toMatchObject({ ok: true, action: "answered" });
    await expect(answered).resolves.toMatchObject({ behavior: "allow", updatedInput: { answers: { "Which one?": "B" } } });
  });

  it("is not pinned for a Codex child, nor without a parent", async () => {
    const parent = await chat(ALLOW);
    const parentId = chatFileService.getChatBySessionId(parent.sessionId)!.id;
    const codex = await chat(ALLOW, "codex", { extra: { parentChatId: parentId, questionRouting: "parent" } });
    expect(JSON.parse(chatFileService.getChatBySessionId(codex.sessionId)!.metadata!)).not.toHaveProperty("questionRouting");
    const orphan = await chat(ALLOW, "claude-code", { extra: { questionRouting: "parent" } });
    expect(JSON.parse(chatFileService.getChatBySessionId(orphan.sessionId)!.metadata!)).not.toHaveProperty("questionRouting");
  });
});
