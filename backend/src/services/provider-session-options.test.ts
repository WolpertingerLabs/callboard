import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings, DefaultPermissions } from "shared";
import type { CodexExecutionRoute } from "./codex-execution-route.js";
import { effectiveSettingsForTest } from "./effective-settings.js";

// Every case hands buildCodexExtras its route; the resolver only runs for the
// one retry after a failed probe, and answers from this queue.
const probe = vi.hoisted(() => ({ next: [] as unknown[], calls: 0 }));
vi.mock("./codex-execution-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codex-execution-route.js")>()),
  resolveCodexExecutionRoute: async () => {
    probe.calls++;
    return probe.next.shift() ?? { route: "unknown", injectedOpenRouter: false, probeFailure: { kind: "timeout", message: "no answer within 5 seconds" } };
  },
}));
// Every log line, so a test can check what reaches the logs.
const logged = vi.hoisted(() => [] as string[]);
vi.mock("../utils/logger.js", () => {
  const record = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  const logger = { info: record, warn: record, error: record, debug: record, verbose: record };
  return { createLogger: () => logger, default: () => logger };
});
const { buildCodexExtras, CodexConfigUnreadableError, dropProtectedWritableRoots } = await import("./provider-session-options.js");
beforeEach(() => {
  logged.length = 0;
  probe.next = [];
  probe.calls = 0;
});

