import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  OPEN_DATA_DIR_ENTRIES,
  PROTECTED_DATA_DIR_ENTRIES,
  checkProtectedPathUnconditionally,
  checkProtectedSearchRoot,
  checkProtectedWorkingDir,
  globStaticPrefix,
  protectedArgumentRefusal,
  protectedEntries,
  protectedFolderRefusal,
  protectedPathMessage,
  type CheckOptions,
} from "./protected-paths.js";

const root = mkdtempSync(join(tmpdir(), "protected-paths-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const home = join(root, "home");
const dataDir = join(home, ".callboard-dev");
const repo = join(root, "repo");
for (const d of [
  join(dataDir, "operator"),
  join(dataDir, "chats"),
  join(dataDir, "agent-workspaces", "a"),
  join(dataDir, "images"),
  repo,
  join(home, ".callboard", "operator"),
])
  mkdirSync(d, { recursive: true });
writeFileSync(join(dataDir, "operator", "seal.key"), "SEAL");
writeFileSync(join(repo, "ok.txt"), "ok");

const base: CheckOptions = { dataDir, home, settings: null, env: {} };
const check = (p: string, o: CheckOptions = {}) => checkProtectedPathUnconditionally(p, { ...base, cwd: repo, ...o });

describe("protectedEntries", () => {
  it("covers every class, rooted at the data dir and (for a dev data dir) ~/.callboard too", () => {
    const entries = protectedEntries(base);
    const classes = new Set(entries.map((e) => e.class));
    expect([...classes].sort()).toEqual(["agents", "daemon-state", "drawlatch", "identity", "injection", "seal", "secrets", "tool-store", "trust"]);
    expect(entries.map((e) => e.path)).toContain(join(dataDir, "operator"));
    expect(entries.map((e) => e.path)).toContain(join(home, ".callboard", "operator"));
    expect(entries.map((e) => e.path)).toContain(join(home, ".drawlatch"));
  });

  it("production doesn't protect the dev data dir", () => {
    const entries = protectedEntries({ ...base, dataDir: join(home, ".callboard") });
    expect(entries.some((e) => e.path.startsWith(dataDir))).toBe(false);
    expect(entries.filter((e) => e.path === join(home, ".callboard", "operator"))).toHaveLength(1);
  });

  it("adds the configured MCP config dirs and MCP_CONFIG_DIR", () => {
    const entries = protectedEntries({
      ...base,
      settings: { localMcpConfigDir: "~/mcp-local", remoteMcpConfigDir: "/srv/mcp-remote" },
      env: { MCP_CONFIG_DIR: "/opt/mcp" },
    });
    const paths = entries.map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining([join(home, "mcp-local"), "/srv/mcp-remote", "/opt/mcp"]));
  });

  it("no entry is also on the open list", () => {
    const open = new Set(OPEN_DATA_DIR_ENTRIES);
    expect(PROTECTED_DATA_DIR_ENTRIES.filter((e) => open.has(e.name))).toEqual([]);
  });
});

describe("checkProtectedPath", () => {
  it("each class of entry", () => {
    for (const e of PROTECTED_DATA_DIR_ENTRIES) {
      const p = e.kind === "dir" ? join(dataDir, e.name, "x") : join(dataDir, e.name);
      expect(check(p), e.name).toMatchObject({ class: e.class, relation: "inside" });
      // Reads too, except the readable entries.
      if (e.readable) expect(check(p, { access: "read" }), e.name).toBeNull();
      else expect(check(p, { access: "read" }), e.name).not.toBeNull();
    }
  });

  it("open entries and the data dir itself are not protected", () => {
    for (const name of OPEN_DATA_DIR_ENTRIES) expect(check(join(dataDir, name, "x")), name).toBeNull();
    expect(check(dataDir)).toBeNull();
    expect(check(join(repo, "ok.txt"))).toBeNull();
  });

  it("path boundaries: a sibling with a shared prefix is not inside", () => {
    expect(check(join(dataDir, "operator-notes.txt"))).toBeNull();
    expect(check(join(dataDir, "chats2", "x"))).toBeNull();
  });

  it("relative paths, ~, .., and file: URLs", () => {
    expect(check("operator/seal.key", { cwd: dataDir })).not.toBeNull();
    expect(check(relative(repo, join(dataDir, "operator", "seal.key")))).not.toBeNull();
    expect(check("~/.callboard-dev/operator/seal.key")).not.toBeNull();
    expect(check(join(repo, "..", "home", ".callboard-dev", "chats", "a.json"))).not.toBeNull();
    expect(check(pathToFileURL(join(dataDir, "operator", "seal.key")).href)).not.toBeNull();
  });

  it("custom skills: readable, not writable; searching them is fine", () => {
    const skill = join(dataDir, "custom-skills", "skills", "x", "SKILL.md");
    expect(check(skill, { access: "read" })).toBeNull();
    expect(check(skill)).toMatchObject({ class: "trust", readable: true });
    expect(protectedPathMessage(check(skill)!)).toMatch(/can read it but can't change it/);
    expect(checkProtectedSearchRoot(join(dataDir, "custom-skills"), { ...base, cwd: repo, refuseAncestors: true })).toBeNull();
    expect(checkProtectedWorkingDir(join(dataDir, "custom-skills-scoped", "a"), base)).not.toBeNull();
  });

  it("NUL bytes are refused as invalid", () => {
    expect(check(join(repo, "ok.txt\0"))).toMatchObject({ relation: "invalid" });
  });

  it("a symlinked parent, a symlink to the file, and `..` after a symlink", () => {
    const dir = join(root, "links");
    mkdirSync(dir);
    symlinkSync(join(dataDir, "operator"), join(dir, "op"));
    symlinkSync(join(dataDir, "operator", "seal.key"), join(dir, "key"));
    symlinkSync(join(dataDir, "operator"), join(dir, "deep"));
    expect(check(join(dir, "op", "seal.key"))).not.toBeNull();
    expect(check(join(dir, "key"))).not.toBeNull();
    // `deep/..` is the data dir physically, so `deep/../chats` is protected;
    // lexically it is `links/chats`.
    expect(check(`${join(dir, "deep")}/../chats/x.json`)).not.toBeNull();
    // A write target that doesn't exist yet, under a symlinked parent.
    expect(check(join(dir, "op", "new-dir", "new.json"))).not.toBeNull();
  });

  it("a symlinked data dir", () => {
    const linkedHome = join(root, "linked-home");
    mkdirSync(linkedHome);
    const realData = join(root, "real-data");
    mkdirSync(join(realData, "operator"), { recursive: true });
    symlinkSync(realData, join(linkedHome, "data"));
    const o = { dataDir: join(linkedHome, "data") };
    expect(check(join(realData, "operator", "seal.key"), o)).not.toBeNull();
    expect(check(join(linkedHome, "data", "operator", "seal.key"), o)).not.toBeNull();
  });

  it.runIf(process.platform === "darwin")("case variants on darwin", () => {
    expect(check(join(dataDir, "OPERATOR", "seal.key"))).not.toBeNull();
  });
});

describe("checkProtectedSearchRoot", () => {
  const search = (p: string, refuseAncestors: boolean) => checkProtectedSearchRoot(p, { ...base, cwd: repo, refuseAncestors });
  it("inside, ancestor, sibling", () => {
    expect(search(join(dataDir, "operator"), false)).toMatchObject({ relation: "inside" });
    expect(search(dataDir, true)).toMatchObject({ relation: "ancestor" });
    expect(search(home, true)).toMatchObject({ relation: "ancestor" });
    expect(search("/", true)).toMatchObject({ relation: "ancestor" });
    expect(search(dataDir, false)).toBeNull();
    expect(search(repo, true)).toBeNull();
    expect(search(join(dataDir, "agent-workspaces"), true)).toBeNull();
  });
});

describe("globStaticPrefix", () => {
  it.each([
    ["**/*.ts", ""],
    ["src/**/*.ts", "src"],
    ["/abs/dir/*.json", "/abs/dir"],
    ["/*", "/"],
    ["../../x/{a,b}/y", "../../x"],
    ["a/b.txt", "a"],
  ])("%s → %s", (pattern, prefix) => expect(globStaticPrefix(pattern)).toBe(prefix));
});

describe("working dirs and Callboard tool arguments", () => {
  it("a folder inside a protected entry is refused; the data dir itself is allowed", () => {
    expect(checkProtectedWorkingDir(join(dataDir, "operator"), base)).not.toBeNull();
    expect(checkProtectedWorkingDir(dataDir, base)).toBeNull();
    expect(checkProtectedWorkingDir(join(dataDir, "agent-workspaces", "a"), base)).toBeNull();
  });

  it("argument refusals read the live list (the daemon's own data dir)", () => {
    // DATA_DIR here is the test process's; just pin the shapes.
    expect(protectedArgumentRefusal([undefined, null])).toBeNull();
    expect(protectedFolderRefusal([undefined])).toBeNull();
    expect(protectedArgumentRefusal([join(repo, "ok\0")])).toBeNull(); // the tool's own validation reports it
  });

  it("the message names the class and points at Callboard's tools", () => {
    const hit = check(join(dataDir, "operator", "seal.key"))!;
    expect(protectedPathMessage(hit)).toMatch(/protected control files \(the seal key and caller grants\).*Callboard's tools or the Settings UI/);
  });
});

/**
 * Completeness: every name Callboard joins onto the data dir is classified.
 * A new data-dir file has to be added to PROTECTED_DATA_DIR_ENTRIES or to
 * OPEN_DATA_DIR_ENTRIES.
 */
describe("inventory completeness", () => {
  const srcRoot = resolve(__dirname, "..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(p);
    }
  };
  walk(srcRoot);
  files.push(resolve(srcRoot, "../../bin/callboard.js"));

  // `dataDir` in these files is an agent's own directory (under agents/), not the data dir.
  const AGENT_DIR_FILES = new Set(["services/agent-file-service.ts", "routes/agent-export-import.ts"]);

  it('every join(DATA_DIR, "<name>") and *_DIRNAME constant is protected or open', () => {
    const known = new Set([...PROTECTED_DATA_DIR_ENTRIES.map((e) => e.name), ...OPEN_DATA_DIR_ENTRIES]);
    const found = new Map<string, string>();
    const re = /join\(\s*(?:DATA_DIR|dataDir|options\.dataDir|this\.options\.dataDir)\s*,\s*["'`]([^"'`$/]+)/g;
    const dirname = /_DIRNAME\s*=\s*["']([^"']+)["']/g;
    for (const f of files) {
      const rel = relative(srcRoot, f);
      const text = readFileSync(f, "utf-8");
      if (!AGENT_DIR_FILES.has(rel)) for (const m of text.matchAll(re)) found.set(m[1], rel);
      for (const m of text.matchAll(dirname)) found.set(m[1], rel);
    }
    expect(found.size).toBeGreaterThan(30); // the scan is still finding them
    const unclassified = [...found].filter(([name]) => !known.has(name)).map(([name, f]) => `${name} (${f})`);
    expect(unclassified).toEqual([]);
  });
});
