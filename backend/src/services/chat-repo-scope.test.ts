/**
 * Repo membership: what admits a folder, what **refuses** it, and what cannot
 * answer at all.
 *
 * The three-way distinction is the whole point. A caller holds two spellings of
 * a chat's cwd — the record's, which is real, and the browse projection, which
 * for a removed directory is a decode that may name a path that never existed.
 * If "refused" and "no evidence" were the same value, a refusal on the real
 * spelling would hand the fabricated one a second turn at the same question,
 * and the lexical `descendant` rule would admit a neighbouring repo as fact.
 * These tests assert the refusals as hard as the admissions.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "shared/types/workspace.js";

/**
 * The fixture's world ends at `tmpRoot`. Several rules here walk up for a
 * `.git`, and `/tmp/.git` appears and disappears under a parallel worker (see
 * git-ceiling.ts); without a ceiling the "nothing above it is a repo" cases
 * read `refused` whenever a run overlapped one.
 */
const ceiling = vi.hoisted(() => ({ root: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const { existsSyncUnderCeiling: wrap } = await import("../__tests__/git-ceiling.js");
  const existsSync = wrap(fs.existsSync, () => ceiling.root);
  return { ...fs, existsSync, default: { ...fs, existsSync } };
});

// `outer/.git` is the stray, present on every run rather than on an unlucky
// one: `tmpRoot`'s parent IS a repository, as `/tmp` is while a Codex turn runs.
const outer = mkdtempSync(join(tmpdir(), "callboard-repo-scope-"));
writeFileSync(join(outer, ".git"), "gitdir: /elsewhere\n");
const tmpRoot = join(outer, "fixture");
mkdirSync(tmpRoot);
ceiling.root = tmpRoot;
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const repo = join(tmpRoot, "callboard");
const nested = join(repo, "packages", "inner");
const liveWorktree = join(tmpRoot, "callboard.feat-live");
const deadWorktree = join(tmpRoot, "callboard.feat-dead"); // never created
const recordedElsewhere = join(tmpRoot, "scratch", "checkout-42"); // never created
const neighbour = join(tmpRoot, "callboard-other");
const stranger = join(tmpRoot, "unrelated");

/**
 * A repo whose PARENT is itself a git repository — a checkouts directory under
 * version control. The ancestor rule must not outrank the rules it backstops
 * here, or this layout refuses its own worktrees.
 */
const nestParent = join(tmpRoot, "nest");
const nestedRepo = join(nestParent, "proj");
const nestedRepoSibling = join(nestParent, "proj.wt"); // never created
const nestedRepoInner = join(nestedRepo, "inner-wt"); // never created

/**
 * A symlinked spelling of the repo. `join()` cannot make one — it normalises
 * `./x/../x` away at construction — and without a real alias the samePath arm
 * and a `===` arm agree, which is how the first version of this test passed
 * against both.
 */
const repoViaAlias = join(tmpRoot, "callboard-alias");

for (const dir of [repo, nested, liveWorktree, neighbour, stranger, nestedRepo]) mkdirSync(dir, { recursive: true });
symlinkSync(repo, repoViaAlias);
// `nest` is a repo that contains a repo. Only these two get `.git`, so the
// ancestor walk from `nest/proj.wt` finds `nest` — a different repository.
for (const dir of [nestParent, nestedRepo]) writeFileSync(join(dir, ".git"), "gitdir: /elsewhere\n");
// Only the checkouts get a `.git`; `nested` deliberately does not, because a
// directory inside a repository is the case the branch resolver used to pay a
// subprocess for.
for (const dir of [repo, liveWorktree, neighbour, stranger]) writeFileSync(join(dir, ".git"), "gitdir: /elsewhere\n");

const gitCalls: string[] = [];
vi.mock("../utils/git.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/git.js")>()),
  resolveWorktreeToMainRepoCached: (folder: string) =>
    folder === liveWorktree ? { mainRepoPath: repo, isWorktree: true } : { mainRepoPath: folder, isWorktree: false },
  getGitInfo: (folder: string) => {
    gitCalls.push(folder);
    if (folder === repo) return { isGitRepo: true, branch: "main" };
    if (folder === liveWorktree) return { isGitRepo: true, branch: "feat/live" };
    return { isGitRepo: false };
  },
}));

