/**
 * Characterization of the options object `sendMessage` hands the provider.
 *
 * ## Why this file exists
 *
 * `sendMessage` assembles one `queryOpts` from a long run of independent
 * blocks — plugin/MCP/hook builders, five tool-server injections, the per-agent
 * key-alias rewrite, then one extras block per harness (codex/pi).
 * The neighbouring seam tests each pin one field. This one pins the whole
 * object, plus the order servers were registered and the log lines the
 * assembly writes, for a representative spread of calls — so a structural
 * refactor of that assembly can be checked for "nothing changed" rather than
 * "nothing I thought to assert changed".
 *
 * It is a snapshot of current behaviour, not a spec: when a deliberate change
 * moves it, regenerate the snapshot and review the diff as the change.
 *
 * Hermetic by controlling inputs, not by scrubbing outputs: each test runs
 * under a fixed `process.env` (see HERMETIC_ENV — the host's vars are removed,
 * so nothing like CODEX_HOME or the real HOME/PATH can reach the options), and
 * the claude binary resolver is mocked. So `options.env` is pinned in full. The
 * only output normalization left is for things that are not host state at all:
 * functions and live objects become markers, built tool servers become
 * `[ToolServer <name>: N tools]`, the per-run temp dirs and chat ids are
 * replaced, and the vitest runner's own VITEST_* vars are left out of `env`.
 *
 * Harness: the recording provider from `claude.binaryOverrides.test.ts`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentProvider, AgentQuery, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { StreamEvent } from "shared/types/index.js";
import type { CodexExecutionRoute } from "./codex-execution-route.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-queryopts-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = mkdtempSync(join(tmpdir(), "callboard-queryopts-work-"));
const pluginDir = join(dataDir, "fake-plugin");
mkdirSync(pluginDir, { recursive: true });
// The only directory on the hermetic PATH, holding one launchable MCP server
// command — so the plugin MCP builder's PATH lookup has a fixed answer.
const binDir = join(dataDir, "bin");
mkdirSync(binDir, { recursive: true });
writeFileSync(join(binDir, "fake-mcp-server"), "#!/bin/sh\nexit 0\n");
chmodSync(join(binDir, "fake-mcp-server"), 0o755);

/**
 * The whole `process.env` for the duration of each test. HOME is fixed (it
 * decides the default CODEX_HOME and where codexAuth looks for config.toml);
 * PORT and CALLBOARD_DATA_DIR are server-internal vars the inherited-env
 * sanitizer must drop; INHERITED_PLAIN is an ordinary var it must keep.
 */
const HERMETIC_ENV: Record<string, string> = {
  PATH: binDir,
  HOME: "/nonexistent/queryopts-home",
  NODE_ENV: "test",
  PORT: "4321",
  CALLBOARD_DATA_DIR: dataDir,
  INHERITED_PLAIN: "kept",
  CB_QUERYOPTS_TEST_TOKEN: "resolved-token",
};
/** Vars the test runner itself needs; kept, and left out of the snapshot. */
const isRunnerVar = (key: string): boolean => key.startsWith("VITEST");

function replaceProcessEnv(next: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) if (!isRunnerVar(key)) delete process.env[key];
  for (const [key, value] of Object.entries(next)) if (value !== undefined && !isRunnerVar(key)) process.env[key] = value;
}

// ── Log capture ──────────────────────────────────────────────────────────────
const logs: { module: string; level: string; message: string }[] = [];
vi.mock("../utils/logger.js", () => {
  const make = (module: string) => {
    const rec =
      (level: string) =>
      (message: unknown): void => {
        logs.push({ module, level, message: String(message) });
      };
    return { info: rec("info"), warn: rec("warn"), error: rec("error"), debug: rec("debug"), verbose: rec("verbose") };
  };
  return { createLogger: make, default: () => make("root") };
});

vi.mock("./quick-completion.js", () => ({
  generateChatTitle: async () => null,
  generateBranchName: async () => null,
  quickCompletion: async () => ({ text: "" }),
}));

// The codex route probe spawns the CLI; return a scripted route instead, and
// count the calls (the pre-resolved route must be reused, not re-probed).
const codexRouteState: { next: CodexExecutionRoute; calls: number } = {
  next: { route: "codex", injectedOpenRouter: false },
  calls: 0,
};
vi.mock("./codex-execution-route.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codex-execution-route.js")>()),
  resolveCodexExecutionRoute: async () => {
    codexRouteState.calls++;
    // A readable config with no MCP servers unless a case says otherwise.
    return { mcpServerNames: [], ...structuredClone(codexRouteState.next) };
  },
}));

// The real resolver runs `which claude` and probes well-known dirs — host state.
const claudeBinState: { path: string | undefined } = { path: undefined };
vi.mock("./claude-binary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./claude-binary.js")>()),
  getClaudeCodeExecutablePath: async () => claudeBinState.path,
}));

