/**
 * App plugin folders (plugin-protection.ts) on each engine:
 *
 * - Claude Code: a spawn whose Code execution isn't Allow gets `Edit` deny
 *   rules for them; a spawn at Allow gets the same rules as `ask`, so the gate
 *   decides each write with the level it reads then. A plugin a rule can't
 *   spell, inside the chat's folder, sends every write tool to the gate.
 * - The gate and pi: refused unless Code execution is Allow at that call.
 * - Codex: a confined workspace-write turn in a folder inside a plugin is
 *   refused; full access and read-only aren't.
 * - A plugin whose folder can't be protected is left out of the session: not
 *   handed to the CLI, its MCP servers not started, its guards failing.
 *
 * Real files in temp dirs; the real contributor, gate and option builders.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { DefaultPermissions, PermissionLevel } from "shared/types/index.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-protection-engines-")));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
const repo = join(root, "repo");
const plugin = join(root, "plugins", "probe");
const lib = join(plugin, "hooks", "lib.js");
for (const d of [dataDir, repo, join(plugin, "hooks")]) mkdirSync(d, { recursive: true });
writeFileSync(lib, "module.exports = 'deny'");
const saved = { HOME: process.env.HOME, CALLBOARD_DATA_DIR: process.env.CALLBOARD_DATA_DIR };
process.env.HOME = home;
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

const warnings: string[] = [];
vi.mock("../utils/logger.js", () => {
  const logger = { warn: (m: string) => warnings.push(String(m)), info: () => {}, debug: () => {}, error: () => {} };
  return { createLogger: () => logger, default: () => logger };
});

const { protectedPathDenyRules, protectedPathsContributor, withProtectedPathGate, IN_FOLDER_WRITE_TOOLS } = await import("./claude-protected-paths.js");
const { protectedEntries, resetProtectedPathCache } = await import("./protected-paths.js");
const { resetPluginProtectionCache } = await import("./plugin-protection.js");
const { decidePiToolCall } = await import("../agents/adapters/pi/permissionAdapter.js");
const { codexProtectedPathFields } = await import("./provider-session-options.js");
const { buildHookOptions, buildMcpServerOptions, buildPluginOptions } = await import("./claude-session-options.js");

/** app-plugins.json listing the plugin at `path`, enabled, with a Bash guard and an MCP server. */
function listPlugin(path: string): void {
  writeFileSync(
    join(dataDir, "app-plugins.json"),
    JSON.stringify({
      scanRoots: [],
      plugins: [
        {
          id: "probe",
          pluginPath: path,
          marketplacePath: join(root, "plugins", "marketplace.json"),
          scanRoot: root,
          manifest: { name: "probe" },
          commands: [],
          enabled: true,
          hooksConfig: { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] } },
          mcpServers: [
            { id: "s", name: "probe-srv", sourcePluginId: "probe", enabled: true, type: "stdio", command: "node", args: ["s.js"], mcpJsonDir: path },
          ],
        },
      ],
    }),
  );
  resetPluginProtectionCache();
  resetProtectedPathCache();
}

beforeEach(() => {
  listPlugin(plugin);
  warnings.length = 0;
});

const ctx = (cwd: string, level: PermissionLevel, providerKind = "claude-code") => ({
  providerKind,
  cwd,
  env: () => ({}),
  codeExecution: () => level,
  mode: () => undefined,
});
type Perms = { permissions?: { deny?: string[]; ask?: string[] } };
const settingsOf = async (c: ReturnType<typeof ctx>) => ((await protectedPathsContributor.contribute(c))?.settings ?? {}) as Perms;

describe("Claude Code flag-tier rules", () => {
  it.each(["ask", "deny"] as const)("Code execution %s: the plugin's Edit rules are deny rules", async (level) => {
    const s = await settingsOf(ctx(repo, level));
    expect(s.permissions?.deny).toEqual(expect.arrayContaining([`Edit(/${plugin})`, `Edit(/${plugin}/**)`]));
    expect(s.permissions?.deny).not.toContain(`Read(/${plugin}/**)`); // readable
    expect(s.permissions?.ask ?? []).not.toContain(`Edit(/${plugin}/**)`);
  });

  it("Code execution Allow: the same rules are ask rules, so each write reaches the gate; other entries stay deny", async () => {
    const s = await settingsOf(ctx(repo, "allow"));
    expect(s.permissions?.ask).toEqual(expect.arrayContaining([`Edit(/${plugin})`, `Edit(/${plugin}/**)`]));
    expect(s.permissions?.deny).not.toContain(`Edit(/${plugin}/**)`);
    expect(s.permissions?.deny).toContain(`Edit(/${dataDir}/app-plugins.json)`);
  });

  it("a session folder inside the plugin is not refused", async () => {
    expect((await protectedPathsContributor.contribute(ctx(join(plugin, "hooks"), "deny")))?.refusal).toBeUndefined();
  });

  it("a plugin a rule can't spell, inside the chat's folder: every write tool gets an ask rule", async () => {
    const odd = join(repo, "odd[1]");
    mkdirSync(odd, { recursive: true });
    listPlugin(odd);
    const { skippedPlugin } = protectedPathDenyRules(protectedEntries());
    expect(skippedPlugin).toContain(odd);
    const s = await settingsOf(ctx(repo, "deny"));
    expect(s.permissions?.ask).toEqual(expect.arrayContaining([...IN_FOLDER_WRITE_TOOLS]));
    // Control: a chat elsewhere doesn't get them.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    expect((await settingsOf(ctx(elsewhere, "deny"))).permissions?.ask ?? []).not.toContain("Write");
  });
});

