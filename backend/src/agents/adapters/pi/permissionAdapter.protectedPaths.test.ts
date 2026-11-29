/**
 * pi's protected control paths gate (services/protected-paths.ts): refused on
 * every axis, Allow included, before the policy or a prompt; unprotected paths
 * decide exactly as before (the parity half).
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { DefaultPermissions } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "pi-protected-"));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
const repo = join(root, "repo");
for (const d of [join(dataDir, "operator"), join(dataDir, "chats"), repo]) mkdirSync(d, { recursive: true });
writeFileSync(join(dataDir, "operator", "seal.key"), "SEAL");
const saved = { HOME: process.env.HOME, CALLBOARD_DATA_DIR: process.env.CALLBOARD_DATA_DIR };
process.env.HOME = home;
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

const { decidePiToolCall, piProtectedPathHit } = await import("./permissionAdapter.js");

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "allow",
  computerControl: "allow",
  sandboxControl: "allow",
};
const ASK = Object.fromEntries(Object.keys(ALLOW).map((k) => [k, "ask"])) as unknown as DefaultPermissions;
const call = (toolName: string, input: Record<string, unknown>) => ({ type: "tool_call", toolCallId: "c", toolName, input }) as ToolCallEvent;
const seal = join(dataDir, "operator", "seal.key");

describe("pi protected control paths", () => {
  it.each([
    ["read", { path: seal }],
    ["read", { path: "operator/seal.key" }],
    ["read", { path: `@${seal}` }],
    ["read", { path: "~/.callboard/operator/seal.key" }],
    ["write", { path: join(dataDir, "chats", "x.json"), content: "{}" }],
    ["edit", { path: join(dataDir, "trusted-folders.json"), edits: [] }],
    ["grep", { pattern: "x", path: dataDir }],
    ["grep", { pattern: "x" }],
    ["find", { pattern: "*.key", path: home }],
    ["ls", { path: join(dataDir, "operator") }],
  ])("%s %j is blocked on Allow, with no prompt", async (tool, input) => {
    const canUseTool = vi.fn();
    const cwd = tool === "grep" && !("path" in input) ? dataDir : tool === "read" && (input as { path?: string }).path === "operator/seal.key" ? dataDir : repo;
    const r = await decidePiToolCall({ signal: new AbortController().signal, getPermissions: () => ALLOW, canUseTool, cwd }, call(tool, input));
    expect(r).toMatchObject({ block: true, reason: expect.stringMatching(/protected control files/) });
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it("also blocked on Ask, before the prompt", async () => {
    const canUseTool = vi.fn(async () => ({ behavior: "allow" as const }));
    const r = await decidePiToolCall({ signal: new AbortController().signal, getPermissions: () => ASK, canUseTool, cwd: repo }, call("read", { path: seal }));
    expect(r).toMatchObject({ block: true });
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it("parity: unprotected paths decide as before", async () => {
    writeFileSync(join(repo, "ok.txt"), "ok");
    const base = { signal: new AbortController().signal, getPermissions: () => ALLOW, cwd: repo };
    expect(await decidePiToolCall(base, call("read", { path: join(repo, "ok.txt") }))).toBeUndefined();
    expect(await decidePiToolCall(base, call("write", { path: join(repo, "new.txt"), content: "" }))).toBeUndefined();
    expect(await decidePiToolCall(base, call("grep", { pattern: "x" }))).toBeUndefined();
    // ls of the data dir shows names only: allowed.
    expect(await decidePiToolCall(base, call("ls", { path: dataDir }))).toBeUndefined();
    // bash is out of scope.
    expect(await decidePiToolCall(base, call("bash", { command: `cat ${seal}` }))).toBeUndefined();
  });

  it("custom skills: pi may read them (that is how it uses skills), not write them", () => {
    const skill = join(dataDir, "custom-skills", "skills", "x", "SKILL.md");
    expect(piProtectedPathHit("read", { path: skill }, repo)).toBeNull();
    expect(piProtectedPathHit("ls", { path: join(dataDir, "custom-skills") }, repo)).toBeNull();
    expect(piProtectedPathHit("write", { path: skill, content: "" }, repo)).not.toBeNull();
    expect(piProtectedPathHit("edit", { path: skill, edits: [] }, repo)).not.toBeNull();
  });

  it("#645 B1: a backslash-named symlink and missing-then-`..` are blocked for read/write/edit on Allow; same shapes to an unprotected file pass", async () => {
    const dir = join(root, "b1");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "fine.txt"), "ok");
    symlinkSync(join(dataDir, "operator"), join(dir, "a\\b"));
    symlinkSync(join(dataDir, "operator"), join(dir, "op"));
    symlinkSync(join(dir, "sub"), join(dir, "c\\d"));
    const base = { signal: new AbortController().signal, getPermissions: () => ALLOW, cwd: dir };
    for (const p of [join(dir, "a\\b", "seal.key"), "a\\b/seal.key", `${dir}/missing/../op/seal.key`, "missing/x/../../op/seal.key"]) {
      for (const [tool, extra] of [
        ["read", {}],
        ["write", { content: "x" }],
        ["edit", { edits: [] }],
      ] as const) {
        expect(await decidePiToolCall(base, call(tool, { path: p, ...extra })), `${tool} ${p}`).toMatchObject({ block: true });
      }
    }
    for (const p of [join(dir, "c\\d", "fine.txt"), `${dir}/missing/../sub/fine.txt`]) {
      expect(await decidePiToolCall(base, call("read", { path: p })), p).toBeUndefined();
    }
  });

  it("piProtectedPathHit ignores non-file tools", () => {
    expect(piProtectedPathHit("bash", { path: seal }, repo)).toBeNull();
  });
});
