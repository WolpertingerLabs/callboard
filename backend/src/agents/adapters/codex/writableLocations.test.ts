import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinsFor, planSwapSafeWritables, strictlyInside, swappableLocations } from "./writableLocations.js";

// A stand-in for /tmp inside a scratch dir, handed to the planner: nothing
// here depends on where HOME or the real /tmp are.
const scratch = mkdtempSync(join(tmpdir(), "writable-locations-"));
const fakeTmp = join(scratch, "tmp");
const base = join(scratch, "base");
mkdirSync(fakeTmp, { recursive: true });
mkdirSync(base, { recursive: true });
const underTmp = mkdtempSync(join(fakeTmp, "u-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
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
    expect(swappableLocations(join(underTmp, "w"), undefined, {}, fakeTmp).map((s) => [s.inner.kind, s.outer.kind])).toEqual([["cwd", "slash_tmp"]]);
    expect(swappableLocations(repo, join(underTmp, "t"), {}, fakeTmp).map((s) => [s.inner.kind, s.outer.kind])).toEqual([["tmpdir", "slash_tmp"]]);
    expect(swappableLocations(repo, undefined, { writableRoots: [join(repo, "sub")] }, fakeTmp).map((s) => [s.inner.kind, s.outer.kind])).toEqual([
      ["root", "cwd"],
    ]);
    // Positive control: nothing nested.
    expect(swappableLocations(repo, undefined, { writableRoots: [join(base, "elsewhere")] }, fakeTmp)).toEqual([]);
    expect(swappableLocations(repo, fakeTmp, {}, fakeTmp)).toEqual([]);
  });
});

describe("planSwapSafeWritables", () => {
  it("chat folder under /tmp: /tmp is excluded, the folder stays", () => {
    const p = planSwapSafeWritables({ slashTmp: fakeTmp, cwd: join(underTmp, "w") });
    expect(p.workspaceWrite).toEqual({ excludeSlashTmp: true });
    expect(p.unprotectable).toBeUndefined();
    expect(p.changes.join("\n")).toMatch(/excluded \/tmp/);
  });

  it("$TMPDIR nested under /tmp: /tmp is excluded, $TMPDIR stays", () => {
    const p = planSwapSafeWritables({ slashTmp: fakeTmp, cwd: repo, tmpdir: join(underTmp, "t") });
    expect(p.workspaceWrite).toEqual({ excludeSlashTmp: true });
    expect(p.unprotectable).toBeUndefined();
  });

  it("chat folder under $TMPDIR: $TMPDIR is excluded", () => {
    const p = planSwapSafeWritables({ slashTmp: fakeTmp, cwd: join(base, "t", "w"), tmpdir: join(base, "t") });
    expect(p.workspaceWrite).toEqual({ excludeTmpdirEnvVar: true });
    expect(p.unprotectable).toBeUndefined();
  });

  it("a writable root inside the folder, inside another root, or equal to the folder is dropped; one containing the folder too", () => {
    const p = planSwapSafeWritables({
      slashTmp: fakeTmp,
      cwd: repo,
      workspaceWrite: { networkAccess: true, writableRoots: [join(repo, "sub"), repo, join(base, "a"), join(base, "a", "b"), base, join(base, "z")] },
    });
    // base contains the folder (dropped); a/b is inside a; the rest are fine on their own.
    expect(p.workspaceWrite).toEqual({ networkAccess: true, writableRoots: [join(base, "a"), join(base, "z")] });
    expect(p.unprotectable).toBeUndefined();
    expect(p.changes).toHaveLength(4);
    // And what's left has no nested location.
    expect(swappableLocations(repo, undefined, p.workspaceWrite, fakeTmp)).toEqual([]);
  });

  it("$TMPDIR inside the chat's folder can't be fixed here: unprotectable, with the reason", () => {
    const p = planSwapSafeWritables({ slashTmp: fakeTmp, cwd: repo, tmpdir: join(repo, "tmp") });
    expect(p.unprotectable).toMatch(/\$TMPDIR .* is inside the chat's folder/);
  });

  it("a plain chat (folder outside /tmp, $TMPDIR=/tmp, no roots) is unchanged", () => {
    expect(planSwapSafeWritables({ slashTmp: fakeTmp, cwd: repo, tmpdir: fakeTmp })).toEqual({ workspaceWrite: {}, changes: [] });
  });
});

describe("pinsFor (#646 review B3)", () => {
  const home = join(base, "home");
  const data = join(home, ".callboard");
  mkdirSync(join(data, "operator"), { recursive: true });

  it("a root inside the chat's folder, and its ancestors there, are pinned; the folder itself isn't", () => {
    expect(pinsFor([data], home, undefined, { excludeSlashTmp: true }, fakeTmp)).toEqual([data]);
    expect(pinsFor([data], base, undefined, { excludeSlashTmp: true }, fakeTmp).sort()).toEqual([data, home].sort());
  });

  it("a root inside a writable root is pinned; a root that is a writable location, or outside them all, isn't", () => {
    expect(pinsFor([data], join(base, "elsewhere"), undefined, { excludeSlashTmp: true, writableRoots: [home] }, fakeTmp)).toEqual([data]);
    expect(pinsFor([data], data, undefined, { excludeSlashTmp: true }, fakeTmp)).toEqual([]);
    expect(pinsFor([data], join(base, "elsewhere"), undefined, { excludeSlashTmp: true }, fakeTmp)).toEqual([]);
  });

  it("a root under /tmp (or $TMPDIR) is pinned while that stays writable", () => {
    const tdata = join(underTmp, ".callboard");
    // Its parent (a directory under /tmp) is pinned too: renaming it would carry the root away.
    expect(pinsFor([tdata], join(base, "elsewhere"), undefined, {}, fakeTmp).sort()).toEqual([tdata, underTmp].sort());
    expect(pinsFor([tdata], join(base, "elsewhere"), undefined, { excludeSlashTmp: true }, fakeTmp)).toEqual([]);
  });
});
