/**
 * Unregistering one worktree must never unregister another.
 *
 * `git worktree prune` is repository-wide: it drops every worktree whose
 * directory is absent at that moment — including one on an unmounted volume or
 * one renamed for a minute — and deletes its admin dir, which can hold the only
 * copy of a submodule's object database. {@link unregisterMissingWorktree} is
 * the scoped replacement, and {@link discardCreatedWorktree}'s fallback uses it.
 *
 * Real git in temp repositories throughout. Each case keeps an unrelated
 * worktree "B" registered with its directory moved away, plus a marker in its
 * admin dir, and checks both survive.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { discardCreatedWorktree, getGitWorktrees, unregisterMissingWorktree } = await import("./git.js");

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-git-unregister-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
}

let n = 0;
let root: string;
let repo: string;
beforeEach(() => {
  root = join(tmpRoot, `case-${++n}`);
  repo = join(root, "repo");
  mkdirSync(root);
  execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "pipe" });
  git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
});

const admin = (name: string) => join(repo, ".git", "worktrees", name);
const registered = () => getGitWorktrees(repo).map((wt) => wt.path);

function addWorktree(name: string): string {
  const path = join(root, name);
  git(["worktree", "add", "-q", "-b", name, path, "main"], repo);
  return path;
}

/** Worktree B: registered, directory temporarily gone, unique state in its admin dir. */
function missingButRegistered(name = "b"): { path: string; marker: string } {
  const path = addWorktree(name);
  const marker = join(admin(name), "modules", "sub", "unique-history");
  mkdirSync(join(admin(name), "modules", "sub"), { recursive: true });
  writeFileSync(marker, "only copy\n");
  renameSync(path, join(root, `${name}.unmounted`));
  return { path, marker };
}

function expectIntact(b: { path: string; marker: string }, name = "b") {
  expect(registered()).toContain(b.path);
  expect(existsSync(join(admin(name), "gitdir"))).toBe(true);
  expect(readFileSync(b.marker, "utf8")).toBe("only copy\n");
}

describe("unregisterMissingWorktree", () => {
  it("unregisters only the named worktree, leaving another missing-but-registered one intact", () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));

    expect(unregisterMissingWorktree(repo, a, { expectedAdminDir: admin("a") })).toEqual({ ok: true, removed: true });

    // A is fully unregistered (the positive control)...
    expect(registered()).not.toContain(a);
    expect(existsSync(admin("a"))).toBe(false);
    // ...its moved files are untouched...
    expect(existsSync(join(root, "a.trash", ".git"))).toBe(true);
    // ...and B kept its registration and its admin metadata.
    expectIntact(b);
  });

  it("refuses while anything is still at the path, and deletes nothing", () => {
    const a = addWorktree("a");
    writeFileSync(join(a, "work.txt"), "x");
    const result = unregisterMissingWorktree(repo, a);
    expect(result.ok).toBe(false);
    expect(readFileSync(join(a, "work.txt"), "utf8")).toBe("x");
    expect(registered()).toContain(a);
  });

  it("reports nothing removed when no entry claims the path", () => {
    const b = missingButRegistered();
    expect(unregisterMissingWorktree(repo, join(root, "never-made"))).toEqual({ ok: true, removed: false });
    expectIntact(b);
  });

  it("refuses when the admin entry claiming the path is a symlink, and never reaches through it", () => {
    // An entry under .git/worktrees that is a symlink to some other directory:
    // git's recursive delete would open the link and empty its target.
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "precious"), "keep\n");
    const target = join(root, "gone");
    writeFileSync(join(outside, "gitdir"), `${join(target, ".git")}\n`);
    mkdirSync(join(repo, ".git", "worktrees"), { recursive: true });
    symlinkSync(outside, admin("gone"));
    const b = missingButRegistered();

    const result = unregisterMissingWorktree(repo, target);

    expect(result.ok).toBe(false);
    expect(readFileSync(join(outside, "precious"), "utf8")).toBe("keep\n");
    expect(lstatSync(admin("gone")).isSymbolicLink()).toBe(true);
    expectIntact(b);
  });

  it("refuses when a forged second entry claims the same path, so git cannot be steered to the other one", () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));
    // A second admin entry claiming A's path, spelled differently.
    mkdirSync(admin("forged"));
    writeFileSync(join(admin("forged"), "gitdir"), `${join(root, ".", "a", ".git")}\n`);
    writeFileSync(join(admin("forged"), "precious"), "keep\n");

    const result = unregisterMissingWorktree(repo, a, { expectedAdminDir: admin("a") });

    expect(result.ok).toBe(false);
    expect(existsSync(join(admin("a"), "gitdir"))).toBe(true);
    expect(readFileSync(join(admin("forged"), "precious"), "utf8")).toBe("keep\n");
    expectIntact(b);
  });

  it("refuses when the entry claiming the path is not the admin dir its .git file named", () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));

    const result = unregisterMissingWorktree(repo, a, { expectedAdminDir: admin("b") });

    expect(result.ok).toBe(false);
    expect(existsSync(join(admin("a"), "gitdir"))).toBe(true);
    expectIntact(b);
  });

  it("refuses when .git/worktrees itself is a symlink", () => {
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));
    const real = join(root, "worktrees-elsewhere");
    renameSync(join(repo, ".git", "worktrees"), real);
    symlinkSync(real, join(repo, ".git", "worktrees"));

    const result = unregisterMissingWorktree(repo, a);

    expect(result.ok).toBe(false);
    expect(existsSync(join(real, "a", "gitdir"))).toBe(true);
  });
});

describe("discardCreatedWorktree's fallback is scoped too", () => {
  it("leaves a missing-but-registered worktree registered when the path it discards was never registered", async () => {
    const b = missingButRegistered();
    const never = join(root, "never-registered");
    mkdirSync(never);
    writeFileSync(join(never, "half-checked-out"), "x");

    await discardCreatedWorktree(repo, never);

    expect(existsSync(never)).toBe(false);
    expectIntact(b);
  });

  it("drops only its own registration when `worktree remove` refuses (no .git file yet)", async () => {
    // A checkout killed after git wrote the admin dir but before the .git file.
    const b = missingButRegistered();
    const a = addWorktree("a");
    rmSync(join(a, ".git"));

    await discardCreatedWorktree(repo, a);

    expect(existsSync(a)).toBe(false);
    expect(registered()).not.toContain(a);
    expect(existsSync(admin("a"))).toBe(false);
    expectIntact(b);
  });
});
