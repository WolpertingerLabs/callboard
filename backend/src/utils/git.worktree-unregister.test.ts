/**
 * Unregistering one worktree must never unregister — or delete — another.
 *
 * `git worktree prune` is repository-wide: it drops every worktree whose
 * directory is absent at that moment and deletes its admin dir. `git worktree
 * remove <path>` re-finds the entry by path under git's own rules (case
 * folding under `core.ignorecase`, `..` after symlinks, suffix matches), so it
 * can act on a different entry than the one checked. {@link detachMissingWorktree}
 * therefore lets git choose nothing: it moves the one validated admin dir away
 * itself. {@link discardCreatedWorktree} uses it too.
 *
 * Real git in temp repositories throughout. Most cases keep an unrelated
 * worktree "B" registered with its directory moved away, plus a marker in its
 * admin dir, and check both survive.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { detachMissingWorktree, discardCreatedWorktree, getGitWorktrees } = await import("./git.js");
const { SAVED_GIT_ADMIN_DIR, TRASH_MANIFEST_FILE, trashRoot } = await import("./worktree-trash.js");

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-git-unregister-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
}

let n = 0;
let root: string;
let repo: string;
let commonDir: string;
beforeEach(() => {
  root = join(tmpRoot, `case-${++n}`);
  repo = join(root, "repo");
  mkdirSync(root);
  execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "pipe" });
  git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
  commonDir = join(repo, ".git");
});

const admin = (name: string) => join(commonDir, "worktrees", name);
const registered = () => getGitWorktrees(repo).map((wt) => wt.path);
/** A fresh place to keep a detached admin dir, standing in for the trash entry. */
const keep = (label = "kept") => {
  const dir = join(root, `trash-${label}`);
  mkdirSync(dir);
  return join(dir, SAVED_GIT_ADMIN_DIR);
};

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

/** A worktree with a committed file, so "intact" means its checkout is still there. */
function populatedWorktree(name: string): string {
  const path = addWorktree(name);
  writeFileSync(join(path, "work.txt"), `${name}\n`);
  git(["add", "work.txt"], path);
  git(["commit", "-q", "-m", name], path);
  return path;
}

