/**
 * App-plugin hooks (H-05, M-08), at the production seam: a real
 * `app-plugins.json` in a temp data dir, `sendMessage` with the mock provider.
 *
 * - A space's plugin list scopes a plugin's hooks exactly as it scopes the
 *   plugin's descriptor and MCP servers (one helper asserts the three agree).
 * - A hook command runs in the chat's folder, with the agent's filtered
 *   environment (no daemon secrets), `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PROJECT_DIR`.
 * - Exit 2 blocks; any other failure throws, so the SDK applies the matcher's
 *   `onFailure`: always set on PreToolUse, `"block"` unless the plugin says
 *   `"continue"` (unknown means "block"); other events keep the SDK default.
 * - The SDK's matcher timeout outlasts every hook's own, so our kill fires first.
 * - PermissionRequest hooks are not SDK hooks (they run in canUseTool:
 *   claude-session-options.permissionGate.test.ts), and only Claude Code chats
 *   get that gate.
 * - Code execution Deny does not turn an in-scope plugin's hooks off.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentEvent } from "../agents/ports/events.js";
import type { StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-pluginhooks-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = realpathSync(mkdtempSync(join(tmpdir(), "callboard-pluginhooks-work-")));
const pluginRoot = mkdtempSync(join(tmpdir(), "callboard-pluginhooks-plugins-"));

const { sendMessage } = await import("./claude.js");
const { buildHookOptions } = await import("./claude-session-options.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { MockAgentProvider } = await import("../agents/adapters/mock/MockAgentProvider.js");
const { createSpace } = await import("./space-store.js");
const { sanitizeInheritedAgentEnv } = await import("../agents/agentEnvPolicy.js");

type Matcher = { matcher?: string; hooks: { type: string; command?: string; timeout?: number }[]; timeout?: number; onFailure?: unknown };
type PluginSpec = { id: string; hooks?: Record<string, Matcher[]> };

/** Write `app-plugins.json` with these plugins, each enabled with one stdio MCP server named after it. */
function writePlugins(specs: PluginSpec[]): void {
  const plugins = specs.map((spec) => {
    const pluginPath = join(pluginRoot, spec.id);
    mkdirSync(pluginPath, { recursive: true });
    return {
      id: spec.id,
      pluginPath,
      marketplacePath: join(pluginRoot, "marketplace.json"),
      scanRoot: pluginRoot,
      manifest: { name: `plugin-${spec.id}` },
      commands: [],
      enabled: true,
      mcpServers: [{ id: `${spec.id}-mcp`, name: `mcp-${spec.id}`, sourcePluginId: spec.id, enabled: true, type: "stdio", command: "/bin/true", args: [] }],
      ...(spec.hooks && { hooksConfig: { hooks: spec.hooks } }),
    };
  });
  writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins }));
}

const preToolUse = (command: string, extra: Partial<Matcher> = {}): Record<string, Matcher[]> => ({
  PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }], ...extra }],
});

