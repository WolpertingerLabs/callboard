/**
 * Guard hooks callboard can't run fail closed (M-08), and hooks the manifest
 * names are run (app-plugin-hook-sources.ts):
 *
 * - A PreToolUse or PermissionRequest hook of a type other than `command`, an
 *   unreadable entry or matcher, hooks `modules`, or a source that can't be
 *   read, is a guard that always fails: it blocks every matching call unless
 *   its matcher says `"onFailure": "continue"`. Logged once per entry.
 * - Hooks for other events that can't run are dropped.
 * - Hooks files and inline hooks the manifest names run like `hooks.json`'s,
 *   with paths kept inside the plugin.
 *
 * A real `app-plugins.json` and plugin folders in temp dirs; real `bash`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-unsupported-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = realpathSync(mkdtempSync(join(tmpdir(), "callboard-unsupported-work-")));
const pluginRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-unsupported-plugins-")));

const warnings: string[] = [];
vi.mock("../utils/logger.js", () => {
  const logger = { warn: (m: string) => warnings.push(String(m)), info: () => {}, debug: () => {}, error: () => {} };
  return { createLogger: () => logger, default: () => logger };
});

const { buildHookOptions, buildPermissionRequestGate } = await import("./claude-session-options.js");

let n = 0;
/** One enabled plugin: scanned `hooks` (as `hooksConfig`) and files in its folder. */
function writePlugin(hooks: Record<string, unknown> | undefined, files: Record<string, string> = {}): string {
  const pluginPath = join(pluginRoot, `p${++n}`);
  mkdirSync(pluginPath, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(pluginPath, rel)), { recursive: true });
    writeFileSync(join(pluginPath, rel), content);
  }
  const record = {
    id: `p${n}`,
    pluginPath,
    marketplacePath: join(pluginRoot, "marketplace.json"),
    scanRoot: pluginRoot,
    manifest: { name: `plugin-${n}` },
    commands: [],
    enabled: true,
    ...(hooks && { hooksConfig: { hooks } }),
  };
  writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: [record] }));
  return pluginPath;
}

const signal = () => new AbortController().signal;
type Built = Record<string, { matcher?: string; onFailure?: string; hooks: ((...a: unknown[]) => Promise<unknown>)[] }[]>;
const built = () => (buildHookOptions({ cwd: workDir }) ?? {}) as Built;
const gate = () => buildPermissionRequestGate({ cwd: workDir });
const callPre = (m: Built[string][number]) => m.hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Bash" }, "tu", { signal: signal() });

beforeEach(() => {
  warnings.length = 0;
});
afterAll(() => {
  for (const dir of [dataDir, workDir, pluginRoot]) rmSync(dir, { recursive: true, force: true });
});

