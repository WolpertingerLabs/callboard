/**
 * App plugin folders as protected control paths (plugin-protection.ts,
 * protected-paths.ts): what is protected, the walk for symlinks that leave a
 * folder and its fail-closed bounds, the Code-execution-Allow exemption, and
 * that a session folder inside a plugin is still allowed.
 *
 * Real files in temp dirs; `app-plugins.json` written as a scan would.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-protection-")));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
process.env.CALLBOARD_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { MAX_WALK_ENTRIES, commandWords, pluginProtectedEntries, pluginProtectionProblem, resetPluginProtectionCache, walkPluginFolder } =
  await import("./plugin-protection.js");
const {
  checkProtectedPathUnconditionally,
  checkProtectedSearchRoot,
  checkProtectedWorkingDir,
  pluginEntryContaining,
  protectedArgumentRefusal,
  protectedEntries,
  protectedFolderRefusal,
  protectedPathForms,
  protectedPathMessage,
  resetProtectedPathCache,
} = await import("./protected-paths.js");

let n = 0;
interface Fixture {
  plugin: string;
  marketplace: string;
  outside: string;
  repo: string;
}

/** A plugin folder with a hook script and a sibling it requires, an outside dir, a repo, and app-plugins.json listing it. */
function fixture(opts: { enabled?: boolean; servers?: unknown[]; extra?: (f: Fixture) => void } = {}): Fixture {
  const dir = join(root, `case-${++n}`);
  const f: Fixture = {
    plugin: join(dir, "plugins", "probe"),
    marketplace: join(dir, "plugins", ".claude-plugin", "marketplace.json"),
    outside: join(dir, "outside"),
    repo: join(dir, "repo"),
  };
  for (const d of [join(f.plugin, "hooks"), join(dir, "plugins", ".claude-plugin"), f.outside, f.repo]) mkdirSync(d, { recursive: true });
  writeFileSync(join(f.plugin, "hooks", "guard.js"), "require('./lib.js')");
  writeFileSync(join(f.plugin, "hooks", "lib.js"), "module.exports = 'deny'");
  writeFileSync(f.marketplace, "{}");
  opts.extra?.(f);
  const record = {
    id: `p${n}`,
    pluginPath: f.plugin,
    marketplacePath: f.marketplace,
    scanRoot: dir,
    manifest: { name: "probe" },
    commands: [],
    enabled: opts.enabled ?? true,
    ...(opts.servers && { mcpServers: opts.servers }),
  };
  writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: [record] }));
  resetPluginProtectionCache();
  resetProtectedPathCache();
  return f;
}

beforeEach(() => {
  resetPluginProtectionCache();
  resetProtectedPathCache();
});

const opts = { dataDir, home, settings: null, env: {} };
const write = (p: string, cwd: string, o: { allowPluginWrites?: boolean } = {}) =>
  checkProtectedPathUnconditionally(p, { ...opts, cwd, access: "write", ...o });
const read = (p: string, cwd: string) => checkProtectedPathUnconditionally(p, { ...opts, cwd, access: "read" });

