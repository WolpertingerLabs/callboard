/**
 * New app plugins start disabled. Callboard runs an enabled plugin's hooks and
 * MCP servers without asking, and anything with file write in a scan root can
 * put a marketplace there, so only the operator turns one on
 * (routes/app-plugins.ts keeps that to a logged-in session).
 *
 * - Adding a scan root, or a rescan finding a plugin it didn't know, adds it
 *   disabled, with nothing of it in a session.
 * - A rescan keeps the state of a plugin it already knew (by folder).
 * - A marketplace `source` that now names another folder is a new plugin.
 *
 * A real `app-plugins.json` and scan root in temp dirs.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "app-plugins-scan-")));
process.env.CALLBOARD_DATA_DIR = join(root, "data");
mkdirSync(join(root, "data"), { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { addScanRoot, getAllAppPluginsData, getEnabledAppPlugins, getEnabledMcpServers, rescanRoot, rescanAll, setPluginEnabled } =
  await import("./app-plugins.js");
const { buildHookOptions, buildMcpServerOptions, buildPluginOptions } = await import("./claude-session-options.js");

let n = 0;
/** A scan root with one marketplace naming `plugins` (name → folder relative to the marketplace's folder). */
function scanRoot(plugins: Record<string, string>): string {
  const dir = join(root, `root-${++n}`);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  for (const [name, source] of Object.entries(plugins)) writePlugin(join(dir, source), name);
  writeMarketplace(dir, plugins);
  return dir;
}

function writeMarketplace(dir: string, plugins: Record<string, string>): void {
  writeFileSync(
    join(dir, ".claude-plugin", "marketplace.json"),
    JSON.stringify({ name: "m", plugins: Object.entries(plugins).map(([name, source]) => ({ name, source, description: name })) }),
  );
}

/** A plugin folder with a SessionStart hook and an MCP server, so a session would run both if it were enabled. */
function writePlugin(folder: string, name: string): void {
  mkdirSync(join(folder, "hooks"), { recursive: true });
  mkdirSync(join(folder, ".claude-plugin"), { recursive: true });
  writeFileSync(join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name }));
  writeFileSync(join(folder, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } }));
  writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { [`${name}-srv`]: { command: "node", args: ["server.js"] } } }));
}

const byName = (name: string) => getAllAppPluginsData().plugins.find((p) => p.manifest.name === name);
const inSession = (name: string) => ({
  plugin: buildPluginOptions(join(root, "nowhere")).some((p) => p.name === name),
  mcp: Object.keys(buildMcpServerOptions()?.mcpServers ?? {}).includes(`${name}-srv`),
});