describe("guard hooks callboard can't run always fail", () => {
  it.each([
    ["http", { type: "http", url: "http://127.0.0.1:9/" }, /hook type http is not supported/],
    ["prompt", { type: "prompt", prompt: "is this ok?" }, /hook type prompt is not supported/],
    ["agent", { type: "agent", prompt: "check" }, /hook type agent is not supported/],
    ["an unknown type", { type: "telepathy" }, /hook type telepathy is not supported/],
    ["no type", { command: "true" }, /hook type null is not supported/],
    ["a command hook without a command", { type: "command" }, /has no command/],
    ["an entry that isn't an object", "true", /entry can't be read/],
  ])("PreToolUse: %s blocks the matching call", async (_what, entry, reason) => {
    writePlugin({ PreToolUse: [{ matcher: "Bash", hooks: [entry] }] });
    const [m] = built().PreToolUse;
    expect(m.matcher).toBe("Bash"); // only matching tools
    expect(m.onFailure).toBe("block");
    await expect(callPre(m)).rejects.toThrow(reason);
  });

  it('PreToolUse: onFailure "continue" lets the SDK admit it', () => {
    writePlugin({ PreToolUse: [{ matcher: "Bash", onFailure: "continue", hooks: [{ type: "http", url: "http://x/" }] }] });
    expect(built().PreToolUse[0].onFailure).toBe("continue");
  });

  it("a supported and an unsupported hook in one matcher: both registered, the unsupported one fails", async () => {
    writePlugin({
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            { type: "command", command: "true" },
            { type: "http", url: "http://x/" },
          ],
        },
      ],
    });
    const [m] = built().PreToolUse;
    expect(m.hooks).toHaveLength(2);
    expect(await m.hooks[0]({ hook_event_name: "PreToolUse" }, "tu", { signal: signal() })).toEqual({});
    await expect(m.hooks[1]({ hook_event_name: "PreToolUse" }, "tu", { signal: signal() })).rejects.toThrow(/http/);
  });

  it("PermissionRequest: denies the matching tool, not others; continue admits", async () => {
    writePlugin({ PermissionRequest: [{ matcher: "Bash", hooks: [{ type: "prompt", prompt: "ok?" }] }] });
    const g = gate()!;
    const deny = await g("Bash", {}, { signal: signal() });
    expect(deny).toMatchObject({ behavior: "deny", interrupt: false });
    expect(deny!.message).toMatch(/plugin-\d+\/PermissionRequest failed \(can't run: hook type prompt is not supported\)/);
    expect(await g("Write", {}, { signal: signal() })).toBeUndefined();
    writePlugin({ PermissionRequest: [{ matcher: "Bash", onFailure: "continue", hooks: [{ type: "prompt", prompt: "ok?" }] }] });
    expect(await gate()!("Bash", {}, { signal: signal() })).toBeUndefined();
  });

  it("an unreadable guard matcher or matcher list covers every tool", async () => {
    writePlugin({ PreToolUse: [42], PermissionRequest: "nope" });
    const pre = built().PreToolUse;
    expect(pre).toHaveLength(1);
    expect(pre[0].matcher).toBeUndefined();
    await expect(callPre(pre[0])).rejects.toThrow(/can't be read/);
    expect(await gate()!("Write", {}, { signal: signal() })).toMatchObject({ behavior: "deny" });
  });

  it("other events: unsupported hooks are dropped, with a log", () => {
    writePlugin({ PostToolUse: [{ matcher: "Bash", hooks: [{ type: "http", url: "http://x/" }] }], Stop: [{ hooks: [{ type: "prompt" }] }] });
    expect(buildHookOptions({ cwd: workDir })).toBeUndefined();
    expect(warnings.some((w) => /PostToolUse.*type http\): hook type http is not supported; dropped/.test(w))).toBe(true);
  });

  it("logs once per plugin and entry, naming the plugin, event, matcher and type", () => {
    writePlugin({ PreToolUse: [{ matcher: "Bash|Edit", hooks: [{ type: "http", url: "http://x/" }] }] });
    built();
    built();
    gate();
    const lines = warnings.filter((w) => w.includes("hook type http"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^Plugin hook plugin-\d+\/PreToolUse \(hooks\/hooks\.json, matcher "Bash\|Edit", type http\): hook type http is not supported, so matching tool calls are blocked$/,
    );
  });
});

describe("hooks the manifest names run like hooks.json's", () => {
  const deny = (marker = "manifest says no") => `echo '${marker}' >&2; exit 2`;
  const preHooks = (command: string) => ({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] });

  it.each([
    [
      "a path",
      (h: object) => ({
        ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: "./extra/hooks.json" }),
        "extra/hooks.json": JSON.stringify({ hooks: h }),
      }),
    ],
    [
      "a list of paths",
      (h: object) => ({ ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: ["./extra/a.json"] }), "extra/a.json": JSON.stringify({ hooks: h }) }),
    ],
    ["inline hooks", (h: object) => ({ ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: h }) })],
    ["inline hooks.json-shaped", (h: object) => ({ ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: { hooks: h } }) })],
  ])("named as %s: run, and exit 2 blocks", async (_what, files) => {
    writePlugin(undefined, files(preHooks(deny())));
    const [m] = built().PreToolUse;
    expect(await callPre(m)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "manifest says no" } });
  });

  it("a manifest PermissionRequest hook reaches the gate", async () => {
    writePlugin(undefined, {
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "m",
        hooks: { PermissionRequest: [{ matcher: "Bash", hooks: [{ type: "command", command: deny() }] }] },
      }),
    });
    expect(await gate()!("Bash", {}, { signal: signal() })).toEqual({ behavior: "deny", message: "manifest says no", interrupt: false });
  });

  it("they run alongside the scanned hooks.json, and a manifest path naming hooks/hooks.json isn't loaded twice", () => {
    writePlugin(preHooks("true"), {
      "hooks/hooks.json": JSON.stringify({ hooks: preHooks("true") }),
      ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: ["./hooks/hooks.json", "./extra.json"] }),
      "extra.json": JSON.stringify({ hooks: preHooks("true") }),
    });
    expect(built().PreToolUse).toHaveLength(2);
  });

  it.each([
    ["outside the plugin", "../elsewhere.json", {}],
    ["absolute", "/etc/hooks.json", {}],
    ["missing", "./missing.json", {}],
    ["not JSON", "./bad.json", { "bad.json": "{nope" }],
    ["with hooks modules", "./mods.json", { "mods.json": JSON.stringify({ modules: ["./m.js"] }) }],
    ["with no hooks", "./empty.json", { "empty.json": JSON.stringify({ description: "x" }) }],
  ])("a hooks file %s fails closed for every tool", async (_what, path, extra) => {
    writePlugin(undefined, { ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: path }), ...extra });
    const pre = built().PreToolUse;
    expect(pre).toHaveLength(1);
    expect(pre[0].matcher).toBeUndefined();
    expect(pre[0].onFailure).toBe("block");
    await expect(callPre(pre[0])).rejects.toThrow(/can't run/);
    expect(await gate()!("Read", {}, { signal: signal() })).toMatchObject({ behavior: "deny" });
  });

  it("a hooks file symlinked from outside the plugin fails closed", async () => {
    const outside = join(pluginRoot, "outside.json");
    writeFileSync(outside, JSON.stringify({ hooks: preHooks("true") }));
    const p = writePlugin(undefined, { ".claude-plugin/plugin.json": JSON.stringify({ name: "m", hooks: "./link.json" }) });
    symlinkSync(outside, join(p, "link.json"));
    const pre = built().PreToolUse;
    await expect(callPre(pre[0])).rejects.toThrow(/resolves outside the plugin/);
  });

  it("an unreadable manifest fails closed", async () => {
    writePlugin(undefined, { ".claude-plugin/plugin.json": "{nope" });
    await expect(callPre(built().PreToolUse[0])).rejects.toThrow(/plugin\.json can't be read/);
  });
});

