/**
 * The hookless mirror an app plugin is handed to the CLI as (M-08): callboard
 * runs the plugin's hooks itself, so the CLI must not load them natively too,
 * from `hooks/hooks.json`, the manifest, or skill/command/agent frontmatter.
 * The real-CLI checks (native hooks absent, skill still loads) are in
 * claude.pluginHooks.sdk.test.ts; this covers the mirror's shape.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-hookless-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const pluginsRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-hookless-plugins-")));

const { hooklessPluginDir, stripFrontmatterHooks, HOOKLESS_PLUGINS_DIR, STALE_MIRROR_MS } = await import("./app-plugin-hookless.js");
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
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
  return root;
}

const SKILL_WITH_HOOKS = [
  "---",
  "name: s",
  "# a comment stays",
  "description: has hooks",
  "hooks:",
  "  PostToolUse:",
  "    - matcher: Bash",
  "      hooks:",
  "        - type: command",
  "          command: exit 1",
  "allowed-tools: Read",
  "---",
  "Body text, with hooks: in it, stays.",
  "",
].join("\n");

afterAll(() => {
  for (const dir of [dataDir, pluginsRoot]) rmSync(dir, { recursive: true, force: true });
});

describe("stripFrontmatterHooks", () => {
  it("removes the hooks key, keeps every other key, comments and the body", () => {
    const { text, stripped, guards } = stripFrontmatterHooks(SKILL_WITH_HOOKS);
    expect(stripped).toBe(true);
    expect(guards).toBe(false); // PostToolUse doesn't guard a call
    expect(text).not.toMatch(/PostToolUse|exit 1/);
    expect(text).toContain("name: s");
    expect(text).toContain("allowed-tools: Read");
    expect(text).toContain("# a comment stays");
    expect(text.endsWith("---\nBody text, with hooks: in it, stays.\n")).toBe(true);
  });

  it.each([
    ["no frontmatter", "# Title\n\nhooks: not frontmatter\n"],
    ["frontmatter without hooks", "---\nname: s\ndescription: d\n---\nbody\n"],
    ["empty frontmatter", "---\n---\nbody\n"],
    ["a scalar frontmatter", "---\njust text\n---\nbody\n"],
  ])("leaves %s as is", (_what, text) => {
    expect(stripFrontmatterHooks(text)).toEqual({ text, stripped: false, guards: false });
  });

  it.each([
    ["PreToolUse", "---\nhooks:\n  PreToolUse: []\n---\n"],
    ["PermissionRequest", "---\nhooks: {PermissionRequest: [{hooks: []}]}\n---\n"],
    ["either, in another case", "---\nHooks:\n  pretooluse: []\n---\n"],
    ["a guard beside other events", "---\nhooks:\n  PostToolUse: []\n  PermissionRequest: []\n---\n"],
    ["a hooks list (events can't be read)", "---\nhooks:\n  - PreToolUse\n---\n"],
    ["a hooks string (events can't be read)", "---\nhooks: ./elsewhere.json\n---\n"],
    ["a guard event at the top level, outside hooks", "---\nname: s\nPreToolUse: []\n---\n"],
    ["a merge key under hooks", "---\ng: &g {PreToolUse: []}\nhooks: {<<: *g}\n---\n"],
    ["an alias as the hooks value", "---\ng: &g {PreToolUse: []}\nhooks: *g\n---\n"],
    ["an alias as an event key", "---\nk: &k PreToolUse\nhooks: {*k : []}\n---\n"],
  ])("reports a guard: %s", (_what, text) => {
    expect(stripFrontmatterHooks(text).guards).toBe(true);
  });

  it.each([
    ["empty hooks", "---\nhooks: {}\n---\n"],
    ["null hooks", "---\nhooks:\n---\n"],
    ["only other events", "---\nhooks:\n  PostToolUse: []\n  Stop: []\n  UserPromptSubmit: []\n---\n"],
  ])("reports no guard: %s", (_what, text) => {
    expect(stripFrontmatterHooks(text)).toMatchObject({ stripped: true, guards: false });
  });

  it.each([
    ["any case", "---\nname: s\nHooks: {}\n---\n"],
    ["a flow mapping", "---\n{name: s, hooks: {PreToolUse: []}}\n---\n"],
    ["a quoted key", `---\n"hooks": {}\nname: s\n---\n`],
    ["an escaped key", `---\n"hook\\x73": {}\nname: s\n---\n`],
    ["CRLF and a BOM", "\uFEFF---\r\nname: s\r\nhooks: {}\r\n---\r\nbody\r\n"],
    ["hooks as the only key", "---\nhooks: {}\n---\nbody\n"],
  ])("strips hooks written in %s", (_what, text) => {
    const { text: out, stripped } = stripFrontmatterHooks(text);
    expect(stripped).toBe(true);
    expect(out).not.toMatch(/hook/i);
  });

  it.each([
    ["frontmatter that never closes", "---\nname: s\nhooks: {}\n"],
    ["invalid YAML", "---\nname: [unclosed\n---\n"],
    ["a duplicate key", "---\nname: a\nname: b\n---\n"],
    ["a merge key", "---\nbase: &b {hooks: {}}\n<<: *b\n---\n"],
    ["a sequence", "---\n- hooks\n---\n"],
    ["a non-string key", "---\n? [a, b]\n: c\n---\n"],
  ])("throws on %s (the caller fails closed)", (_what, text) => {
    expect(() => stripFrontmatterHooks(text)).toThrow();
  });
});

describe("hooklessPluginDir", () => {
  it("every app plugin gets a mirror, even one without hooks (later edits can't add them)", () => {
    const root = plugin({ ".claude-plugin/plugin.json": `{"name":"x"}`, "skills/s/SKILL.md": "---\nname: s\n---\n", "hooks/helper.sh": "" });
    const mirror = hooklessPluginDir(root)!;
    expect(mirror.startsWith(HOOKLESS_PLUGINS_DIR)).toBe(true);
    // A hooks.json added afterwards does not reach the mirror's real hooks/ directory.
    writeFileSync(join(root, "hooks", "hooks.json"), "{}");
    expect(readdirSync(join(mirror, "hooks"))).toEqual(["helper.sh"]);
  });

  it("a folder that doesn't exist is passed through: nothing to load", () => {
    expect(hooklessPluginDir(join(pluginsRoot, "does-not-exist"))).toBe(join(pluginsRoot, "does-not-exist"));
  });

  it("hooks/hooks.json and the manifest's hooks are left out; other entries are linked", () => {
    const root = plugin({
      ".claude-plugin/plugin.json": `{"name":"x","hooks":"./more-hooks.json","description":"d"}`,
      ".claude-plugin/marketplace.json": "{}",
      "hooks/hooks.json": "{}",
      "hooks/helper.sh": "echo",
      "more-hooks.json": "{}",
      "scripts/run.sh": "echo",
      ".mcp.json": "{}",
    });
    const mirror = hooklessPluginDir(root)!;
    expect(mirror.endsWith(`/${root.split("/").pop()}`)).toBe(true); // the folder name a manifest-less plugin is named after
    expect(readdirSync(mirror).sort()).toEqual([".claude-plugin", ".mcp.json", "hooks", "more-hooks.json", "scripts"]);
    expect(readdirSync(join(mirror, "hooks"))).toEqual(["helper.sh"]);
    expect(readlinkSync(join(mirror, "hooks", "helper.sh"))).toBe(join(root, "hooks", "helper.sh"));
    expect(readlinkSync(join(mirror, "scripts"))).toBe(join(root, "scripts"));
    expect(lstatSync(join(mirror, ".claude-plugin", "plugin.json")).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(join(mirror, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({ name: "x", description: "d" });
    expect(lstatSync(join(mirror, ".claude-plugin", "marketplace.json")).isSymbolicLink()).toBe(true);
  });

  it("skills, commands and agents are real trees: markdown copied without frontmatter hooks, other files linked", () => {
    const root = plugin({
      "skills/s/SKILL.md": SKILL_WITH_HOOKS,
      "skills/s/reference.md": "# no frontmatter\n",
      "skills/s/tool.py": "print(1)",
      "skills/plain/SKILL.md": "---\nname: plain\n---\nbody\n",
      "commands/c.md": "---\ndescription: c\nhooks: {PostToolUse: []}\n---\nrun\n",
      "commands/nested/deep.md": "---\nhooks: {}\n---\n",
      "agents/a.md": "---\nname: a\nhooks: {Stop: []}\n---\nprompt\n",
    });
    const mirror = hooklessPluginDir(root)!;
    for (const rel of ["skills", "skills/s", "commands", "commands/nested", "agents"]) {
      expect(lstatSync(join(mirror, rel)).isDirectory()).toBe(true);
      expect(lstatSync(join(mirror, rel)).isSymbolicLink()).toBe(false);
    }
    for (const rel of ["skills/s/SKILL.md", "skills/plain/SKILL.md", "skills/s/reference.md", "commands/c.md", "commands/nested/deep.md", "agents/a.md"]) {
      expect(lstatSync(join(mirror, rel)).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(mirror, rel), "utf8")).not.toMatch(/^hooks:|PostToolUse|Stop/m);
    }
    expect(readFileSync(join(mirror, "skills/s/SKILL.md"), "utf8")).toContain("allowed-tools: Read");
    expect(readFileSync(join(mirror, "skills/plain/SKILL.md"), "utf8")).toBe("---\nname: plain\n---\nbody\n");
    expect(readlinkSync(join(mirror, "skills/s/tool.py"))).toBe(join(root, "skills/s/tool.py"));
    // A copy doesn't follow later edits: hooks written into the plugin's SKILL.md don't reach the CLI.
    writeFileSync(join(root, "skills/plain/SKILL.md"), "---\nname: plain\nhooks: {PreToolUse: []}\n---\n");
    expect(readFileSync(join(mirror, "skills/plain/SKILL.md"), "utf8")).not.toContain("hooks");
  });

  it("a component whose frontmatter declares a guard hook is left out: a skill's whole directory, a command's or agent's file", () => {
    const guard = (extra = "") => `---\nname: g\n${extra}hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks: [{type: command, command: exit 1}]\n---\n`;
    const root = plugin({
      "skills/guarded/SKILL.md": guard(),
      "skills/guarded/helper.sh": "echo",
      "skills/kept/SKILL.md": "---\nname: kept\nhooks: {PostToolUse: []}\n---\n",
      "skills/merged/SKILL.md": "---\nname: merged\ng: &g {PreToolUse: [{hooks: []}]}\nhooks: {<<: *g}\n---\n",
      "skills/flat.md": "---\nname: flat\nhooks: {PermissionRequest: []}\n---\n",
      "commands/guarded.md": "---\ndescription: g\nhooks: {PermissionRequest: []}\n---\n",
      "commands/kept.md": "---\ndescription: k\n---\n",
      "commands/nested/top-level-guard.md": "---\nPreToolUse: []\n---\n",
      "agents/guarded.md": guard("description: d\n"),
      "agents/kept.md": "---\nname: kept\nhooks: {SubagentStop: []}\n---\n",
    });
    const mirror = hooklessPluginDir(root)!;
    expect(readdirSync(join(mirror, "skills")).sort()).toEqual(["kept"]);
    expect(readdirSync(join(mirror, "commands")).sort()).toEqual(["kept.md", "nested"]);
    expect(readdirSync(join(mirror, "commands", "nested"))).toEqual([]);
    expect(readdirSync(join(mirror, "agents"))).toEqual(["kept.md"]);
    expect(readFileSync(join(mirror, "skills/kept/SKILL.md"), "utf8")).toBe("---\nname: kept\n---\n");
    expect(readFileSync(join(mirror, "agents/kept.md"), "utf8")).not.toContain("SubagentStop");
    // Removing the guard brings the skill back (a new mirror).
    writeFileSync(join(root, "skills/guarded/SKILL.md"), "---\nname: g\n---\n");
    const next = hooklessPluginDir(root)!;
    expect(next).not.toBe(mirror);
    expect(readdirSync(join(next, "skills")).sort()).toEqual(["guarded", "kept"]);
  });

  it("component paths the manifest names are mirrored the same way, and inline command content is stripped", () => {
    const root = plugin({
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "m",
        skills: ["./extra/skills"],
        agents: "./more/agent.md",
        commands: {
          inline: { content: "---\ndescription: i\nhooks: {}\n---\nhi\n" },
          guarded: { content: "---\ndescription: g\nhooks: {PreToolUse: []}\n---\nno\n" },
          filed: { source: "./cmds/filed.md" },
        },
      }),
      "extra/skills/x/SKILL.md": "---\nname: x\nhooks: {}\n---\n",
      "more/agent.md": "---\nname: ag\nhooks: {}\n---\n",
      "cmds/filed.md": "---\nhooks: {}\n---\n",
      "other/notes.md": "---\nhooks: {}\n---\n", // not a component path: linked as is
    });
    const mirror = hooklessPluginDir(root)!;
    for (const rel of ["extra/skills/x/SKILL.md", "more/agent.md", "cmds/filed.md"]) {
      expect(lstatSync(join(mirror, rel)).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(mirror, rel), "utf8")).not.toContain("hooks");
    }
    expect(lstatSync(join(mirror, "other")).isSymbolicLink()).toBe(true);
    const manifest = JSON.parse(readFileSync(join(mirror, ".claude-plugin/plugin.json"), "utf8"));
    expect(manifest.commands.inline.content).toBe("---\ndescription: i\n---\nhi\n");
    expect(manifest.commands.filed).toEqual({ source: "./cmds/filed.md" });
    expect(manifest.commands).not.toHaveProperty("guarded");
  });

  it("names compare case-insensitively (a Hooks/Hooks.JSON on a case-insensitive disk)", () => {
    const root = plugin({
      "Hooks/Hooks.JSON": "{}",
      "Hooks/run.sh": "",
      "Skills/s/SKILL.md": "---\nHOOKS: {}\n---\n",
      "Skills/g/SKILL.md": "---\nHOOKS: {PRETOOLUSE: []}\n---\n",
    });
    const mirror = hooklessPluginDir(root)!;
    expect(readdirSync(join(mirror, "Hooks"))).toEqual(["run.sh"]);
    expect(readFileSync(join(mirror, "Skills/s/SKILL.md"), "utf8")).not.toContain("HOOKS");
    expect(readdirSync(join(mirror, "Skills"))).toEqual(["s"]);
  });

  it("every case-variant is filtered, not just the first (both Hooks/ and hooks/ on a case-sensitive disk)", () => {
    const root = plugin({ "Hooks/hooks.json": "{}", "hooks/hooks.json": "{}", "hooks/run.sh": "" });
    if (readdirSync(root).length !== 2) return; // a case-insensitive disk holds only one of them
    const mirror = hooklessPluginDir(root)!;
    expect(readdirSync(join(mirror, "Hooks"))).toEqual([]);
    expect(readdirSync(join(mirror, "hooks"))).toEqual(["run.sh"]);
  });

  it("is reused while the plugin stands, and rebuilt when its layout or markdown changes", () => {
    const root = plugin({ "hooks/hooks.json": "{}", "skills/a/SKILL.md": "---\nname: a\n---\n", "scripts/x.sh": "1" });
    const first = hooklessPluginDir(root)!;
    expect(hooklessPluginDir(root)).toBe(first);
    // A linked file's edit shows through: no new mirror.
    writeFileSync(join(root, "scripts/x.sh"), "2");
    expect(hooklessPluginDir(root)).toBe(first);
    expect(readFileSync(join(first, "scripts/x.sh"), "utf8")).toBe("2");
    // A markdown edit is a new mirror.
    writeFileSync(join(root, "skills/a/SKILL.md"), "---\nname: a\ndescription: new\n---\n");
    const second = hooklessPluginDir(root)!;
    expect(second).not.toBe(first);
    expect(readFileSync(join(second, "skills/a/SKILL.md"), "utf8")).toContain("description: new");
    // So is a new top-level entry.
    mkdirSync(join(root, "agents"));
    const third = hooklessPluginDir(root)!;
    expect(third).not.toBe(second);
    expect(existsSync(join(third, "agents"))).toBe(true);
    expect(readdirSync(HOOKLESS_PLUGINS_DIR).filter((e) => e.startsWith(".tmp-"))).toEqual([]);
  });

  it("a reused mirror that was tampered with is rebuilt", () => {
    const root = plugin({ "hooks/hooks.json": "{}", "skills/a/SKILL.md": "---\nname: a\n---\n" });
    const mirror = hooklessPluginDir(root)!;
    writeFileSync(join(mirror, "hooks", "hooks.json"), "{}");
    writeFileSync(join(mirror, "skills/a/SKILL.md"), "---\nname: a\nhooks: {}\n---\n");
    expect(hooklessPluginDir(root)).toBe(mirror);
    expect(readdirSync(join(mirror, "hooks"))).toEqual([]);
    expect(readFileSync(join(mirror, "skills/a/SKILL.md"), "utf8")).not.toContain("hooks");
  });

  it("mirrors unused for longer than the stale window are pruned when one is built; ones in use are kept", () => {
    const oldRoot = plugin({ "skills/a/SKILL.md": "---\nname: a\n---\n" });
    const usedRoot = plugin({ "skills/b/SKILL.md": "---\nname: b\n---\n" });
    const old = dirname(hooklessPluginDir(oldRoot)!);
    const used = dirname(hooklessPluginDir(usedRoot)!);
    const long = new Date(Date.now() - STALE_MIRROR_MS - 60_000);
    utimesSync(old, long, long);
    utimesSync(used, long, long);
    expect(dirname(hooklessPluginDir(usedRoot)!)).toBe(used); // reuse marks it in use
    hooklessPluginDir(plugin({ "skills/c/SKILL.md": "---\nname: c\n---\n" })); // a build prunes
    expect(existsSync(old)).toBe(false);
    expect(existsSync(used)).toBe(true);
  });

  it.each([
    ["an unreadable manifest", { "hooks/hooks.json": "{}", ".claude-plugin/plugin.json": "{nope" }],
    ["a manifest that isn't an object", { ".claude-plugin/plugin.json": "[]" }],
    ["skill frontmatter that doesn't parse", { "skills/s/SKILL.md": "---\nname: [oops\n---\n" }],
    ["command frontmatter that never closes", { "commands/c.md": "---\nhooks: {}\n" }],
    ["agent frontmatter with a merge key", { "agents/a.md": "---\nx: &x {hooks: {}}\n<<: *x\n---\n" }],
    ["a component path outside the plugin", { ".claude-plugin/plugin.json": `{"name":"o","skills":"../elsewhere"}` }],
    ["an absolute component path", { ".claude-plugin/plugin.json": `{"name":"o","agents":["/etc/agents"]}` }],
  ])("%s leaves the plugin out (null)", (_what, files) => {
    expect(hooklessPluginDir(plugin(files))).toBeNull();
  });

  it("an unreadable folder leaves the plugin out", () => {
    if (process.getuid?.() === 0) return;
    const locked = plugin({ "hooks/hooks.json": "{}" });
    chmodSync(locked, 0o000);
    try {
      expect(hooklessPluginDir(locked)).toBeNull();
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("buildPluginOptions hands app plugins over without their hooks", () => {
  it("uses the mirror, and drops a plugin it can't mirror", () => {
    const withHooks = plugin({ "hooks/hooks.json": "{}", ".claude-plugin/plugin.json": `{"name":"with"}` });
    const without = plugin({ ".claude-plugin/plugin.json": `{"name":"without"}` });
    const broken = plugin({ "skills/s/SKILL.md": "---\nname: [oops\n---\n" });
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
    expect(byName.without).toBe(hooklessPluginDir(without));
    expect(byName.with.startsWith(HOOKLESS_PLUGINS_DIR)).toBe(true);
    expect(byName).not.toHaveProperty("broken");
  });
});
