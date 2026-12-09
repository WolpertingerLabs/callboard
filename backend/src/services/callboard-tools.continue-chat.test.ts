/**
 * `continue_chat` handler behaviour.
 *
 * The contract this pins is "start it and return": the tool used to offer a
 * `waitForCompletion` mode that blocked the caller's turn for up to ten minutes
 * and returned the child's text inline. That is gone, so the assertions that
 * matter are the negative ones — the call resolves without the child emitting
 * anything, and no activity is opened against the caller.
 *
 * The callback store is real rather than mocked (its own throwaway DATA_DIR, as
 * in `session-callbacks.test.ts`), because the interesting case is the rollback
 * at the send site: a callback registered *before* `sendMessage` and removed
 * again when it throws. A mock could only tell us `removeCallbacks` was called;
 * `countPending()` tells us the store is actually clean.
 */
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-continue-chat-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const CALLER_CHAT_ID = "caller-chat";
const CHILD_CHAT_ID = "child-chat";

/** Swapped per-test; read lazily by the mocks below. */
let activeSession: unknown = undefined;
let existingChatId: string | null = CHILD_CHAT_ID;
let existingChatMeta: Record<string, unknown> = {};

// callboard-tools imports claude.ts, which registers itself back into
// callboard-tools at module load — importing the tool module directly in a
// test trips that cycle. continue_chat only reaches claude.ts for the
// active-session guard.
vi.mock("./claude.js", () => ({ getActiveSession: () => activeSession }));

// Only findChat is stubbed; the rest of the module is left real so the other
// tools in the spec still build.
vi.mock("../utils/chat-lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/chat-lookup.js")>()),
  findChat: (id: string) => (existingChatId && id === existingChatId ? { id, title: "a child chat", metadata: JSON.stringify(existingChatMeta) } : null),
}));

const { buildCallboardToolsSpec, setCallboardMessageSender } = await import("./callboard-tools.js");
const { countPending, markChildComplete, getReadyForParent } = await import("./session-callbacks.js");
const { listActivities, __resetActivityState } = await import("./chat-activity.js");
const { updateAgentSettings } = await import("./agent-settings.js");
const { resolveCodexPolicy } = await import("../agents/adapters/codex/permissionAdapter.js");
import type { ToolDefinition } from "../agents/ports/tools.js";
import type { DefaultPermissions } from "shared/types/index.js";

const storePath = join(tmpRoot, "session-callbacks.json");

function continueChat(getPermissions?: () => DefaultPermissions | null): ToolDefinition<any> {
  const spec = buildCallboardToolsSpec(() => CALLER_CHAT_ID, undefined, { includeJobTools: false, ...(getPermissions && { getPermissions }) });
  const found = spec.tools.find((t) => t.name === "continue_chat");
  if (!found) throw new Error("continue_chat not found");
  return found as ToolDefinition<any>;
}

/** The raw text of the single block these handlers return. */
function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content[0].text!;
}

function payload(result: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(text(result));
}

/** Records every send, and hands back an emitter that never emits. */
function stubSender(): { calls: any[] } {
  const calls: any[] = [];
  setCallboardMessageSender(async (opts) => {
    calls.push(opts);
    return new EventEmitter();
  });
  return { calls };
}

beforeEach(() => {
  activeSession = undefined;
  existingChatId = CHILD_CHAT_ID;
  existingChatMeta = {};
  if (existsSync(storePath)) rmSync(storePath);
  __resetActivityState();
});

