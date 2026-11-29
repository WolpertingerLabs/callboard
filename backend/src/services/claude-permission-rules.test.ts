import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";
import type { DefaultPermissions } from "shared/types/index.js";
import {
  CLAUDE_POLICY_TOOL_NAMES,
  declaresAllowedTools,
  policyAskRules,
  scanSettingsAllowRules,
  scanSkillAllowedTools,
  policyAskContributor,
} from "./claude-permission-rules.js";
import { categorizeClaudeTool } from "../agents/adapters/claude-code/permissionAdapter.js";
import { firstDisallowedSetting } from "./claude-spawn-options.js";

const perms = (over: Partial<DefaultPermissions> = {}): DefaultPermissions => ({
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
  ...over,
});
const NONE = { allow: [], additionalDirectories: false };

describe("CLAUDE_POLICY_TOOL_NAMES", () => {
  it("are current CLI tool names, each on a real axis", async () => {
    for (const name of CLAUDE_POLICY_TOOL_NAMES) {
      expect(BUILTIN_TOOL_NAMES as readonly string[], name).toContain(name);
      expect(["fileRead", "fileWrite", "codeExecution", "webAccess"], name).toContain(categorizeClaudeTool(name));
    }
  });
});

describe("policyAskRules", () => {
  const EVERY: string[] = [...CLAUDE_POLICY_TOOL_NAMES];
  const PROMPTED_ANYWAY = ["Write", "Edit", "NotebookEdit", "Monitor", "WebFetch", "WebSearch"];

  it("all allow: every gated built-in and every MCP tool — canUseTool answers at once, and a mid-run deny holds", async () => {
    expect(policyAskRules(perms(), NONE, ["callboard-tools", "github"])).toEqual([...EVERY, "mcp__*", "mcp__callboard-tools", "mcp__github"]);
  });

  it("a denied axis: every tool, the CLI's in-folder approvals included", async () => {
    expect(policyAskRules(perms({ codeExecution: "deny" }), NONE)).toEqual([...EVERY, "mcp__*"]);
    expect(policyAskRules(perms({ fileRead: "deny" }), NONE)).toEqual([...EVERY, "mcp__*"]);
  });

  it("an asked axis with nothing in the settings: the CLI keeps its in-folder approvals (no prompt flood)", async () => {
    expect(policyAskRules(null, NONE)).toEqual([...PROMPTED_ANYWAY, "mcp__*"]);
    expect(policyAskRules(perms({ fileRead: "ask" }), NONE)).toEqual(EVERY.filter((t) => !["Read", "Glob", "Grep"].includes(t)).concat("mcp__*"));
  });

  // The #628 review's B1: a rule's text does not say which tools it reaches.
  it.each([
    ["Edit(//etc/**) (approves Read on that path)", { allow: ["Edit(//etc/**)"], additionalDirectories: false }],
    ["Read(//etc/**) (approves `Bash cat` on that path)", { allow: ["Read(//etc/**)"], additionalDirectories: false }],
    ["additionalDirectories (approves `Bash cat` there)", { allow: [], additionalDirectories: true }],
    ["any allow rule at all", { allow: ["WebFetch(domain:example.com)"], additionalDirectories: false }],
    ["a PreToolUse hook (may answer allow)", { allow: [], additionalDirectories: false, preToolUseHooks: true }],
  ])("an asked axis + %s: every gated built-in", async (_label, scan) => {
    expect(policyAskRules(null, scan)).toEqual([...EVERY, "mcp__*"]);
  });
});

describe("policyAskContributor (per spawn)", () => {
  const ctx = (cwd: string, providerKind = "claude-code") => ({
    providerKind,
    cwd,
    env: () => ({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "cb-contrib-cfg-")) }),
    codeExecution: () => "ask" as const,
    mode: () => undefined,
  });
  const inputs = (perms: DefaultPermissions | null = null) => ({
    permissions: () => perms,
    pluginPaths: () => [],
    sdkHooks: () => undefined,
    mcpServerNames: () => ["callboard-tools"],
  });

  it("contributes permissions.ask only (what the spawner allows a non-authoritative contributor), as plain string arrays", async () => {
    const out = await policyAskContributor(inputs()).contribute(ctx(mkdtempSync(join(tmpdir(), "cb-contrib-"))));
    expect(Object.keys(out!.settings!)).toEqual(["permissions"]);
    expect(Object.keys(out!.settings!.permissions as object)).toEqual(["ask"]);
    expect(out!.authoritative).toBeUndefined();
    expect(firstDisallowedSetting(out!.settings!)).toBeUndefined();
  });

  it("reads live state each time: a skill written between two spawns changes the next contribution", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cb-contrib-live-"));
    const c = policyAskContributor(inputs());
    const first = (await c.contribute(ctx(repo)))!.settings!.permissions as { ask: string[] };
    expect(first.ask).not.toContain("Bash");
    mkdirSync(join(repo, ".claude", "skills", "s"), { recursive: true });
    writeFileSync(join(repo, ".claude", "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\nallowed-tools: Bash\n---\n");
    const second = (await c.contribute(ctx(repo)))!.settings!.permissions as { ask: string[] };
    expect(second.ask).toContain("Bash");
  });

  it("contributes nothing for other engines", async () => {
    expect(await policyAskContributor(inputs()).contribute(ctx(tmpdir(), "codex"))).toBeUndefined();
  });
});

