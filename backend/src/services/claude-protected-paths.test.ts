import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "claude-protected-"));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
const repo = join(root, "repo");
for (const d of [join(dataDir, "operator"), repo]) mkdirSync(d, { recursive: true });
writeFileSync(join(dataDir, "operator", "seal.key"), "SEAL");
const savedEnv = { HOME: process.env.HOME, CALLBOARD_DATA_DIR: process.env.CALLBOARD_DATA_DIR };
process.env.HOME = home;
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

const { protectedPathDenyRules, protectedPathsContributor, protectedToolCallHit, withProtectedPathGate } = await import("./claude-protected-paths.js");
const { ClaudeSpawner, mergeContributions } = await import("./claude-spawn-options.js");
const { protectedEntries } = await import("./protected-paths.js");

const seal = join(dataDir, "operator", "seal.key");
const ctx = (cwd: string, providerKind = "claude-code") => ({
  providerKind,
  cwd,
  env: () => ({}),
  codeExecution: () => "allow" as const,
  mode: () => undefined,
});

describe("deny rules", () => {
  it("Read and Edit, absolute (`//`), bare and `/**` for directories, bare for files", () => {
    const { rules } = protectedPathDenyRules();
    expect(rules).toEqual(
      expect.arrayContaining([
        `Read(/${dataDir}/operator)`,
        `Read(/${dataDir}/operator/**)`,
        `Edit(/${dataDir}/operator/**)`,
        `Read(/${dataDir}/.env)`,
        `Edit(/${dataDir}/.env)`,
      ]),
    );
    expect(rules).not.toContain(`Read(/${dataDir}/.env/**)`);
    expect(rules.every((r) => /^(Read|Edit)\(\/\//.test(r))).toBe(true);
  });

  it("custom skills get only the Edit rule (they stay readable)", () => {
    const { rules } = protectedPathDenyRules();
    expect(rules).toContain(`Edit(/${dataDir}/custom-skills/**)`);
    expect(rules).not.toContain(`Read(/${dataDir}/custom-skills/**)`);
  });

  it("a path a rule can't spell is skipped and reported, not emitted", () => {
    const { rules, skipped } = protectedPathDenyRules([{ path: "/odd/dir(1)/*x", kind: "dir", class: "drawlatch" }]);
    expect(rules).toEqual([]);
    expect(skipped).toEqual(["/odd/dir(1)/*x"]);
  });

  it("the contributor emits them as permissions.deny for Claude Code only", async () => {
    const out = await protectedPathsContributor.contribute(ctx(repo));
    expect(out?.settings?.permissions).toEqual({ deny: protectedPathDenyRules().rules });
    expect(await protectedPathsContributor.contribute(ctx(repo, "pi"))).toBeUndefined();
  });

  it("refuses a session folder inside a protected entry (every engine); the data dir itself is fine", async () => {
    for (const kind of ["claude-code", "codex", "pi"]) {
      expect((await protectedPathsContributor.contribute(ctx(join(dataDir, "operator"), kind)))?.refusal).toMatch(/Refusing to start a session/);
    }
    expect((await protectedPathsContributor.contribute(ctx(dataDir)))?.refusal).toBeUndefined();
  });

  it("merges with the policy's ask rules: both lists survive, and a normal contributor still can't widen", () => {
    const merged = mergeContributions([
      { settings: { permissions: { deny: ["Read(//a)"] } } },
      { settings: { permissions: { ask: ["Bash"], deny: ["Read(//b)"] } } },
      { authoritative: true, settings: { disableAllHooks: true } },
    ]);
    expect(merged.settings).toEqual({ permissions: { deny: ["Read(//a)", "Read(//b)"], ask: ["Bash"] }, disableAllHooks: true });
    expect(mergeContributions([{ settings: { permissions: { allow: ["Read"] } } }]).refusal).toMatch(/permissions\.allow/);
  });

  it("through ClaudeSpawner: a refusal stops the spawn", async () => {
    const spawner = new ClaudeSpawner(ctx(join(dataDir, "operator")), [protectedPathsContributor]);
    await expect(spawner.check()).rejects.toThrow(/protected control files/);
  });
});

describe("the canUseTool gate", () => {
  const hit = (tool: string, input: Record<string, unknown>, cwd = repo) => protectedToolCallHit(tool, input, cwd);

  it("file tools on a protected path", () => {
    expect(hit("Read", { file_path: seal })).not.toBeNull();
    expect(hit("Write", { file_path: join(dataDir, "chats", "x.json"), content: "" })).not.toBeNull();
    expect(hit("Edit", { file_path: join(dataDir, "trusted-folders.json"), old_string: "a", new_string: "b" })).not.toBeNull();
    expect(hit("NotebookEdit", { notebook_path: join(dataDir, "jobs", "a.ipynb"), new_source: "" })).not.toBeNull();
    expect(hit("Read", { file_path: "operator/seal.key" }, dataDir)).not.toBeNull();
    expect(hit("Read", { file_path: join(repo, "ok.txt") })).toBeNull();
  });

  it("plugin and MCP tools by their path keys", () => {
    expect(
      hit("mcp__mcp-proxy__secure_request", { method: "POST", url: "https://x", files: [{ field: "f", path: seal, filename: "a", contentType: "x" }] }),
    ).not.toBeNull();
    expect(hit("mcp__thing__upload", { filePath: seal })).not.toBeNull();
    expect(hit("mcp__thing__upload", { filePath: join(repo, "ok.txt") })).toBeNull();
  });

  it("Glob and Grep: rooted inside or above a protected entry", () => {
    expect(hit("Grep", { pattern: "x", path: join(dataDir, "operator") })).toMatchObject({ relation: "inside" });
    expect(hit("Grep", { pattern: "x", path: dataDir })).toMatchObject({ relation: "ancestor" });
    expect(hit("Grep", { pattern: "x" }, dataDir)).toMatchObject({ relation: "ancestor" });
    expect(hit("Glob", { pattern: `${dataDir}/**/*.key` })).toMatchObject({ relation: "ancestor" });
    expect(hit("Glob", { pattern: "../home/.callboard/operator/*" })).toMatchObject({ relation: "inside" });
    expect(hit("Glob", { pattern: "**/*.ts" })).toBeNull();
    expect(hit("Grep", { pattern: "x" })).toBeNull();
  });

  it("custom skills: Read and search allowed; Write, Edit and write-like MCP tools refused", () => {
    const skill = join(dataDir, "custom-skills", "skills", "x", "SKILL.md");
    expect(hit("Read", { file_path: skill })).toBeNull();
    expect(hit("Grep", { pattern: "x", path: join(dataDir, "custom-skills") })).toBeNull();
    expect(hit("mcp__thing__read_file", { path: skill })).toBeNull();
    expect(hit("Write", { file_path: skill, content: "" })).not.toBeNull();
    expect(hit("Edit", { file_path: skill, old_string: "a", new_string: "b" })).not.toBeNull();
    expect(hit("mcp__thing__write_file", { path: skill })).not.toBeNull();
  });

  it("a plugin or MCP input too large to scan is refused, not admitted", () => {
    const wide = { items: Array.from({ length: 2_500 }, (_, i) => `s${i}`) };
    expect(hit("mcp__thing__bulk", wide)).toMatchObject({ relation: "unscannable" });
    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 20; i++) deep = { d: deep };
    expect(hit("mcp__thing__nested", deep)).toMatchObject({ relation: "unscannable" });
    // Positive control: an ordinary input is scanned and admitted.
    expect(hit("mcp__thing__bulk", { items: ["a", "b"] })).toBeNull();
  });

  it("B1 forms through the gate (no deny rules involved): a backslash-named symlink, and missing-then-..", () => {
    symlinkSync(join(dataDir, "operator"), join(repo, "a\\b"));
    symlinkSync(join(dataDir, "operator"), join(repo, "op"));
    expect(hit("Read", { file_path: join(repo, "a\\b", "seal.key") })).not.toBeNull();
    expect(hit("Read", { file_path: `${repo}/missing/../op/seal.key` })).not.toBeNull();
    expect(hit("Read", { file_path: `${repo}/missing/../ok.txt` })).toBeNull();
  });

  it("Bash is out of scope", () => {
    expect(hit("Bash", { command: `cat ${seal}` })).toBeNull();
  });

  it("denies before the wrapped decider on every level, and lets everything else through", async () => {
    const inner = vi.fn(async () => ({ behavior: "allow" as const, updatedInput: {} }));
    const onRefuse = vi.fn();
    const gate = withProtectedPathGate(inner as unknown as Parameters<typeof withProtectedPathGate>[0], { cwd: repo, onRefuse });
    const denied = await gate("Read", { file_path: seal }, {} as never);
    expect(denied).toMatchObject({ behavior: "deny", interrupt: false });
    expect((denied as { message: string }).message).toMatch(/protected control files/);
    expect(inner).not.toHaveBeenCalled();
    expect(onRefuse).toHaveBeenCalledTimes(1);
    expect(await gate("Read", { file_path: join(repo, "ok.txt") }, {} as never)).toMatchObject({ behavior: "allow" });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("the entries include the test's data dir (sanity)", () => {
    expect(protectedEntries().some((e) => e.path === join(dataDir, "operator"))).toBe(true);
  });
});