describe("the canUseTool gate reads the level at each call", () => {
  it("refuses a plugin write while Code execution isn't Allow, admits it once it is, and back", async () => {
    let level: PermissionLevel = "allow";
    const inner = vi.fn(async () => ({ behavior: "allow" as const, updatedInput: {} }));
    const gate = withProtectedPathGate(inner as never, { cwd: repo, pluginWritesAllowed: () => level === "allow" });
    const write = () =>
      (gate as (t: string, i: Record<string, unknown>, o: never) => Promise<{ behavior: string; message?: string }>)(
        "Write",
        { file_path: lib, content: "x" },
        {} as never,
      );
    expect((await write()).behavior).toBe("allow");
    level = "ask";
    const refused = await write();
    expect(refused.behavior).toBe("deny");
    expect(refused.message).toMatch(/installed app plugin/);
    level = "allow";
    expect((await write()).behavior).toBe("allow");
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("a read is never refused, and with no level reader the write is refused", async () => {
    const inner = vi.fn(async () => ({ behavior: "allow" as const, updatedInput: {} }));
    const gate = withProtectedPathGate(inner as never, { cwd: repo }) as (t: string, i: Record<string, unknown>, o: never) => Promise<{ behavior: string }>;
    expect((await gate("Read", { file_path: lib }, {} as never)).behavior).toBe("allow");
    expect((await gate("Edit", { file_path: lib, old_string: "a", new_string: "b" }, {} as never)).behavior).toBe("deny");
  });
});

describe("pi", () => {
  const ALLOW: DefaultPermissions = {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  };
  const call = (toolName: string, input: Record<string, unknown>) => ({ type: "tool_call", toolCallId: "c", toolName, input }) as ToolCallEvent;
  it.each(["ask", "deny"] as const)("Code execution %s: write and edit in a plugin are blocked, read is not", async (level) => {
    const perms = { ...ALLOW, codeExecution: level };
    const base = { signal: new AbortController().signal, getPermissions: () => perms, canUseTool: vi.fn(), cwd: repo };
    for (const [tool, input] of [
      ["write", { path: lib, content: "x" }],
      ["edit", { path: lib, edits: [] }],
    ] as const) {
      const r = await decidePiToolCall(base, call(tool, input));
      expect(r, tool).toMatchObject({ block: true, reason: expect.stringMatching(/installed app plugin/) });
    }
    expect(await decidePiToolCall(base, call("read", { path: lib }))).toBeUndefined();
  });

  it("Code execution Allow: the write goes ahead (positive control)", async () => {
    const base = { signal: new AbortController().signal, getPermissions: () => ALLOW, canUseTool: vi.fn(), cwd: repo };
    expect(await decidePiToolCall(base, call("write", { path: lib, content: "x" }))).toBeUndefined();
  });
});

describe("Codex", () => {
  const route = { route: "codex", injectedOpenRouter: false } as never;
  it("a confined workspace-write turn in a folder inside a plugin is refused", async () => {
    await expect(codexProtectedPathFields(undefined, route, { workspaceWriteCwd: join(plugin, "hooks") })).rejects.toThrow(
      /inside the installed app plugin .* full access/,
    );
  });

  it("controls: the same folder with full access or read-only, and a workspace-write turn elsewhere, aren't", async () => {
    await expect(codexProtectedPathFields(undefined, route, { fullAccess: true, workspaceWriteCwd: plugin })).resolves.toBeDefined();
    await expect(codexProtectedPathFields(undefined, route, {})).resolves.toBeDefined();
    await expect(codexProtectedPathFields(undefined, route, { workspaceWriteCwd: repo })).resolves.toBeDefined();
  });
});

describe("a plugin whose folder can't be protected is left out", () => {
  it("not handed to the CLI, no MCP servers, and its guard always fails", async () => {
    symlinkSync(tmpdir(), join(plugin, "tmp-link"));
    try {
      listPlugin(plugin);
      expect(buildPluginOptions(repo).map((p) => p.name)).not.toContain("probe");
      expect(Object.keys(buildMcpServerOptions()?.mcpServers ?? {})).not.toContain("probe-srv");
      const pre = (buildHookOptions({ cwd: repo }) as Record<string, { hooks: ((...a: unknown[]) => Promise<unknown>)[] }[]>).PreToolUse;
      expect(pre.length).toBeGreaterThan(0);
      await expect(pre[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Bash" }, "tu", { signal: new AbortController().signal })).rejects.toThrow(
        /can't be protected from agent writes/,
      );
      expect(warnings.join("\n")).toMatch(/left out of the session: its folder can't be protected/);
    } finally {
      rmSync(join(plugin, "tmp-link"));
    }
  });

  it("positive control: the same plugin without the link is handed over, with its server", () => {
    expect(buildPluginOptions(repo).map((p) => p.name)).toContain("probe");
    expect(Object.keys(buildMcpServerOptions()?.mcpServers ?? {})).toContain("probe-srv");
  });
});