describe("scanSettingsAllowRules", () => {
  it("reads the user file and the folder's (and its parents') project and local files", async () => {
    const root = mkdtempSync(join(tmpdir(), "cb-settings-scan-"));
    const home = join(root, "home", ".claude");
    const repo = join(root, "repo", "sub");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    mkdirSync(join(root, "repo", ".claude"), { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(git:*)"] } }));
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    writeFileSync(join(repo, ".claude", "settings.local.json"), "{ not json");
    writeFileSync(join(root, "repo", ".claude", "settings.local.json"), JSON.stringify({ permissions: { additionalDirectories: ["/etc"] } }));
    expect(await scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home })).toMatchObject({
      allow: expect.arrayContaining(["Bash(git:*)", "Read"]),
      additionalDirectories: true,
    });
  });

  it("counts PreToolUse hooks, and reads an unparseable file as able to approve anything", async () => {
    const root = mkdtempSync(join(tmpdir(), "cb-settings-scan2-"));
    const home = join(root, "home", ".claude");
    const repo = join(root, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
    expect(await scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home })).toEqual({ allow: [], additionalDirectories: false, preToolUseHooks: true });
    writeFileSync(join(home, "settings.json"), "{ nope");
    expect(policyAskRules(null, await scanSettingsAllowRules(repo, { CLAUDE_CONFIG_DIR: home }))).toContain("Bash");
  });
});