describe("which plugin paths are protected", () => {
  it("the folder, its marketplace.json, enabled or not; readable, class plugin", () => {
    for (const enabled of [true, false]) {
      const f = fixture({ enabled });
      const entries = protectedEntries(opts).filter((e) => e.class === "plugin");
      expect(entries).toEqual(
        expect.arrayContaining([
          { path: f.plugin, kind: "dir", class: "plugin", readable: true },
          { path: f.marketplace, kind: "file", class: "plugin", readable: true },
        ]),
      );
    }
  });

  it("a write anywhere in the folder is refused, including a new file and a sibling an interpreter would load; a read is not", () => {
    const f = fixture();
    for (const p of [
      join(f.plugin, "hooks", "lib.js"),
      join(f.plugin, "hooks", "guard.js"),
      join(f.plugin, "new.js"),
      join(f.plugin, "node_modules", "x", "index.js"),
      f.marketplace,
    ]) {
      expect(write(p, f.repo), p).toMatchObject({ class: "plugin", relation: "inside", readable: true });
      expect(read(p, f.repo), p).toBeNull();
    }
    // Control: the repo next door is not protected.
    expect(write(join(f.repo, "ok.txt"), f.repo)).toBeNull();
  });

  it("through a symlink in the chat's folder, or `..` out of it, the write is still refused", () => {
    const f = fixture();
    symlinkSync(join(f.plugin, "hooks"), join(f.repo, "h"));
    symlinkSync(join(f.plugin, "hooks", "lib.js"), join(f.repo, "lib.js"));
    expect(write("h/lib.js", f.repo)).toMatchObject({ class: "plugin" });
    expect(write("lib.js", f.repo)).toMatchObject({ class: "plugin" });
    expect(write("../plugins/probe/hooks/lib.js", f.repo)).toMatchObject({ class: "plugin" });
  });

  it("Code execution Allow (allowPluginWrites) may write it; every other entry stays protected", () => {
    const f = fixture();
    expect(write(join(f.plugin, "hooks", "lib.js"), f.repo, { allowPluginWrites: true })).toBeNull();
    expect(write(join(dataDir, "app-plugins.json"), f.repo, { allowPluginWrites: true })).toMatchObject({ class: "trust" });
  });

  it("a session folder inside a plugin is allowed, and its files stay write-protected from it", () => {
    const f = fixture();
    expect(checkProtectedWorkingDir(f.plugin, opts)).toBeNull();
    expect(checkProtectedWorkingDir(join(f.plugin, "hooks"), opts)).toBeNull();
    expect(write("hooks/lib.js", f.plugin)).toMatchObject({ class: "plugin" });
    expect(write("planted.js", f.plugin)).toMatchObject({ class: "plugin" });
    expect(pluginEntryContaining(join(f.plugin, "hooks"), opts)).toMatchObject({ entry: f.plugin });
    expect(pluginEntryContaining(f.repo, opts)).toBeNull();
  });

  it("searching a plugin, or a folder above it, is fine (it is readable)", () => {
    const f = fixture();
    expect(checkProtectedSearchRoot(f.plugin, { ...opts, cwd: f.repo, refuseAncestors: true })).toBeNull();
    expect(checkProtectedSearchRoot(join(f.plugin, ".."), { ...opts, cwd: f.repo, refuseAncestors: true })).toBeNull();
  });

  it("Codex: the folder and the marketplace are read-only entries, not none", () => {
    const f = fixture();
    const forms = protectedPathForms(opts);
    expect(forms.readable).toEqual(expect.arrayContaining([f.plugin, f.marketplace]));
    expect(forms.none).not.toContain(f.plugin);
  });

  it("the refusal names a plugin and the way out", () => {
    const f = fixture();
    const msg = protectedPathMessage(write(join(f.plugin, "hooks", "lib.js"), f.repo)!);
    expect(msg).toMatch(/installed app plugin's code, which Callboard runs/);
    expect(msg).toMatch(/Code execution is Allow/);
  });

  it("an MCP server's .mcp.json folder and the files its command and args name outside the plugin are protected; bare names, flags and URLs are not", () => {
    // The fixture's outside folder, named before it is made (fixture numbers its cases).
    const outside = join(root, `case-${n + 1}`, "outside");
    const server = join(outside, "server.js");
    const mcpDir = join(outside, "mcp");
    const f = fixture({
      extra: () => {
        mkdirSync(mcpDir);
        writeFileSync(server, "");
        writeFileSync(join(mcpDir, "rel.js"), "");
      },
      servers: [
        { id: "s1", name: "a", sourcePluginId: "p", enabled: true, type: "stdio", command: "node", args: ["-y", "@scope/pkg", "https://x/y", server] },
        { id: "s2", name: "b", sourcePluginId: "p", enabled: true, type: "stdio", command: "node", args: ["./rel.js"], mcpJsonDir: mcpDir },
      ],
    });
    const paths = protectedEntries(opts)
      .filter((e) => e.class === "plugin")
      .map((e) => e.path);
    expect(paths).toContain(server);
    expect(paths).toContain(mcpDir);
    expect(write(server, f.repo)).toMatchObject({ class: "plugin" });
    expect(write(join(mcpDir, "rel.js"), f.repo)).toMatchObject({ class: "plugin" });
    expect(paths.some((p) => p.endsWith("@scope/pkg") || p.includes("https"))).toBe(false);
  });

  it("an unreadable or missing app-plugins.json protects nothing extra (nothing runs from it either)", () => {
    writeFileSync(join(dataDir, "app-plugins.json"), "{ not json");
    resetPluginProtectionCache();
    expect(pluginProtectedEntries([dataDir])).toEqual([]);
    rmSync(join(dataDir, "app-plugins.json"));
    expect(pluginProtectedEntries([dataDir])).toEqual([]);
  });

  it("picks up a change to app-plugins.json at once (a new plugin from a rescan)", () => {
    fixture();
    const before = pluginProtectedEntries([dataDir]).map((e) => e.path);
    const f = fixture();
    expect(pluginProtectedEntries([dataDir]).map((e) => e.path)).toContain(f.plugin);
    expect(before).not.toContain(f.plugin);
  });
});

describe("files hook commands name outside the plugin", () => {
  it("absolute paths in a hook command (quoted, after =, ${CLAUDE_PLUGIN_ROOT}-relative ones excepted) are protected; relative words are not", () => {
    const dir = join(root, `case-${n + 1}`);
    const outsideDir = join(dir, "outside");
    const script = join(outsideDir, "guard.sh");
    const config = join(outsideDir, "guard.json");
    const viaHome = join(home, "hook-helper.sh");
    const f = fixture({
      extra: () => {
        writeFileSync(script, "");
        writeFileSync(config, "{}");
        mkdirSync(home, { recursive: true });
        writeFileSync(viaHome, "");
      },
    });
    const hooks = {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            { type: "command", command: `bash "${script}" --config=${config} && node \${CLAUDE_PLUGIN_ROOT}/hooks/guard.js` },
            { type: "command", command: "bash ~/hook-helper.sh relative/thing.sh" },
          ],
        },
      ],
    };
    const data = JSON.parse(readFileSync(join(dataDir, "app-plugins.json"), "utf8"));
    data.plugins[0].hooksConfig = { hooks };
    writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify(data));
    resetPluginProtectionCache();
    resetProtectedPathCache();
    for (const p of [script, config]) expect(write(p, f.repo), p).toMatchObject({ class: "plugin" });
    // `~` is the daemon's home, not the test's: only check what it reaches when it is this one.
    const paths = protectedEntries(opts).map((e) => e.path);
    expect(paths.some((p) => p.endsWith("relative/thing.sh"))).toBe(false);
    // Control: the folder's other files are not.
    expect(write(join(outsideDir, "other.txt"), f.repo)).toBeNull();
  });

  it("${CLAUDE_PLUGIN_ROOT}/.. in a hook command or an MCP argument is normalised first, so a file it names outside the plugin is protected", () => {
    const outsideDir = join(root, `case-${n + 1}`, "outside");
    const hookScript = join(outsideDir, "h.js");
    const serverScript = join(outsideDir, "srv.js");
    const f = fixture({
      extra: () => {
        writeFileSync(hookScript, "");
        writeFileSync(serverScript, "");
      },
      servers: [
        { id: "s", name: "s", sourcePluginId: "p", enabled: true, type: "stdio", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/../../outside/srv.js"] },
      ],
    });
    const data = JSON.parse(readFileSync(join(dataDir, "app-plugins.json"), "utf8"));
    data.plugins[0].hooksConfig = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/../../outside/h.js"' }] }] } };
    writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify(data));
    resetPluginProtectionCache();
    resetProtectedPathCache();
    expect(write(hookScript, f.repo)).toMatchObject({ class: "plugin" });
    expect(write(serverScript, f.repo)).toMatchObject({ class: "plugin" });
    // Control: a sibling neither names isn't.
    expect(write(join(outsideDir, "other.js"), f.repo)).toBeNull();
  });

  it("commandWords splits on blanks and shell punctuation, keeps the part after =, and drops quotes", () => {
    expect(commandWords(`a "/x y" --c=/z;/w|v && 'q'`)).toEqual(["a", "/x", "y", "--c=/z", "/z", "/w", "v", "q"]);
  });
});