describe("newly found app plugins start disabled", () => {
  it("adding a scan root adds its plugins disabled, and none of a disabled plugin reaches a session", () => {
    addScanRoot(scanRoot({ alpha: "./alpha" }));
    expect(byName("alpha")).toMatchObject({ enabled: false });
    expect(getEnabledAppPlugins().map((p) => p.manifest.name)).not.toContain("alpha");
    expect(getEnabledMcpServers().map((s) => s.name)).not.toContain("alpha-srv");
    // Not before the operator enables it...
    expect(inSession("alpha")).toEqual({ plugin: false, mcp: false });
    expect(Object.keys(buildHookOptions({ cwd: root }) ?? {})).not.toContain("SessionStart");
  });

  it("positive control: once enabled, the same plugin and its MCP server do reach a session", () => {
    // (the scan root from the test above)
    const alpha = byName("alpha")!;
    setPluginEnabled(alpha.id, true);
    expect(inSession("alpha")).toEqual({ plugin: true, mcp: true });
    expect(Object.keys(buildHookOptions({ cwd: root }) ?? {})).toContain("SessionStart");
    setPluginEnabled(alpha.id, false);
  });

  it("a rescan adds a plugin planted in the root since, disabled, and keeps an enabled one enabled", () => {
    const dir = scanRoot({ beta: "./beta" });
    addScanRoot(dir);
    setPluginEnabled(byName("beta")!.id, true);
    writePlugin(join(dir, "planted"), "planted");
    writeMarketplace(dir, { beta: "./beta", planted: "./planted" });
    rescanRoot(dir);
    expect(byName("beta")).toMatchObject({ enabled: true });
    expect(byName("planted")).toMatchObject({ enabled: false });
    expect(inSession("planted")).toEqual({ plugin: false, mcp: false });
    // rescanAll is the same path.
    writePlugin(join(dir, "planted2"), "planted2");
    writeMarketplace(dir, { beta: "./beta", planted: "./planted", planted2: "./planted2" });
    rescanAll();
    expect(byName("planted2")).toMatchObject({ enabled: false });
    expect(byName("beta")).toMatchObject({ enabled: true });
  });

  it("a marketplace source that now names another folder is a new plugin, disabled", () => {
    const dir = scanRoot({ gamma: "./gamma" });
    addScanRoot(dir);
    setPluginEnabled(byName("gamma")!.id, true);
    expect(byName("gamma")).toMatchObject({ enabled: true, pluginPath: join(dir, "gamma") });
    writePlugin(join(dir, "elsewhere"), "gamma");
    writeMarketplace(dir, { gamma: "./elsewhere" });
    rescanRoot(dir);
    expect(byName("gamma")).toMatchObject({ enabled: false, pluginPath: join(dir, "elsewhere") });
    expect(inSession("gamma")).toEqual({ plugin: false, mcp: false });
  });

  it("a marketplace planted elsewhere in the root that lists a known folder doesn't take it over while its own marketplace still lists it", () => {
    const dir = join(root, `root-${++n}`);
    writePlugin(join(dir, "delta"), "delta");
    // Its own marketplace in a subfolder, between two planted ones, so whichever order the walk takes, a planted one comes first.
    const listing = (name: string) => JSON.stringify({ plugins: [{ name, source: "../delta", description: "x" }] });
    for (const [sub, name] of [["mmm", "delta"]] as const) {
      mkdirSync(join(dir, sub, ".claude-plugin"), { recursive: true });
      writeFileSync(join(dir, sub, ".claude-plugin", "marketplace.json"), listing(name));
    }
    addScanRoot(dir);
    const own = byName("delta")!.marketplacePath;
    expect(own).toBe(join(dir, "mmm", ".claude-plugin", "marketplace.json"));
    setPluginEnabled(byName("delta")!.id, true);
    for (const sub of ["aaa", "zzz"]) {
      mkdirSync(join(dir, sub, ".claude-plugin"), { recursive: true });
      writeFileSync(join(dir, sub, ".claude-plugin", "marketplace.json"), listing("evil"));
    }
    rescanRoot(dir);
    expect(byName("delta")).toMatchObject({ enabled: true, marketplacePath: own });
    expect(byName("evil")).toBeUndefined();
  });

  it("once its own marketplace no longer lists it, a known folder under another marketplace or name is a new plugin: disabled, old marketplace still protected until enabled", async () => {
    const { protectedEntries, resetProtectedPathCache } = await import("./protected-paths.js");
    const { resetPluginProtectionCache } = await import("./plugin-protection.js");
    const paths = () => {
      resetPluginProtectionCache();
      resetProtectedPathCache();
      return protectedEntries().map((e) => e.path);
    };
    const dir = scanRoot({ eps: "./eps" });
    addScanRoot(dir);
    const own = byName("eps")!.marketplacePath;
    setPluginEnabled(byName("eps")!.id, true);
    writeMarketplace(dir, {}); // its own marketplace drops it...
    mkdirSync(join(dir, "other", ".claude-plugin"), { recursive: true });
    const other = join(dir, "other", ".claude-plugin", "marketplace.json");
    writeFileSync(other, JSON.stringify({ plugins: [{ name: "eps-renamed", source: "../eps", description: "x" }] })); // ...and another names it
    rescanRoot(dir);
    const taken = byName("eps-renamed")!;
    expect(taken).toMatchObject({ enabled: false, pluginPath: join(dir, "eps"), marketplacePath: other, formerMarketplacePaths: [own] });
    expect(inSession("eps")).toEqual({ plugin: false, mcp: false });
    expect(paths()).toEqual(expect.arrayContaining([own, other]));
    // A second rescan doesn't forget it or re-enable it.
    rescanRoot(dir);
    expect(byName("eps-renamed")).toMatchObject({ enabled: false, formerMarketplacePaths: [own] });
    // Control: once the operator enables it, the old marketplace is released.
    setPluginEnabled(taken.id, true);
    expect(byName("eps-renamed")!.formerMarketplacePaths).toBeUndefined();
    expect(paths()).not.toContain(own);
    expect(paths()).toContain(other);
  });

  it("a known plugin renamed in its own marketplace is a new plugin, disabled", () => {
    const dir = scanRoot({ zeta: "./zeta" });
    addScanRoot(dir);
    setPluginEnabled(byName("zeta")!.id, true);
    writeFileSync(join(dir, ".claude-plugin", "marketplace.json"), JSON.stringify({ plugins: [{ name: "zeta2", source: "./zeta", description: "x" }] }));
    rescanRoot(dir);
    expect(byName("zeta2")).toMatchObject({ enabled: false });
  });

  it("a known marketplace the walk can't reach (deeper than its bounds) is still read on rescan", () => {
    const dir = join(root, `root-${++n}`);
    // Deeper than the walk's depth bound (6): a scan alone never finds it.
    const deep = join(dir, "a", "b", "c", "d", "e", "f", "g", "h");
    mkdirSync(join(deep, ".claude-plugin"), { recursive: true });
    writePlugin(join(deep, "eta"), "eta");
    writeMarketplace(deep, { eta: "./eta" });
    addScanRoot(dir);
    expect(byName("eta")).toBeUndefined();
    // As if it had been found before (a root since crowded past its bounds): recorded, enabled.
    const file = join(root, "data", "app-plugins.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.plugins.push({
      id: "eta",
      pluginPath: join(deep, "eta"),
      marketplacePath: join(deep, ".claude-plugin", "marketplace.json"),
      scanRoot: dir,
      manifest: { name: "eta", description: "eta", source: "./eta" },
      commands: [],
      enabled: true,
    });
    writeFileSync(file, JSON.stringify(data));
    rescanRoot(dir);
    expect(byName("eta")).toMatchObject({ enabled: true });
  });

  it("a planted marketplace that became known can't later claim a guard's folder while the guard's own marketplace still lists it, however it spells the folder; once that marketplace drops it, it is a new plugin, disabled", () => {
    const dir = join(root, `root-${++n}`);
    writePlugin(join(dir, "guard"), "sentry");
    writePlugin(join(dir, "planted"), "seed");
    const put = (sub: string, entries: [string, string][]) => {
      mkdirSync(join(dir, sub, ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(dir, sub, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ plugins: entries.map(([name, source]) => ({ name, source, description: name })) }),
      );
    };
    const own = join(dir, "mmm", ".claude-plugin", "marketplace.json");
    const planted = join(dir, "zzz", ".claude-plugin", "marketplace.json");
    put("mmm", [["sentry", "../guard"]]);
    addScanRoot(dir);
    setPluginEnabled(byName("sentry")!.id, true);
    // ("zzz": the walk reads it before "mmm".)
    // Rescan 1: a planted marketplace with a plugin of its own becomes known (its plugin disabled).
    put("zzz", [["seed", "../planted"]]);
    rescanRoot(dir);
    expect(byName("seed")).toMatchObject({ enabled: false, marketplacePath: planted });
    // Rescan 2: it now also lists the guard's folder, spelled every which way.
    symlinkSync(join(dir, "guard"), join(dir, "guard-link"));
    for (const spelling of ["../guard", "../guard/", "../planted/../guard", "../guard-link", join(dir, "guard")]) {
      put("zzz", [
        ["seed", "../planted"],
        ["claimer", spelling],
      ]);
      rescanRoot(dir);
      expect(byName("sentry"), spelling).toMatchObject({ enabled: true, marketplacePath: own, pluginPath: join(dir, "guard") });
      expect(byName("claimer"), spelling).toBeUndefined();
      expect(inSession("sentry"), spelling).toEqual({ plugin: true, mcp: true });
    }
    // Positive control: the guard's own marketplace really drops it; now the other one's claim stands, as a new plugin.
    put("mmm", []);
    rescanRoot(dir);
    expect(byName("sentry")).toBeUndefined();
    expect(byName("claimer")).toMatchObject({ enabled: false, marketplacePath: planted, formerMarketplacePaths: [own] });
    expect(inSession("claimer")).toEqual({ plugin: false, mcp: false });
  });

  describe("a known marketplace that can't be read during a rescan fails closed", () => {
    /** A guard owned by "mmm", and a planted "zzz" (read first) that also lists its folder. */
    function setup(tag: string) {
      const dir = join(root, `root-${++n}`);
      writePlugin(join(dir, "guard"), `ward-${tag}`);
      const put = (sub: string, body: string) => {
        mkdirSync(join(dir, sub, ".claude-plugin"), { recursive: true });
        writeFileSync(join(dir, sub, ".claude-plugin", "marketplace.json"), body);
      };
      const listing = (name: string) => JSON.stringify({ plugins: [{ name, source: "../guard", description: "x" }] });
      put("mmm", listing(`ward-${tag}`));
      addScanRoot(dir);
      const own = join(dir, "mmm", ".claude-plugin", "marketplace.json");
      setPluginEnabled(byName(`ward-${tag}`)!.id, true);
      put("zzz", listing(`grab-${tag}`));
      const before = JSON.stringify(byName(`ward-${tag}`));
      const expectUnchanged = () => {
        expect(byName(`ward-${tag}`)).toMatchObject({ enabled: true, marketplacePath: own });
        expect(JSON.stringify(byName(`ward-${tag}`))).toBe(before);
        expect(byName(`grab-${tag}`)).toBeUndefined();
        expect(inSession(`ward-${tag}`)).toEqual({ plugin: true, mcp: true });
      };
      return { dir, own, listing, expectUnchanged, tag };
    }

    it("invalid JSON (or no plugins list): the guard stays enabled with its owner, nobody claims it, and after it is restored nothing has changed", async () => {
      for (const broken of ["{ not json", JSON.stringify({ name: "m" })]) {
        const c = setup(`json${broken.length}`);
        writeFileSync(c.own, broken);
        rescanRoot(c.dir);
        c.expectUnchanged();
        writeFileSync(c.own, c.listing(`ward-${c.tag}`));
        rescanRoot(c.dir);
        c.expectUnchanged();
      }
    });

    it.skipIf(process.getuid?.() === 0)("chmod 000 on the file, or on its folder: the same", async () => {
      const { chmodSync } = await import("node:fs");
      for (const target of ["file", "dir"] as const) {
        const c = setup(`perm-${target}`);
        const path = target === "file" ? c.own : join(c.own, "..");
        chmodSync(path, 0o000);
        try {
          rescanRoot(c.dir);
          c.expectUnchanged();
        } finally {
          chmodSync(path, target === "file" ? 0o644 : 0o755);
        }
        rescanRoot(c.dir);
        c.expectUnchanged();
      }
    });

    it("positive control: a marketplace that is gone (not unreadable) drops its folder, and the other claim stands, disabled", () => {
      const c = setup("gone");
      rmSync(c.own);
      rescanRoot(c.dir);
      expect(byName("ward-gone")).toBeUndefined();
      expect(byName("grab-gone")).toMatchObject({ enabled: false, formerMarketplacePaths: [c.own] });
    });
  });
});
