import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { resolveEffectiveSettings } from "./effective-settings.js";
/** Runs with the (mocked) stored settings, as the scope-less default did. */
const withSettings = <T extends object>(request: T) => ({ ...request, settings: resolveEffectiveSettings({ kind: "background" }) });

const queries = vi.hoisted(() => [] as { kind: string; req: any }[]);
const deleted = vi.hoisted(() => [] as string[]);
const script = vi.hoisted(() => ({ events: [] as any[] }));

vi.mock("../agents/factory.js", () => ({
  getAgentProvider: (kind: string) => ({
    query: (req: any) => {
      queries.push({ kind, req });
      return (async function* () {
        for (const e of script.events) yield e;
      })();
    },
  }),
  getSessionProvider: () => ({ deleteSessionFiles: (id: string) => deleted.push(id) }),
}));
const envCalls = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("./agent-settings.js", () => ({
  getAgentSettings: () => ({}),
  getApiEnvOverrides: (_settings: unknown, opts: Record<string, unknown> = {}) => {
    envCalls.push(opts);
    return {};
  },
  resolveModelAlias: (v: string) => (v === "planner" ? "claude-opus-5" : v),
}));
const route = vi.hoisted(() => ({ value: { route: "codex", injectedOpenRouter: false, mcpServerNames: ["github"] } as any }));
vi.mock("./codex-execution-route.js", () => ({ resolveCodexExecutionRoute: async () => route.value }));
vi.mock("./claude-binary.js", () => ({ getClaudeCodeExecutablePath: async () => undefined }));
vi.mock("./provider-session-options.js", () => ({
  buildCodexExtras: async (ctx: any) => ({
    model: ctx.chatModel,
    permissions: ctx.getDefaultPermissions(),
    sandboxMode: "danger-full-access",
    developerInstructions: "NOTE",
  }),
  buildPiExtras: async () => ({}),
}));

const { runChatModelCompletion } = await import("./chat-model-completion.js");

afterEach(() => {
  envCalls.length = 0;
  queries.length = 0;
  deleted.length = 0;
  script.events = [];
});

describe("runChatModelCompletion", () => {
  it.each(["claude-code", "codex", "pi"])("builds the env for the %s harness, so only Claude Code validates Claude's request parameters", async (provider) => {
    script.events = [
      { type: "text", content: "ok" },
      { type: "result", status: "success" },
    ];
    await runChatModelCompletion(withSettings({ provider: provider as never, prompt: "summarise" }));
    expect(envCalls[0]).toMatchObject({ harness: provider });
  });

  it("runs Claude Code with no tools, no persistence and the chat's resolved model", async () => {
    script.events = [
      { type: "text", content: "part one" },
      { type: "text", content: "part two" },
      { type: "result", status: "success" },
    ];
    const text = await runChatModelCompletion(withSettings({ provider: "claude-code", model: "planner", prompt: "summarise", systemPrompt: "You summarise." }));
    expect(text).toBe("part one\n\npart two");
    const { kind, req } = queries[0]!;
    expect(kind).toBe("claude-code");
    expect(req.prompt).toBe("summarise");
    expect(req.options).toMatchObject({
      model: "claude-opus-5",
      tools: [],
      settingSources: [],
      persistSession: false,
      maxTurns: 1,
      systemPrompt: "You summarise.",
    });
    expect(await req.options.canUseTool()).toMatchObject({ behavior: "deny" });
    // The throwaway cwd is gone afterwards.
    expect(existsSync(req.options.cwd)).toBe(false);
  });

  it("runs Codex with deny-all permissions and deletes the session it persisted", async () => {
    script.events = [
      { type: "session_started", sessionId: "rollout-1" },
      { type: "text", content: "summary" },
    ];
    await runChatModelCompletion(withSettings({ provider: "codex", model: "gpt-5.5", prompt: "p" }));
    const codex = queries[0]!.req.options.codex;
    expect(codex).toMatchObject({ model: "gpt-5.5", permissions: { fileRead: "deny", codeExecution: "deny" }, lockdown: { mcpServerNames: ["github"] } });
    // A global sandbox setting never reaches the tool-less run.
    expect(codex).not.toHaveProperty("sandboxMode");
    // Nor does the chat permission note: the user's own developer_instructions stand.
    expect(codex).not.toHaveProperty("developerInstructions");
    expect(deleted).toEqual(["rollout-1"]);
  });

  it("refuses a Codex run whose MCP servers it cannot enumerate", async () => {
    route.value = { route: "unknown", injectedOpenRouter: false };
    await expect(runChatModelCompletion(withSettings({ provider: "codex", prompt: "p" }))).rejects.toThrow(/MCP servers/);
    expect(queries).toHaveLength(0);
    route.value = { route: "codex", injectedOpenRouter: false, mcpServerNames: ["github"] };
  });

  it("fails with the provider's reason when no text comes back", async () => {
    script.events = [{ type: "result", status: "error", reason: "invalid model" }];
    await expect(runChatModelCompletion(withSettings({ provider: "pi", prompt: "p" }))).rejects.toThrow(/invalid model/);
  });
});