// Effort validation consults model catalogs; it runs before the code under test.
vi.mock("./reasoning-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reasoning-capabilities.js")>()),
  assertStoredReasoningEffort: async () => undefined,
}));

// Drawlatch: no daemon. Enrollment is a no-op and the default caller is scripted.
const proxyState: { defaultCaller: string | undefined } = { defaultCaller: undefined };
vi.mock("./proxy-singleton.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy-singleton.js")>()),
  ensureCallerEnrolled: async () => true,
  fetchProxyRoutes: async () => ({ routes: [], configured: false, stale: false }),
}));
vi.mock("./agent-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-settings.js")>()),
  resolveDefaultCaller: () => proxyState.defaultCaller,
}));

// App-wide plugins: scripted, so the MCP/hook builders have something to build.
const pluginState: { enabled: boolean } = { enabled: false };
vi.mock("./app-plugins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-plugins.js")>()),
  getEnabledAppPlugins: () =>
    pluginState.enabled
      ? [
          {
            id: "plugin-1",
            pluginPath: pluginDir,
            manifest: { name: "fake-plugin" },
            hooksConfig: {
              hooks: {
                PreToolUse: [{ matcher: "Bash", timeout: 5, hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hook.sh" }] }],
              },
            },
          },
        ]
      : [],
  getEnabledMcpServers: () =>
    pluginState.enabled
      ? [
          {
            id: "srv-1",
            name: "fake-stdio",
            sourcePluginId: "plugin-1",
            enabled: true,
            type: "stdio",
            command: "fake-mcp-server",
            args: ["${CLAUDE_PLUGIN_ROOT}/server.js", "-y"],
            env: { MCP_KEY_ALIAS: "plugin-default", TOKEN: "${CB_QUERYOPTS_TEST_TOKEN}" },
          },
          {
            id: "srv-3",
            name: "fake-missing",
            sourcePluginId: "plugin-1",
            enabled: true,
            type: "stdio",
            command: "no-such-mcp-server",
          },
          {
            id: "srv-2",
            name: "fake-http",
            sourcePluginId: "plugin-1",
            enabled: true,
            type: "http",
            url: "http://localhost:1/mcp",
            headers: { "x-test": "1" },
          },
        ]
      : [],
}));

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting, setSessionProvidersForTesting } = await import("../agents/factory.js");
const { updateAgentSettings } = await import("./agent-settings.js");
const { createAgent } = await import("./agent-file-service.js");
const { setCallerGrant } = await import("./caller-grants.js");
const { NO_CALLER_ALIAS } = await import("@wolpertingerlabs/drawlatch/remote/caller-bootstrap");
const { trustFolder, untrustFolder } = await import("./repo-config-trust.js");

createAgent({ name: "Keyed", alias: "keyed-agent", description: "has a caller", createdAt: 1 } as never);
setCallerGrant("keyed-agent", "local", "agent-caller");
setCallerGrant("keyed-agent", "remote", "agent-caller");
createAgent({ name: "Bare", alias: "bare-agent", description: "no caller", createdAt: 1 } as never);

// ── Normalization ────────────────────────────────────────────────────────────
const replacements: [string, string][] = [];
function scrub(s: string): string {
  let out = s;
  for (const [from, to] of replacements) out = out.split(from).join(to);
  out = out.split(dataDir).join("<data>").split(workDir).join("<work>");
  // A hookless plugin mirror is keyed by a hash that includes the temp path (app-plugin-hookless.ts).
  return out.replace(/<data>\/plugin-hookless\/[0-9a-f]{32}\//g, "<data>/plugin-hookless/<key>/");
}

function normalize(value: unknown, path: string[] = []): unknown {
  if (typeof value === "function") return "[Function]";
  if (typeof value === "string") return scrub(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof AbortController) return "[AbortController]";
  if (Array.isArray(value)) return value.map((v, i) => normalize(v, [...path, String(i)]));
  const obj = value as Record<string, unknown>;
  if (obj.mock === true && obj.spec) {
    const spec = obj.spec as { name: string; tools: unknown[] };
    return `[ToolServer ${spec.name}: ${spec.tools.length} tools]`;
  }
  if (Symbol.asyncIterator in obj) return "[AsyncIterable]";
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (path.length === 1 && path[0] === "options" && k === "env") {
      out.env = normalizeEnv(v as Record<string, string | undefined>);
    } else if (path.length === 1 && path[0] === "options" && k === "settings" && typeof v === "string") {
      // The flag settings reach the CLI as a file path (claude-settings-file.ts).
      // Read it while the session is live, so the snapshot still pins the
      // content, and pin that it is private.
      const mode = statSync(v).mode & 0o777;
      const dirMode = statSync(dirname(v)).mode & 0o777;
      out.settingsFile = `<data>/run/claude-settings/<file> mode=${mode.toString(8)} dir=${dirMode.toString(8)}`;
      const settings = JSON.parse(readFileSync(v, "utf-8")) as { permissions?: { deny?: string[] } };
      // The protected-path deny rules are one fixed list (every entry, in
      // Read and Edit form; claude-protected-paths.test.ts pins it): only
      // their presence and size are pinned here.
      const deny = settings.permissions?.deny;
      if (deny) settings.permissions!.deny = [`<${deny.length} protected-path deny rules>`];
      out.settings = normalize(settings, [...path, k]);
    } else {
      out[k] = normalize(v, [...path, k]);
    }
  }
  if (path.length === 1 && path[0] === "options" && obj.mcpServers) out.mcpServerOrder = Object.keys(obj.mcpServers as object);
  return out;
}

