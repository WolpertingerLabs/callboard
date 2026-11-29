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
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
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
const { describeReadError, pluginHookSources } = await import("./app-plugin-hook-sources.js");
const { hooklessPluginDir } = await import("./app-plugin-hookless.js");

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
    await expect(callPre(built().PreToolUse[0])).rejects.toThrow(/differs from the last scan; rescan the plugin/);
  });

  it("a scanned, readable hooks.json adds nothing", () => {
    const h = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] };
    writePlugin(h, { "hooks/hooks.json": JSON.stringify({ hooks: h }) });
    expect(built().PreToolUse).toHaveLength(1);
    expect(built().PreToolUse[0].matcher).toBe("Bash");
  });
});

describe("the live hooks.json must match the scan exactly (B1)", () => {
  const pre = (command: string, extra: object = {}) => ({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }], ...extra }] });
  const post = { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] };

  it.each([
    ["an added guard event", post, { ...post, ...pre("exit 2") }],
    ["a changed guard command", pre("true"), pre("exit 2")],
    ["a changed matcher", pre("true"), { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "true" }] }] }],
    ["a changed onFailure", pre("true", { onFailure: "block" }), pre("true", { onFailure: "continue" })],
    [
      "an added entry",
      pre("true"),
      {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "true" },
              { type: "command", command: "true" },
            ],
          },
        ],
      },
    ],
    ["a removed event", { ...post, ...pre("true") }, post],
    ["a changed non-guard command", post, { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "false" }] }] }],
    ["hooks where the scan recorded none", undefined, post],
  ])("%s blocks every call until a rescan, and the live entries never run", async (_what, scanned, live) => {
    const marker = join(workDir, `live-ran-${n + 1}`);
    const liveWithMarker = JSON.parse(JSON.stringify(live).replace(/"command":"(true|false|exit 2)"/g, `"command":"touch ${marker}"`));
    writePlugin(scanned as Record<string, unknown> | undefined, { "hooks/hooks.json": JSON.stringify({ hooks: liveWithMarker }) });
    const pre0 = built().PreToolUse.find((m) => m.matcher === undefined)!;
    expect(pre0.onFailure).toBe("block");
    await expect(callPre(pre0)).rejects.toThrow(/differs from the last scan/);
    expect(await gate()!("Read", {}, { signal: signal() })).toMatchObject({ behavior: "deny" });
    for (const m of built().PreToolUse) await callPre(m).catch(() => {});
    expect(existsSync(marker)).toBe(false);
    expect(
      warnings.some((w) => /^Plugin hook plugin-\d+\/PreToolUse \(hooks\/hooks\.json, every tool\): hooks\/hooks\.json differs from the last scan/.test(w)),
    ).toBe(true);
  });

  it("the same hooks in another key order, or an empty live map with nothing scanned, add nothing", () => {
    const scanned = { PreToolUse: [{ matcher: "Bash", onFailure: "block", hooks: [{ type: "command", command: "true", timeout: 5 }] }] };
    const reordered = { PreToolUse: [{ hooks: [{ timeout: 5, command: "true", type: "command" }], onFailure: "block", matcher: "Bash" }] };
    const p = writePlugin(scanned, { "hooks/hooks.json": JSON.stringify({ description: "d", hooks: reordered }) });
    expect(pluginHookSources({ pluginPath: p, hooksConfig: { hooks: scanned } })).toEqual([{ where: "hooks/hooks.json", hooks: scanned }]);
    const q = writePlugin(undefined, { "hooks/hooks.json": JSON.stringify({ hooks: {} }) });
    expect(pluginHookSources({ pluginPath: q })).toEqual([]);
  });
});

describe("matchers the CLI can't use (B2)", () => {
  it.each(["(", "[Bash", "Bash|(", 5, ["Bash"], { tool: "Bash" }, true])("PreToolUse matcher %j: registered for every tool, logged once", async (matcher) => {
    writePlugin({
      PreToolUse: [
        { matcher, hooks: [{ type: "command", command: "exit 2" }] },
        { matcher, hooks: [{ type: "http", url: "http://x/" }] },
      ],
    });
    const [runnable, failing] = built().PreToolUse;
    expect(runnable.matcher).toBeUndefined();
    expect(failing.matcher).toBeUndefined();
    expect(await callPre(runnable)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(callPre(failing)).rejects.toThrow(/http/);
    built();
    expect(warnings.filter((w) => w.includes("so its hooks run for every tool"))).toHaveLength(2); // one per matcher, not per build
  });

  it.each(["(", 5])("PermissionRequest matcher %j covers every tool", async (matcher) => {
    writePlugin({ PermissionRequest: [{ matcher, hooks: [{ type: "command", command: "exit 2" }] }] });
    expect(await gate()!("Write", {}, { signal: signal() })).toMatchObject({ behavior: "deny" });
  });

  it("another event's unusable matcher drops its hooks (nothing reaches the SDK that would stop the session)", () => {
    writePlugin({
      PostToolUse: [
        { matcher: 5, hooks: [{ type: "command", command: "true" }] },
        { matcher: "(", hooks: [{ type: "command", command: "true" }] },
      ],
    });
    expect(buildHookOptions({ cwd: workDir })).toBeUndefined();
    expect(warnings.filter((w) => w.includes("its hooks are dropped"))).toHaveLength(2);
  });

  it("valid matchers are passed through unchanged", () => {
    writePlugin({ PreToolUse: ["Bash", "Bash|Edit", "Ba.*", "*", ""].map((matcher) => ({ matcher, hooks: [{ type: "command", command: "true" }] })) });
    expect(built().PreToolUse.map((m) => m.matcher)).toEqual(["Bash", "Bash|Edit", "Ba.*", "*", ""]);
  });
});

describe("parse errors never log file content (nit 3)", () => {
  const SECRET = "Bearer SECRET-TOKEN-123";
  it("a hooks file's JSON error keeps only its position", () => {
    let thrown: unknown;
    try {
      JSON.parse(`{"headers": {"Authorization": ${SECRET}}}`);
    } catch (e) {
      thrown = e;
    }
    expect(describeReadError(thrown)).toMatch(/^invalid JSON( at (position \d+|line \d+ column \d+))?$/);
    writePlugin(undefined, { "hooks/hooks.json": `{"hooks": {"PreToolUse": [{"hooks": [{"type": "http", "headers": {"Authorization": ${SECRET}}}]}]}}` });
    built();
    gate();
    expect(warnings.join("\n")).not.toContain("SECRET");
    expect(warnings.join("\n")).toMatch(/hooks\/hooks\.json can't be read \(invalid JSON/);
  });

  it("the mirror's manifest and frontmatter errors keep only a code and position", () => {
    const a = writePlugin(undefined, { ".claude-plugin/plugin.json": `{"name": "x", "token": ${SECRET}}` });
    expect(hooklessPluginDir(a)).toBeNull();
    const b = writePlugin(undefined, { "skills/s/SKILL.md": `---\nname: [${SECRET}\n---\n` });
    expect(hooklessPluginDir(b)).toBeNull();
    expect(warnings.join("\n")).not.toContain("SECRET");
    expect(warnings.join("\n")).toMatch(/frontmatter does not parse \([A-Z_]+ at line \d+ column \d+\)/);
  });
});