const ctx = (agentSettings: AgentSettings, codexRoute: CodexExecutionRoute) => ({
  agentSettings: effectiveSettingsForTest(agentSettings),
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
  mcpServerNames: [],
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
  const perms = (codeExecution: "allow" | "ask" | "deny", overrides: Partial<DefaultPermissions> = {}): DefaultPermissions => ({
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution,
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
    ...overrides,
  });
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
    expect(extras.developerInstructions).toContain("File read, File write, Code execution and Web access are all Allow");
  });

  const OTHER_AXES = (["fileRead", "fileWrite", "webAccess"] as const).flatMap((axis) => (["ask", "deny"] as const).map((level) => [axis, level] as const));

  it.each(OTHER_AXES)("Code execution allow with %s %s: the servers are named as withheld", async (axis, level) => {
    const extras = await buildCodexExtras({
      ...ctx({ proxyMode: "local" } as AgentSettings, route),
      getDefaultPermissions: () => perms("allow", { [axis]: level }),
      externalMcpServerNames: ["github", "linear"],
    });
    expect(extras.developerInstructions).toContain('not available in this chat: "github", "linear"');
  });

  it("an allow-all chat under a narrowing global cap: the servers are named as withheld", async () => {
    const extras = await build("allow", { agentSettings: { proxyMode: "local", codexSandboxMode: "workspace-write" } as AgentSettings });
    expect(extras.developerInstructions).toContain('not available in this chat: "github", "linear"');
    expect(extras.developerInstructions).toContain("hooks, apps, plugins");
  });

  it("codeExecution allow: no note", async () => {
    expect((await build("allow")).developerInstructions).toBeUndefined();
  });

  it("no third-party servers: no servers note", async () => {
    expect((await build("deny", { externalMcpServerNames: [] })).developerInstructions).not.toContain("These MCP servers");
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

  it("says nothing about them when every axis is Allow", async () => {
    const extras = await buildCodexExtras({ ...ctx({ proxyMode: "local" } as AgentSettings, route), getDefaultPermissions: () => allowAll });
    expect(extras.developerInstructions).toBeUndefined();
  });

  it("retries a failed probe once and carries on when the retry reads the config", async () => {
    probe.next = [route];
    const extras = await buildCodexExtras(
      ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined, probeFailure: { kind: "timeout", message: "x" } }),
    );
    expect(probe.calls).toBe(1);
    expect(extras.configMcpServerNames).toEqual(["user-db", "callboard-tools", "computer_use"]);
  });

  it("refuses with a readable, actionable message when the retry fails too", async () => {
    probe.next = [{ route: "unknown", injectedOpenRouter: false, probeFailure: { kind: "config", message: "a value has the wrong type in `model`" } }];
    const attempt = buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined }));
    await expect(attempt).rejects.toBeInstanceOf(CodexConfigUnreadableError);
    const message = await attempt.catch((error: Error) => error.message);
    expect(probe.calls).toBe(1);
    expect(message).toContain("the Codex config could not be read (a value has the wrong type in `model`)");
    expect(message).toContain("`codex mcp list`");
    expect(message).toContain("Codex executable in Settings → API → Codex");
    expect(message).toContain("File read, File write, Code execution and Web access all on Allow");
    expect(message).toContain("set all four to Allow for this chat");
    expect(message).not.toMatch(/\n\s+at /);
  });

  it("names a timeout and an executable failure", async () => {
    await expect(buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined }))).rejects.toThrow(
      /the Codex config probe timed out \(no answer within 5 seconds\)/,
    );
    probe.next = [{ route: "unknown", injectedOpenRouter: false, probeFailure: { kind: "executable", message: "could not start (ENOENT)" } }];
    await expect(buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined }))).rejects.toThrow(
      /the Codex executable failed \(could not start \(ENOENT\)\)/,
    );
  });

  it("never puts a quoted config value into the refusal or the logs, in any quote style", async () => {
    const MARKER = "FAKESECRET-636";
    for (const value of [`"${MARKER}"`, `'${MARKER}'`, `\`${MARKER}\``, `\u2018${MARKER}\u2019`, `\u201c${MARKER}\u201d`, `\u00ab${MARKER}\u00bb`]) {
      // Raw CLI text on both the first probe and the retry: the sanitiser must hold even for a failure it didn't build.
      const raw = { kind: "config", message: `invalid type: string ${value}, expected a map\nin mcp_servers.s.env` } as const;
      probe.next = [{ route: "unknown", injectedOpenRouter: false, probeFailure: raw }];
      const message = await buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined, probeFailure: raw })).catch(
        (error: Error) => error.message,
      );
      expect(message).toContain("(a value has the wrong type in `mcp_servers.s.env`)");
      expect(message).not.toContain(MARKER);
    }
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain("FAKESECRET-636");
    expect(logged.join("\n")).toContain("in `mcp_servers.s.env`");
  });

  it.each((["fileRead", "fileWrite", "webAccess"] as const).flatMap((axis) => (["ask", "deny"] as const).map((level) => [axis, level] as const)))(
    "Code execution allow with %s %s: passes the names through, and retries then refuses an unreadable config",
    async (axis, level) => {
      const p = { ...allowAll, [axis]: level };
      const ok = await buildCodexExtras({ ...ctx({ proxyMode: "local" } as AgentSettings, route), getDefaultPermissions: () => p });
      expect(ok.configMcpServerNames).toEqual(["user-db", "callboard-tools", "computer_use"]);
      expect(ok.developerInstructions).toContain('not available in this chat: "user-db"');
      probe.calls = 0;
      probe.next = [{ route: "unknown", injectedOpenRouter: false, probeFailure: { kind: "config", message: "x" } }];
      await expect(
        buildCodexExtras({ ...ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined }), getDefaultPermissions: () => p }),
      ).rejects.toBeInstanceOf(CodexConfigUnreadableError);
      expect(probe.calls).toBe(1);
    },
  );

  it("an allow-all chat under a narrowing global cap probes and refuses an unreadable config, naming the setting", async () => {
    probe.next = [{ route: "unknown", injectedOpenRouter: false, probeFailure: { kind: "config", message: "x" } }];
    const attempt = buildCodexExtras({
      ...ctx({ proxyMode: "local", codexSandboxMode: "workspace-write" } as AgentSettings, { ...route, mcpServerNames: undefined }),
      getDefaultPermissions: () => allowAll,
    });
    await expect(attempt).rejects.toBeInstanceOf(CodexConfigUnreadableError);
    const message = await attempt.catch((error: Error) => error.message);
    expect(probe.calls).toBe(1);
    expect(message).toContain("global Codex sandbox setting (Settings → API → Codex) limits this chat below danger-full-access");
    expect(message).toContain("set the global Codex sandbox setting to danger-full-access");
    expect(message).not.toContain("File read, File write");
  });

  it("doesn't probe again when every axis is Allow", async () => {
    const extras = await buildCodexExtras({
      ...ctx({ proxyMode: "local" } as AgentSettings, { ...route, mcpServerNames: undefined }),
      getDefaultPermissions: () => allowAll,
    });
    expect(probe.calls).toBe(0);
    expect(extras.configMcpServerNames).toBeNull();
  });
});