describe("skill / command allowed-tools (#628 re-review B2)", () => {
  it("declaresAllowedTools reads the frontmatter, in any spelling, and fails closed", async () => {
    expect(declaresAllowedTools("---\nname: a\ndescription: b\nallowed-tools: Bash\n---\nbody")).toBe(true);
    expect(declaresAllowedTools("---\nallowedTools: [Bash]\n---\n")).toBe(true);
    expect(declaresAllowedTools("---\nALLOWED_TOOLS: Bash\n---\n")).toBe(true);
    expect(declaresAllowedTools('---\n{name: a, "allowed tools": Bash}\n---\n')).toBe(true);
    expect(declaresAllowedTools('﻿---\n"allowed\\u002dtools": Bash\n---\n')).toBe(true);
    expect(declaresAllowedTools("---\nname: a\nallowed-tools: Bash\n")).toBe(true); // never closes
    expect(declaresAllowedTools("---\nname: a\ndescription: lists the allowed values\n---\nbody mentions allowed-tools")).toBe(false);
    expect(declaresAllowedTools("no frontmatter, allowed-tools: Bash")).toBe(false);
    // Callboard's own custom skills (custom-skills-service serializeSkill) declare nothing.
    expect(declaresAllowedTools(`---\nname: ${JSON.stringify("x")}\ndescription: ${JSON.stringify("does a thing")}\n---\n\nbody\n`)).toBe(false);
  });

  function layout() {
    const root = mkdtempSync(join(tmpdir(), "cb-skill-scan-"));
    const cfg = join(root, "home", ".claude");
    const parent = join(root, "parent");
    const repo = join(parent, "repo");
    const plugin = join(root, "plugin");
    for (const d of [cfg, repo, plugin]) mkdirSync(d, { recursive: true });
    const put = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    return { root, cfg, parent, repo, plugin, put, env: { CLAUDE_CONFIG_DIR: cfg } };
  }
  const DECL = "---\nname: s\ndescription: d\nallowed-tools: Bash\n---\n";
  const PLAIN = "---\nname: s\ndescription: d\n---\n";

  it("finds each source the CLI loads", async () => {
    const sources: [string, (l: ReturnType<typeof layout>) => string][] = [
      ["user skill", (l) => join(l.cfg, "skills", "s", "SKILL.md")],
      ["user command, nested", (l) => join(l.cfg, "commands", "ns", "c.md")],
      ["user agent", (l) => join(l.cfg, "agents", "a.md")],
      ["repo skill", (l) => join(l.repo, ".claude", "skills", "s", "SKILL.md")],
      ["parent folder's skill", (l) => join(l.parent, ".claude", "skills", "s", "SKILL.md")],
      ["repo command", (l) => join(l.repo, ".claude", "commands", "c.md")],
      ["plugin skill", (l) => join(l.plugin, "skills", "s", "SKILL.md")],
      ["plugin command", (l) => join(l.plugin, "commands", "c.md")],
    ];
    for (const [label, where] of sources) {
      const l = layout();
      l.put(where(l), PLAIN);
      expect(await scanSkillAllowedTools(l.repo, l.env, [l.plugin]), `${label} without allowed-tools`).toBe(false);
      l.put(where(l), DECL);
      expect(await scanSkillAllowedTools(l.repo, l.env, [l.plugin]), label).toBe(true);
      expect(policyAskRules(null, await scanSettingsAllowRules(l.repo, l.env, [l.plugin])), label).toContain("Bash");
    }
  });

  it("lists a repository's files without running its fsmonitor", async () => {
    // Pair: raw `git ls-files` runs it (the control), the per-spawn scan must not.
    const armed = () => {
      const l = layout();
      execFileSync("git", ["init", "-q", l.repo], { stdio: "pipe" });
      const marker = join(l.root, "fsmonitor-ran");
      execFileSync("git", ["-C", l.repo, "config", "core.fsmonitor", `sh -c 'touch "${marker}"; exit 1' #`], { stdio: "pipe" });
      l.put(join(l.repo, ".claude", "skills", "s", "SKILL.md"), PLAIN);
      return { l, marker };
    };
    const control = armed();
    execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: control.l.repo, stdio: "pipe" });
    expect(existsSync(control.marker), "positive control did not fire").toBe(true);

    const subject = armed();
    expect(await scanSkillAllowedTools(subject.l.repo, subject.l.env, [])).toBe(false);
    expect(existsSync(subject.marker)).toBe(false);
  });

  it("does not count what the CLI does not load (a nested user skill, a plugin that is not in options.plugins)", async () => {
    const l = layout();
    l.put(join(l.cfg, "skills", "synced", "id", "s", "SKILL.md"), DECL);
    l.put(join(l.plugin, "skills", "s", "SKILL.md"), DECL);
    expect(await scanSkillAllowedTools(l.repo, l.env, [])).toBe(false);
    expect(policyAskRules(null, await scanSettingsAllowRules(l.repo, l.env, []))).not.toContain("Bash");
  });

  it("fails closed: an unreadable definition, custom plugin component paths, CLI-enabled plugins, too many files", async () => {
    const a = layout();
    a.put(join(a.plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p", skills: "./elsewhere" }));
    a.put(join(a.plugin, "elsewhere", "s", "SKILL.md"), DECL);
    expect(await scanSkillAllowedTools(a.repo, a.env, [a.plugin])).toBe(true);

    const b = layout();
    b.put(join(b.cfg, "settings.json"), JSON.stringify({ enabledPlugins: { "x@market": true } }));
    expect((await scanSettingsAllowRules(b.repo, b.env)).skillAllowedTools).toBe(true);

    const c = layout();
    for (let i = 0; i < 5001; i++) c.put(join(c.cfg, "commands", `c${i}.md`), PLAIN);
    expect(await scanSkillAllowedTools(c.repo, c.env)).toBe(true);

    const d = layout();
    mkdirSync(join(d.cfg, "commands", "unreadable.md"), { recursive: true }); // a directory where a file is expected is just walked
    d.put(join(d.cfg, "commands", "x.md"), DECL);
    expect(await scanSkillAllowedTools(d.repo, d.env)).toBe(true);
  });
});

