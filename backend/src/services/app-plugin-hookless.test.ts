/**
 * The hookless mirror an app plugin is handed to the CLI as (M-08): callboard
 * runs the plugin's hooks itself, so the CLI must not load them natively too.
 * The real-CLI check (native hook absent, skill present) is in
 * claude.pluginHooks.sdk.test.ts; this covers the mirror's shape.
 */
import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-hookless-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const pluginsRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-hookless-plugins-")));

const { hooklessPluginDir, HOOKLESS_PLUGINS_DIR } = await import("./app-plugin-hookless.js");
const { buildPluginOptions } = await import("./claude-session-options.js");

let n = 0;
/** A plugin folder from a `path → content` map (`null` makes a directory). */
function plugin(files: Record<string, string | null>, name = `plug-${++n}`): string {
  const root = join(pluginsRoot, name);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel);
    if (content === null) mkdirSync(path, { recursive: true });
    else {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }
  }
  return root;
}

afterAll(() => {
  for (const dir of [dataDir, pluginsRoot]) rmSync(dir, { recursive: true, force: true });
});

describe("hooklessPluginDir", () => {
  it("a plugin without hooks is handed over as is", () => {
    const root = plugin({ ".claude-plugin/plugin.json": `{"name":"x"}`, "skills/s/SKILL.md": "---\nname: s\n---\n", "hooks/helper.sh": "" });
    expect(hooklessPluginDir(root)).toBe(root);
  });

  it("a plugin with hooks/hooks.json gets a mirror without it, everything else linked", () => {
    const root = plugin({
      ".claude-plugin/plugin.json": `{"name":"x","hooks":"./more-hooks.json","description":"d"}`,
      ".claude-plugin/marketplace.json": "{}",
      "hooks/hooks.json": "{}",
      "hooks/helper.sh": "echo",
      "more-hooks.json": "{}",
      "skills/s/SKILL.md": "---\nname: s\n---\n",
      ".mcp.json": "{}",
    });
    const mirror = hooklessPluginDir(root)!;
    expect(mirror.startsWith(HOOKLESS_PLUGINS_DIR)).toBe(true);
    expect(mirror.endsWith(`/${root.split("/").pop()}`)).toBe(true); // the folder name a manifest-less plugin is named after
    expect(readdirSync(mirror).sort()).toEqual([".claude-plugin", ".mcp.json", "hooks", "more-hooks.json", "skills"]);
    expect(readdirSync(join(mirror, "hooks"))).toEqual(["helper.sh"]);
    expect(readlinkSync(join(mirror, "hooks", "helper.sh"))).toBe(join(root, "hooks", "helper.sh"));
    expect(readlinkSync(join(mirror, "skills"))).toBe(join(root, "skills"));
    expect(readFileSync(join(mirror, "skills/s/SKILL.md"), "utf8")).toContain("name: s");
    expect(lstatSync(join(mirror, ".claude-plugin", "plugin.json")).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(join(mirror, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({ name: "x", description: "d" });
    expect(lstatSync(join(mirror, ".claude-plugin", "marketplace.json")).isSymbolicLink()).toBe(true);
  });

  it("a manifest `hooks` key alone is enough to need a mirror", () => {
    const root = plugin({ ".claude-plugin/plugin.json": `{"name":"y","hooks":{"hooks":{}}}` });
    const mirror = hooklessPluginDir(root)!;
    expect(mirror).not.toBe(root);
    expect(JSON.parse(readFileSync(join(mirror, ".claude-plugin/plugin.json"), "utf8"))).toEqual({ name: "y" });
  });

  it("names compare case-insensitively (a Hooks/Hooks.JSON on a case-insensitive disk)", () => {
    const root = plugin({ "Hooks/Hooks.JSON": "{}", "Hooks/run.sh": "" });
    const mirror = hooklessPluginDir(root)!;
    expect(mirror).not.toBe(root);
    expect(readdirSync(join(mirror, "Hooks"))).toEqual(["run.sh"]);
  });

  it("every case-variant is filtered, not just the first (both Hooks/ and hooks/ on a case-sensitive disk)", () => {
    const root = plugin({ "Hooks/hooks.json": "{}", "hooks/hooks.json": "{}", "hooks/run.sh": "" });
    if (readdirSync(root).length !== 2) return; // a case-insensitive disk holds only one of them
    const mirror = hooklessPluginDir(root)!;
    expect(readdirSync(join(mirror, "Hooks"))).toEqual([]);
    expect(readdirSync(join(mirror, "hooks"))).toEqual(["run.sh"]);
  });

  it("is reused while the plugin's layout stands, and rebuilt when it changes", () => {
    const root = plugin({ "hooks/hooks.json": "{}", "skills/a/SKILL.md": "" });
    const first = hooklessPluginDir(root)!;
    expect(hooklessPluginDir(root)).toBe(first);
    // A file edit shows through the symlinks: no new mirror.
    writeFileSync(join(root, "skills/a/SKILL.md"), "changed");
    expect(hooklessPluginDir(root)).toBe(first);
    expect(readFileSync(join(first, "skills/a/SKILL.md"), "utf8")).toBe("changed");
    // A new top-level entry is a new layout.
    mkdirSync(join(root, "agents"));
    const second = hooklessPluginDir(root)!;
    expect(second).not.toBe(first);
    expect(existsSync(join(second, "agents"))).toBe(true);
    expect(readdirSync(HOOKLESS_PLUGINS_DIR).filter((e) => e.startsWith(".tmp-"))).toEqual([]);
  });

  it("an unreadable manifest or folder is null (the plugin is left out, not handed over with its hooks)", () => {
    expect(hooklessPluginDir(plugin({ "hooks/hooks.json": "{}", ".claude-plugin/plugin.json": "{nope" }))).toBeNull();
    expect(hooklessPluginDir(plugin({ ".claude-plugin/plugin.json": "[]" }))).toBeNull();
    expect(hooklessPluginDir(join(pluginsRoot, "does-not-exist"))).toBe(join(pluginsRoot, "does-not-exist")); // nothing to load
    if (process.getuid?.() !== 0) {
      const locked = plugin({ "hooks/hooks.json": "{}" });
      chmodSync(locked, 0o000);
      try {
        expect(hooklessPluginDir(locked)).toBeNull();
      } finally {
        chmodSync(locked, 0o755);
      }
    }
  });
});

describe("buildPluginOptions hands app plugins over without their hooks", () => {
  it("uses the mirror for a plugin with hooks, the folder for one without, and drops one it can't mirror", () => {
    const withHooks = plugin({ "hooks/hooks.json": "{}", ".claude-plugin/plugin.json": `{"name":"with"}` });
    const without = plugin({ ".claude-plugin/plugin.json": `{"name":"without"}` });
    const broken = plugin({ "hooks/hooks.json": "{}", ".claude-plugin/plugin.json": "{nope" });
    const record = (id: string, pluginPath: string) => ({
      id,
      pluginPath,
      marketplacePath: join(pluginsRoot, "m.json"),
      scanRoot: pluginsRoot,
      manifest: { name: id },
      commands: [],
      enabled: true,
    });
    writeFileSync(
      join(dataDir, "app-plugins.json"),
      JSON.stringify({ scanRoots: [], plugins: [record("with", withHooks), record("without", without), record("broken", broken)] }),
    );
    const byName = Object.fromEntries(buildPluginOptions(pluginsRoot).map((p) => [p.name, p.path]));
    expect(byName.with).toBe(hooklessPluginDir(withHooks));
    expect(byName.with).not.toBe(withHooks);
    expect(byName.without).toBe(without);
    expect(byName).not.toHaveProperty("broken");
  });
});