describe("buildCodexExtras — protected control paths (Codex permission profile)", () => {
  const route: CodexExecutionRoute = { ...subRoute, subscriptionViaOpenRouter: false, endpoint: undefined, sandboxWorkspaceWrite: { networkAccess: true } };
  const withProbe = async <T>(answer: "supported" | "unsupported", fn: () => Promise<T>) => {
    const saved = process.env.CALLBOARD_TEST_CODEX_SANDBOX_PROBE;
    process.env.CALLBOARD_TEST_CODEX_SANDBOX_PROBE = answer;
    try {
      return await fn();
    } finally {
      process.env.CALLBOARD_TEST_CODEX_SANDBOX_PROBE = saved;
    }
  };

  it("probe passes: every protected path, in lexical and real form, plus the user's [sandbox_workspace_write]", async () => {
    const extras = await withProbe("supported", () => buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, route)));
    expect(extras.sandboxProfileUnavailable).toBeUndefined();
    expect(extras.protectedPaths?.workspaceWrite).toEqual({ networkAccess: true });
    expect(extras.protectedPaths?.paths).toEqual(
      expect.arrayContaining([`${process.env.CALLBOARD_DATA_DIR}/operator`, `${process.env.CALLBOARD_DATA_DIR}/chats`]),
    );
    expect(extras.protectedPaths?.readablePaths).toEqual(expect.arrayContaining([`${process.env.CALLBOARD_DATA_DIR}/custom-skills`]));
    expect(extras.protectedPaths?.paths).not.toContain(`${process.env.CALLBOARD_DATA_DIR}/custom-skills`);
  });

  it("probe fails: the legacy fallback, flagged", async () => {
    const extras = await withProbe("unsupported", () => buildCodexExtras(ctx({ proxyMode: "local" } as AgentSettings, route)));
    expect(extras.protectedPaths).toBeUndefined();
    expect(extras.sandboxProfileUnavailable).toBe(true);
  });
});

describe("dropProtectedWritableRoots — a user writable_roots entry can't reopen a protected path", () => {
  const data = process.env.CALLBOARD_DATA_DIR!;
  const scratch = mkdtempSync(join(tmpdir(), "ww-roots-"));
  mkdirSync(join(data, "operator"), { recursive: true });
  mkdirSync(join(scratch, "ok"), { recursive: true });
  symlinkSync(join(data, "operator"), join(scratch, "to-operator"));
  symlinkSync(data, join(scratch, "to-data"));

  it("drops a root inside, equal to, or reaching through a symlink a protected entry; keeps the rest; logs each once", () => {
    const roots = [join(data, "operator", "sub"), join(data, "chats"), join(scratch, "to-operator"), join(scratch, "to-data"), join(scratch, "ok"), data];
    logged.length = 0;
    const out = dropProtectedWritableRoots({ networkAccess: true, writableRoots: roots });
    // The data dir itself contains the entries by name, so their own `none` wins inside it: kept.
    expect(out).toEqual({ networkAccess: true, writableRoots: [join(scratch, "ok"), data] });
    expect(logged.filter((l) => l.includes("left out of Callboard's permission profile"))).toHaveLength(4);
    dropProtectedWritableRoots({ writableRoots: roots });
    expect(logged.filter((l) => l.includes("left out of Callboard's permission profile"))).toHaveLength(4); // once each
  });

  it("no roots left: the key goes, the rest of the table stays", () => {
    expect(dropProtectedWritableRoots({ excludeSlashTmp: true, writableRoots: [join(data, "jobs")] })).toEqual({ excludeSlashTmp: true });
    expect(dropProtectedWritableRoots(null)).toBeNull();
  });
});