describe("detachMissingWorktree", () => {
  it("unregisters only the named worktree, keeping its admin dir, and leaves another missing-but-registered one intact", () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    writeFileSync(join(admin("a"), "logs-marker"), "a's reflog\n");
    renameSync(a, join(root, "a.trash"));
    const dest = keep();

    expect(detachMissingWorktree(repo, a, dest, { expectedAdminDir: admin("a") })).toEqual({ ok: true, detached: true, savedAdminDir: dest });

    // A is fully unregistered (the positive control)...
    expect(registered()).not.toContain(a);
    expect(existsSync(admin("a"))).toBe(false);
    // ...its admin dir was moved, not deleted, and its files are untouched...
    expect(readFileSync(join(dest, "logs-marker"), "utf8")).toBe("a's reflog\n");
    expect(existsSync(join(root, "a.trash", ".git"))).toBe(true);
    // ...and B kept its registration and its admin metadata.
    expectIntact(b);
  });

  it("does not touch a case-sibling under core.ignorecase", () => {
    const sibling = populatedWorktree("wt-Foo");
    const a = addWorktree("wt-foo");
    git(["config", "core.ignorecase", "true"], repo);
    renameSync(a, join(root, "wt-foo.trash"));

    const result = detachMissingWorktree(repo, a, keep(), { expectedAdminDir: admin("wt-foo") });

    expect(result.ok && result.detached).toBe(true);
    expect(existsSync(admin("wt-foo"))).toBe(false);
    // The sibling: checkout, registration and admin dir all as they were.
    expect(readFileSync(join(sibling, "work.txt"), "utf8")).toBe("wt-Foo\n");
    expect(registered()).toContain(sibling);
    expect(existsSync(join(admin("wt-Foo"), "gitdir"))).toBe(true);
  });

  it("negative control: git's own `worktree remove` of the same path deletes the case-sibling", () => {
    // Why git is not asked. Same set-up as above, but the removal is left to
    // git's path matching. Which of two matching entries git takes first
    // depends on directory order, so the target's own entry is pointed
    // elsewhere: the case-sibling is then the only entry git can match, and it
    // takes it — a path validated as `wt-foo` removes `wt-Foo`'s checkout.
    const sibling = populatedWorktree("wt-Foo");
    const a = addWorktree("wt-foo");
    git(["config", "core.ignorecase", "true"], repo);
    renameSync(a, join(root, "wt-foo.trash"));
    writeFileSync(join(admin("wt-foo"), "gitdir"), `${join(root, "unrelated", ".git")}\n`);

    git(["worktree", "remove", a], repo);

    expect(existsSync(join(sibling, "work.txt"))).toBe(false);
    expect(existsSync(admin("wt-Foo"))).toBe(false);
    expect(existsSync(admin("wt-foo"))).toBe(true);
  });

  it("leaves a forged symlinked entry's target untouched when its gitdir reaches the same path through `..` after a symlink", () => {
    // `q/link/../a` is `a` to git (symlink first, then `..`) but not lexically.
    mkdirSync(join(root, "q"));
    mkdirSync(join(root, "z"));
    symlinkSync(join(root, "z"), join(root, "q", "link"));
    const a = addWorktree("a");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "precious"), "keep\n");
    writeFileSync(join(outside, "gitdir"), `${join(root, "q", "link")}/../a/.git\n`);
    // Several names, so whichever directory order the filesystem uses, one sorts before `a`.
    for (const name of ["0evil", "Aevil", "zevil"]) symlinkSync(outside, admin(name));
    renameSync(a, join(root, "a.trash"));

    const result = detachMissingWorktree(repo, a, keep(), { expectedAdminDir: admin("a") });

    expect(result.ok && result.detached).toBe(true);
    expect(readdirSync(outside).sort()).toEqual(["gitdir", "precious"]);
    expect(readFileSync(join(outside, "precious"), "utf8")).toBe("keep\n");
    for (const name of ["0evil", "Aevil", "zevil"]) expect(lstatSync(admin(name)).isSymbolicLink()).toBe(true);
    expect(existsSync(admin("a"))).toBe(false);
  });

  it("refuses while anything is still at the path, and moves nothing", () => {
    const a = addWorktree("a");
    writeFileSync(join(a, "work.txt"), "x");
    const dest = keep();
    const result = detachMissingWorktree(repo, a, dest);
    expect(result.ok).toBe(false);
    expect(readFileSync(join(a, "work.txt"), "utf8")).toBe("x");
    expect(registered()).toContain(a);
    expect(existsSync(dest)).toBe(false);
  });

  it("reports nothing detached when no entry claims the path", () => {
    const b = missingButRegistered();
    expect(detachMissingWorktree(repo, join(root, "never-made"), keep())).toEqual({ ok: true, detached: false });
    expectIntact(b);
  });

  it("refuses when the admin entry claiming the path is a symlink, and never reaches through it", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "precious"), "keep\n");
    const target = join(root, "gone");
    writeFileSync(join(outside, "gitdir"), `${join(target, ".git")}\n`);
    mkdirSync(join(commonDir, "worktrees"), { recursive: true });
    symlinkSync(outside, admin("gone"));
    const b = missingButRegistered();

    const result = detachMissingWorktree(repo, target, keep());

    expect(result.ok).toBe(false);
    expect(readFileSync(join(outside, "precious"), "utf8")).toBe("keep\n");
    expect(lstatSync(admin("gone")).isSymbolicLink()).toBe(true);
    expectIntact(b);
  });

  it("refuses when a forged second entry claims the same path", () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));
    mkdirSync(admin("forged"));
    writeFileSync(join(admin("forged"), "gitdir"), `${join(root, ".", "a", ".git")}\n`);
    writeFileSync(join(admin("forged"), "precious"), "keep\n");

    const result = detachMissingWorktree(repo, a, keep(), { expectedAdminDir: admin("a") });

    expect(result.ok).toBe(false);
    expect(existsSync(join(admin("a"), "gitdir"))).toBe(true);
    expect(readFileSync(join(admin("forged"), "precious"), "utf8")).toBe("keep\n");
    expectIntact(b);
  });

  it("refuses when the entry claiming the path is not the admin dir its .git file named", () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));

    const result = detachMissingWorktree(repo, a, keep(), { expectedAdminDir: admin("b") });

    expect(result.ok).toBe(false);
    expect(existsSync(join(admin("a"), "gitdir"))).toBe(true);
    expectIntact(b);
  });

  it("refuses when .git/worktrees itself is a symlink", () => {
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));
    const real = join(root, "worktrees-elsewhere");
    renameSync(join(commonDir, "worktrees"), real);
    symlinkSync(real, join(commonDir, "worktrees"));

    const result = detachMissingWorktree(repo, a, keep());

    expect(result.ok).toBe(false);
    expect(existsSync(join(real, "a", "gitdir"))).toBe(true);
  });

  it("refuses when something is already at the destination", () => {
    const a = addWorktree("a");
    renameSync(a, join(root, "a.trash"));
    const dest = keep();
    mkdirSync(dest);

    expect(detachMissingWorktree(repo, a, dest).ok).toBe(false);
    expect(existsSync(join(admin("a"), "gitdir"))).toBe(true);
  });

  it("finds the real common dir when the main repository's .git is a file (separate git dir)", () => {
    const store = join(root, "store.git");
    const main = join(root, "separate");
    execFileSync("git", ["init", "-q", "-b", "main", `--separate-git-dir=${store}`, main], { stdio: "pipe" });
    git(["commit", "-q", "--allow-empty", "-m", "init"], main);
    const a = join(root, "sep-a");
    git(["worktree", "add", "-q", "-b", "sep-a", a, "main"], main);
    const b = join(root, "sep-b");
    git(["worktree", "add", "-q", "-b", "sep-b", b, "main"], main);
    renameSync(b, `${b}.unmounted`);
    renameSync(a, `${a}.trash`);

    const result = detachMissingWorktree(main, a, keep(), { expectedAdminDir: join(store, "worktrees", "sep-a") });

    expect(result.ok && result.detached).toBe(true);
    expect(existsSync(join(store, "worktrees", "sep-a"))).toBe(false);
    expect(existsSync(join(store, "worktrees", "sep-b", "gitdir"))).toBe(true);
    const listed = getGitWorktrees(main).map((wt) => wt.path);
    expect(listed).not.toContain(a);
    expect(listed).toContain(b);
  });
});

