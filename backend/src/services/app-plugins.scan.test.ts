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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
});