const { createRepoScope, createLiveBranchResolver } = await import("./chat-repo-scope.js");

afterAll(() => rmSync(outer, { recursive: true, force: true }));

describe("fixture isolation", () => {
  it("hides a .git above the fixture, and only above it", () => {
    // Non-vacuous: the stray is really there, and the ceiling is what hides it.
    expect(statSync(join(outer, ".git")).isFile()).toBe(true);
    expect(existsSync(join(outer, ".git"))).toBe(false);
    // Fixture `.git`s are untouched, at any depth.
    expect(existsSync(join(repo, ".git"))).toBe(true);
    expect(existsSync(join(nestParent, ".git"))).toBe(true);
    expect(existsSync(join(tmpRoot, ".git"))).toBe(false);
  });
});

function workspace(cwd: string, repoPath: string, branch: string): Workspace {
  return {
    id: `ws-${branch.replace(/\W/g, "-")}`,
    name: branch,
    cwd,
    repoPath,
    isolation: "worktree",
    worktree: { owned: true, mode: "branch-off", branch },
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
  };
}

/** A removed directory shaped exactly like a worktree of `callboard`. */
const deadButOwnedElsewhere = join(tmpRoot, "callboard.owned-elsewhere");

/** A worktree of `repo`, spawned from `liveWorktree` rather than from `repo`. */
const nestedWorktree = join(tmpRoot, "callboard.feat-live.nested"); // never created
/** Two records on one cwd, disagreeing — a supported state, per CLAUDE.md. */
const contested = join(tmpRoot, "callboard.contested"); // never created
/** A record whose `repoPath` names a directory that no longer exists. */
const recordOnMovedRepo = join(tmpRoot, "callboard.after-move"); // never created
/** Another project's removed worktree: gone, but sitting inside a live repo. */
const goneInsideStranger = join(stranger, "feat-theirs"); // never created
/** This repo's own removed nested worktree — same shape, opposite answer. */
const goneInsideRepo = join(repo, "feat-ours"); // never created
const RECORDS = [
  workspace(recordedElsewhere, repo, "feat/recorded"),
  workspace(deadButOwnedElsewhere, stranger, "feat/theirs"),
  // `repoPath` is written once at creation and never re-normalised, so a
  // worktree spawned from a worktree records the *parent worktree* here.
  workspace(nestedWorktree, liveWorktree, "feat/nested"),
  // Newest first out of `listWorkspaces`, so a first-match scan would see the
  // refusing one and stop before the admitting one.
  { ...workspace(contested, stranger, "feat/theirs-too"), id: "ws-contested-b" },
  { ...workspace(contested, repo, "feat/ours"), id: "ws-contested-a" },
  workspace(recordOnMovedRepo, join(tmpRoot, "callboard-moved-away"), "feat/moved"),
];

