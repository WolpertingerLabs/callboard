import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  OPEN_DATA_DIR_ENTRIES,
  PACKAGE_ROOT_ENV,
  PROTECTED_DATA_DIR_ENTRIES,
  checkProtectedPathUnconditionally,
  checkProtectedSearchRoot,
  checkProtectedWorkingDir,
  globStaticPrefix,
  protectedArgumentRefusal,
  protectedEntries,
  protectedFolderRefusal,
  protectedPathForms,
  protectedPathMessage,
  sandboxDenyForm,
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

  it("production protects the dev data dir too, and each only once", () => {
    const entries = protectedEntries({ ...base, dataDir: join(home, ".callboard") });
    expect(entries.map((e) => e.path)).toContain(join(dataDir, "operator"));
    expect(entries.filter((e) => e.path === join(home, ".callboard", "operator"))).toHaveLength(1);
    expect(entries.filter((e) => e.path === join(dataDir, "operator"))).toHaveLength(1);
  });

  it("the package root's .env is protected", () => {
    const pkgEnv = join(root, "pkg", ".env");
    expect(protectedEntries({ ...base, packageRootEnv: pkgEnv })).toContainEqual({ path: pkgEnv, kind: "file", class: "secrets" });
    expect(check(pkgEnv, { packageRootEnv: pkgEnv })).toMatchObject({ class: "secrets" });
    expect(PACKAGE_ROOT_ENV).toMatch(/[\\/]\.env$/);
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

  // #645 review B1. Both forms reach a protected file through an in-folder
  // symlink; each test has an unprotected positive control through the same shape.
  it.runIf(process.platform !== "win32")("B1(a): a symlink whose name contains a backslash (an ordinary character on POSIX)", () => {
    const dir = join(root, "b1a");
    mkdirSync(dir);
    symlinkSync(join(dataDir, "operator"), join(dir, "a\\b"));
    symlinkSync(join(repo), join(dir, "c\\d"));
    expect(check(join(dir, "a\\b", "seal.key"))).toMatchObject({ class: "seal", relation: "inside" });
    expect(check("a\\b/seal.key", { cwd: dir })).not.toBeNull();
    // Positive control: the same shape to an unprotected target.
    expect(check(join(dir, "c\\d", "ok.txt"))).toBeNull();
  });

  it("B1(b): a missing component, then `..` back into a symlink", () => {
    const dir = join(root, "b1b");
    mkdirSync(dir);
    symlinkSync(join(dataDir, "operator"), join(dir, "op"));
    symlinkSync(repo, join(dir, "ok"));
    expect(check(`${dir}/missing/../op/seal.key`)).toMatchObject({ class: "seal", relation: "inside" });
    expect(check("missing/deeper/../../op/seal.key", { cwd: dir })).not.toBeNull();
    expect(check(`${dir}/missing/../ok/ok.txt`)).toBeNull();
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

describe("sandbox deny forms (Codex can't deny an entry whose parent is missing)", () => {
  it("an existing path, and a missing leaf under an existing dir, are themselves", () => {
    expect(sandboxDenyForm(join(dataDir, "operator"))).toBe(join(dataDir, "operator"));
    expect(sandboxDenyForm(join(dataDir, "trash"))).toBe(join(dataDir, "trash"));
  });

  it("a missing entry under a missing dir collapses to the highest missing ancestor", () => {
    expect(sandboxDenyForm(join(home, ".nope-dev", "operator"))).toBe(join(home, ".nope-dev"));
    expect(sandboxDenyForm(join(home, ".nope-dev", "a", "b", "c"))).toBe(join(home, ".nope-dev"));
  });

  it("protectedPathForms: ~/.callboard-dev's entries become ~/.callboard-dev when it doesn't exist; readable ones under it are denied", () => {
    const h = join(root, "forms-home");
    const d = join(h, ".callboard");
    mkdirSync(join(d, "operator"), { recursive: true });
    const f = protectedPathForms({ dataDir: d, home: h, settings: null, env: {}, packageRootEnv: join(root, "pkg", ".env") });
    expect(f.none).toContain(join(h, ".callboard-dev"));
    expect(f.none.some((p) => p.startsWith(join(h, ".callboard-dev") + "/"))).toBe(false);
    expect(f.readable).toContain(join(d, "custom-skills")); // a missing leaf under an existing data dir stays readable
    expect(f.readable.some((p) => p.startsWith(join(h, ".callboard-dev")))).toBe(false);
    expect(f.none).toContain(join(d, "operator"));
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

  /** Every name Callboard puts directly under the data dir, as far as a scan can see. */
  function scan(texts: { rel: string; text: string }[]): { found: Map<string, string>; unresolved: string[] } {
    const ROOT = String.raw`(?:DATA_DIR|dataDir|options\.dataDir|this\.options\.dataDir)`;
    // join/resolve (bare or `path.`) with a string literal, an identifier, or a template.
    const call = new RegExp(String.raw`(?:path\.)?(?:join|resolve)\(\s*${ROOT}\s*,\s*(?:["'\`]([^"'\`$/]+)|([A-Za-z_$][\w$]*)\s*[,)])`, "g");
    const template = new RegExp(String.raw`\$\{${ROOT}\}/([^/\`$}]+)`, "g");
    const dirname = /_DIRNAME\s*=\s*["']([^"']+)["']/g;
    // `const NAME = "literal"` anywhere: how an identifier argument resolves.
    const constants = new Map<string, string>();
    for (const { text } of texts) for (const m of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"'/]+)["']/g)) constants.set(m[1], m[2]);
    const found = new Map<string, string>();
    const unresolved: string[] = [];
    for (const { rel, text } of texts) {
      if (!AGENT_DIR_FILES.has(rel)) {
        for (const m of text.matchAll(call)) {
          if (m[1]) found.set(m[1], rel);
          else if (constants.has(m[2])) found.set(constants.get(m[2])!, rel);
          else unresolved.push(`${m[2]} (${rel})`);
        }
        for (const m of text.matchAll(template)) found.set(m[1], rel);
      }
      for (const m of text.matchAll(dirname)) found.set(m[1], rel);
    }
    return { found, unresolved };
  }
  const texts = files.map((f) => ({ rel: relative(srcRoot, f), text: readFileSync(f, "utf-8") }));
  const known = new Set([...PROTECTED_DATA_DIR_ENTRIES.map((e) => e.name), ...OPEN_DATA_DIR_ENTRIES]);

  it("every name joined onto the data dir (literal, constant, template, resolve) is protected or open", () => {
    const { found, unresolved } = scan(texts);
    expect(found.size).toBeGreaterThan(30); // the scan is still finding them
    expect([...found].filter(([name]) => !known.has(name)).map(([name, f]) => `${name} (${f})`)).toEqual([]);
    // A join onto the data dir with an identifier the scan can't resolve to a
    // literal must be classified by hand: name it here with what it holds.
    expect(unresolved).toEqual([]);
  });

  it("the scan sees each non-literal form (mutation check)", () => {
    const probe = (text: string) => scan([{ rel: "x.ts", text }]);
    expect([...probe('const N = "zz-const";\njoin(DATA_DIR, N)').found.keys()]).toEqual(["zz-const"]);
    expect([...probe('path.resolve(DATA_DIR, "zz-resolve")').found.keys()]).toEqual(["zz-resolve"]);
    expect([...probe("const p = `${DATA_DIR}/zz-template/x`;").found.keys()]).toEqual(["zz-template"]);
    expect(probe("join(DATA_DIR, someVariable)").unresolved).toEqual(["someVariable (x.ts)"]);
  });
});

describe("per-process views (/proc, /dev/fd) are refused as invalid", () => {
  // The daemon checks the path, another process (the engine) opens it: they'd read `/proc/self/…` differently.
  const pv = mkdtempSync(join(tmpdir(), "protected-paths-procview-"));
  afterAll(() => rmSync(pv, { recursive: true, force: true }));
  symlinkSync("/proc/self/cwd", join(pv, "selfcwd"));
  symlinkSync(join(pv, "selfcwd"), join(pv, "chain"));
  symlinkSync("/dev/fd", join(pv, "fds"));
  mkdirSync(join(pv, "real"));
  writeFileSync(join(pv, "real", "ok.txt"), "ok");

  it
    .skipIf(process.platform === "win32")
    .each([
      "/proc/self/cwd/hooks/lib.js",
      "/proc/thread-self/cwd/hooks/lib.js",
      `/proc/${process.pid}/cwd/hooks/lib.js`,
      "/proc/1/root/etc/passwd",
      "/proc/self/root" + join(dataDir, "operator", "seal.key"),
      "/dev/fd/3",
      "/dev/stdin",
      "file:///proc/self/cwd/x",
      "/tmp/../proc/self/cwd/x",
    ])("%s", (p) => {
    expect(check(p)).toMatchObject({ class: "invalid", relation: "invalid" });
  });

  it.skipIf(process.platform === "win32")("through a symlink to one, a chain of them, or a session folder that is one", () => {
    expect(check(join(pv, "selfcwd", "x.js"))).toMatchObject({ relation: "invalid" });
    expect(check(join(pv, "chain", "x.js"))).toMatchObject({ relation: "invalid" });
    expect(check(join(pv, "fds", "0"))).toMatchObject({ relation: "invalid" });
    expect(check("x.js", { cwd: join(pv, "selfcwd") })).toMatchObject({ relation: "invalid" });
    expect(check("hooks/lib.js", { cwd: "/proc/self/cwd" })).toMatchObject({ relation: "invalid" });
  });

  it("controls: ordinary paths, and names that only look alike, are not refused", () => {
    expect(check(join(pv, "real", "ok.txt"))).toBeNull();
    expect(check(join(repo, "proc", "self", "cwd"))).toBeNull();
    expect(check(join(repo, "procfs.txt"))).toBeNull();
    expect(check("/devices/fd")).toBeNull();
  });

  it("reads are refused too, and the message says why", () => {
    const hit = checkProtectedPathUnconditionally("/proc/self/cwd/x", { ...base, cwd: repo, access: "read" });
    expect(hit).toMatchObject({ relation: "invalid" });
    expect(protectedPathMessage(hit!)).toMatch(/\/proc or \/dev\/fd/);
    expect(checkProtectedSearchRoot("/proc/self/cwd", { ...base, cwd: repo, refuseAncestors: false })).toMatchObject({ relation: "invalid" });
    expect(checkProtectedWorkingDir("/proc/self/cwd", base)).toMatchObject({ relation: "invalid" });
  });
});
