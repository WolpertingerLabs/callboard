import { describe, expect, it } from "vitest";
import type { AgentSettings } from "shared";
import { buildCodexExtras } from "./provider-session-options.js";
import type { CodexExecutionRoute } from "./codex-execution-route.js";

const ctx = (agentSettings: AgentSettings, codexRoute: CodexExecutionRoute) => ({
  agentSettings,
  folder: "/tmp",
  chatModel: undefined,
  chatEffort: undefined,
  getDefaultPermissions: () => null,
  trackingId: "t",
  codexRoute,
});

const subRoute: CodexExecutionRoute = {
  route: "codex",
  endpoint: "https://openrouter.ai/api/v1",
  injectedOpenRouter: false,
  subscriptionViaOpenRouter: true,
  uiAliasPresence: { "callboard-ui": false, callboard_ui: false },
  developerInstructions: null,
};

describe("buildCodexExtras — subscription via OpenRouter", () => {
  it("carries the flag with native reasoning and the native model field", async () => {
    const settings = {
      proxyMode: "local",
      codexSubscriptionViaOpenRouter: true,
      openRouterApiKey: "k",
      codexModel: "gpt-5.5",
      codexOpenRouterModel: "openai/x",
    } as AgentSettings;
    const extras = await buildCodexExtras(ctx(settings, subRoute));
    expect(extras).toMatchObject({ authMode: "subscription", subscriptionViaOpenRouter: true, reasoningRoute: "native", model: "gpt-5.5" });
    expect(extras.useOpenRouter).toBeUndefined();
    expect(extras.directUiNamespaces).toBeUndefined();
  });

  it("is absent on a native route", async () => {
    const extras = await buildCodexExtras(
      ctx({ proxyMode: "local" } as AgentSettings, { ...subRoute, endpoint: "https://api.openai.com/v1", subscriptionViaOpenRouter: undefined }),
    );
    expect(extras.subscriptionViaOpenRouter).toBeUndefined();
  });

  it("is dropped when the route says the full OpenRouter mode is injected", async () => {
    const extras = await buildCodexExtras(
      ctx({ proxyMode: "local", codexUseOpenRouter: true, codexOpenRouterApiKey: "k" } as AgentSettings, {
        ...subRoute,
        route: "openrouter",
        injectedOpenRouter: true,
      }),
    );
    expect(extras.useOpenRouter).toBe(true);
    expect(extras.subscriptionViaOpenRouter).toBeUndefined();
  });
});