describe("symlinks that leave the plugin folder", () => {
  it("a file or folder a symlink reaches outside is protected, and so is what it links to in turn", () => {
    const f = fixture({
      extra: (fx) => {
        writeFileSync(join(fx.outside, "shared.js"), "");
        mkdirSync(join(fx.outside, "lib"));
        mkdirSync(join(fx.outside, "deeper"));
        writeFileSync(join(fx.outside, "deeper", "x.js"), "");
        symlinkSync(join(fx.outside, "deeper"), join(fx.outside, "lib", "deeper"));
        symlinkSync(join(fx.outside, "shared.js"), join(fx.plugin, "hooks", "shared.js"));
        symlinkSync(join(fx.outside, "lib"), join(fx.plugin, "lib"));
      },
    });
    expect(write(join(f.outside, "shared.js"), f.repo)).toMatchObject({ class: "plugin" });
    expect(write(join(f.outside, "lib", "new.js"), f.repo)).toMatchObject({ class: "plugin" });
    expect(write(join(f.outside, "deeper", "x.js"), f.repo)).toMatchObject({ class: "plugin" });
    // Control: the rest of the outside folder is not.
    expect(write(join(f.outside, "unrelated.js"), f.repo)).toBeNull();
    expect(pluginProtectionProblem(f.plugin)).toBeNull();
  });

  it("a dangling symlink's target is protected, so a write can't create the file it would run", () => {
    const f = fixture({ extra: (fx) => symlinkSync(join(fx.outside, "later.js"), join(fx.plugin, "hooks", "later.js")) });
    expect(write(join(f.outside, "later.js"), f.repo)).toMatchObject({ class: "plugin" });
  });

  it("a symlink inside the folder to inside the folder adds nothing", () => {
    const f = fixture({ extra: (fx) => symlinkSync(join(fx.plugin, "hooks"), join(fx.plugin, "h2")) });
    expect(walkPluginFolder(f.plugin, { home }).outside).toEqual([]);
  });

  it("fails closed when a symlink reaches a folder containing the plugin, the home directory or the temp directory", () => {
    for (const target of [(fx: Fixture) => join(fx.plugin, ".."), () => home, () => tmpdir()]) {
      const f = fixture({ extra: (fx) => symlinkSync(target(fx), join(fx.plugin, "up")) });
      mkdirSync(home, { recursive: true });
      const r = walkPluginFolder(f.plugin, { home });
      expect(r.problem).toMatch(/contains the plugin, or is the home, temp or root directory/);
    }
  });

  it("fails closed past its bounds", () => {
    const f = fixture({
      extra: (fx) => {
        for (let i = 0; i < 20; i++) writeFileSync(join(fx.plugin, `f${i}`), "");
        mkdirSync(join(fx.plugin, "a", "b", "c"), { recursive: true });
      },
    });
    expect(walkPluginFolder(f.plugin, { home, maxEntries: 10 }).problem).toMatch(/more than 10 entries/);
    expect(walkPluginFolder(f.plugin, { home, maxDepth: 1 }).problem).toMatch(/nested deeper than 1 levels/);
    expect(walkPluginFolder(f.plugin, { home }).problem).toBeUndefined();
    expect(MAX_WALK_ENTRIES).toBeGreaterThanOrEqual(10_000);
  });

  it("pluginProtectionProblem reports a failed walk, and a missing folder has none", () => {
    const f = fixture({ extra: (fx) => symlinkSync(tmpdir(), join(fx.plugin, "tmp")) });
    expect(pluginProtectionProblem(f.plugin)).toMatch(/temp/);
    expect(pluginProtectionProblem(join(root, "nope"))).toBeNull();
  });
});

describe("Callboard's own tools", () => {
  it("read arguments in a plugin are allowed (it is readable); a folder argument inside one is allowed", () => {
    const f = fixture();
    expect(protectedArgumentRefusal([join(f.plugin, "hooks", "lib.js")])).toBeNull();
    expect(protectedFolderRefusal([join(f.plugin, "hooks")])).toBeNull();
  });
});