describe("createRepoScope", () => {
  const scope = createRepoScope(repo, RECORDS);

  it("admits the repo itself and anything inside it", () => {
    expect(scope.classify(repo)).toBe("exact");
    expect(scope.classify(join(repo, "."))).toBe("exact");
    // Callboard spawns worktrees inside a checkout; a chat run in a
    // subdirectory is still a chat in this repo.
    expect(scope.classify(nested)).toBe("descendant");
  });

  it("admits a worktree git can still resolve", () => {
    expect(scope.classify(liveWorktree)).toBe("live-git");
  });

  it("admits a removed worktree on its workspace record, whatever its path", () => {
    // The record outlives the directory, and it does not have to look like
    // anything: `scratch/checkout-42` is neither inside the repo nor beside it.
    expect(scope.classify(recordedElsewhere)).toBe("workspace-record");
  });

  it("admits a removed worktree on the path convention when nothing else can answer", () => {
    expect(scope.classify(deadWorktree)).toBe("sibling-path");
  });

  it("REFUSES a neighbour that still exists and is its own repo", () => {
    // `callboard-other` matches the sibling shape exactly. It is on disk, so
    // there is something to ask, and the answer is no. The verdict must be
    // `refused` and not `null`: null would let the caller try the fabricated
    // spelling of the same directory and get a `descendant` out of it.
    expect(scope.classify(neighbour)).toBe("refused");
    expect(scope.classify(stranger)).toBe("refused");
  });

  it("REFUSES a removed directory whose record names a different main checkout", () => {
    // Nothing on disk can be asked and the path looks like a worktree of this
    // repo, so `sibling-path` would fire. The record is the strongest evidence
    // anyone holds and it must not lose to the weakest inference.
    expect(scope.classify(deadButOwnedElsewhere)).toBe("refused");
    // Non-vacuous: identical path shape, no record, admitted.
    expect(scope.classify(join(tmpRoot, "callboard.no-record"))).toBe("sibling-path");
  });

  it("follows a repoPath that is itself a worktree of this repo", () => {
    // The regression this file exists to pin: comparing `repoPath` verbatim
    // reads "belongs to a worktree of callboard" as "does not belong to
    // callboard", and because the veto ran first and short-circuited, the row
    // could not be recovered by any rule downstream. Measured over 174 live
    // workspace cwds, that took `sibling-path` from 1 to 0 — and the one row
    // lost was the 51% rule's only live customer.
    expect(scope.classify(nestedWorktree)).toBe("workspace-record");
  });

  it("scans every record on a cwd before letting one refuse", () => {
    // Several workspaces may share one `cwd`, and they need not agree. Stopping
    // at the first non-matching record let a newer record naming another repo
    // veto an older one naming this one.
    expect(scope.classify(contested)).toBe("workspace-record");
  });

  it("never vetoes on a repoPath it cannot resolve", () => {
    // A repo that was moved or renamed leaves every record naming a dead path,
    // and `samePath` degrades to a string compare when `realpathSync` throws.
    // Treating unresolvable as "some other repo" would empty every query: 146
    // of 175 records on the profiled machine name one directory.
    expect(scope.classify(recordOnMovedRepo)).toBe("sibling-path");
  });

  it("REFUSES a gone folder whose nearest live ancestor is another repo", () => {
    // Another project's removed worktree. Nothing above claims it, but that is
    // not the same as nothing being able to answer — `unrelated/.git` can.
    // Without this the `null` counter absorbs every other project's removed
    // worktrees and its warning reads as "your result may be missing chats from
    // THIS repo" when it never is.
    expect(scope.classify(goneInsideStranger)).toBe("refused");
  });

  it("does not let the ancestor rule outrank the rules it backstops", () => {
    expect(scope.classify(goneInsideRepo)).toBe("descendant");
    expect(scope.classify(deadWorktree)).toBe("sibling-path");
    // The case that actually discriminates: `nest` is itself a repository, so
    // the ancestor walk from either of these finds a repo that is not `proj`.
    // Run the ancestor rule any earlier and a checkouts directory under version
    // control refuses its own repo's worktrees.
    const inner = createRepoScope(nestedRepo, []);
    expect(inner.classify(nestedRepoSibling)).toBe("sibling-path");
    expect(inner.classify(nestedRepoInner)).toBe("descendant");
    // Non-vacuous: something with no claim on `proj` under the same live parent
    // IS refused, which is the rule doing its job.
    expect(inner.classify(join(nestParent, "unrelated-gone"))).toBe("refused");
  });

  it("compares a transitive repoPath with samePath, not string equality", () => {
    // The direct arm realpath-normalises; the transitive one used `===`, so a
    // caller who named the repo through a symlink lost a row that should be
    // `workspace-record` — which then fed straight into the `null` counter.
    const aliased = createRepoScope(repoViaAlias, RECORDS);
    expect(aliased.classify(nestedWorktree)).toBe("workspace-record");
  });

  it("has no answer for a folder nothing relates to this repo", () => {
    // `<tmp>` has no `.git`, so the ancestor walk finds nothing either — this
    // is a genuine "nothing could be asked", which is what `null` means.
    expect(scope.classify(join(tmpRoot, "somethingelse.feat-x"))).toBeNull();
    // Right parent, right prefix, but no separator — `callboardish` is a
    // different name, not a worktree of `callboard`.
    expect(scope.classify(join(tmpRoot, "callboardish"))).toBeNull();
    expect(scope.classify("")).toBeNull();
  });

  it("does not confuse a different repo's worktrees for this one's", () => {
    const other = createRepoScope(neighbour, RECORDS);
    expect(other.classify(liveWorktree)).toBe("refused");
    expect(other.classify(recordedElsewhere)).toBe("refused");
    expect(other.classify(deadWorktree)).toBeNull();
  });

  it("normalises a worktree path up to its main checkout", () => {
    // Callboard's normal mode is an agent running inside a worktree, so
    // `repo: process.cwd()` is the natural value to pass — and, taken
    // verbatim, the one that silently returns just that worktree's chats.
    const fromWorktree = createRepoScope(liveWorktree, RECORDS);
    expect(fromWorktree.repoRoot).toBe(repo);
    expect(fromWorktree.normalisedFrom).toBe(liveWorktree);
    expect(fromWorktree.classify(repo)).toBe("exact");
    expect(fromWorktree.classify(deadWorktree)).toBe("sibling-path");
    expect(fromWorktree.classify(liveWorktree)).toBe("live-git");
  });

  it("normalises a NESTED worktree all the way to the main checkout", () => {
    // One hop produced a *worktree* as the repoRoot, and that scope then
    // refused the real repo — for exactly the usage normalisation exists for,
    // an agent inside a nested worktree passing its own cwd.
    const fromNested = createRepoScope(nestedWorktree, RECORDS);
    expect(fromNested.repoRoot).toBe(repo);
    expect(fromNested.normalisedFrom).toBe(nestedWorktree);
    expect(fromNested.classify(repo)).toBe("exact");
    expect(fromNested.classify(deadWorktree)).toBe("sibling-path");
  });

  it("normalises a REMOVED worktree path through its workspace record", () => {
    // git cannot answer for a directory that is gone; the record can.
    const fromGone = createRepoScope(deadButOwnedElsewhere, RECORDS);
    expect(fromGone.repoRoot).toBe(stranger);
    expect(fromGone.normalisedFrom).toBe(deadButOwnedElsewhere);
  });

  it("reports no normalisation when given a main checkout", () => {
    expect(createRepoScope(repo, RECORDS).normalisedFrom).toBeNull();
  });
});

describe("createLiveBranchResolver", () => {
  it("reads each directory at most once and never spawns for a missing .git", () => {
    gitCalls.length = 0;
    const branchOf = createLiveBranchResolver();
    expect(branchOf(repo)).toBe("main");
    expect(branchOf(repo)).toBe("main");
    expect(branchOf(liveWorktree)).toBe("feat/live");
    // Gone: no `.git` anywhere above it inside the fixture, so git is never
    // asked. This is the call that used to cost a 2.73 ms subprocess.
    expect(branchOf(deadWorktree)).toBeNull();
    expect(branchOf("")).toBeNull();
    expect(gitCalls).toEqual([repo, liveWorktree]);
  });

  it("answers for a directory inside a repo by walking up, not by spawning", () => {
    gitCalls.length = 0;
    const branchOf = createLiveBranchResolver();
    // `nested` has no `.git` of its own. The old code handed it to getGitInfo,
    // which spawned `git rev-parse --git-dir`; this walks up with stat calls
    // and hands git a directory it can serve from HEAD.
    expect(branchOf(nested)).toBe("main");
    expect(gitCalls).toEqual([repo]);
  });
});