describe("discardCreatedWorktree moves into the trash and is scoped", () => {
  const trashEntriesFor = (path: string) =>
    existsSync(trashRoot())
      ? readdirSync(trashRoot())
          .map((e) => join(trashRoot(), e))
          .filter((e) => {
            try {
              return JSON.parse(readFileSync(join(e, TRASH_MANIFEST_FILE), "utf8")).originalPath === path;
            } catch {
              return false;
            }
          })
      : [];

  it("moves a never-registered directory into the trash and leaves a missing-but-registered worktree registered", async () => {
    const b = missingButRegistered();
    const never = join(root, "never-registered");
    mkdirSync(never);
    writeFileSync(join(never, "half-checked-out"), "x");

    await discardCreatedWorktree(repo, never);

    expect(existsSync(never)).toBe(false);
    const [entry] = trashEntriesFor(never);
    expect(readFileSync(join(entry, "half-checked-out"), "utf8")).toBe("x");
    expectIntact(b);
  });

  it("moves a registered worktree and its admin dir into one trash entry, and nothing else", async () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    writeFileSync(join(a, "half-checked-out"), "x");

    await discardCreatedWorktree(repo, a, "a");

    expect(existsSync(a)).toBe(false);
    expect(registered()).not.toContain(a);
    expect(existsSync(admin("a"))).toBe(false);
    const [entry] = trashEntriesFor(a);
    expect(readFileSync(join(entry, "half-checked-out"), "utf8")).toBe("x");
    expect(existsSync(join(entry, SAVED_GIT_ADMIN_DIR, "gitdir"))).toBe(true);
    expect(git(["branch", "--list", "a"], repo).trim()).toBe("");
    expectIntact(b);
  });

  it("drops only its own registration when git was killed before writing the .git file", async () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    rmSync(join(a, ".git"));

    await discardCreatedWorktree(repo, a);

    expect(existsSync(a)).toBe(false);
    expect(registered()).not.toContain(a);
    expect(existsSync(admin("a"))).toBe(false);
    expectIntact(b);
  });

  it("keeps the admin dir in a trash entry of its own when the directory was never made", async () => {
    const b = missingButRegistered();
    const a = addWorktree("a");
    renameSync(a, join(root, "a.elsewhere"));

    await discardCreatedWorktree(repo, a);

    expect(registered()).not.toContain(a);
    const [entry] = trashEntriesFor(a);
    expect(existsSync(join(entry, SAVED_GIT_ADMIN_DIR, "gitdir"))).toBe(true);
    expectIntact(b);
  });

  it("does not touch a case-sibling under core.ignorecase", async () => {
    const sibling = populatedWorktree("wt-Foo");
    const a = addWorktree("wt-foo");
    git(["config", "core.ignorecase", "true"], repo);

    await discardCreatedWorktree(repo, a);

    expect(existsSync(a)).toBe(false);
    expect(readFileSync(join(sibling, "work.txt"), "utf8")).toBe("wt-Foo\n");
    expect(registered()).toContain(sibling);
  });
});