describe("the live hooks.json, beside the scanned copy", () => {
  it("hooks modules fail closed for every tool", async () => {
    writePlugin({ PostToolUse: [] }, { "hooks/hooks.json": JSON.stringify({ hooks: {}, modules: ["./guard.js"] }) });
    await expect(callPre(built().PreToolUse[0])).rejects.toThrow(/hooks modules are not supported/);
    expect(await gate()!("Read", {}, { signal: signal() })).toMatchObject({ behavior: "deny" });
  });

  it("a file that no longer parses fails closed", async () => {
    writePlugin({ PreToolUse: [] }, { "hooks/hooks.json": "{nope" });
    await expect(callPre(built().PreToolUse[0])).rejects.toThrow(/hooks\/hooks\.json can't be read/);
  });

  it("guard hooks the scan never recorded fail closed until a rescan", async () => {
    writePlugin(undefined, {
      "hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] } }),
    });
    await expect(callPre(built().PreToolUse[0])).rejects.toThrow(/rescan the plugin/);
  });

  it("a scanned, readable hooks.json adds nothing", () => {
    const h = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] };
    writePlugin(h, { "hooks/hooks.json": JSON.stringify({ hooks: h }) });
    expect(built().PreToolUse).toHaveLength(1);
    expect(built().PreToolUse[0].matcher).toBe("Bash");
  });
});