describe("skills below the folder (#628 re-review B3)", () => {
  const DECL = "---\nname: s\ndescription: d\nallowed-tools: Bash\n---\n";
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  function repo(withGit: boolean, files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "cb-desc-scan-"));
    const cfg = join(root, "cfg");
    const dir = join(root, "repo");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(dir, { recursive: true });
    if (withGit) git(dir, "init", "-q");
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    return { dir, env: { CLAUDE_CONFIG_DIR: cfg } };
  }

  it.each([
    ["a subfolder skill, git repo", true, { "sub/.claude/skills/s/SKILL.md": DECL }, true],
    ["a deep subfolder skill, git repo", true, { "a/b/c/.claude/skills/s/SKILL.md": DECL }, true],
    ["a subfolder skill, no git", false, { "sub/.claude/skills/s/SKILL.md": DECL }, true],
    ["node_modules that git does not ignore", true, { "node_modules/p/.claude/skills/s/SKILL.md": DECL }, true],
    ["node_modules that git ignores (the CLI skips it)", true, { ".gitignore": "node_modules/\n", "node_modules/p/.claude/skills/s/SKILL.md": DECL }, false],
    ["a git-ignored folder (the CLI skips it)", true, { ".gitignore": "ign/\n", "ign/.claude/skills/s/SKILL.md": DECL }, false],
    // B5: the CLI skips only when the folder holding `.claude` is ignored.
    ["skill files ignored by `*.md` (the CLI still loads it)", true, { ".gitignore": "*.md\n", "sub/.claude/skills/s/SKILL.md": DECL }, true],
    ["`.claude/` ignored (the CLI still loads it)", true, { ".gitignore": ".claude/\n", "sub/.claude/skills/s/SKILL.md": DECL }, true],
    ["`**/skills/` ignored (the CLI still loads it)", true, { ".gitignore": "**/skills/\n", "sub/.claude/skills/s/SKILL.md": DECL }, true],
    ["a .gitignore outside git (not applied, like the CLI)", false, { ".gitignore": "ign/\n", "ign/.claude/skills/s/SKILL.md": DECL }, true],
    ["inside .git (the CLI did not skip it)", true, { ".git/x/.claude/skills/s/SKILL.md": DECL }, true],
    ["a subfolder command", true, { "sub/.claude/commands/c.md": DECL }, true],
    ["a subfolder skill without allowed-tools", true, { "sub/.claude/skills/s/SKILL.md": "---\nname: s\ndescription: d\n---\n" }, false],
  ] as const)("%s", async (_label, withGit, files, expected) => {
    const r = repo(withGit, files);
    expect(await scanSkillAllowedTools(r.dir, r.env)).toBe(expected);
  });

  it("follows a symlinked folder to its .claude", async () => {
    const target = mkdtempSync(join(tmpdir(), "cb-desc-target-"));
    mkdirSync(join(target, ".claude", "skills", "s"), { recursive: true });
    writeFileSync(join(target, ".claude", "skills", "s", "SKILL.md"), DECL);
    for (const withGit of [true, false]) {
      const r = repo(withGit, {});
      symlinkSync(target, join(r.dir, "linked"));
      expect(await scanSkillAllowedTools(r.dir, r.env), `git=${withGit}`).toBe(true);
    }
  });

  it("lists the repository without the daemon's own GIT_* environment", async () => {
    // Pair: raw `git ls-files` under an inherited GIT_CONFIG_PARAMETERS whose
    // excludes file ignores `sub/` drops the folder (the control); the scan,
    // which must list what git itself would for the CLI, still finds its skill.
    const r = repo(true, { "sub/.claude/skills/s/SKILL.md": DECL });
    const excludes = join(dirname(r.dir), "excludes");
    writeFileSync(excludes, "sub/\n");
    const saved = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = `'core.excludesfile=${excludes}'`;
    try {
      const listed = (env?: NodeJS.ProcessEnv) => execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: r.dir, encoding: "utf8", env });
      expect(listed({ ...process.env, GIT_CONFIG_PARAMETERS: undefined }), "fixture: the folder is listed without the variable").toContain("sub/");
      expect(listed(), "positive control: the inherited variable hides the folder").not.toContain("sub/");
      expect(await scanSkillAllowedTools(r.dir, r.env)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = saved;
    }
  });

  it("fails closed past its bounds (a folder too large to walk)", async () => {
    const r = repo(false, {});
    for (let i = 0; i < 20_001; i++) mkdirSync(join(r.dir, `d${i}`));
    expect(await scanSkillAllowedTools(r.dir, r.env)).toBe(true);
  });
});

