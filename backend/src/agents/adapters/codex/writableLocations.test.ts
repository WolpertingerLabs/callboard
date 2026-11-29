import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { planSwapSafeWritables, strictlyInside, swappableLocations } from "./writableLocations.js";

// Outside /tmp, so "not under /tmp" cases really aren't.
mkdirSync(join(homedir(), ".cache"), { recursive: true });
const base = mkdtempSync(join(homedir(), ".cache", "writable-locations-"));
const underTmp = mkdtempSync("/tmp/writable-locations-");
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(underTmp, { recursive: true, force: true });
});
const repo = join(base, "repo");
mkdirSync(join(repo, "sub"), { recursive: true });

describe("parent-writable detection", () => {
  it("strictlyInside: strict, on path boundaries, through symlinks", () => {
    expect(strictlyInside(join(repo, "sub"), repo)).toBe(true);
    expect(strictlyInside(repo, repo)).toBe(false);
    expect(strictlyInside(`${repo}-other`, repo)).toBe(false);
    symlinkSync(join(repo, "sub"), join(base, "link-to-sub"));
    expect(strictlyInside(join(base, "link-to-sub"), repo)).toBe(true); // its real form is inside
  });

  it("finds a location nested in another: the chat's folder under /tmp, $TMPDIR under /tmp, a root inside the folder", () => {
    expect(swappableLocations(join(underTmp, "w"), undefined, {}).map((s) => [s.inner.kind, s.outer.kind])).toEqual([["cwd", "slash_tmp"]]);
    expect(swappableLocations(repo, join(underTmp, "t"), {}).map((s) => [s.inner.kind, s.outer.kind])).toEqual([["tmpdir", "slash_tmp"]]);
    expect(swappableLocations(repo, undefined, { writableRoots: [join(repo, "sub")] }).map((s) => [s.inner.kind, s.outer.kind])).toEqual([["root", "cwd"]]);
    // Positive control: nothing nested.
    expect(swappableLocations(repo, undefined, { writableRoots: [join(base, "elsewhere")] })).toEqual([]);
    expect(swappableLocations(repo, "/tmp", {})).toEqual([]);
  });
});

describe("planSwapSafeWritables", () => {
  it("chat folder under /tmp: /tmp is excluded, the folder stays", () => {
    const p = planSwapSafeWritables({ cwd: join(underTmp, "w") });
    expect(p.workspaceWrite).toEqual({ excludeSlashTmp: true });
    expect(p.unprotectable).toBeUndefined();
    expect(p.changes.join("\n")).toMatch(/excluded \/tmp/);
  });

  it("$TMPDIR nested under /tmp: /tmp is excluded, $TMPDIR stays", () => {
    const p = planSwapSafeWritables({ cwd: repo, tmpdir: join(underTmp, "t") });
    expect(p.workspaceWrite).toEqual({ excludeSlashTmp: true });
    expect(p.unprotectable).toBeUndefined();
  });

  it("chat folder under $TMPDIR: $TMPDIR is excluded", () => {
    const p = planSwapSafeWritables({ cwd: join(base, "t", "w"), tmpdir: join(base, "t") });
    expect(p.workspaceWrite).toEqual({ excludeTmpdirEnvVar: true });
    expect(p.unprotectable).toBeUndefined();
  });

  it("a writable root inside the folder, inside another root, or equal to the folder is dropped; one containing the folder too", () => {
    const p = planSwapSafeWritables({
      cwd: repo,
      workspaceWrite: { networkAccess: true, writableRoots: [join(repo, "sub"), repo, join(base, "a"), join(base, "a", "b"), base, join(base, "z")] },
    });
    // base contains the folder (dropped); a/b is inside a; the rest are fine on their own.
    expect(p.workspaceWrite).toEqual({ networkAccess: true, writableRoots: [join(base, "a"), join(base, "z")] });
    expect(p.unprotectable).toBeUndefined();
    expect(p.changes).toHaveLength(4);
    // And what's left has no nested location.
    expect(swappableLocations(repo, undefined, p.workspaceWrite)).toEqual([]);
  });

  it("$TMPDIR inside the chat's folder can't be fixed here: unprotectable, with the reason", () => {
    const p = planSwapSafeWritables({ cwd: repo, tmpdir: join(repo, "tmp") });
    expect(p.unprotectable).toMatch(/\$TMPDIR .* is inside the chat's folder/);
  });

  it("a plain chat (folder outside /tmp, $TMPDIR=/tmp, no roots) is unchanged", () => {
    expect(planSwapSafeWritables({ cwd: repo, tmpdir: "/tmp" })).toEqual({ workspaceWrite: {}, changes: [] });
  });
});