describe("buildCodexExtras — third-party MCP servers left out (H-01)", () => {
  const perms = (codeExecution: "allow" | "ask" | "deny") =>
    ({
      fileRead: "allow",
      fileWrite: "allow",
      codeExecution,
      webAccess: "allow",
      browserControl: "deny",
      computerControl: "deny",
      sandboxControl: "deny",
    }) as const;
  const route: CodexExecutionRoute = {
    ...subRoute,
    subscriptionViaOpenRouter: undefined,
    endpoint: "https://api.openai.com/v1",
    developerInstructions: "operator's own",
  };
  const build = (codeExecution: "allow" | "ask" | "deny" | null, extra: Record<string, unknown> = {}) =>
    buildCodexExtras({
      ...ctx({ proxyMode: "local" } as AgentSettings, route),
      getDefaultPermissions: () => (codeExecution ? perms(codeExecution) : null),
      externalMcpServerNames: ["github", "linear"],
      ...extra,
    });

  it.each(["ask", "deny", null] as const)("codeExecution %s: tells the model which servers it was not given, and why", async (level) => {
    const extras = await build(level);
    expect(extras.developerInstructions).toMatch(/^operator's own\n\n/);
    expect(extras.developerInstructions).toContain('not available in this chat: "github", "linear"');
    expect(extras.developerInstructions).toContain("Code execution permission is Allow");
  });

  it("codeExecution allow: no note", async () => {
    expect((await build("allow")).developerInstructions).toBeUndefined();
  });

  it("no third-party servers: no servers note", async () => {
    expect((await build("deny", { externalMcpServerNames: [] })).developerInstructions).not.toContain("MCP servers");
  });

  it("composes with another addition (the aside instruction)", async () => {
    const extras = await build("ask", { additionalInstructions: "ASIDE" });
    expect(extras.developerInstructions).toMatch(/^operator's own\n\nASIDE\n\nCallboard cannot ask[^\n]*\n\nThese MCP servers/);
  });

  it("a huge plugin server name cannot crowd out the aside instruction", async () => {
    const extras = await build("ask", { additionalInstructions: "ASIDE", externalMcpServerNames: ["x".repeat(200_000), "github"] });
    expect(extras.developerInstructions).toContain("ASIDE");
    expect(extras.developerInstructions).toContain('"github", and 1 other server with unusual names');
    expect(extras.developerInstructions).not.toContain("xxxxxxxx");
  });

  it("if the note and the aside together would be too large, the note goes and the aside stays", async () => {
    const big = "o".repeat(100 * 1024 - 100);
    const extras = await build("ask", { additionalInstructions: "ASIDE", codexRoute: { ...route, developerInstructions: big } });
    expect(extras.developerInstructions).toBe(`${big}\n\nASIDE`);
  });
});

describe("buildCodexExtras — Codex permission policy (H-03)", () => {
  const route: CodexExecutionRoute = {
    ...subRoute,
    subscriptionViaOpenRouter: undefined,
    endpoint: "https://api.openai.com/v1",
    developerInstructions: "operator's own",
  };
  const allowAll = {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  } as const;

  it("absent permissions are always sent, normalised to all ask", async () => {
    const extras = await buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, route));
    expect(extras.permissions).toMatchObject({ fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" });
  });

  it("adds the policy note after the user's own developer_instructions", async () => {
    const extras = await buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, route));
    expect(extras.developerInstructions).toMatch(/^operator's own\n\nCallboard cannot ask/);
    expect(extras.developerInstructions).toContain("no shell (Code execution)");
  });

  it("no note for an allow-all chat", async () => {
    const extras = await buildCodexExtras({ ...ctx({ proxyMode: "local" } as AgentSettings, route), getDefaultPermissions: () => allowAll });
    expect(extras.developerInstructions).toBeUndefined();
  });

  it("passes the global sandbox setting through as the cap", async () => {
    const extras = await buildCodexExtras(ctx({ proxyMode: "local", codexSandboxMode: "danger-full-access" } as AgentSettings, route));
    expect(extras.sandboxMode).toBe("danger-full-access");
  });
});

describe("buildCodexExtras — the user's own Codex-config MCP servers", () => {
  const route: CodexExecutionRoute = {
    ...subRoute,
    subscriptionViaOpenRouter: undefined,
    endpoint: "https://api.openai.com/v1",
    developerInstructions: null,
    mcpServerNames: ["user-db", "callboard-tools", "computer_use"],
  };
  const allowAll = {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  } as const;

  it("passes the names through and names them in the note, but not callboard's own", async () => {
    const extras = await buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, route));
    expect(extras.configMcpServerNames).toEqual(["user-db", "callboard-tools", "computer_use"]);
    expect(extras.developerInstructions).toContain('not available in this chat: "user-db"');
    expect(extras.developerInstructions).not.toContain('"callboard-tools"');
    expect(extras.developerInstructions).not.toContain('"computer_use"');
  });

  it("says nothing about them when Code execution is Allow", async () => {
    const extras = await buildCodexExtras({ ...ctx({ proxyMode: "local" } as AgentSettings, route), getDefaultPermissions: () => allowAll });
    expect(extras.developerInstructions).toBeUndefined();
  });

  it("marks an unreadable config as null so the adapter fails closed", async () => {
    const extras = await buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined }));
    expect(extras.configMcpServerNames).toBeNull();
  });
});