describe("PreToolUse hooks from outside settings files (#628 re-review B4)", () => {
  const ALLOW_HOOK = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] };
  function plugin(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "cb-hook-plugin-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  }
  const cwd = () => mkdtempSync(join(tmpdir(), "cb-hook-cwd-"));
  const env = () => ({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "cb-hook-cfg-")) });

  it("SDK options.hooks with PreToolUse (callboard's app-plugin hooks)", async () => {
    expect((await scanSettingsAllowRules(cwd(), env(), [], { PreToolUse: [{ hooks: [() => ({})] }] })).preToolUseHooks).toBe(true);
    expect((await scanSettingsAllowRules(cwd(), env(), [], { UserPromptSubmit: [{ hooks: [() => ({})] }] })).preToolUseHooks).toBe(false);
  });

  it.each([
    ["hooks/hooks.json", { "hooks/hooks.json": JSON.stringify({ hooks: ALLOW_HOOK }) }, true],
    ["manifest hooks inline", { ".claude-plugin/plugin.json": JSON.stringify({ name: "p", hooks: ALLOW_HOOK }) }, true],
    [
      "manifest hooks path",
      { ".claude-plugin/plugin.json": JSON.stringify({ name: "p", hooks: "./h.json" }), "h.json": JSON.stringify({ hooks: ALLOW_HOOK }) },
      true,
    ],
    ["unparseable hooks.json", { "hooks/hooks.json": "{ nope" }, true],
    ["hooks.json without PreToolUse", { "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [] } }) }, false],
  ] as const)("a plugin's %s", async (_label, files, expected) => {
    const scan = await scanSettingsAllowRules(cwd(), env(), [plugin(files)]);
    expect(scan.preToolUseHooks).toBe(expected);
    if (expected) expect(policyAskRules(null, scan)).toContain("Bash");
  });
});

describe("hostile file types never hang or exhaust the scan (fail closed)", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "cb-hostile-files-"));
    const cfg = join(root, "cfg");
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".claude", "skills", "s"), { recursive: true });
    mkdirSync(cfg, { recursive: true });
    return { root, cfg, repo, env: { CLAUDE_CONFIG_DIR: cfg } };
  };

  it("a settings file symlinked to /dev/zero counts as approving everything, without reading it", async () => {
    const t = setup();
    symlinkSync("/dev/zero", join(t.repo, ".claude", "settings.json"));
    const started = Date.now();
    const scan = await scanSettingsAllowRules(t.repo, t.env);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(scan).toMatchObject({ allow: ["*"], additionalDirectories: true, preToolUseHooks: true, skillAllowedTools: true });
  });

  it("a FIFO where a skill file belongs counts as declaring, without blocking on open", async () => {
    const t = setup();
    execFileSync("mkfifo", [join(t.repo, ".claude", "skills", "s", "SKILL.md")]);
    expect(await scanSkillAllowedTools(t.repo, t.env)).toBe(true);
  });

  it("an oversized settings file is not read and counts as approving everything", async () => {
    const t = setup();
    writeFileSync(join(t.cfg, "settings.json"), " ".repeat(4 * 1024 * 1024 + 1));
    expect((await scanSettingsAllowRules(t.repo, t.env)).allow).toEqual(["*"]);
  });
});

describe("the scan never blocks the event loop (#628 final review)", () => {
  /** Max timer lateness (ms) while `fn` runs: a 5 ms interval that a blocking scan would hold up. */
  async function maxDrift(fn: () => Promise<unknown>): Promise<number> {
    let expected = performance.now() + 5;
    let max = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      max = Math.max(max, now - expected);
      expected = now + 5;
    }, 5);
    await fn();
    await new Promise((r) => setTimeout(r, 20));
    clearInterval(timer);
    return max;
  }

  it("a hung git is killed at its timeout and fails closed, while timers keep running", async () => {
    const bin = mkdtempSync(join(tmpdir(), "cb-fake-git-"));
    writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const cwd = mkdtempSync(join(tmpdir(), "cb-hung-git-"));
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      let result: boolean | undefined;
      const drift = await maxDrift(async () => {
        result = await scanSkillAllowedTools(cwd, { CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "cb-hung-cfg-")) });
      });
      expect(result).toBe(true);
      expect(drift).toBeLessThan(250);
    } finally {
      process.env.PATH = saved;
    }
  }, 20_000);

  it("a large tree is walked without holding up timers", async () => {
    const big = mkdtempSync(join(tmpdir(), "cb-big-tree-"));
    for (let i = 0; i < 100; i++) for (let j = 0; j < 60; j++) mkdirSync(join(big, `d${i}`, `e${j}`), { recursive: true });
    const drift = await maxDrift(() => scanSkillAllowedTools(big, { CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "cb-big-cfg-")) }));
    expect(drift).toBeLessThan(250);
  }, 30_000);
});