let counter = 0;
async function run(opts: Record<string, unknown>, kind?: "claude-code" | "pi"): Promise<Record<string, any>> {
  const sessionId = `pluginhooks-sess-${++counter}`;
  const events: AgentEvent[] = [
    { type: "session_started", sessionId },
    { type: "text", content: "ok" },
    { type: "result", status: "success" },
  ];
  const provider = new MockAgentProvider({ events });
  setAgentProviderForTesting(provider, kind);
  const emitter = await sendMessage({ prompt: "go", folder: workDir, ...opts } as never);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("session did not finish within 10s")), 10_000);
    emitter.on("event", (e: StreamEvent) => {
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return (provider.queryRecords[0].request as any).options;
}

/** Which plugins (by id) the session got descriptors, MCP servers and hooks from. They must agree. */
async function pluginSets(options: Record<string, any>): Promise<string[]> {
  const fromDescriptors = ((options.plugins ?? []) as { name: string }[])
    .map((p) => p.name)
    .filter((n) => n.startsWith("plugin-"))
    .map((n) => n.slice("plugin-".length))
    .sort();
  const fromMcp = Object.keys(options.mcpServers ?? {})
    .filter((n) => n.startsWith("mcp-"))
    .map((n) => n.slice("mcp-".length))
    .sort();
  // Each plugin's hook prints its own id.
  const fromHooks: string[] = [];
  for (const m of (options.hooks?.PreToolUse ?? []) as { hooks: ((...a: unknown[]) => Promise<any>)[] }[]) {
    for (const hook of m.hooks) {
      const out = await hook({ hook_event_name: "PreToolUse" }, undefined, { signal: new AbortController().signal });
      fromHooks.push(out.systemMessage);
    }
  }
  fromHooks.sort();
  expect(fromMcp).toEqual(fromDescriptors);
  expect(fromHooks).toEqual(fromDescriptors);
  return fromDescriptors;
}

const idHook = (id: string) => preToolUse(`printf '{"systemMessage":"${id}"}'`);

afterEach(() => setAgentProviderForTesting(null));
afterAll(() => {
  for (const dir of [dataDir, workDir, pluginRoot]) rmSync(dir, { recursive: true, force: true });
});

describe("app-plugin hooks follow the space's plugin scope (H-05)", () => {
  it("descriptors, MCP servers and hooks all come from the same plugins", async () => {
    writePlugins([
      { id: "a", hooks: idHook("a") },
      { id: "b", hooks: idHook("b") },
    ]);
    const onlyA = createSpace({ name: "Only A", agentScope: { plugins: ["a"] } });
    const none = createSpace({ name: "None", agentScope: { plugins: [] } });
    const open = createSpace({ name: "Open" });

    expect(await pluginSets(await run({ spaceId: onlyA.id }))).toEqual(["a"]);
    expect(await pluginSets(await run({ spaceId: open.id }))).toEqual(["a", "b"]);
    const noneOpts = await run({ spaceId: none.id });
    expect(await pluginSets(noneOpts)).toEqual([]);
    expect(noneOpts.hooks).toBeUndefined();
  });

  it("code execution Deny keeps an in-scope plugin's hooks (product decision: guards stay on)", async () => {
    writePlugins([{ id: "a", hooks: idHook("a") }]);
    const options = await run({ defaultPermissions: { fileRead: "allow", fileWrite: "allow", codeExecution: "deny", webAccess: "allow" } });
    expect(await pluginSets(options)).toEqual(["a"]);
  });
});

/** The first PreToolUse callback built from these hooks, in `cwd`. */
function firstHook(hooks: Record<string, Matcher[]>, event = "PreToolUse", hookAskOverride?: { reason: string }) {
  writePlugins([{ id: "solo", hooks }]);
  const built = buildHookOptions({ cwd: workDir, hookAskOverride }) as Record<string, any>;
  return {
    matcher: built[event][0],
    call: (signal = new AbortController().signal) => built[event][0].hooks[0]({ hook_event_name: event }, "tu_1", { signal }),
  };
}

describe("hook command environment and folder", () => {
  it("runs in the chat folder without daemon secrets", async () => {
    const planted = {
      AUTH_PASSWORD_HASH: "secret-hash-value",
      DRAWLATCH_PORT: "9999",
      CALLBOARD_SANDBOX_DESKTOP_TOKEN: "sandbox-desktop-token-value",
      // Not on the agent list: the hook env's CALLBOARD_ prefix rule is what keeps it out.
      CALLBOARD_SOME_FUTURE_SETTING: "future",
    };
    const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
    Object.assign(process.env, planted);
    try {
      const { call } = firstHook(
        preToolUse(`node -e 'process.stdout.write(JSON.stringify({ systemMessage: JSON.stringify({ env: process.env, cwd: process.cwd() }) }))'`),
      );
      const out = await call();
      const seen = JSON.parse(out.systemMessage) as { env: Record<string, string>; cwd: string };
      expect(seen.cwd).toBe(workDir);
      expect(seen.env.AUTH_PASSWORD_HASH).toBeUndefined();
      expect(seen.env.DRAWLATCH_PORT).toBeUndefined();
      expect(seen.env.CALLBOARD_DATA_DIR).toBeUndefined();
      expect(seen.env.CALLBOARD_SANDBOX_DESKTOP_TOKEN).toBeUndefined();
      expect(seen.env.CALLBOARD_SOME_FUTURE_SETTING).toBeUndefined();
      expect(Object.keys(seen.env).filter((k) => k.startsWith("CALLBOARD_"))).toEqual([]);
      expect(sanitizeInheritedAgentEnv(process.env).CALLBOARD_SOME_FUTURE_SETTING).toBe("future");
      expect(seen.env.CLAUDECODE).toBeUndefined();
      expect(seen.env.CLAUDE_PLUGIN_ROOT).toBe(join(pluginRoot, "solo"));
      expect(seen.env.CLAUDE_PROJECT_DIR).toBe(workDir);
      expect(seen.env.PATH).toBe(process.env.PATH);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("hook results and failures (M-08)", () => {
  it("exit 0 with plain text or nothing is no decision", async () => {
    expect(await firstHook(preToolUse("echo hello")).call()).toEqual({});
    expect(await firstHook(preToolUse("true")).call()).toEqual({});
  });

  it("valid JSON passes through, and ask still reaches canUseTool's override", async () => {
    const override = { reason: "" };
    const { call } = firstHook(
      preToolUse(`printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"check this"}}'`),
      "PreToolUse",
      override,
    );
    expect(await call()).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "check this" } });
    expect(override.reason).toBe("check this");
  });

  it("exit 2 blocks with stderr as the reason", async () => {
    expect(await firstHook(preToolUse("echo 'not here' >&2; exit 2")).call()).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not here" },
    });
    const prompt = firstHook({ UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo nope >&2; exit 2" }] }] }, "UserPromptSubmit");
    expect(await prompt.call()).toEqual({ decision: "block", reason: "nope" });
  });

  it("PermissionRequest hooks are not registered with the SDK", () => {
    writePlugins([{ id: "solo", hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: "exit 2" }] }], ...preToolUse("true") } }]);
    const built = buildHookOptions({ cwd: workDir }) as Record<string, unknown>;
    expect(Object.keys(built)).toEqual(["PreToolUse"]);
  });

  it.each([
    ["a non-zero exit", "exit 1", /exited with code 1/],
    ["malformed JSON", "echo '{bad'", /malformed output/],
    ["JSON with trailing text", `echo '{"a":1} and more'`, /malformed output/],
    ["output over the buffer", "head -c 2000000 /dev/zero | tr '\\0' a", /more output than callboard reads/],
    ["a command execFile refuses outright (NUL byte)", "true\0false", /could not run/],
  ])("%s throws, so the SDK applies onFailure", async (_what, command, message) => {
    await expect(firstHook(preToolUse(command)).call()).rejects.toThrow(message);
  });

  it("a spawn error throws", async () => {
    writePlugins([{ id: "solo", hooks: preToolUse("true") }]);
    const hook = (buildHookOptions({ cwd: join(workDir, "missing") }) as any).PreToolUse[0].hooks[0];
    await expect(hook({ hook_event_name: "PreToolUse" }, undefined, { signal: new AbortController().signal })).rejects.toThrow(/could not run \(ENOENT\)/);
  });

  it("a timeout throws", async () => {
    writePlugins([{ id: "slow", hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "sleep 5", timeout: 0.2 }] }] } }]);
    const hook = (buildHookOptions({ cwd: workDir }) as any).PreToolUse[0].hooks[0];
    await expect(hook({ hook_event_name: "PreToolUse" }, undefined, { signal: new AbortController().signal })).rejects.toThrow(/timed out/);
  }, 15_000);

  it("an abort throws once and kills the command", async () => {
    const { call } = firstHook(preToolUse("sleep 5"));
    const controller = new AbortController();
    const pending = call(controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow(/aborted/);
    const already = new AbortController();
    already.abort();
    await expect(call(already.signal)).rejects.toThrow(/aborted/);
  }, 15_000);

  it("PreToolUse onFailure: unset and unknown are block; explicit values pass through; other events keep the SDK default", () => {
    expect(firstHook(preToolUse("true")).matcher.onFailure).toBe("block");
    expect(firstHook(preToolUse("true", { onFailure: "block" })).matcher.onFailure).toBe("block");
    expect(firstHook(preToolUse("true", { onFailure: "continue" })).matcher.onFailure).toBe("continue");
    expect(firstHook(preToolUse("true", { onFailure: "explode" })).matcher.onFailure).toBe("block");
    const post = { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] };
    expect(firstHook(post, "PostToolUse").matcher).not.toHaveProperty("onFailure");
    expect(firstHook({ UserPromptSubmit: [{ hooks: [{ type: "command", command: "true" }] }] }, "UserPromptSubmit").matcher).not.toHaveProperty("onFailure");
  });

  it("the SDK's matcher timeout is the longest hook timeout plus 5 s", () => {
    expect(firstHook(preToolUse("true")).matcher.timeout).toBe(65);
    expect(firstHook(preToolUse("true", { timeout: 10 })).matcher.timeout).toBe(15);
    const mixed = {
      PreToolUse: [
        {
          matcher: "Bash",
          timeout: 10,
          hooks: [
            { type: "command", command: "true", timeout: 3 },
            { type: "command", command: "true", timeout: 30 },
            { type: "command", command: "true" },
          ],
        },
      ],
    };
    expect(firstHook(mixed).matcher.timeout).toBe(35);
    // 0 is not "no timeout": it counts as unset (default 60 s), so the SDK's timer is 65 s, not 5 s.
    expect(firstHook(preToolUse("true", { timeout: 0 })).matcher.timeout).toBe(65);
    const zeroEntry = { PreToolUse: [{ matcher: "Bash", timeout: 7, hooks: [{ type: "command", command: "true", timeout: 0 }] }] };
    expect(firstHook(zeroEntry).matcher.timeout).toBe(12);
  });

  it("a malformed guard matcher becomes a guard that always fails, without dropping the plugin's other hooks", async () => {
    writePlugins([
      { id: "broken", hooks: { PreToolUse: [{ matcher: "Bash" } as unknown as Matcher, { hooks: [{ type: "command", command: "true" }] }] } },
      { id: "fine", hooks: idHook("fine") },
    ]);
    type Hook = (...a: unknown[]) => Promise<unknown>;
    const built = buildHookOptions({ cwd: workDir }) as Record<string, { matcher?: string; onFailure?: string; hooks: Hook[] }[]>;
    expect(built.PreToolUse).toHaveLength(3);
    const [guard, kept] = built.PreToolUse;
    expect(guard.matcher).toBeUndefined(); // its matcher can't be read: every tool
    expect(guard.onFailure).toBe("block");
    await expect(guard.hooks[0]({ hook_event_name: "PreToolUse" }, "tu", { signal: new AbortController().signal })).rejects.toThrow(/can't be read/);
    expect(await kept.hooks[0]({ hook_event_name: "PreToolUse" }, "tu", { signal: new AbortController().signal })).toEqual({});
  });

  it("a malformed matcher of another event is still skipped", () => {
    writePlugins([{ id: "broken", hooks: { PostToolUse: [{ matcher: "Bash" } as unknown as Matcher], ...idHook("broken") } }]);
    const built = buildHookOptions({ cwd: workDir }) as Record<string, unknown[]>;
    expect(built.PostToolUse).toBeUndefined();
    expect(built.PreToolUse).toHaveLength(1);
  });
});

describe("PermissionRequest hooks gate canUseTool in Claude Code chats only", () => {
  const ALLOW = { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" };
  it.each([
    ["claude-code", "deny"],
    ["pi", "allow"],
  ] as const)("%s: a hook's deny under a policy allow → %s", async (kind, expected) => {
    writePlugins([
      { id: "solo", hooks: { PermissionRequest: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo 'gate says no' >&2; exit 2" }] }] } },
    ]);
    const options = await run({ defaultPermissions: ALLOW, ...(kind === "pi" && { provider: "pi" }) }, kind);
    const r = await options.canUseTool("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "toolu_1" });
    expect(r.behavior).toBe(expected);
    if (expected === "deny") expect(r.message).toBe("gate says no");
  });
});