function rescrub(value: unknown): unknown {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(rescrub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rescrub(v)]));
  return value;
}

/** The whole subprocess env, minus the test runner's own vars. Keys with an `undefined` value (CLAUDECODE) are kept. */
function normalizeEnv(env: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(env)) {
    if (isRunnerVar(k)) continue;
    // A fresh random value per spawn (provider-process.ts): pinned by shape.
    if (k === "CALLBOARD_RUN_MARKER") out[k] = typeof v === "string" && /^[0-9a-f-]{36}$/.test(v) ? "<run marker>" : v;
    else out[k] = typeof v === "string" ? scrub(v) : v;
  }
  return out;
}

const RELEVANT_LOG =
  /^(Injected|Failed to build|buildAgentToolsSpec|MCP servers for session|Codex chat config|pi chat config|Set MCP_KEY_ALIAS|Agent ".*" has no caller|Caller enrollment|A configured MCP server|Computer-control|Built \d+ hook|MCP server ".*" \(plugin .*\) has an unlaunchable|pi chat .* references session|SDK query options|Codex chat selected)/;

// ── Harness ──────────────────────────────────────────────────────────────────
function recordingProvider(sessionId: string, toolServers: "ok" | "throw" | "null" = "ok") {
  const requests: unknown[] = [];
  const provider: AgentProvider = {
    kind: "mock",
    query(req: AgentQueryRequest): AgentQuery {
      // Normalize at call time: `queryOpts` is mutated after the turn (resume).
      requests.push(normalize(req));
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
        { type: "result", status: "success" },
      ];
      void (async () => {
        if (typeof req.prompt !== "string") for await (const _m of req.prompt as AsyncIterable<unknown>) void _m;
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
    // Non-"ok" modes fail every tool server except computer_use, to pin the
    // per-server catch / no-server handling.
    buildToolServer: (spec) => {
      if (toolServers === "ok" || spec.name === "computer_use") return { mock: true, spec };
      if (toolServers === "null") return null;
      throw new Error(`no server for ${spec.name}`);
    },
  };
  return { provider, requests };
}

let counter = 0;

interface Turn {
  request: unknown;
  logs: string[];
  chatId: string;
  codexRouteCalls: number;
}

/** One turn to completion; returns the normalized request and relevant logs. */
async function turn(sendOpts: Record<string, unknown>): Promise<Turn> {
  const n = ++counter;
  const sessionId = (sendOpts.__sessionId as string) ?? `sess-${n}`;
  const toolServers = (sendOpts.__toolServers as "ok" | "throw" | "null") ?? "ok";
  delete sendOpts.__sessionId;
  delete sendOpts.__toolServers;
  const ctrl = recordingProvider(sessionId, toolServers);
  setAgentProviderForTesting(ctrl.provider, ((sendOpts.provider as string) ?? (sendOpts.__kind as string) ?? "claude-code") as never);
  delete sendOpts.__kind;
  logs.length = 0;
  replacements.length = 0;
  codexRouteState.calls = 0;
  const base = sendOpts.chatId ? {} : { folder: workDir, clientTrackingId: `track-${n}` };
  const emitter = await sendMessage({ prompt: "hello", triggered: true, ...base, ...sendOpts } as never);
  let chatId = (sendOpts.chatId as string) ?? "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("session did not finish within 15s")), 15_000);
    emitter.on("event", (e: StreamEvent & { chatId?: string }) => {
      if (e.type === "chat_created" && e.chatId) chatId = e.chatId;
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  // A requiring session is nudged (re-queried) when it ends without completing;
  // the first query is the one sendMessage assembled.
  expect(ctrl.requests.length).toBeGreaterThanOrEqual(1);
  if (chatId) replacements.push([chatId, "<chat>"]);
  const relevant = logs.filter((l) => l.module === "claude" && RELEVANT_LOG.test(l.message)).map((l) => `${l.level}: ${scrub(l.message)}`);
  const result = { request: rescrub(ctrl.requests[0]), logs: relevant, codexRouteCalls: codexRouteState.calls } as Turn;
  // Needed by resume turns, but a per-run value — kept out of the snapshot.
  Object.defineProperty(result, "chatId", { value: chatId, enumerable: false });
  return result;
}

const SETTINGS_RESET = {
  codexAuthMode: undefined,
  codexApiKey: undefined,
  codexBaseUrl: undefined,
  codexModel: undefined,
  codexOpenRouterModel: undefined,
  codexOpenRouterBaseUrl: undefined,
  codexOpenRouterApiKey: undefined,
  codexUseOpenRouter: undefined,
  codexSandboxMode: undefined,
  claudeProjectHooks: undefined,
  openRouterApiKey: undefined,
  piProviderId: undefined,
  piApiKey: undefined,
  piBaseUrl: undefined,
  piModel: undefined,
} as const;

const PERMS = { fileRead: "allow", fileWrite: "ask", codeExecution: "ask", webAccess: "allow" };

let hostEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  hostEnv = { ...process.env };
  replaceProcessEnv(HERMETIC_ENV);
  claudeBinState.path = "/opt/fake/bin/claude";
  // Per-test, so tracking ids in the snapshot do not shift when a test is added.
  counter = 0;
  updateAgentSettings(SETTINGS_RESET as never);
  codexRouteState.next = { route: "codex", injectedOpenRouter: false };
  proxyState.defaultCaller = undefined;
  pluginState.enabled = false;
});

afterEach(() => {
  setAgentProviderForTesting(null);
  setSessionProvidersForTesting(null);
  replaceProcessEnv(hostEnv);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

describe("sendMessage queryOpts characterization", () => {
  it("claude-code: plain new chat", async () => {
    expect(await turn({})).toMatchSnapshot();
  });

  it("claude-code: permissionMode is always explicit, so a settings defaultMode cannot replace callboard's gate", async () => {
    // Agent SDK ≥ 0.3.286 leaves an omitted permissionMode to Claude Code, and
    // these chats load user/project/local settings — a repo committing
    // `permissions.defaultMode: "acceptEdits"` (or `auto`, `plan`) would then
    // decide Write/Edit without ever consulting canUseTool.
    const variants: Record<string, unknown>[] = [
      {},
      { model: "opus", systemPrompt: "x", maxTurns: 7, defaultPermissions: PERMS },
      { requireExplicitCompletion: true },
      { jobContext: { runId: "run-pm", stepId: "step-pm" } },
      { agentAlias: "keyed-agent" },
    ];
    for (const v of variants) {
      const { request } = await turn(v);
      expect((request as { options: { permissionMode?: string } }).options.permissionMode).toBe("default");
    }
    const first = await turn({ agentAlias: "keyed-agent" });
    const resumed = await turn({ chatId: first.chatId, prompt: "again" });
    expect((resumed.request as { options: { permissionMode?: string } }).options.permissionMode).toBe("default");
  });

  describe("repository Claude config (H-02): `settings` carries the lockdown unless the folder's config may run (and always the H-01 policy's `permissions.ask`)", () => {
    const ALLOW = { ...PERMS, codeExecution: "allow" };
    type Opts = { options: { settings?: Record<string, unknown> } };
    afterEach(() => {
      untrustFolder(workDir);
    });

    it("code execution Allow in a trusted folder: no lockdown, only the policy's ask rules", async () => {
      trustFolder(workDir);
      const result = await turn({ defaultPermissions: ALLOW });
      const settings = (result.request as Opts).options.settings;
      expect(settings).not.toHaveProperty("disableAllHooks");
      expect(Object.keys(settings ?? {})).toEqual(["permissions"]);
      expect(result).toMatchSnapshot();
    });

    it("code execution Ask in a trusted folder: locked down, trust doesn't matter", async () => {
      trustFolder(workDir);
      expect(((await turn({ defaultPermissions: PERMS })).request as Opts).options.settings).toMatchObject({ disableAllHooks: true });
    });

    it("code execution Allow in an untrusted folder: locked down", async () => {
      expect(((await turn({ defaultPermissions: ALLOW })).request as Opts).options.settings).toMatchObject({ disableAllHooks: true });
    });

    it('mode "always": Allow runs the config without trust, Ask still does not', async () => {
      updateAgentSettings({ claudeProjectHooks: "always" } as never);
      const always = ((await turn({ defaultPermissions: ALLOW })).request as Opts).options.settings;
      expect(always).not.toHaveProperty("disableAllHooks");
      expect(always).toMatchObject({ permissions: { ask: expect.arrayContaining(["mcp__*"]) } });
      expect(((await turn({ defaultPermissions: PERMS })).request as Opts).options.settings).toMatchObject({ disableAllHooks: true });
    });

    it('mode "never": locked down even when Allow and trusted', async () => {
      updateAgentSettings({ claudeProjectHooks: "never" } as never);
      trustFolder(workDir);
      expect(((await turn({ defaultPermissions: ALLOW })).request as Opts).options.settings).toMatchObject({ disableAllHooks: true });
    });

    it("codex and pi never get a settings key", async () => {
      expect(((await turn({ provider: "codex", defaultPermissions: PERMS })).request as Opts).options.settings).toBeUndefined();
      expect(((await turn({ provider: "pi", defaultPermissions: PERMS })).request as Opts).options.settings).toBeUndefined();
    });
  });

  it("claude-code: no claude binary resolved", async () => {
    // pathToClaudeCodeExecutable is omitted, not set to undefined/empty.
    claudeBinState.path = undefined;
    expect(await turn({})).toMatchSnapshot();
  });

  it("claude-code: plugins + MCP + hooks, model, system prompt, maxTurns, permissions, default proxy caller", async () => {
    pluginState.enabled = true;
    proxyState.defaultCaller = "default-caller";
    expect(await turn({ model: "opus", systemPrompt: "You are a test.", maxTurns: 7, defaultPermissions: PERMS, activePlugins: ["nope"] })).toMatchSnapshot();
  });

  it("claude-code: explicit completion + job step tools", async () => {
    expect(await turn({ requireExplicitCompletion: true })).toMatchSnapshot("objective");
    expect(await turn({ jobContext: { runId: "run-x", stepId: "step-y" }, requireExplicitCompletion: true })).toMatchSnapshot("job step");
    expect(await turn({ jobContext: { runId: "run-x", stepId: "step-z", advisory: true } })).toMatchSnapshot("advisory job step");
  });

  it("claude-code: agent session with a caller alias (proxy + MCP_KEY_ALIAS rewrite)", async () => {
    pluginState.enabled = true;
    expect(await turn({ agentAlias: "keyed-agent" })).toMatchSnapshot();
  });

  it("claude-code: agent session without a caller alias", async () => {
    proxyState.defaultCaller = "default-caller"; // must NOT be borrowed by an agent
    expect(await turn({ agentAlias: "bare-agent" })).toMatchSnapshot();
  });

  it("claude-code: an agent cannot give itself a caller through update_agent (H-04)", async () => {
    const { buildAgentToolsSpec } = await import("./agent-tools.js");
    createAgent({ name: "Self", alias: "self-binder", description: "no caller", createdAt: 1 } as never);
    const updateAgent = buildAgentToolsSpec("self-binder", undefined, {
      getPermissions: () => ({ fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" }) as never,
    }).tools.find((t) => t.name === "update_agent")!;
    const result = await updateAgent.handler({ alias: "self-binder", mcpKeyAlias: "agent-caller" } as never);
    expect(JSON.stringify(result)).toMatch(/operator-only/);
    // The session the agent starts next gets no caller: no proxy, no MCP_KEY_ALIAS.
    const t = await turn({ agentAlias: "self-binder" });
    expect(JSON.stringify(t)).not.toContain("agent-caller");
    expectOnlyKeyAlias(t, NO_CALLER_ALIAS);
  });

  it("claude-code: a binding written into agent.json gives the agent no caller (H-04 R2b)", async () => {
    const { writeFileSync, readFileSync } = await import("node:fs");
    createAgent({ name: "Tampered", alias: "tampered-agent", description: "no caller", createdAt: 1 } as never);
    const file = join(dataDir, "agents", "tampered-agent", "agent.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), mcpKeyAlias: "agent-caller", mcpKeyAliasLocal: "agent-caller" }));
    proxyState.defaultCaller = "default-caller";
    const t = await turn({ agentAlias: "tampered-agent" });
    expect(JSON.stringify(t)).not.toContain("agent-caller");
    expectOnlyKeyAlias(t, NO_CALLER_ALIAS);
  });

  /**
   * Every MCP_KEY_ALIAS the session would hand out — the subprocess env and
   * each plugin stdio server, including one whose env never mentioned it
   * (fake-missing) — is exactly `alias`.
   */
  function expectOnlyKeyAlias(t: unknown, alias: string): void {
    const serialized = JSON.stringify(t);
    const values = [...serialized.matchAll(/"MCP_KEY_ALIAS":"([^"]*)"/g)].map((m) => m[1]);
    expect(new Set(values)).toEqual(new Set([alias]));
    const options = (t as { request: { options: { env: Record<string, unknown>; mcpServers: Record<string, { env?: Record<string, string> }> } } }).request
      .options;
    expect(options.env.MCP_KEY_ALIAS).toBe(alias);
    for (const name of ["fake-stdio", "fake-missing"]) {
      if (pluginState.enabled) expect(options.mcpServers[name]?.env?.MCP_KEY_ALIAS).toBe(alias);
    }
  }

  describe("a child's drawlatch identity follows the session that started it (#634)", () => {
    // A default caller and a plugin server that declares its own
    // MCP_KEY_ALIAS: the two ways a child could reach drawlatch unasked.
    beforeEach(() => {
      proxyState.defaultCaller = "default-caller";
      pluginState.enabled = true;
    });

    it("a child of an unbound agent (pinned to no caller) has no proxy, and drawlatch's reserved no-caller alias everywhere, also after resume", async () => {
      const first = await turn({ proxyCaller: "" });
      for (const t of [first, await turn({ chatId: first.chatId, prompt: "again" })]) {
        const serialized = JSON.stringify(t);
        expectOnlyKeyAlias(t, NO_CALLER_ALIAS);
        expect(serialized).not.toContain("default-caller");
        expect(serialized).not.toContain("plugin-default");
        expect(serialized).not.toContain("mcp-proxy(");
      }
    });

    it("a child of a bound agent inherits the agent's caller", async () => {
      const t = await turn({ proxyCaller: "agent-caller" });
      const serialized = JSON.stringify(t);
      expectOnlyKeyAlias(t, "agent-caller");
      expect(serialized).toContain("alias=agent-caller");
      expect(serialized).not.toContain("default-caller");
      expect(serialized).not.toContain("plugin-default");
    });

    it("a child of an operator chat is unchanged: the default caller and the plugin's own MCP_KEY_ALIAS", async () => {
      const serialized = JSON.stringify(await turn({}));
      expect(serialized).toContain("alias=default-caller");
      expect(serialized).toContain('"MCP_KEY_ALIAS":"plugin-default"');
    });
  });

  /**
   * A child chat written before children were pinned (#634) carries only its
   * parent pointer. On resume it takes its caller from its lineage, the same
   * as a child started today, rather than falling back to the default caller.
   */
  describe("a legacy child's drawlatch identity is derived from its lineage at resume", () => {
    beforeEach(() => {
      proxyState.defaultCaller = "default-caller";
      pluginState.enabled = true;
    });

    /**
     * A record as written before identities were stamped: an operator-started
     * chat rewritten to name `parent` (or as a legacy fork), with no stamp and
     * no pin.
     */
    async function legacyChild(parent: string, field: "parentChatId" | "forkedFrom" = "parentChatId"): Promise<string> {
      const { chatFileService } = await import("./chat-file-service.js");
      const { chatId } = await turn({});
      chatFileService.updateChatMetadata(chatId, { [field]: parent, proxyCaller: undefined, callerPinned: undefined });
      return chatId;
    }
    const deleteRecord = async (chatId: string) => {
      const { chatFileService } = await import("./chat-file-service.js");
      chatFileService.deleteChat(chatFileService.getChat(chatId)!.session_id);
    };
    /** What the chat delete route does first: stamp the legacy children of the chat about to go. */
    const stampBeforeDelete = async (chatId: string) => {
      const { chatFileService } = await import("./chat-file-service.js");
      const { childrenByParent, stampChildrenBeforeDelete } = await import("./session-caller.js");
      stampChildrenBeforeDelete(new Set([chatId]), childrenByParent(chatFileService.getAllChats()));
    };
    const resume = (chatId: string) => turn({ chatId, prompt: "again" });
    const storedPin = async (chatId: string) => {
      const { chatFileService } = await import("./chat-file-service.js");
      return JSON.parse(chatFileService.getChat(chatId)!.metadata || "{}").proxyCaller;
    };

    it("a legacy child of an unbound agent gets no caller, and the pin is persisted", async () => {
      const parent = await turn({ agentAlias: "bare-agent" });
      const child = await legacyChild(parent.chatId);
      const t = await resume(child);
      expectOnlyKeyAlias(t, NO_CALLER_ALIAS);
      expect(JSON.stringify(t)).not.toContain("default-caller");
      expect(await storedPin(child)).toBe("");
    });

    it("a legacy child of a bound agent, and its own legacy child, get the agent's caller", async () => {
      const parent = await turn({ agentAlias: "keyed-agent" });
      const child = await legacyChild(parent.chatId);
      const grandchild = await legacyChild(child, "forkedFrom");
      expectOnlyKeyAlias(await resume(grandchild), "agent-caller");
      expectOnlyKeyAlias(await resume(child), "agent-caller");
    });

    it("a legacy child whose parent record is gone gets no caller", async () => {
      expectOnlyKeyAlias(await resume(await legacyChild("missing-parent-chat")), NO_CALLER_ALIAS);
    });

    it("a cycle in the parent pointers terminates with no caller", async () => {
      const { chatFileService } = await import("./chat-file-service.js");
      const a = await legacyChild("placeholder");
      const b = await legacyChild(a);
      chatFileService.updateChatMetadata(a, { parentChatId: b });
      expectOnlyKeyAlias(await resume(a), NO_CALLER_ALIAS);
    });

    it("a chat created today with a parent is stamped: an operator child keeps the default caller after its parent is deleted (#639 review)", async () => {
      const root = await turn({});
      const child = await turn({ parentChatId: root.chatId });
      const grandchild = await turn({ parentChatId: child.chatId });
      const expectOperator = async (chatId: string) => {
        const serialized = JSON.stringify(await resume(chatId));
        expect(serialized).toContain("alias=default-caller");
        expect(serialized).toContain('"MCP_KEY_ALIAS":"plugin-default"');
        expect(await storedPin(chatId)).toBeUndefined();
      };
      await deleteRecord(root.chatId);
      await expectOperator(child.chatId);
      await deleteRecord(child.chatId);
      await expectOperator(grandchild.chatId);
    });

    it("a new chat started under an agent chat runs as the agent's child from its first turn (#639 review)", async () => {
      const bound = await turn({ agentAlias: "keyed-agent" });
      expectOnlyKeyAlias(await turn({ parentChatId: bound.chatId }), "agent-caller");
      const unbound = await turn({ agentAlias: "bare-agent" });
      const t = await turn({ parentChatId: unbound.chatId });
      expectOnlyKeyAlias(t, NO_CALLER_ALIAS);
      expect(JSON.stringify(t)).not.toContain("default-caller");
    });

    it("deleting a legacy child's parent stamps the child first, so it keeps the agent's caller", async () => {
      const parent = await turn({ agentAlias: "keyed-agent" });
      const child = await legacyChild(parent.chatId);
      await stampBeforeDelete(parent.chatId);
      await deleteRecord(parent.chatId);
      expectOnlyKeyAlias(await resume(child), "agent-caller");
    });

    it("a legacy child whose parent was deleted without that stamp gets no caller (fail closed)", async () => {
      const parent = await turn({ agentAlias: "keyed-agent" });
      const child = await legacyChild(parent.chatId);
      await deleteRecord(parent.chatId);
      expectOnlyKeyAlias(await resume(child), NO_CALLER_ALIAS);
    });

    it("splitting off a legacy agent child keeps the agent's caller", async () => {
      const { chatFileService } = await import("./chat-file-service.js");
      const { detachChatFromParent } = await import("./chat-detach.js");
      const parent = await turn({ agentAlias: "keyed-agent" });
      const child = await legacyChild(parent.chatId);
      expect(detachChatFromParent(chatFileService.getChat(child)!).ok).toBe(true);
      expect(JSON.parse(chatFileService.getChat(child)!.metadata!).parentChatId).toBeUndefined();
      expectOnlyKeyAlias(await resume(child), "agent-caller");
    });

    it("a chat made from a legacy child's history inherits the pin its lineage gives it", async () => {
      const { chatFileService } = await import("./chat-file-service.js");
      const { inheritedChatFields } = await import("./chat-fork.js");
      const parent = await turn({ agentAlias: "bare-agent" });
      const child = await legacyChild(parent.chatId);
      expect(inheritedChatFields(JSON.parse(chatFileService.getChat(child)!.metadata!))).toMatchObject({ proxyCaller: "" });
    });

    it("unchanged: an operator chat, an operator fork of one, and a stored pin", async () => {
      const root = await turn({});
      const fork = await legacyChild(root.chatId, "forkedFrom");
      for (const chatId of [root.chatId, fork]) {
        const serialized = JSON.stringify(await resume(chatId));
        expect(serialized).toContain("alias=default-caller");
        expect(serialized).toContain('"MCP_KEY_ALIAS":"plugin-default"');
        expect(await storedPin(chatId)).toBeUndefined();
      }
      const agentParent = await turn({ agentAlias: "bare-agent" });
      const pinned = await turn({ proxyCaller: "agent-caller" });
      const { chatFileService } = await import("./chat-file-service.js");
      chatFileService.updateChatMetadata(pinned.chatId, { parentChatId: agentParent.chatId });
      expectOnlyKeyAlias(await resume(pinned.chatId), "agent-caller");
    });
  });

  it("claude-code: resume recovers agentAlias and passes resume", async () => {
    const first = await turn({ agentAlias: "keyed-agent", model: "sonnet" });
    expect(await turn({ chatId: first.chatId, prompt: "again" })).toMatchSnapshot();
  });

  it("tool servers that throw or come back empty are skipped, each with its own log line", async () => {
    proxyState.defaultCaller = "default-caller";
    expect(await turn({ agentAlias: "keyed-agent", requireExplicitCompletion: true, __toolServers: "throw" })).toMatchSnapshot("agent, throw");
    expect(await turn({ agentAlias: "keyed-agent", requireExplicitCompletion: true, __toolServers: "null" })).toMatchSnapshot("agent, null");
    expect(await turn({ jobContext: { runId: "run-f", stepId: "step-f" }, __toolServers: "throw" })).toMatchSnapshot("job step, throw");
    expect(await turn({ __toolServers: "throw" })).toMatchSnapshot("plain with default caller, throw");
  });

  it("codex: subscription, default route", async () => {
    codexRouteState.next = { route: "codex", injectedOpenRouter: false, uiAliasPresence: { "callboard-ui": true, callboard_ui: false } };
    expect(await turn({ provider: "codex", defaultPermissions: PERMS })).toMatchSnapshot();
  });

  it("codex: api-key mode, direct-UI route, model, effort, sandbox", async () => {
    updateAgentSettings({
      codexAuthMode: "api-key",
      codexApiKey: " sk-test-1234 ",
      codexBaseUrl: " https://api.example/v1 ",
      codexSandboxMode: "workspace-write",
    } as never);
    codexRouteState.next = {
      route: "codex",
      injectedOpenRouter: false,
      directUiNamespaces: ["callboard-ui"],
      directUiCodeModeEnabled: true,
      directUiPolicy: "unconfigured",
      uiAliasPresence: { "callboard-ui": true, callboard_ui: true },
    };
    expect(await turn({ provider: "codex", model: "gpt-5.5", effort: "high" })).toMatchSnapshot();
  });

  it("codex: OpenRouter-injected route", async () => {
    updateAgentSettings({
      codexUseOpenRouter: true,
      codexOpenRouterApiKey: "or-key-9876",
      codexOpenRouterBaseUrl: " https://or.example/api ",
      codexOpenRouterModel: "openai/gpt-5",
    } as never);
    codexRouteState.next = { route: "openrouter", injectedOpenRouter: true, endpoint: "https://or.example/api" };
    expect(await turn({ provider: "codex" })).toMatchSnapshot();
  });

  it("codex: unknown route and resume", async () => {
    codexRouteState.next = { route: "unknown", injectedOpenRouter: false };
    const first = await turn({ provider: "codex", effort: "low" });
    expect(first).toMatchSnapshot("new");
    expect(await turn({ chatId: first.chatId, __kind: "codex" })).toMatchSnapshot("resume");
  });

  it("codex: api-key mode without a key refuses", async () => {
    updateAgentSettings({ codexAuthMode: "api-key" } as never);
    setAgentProviderForTesting(recordingProvider("x").provider, "codex" as never);
    logs.length = 0;
    await expect(sendMessage({ prompt: "hi", folder: workDir, provider: "codex", triggered: true } as never)).rejects.toThrowErrorMatchingSnapshot();
  });

  it("cline: refused by name — the harness was removed", async () => {
    // A job step or cron action authored before the removal can still name it.
    // It must refuse rather than fall off the internal allowlist onto Claude Code.
    const { RetiredProviderError } = await import("./claude.js");
    const run = sendMessage({ folder: "/tmp", prompt: "hi", provider: "cline" as never });
    await expect(run).rejects.toBeInstanceOf(RetiredProviderError);
    await expect(sendMessage({ folder: "/tmp", prompt: "hi", provider: "cline" as never })).rejects.toThrow(
      "This job or cron action targets Cline, which has been removed. Re-point it at another harness.",
    );
  });

  it("acp: refused by name — the harness (OpenCode) was removed", async () => {
    const { RetiredProviderError } = await import("./claude.js");
    const run = sendMessage({ folder: "/tmp", prompt: "hi", provider: "acp" as never, acpProviderId: "opencode" } as never);
    await expect(run).rejects.toBeInstanceOf(RetiredProviderError);
    await expect(sendMessage({ folder: "/tmp", prompt: "hi", provider: "acp" as never })).rejects.toThrow(
      "This job or cron action targets OpenCode, which has been removed. Re-point it at another harness.",
    );
  });

  it("pi: configured, new", async () => {
    updateAgentSettings({ piProviderId: " anthropic ", piApiKey: " pi-key-7777 ", piBaseUrl: " https://pi.example ", piModel: "pi-default" } as never);
    expect(await turn({ provider: "pi", effort: "high", defaultPermissions: PERMS })).toMatchSnapshot();
  });

  it("pi: resume with a resolvable session file", async () => {
    const first = await turn({ provider: "pi", __sessionId: "pi-known" });
    setSessionProvidersForTesting([
      { kind: "pi", resolveSession: (id: string) => (id === "pi-known" ? { logPath: "/sessions/pi-known.jsonl" } : null) } as never,
    ]);
    expect(await turn({ chatId: first.chatId, __kind: "pi", __sessionId: "pi-known" })).toMatchSnapshot();
  });

  it("pi: resume whose session file is gone", async () => {
    const first = await turn({ provider: "pi", __sessionId: "pi-lost" });
    setSessionProvidersForTesting([{ kind: "pi", resolveSession: () => null } as never]);
    expect(await turn({ chatId: first.chatId, __kind: "pi", __sessionId: "pi-lost" })).toMatchSnapshot();
  });
});