describe("continue_chat", () => {
  it("returns as soon as the session is sent, without waiting for a reply", async () => {
    const sender = stubSender();

    // The emitter returned by the stub never emits `text` or `done`. Under the
    // old blocking mode this await would not have settled.
    const result = payload(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toEqual({ chatId: CHILD_CHAT_ID, status: "continued", spaceId: "default" });
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]).toMatchObject({ chatId: CHILD_CHAT_ID, maxTurns: 200 });
  });

  it("opens no activity against the caller", async () => {
    stubSender();
    await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" });

    // The `await_chat` activity existed only to make the ten-minute block
    // visible. Nothing blocks, so nothing should be on screen.
    expect(listActivities(CALLER_CHAT_ID)).toEqual([]);
  });

  it("registers an onComplete callback for the caller and reports it", async () => {
    stubSender();

    const result = payload(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", onComplete: true }));

    expect(result).toMatchObject({ chatId: CHILD_CHAT_ID, status: "continued", onComplete: { registered: true } });
    expect(countPending()).toBe(1);

    // Registered against the right pair, with the right kind.
    markChildComplete(CHILD_CHAT_ID);
    expect(getReadyForParent(CALLER_CHAT_ID)[0]).toMatchObject({ kind: "continued", status: "ready" });
  });

  it("records the caller's permissions and identity as the callback's ceiling", async () => {
    stubSender();
    const capped: DefaultPermissions = {
      fileRead: "allow",
      fileWrite: "ask",
      codeExecution: "ask",
      webAccess: "ask",
      browserControl: "deny",
      computerControl: "deny",
      sandboxControl: "deny",
    };

    await continueChat(() => capped).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", onComplete: true });

    expect(getReadyForParent(CALLER_CHAT_ID)).toEqual([]);
    markChildComplete(CHILD_CHAT_ID);
    expect(getReadyForParent(CALLER_CHAT_ID)[0].ceiling).toEqual({
      permissions: capped,
    });
  });

  it("registers nothing when onComplete is not asked for", async () => {
    stubSender();

    const result = payload(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result.onComplete).toBeUndefined();
    expect(countPending()).toBe(0);
  });

  it("rolls the callback back when the send throws", async () => {
    let pendingAtSendTime = -1;
    setCallboardMessageSender(async () => {
      // Registration happens before the send, so there is something to roll
      // back — asserted here so the count below cannot pass vacuously.
      pendingAtSendTime = countPending();
      throw new Error("engine unavailable");
    });

    const result = text(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", onComplete: true }));

    expect(pendingAtSendTime).toBe(1);
    expect(result).toMatch(/Error continuing chat: engine unavailable/);
    // Nothing is running, so nothing would ever mark this ready.
    expect(countPending()).toBe(0);
  });

  it("refuses a chat that already has an active session, registering nothing", async () => {
    activeSession = { id: "live-session" };
    const sender = stubSender();

    const result = text(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", onComplete: true }));

    expect(result).toMatch(/already has an active session/);
    expect(sender.calls).toHaveLength(0);
    expect(countPending()).toBe(0);
  });

  it("reports an unknown chat without sending anything", async () => {
    existingChatId = null;
    const sender = stubSender();

    const result = text(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", onComplete: true }));

    expect(result).toMatch(/not found/);
    expect(sender.calls).toHaveLength(0);
    expect(countPending()).toBe(0);
  });

  it("passes requireExplicitCompletion through only when the caller sets it", async () => {
    const sender = stubSender();

    await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" });
    expect(sender.calls[0]).not.toHaveProperty("requireExplicitCompletion");

    await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", requireExplicitCompletion: false });
    expect(sender.calls[1]).toMatchObject({ requireExplicitCompletion: false });
  });
});

/**
 * The permission ceiling (permission-ceiling.ts). A continuation runs under
 * the TARGET's stored permissions, so a stricter caller must not be able to
 * drive a looser chat. Refused, not clamped — see the handler comment.
 */
describe("continue_chat permission ceiling", () => {
  const UNATTENDED: DefaultPermissions = {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  };
  const ASK_EXEC: DefaultPermissions = { ...UNATTENDED, codeExecution: "ask" };

  it("refuses an ask caller driving an allow-all chat, and sends nothing", async () => {
    existingChatMeta = { defaultPermissions: UNATTENDED };
    const sender = stubSender();

    const result = payload(await continueChat(() => ASK_EXEC).handler({ chatId: CHILD_CHAT_ID, prompt: "run rm -rf", onComplete: true }));

    expect(result).toMatchObject({ ok: false, error: "permission_ceiling", chatId: CHILD_CHAT_ID, looserCategories: ["codeExecution"] });
    expect(sender.calls).toHaveLength(0);
    // Refused before the callback is registered, so nothing is left waiting.
    expect(countPending()).toBe(0);
  });

  it("refuses a chat whose stored permissions cannot be read, even from an allow-all caller", async () => {
    existingChatMeta = { defaultPermissions: "allow" };
    const sender = stubSender();

    const result = payload(await continueChat(() => UNATTENDED).handler({ chatId: CHILD_CHAT_ID, prompt: "go" }));

    expect(result).toMatchObject({ ok: false, error: "permissions_unreadable", chatId: CHILD_CHAT_ID });
    expect(sender.calls).toHaveLength(0);
  });

  it("continues a chat that is no looser than the caller (an ask parent and its capped child)", async () => {
    existingChatMeta = { defaultPermissions: ASK_EXEC };
    const sender = stubSender();

    const result = payload(await continueChat(() => ASK_EXEC).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toEqual({ chatId: CHILD_CHAT_ID, status: "continued", spaceId: "default" });
    expect(sender.calls).toHaveLength(1);
  });

  it("lets an unattended allow-all caller continue an allow-all chat, as before", async () => {
    existingChatMeta = { defaultPermissions: UNATTENDED };
    const sender = stubSender();

    const result = payload(await continueChat(() => ({ ...UNATTENDED })).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toMatchObject({ status: "continued" });
    expect(sender.calls).toHaveLength(1);
  });

  it("refuses driving a chat with computer control from a caller without it", async () => {
    existingChatMeta = { defaultPermissions: { ...UNATTENDED, browserControl: "ask", computerControl: "ask", sandboxControl: "deny" } };
    const sender = stubSender();

    const result = payload(await continueChat(() => ({ ...UNATTENDED })).handler({ chatId: CHILD_CHAT_ID, prompt: "click things" }));

    expect(result).toMatchObject({ error: "permission_ceiling", looserCategories: ["browserControl", "computerControl"] });
    expect(sender.calls).toHaveLength(0);
  });

  it("refuses when the caller's policy is unknown and the target allows anything", async () => {
    existingChatMeta = { defaultPermissions: { ...ASK_EXEC, codeExecution: "deny", fileRead: "allow" } };
    const sender = stubSender();

    const result = payload(await continueChat().handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toMatchObject({ error: "permission_ceiling", looserCategories: ["fileRead", "fileWrite", "webAccess"] });
    expect(sender.calls).toHaveLength(0);
  });
});

/** The global `codexSandboxMode` only caps a Codex target's stored permissions; it never widens them. */
describe("continue_chat — Codex target under an explicit sandbox setting", () => {
  const UNATTENDED: DefaultPermissions = {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  };
  const ASK_EXEC: DefaultPermissions = { ...UNATTENDED, codeExecution: "ask" };

  afterEach(() => {
    updateAgentSettings({ codexSandboxMode: undefined });
  });

  it("continues a capped Codex chat under danger-full-access: the setting only caps its permission tier", async () => {
    existingChatMeta = { provider: "codex", defaultPermissions: ASK_EXEC };
    updateAgentSettings({ codexSandboxMode: "danger-full-access" });
    const sender = stubSender();

    const result = payload(await continueChat(() => ASK_EXEC).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toMatchObject({ status: "continued" });
    expect(sender.calls).toHaveLength(1);
    const policy = resolveCodexPolicy(ASK_EXEC, "danger-full-access");
    expect(policy.sandboxMode).toBe("workspace-write");
    expect(policy.config).toMatchObject({ "features.shell_tool": false });
  });

  it("lets an allow-all caller continue an allow-all Codex chat under it", async () => {
    existingChatMeta = { provider: "codex", defaultPermissions: UNATTENDED };
    updateAgentSettings({ codexSandboxMode: "danger-full-access" });
    const sender = stubSender();

    const result = payload(await continueChat(() => ({ ...UNATTENDED })).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toMatchObject({ status: "continued" });
    expect(sender.calls).toHaveLength(1);
  });

  it.each([
    ["ask", { defaultPermissions: ASK_EXEC }],
    ["absent", {}],
  ])("lets an allow-all caller continue a Codex chat with %s stored permissions under it", async (_label, stored) => {
    // The target runs danger-full-access whatever it stores; what has to fit
    // is the setting against the caller, and an allow-all caller fits.
    existingChatMeta = { provider: "codex", ...stored };
    updateAgentSettings({ codexSandboxMode: "danger-full-access" });
    const sender = stubSender();

    const result = payload(await continueChat(() => ({ ...UNATTENDED })).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));

    expect(result).toMatchObject({ status: "continued" });
    expect(sender.calls).toHaveLength(1);
  });

  it("continues the same capped Codex chat when no explicit sandbox is set", async () => {
    existingChatMeta = { provider: "codex", defaultPermissions: ASK_EXEC };
    const sender = stubSender();

    await continueChat(() => ASK_EXEC).handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" });

    expect(sender.calls).toHaveLength(1);
  });
});

describe("continue_chat and API profiles", () => {
  /** continue_chat as built for a caller chat on `provider` and `apiProfileId`. */
  const continueAs = (apiProfileId: string | undefined, provider: "claude-code" | "codex" = "claude-code") => {
    const spec = buildCallboardToolsSpec(() => CALLER_CHAT_ID, undefined, { includeJobTools: false, provider, ...(apiProfileId && { apiProfileId }) });
    return spec.tools.find((t) => t.name === "continue_chat") as ToolDefinition<any>;
  };

  it("never changes a chat's profile: apiProfile is refused and nothing is sent", async () => {
    const sender = stubSender();
    existingChatMeta = { apiProfileId: "prof_hipaa" };
    const result = payload(await continueAs("prof_hipaa").handler({ chatId: CHILD_CHAT_ID, prompt: "carry on", apiProfile: "default" }));
    expect(result).toMatchObject({ ok: false, error: "api_profile_switch_refused" });
    expect(result.message).toMatch(/only the user can/);
    expect(sender.calls).toEqual([]);
  });

  it("refuses to continue a chat on another profile from a chat on a named one", async () => {
    const sender = stubSender();
    existingChatMeta = {};
    const result = payload(await continueAs("prof_hipaa").handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }));
    expect(result).toMatchObject({ ok: false, error: "api_profile_handoff_refused" });
    expect(sender.calls).toEqual([]);
  });

  it("refuses to continue a chat on a named profile from a chat not on it", async () => {
    const sender = stubSender();
    existingChatMeta = { apiProfileId: "prof_hipaa" };
    for (const caller of [continueAs(undefined), continueAs("default"), continueAs("prof_other"), continueAs("prof_hipaa", "codex")]) {
      expect(payload(await caller.handler({ chatId: CHILD_CHAT_ID, prompt: "carry on" }))).toMatchObject({ ok: false, error: "api_profile_handoff_refused" });
    }
    expect(sender.calls).toEqual([]);
  });

  it("continues within one profile, and between Default chats, as before", async () => {
    const sender = stubSender();
    existingChatMeta = { apiProfileId: "prof_hipaa" };
    expect(payload(await continueAs("prof_hipaa").handler({ chatId: CHILD_CHAT_ID, prompt: "same profile" }))).toMatchObject({ status: "continued" });
    existingChatMeta = {};
    expect(payload(await continueAs("default").handler({ chatId: CHILD_CHAT_ID, prompt: "both default" }))).toMatchObject({ status: "continued" });
    expect(sender.calls).toHaveLength(2);
  });
});
