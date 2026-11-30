import { execFile, execFileSync, spawn } from "child_process";
import { randomBytes } from "crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
} from "fs";
import { readdir, stat } from "fs/promises";
import { join, dirname, basename, resolve, extname, relative } from "path";
import { promisify } from "util";
import { worktreeDirName, WORKTREE_CREATE_TIMEOUT_MS } from "shared/types/index.js";
import { DETACHED_SPAWN_OPTIONS, killProcessTree } from "./tree-kill.js";
import { inertInvocation, inertInvocationSync, isUnsafeRepoConfigError } from "./git-inert.js";
import { createLogger } from "./logger.js";
import { createTrashEntry, quarantineDirectory, SAVED_GIT_ADMIN_DIR } from "./worktree-trash.js";
import type { DiffFileEntry, DiffFileType, WorkspaceCleanliness } from "shared/types/index.js";

const execFileAsync = promisify(execFile);

/** Node's default for both execFileSync and execFile, spelled out so `git` and `gitAsync` provably agree. */
const GIT_MAX_BUFFER = 1024 * 1024;

/**
 * Run git in `directory` and return stdout; throws on a non-zero exit (with
 * stdout/stderr on the error). Always argv form — no shell, so branch names and
 * paths reach git exactly as given. Whether a failure is swallowed into a
 * default or surfaced is each caller's decision, not this helper's.
 *
 * Every call runs inert (`git-inert.ts`): no repository hook, filter or
 * fsmonitor gets to run, the daemon's own `GIT_*` environment is not passed
 * on, signature verification is off, and the work tree is the checkout's own.
 * External diff and textconv are turned off by flags injected per subcommand
 * (`INJECTED_FLAGS`, today only `diff`), which covers today's call sites only.
 * `log`, `show` and `whatchanged` are refused outright (`REFUSED_COMMANDS`).
 * Any other subcommand that can run a program (`format-patch`, `blame`,
 * `grep`, …) needs its own hardening and tests in `git-inert.ts` before it is
 * used here. May throw `UnsafeRepoConfigError` instead of running git.
 */
function git(directory: string, args: string[], opts: { timeout?: number; input?: string; maxBuffer?: number } = {}): string {
  const inert = inertInvocationSync(directory, args);
  return execFileSync("git", inert.args, {
    cwd: directory,
    env: inert.env,
    encoding: "utf8",
    stdio: "pipe",
    timeout: opts.timeout ?? 10000,
    maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER,
    ...(opts.input !== undefined && { input: opts.input }),
  });
}

/**
 * `git()` without blocking the event loop — for request paths whose cost grows
 * with the repo (one spawn per untracked file, say). Same argv form, defaults
 * and failure shape: rejects on a non-zero exit with stdout/stderr on the error.
 */
async function gitAsync(directory: string, args: string[], opts: { timeout?: number; maxBuffer?: number } = {}): Promise<string> {
  const inert = await inertInvocation(directory, args);
  const pending = execFileAsync("git", inert.args, {
    cwd: directory,
    env: inert.env,
    encoding: "utf8",
    timeout: opts.timeout ?? 10000,
    maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER,
  });
  // execFileSync hands git a closed stdin; execFile would leave the pipe open.
  pending.child.stdin?.end();
  return (await pending).stdout;
}

/** How long a killed git gets to exit on SIGTERM before it is sent SIGKILL. */
const GIT_KILL_GRACE_MS = 2000;

const log = createLogger("git");

/** The error a cancelled {@link gitCancellable} rejects with — the same shape `fetch` and `execFile` use. */
function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/** True for the rejection an aborted signal produces, from here or from Node. */
export function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "AbortError";
}

/**
 * True only when {@link gitCancellable} itself killed git (abort or timeout).
 * Then git never got to clean up after itself, and whatever it left is ours to
 * remove. A plain non-zero exit is git's own failure: git has already undone
 * its half of the work, and the path or branch it complained about may belong
 * to someone else.
 */
function killedByUs(err: unknown): boolean {
  return (err as { killedByCaller?: unknown } | null)?.killedByCaller === true;
}

/**
 * `gitAsync` for a command long enough to be worth cancelling — the worktree
 * checkout. Rejects with an `AbortError` when `signal` fires and with a
 * readable timeout error at `timeout`; either way the git process is dead
 * before the promise settles, so a caller cleaning up after it is not racing
 * a checkout still writing into the directory it is removing.
 *
 * The whole process tree is killed ({@link killProcessTree}). Repository
 * hooks and filters no longer run (the call is inert, like every other), but
 * `git worktree add` still does its work in a child git, and a user- or
 * system-level filter (git-lfs) can still be one; signalling git alone would
 * leave those running.
 */
async function gitCancellable(directory: string, args: string[], opts: { timeout: number; signal?: AbortSignal }): Promise<string> {
  const { timeout, signal } = opts;
  if (signal?.aborted) throw abortError();
  const inert = await inertInvocation(directory, args);
  if (signal?.aborted) throw abortError();
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", inert.args, { cwd: directory, env: inert.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...DETACHED_SPAWN_OPTIONS });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

    let stopped: "aborted" | "timeout" | null = null;
    const stop = (why: "aborted" | "timeout") => {
      if (stopped) return;
      stopped = why;
      void killProcessTree(child, GIT_KILL_GRACE_MS);
    };
    const onAbort = () => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), timeout);
    signal?.addEventListener("abort", onAbort, { once: true });

    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      settle();
      reject(err);
    });
    child.on("close", (code) => {
      settle();
      if (stopped === "aborted") return reject(Object.assign(abortError(), { killedByCaller: true }));
      if (stopped === "timeout") {
        const seconds = Math.round(timeout / 1000);
        return reject(
          Object.assign(new Error(`git ${args.slice(0, 2).join(" ")} timed out after ${seconds}s`), { stdout, stderr, killed: true, killedByCaller: true }),
        );
      }
      if (code === 0) return resolvePromise(stdout);
      const message = stderr.trim() || `git ${args.join(" ")} exited with code ${code}`;
      reject(Object.assign(new Error(message), { status: code, stdout, stderr }));
    });
  });
}

/**
 * Validate a string as a safe git ref name.
 * Rejects characters and patterns that are invalid or dangerous in git branch names.
 * Based on git-check-ref-format rules.
 */
function validateGitRef(ref: string): void {
  if (!ref || typeof ref !== "string") {
    throw new Error("Branch name is required");
  }
  if (ref.length > 255) {
    throw new Error("Branch name must be 255 characters or fewer");
  }
  // Forbidden patterns per git-check-ref-format(1)
  const forbiddenPatterns: [RegExp, string][] = [
    [/\.\./, "Branch name cannot contain '..'"],
    // eslint-disable-next-line no-control-regex
    [/[\x00-\x1f\x7f]/, "Branch name cannot contain control characters"],
    // eslint-disable-next-line no-useless-escape
    [/[ ~^:?*\[\\]/, "Branch name cannot contain spaces or special characters: ~ ^ : ? * [ \\"],
    [/\/$/, "Branch name cannot end with '/'"],
    [/\.lock$/, "Branch name cannot end with '.lock'"],
    [/^\//, "Branch name cannot start with '/'"],
    [/\/\//, "Branch name cannot contain consecutive slashes"],
    [/\.$/, "Branch name cannot end with '.'"],
    [/^-/, "Branch name cannot start with '-'"],
    [/@\{/, "Branch name cannot contain '@{'"],
  ];

  for (const [pattern, message] of forbiddenPatterns) {
    if (pattern.test(ref)) {
      throw new Error(message);
    }
  }
}

/**
 * Validate that a folder path is an absolute path to an existing directory.
 * Resolves symlinks/traversal to prevent path-based attacks.
 */
export function validateFolderPath(folder: string): string {
  if (!folder || typeof folder !== "string") {
    throw new Error("Folder path is required");
  }
  const resolved = resolve(folder);
  if (!existsSync(resolved)) {
    throw new Error("Folder does not exist");
  }
  const stat = statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error("Path is not a directory");
  }
  return resolved;
}

/**
 * The branch and commit checked out at a checkout root, read from the files
 * git keeps them in — never spawned for. For the per-turn git trail, which
 * runs on every turn start and end and so must not cost a process.
 *
 * `branch` is null for a detached HEAD. `head` is the commit: the detached
 * HEAD itself, or the branch's ref followed through the loose ref and then
 * `packed-refs` in the repository's common directory (a linked worktree's
 * `commondir`). Absent when the ref could not be read that way — a fresh
 * branch with no commit, or a ref store this does not parse.
 *
 * Undefined when HEAD itself has no answer here (no `.git`, an unreadable or
 * unusual HEAD): the caller records nothing rather than ask git.
 */
export function readCheckoutHead(root: string): { branch: string | null; head?: string } | undefined {
  const headHome = resolveHeadHome(root);
  if (!headHome) return undefined;
  const branch = branchFromHead(headHome);
  if (branch === undefined) return undefined;
  try {
    let common = headHome;
    try {
      const pointer = readFileSync(join(headHome, "commondir"), "utf-8").replace(/[\n\r]+$/, "");
      if (pointer) common = resolve(headHome, pointer);
    } catch {
      // No commondir: this directory is its own common directory.
    }
    // A reftable repository keeps a placeholder HEAD (`ref: refs/heads/.invalid`)
    // and its real refs in a format this does not read: no answer, rather than
    // a branch named ".invalid".
    if (branch === ".invalid" || existsSync(join(common, "reftable"))) return undefined;
    if (branch === null) return { branch, head: readFileSync(join(headHome, "HEAD"), "utf-8").trim() };
    const ref = `refs/heads/${branch}`;
    const isSha = (value: string) => /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value);
    try {
      const loose = readFileSync(join(common, ref), "utf-8").trim();
      if (isSha(loose)) return { branch, head: loose };
    } catch {
      // Not loose — try packed-refs.
    }
    try {
      for (const line of readFileSync(join(common, "packed-refs"), "utf-8").split("\n")) {
        const [sha, name] = line.trim().split(" ");
        if (name === ref && isSha(sha)) return { branch, head: sha };
      }
    } catch {
      // No packed-refs.
    }
    return { branch };
  } catch {
    return { branch };
  }
}

export interface GitInfo {
  isGitRepo: boolean;
  branch?: string;
  /**
   * True when HEAD does not name a local branch.
   *
   * Almost always a detached HEAD; also the vanishing case of a HEAD symref
   * pointing outside `refs/heads`. The two are one fact to every caller —
   * `git branch --show-current` prints nothing for either, and there is no
   * current branch to compare a target against.
   *
   * Additive, and deliberately *beside* `branch` rather than inside it.
   * `branch` reports a detached HEAD as `"main"` — the "empty means main"
   * fallback it has always applied — and that field is read across the sidebar,
   * the chat list, the folder header and chat search. Re-pointing it is a
   * change with its own blast radius; this flag lets the callers that care ask
   * the question without any of them having their answer changed underneath.
   *
   * Absent, not `false`, when the answer is unknown: git itself failed to say.
   * Treat an absent value as "no reason to think so".
   */
  isDetached?: boolean;
}

/**
 * Read the pointer out of a `.git` *file* the way git's `read_gitfile_gently`
 * does: the contents must begin with the literal `gitdir: `, and the path is the
 * entire remainder with trailing `\n`/`\r` stripped. A relative pointer is
 * resolved against `directory`. Returns undefined when it does not parse.
 *
 * The caller must already have established that `directory/.git` is a file;
 * read errors propagate.
 */
export function readGitfilePointer(directory: string): string | undefined {
  const contents = readFileSync(join(directory, ".git"), "utf-8");
  const PREFIX = "gitdir: ";
  if (!contents.startsWith(PREFIX)) return undefined;
  const pointer = contents.slice(PREFIX.length).replace(/[\n\r]+$/, "");
  // `gitdir:` may be relative to the checkout, so resolve against it.
  return pointer ? resolve(directory, pointer) : undefined;
}

/**
 * Is `directory` a *linked* worktree (made by `git worktree add`)? Not a main
 * checkout (its `.git` is a directory) and not a submodule (its `.git` file
 * points into `.git/modules/…`).
 *
 * The test is a `commondir` file in the admin directory the `.git` file points
 * at: git writes one for every linked worktree and never for a submodule's
 * gitdir. Checking for a `worktrees` path segment instead is wrong — a
 * submodule added at `worktrees/foo` gets the gitdir `.git/modules/worktrees/foo`.
 * This also covers worktrees whose admin dir is not under a `.git/` path —
 * worktrees of a bare repo (`repo.git/worktrees/<n>`) and of a repo made with
 * `--separate-git-dir` — which {@link resolveWorktreeToMainRepo} rejects.
 *
 * A worktree whose main repo was moved or deleted is *not* flagged: its admin
 * dir lives under `<main>/.git/worktrees/`, so it is gone too and the pointer
 * dangles. That is intentional — there is no repo left to call it a worktree of.
 *
 * `lstatSync`: a `.git` symlink is not treated as a worktree, matching
 * {@link resolveWorktreeToMainRepo}. Any error → false.
 */
export function isLinkedWorktree(directory: string): boolean {
  try {
    if (!lstatSync(join(directory, ".git")).isFile()) return false;
    const gitdir = readGitfilePointer(directory);
    return !!gitdir && existsSync(join(gitdir, "commondir"));
  } catch {
    return false;
  }
}

/**
 * Where this checkout keeps `HEAD`, without asking git.
 *
 * Three shapes, and the pointer case covers two of them: a linked worktree's
 * `.git` file names `<mainRepo>/.git/worktrees/<slug>`, a submodule's names
 * `<parent>/.git/modules/<name>`, and **both of those directories hold their
 * own HEAD** — which is exactly the HEAD `git branch --show-current` reads when
 * run there. So the pointer is followed generically rather than through
 * {@link resolveWorktreeToMainRepo}, which deliberately rejects submodules
 * because it is answering a different question (where is the main checkout).
 *
 * Returns undefined when `.git` is absent, unreadable, or a file that does not
 * parse. That is not a failure — it is the signal to fall back to git itself.
 *
 * `statSync`, not `lstatSync`: a `.git` that is a *symlink* to the real git
 * directory is a working checkout, and following the link keeps it on the fast
 * path. {@link resolveWorktreeToMainRepo} uses `lstatSync` for the opposite
 * reason — it needs to know whether `.git` is literally a file — and the two are
 * answering different questions, so they differ on purpose.
 */
function resolveHeadHome(directory: string): string | undefined {
  const gitPath = join(directory, ".git");
  try {
    const stat = statSync(gitPath);
    if (stat.isDirectory()) return gitPath;
    if (stat.isFile()) {
      // Git's own parser, `read_gitfile_gently`, in two rules:
      //
      //   1. the file must begin with the literal `gitdir: `;
      //   2. the path is the *entire remainder*, with trailing `\n` and `\r`
      //      stripped — and nothing else. Not spaces, and not a second line.
      //
      // Both are matched exactly rather than approximately, and rule 2 is the
      // one it is tempting to get wrong. Taking the first line and trimming it
      // would be *more* forgiving than git: `gitdir: <path>   ` and
      // `gitdir: <path>\nextra` both name a directory git cannot open, and git
      // fails on them — so quietly repairing them here would answer where git
      // refuses to. A looser prefix rule is worse still, because the parse
      // *succeeds* and the fallback never fires, so a corrupt checkout gets a
      // confidently wrong branch instead of being handed to git to reject.
      //
      // Verified against real git rather than read off the source: a trailing
      // `\r` is accepted and resolves, trailing spaces are kept in the path and
      // produce `fatal: not a git repository: <path>   `.
      return readGitfilePointer(directory);
    }
  } catch {
    // Fall through — the caller asks git instead.
  }
  return undefined;
}

/**
 * The current branch, read from `HEAD` rather than spawned for.
 *
 * `HEAD` is one line and it is the same line `git branch --show-current`
 * shells out to interpret:
 *
 *   `ref: refs/heads/<name>`  → on `<name>` (which may itself contain slashes)
 *   a raw object id           → detached; `--show-current` prints nothing
 *
 * Returns `null` for the detached case so the caller can apply the same
 * "empty means main" fallback it always has, and `undefined` for anything else
 * — an unreadable file, or a symref pointing outside `refs/heads` — which means
 * *this function has no answer*, not that there is no branch. Those two must
 * stay distinct: collapsing them would silently report "main" for a checkout
 * git could have described correctly.
 */
function branchFromHead(headHome: string): string | null | undefined {
  try {
    const head = readFileSync(join(headHome, "HEAD"), "utf-8").trim();
    // `\s*` after `ref:` rather than a literal space, because git skips
    // arbitrary whitespace there too. The capture cannot come back empty:
    // `head` is already trimmed, so `(.+)$` has at least one non-whitespace
    // character in it.
    const symbolic = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (symbolic) return symbolic[1].trim();
    // Object ids are hex and 40 (sha-1) or 64 (sha-256) characters. A sha-256
    // repository is the only thing that produces the second length, and its
    // detached HEAD has to read as detached rather than as an unparseable file.
    if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(head)) return null;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * `rev-parse --git-dir` answers per directory, keyed on the directory — it is
 * a fact about the path, not about any workspace on it. A resolved HEAD
 * home, or `null` for "git says this is not a repository".
 */
const gitDirCache = new Map<string, { headHome: string | null; cachedAt: number }>();
/** Same five minutes as the folder git-info memo and {@link resolveWorktreeToMainRepoCached}. */
const GIT_DIR_CACHE_TTL = 300000;
/** Short, so `git init` in a parent shows up within seconds rather than minutes. */
const NOT_A_REPO_CACHE_TTL = 30000;

/**
 * `rev-parse --git-dir` for a directory with no `.git` of its own, remembered.
 *
 * `findChat` → `getGitInfo` runs about every 250 ms while a chat streams, and a
 * chat whose folder is a subdirectory of a repository (or not in one at all)
 * paid a spawn every time. Only *where the repository is* is cached — HEAD is
 * still read on every call, so a branch switch shows up immediately.
 *
 * A cached repository is dropped once its HEAD is gone (the repository was
 * deleted). "Not a repository" is cached only on git's own verdict — exit 128 —
 * never on a timeout or a missing git, which say nothing about the directory —
 * and only for {@link NOT_A_REPO_CACHE_TTL}, because `git init` in a *parent*
 * of such a directory is noticed only when the entry expires. Thirty seconds
 * still turns ~240 spawns a streaming minute into 2. `git init` in the
 * directory itself is seen at once, because a `.git` there never reaches this
 * function.
 *
 * Throws, like `git()`, when the answer is "not a repository".
 */
function revParseGitDir(directory: string): string | undefined {
  const now = Date.now();
  const cached = gitDirCache.get(directory);
  if (cached && now - cached.cachedAt < (cached.headHome === null ? NOT_A_REPO_CACHE_TTL : GIT_DIR_CACHE_TTL)) {
    if (cached.headHome === null) throw new Error(`not a git repository (cached): ${directory}`);
    if (existsSync(join(cached.headHome, "HEAD"))) return cached.headHome;
  }
  gitDirCache.delete(directory);
  try {
    const answer = git(directory, ["rev-parse", "--git-dir"], { timeout: 5000 }).trim();
    // Relative when git feels like it (`.git`, `../.git`), so resolve.
    const headHome = answer ? resolve(directory, answer) : undefined;
    if (headHome) gitDirCache.set(directory, { headHome, cachedAt: now });
    return headHome;
  } catch (err) {
    if ((err as { status?: number } | undefined)?.status === 128) gitDirCache.set(directory, { headHome: null, cachedAt: now });
    throw err;
  }
}

/**
 * Check if a directory is a git repository and get the current branch
 *
 * ## Why the branch is read and not asked for
 *
 * `git branch --show-current` is a subprocess, and this function is called once
 * per **directory** on the chat listing (`GET /api/chats`, 95 directories on the
 * profiled machine) plus once per candidate project dir in chat search. It was
 * measured on the since-removed folder listing (24 directories), where it was 26
 * spawns: a branch lookup for each of the 24, and a `rev-parse --git-dir` for
 * the 2 that have no `.git` of their own. Measured at 90 ms of blocked event
 * loop warm, 271 ms cold.
 *
 * It is not a one-time cost, which is the part a single cold measurement hides.
 * `getCachedGitInfo` memoises for five minutes; every entry is created by the
 * same request and therefore expires at the same instant; and the sidebar polls
 * every fifteen seconds. Whichever poll lands after the boundary re-fetches all
 * 24 in one synchronous run — measured at 347 ms and 276 ms, at t+303 s and
 * t+606 s of a live poll, and 295 ms end to end over HTTP.
 *
 * Reading `HEAD` answers the same question for the same directories in 1.1 ms,
 * and it takes the spawn count from 26 to 2. Verified against `git branch
 * --show-current` over the real folder set: 22 agreed, 0 disagreed. The other 2
 * are directories *inside* a repository, where `.git` is somewhere above and
 * there is no HEAD to find; they still spawn `rev-parse`, because that is the
 * only thing that can decide whether they are in a repository at all — but its
 * output names the git dir, so the branch is read from there rather than asked
 * for a second time.
 *
 * The fallback is what makes this safe to do in a shared helper rather than
 * only on the listing path: every case `branchFromHead` cannot decode still
 * reaches git, so the worst outcome of an unfamiliar repository layout is the
 * cost this function had already.
 */
export function getGitInfo(directory: string): GitInfo {
  if (!directory || !existsSync(directory)) {
    return { isGitRepo: false };
  }

  try {
    // Check if directory exists and is accessible
    const stat = statSync(directory);
    if (!stat.isDirectory()) {
      return { isGitRepo: false };
    }

    // Check if it's a git repository by looking for .git folder or if it's inside a git repo
    const gitDir = join(directory, ".git");
    let isGitRepo = existsSync(gitDir);
    let headHome = isGitRepo ? resolveHeadHome(directory) : undefined;

    // If no .git folder in current directory, check if we're inside a git repo
    if (!isGitRepo) {
      try {
        // `--git-dir` is the answer to "am I in a repository" *and* the location
        // of the HEAD that answers the next question, so its output is kept
        // rather than discarded. The spawn happens either way; this just stops a
        // second one following it — and it is cached, see revParseGitDir.
        headHome = revParseGitDir(directory);
        isGitRepo = true;
      } catch {
        // Not a git repo or git not available
        return { isGitRepo: false };
      }
    }

    if (isGitRepo) {
      // The cheap answer first. `null` is a real answer — detached HEAD, which
      // is what the empty-output fallback below has always reported as "main".
      const fromHead = headHome ? branchFromHead(headHome) : undefined;
      if (fromHead !== undefined) {
        // `null` is the detached answer, and it is the same fact
        // `--show-current` prints nothing for. Reported as a flag of its own
        // while `branch` keeps its long-standing "main" fallback — see
        // {@link GitInfo.isDetached}.
        return { isGitRepo: true, branch: fromHead ?? "main", ...(fromHead === null && { isDetached: true }) };
      }

      try {
        // Get current branch name
        const branch = git(directory, ["branch", "--show-current"], { timeout: 5000 }).trim();

        return {
          isGitRepo: true,
          branch: branch || "main", // fallback to 'main' if branch is empty
          // The same emptiness, read the same way, one line apart: `""` from
          // `--show-current` is git's detached signal, and the "main" fallback
          // beside it is what makes the flag necessary. Defensive here rather
          // than load-bearing — every detached checkout reachable in practice
          // is answered by `branchFromHead` above without spawning, and the
          // HEADs that do reach this path make `--show-current` *fail* rather
          // than print nothing ("fatal: HEAD not found below refs/heads!").
          ...(!branch && { isDetached: true }),
        };
      } catch {
        // Git repo exists but can't get branch. No `isDetached` either way:
        // git declined to answer, and guessing here would be a claim, not a
        // fallback.
        return {
          isGitRepo: true,
          branch: "main",
        };
      }
    }

    return { isGitRepo: false };
  } catch (_error) {
    // Any other error (permissions, etc.)
    return { isGitRepo: false };
  }
}

export interface WorktreeResolution {
  mainRepoPath: string;
  isWorktree: boolean;
  /**
   * The worktree's git **admin directory** — `<mainRepo>/.git/worktrees/<slug>`
   * exactly as the worktree's own `.git` file names it. Only set when
   * `isWorktree`.
   *
   * The slug is NOT derivable: git names it after the worktree *directory*, so
   * a worktree at `repo.feat-x` on branch `feat/x` lands in
   * `.git/worktrees/repo.feat-x`, and a collision gets a numeric suffix. It has
   * to be read from the `.git` file, which is why it is surfaced here rather
   * than reconstructed by callers.
   *
   * Git owns this directory: it is untracked by definition and destroyed when
   * the worktree is removed. That is what makes it the right place for the
   * workspace identity token (see utils/worktree-token.ts).
   */
  adminDir?: string;
}

/**
 * Detect if a directory is a git worktree and resolve it to the main repository path.
 *
 * A worktree directory has a `.git` **file** (not directory) containing a line like:
 *   gitdir: /path/to/main-repo/.git/worktrees/<name>
 *
 * We parse this to navigate back to the main repo. This avoids spawning any
 * `git` subprocess — it's pure filesystem reads, safe to call per-session.
 *
 * Git submodules also have a `.git` file, but it points to `../.git/modules/<name>`,
 * not `.git/worktrees/<name>`, so they correctly return `isWorktree: false`.
 */
export function resolveWorktreeToMainRepo(folder: string): WorktreeResolution {
  if (!folder) return { mainRepoPath: folder, isWorktree: false };

  const gitPath = join(folder, ".git");
  if (!existsSync(gitPath)) {
    return { mainRepoPath: folder, isWorktree: false };
  }

  try {
    const stat = lstatSync(gitPath);

    if (stat.isDirectory()) {
      // Normal git repo (not a worktree)
      return { mainRepoPath: folder, isWorktree: false };
    }

    if (stat.isFile()) {
      // Worktree: .git is a file containing "gitdir: <path>"
      const content = readFileSync(gitPath, "utf-8").trim();
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match) {
        return { mainRepoPath: folder, isWorktree: false };
      }

      // Resolve relative paths (gitdir can be relative to the worktree)
      const resolvedGitdir = resolve(folder, match[1]);

      // Expected format: /path/to/main-repo/.git/worktrees/<name>
      const worktreesDir = dirname(resolvedGitdir);
      if (basename(worktreesDir) !== "worktrees") {
        return { mainRepoPath: folder, isWorktree: false };
      }

      const dotGitDir = dirname(worktreesDir);
      if (basename(dotGitDir) !== ".git") {
        return { mainRepoPath: folder, isWorktree: false };
      }

      const mainRepoPath = dirname(dotGitDir);
      if (existsSync(mainRepoPath)) {
        return { mainRepoPath, isWorktree: true, adminDir: resolvedGitdir };
      }
    }
  } catch {
    // Fall through on any error
  }

  return { mainRepoPath: folder, isWorktree: false };
}

/**
 * The repository `dir` belongs to, as **git** reckons it — never the checkout
 * the caller happens to be standing in.
 *
 * Git has no notion of a nested worktree. `git worktree add` run from inside a
 * linked worktree registers the new worktree against the repository's *common
 * dir*, so it is a sibling of the one it was created from and belongs to the
 * main checkout. A caller that recorded its own cwd as the parent repo named a
 * directory git had never registered anything under — the removal gate then
 * compared the record against reality, disagreed, and refused forever.
 *
 * `--git-common-dir` is the question that has one answer from every worktree of
 * a repository. What it returns, verified rather than assumed:
 *
 *   main checkout      <root>/.git          → <root>
 *   linked worktree    <mainRoot>/.git      → <mainRoot>   (same answer)
 *   bare repository    <path>/bare.git      → <path>/bare.git
 *
 * Hence the `basename === ".git"` test rather than a trailing-".git" string
 * strip: a bare repo is conventionally *named* `something.git`, and stripping
 * that would name a working root that does not exist.
 *
 * Returns null when git cannot answer — not a repository, no git on PATH, a
 * version too old for `--path-format` even after the fallback. Callers treat
 * that as "no better answer than what I was given" and must not invent one.
 */
export function resolveRepoCommonRoot(dir: string): string | null {
  if (!dir || !existsSync(dir)) return null;

  const ask = (args: string[]): string | null => {
    try {
      const out = git(dir, ["rev-parse", ...args, "--git-common-dir"], { timeout: 5000 }).trim();
      return out || null;
    } catch {
      return null;
    }
  };

  // `--path-format=absolute` landed in git 2.31. Without it the answer may be
  // relative to `dir` (`.git`, or `../main/.git` from a worktree), which
  // `resolve` handles — so the fallback is a spelling difference, not a
  // different answer.
  const raw = ask(["--path-format=absolute"]) ?? ask([]);
  if (!raw) return null;

  const commonDir = resolve(dir, raw);
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

// Cache for worktree resolution to avoid repeated filesystem reads
const worktreeResolutionCache = new Map<string, { result: WorktreeResolution; cachedAt: number }>();
const WORKTREE_CACHE_TTL = 300000; // 5 minutes

/**
 * Cached wrapper around resolveWorktreeToMainRepo.
 * Safe to call per-session in hot paths like paginated chat discovery.
 *
 * NOT safe for anything that decides whether a directory may be deleted: the
 * entry can be up to {@link WORKTREE_CACHE_TTL} out of date, and a worktree
 * removed and recreated inside that window would answer with the *old*
 * `adminDir`. Removal paths call {@link resolveWorktreeToMainRepo} directly.
 *
 * **Phase 3 kept this deliberately** (plans/workspace-object.md said the cache
 * "can go"). It could not: workspace records exist for 0.13% of chats, and the
 * remaining callers — chat-search, chat-lookup, ClaudeCodeSessionProvider —
 * map a chat's `folder` to its main repo to find *session log directories*,
 * which the registry cannot answer for a path-only chat. What did move is the
 * directory projection: `services/workspace-views.ts` answers from the
 * workspace record when one claims the directory and only falls through to
 * here when none does.
 *
 * Nothing about Phase 2's removal gate changed. It never used this wrapper,
 * and `viewForDirectory` is a display read that is not reachable from it.
 */
export function resolveWorktreeToMainRepoCached(folder: string): WorktreeResolution {
  const cached = worktreeResolutionCache.get(folder);
  const now = Date.now();
  if (cached && now - cached.cachedAt < WORKTREE_CACHE_TTL) {
    return cached.result;
  }
  const result = resolveWorktreeToMainRepo(folder);
  worktreeResolutionCache.set(folder, { result, cachedAt: now });
  return result;
}

/**
 * The two listings of local branches. One line per branch, `%(HEAD)` (`*` for
 * the branch checked out in the directory git ran in, a space otherwise)
 * directly followed by the full refname — and, in the dated one, the commit's
 * committer date between them.
 *
 * `for-each-ref refs/heads` rather than `git branch --list`, for three reasons:
 *
 *  - it lists refs and nothing else. `git branch --list` adds a pseudo-entry on
 *    a detached HEAD (`(HEAD detached at 1a2b3c4)`), which is not a branch and
 *    was nonetheless offered as one;
 *  - the full refname is unambiguous. `%(refname:short)` spells a branch that
 *    shares its name with a tag as `heads/<name>`, which is not the branch's
 *    name and matches nothing a caller compares it against;
 *  - `%(HEAD)` marks a linked worktree's own branch, and a subdirectory's, so
 *    the current branch costs no second spawn and no reading of HEAD.
 *
 * They are two commands because the date is not free. To print it git opens
 * every branch's commit, so a single ref pointing at a missing object fails the
 * whole command (`fatal: missing object`, exit 128), and each line is longer,
 * so the output buffer fills sooner. The names-only listing reads refs and
 * opens nothing: it is what anything that only needs names runs, and what the
 * dated listing falls back to.
 *
 * A space is a safe separator: git allows none in a ref name. None of the atoms
 * is recent — all three were in git by 2.13, long before the `%(worktreepath)`
 * (2.23) that would be needed to fold the worktree listing into this command.
 */
const BRANCH_NAMES_ARGS = ["for-each-ref", "--format=%(HEAD)%(refname)", "refs/heads"];
const BRANCH_DATED_ARGS = ["for-each-ref", "--format=%(HEAD)%(committerdate:unix) %(refname)", "refs/heads"];

/**
 * Room for the names-only listing. Its lines are a dozen bytes longer than
 * those of the `git branch --list --format=%(refname:short)` it replaced, and
 * running out means no branches at all rather than fewer — so it gets more room
 * than the default instead of a lower ceiling than before. The dated listing
 * keeps the default: when it overflows, this is what it falls back to.
 */
const BRANCH_NAMES_MAX_BUFFER = 4 * GIT_MAX_BUFFER;

/**
 * Either listing's output as branch names: the current branch first, then the
 * rest by most recent commit (committer date, newest first), names in code-unit
 * order breaking ties — which, for the names-only listing, is every tie: it
 * comes out current first and alphabetical. Sorted here rather than with
 * `--sort` so the order does not depend on which git version breaks a tie how.
 *
 * Committer date, not author date: it is when the commit landed on the branch
 * — a rebase or an amend refreshes it — which is what "recently worked on"
 * means to someone choosing a base.
 */
function parseBranchListing(output: string): string[] {
  let current: string | undefined;
  const rows: { name: string; committed: number }[] = [];
  for (const line of output.split("\n")) {
    const match = /^(.)(?:(\d*) )?refs\/heads\/(.+)$/.exec(line);
    if (!match) continue;
    const [, head, date, name] = match;
    if (head === "*") current = name;
    else rows.push({ name, committed: Number(date ?? 0) });
  }
  rows.sort((a, b) => b.committed - a.committed || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const names = rows.map((row) => row.name);
  return current === undefined ? names : [current, ...names];
}

/**
 * What a failed git says about itself, in the three ways the callers below need
 * told apart:
 *
 *  - `refused`: git ran to the end and exited non-zero. A verdict — "not a
 *    repository", or "I cannot do that here".
 *  - `overflow`: git was answering and the output outgrew the buffer. Not a
 *    verdict on the repository, but a failure of *this command's* output, so a
 *    command that prints less may still succeed.
 *  - `silent`: no answer came — a timeout, a kill, or git could not be spawned.
 *    Nothing is known, and asking again in another form would only wait again.
 *
 * For {@link gitAsync} failures: `execFile` reports an overflow as
 * `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` and kills the child, so the overflow has
 * to be recognised before the kill is read as silence.
 */
function gitAsyncFailure(err: unknown): "refused" | "overflow" | "silent" {
  const { code, killed, signal } = err as { code?: unknown; killed?: boolean; signal?: unknown };
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "overflow";
  return typeof code === "number" && !killed && !signal ? "refused" : "silent";
}

/**
 * Local branch names for a git repository, for a caller that needs the *set*:
 * the names-only listing, so a ref pointing at a missing object is still
 * listed and nothing depends on reading a commit. Current branch first, the
 * rest alphabetical. `[]` for anything that is not a repository, and when git
 * fails.
 *
 * Synchronous, for {@link uniqueBranchName}. A request handler, and anything
 * that wants the branches by recency, uses {@link tryGetGitBranchesAsync}.
 */
export function getGitBranches(directory: string): string[] {
  if (!directory || !existsSync(directory)) {
    return [];
  }

  try {
    return parseBranchListing(git(directory, BRANCH_NAMES_ARGS, { timeout: 5000, maxBuffer: BRANCH_NAMES_MAX_BUFFER }));
  } catch {
    return [];
  }
}

/**
 * Local branch names without blocking the event loop: the current branch
 * first, then the rest most recently committed first (see
 * {@link parseBranchListing}). On a detached HEAD there is no current branch
 * and nothing is hoisted.
 *
 * Like {@link tryGetGitWorktreesAsync}, it tells "git said no" from "no answer
 * came": `[]` when git ran and refused the directory (not a repository) or it
 * has no branches, `null` when there was no verdict at all — a timeout, a
 * kill, git could not be spawned, or a listing too large to read. A caller must
 * not show a `null` as an empty repository.
 *
 * The dated listing degrades rather than vanishes. When git refuses it (one
 * ref pointing at a missing object is enough) or its output overflows, the
 * names-only listing answers instead: every branch still listed, the broken
 * one included, in alphabetical order behind the current one. Only when that
 * is refused too is the directory taken to have no branches. A timeout is not
 * retried: the fallback would wait on the same disk.
 */
export async function tryGetGitBranchesAsync(directory: string): Promise<string[] | null> {
  if (!directory || !existsSync(directory)) {
    return [];
  }

  try {
    return parseBranchListing(await gitAsync(directory, BRANCH_DATED_ARGS, { timeout: 5000 }));
  } catch (err) {
    if (gitAsyncFailure(err) === "silent") return null;
  }

  try {
    return parseBranchListing(await gitAsync(directory, BRANCH_NAMES_ARGS, { timeout: 5000, maxBuffer: BRANCH_NAMES_MAX_BUFFER }));
  } catch (err) {
    return gitAsyncFailure(err) === "refused" ? [] : null;
  }
}

export interface WorktreeInfo {
  path: string;
  branch: string | null; // null for detached HEAD
  isMainWorktree: boolean;
  isBare: boolean;
  /** The checked-out commit, from the porcelain `HEAD` line. Absent for a bare entry. */
  head?: string;
}

/** Parse `git worktree list --porcelain`: blocks separated by blank lines, main worktree first. */
function parseWorktreePorcelain(output: string): WorktreeInfo[] {
  const blocks = output.trim().split("\n\n").filter(Boolean);
  const worktrees: WorktreeInfo[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split("\n");
    let path = "";
    let branch: string | null = null;
    let isBare = false;
    let head: string | undefined;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        path = line.slice("worktree ".length);
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length);
      } else if (line.startsWith("branch ")) {
        // Strip refs/heads/ prefix
        branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      } else if (line === "bare") {
        isBare = true;
      }
      // 'detached' line means branch stays null
    }

    if (path) {
      worktrees.push({
        path,
        branch,
        isMainWorktree: i === 0,
        isBare,
        ...(head && { head }),
      });
    }
  }

  return worktrees;
}

/**
 * List all git worktrees for a repository.
 * Parses `git worktree list --porcelain` output.
 */
export function getGitWorktrees(directory: string): WorktreeInfo[] {
  if (!directory || !existsSync(directory)) {
    return [];
  }

  try {
    return parseWorktreePorcelain(git(directory, ["worktree", "list", "--porcelain"], { timeout: 5000 }));
  } catch {
    return [];
  }
}

/** {@link getGitWorktrees} without blocking the event loop, for request paths that list several repos. */
export async function getGitWorktreesAsync(directory: string): Promise<WorktreeInfo[]> {
  return (await tryGetGitWorktreesAsync(directory)) ?? [];
}

/**
 * {@link getGitWorktreesAsync}, telling "git said no" from "no answer came":
 * `[]` when git ran and refused the directory (a non-zero exit — not a
 * repository), `null` when there was no verdict at all (a timeout, or git
 * could not be spawned). A caller that remembers refusals must not remember
 * a `null` — the directory may be a perfectly good repo on a slow disk.
 */
export async function tryGetGitWorktreesAsync(directory: string): Promise<WorktreeInfo[] | null> {
  if (!directory || !existsSync(directory)) {
    return [];
  }

  try {
    return parseWorktreePorcelain(await gitAsync(directory, ["worktree", "list", "--porcelain"], { timeout: 5000 }));
  } catch (err) {
    const { code, killed, signal } = err as { code?: unknown; killed?: boolean; signal?: unknown };
    return typeof code === "number" && !killed && !signal ? [] : null;
  }
}

/**
 * The default branch `origin` advertises, from the local remote-tracking HEAD
 * (`refs/remotes/origin/HEAD`, set by clone or `git remote set-head`) — no
 * network. Null when it is not set.
 */
export async function getDefaultBranchAsync(directory: string): Promise<string | null> {
  try {
    const ref = (await gitAsync(directory, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { timeout: 5000 })).trim();
    return ref.startsWith("origin/") ? ref.slice("origin/".length) || null : null;
  } catch {
    return null;
  }
}

/** The fetch URL of `remote`, or null when there is no such remote (or no repository). */
export async function getRemoteUrlAsync(directory: string, remote = "origin"): Promise<string | null> {
  try {
    return (await gitAsync(directory, ["remote", "get-url", remote], { timeout: 5000 })).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The sibling directory {@link ensureWorktreeDetailed} derives for a branch:
 * `[repo-parent]/[repo-name].[sanitized-branch]`.
 *
 * Exported so uniqueness checks ask the same question the creation path will
 * answer. The name itself comes from {@link worktreeDirName} in `shared/`,
 * because the branch picker has to predict this directory and cannot import
 * anything from here — see that function's doc for why the rule lives there and
 * only the `dirname` split lives here.
 */
function worktreePathForBranch(repoDir: string, branch: string): string {
  return join(dirname(repoDir), worktreeDirName(basename(repoDir), branch));
}

/**
 * The cap `generateBranchName` (services/quick-completion.ts) enforces on the
 * names it invents. A `-2` suffix must not push a name past it.
 */
const MAX_GENERATED_BRANCH_LENGTH = 60;

/** How many `-2`, `-3`… suffixes to try before giving up on the candidate. */
const MAX_UNIQUE_BRANCH_ATTEMPTS = 20;

/** `<prefix><yyyymmdd>-<6 hex>` — the shape every invented name shares. */
function stampedBranchName(prefix: string): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  return `${prefix}${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * A name for a chat branch that owes nothing to the prompt: `chat/<yyyymmdd>-<6 hex>`.
 *
 * The fallback for "we were asked to invent a name and could not" — a failed
 * `generateBranchName` call, a candidate git would refuse, or a candidate whose
 * suffixes are all taken. Never returning a name is not an option: the caller
 * that wanted an isolated worktree would otherwise proceed with no branch at
 * all and silently land in the main checkout.
 *
 * Unchecked against the repository, because it has no repository to check
 * against. Callers that have one should reach for {@link uniqueBranchName},
 * which routes this through the same occupancy tests as any other candidate —
 * the 24 bits of randomness here answer name collision and nothing else.
 */
export function fallbackBranchName(): string {
  return stampedBranchName("chat/");
}

/**
 * Branch names any remote has, with the `refs/remotes/<remote>/` prefix off —
 * so `refs/remotes/origin/feat/x` reads as `feat/x`, comparable to the local
 * names {@link getGitBranches} returns.
 *
 * Listed once rather than probed per candidate: `uniqueBranchName` may test
 * twenty names, and this is one subprocess instead of twenty. `strip=3` drops
 * exactly `refs`, `remotes` and the remote name, leaving branch names that
 * contain slashes intact.
 *
 * The literal `HEAD` is dropped. `refs/remotes/origin/HEAD` is a symref naming
 * the remote's default branch, and `strip=3` prints the last segment of *its
 * own* refname — so what comes out is the string `HEAD`, not the branch it
 * points at. (Checked against real git: a repo whose `origin/HEAD` resolves to
 * `origin/main` lists `HEAD` and `main` as two separate lines.) It is a pseudo
 * entry, not a branch any remote has, and this function's contract is branch
 * names.
 *
 * Filtering it changes nothing a caller can observe today: every candidate that
 * reaches here is `<type>/<kebab>` or `chat/<stamp>-<hex>`, and none of those is
 * `HEAD` or lives under `HEAD/`. It is hygiene at the source rather than a live
 * guard — an earlier version of this comment claimed the filter stopped `main`
 * from looking permanently taken, which is not something `strip=3` can produce.
 */
function listRemoteBranchNames(repoDir: string): Set<string> {
  const names = new Set<string>();
  try {
    const output = git(repoDir, ["for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/"], { timeout: 5000 }).trim();
    for (const line of output.split("\n")) {
      const name = line.trim();
      if (name && name !== "HEAD") names.add(name);
    }
  } catch {
    // No remotes, or git could not answer. Uniqueness degrades to the local
    // checks, which is where it was before this existed.
  }
  return names;
}

/** {@link validateGitRef} asked as a question rather than as an assertion. */
function isValidGitRef(name: string): boolean {
  try {
    validateGitRef(name);
    return true;
  } catch {
    return false;
  }
}

/** `candidate` with a `-n` suffix, kept inside the length cap and git-legal, or null. */
function suffixedBranchName(candidate: string, n: number): string | null {
  const suffix = `-${n}`;
  const room = MAX_GENERATED_BRANCH_LENGTH - suffix.length;
  // Truncation can leave a trailing separator or dot, none of which git accepts
  // at the end of a ref.
  const base = (candidate.length > room ? candidate.slice(0, room) : candidate).replace(/[-/.]+$/, "");
  if (!base) return null;

  const name = `${base}${suffix}`;
  return isValidGitRef(name) ? name : null;
}

/**
 * Do two branch names fight over one slot in git's ref *directory tree*?
 *
 * Refs are files under `.git/refs/heads/`, so a branch name is a path and a
 * branch may not be a directory prefix of another in either direction. With
 * `feat/login` on disk, `refs/heads/feat/login` is a file and cannot also be
 * the directory `refs/heads/feat/login/` that `feat/login/redirect` needs:
 *
 *   fatal: cannot lock ref 'refs/heads/feat/login/redirect':
 *          'refs/heads/feat/login' exists; cannot create ...
 *
 * and symmetrically, `feat/api` cannot be created while `feat/api/v1` exists.
 * Verified against real git, both directions, for `worktree add -b` and
 * `checkout -b` alike — so both of Callboard's creation paths hit it.
 *
 * Equality is deliberately *not* included: the callers test that separately, on
 * sets, and folding it in here would hide an O(1) lookup inside an O(n) scan.
 */
function refPathConflict(name: string, other: string): boolean {
  return other.startsWith(`${name}/`) || name.startsWith(`${other}/`);
}

/** Rolls of one stamped shape before trying the next — enough for a hex collision. */
const MAX_FALLBACK_ROLLS = 2;

/**
 * A stamped fallback name this repository does not already hold.
 *
 * {@link fallbackBranchName} answers *name* collision, with 24 bits of
 * randomness, and answers nothing else — which is not the conflict that bites.
 * `chat/<stamp>-<hex>` lives under `refs/heads/chat/`, so in a repository that
 * has a branch called `chat`, `refs/heads/chat` is a file where that directory
 * has to go and **every** name of this shape is uncreatable. Re-rolling the hex
 * cannot help, and the fallback is the last resort of a request that asked for
 * isolation: unrouted, one ordinary branch name turned every auto-named
 * worktree chat in the repository into a failure. (Verified against real git.)
 *
 * So the *shape* changes rather than the digits. `chat-<stamp>-<hex>` has no
 * path component to be blocked by: it cannot conflict with `chat`, with
 * anything under `chat/`, or with anything the derived worktree directory of a
 * `chat/…` name would occupy. Each shape is rolled twice first, because that is
 * what a genuine hex collision needs and it costs two set lookups.
 *
 * Bounded at every level, deliberately. A fallback that cannot be placed is
 * still handed back: the caller has to be given a name, git's own refusal
 * reaches the client as a 500 carrying its message (`POST /chats/new/message`),
 * and a request that hangs while this spins is strictly worse than one that is
 * answered badly.
 */
function unusedFallbackName(taken: (name: string) => boolean): string {
  for (const prefix of ["chat/", "chat-"]) {
    for (let roll = 0; roll < MAX_FALLBACK_ROLLS; roll++) {
      const name = stampedBranchName(prefix);
      if (!taken(name)) return name;
    }
  }

  // Nothing structural blocks the flat shape, so reaching here means the names
  // themselves are held. Suffix it like any other candidate.
  const flat = stampedBranchName("chat-");
  for (let n = 2; n <= MAX_UNIQUE_BRANCH_ATTEMPTS; n++) {
    const suffixed = suffixedBranchName(flat, n);
    if (suffixed && !taken(suffixed)) return suffixed;
  }
  return flat;
}

/**
 * Make a branch name we invented unique, so two chats never silently share one
 * branch and one worktree.
 *
 * Only for **generated** names. `ensureWorktreeDetailed` deliberately reuses an
 * existing directory or an already-checked-out branch, which is right for a
 * name the user typed — asking for `feat/x` twice should land you in the same
 * place — and wrong for one we made up from a prompt, where the collision is an
 * accident of two chats describing similar work.
 *
 * A candidate is taken if git knows the branch locally, if a remote has it, if
 * any worktree has it checked out, if it {@link refPathConflict}s with any of
 * those names, or if the directory {@link worktreePathForBranch} derives for it
 * already exists. Each catches something the others do not: the path is the
 * only one that sees `feat/a-b` against `feat/a/b`, two distinct branches that
 * want one directory; the ref-tree check is the only one that sees `feat/login`
 * against `feat/login/redirect`, which git refuses outright; and the remotes are
 * the only one that sees a name that exists solely as `origin/feat/x` —
 * `git worktree add -b feat/x` succeeds there, minting a local branch unrelated
 * to the remote one, and the collision does not surface until a push, with the
 * work already done.
 *
 * The remote check is deliberately *not* applied to names the user typed. A
 * typed name matching a remote branch is a choice they are entitled to make;
 * silently suffixing it would be worse than today's behaviour.
 */
export function uniqueBranchName(repoDir: string, candidate: string): string {
  const branches = new Set(getGitBranches(repoDir));
  const remotes = listRemoteBranchNames(repoDir);
  const checkedOut = new Set(getGitWorktrees(repoDir).flatMap((wt) => (wt.branch ? [wt.branch] : [])));
  // Local and remote both: the ref tree under `refs/heads/` is what creation
  // locks against, and a name that only a remote has today is a name someone is
  // going to fetch into `refs/heads/` tomorrow.
  const refNames = [...branches, ...remotes];
  const taken = (name: string): boolean =>
    branches.has(name) ||
    remotes.has(name) ||
    checkedOut.has(name) ||
    refNames.some((other) => refPathConflict(name, other)) ||
    existsSync(worktreePathForBranch(repoDir, name));

  // A name git would refuse can't be made unique, only replaced. Reachable:
  // `generateBranchName` scrubs unsafe characters *after* its structure check,
  // so a description of nothing but punctuation leaves `feat/`.
  if (!isValidGitRef(candidate)) return unusedFallbackName(taken);

  if (!taken(candidate)) return candidate;

  for (let n = 2; n <= MAX_UNIQUE_BRANCH_ATTEMPTS; n++) {
    const suffixed = suffixedBranchName(candidate, n);
    if (suffixed && !taken(suffixed)) return suffixed;
  }

  // Twenty variants of one name all taken means the name is not the problem.
  //
  // The suffix goes on the *last* segment, so it can only move a candidate out
  // of a conflict it owns the tail of. `feat/api` against an existing
  // `feat/api/v1` resolves to `feat/api-2`; `feat/login/redirect` against an
  // existing `feat/login` cannot resolve at all, because every `-n` variant is
  // still underneath `feat/login/`. That case walks the loop and lands here,
  // which is the correct answer rather than a missed one: no name derived from
  // this candidate is creatable, so the candidate has to be abandoned.
  //
  // The stamped fallback is a different name, not another variant of this one,
  // so it does not re-enter this loop — but it goes through the same occupancy
  // tests, which is a question its randomness cannot answer. See
  // {@link unusedFallbackName}.
  return unusedFallbackName(taken);
}

export interface EnsuredWorktree {
  /** The absolute path to the worktree directory. */
  path: string;
  /**
   * True only when this call ran `git worktree add`. False when an existing
   * directory or an existing checkout of the branch was reused — we can't
   * claim ownership of something we merely found.
   */
  created: boolean;
  /**
   * True only when this call created the branch (`git worktree add -b`).
   *
   * `createBranch` is what the *caller asked for*; this is what happened. They
   * part company when the branch already exists and is checked out nowhere: we
   * check it out rather than failing, so nothing was branched off anything and
   * a record saying "branch-off from `main`" would be inventing a base.
   */
  branchCreated: boolean;
  /**
   * True when `path` is a **main checkout**, not a worktree of one.
   *
   * Asking for a worktree of a branch that is already checked out in the main
   * repo hands back the main repo itself (see below) — no worktree was made and
   * nothing is isolated. A caller that records provenance must not describe
   * that directory as a worktree: it is the main checkout, and it is never
   * Callboard's to remove.
   */
  isMainCheckout: boolean;
}

/**
 * Create or reuse a git worktree as a sibling directory of the repo.
 * Worktree path: [repo-parent]/[repo-name].[sanitized-branch]
 *
 * If the worktree already exists at the expected path, returns the path without
 * creating. Reports whether the worktree was created here or reused, which
 * callers that persist worktree provenance need.
 *
 * @param repoDir - The original repository directory
 * @param branch - Branch name to checkout in the worktree
 * @param createBranch - If true and branch doesn't exist, create it from baseBranch
 * @param baseBranch - Base branch for new branch creation
 */
export async function ensureWorktreeDetailed(
  repoDir: string,
  branch: string,
  createBranch: boolean,
  baseBranch?: string,
  opts: { signal?: AbortSignal } = {},
): Promise<EnsuredWorktree> {
  validateGitRef(branch);
  if (baseBranch) validateGitRef(baseBranch);

  const worktreePath = worktreePathForBranch(repoDir, branch);

  // One attempt per directory at a time. The look-before-you-leap below was
  // atomic while the add was synchronous; now that the checkout yields, a
  // second request for the same branch would otherwise either reuse a
  // directory that is still half checked out, or fail on "already exists" and
  // tear down the first request's worktree under it. Waiting it out sends the
  // second through the reuse rungs once the first is done — or, if the first
  // was cancelled or failed, lets it try again from a clean slate.
  for (let inFlight = worktreesInFlight.get(worktreePath); inFlight; inFlight = worktreesInFlight.get(worktreePath)) {
    await settledOrAborted(inFlight, opts.signal);
  }
  // No await between the wait ending and the registration: the attempt runs
  // synchronously up to its checkout, and is in the map before anything else
  // can run.
  const attempt = ensureWorktreeAt(repoDir, worktreePath, branch, createBranch, baseBranch, opts.signal);
  worktreesInFlight.set(worktreePath, attempt);
  try {
    return await attempt;
  } finally {
    if (worktreesInFlight.get(worktreePath) === attempt) worktreesInFlight.delete(worktreePath);
  }
}

/** Worktree creations under way in this process, by the directory each will occupy. */
const worktreesInFlight = new Map<string, Promise<EnsuredWorktree>>();

/** Resolve once `pending` settles either way; reject with an `AbortError` if `signal` fires first. */
function settledOrAborted(pending: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  const settled = pending.then(
    () => {},
    () => {},
  );
  if (!signal) return settled;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolvePromise, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    void settled.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    });
  });
}

/** {@link ensureWorktreeDetailed}'s body, run with no other attempt on `worktreePath` in flight. */
async function ensureWorktreeAt(
  repoDir: string,
  worktreePath: string,
  branch: string,
  createBranch: boolean,
  baseBranch: string | undefined,
  signal: AbortSignal | undefined,
): Promise<EnsuredWorktree> {
  // If worktree directory already exists, reuse it
  if (existsSync(worktreePath)) {
    // The derived path is a sibling named after the branch, so it being a main
    // checkout takes a deliberately odd layout (a repo at `<x>.<branch>` next
    // to a worktree at `<x>`) — but it costs one lstat to answer rather than
    // assume. `.git` a directory is a main checkout; a *file* is a linked
    // worktree — the same test workspace-adoption.ts refuses "main-checkout" on.
    return { path: worktreePath, created: false, branchCreated: false, isMainCheckout: hasGitDirectory(worktreePath) };
  }

  // If the branch is already checked out in another worktree (including the
  // main one), return that worktree's path instead of failing with
  // "fatal: '<branch>' is already checked out at '...'"
  const worktrees = getGitWorktrees(repoDir);
  const existing = worktrees.find((wt) => wt.branch === branch);
  if (existing) {
    // "including the main one" is the case that produced self-misdescribing
    // workspace records: git's own listing says whether this is the main
    // checkout, so the caller never has to infer it from the path.
    return { path: existing.path, created: false, branchCreated: false, isMainCheckout: existing.isMainWorktree };
  }

  // `createBranch` is the caller's intent, not a fact about the repository. A
  // branch that exists but is checked out nowhere reaches here with neither
  // reuse path above having fired, and `-b` on it is a hard failure:
  //   fatal: a branch named 'feat/exists' already exists
  // Checking it out into the new worktree is what the caller wanted anyway.
  const branchCreated = createBranch && !localBranchExists(repoDir, branch);

  // Create the worktree. Async, with its own budget: this is a full checkout,
  // which on a large repository runs far past git's default 10s, and run
  // synchronously it froze the daemon for every second of it.
  const args = branchCreated
    ? // Create a new branch and worktree in one command
      ["worktree", "add", "-b", branch, worktreePath, baseBranch || "HEAD"]
    : // Use an existing branch
      ["worktree", "add", worktreePath, branch];
  try {
    await gitCancellable(repoDir, args, { timeout: WORKTREE_CREATE_TIMEOUT_MS, signal });
  } catch (err) {
    // A checkout we killed leaves a half-populated directory registered as a
    // *locked* worktree ("initializing"), which git will not unregister
    // while locked — and with `-b`, a branch nobody asked to keep. Both are this
    // call's: the directory did not exist and the branch was absent when it
    // started, so removing them takes nothing that was there before.
    //
    // Only then. A git that exited on its own has cleaned up after itself, and
    // what it refused — a directory that appeared, a branch someone else just
    // made — is exactly what is not ours to remove.
    if (killedByUs(err)) await discardCreatedWorktree(repoDir, worktreePath, branchCreated ? branch : undefined);
    throw err;
  }

  // We just ran `git worktree add`, so this is a linked worktree by construction.
  return { path: worktreePath, created: true, branchCreated, isMainCheckout: false };
}

/**
 * Undo a `git worktree add` this process made: the directory, its
 * registration, and — when `branch` is given — the branch it created.
 *
 * For a worktree that was cancelled mid-checkout, or that finished just as the
 * request it was for went away. Only ever pass what the caller itself created
 * ({@link EnsuredWorktree.created} / `branchCreated`); this is a `branch -D`,
 * and a reused directory or branch is someone else's work.
 *
 * Nothing is deleted. The directory is moved into the trash (as an archive
 * does, swept after the retention window), and its admin dir moved in with it
 * by {@link detachMissingWorktree}. No `git worktree remove`: git would re-find
 * the entry by path under its own matching rules and could act on another
 * worktree's. When the trash is on another filesystem the directory and its
 * registration are left in place and a warning is logged.
 *
 * Never throws: it runs on failure paths whose own error is the one to report.
 */
export async function discardCreatedWorktree(repoDir: string, worktreePath: string, branch?: string): Promise<void> {
  try {
    const target = resolve(worktreePath);
    // Never move a directory holding (or inside) a protected entry, an app plugin or marketplace say.
    // Imported here: protected-paths reaches the services this module is below.
    const { protectedContainedRefusal } = await import("../services/protected-paths.js");
    const refused = protectedContainedRefusal([target]);
    if (refused) {
      log.warn(`Not discarding ${target}: ${refused}`);
      return;
    }
    // Read while the `.git` file is still here (absent if git was killed before writing it).
    const adminDir = resolveWorktreeToMainRepo(target).adminDir;
    const manifest = { workspaceId: "", originalPath: target, repoPath: repoDir, ...(branch && { branch }) };
    let entry: string | undefined;
    if (lstatSync(target, { throwIfNoEntry: false })) {
      const moved = quarantineDirectory(target, { entryPrefix: "discarded-worktree", manifest });
      if (!moved.ok) {
        log.warn(`Could not move discarded worktree ${target} into the trash (${moved.code}): ${moved.error} — left in place`);
        return;
      }
      entry = moved.trashPath;
    }
    const detached = detachMissingWorktree(
      repoDir,
      target,
      () => join(entry ?? createTrashEntry({ entryPrefix: "discarded-worktree", manifest }), SAVED_GIT_ADMIN_DIR),
      {
        ...(adminDir && { expectedAdminDir: adminDir }),
      },
    );
    if (!detached.ok) log.warn(`Could not unregister discarded worktree ${target}: ${detached.error}`);
  } catch (err: any) {
    log.warn(`Discarding worktree ${worktreePath} failed: ${err?.message ?? err}`);
  }
  if (branch) {
    await gitAsync(repoDir, ["branch", "-D", branch], { timeout: 5000 }).catch(() => {});
  }
}

/** Does `refs/heads/<branch>` exist in this repository? */
function localBranchExists(repoDir: string, branch: string): boolean {
  try {
    git(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Does `path` hold a `.git` **directory** — i.e. is it a main checkout rather
 * than a linked worktree, whose `.git` is a file? Pure filesystem, no `git`.
 */
function hasGitDirectory(path: string): boolean {
  try {
    return lstatSync(join(path, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Switch to a branch in the given directory (non-worktree mode).
 * If createNew is true, creates the branch from baseBranch — unless it already
 * exists, in which case it is checked out as-is.
 *
 * Before checking out, inspects the worktree list. If the target branch is
 * already checked out in a different worktree, returns that worktree's path
 * instead of attempting (and failing) the checkout.
 *
 * @returns The worktree path if the branch lives in a different worktree, or
 *          `null` if the checkout happened in-place in `directory`.
 */
export function switchBranch(directory: string, branch: string, createNew: boolean, baseBranch?: string): string | null {
  validateGitRef(branch);
  if (baseBranch) validateGitRef(baseBranch);

  // Check if the branch is already checked out in a worktree elsewhere
  const worktrees = getGitWorktrees(directory);
  const existing = worktrees.find((wt) => wt.branch === branch && wt.path !== directory);
  if (existing) {
    return existing.path;
  }

  // `createNew` is the caller's intent, not a fact about the repository — the
  // in-place twin of the `-b` failure `ensureWorktreeDetailed` guards against.
  // The lookup above only catches a branch checked out *somewhere*; one that
  // exists and lives nowhere falls through to here, and `-b` on it is fatal:
  //   fatal: a branch named 'feat/exists' already exists
  // Checking it out is what the caller wanted; only `-b` was wrong. `baseBranch`
  // is dropped with it, because a branch that already exists is not being
  // branched off anything.
  if (createNew && !localBranchExists(directory, branch)) {
    const base = baseBranch || "HEAD";
    git(directory, ["checkout", "-b", branch, base], { timeout: 5000 });
  } else {
    git(directory, ["checkout", branch], { timeout: 5000 });
  }
  return null;
}

/**
 * Check whether the working directory has any uncommitted changes.
 * Uses `git status --porcelain` which is fast and catches:
 *   - staged changes
 *   - unstaged modifications
 *   - untracked files
 *
 * Returns true if there are ANY changes; false if the working tree is clean.
 */
export function hasUncommittedChanges(directory: string): boolean {
  if (!directory || !existsSync(directory)) {
    return false;
  }

  try {
    const output = git(directory, ["status", "--porcelain"], { timeout: 5000 });
    return output.trim().length > 0;
  } catch (err) {
    // A repository git cannot be run in safely is not "clean": the caller is
    // about to check out over it, and must hear the refusal instead.
    if (isUnsafeRepoConfigError(err)) throw err;
    return false; // If git status fails, don't block the user
  }
}

// ── Worktree removal ─────────────────────────────────────────────────
//
// Everything below decides whether a directory is destroyed, so it inverts the
// convention the rest of this file uses: a git command that fails is reported
// as an error and read as "not clean", never swallowed into a permissive
// default. `hasUncommittedChanges` above returns false when git fails because
// it only gates a branch switch; here that would mean deleting work.

/**
 * The verdict {@link checkWorktreeClean} returns.
 *
 * Defined in shared/types/workspace.ts as `WorkspaceCleanliness` and aliased
 * here: the API surface returns this shape verbatim (adoption discovery reports
 * it per candidate), and two hand-maintained copies of a safety-relevant type
 * are exactly the kind of thing that drifts. Fields: staged/unstaged
 * modifications, untracked files (ignored files are NOT counted — see below),
 * and commits reachable from HEAD and nowhere else.
 */
export type WorktreeCleanliness = WorkspaceCleanliness;

/**
 * Is this worktree safe to delete?
 *
 * Three independent refusals, any one of which keeps the directory:
 *
 * 1. **Uncommitted changes** and 2. **untracked files** — `git status
 *    --porcelain`, splitting `??` entries out from everything else so the
 *    caller can say which one it refused on.
 * 3. **Unpushed commits** — deliberately stricter than git's own check, which
 *    only looks at the working tree. A commit reachable from HEAD and from no
 *    other ref exists in exactly one place, and that is the case we must not
 *    destroy. Computed as `rev-list --count HEAD --not <every ref except the
 *    one HEAD is on>`: zero means every commit here is also reachable from a
 *    remote-tracking branch, another local branch or a tag. This covers the
 *    no-upstream case (a `worktree add -b` branch that was never pushed)
 *    without needing an upstream to be configured.
 *
 * The refs are fed through stdin rather than argv — a repository with
 * thousands of refs would otherwise risk E2BIG.
 *
 * **Ignored files are deliberately not counted here.** `--porcelain` does not
 * report them, and counting them would refuse essentially every worktree of a
 * JS project (measured: 44 of 44 on the author's machine). They do not need a
 * gate, because removal is a move into the trash rather than a delete and they
 * ride along intact — see utils/worktree-trash.ts. {@link listIgnoredEntries}
 * surfaces them for display, never for a decision.
 */
export function checkWorktreeClean(directory: string): WorktreeCleanliness {
  const failed = (error: string): WorktreeCleanliness => ({
    clean: false,
    uncommittedChanges: false,
    untrackedFiles: false,
    unpushedCommits: false,
    error,
  });

  if (!directory || !existsSync(directory)) {
    return failed(`Directory does not exist: ${directory}`);
  }

  let statusOut: string;
  try {
    statusOut = git(directory, ["status", "--porcelain"]);
  } catch (err: any) {
    return failed(`git status failed: ${err?.message ?? err}`);
  }
  const statusLines = statusOut.split("\n").filter((line) => line.trim().length > 0);
  const untrackedFiles = statusLines.some((line) => line.startsWith("??"));
  const uncommittedChanges = statusLines.some((line) => !line.startsWith("??"));

  let refs: string[];
  try {
    refs = git(directory, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"])
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (err: any) {
    return failed(`git for-each-ref failed: ${err?.message ?? err}`);
  }

  // The ref HEAD is on, so it can be excluded from the "somewhere else" set.
  // Fails on a detached HEAD, where there is no such ref and nothing to
  // exclude — the stricter reading, which is the right one here.
  let headRef = "";
  try {
    headRef = git(directory, ["symbolic-ref", "-q", "HEAD"]).trim();
  } catch {
    headRef = "";
  }

  const elsewhere = refs.filter((ref) => ref !== headRef);
  let unpushedCommits: boolean;
  try {
    const revs = ["HEAD", ...elsewhere.map((ref) => `^${ref}`)].join("\n") + "\n";
    const count = Number.parseInt(git(directory, ["rev-list", "--count", "--stdin"], { input: revs }).trim(), 10);
    if (!Number.isFinite(count)) return failed(`git rev-list returned an unparseable count`);
    unpushedCommits = count > 0;
  } catch (err: any) {
    return failed(`git rev-list failed: ${err?.message ?? err}`);
  }

  return {
    clean: !uncommittedChanges && !untrackedFiles && !unpushedCommits,
    uncommittedChanges,
    untrackedFiles,
    unpushedCommits,
  };
}

/**
 * Ignored entries in a worktree, for display only.
 *
 * `--ignored=traditional` collapses whole ignored directories to a single
 * entry (`backend/node_modules/`), which is what makes this cheap enough to
 * call at all — `--ignored=matching` **expands**, one line per file, and a
 * `node_modules` would produce tens of thousands. The collapsed form is also
 * the more legible summary of "what would move to the trash".
 *
 * NEVER a gate. Ignored files are why removal is a move rather than a delete
 * (utils/worktree-trash.ts); a policy that refused on them was measured to
 * refuse 44 worktrees out of 44. This exists so a caller can *see* what travels
 * with the directory, not so anything can decide on it.
 */
export interface IgnoredEntries {
  /** Collapsed paths, relative to the worktree. Capped — see `truncated`. */
  entries: string[];
  /** True when there were more than {@link IGNORED_ENTRY_LIMIT}. */
  truncated: boolean;
  /** Set when git failed. Informational output, so this is never fatal. */
  error?: string;
}

const IGNORED_ENTRY_LIMIT = 100;

export function listIgnoredEntries(directory: string): IgnoredEntries {
  if (!directory || !existsSync(directory)) {
    return { entries: [], truncated: false, error: `Directory does not exist: ${directory}` };
  }
  try {
    const out = git(directory, ["status", "--porcelain", "-z", "--ignored=traditional"]);
    const all = parsePorcelainZ(out)
      .filter((entry) => entry.xy === "!!")
      .map((entry) => entry.path);
    return { entries: all.slice(0, IGNORED_ENTRY_LIMIT), truncated: all.length > IGNORED_ENTRY_LIMIT };
  } catch (err: any) {
    return { entries: [], truncated: false, error: `git status --ignored failed: ${err?.message ?? err}` };
  }
}

/**
 * Does this worktree involve submodules?
 *
 * Two independent signals, either of which is enough:
 *
 *  - `.gitmodules` in the working tree — the repository declares submodules,
 *    whether or not this worktree has initialised them;
 *  - `modules/` inside the worktree's git admin dir — where git puts the
 *    **object database** of every submodule initialised *in this worktree*.
 *
 * The second is the one that matters, and it is why quarantining a worktree
 * with submodules is unsafe even though `mv` itself is indifferent to them:
 * unregistering the worktree after the move deletes its admin dir, and with
 * it those object databases. Measured — a commit made inside a worktree's submodule lives
 * *only* in `<mainRepo>/.git/worktrees/<slug>/modules/<path>`; after the
 * quarantine + unregistration the submodule's working files survive in the trash but its
 * history is unreachable. (`git worktree remove` refuses on submodules outright
 * for the same family of reasons: "fatal: working trees containing submodules
 * cannot be moved or removed".)
 */
export function worktreeContainsSubmodules(worktreePath: string, adminDir?: string): boolean {
  if (existsSync(join(worktreePath, ".gitmodules"))) return true;
  if (adminDir && existsSync(join(adminDir, "modules"))) return true;
  return false;
}

export type DetachWorktreeResult = { ok: true; detached: false } | { ok: true; detached: true; savedAdminDir: string } | { ok: false; error: string };

/**
 * Unregister **one** worktree whose directory is gone — and nothing else — by
 * moving its admin dir (`<common dir>/worktrees/<id>`) to `destination`.
 *
 * Run after a worktree has been moved into the trash. `destination` is inside
 * that trash entry, so the admin dir travels with the checkout: its reflogs,
 * `refs/worktree/*`, a submodule's object database and our identity token are
 * kept for as long as the files are. The branch survives.
 *
 * **No git command removes or prunes here.** `git worktree prune` is
 * repository-wide: it unregisters every worktree whose directory is absent at
 * that moment (an unmounted volume, a rename in progress) and deletes its
 * admin dir. `git worktree remove <path>` re-finds the entry by path under
 * git's own rules — unique-suffix match, `..` taken after symlinks, case
 * folding under `core.ignorecase` (which the repository's own config sets),
 * first match in directory order — so it can act on a different entry than
 * the one checked, deleting a sibling checkout or emptying a symlinked entry's
 * target. So git chooses nothing: the entry is identified here and moved with
 * one `rename(2)`, which follows no symlink in its last component and touches
 * no checkout.
 *
 * Refused unless:
 *
 *  - nothing is at `worktreePath`;
 *  - `<common dir>/worktrees` is a real directory (opened `O_DIRECTORY |
 *    O_NOFOLLOW`; on Linux the rename goes through that handle, elsewhere the
 *    handle's identity is re-checked against the path first);
 *  - exactly one entry claims `worktreePath`, and it is a real directory —
 *    re-checked with `lstat` immediately before the rename — with a regular
 *    `gitdir` file;
 *  - when `expectedAdminDir` is given (read from the worktree's `.git` file
 *    before it moved), that entry is it;
 *  - nothing is at `destination`.
 *
 * Afterwards `git worktree list` must no longer list `worktreePath` and must
 * list every other worktree exactly as before, or the result is a failure
 * (the admin dir stays at `destination`, which the error names).
 * `detached: false` means no entry claimed the path: nothing was registered.
 *
 * Known limit: on platforms without `/proc/self/fd`, the entry is renamed by
 * path after its parent's identity is re-checked, so a swap inside that window
 * is not covered.
 */
export function detachMissingWorktree(
  mainRepoPath: string,
  worktreePath: string,
  destination: string | (() => string),
  opts: { expectedAdminDir?: string } = {},
): DetachWorktreeResult {
  const fail = (error: string): DetachWorktreeResult => ({ ok: false, error });
  const target = resolve(worktreePath);
  if (lstatOrNull(target)) return fail(`${target} still exists; refusing to unregister a worktree that is still on disk`);

  const commonDir = gitCommonDir(mainRepoPath);
  if (!commonDir) return fail(`Could not resolve the git common dir of ${mainRepoPath}`);
  let worktreesDir: string;
  try {
    worktreesDir = join(realpathSync(commonDir), "worktrees");
  } catch (err: any) {
    return fail(`Could not resolve ${commonDir}: ${err?.message ?? err}`);
  }
  const worktreesStat = lstatOrNull(worktreesDir);
  if (!worktreesStat) return { ok: true, detached: false };
  if (!worktreesStat.isDirectory()) return fail(`${worktreesDir} is not a plain directory`);

  const wanted = canonicalPath(target);
  const claims: string[] = [];
  let names: string[];
  try {
    names = readdirSync(worktreesDir);
  } catch (err: any) {
    return fail(`Could not list ${worktreesDir}: ${err?.message ?? err}`);
  }
  for (const name of names) {
    // Read through a symlinked entry on purpose: one that claims this path
    // must be seen in order to be refused.
    const gitdir = readGitdirFile(join(worktreesDir, name));
    if (gitdir && canonicalPath(gitdir.worktree) === wanted) claims.push(name);
  }

  if (claims.length === 0) return { ok: true, detached: false };
  if (claims.length > 1) return fail(`${claims.length} worktree admin entries claim ${target} (${claims.join(", ")}); refusing to pick one`);

  const name = claims[0];
  const adminDir = join(worktreesDir, name);
  const adminStat = lstatOrNull(adminDir);
  if (!adminStat?.isDirectory()) return fail(`The admin entry ${adminDir} for ${target} is not a plain directory`);
  if (!lstatOrNull(join(adminDir, "gitdir"))?.isFile()) return fail(`${join(adminDir, "gitdir")} is not a regular file`);
  if (opts.expectedAdminDir !== undefined && canonicalPath(opts.expectedAdminDir) !== adminDir) {
    return fail(`The admin entry claiming ${target} is ${adminDir}, not ${opts.expectedAdminDir} as its .git file said`);
  }

  let before: string[];
  try {
    before = worktreeListing(mainRepoPath);
  } catch (err: any) {
    return fail(`git worktree list failed before unregistering ${target}: ${gitErrorText(err)}`);
  }

  let dest: string;
  try {
    dest = typeof destination === "function" ? destination() : destination;
  } catch (err: any) {
    return fail(`No place to keep ${adminDir}: ${err?.message ?? err}`);
  }
  const destParent = lstatOrNull(dirname(dest));
  if (!destParent?.isDirectory()) return fail(`${dirname(dest)} is not a plain directory`);
  if (lstatOrNull(dest)) return fail(`${dest} already exists`);

  let fd: number;
  try {
    fd = openSync(worktreesDir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (err: any) {
    return fail(`Could not open ${worktreesDir}: ${err?.message ?? err}`);
  }
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== worktreesStat.dev || opened.ino !== worktreesStat.ino) return fail(`${worktreesDir} changed while it was being checked`);
    const viaHandle = process.platform === "linux" && existsSync(`/proc/self/fd/${fd}`);
    const base = viaHandle ? `/proc/self/fd/${fd}` : worktreesDir;
    if (!viaHandle) {
      const again = lstatOrNull(worktreesDir);
      if (!again?.isDirectory() || again.dev !== opened.dev || again.ino !== opened.ino) return fail(`${worktreesDir} changed while it was being checked`);
    }
    const source = join(base, name);
    const now = lstatOrNull(source);
    if (!now?.isDirectory() || now.dev !== adminStat.dev || now.ino !== adminStat.ino) {
      return fail(`The admin entry ${adminDir} changed while it was being checked`);
    }
    try {
      renameSync(source, dest);
    } catch (err: any) {
      return fail(`Could not move ${adminDir} to ${dest}: ${err?.message ?? err}`);
    }
  } finally {
    closeSync(fd);
  }

  // Did exactly this one registration go, and nothing else move?
  let after: string[];
  try {
    after = worktreeListing(mainRepoPath);
  } catch (err: any) {
    return fail(`Moved ${adminDir} to ${dest}, but git worktree list failed afterwards: ${gitErrorText(err)}`);
  }
  const others = before.filter((block) => canonicalPath(listingPath(block)) !== wanted);
  const stillListed = after.some((block) => canonicalPath(listingPath(block)) === wanted);
  if (stillListed || after.length !== others.length || after.some((block, i) => block !== others[i])) {
    return fail(
      `Moved ${adminDir} to ${dest}, but git's worktree list afterwards is not the one before minus ${target}` +
        (stillListed ? ` (${target} is still listed)` : ""),
    );
  }
  return { ok: true, detached: true, savedAdminDir: dest };
}

/** The common dir git uses for `dir` — the main repository's `.git`, wherever it really lives (a separate git dir included). */
function gitCommonDir(dir: string): string | null {
  if (!dir || !existsSync(dir)) return null;
  for (const extra of [["--path-format=absolute"], []]) {
    try {
      const out = git(dir, ["rev-parse", ...extra, "--git-common-dir"], { timeout: 5000 }).trim();
      if (out) return resolve(dir, out);
    } catch {
      // older git without --path-format: retry without it
    }
  }
  return null;
}

/** `gitdir` of an admin entry, and the worktree path it names; null when absent or empty. */
function readGitdirFile(entry: string): { worktree: string } | null {
  let raw: string;
  try {
    raw = readFileSync(join(entry, "gitdir"), "utf8").trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  // Relative under `worktree.useRelativePaths`: relative to the admin dir.
  const gitdir = resolve(entry, raw);
  return { worktree: basename(gitdir) === ".git" ? dirname(gitdir) : gitdir };
}

/** `git worktree list --porcelain`, one block per worktree, in git's order. */
function worktreeListing(mainRepoPath: string): string[] {
  return git(mainRepoPath, ["worktree", "list", "--porcelain"], { timeout: 10000 })
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean);
}

function listingPath(block: string): string {
  const first = block.split("\n", 1)[0];
  return first.startsWith("worktree ") ? first.slice("worktree ".length) : first;
}

function gitErrorText(err: any): string {
  const stderr = typeof err?.stderr === "string" ? err.stderr : (err?.stderr?.toString?.() ?? "");
  return (stderr || err?.message || String(err)).trim();
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * `path` with its longest existing ancestor replaced by that ancestor's real
 * path — git's own reading of a path whose tail may not exist
 * (`strbuf_realpath(…, die_on_error = 0)`).
 */
function canonicalPath(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.push(basename(head));
      head = parent;
    }
  }
}

/**
 * The commit a revision names, or undefined when it names nothing.
 *
 * Used by quarantine and restore to talk about **commits** rather than branch
 * names. A branch name is a moving target: a branch deleted while its directory
 * sat in the trash makes `git worktree add <path> <branch>` fall back to DWIM
 * against a remote, which silently checks out a different commit and reports
 * success. Recording the SHA and resolving it back is what makes a restore
 * verifiable rather than merely plausible.
 *
 * Pass a fully qualified ref (`refs/heads/x`) when the answer must not DWIM —
 * `rev-parse --verify refs/heads/x` fails when the *local* branch is gone,
 * which is exactly the case that needs catching.
 */
export function resolveCommit(directory: string, rev: string): string | undefined {
  if (!existsSync(directory)) return undefined;
  try {
    const out = git(directory, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    const sha = out.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Is `worktreePath` still registered as a worktree of `mainRepoPath`?
 *
 * Asks git rather than the filesystem, because the question after a failed
 * removal is precisely whether git's bookkeeping and the directory still agree.
 */
export function isRegisteredWorktree(mainRepoPath: string, worktreePath: string): boolean {
  const target = resolve(worktreePath);
  return getGitWorktrees(mainRepoPath).some((wt) => resolve(wt.path) === target);
}

// ── Branch resolution ────────────────────────────────────────────────

export interface ResolveBranchOptions {
  /** Absolute path to the working directory / repo root */
  folder: string;
  /** Branch to switch to (or base for newBranch) */
  baseBranch?: string;
  /** New branch name to create (from baseBranch or current HEAD) */
  newBranch?: string;
  /** Create a git worktree instead of switching branches in-place */
  useWorktree?: boolean;
  /** Skip uncommitted-changes guard (default: false) */
  forceBranchChange?: boolean;
  /**
   * Abandons a worktree checkout in progress: the git process is killed and
   * whatever this call had made of the worktree is removed. Rejects with an
   * `AbortError` (see {@link isAbortError}). Only the worktree path listens —
   * an in-place switch is a quick `git checkout` with nothing worth undoing.
   */
  signal?: AbortSignal;
}

/**
 * What a `useWorktree` resolution actually did — the *intent* behind the
 * worktree, which git itself can't tell us afterwards. Reported so the caller
 * can persist it as a Workspace (plans/workspace-object.md); resolveBranch
 * stays a pure git util and writes nothing itself.
 *
 * Only populated for the worktree branch of resolveBranch. A plain branch
 * switch that happens to land in an existing worktree (switchBranch's
 * already-checked-out-elsewhere path) is not a worktree Callboard was asked
 * to make, and is deliberately not reported here.
 */
export interface ResolvedWorktree {
  /**
   * The repository the worktree belongs to — git's **common dir** working root
   * ({@link resolveRepoCommonRoot}), NOT resolveBranch's input folder.
   *
   * They differ whenever a chat is started with `useWorktree` from inside a
   * worktree, which is routine. Git registers every worktree against the common
   * dir, so a worktree asked for from `repo.feat-a` belongs to `repo` — and a
   * record naming `repo.feat-a` describes a repository git never registered it
   * under. Phase 2's `not-a-worktree-on-disk` gate then refuses it forever and
   * the directory can only be removed by hand.
   *
   * Falls back to the input folder only when git cannot answer at all, which is
   * the pre-existing behaviour and no worse than it.
   */
  repoPath: string;
  /** True only when this call ran `git worktree add`. */
  created: boolean;
  /**
   * True when the resolution landed on the **main checkout** instead of a
   * worktree — the branch was already checked out there, so
   * {@link ensureWorktreeDetailed} handed that directory back and made nothing.
   *
   * The worktree was *asked for*; it does not exist. A record written from this
   * resolution must say `isolation: "local"`, because there is no isolation:
   * `cwd` is the repository itself. Writing "worktree" here is what produced
   * records claiming the main repo was a worktree of itself.
   */
  isMainCheckout: boolean;
  /** "branch-off" when a new branch was created for it, else "checkout-branch". */
  mode: "branch-off" | "checkout-branch";
  branch: string;
  /** Base the new branch came from ("branch-off" only; absent means HEAD). */
  baseBranch?: string;
}

export type ResolveBranchResult =
  | { ok: true; folder: string; worktree?: ResolvedWorktree }
  | { ok: false; error: "uncommitted_changes"; message: string; currentBranch: string; targetBranch: string }
  /**
   * A worktree was asked for in a directory git does not manage.
   *
   * Distinct from `uncommitted_changes` because nothing about it is
   * recoverable: there is no force flag, no branch to switch, and the caller's
   * request cannot be honoured in any form. Distinct from `{ok: true}` because
   * a success carrying the folder unchanged is indistinguishable from "no
   * worktree was asked for", which is how an `useWorktree: true` from
   * `start_chat_session` used to come back as a chatId with no isolation and
   * nothing saying so.
   */
  | { ok: false; error: "not_a_git_repo"; message: string; folder: string }
  /**
   * A worktree was asked for with nothing saying what should be in it.
   *
   * The twin of `not_a_git_repo`, reached by the identical argument. Every rung
   * below is gated on `newBranch || baseBranch`, so `useWorktree` alone fell
   * straight through to `{ok: true, folder}` — the caller's own checkout, no
   * worktree, and the same silence: a success carrying the folder unchanged is
   * indistinguishable from "no worktree was asked for".
   *
   * `start_chat_session` is the only door. Its three branch fields are each
   * independently optional, so `useWorktree: true` on its own is a call shape
   * the schema accepts. No bundle of the UI can produce it, new or old:
   * `BranchSelector` has always set `config.baseBranch` from its base picker,
   * which seeds from `currentBranch` and is empty only on a detached HEAD —
   * where `autoCreateBranch` rides along instead and the route mints a
   * `newBranch` from it before resolving.
   */
  | { ok: false; error: "no_branch_for_worktree"; message: string; folder: string }
  /**
   * The repository's own config could not be neutralised for a checkout — a
   * conditional include, or a git too old to override its filters — so
   * nothing was checked out. `message` says which, for people.
   */
  | { ok: false; error: "unsafe_repo_config"; message: string; folder: string };

/**
 * Resolve a branch configuration to an effective working directory.
 *
 * Handles worktree creation, new-branch creation, and branch switching
 * with a dirty-state guard. Returns the (possibly new) folder path on
 * success, or a structured error when uncommitted changes block an
 * in-place branch switch.
 *
 * Two resolutions bypass the dirty-state guard, for the same reason: neither
 * writes to `folder`. Worktrees are inherently isolated, and a target branch
 * that is already checked out in another worktree sends the chat there.
 */
export async function resolveBranch(opts: ResolveBranchOptions): Promise<ResolveBranchResult> {
  try {
    return await resolveBranchUnguarded(opts);
  } catch (err) {
    // Thrown before git ran (git-inert.ts), so there is nothing to undo.
    if (isUnsafeRepoConfigError(err)) return { ok: false, error: "unsafe_repo_config", message: err.message, folder: opts.folder };
    throw err;
  }
}

async function resolveBranchUnguarded(opts: ResolveBranchOptions): Promise<ResolveBranchResult> {
  const { folder, baseBranch, newBranch, useWorktree, forceBranchChange, signal } = opts;
  const targetBranch = newBranch || baseBranch;

  if (!targetBranch && !useWorktree) {
    return { ok: true, folder };
  }

  // A `branchConfig` now rides on nearly every new chat, including chats started
  // in a directory that is not a repository. There is no branch to switch and
  // no worktree to add there, so this is a no-op rather than a `git worktree
  // add` throwing a 500 out of the route. The UI's `is_git_repo` gate stays the
  // first line of defence; this is the second.
  //
  // The no-op stops at `useWorktree`, though. That flag is a request for
  // isolation, and there is no way to report "asked for, and refused" through
  // an `{ok: true}` carrying the folder unchanged — it reads identically to
  // "nothing was asked for". The HTTP route has the UI's gate in front of it,
  // but `start_chat_session` has no gate at all, so an agent passing
  // `useWorktree: true` on a plain directory got a chatId, no worktree, and no
  // signal. It threw before this PR; a refusal is what replaces the throw.
  if (!getGitInfo(folder).isGitRepo) {
    if (useWorktree) {
      return {
        ok: false,
        error: "not_a_git_repo",
        message: `Cannot create a worktree in "${folder}" because it is not a git repository.`,
        folder,
      };
    }
    return { ok: true, folder };
  }

  // Isolation asked for, with nothing to isolate. Refused for exactly the
  // reason the non-repository case above is: `useWorktree` is a request, the
  // rungs below all need a branch, and `{ok: true}` on the way past them is
  // the shape of silence this PR exists to remove.
  //
  // Deliberately *after* the repository check, so a plain directory is told
  // the more fundamental of the two things wrong with the request.
  if (!targetBranch) {
    return {
      ok: false,
      error: "no_branch_for_worktree",
      message: `Cannot create a worktree in "${folder}" without a branch: pass newBranch to make one, or baseBranch to check an existing one out.`,
      folder,
    };
  }

  // Dirty-state guard: block in-place branch switch if uncommitted changes exist.
  // Worktrees are inherently isolated, so they bypass this check.
  if (targetBranch && !useWorktree) {
    // Asked before the guard, because the guard asks about the wrong directory
    // otherwise. `switchBranch` looks for the target branch in another worktree
    // and returns *that* path when it finds one, never writing to `folder` at
    // all — so uncommitted changes here could refuse a chat that was never
    // going to disturb them. The branch picker states "This checkout is
    // untouched" for precisely this case, which makes the refusal a
    // contradiction as well as a nuisance.
    //
    // Deliberately the same expression `switchBranch` runs, `wt.path !== folder`
    // and all: two spellings of "is it somewhere else" that could disagree
    // would put the guard back out of step with the checkout it guards.
    const worktreeElsewhere = getGitWorktrees(folder).find((wt) => wt.branch === targetBranch && wt.path !== folder);

    // A detached HEAD has no current branch, and `getGitInfo.branch` says
    // `"main"` for one — its long-standing "empty means main" fallback, read
    // all over this repo and not this guard's to redefine. Taken at face value
    // it made the guard *inert* on the most common target there is: switching
    // to `main` from a detached checkout compared equal, the guard never fired,
    // and `git checkout main` ran over uncommitted work — carrying it onto a
    // branch nobody asked for and leaving the detached commit reachable only
    // from the reflog. Silently.
    //
    // Unknown, not "main", so the comparison below cannot accidentally match.
    const info = getGitInfo(folder);
    const currentBranch = info.isDetached ? undefined : info.branch;

    if (!worktreeElsewhere && targetBranch !== currentBranch && !forceBranchChange && hasUncommittedChanges(folder)) {
      const from = currentBranch ? `"${currentBranch}"` : info.isDetached ? "a detached HEAD" : "an unknown branch";
      return {
        ok: false,
        error: "uncommitted_changes",
        message: `Cannot switch from ${from} to "${targetBranch}" because there are uncommitted changes. Use a worktree to work in isolation instead.`,
        currentBranch: currentBranch || "unknown",
        targetBranch,
      };
    }
  }

  // Worktree path
  if (targetBranch && useWorktree) {
    const ensured = await ensureWorktreeDetailed(folder, targetBranch, !!newBranch, baseBranch, { signal });
    // Asked of the resulting directory, not of `folder`: it is the one whose
    // ownership the record is about, and after `git worktree add` it answers
    // with the same common dir `folder` would. Asking it directly also covers
    // the reuse paths above, where `ensureWorktreeDetailed` may hand back a
    // worktree of some *other* repository that happens to sit at the derived
    // path. `folder` remains the fallback when git cannot answer.
    const repoPath = resolveRepoCommonRoot(ensured.path) ?? resolveRepoCommonRoot(folder) ?? folder;
    return {
      ok: true,
      folder: ensured.path,
      worktree: {
        repoPath,
        created: ensured.created,
        isMainCheckout: ensured.isMainCheckout,
        // What happened, not what was asked for: `newBranch` on a branch that
        // already existed checks it out instead of branching, and a record
        // saying "branch-off from `main`" would invent a base git never used.
        mode: ensured.branchCreated ? "branch-off" : "checkout-branch",
        branch: targetBranch,
        ...(ensured.branchCreated && baseBranch && { baseBranch }),
      },
    };
  }

  // Create new branch in-place
  if (newBranch) {
    const worktreePath = switchBranch(folder, newBranch, true, baseBranch);
    return { ok: true, folder: worktreePath || folder };
  }

  // Switch to existing branch
  if (baseBranch) {
    const worktreePath = switchBranch(folder, baseBranch, false);
    return { ok: true, folder: worktreePath || folder };
  }

  return { ok: true, folder };
}

// --- Enhanced structured diff support ---

const LARGE_FILE_THRESHOLD = 10 * 1024; // 10 KB

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tiff", ".avif"]);

const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".avi", ".mkv", ".ogv"]);

function classifyFile(filename: string): DiffFileType {
  const ext = extname(filename).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  return "text";
}

/**
 * Validate a filename to prevent path traversal attacks.
 * Allows legitimate patterns like Next.js catch-all routes: [[...slug]], [...params]
 */
export function validateFilename(filename: string): void {
  if (!filename || filename.startsWith("/")) {
    throw new Error("Invalid filename");
  }
  // Check for ".." as a directory traversal path segment, not as a substring.
  // This allows valid filenames containing ".." within brackets (e.g. [[...category]])
  // while still blocking traversal attempts like "../../etc/passwd" or "foo/../bar".
  const segments = filename.split("/");
  if (segments.some((seg) => seg === ".." || seg === ".")) {
    throw new Error("Invalid filename");
  }
}

/**
 * Recursively list all files under a directory, returning paths relative to baseDir.
 * Sequential on purpose: the order is readdir order, depth-first, and the diff
 * view lists untracked files in exactly that order.
 */
async function listFilesRecursively(dirPath: string, baseDir: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        results.push(...(await listFilesRecursively(fullPath, baseDir)));
      } else if (entry.isFile()) {
        results.push(relative(baseDir, fullPath));
      }
    }
  } catch {
    // Skip directories we can't read
  }
  return results;
}

/**
 * Parse `git status --porcelain -z`. Without `-z`, git C-quotes any path with a
 * non-ASCII byte, a quote, a backslash or a control character
 * (`"\303\274n\303\257.txt"`), so a parser that only strips the surrounding
 * quotes hands back a name that does not exist on disk. With `-z` every path is
 * raw and NUL-terminated; the one wrinkle is that a rename or copy is followed
 * by its *source* path as a record of its own, which must be skipped.
 */
function parsePorcelainZ(output: string): Array<{ xy: string; path: string }> {
  const records = output.split("\0");
  const entries: Array<{ xy: string; path: string }> = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue; // the empty record after the final NUL
    const xy = record.slice(0, 2);
    entries.push({ xy, path: record.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return entries;
}

const C_QUOTE_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * Undo git's C-style path quoting: `"a/tab\there"` → `a/tab<TAB>here`. Octal
 * escapes are raw bytes of a UTF-8 name, so they are reassembled as bytes, not
 * as characters. An unquoted path is returned as is.
 */
function unquoteGitPath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path;
  const bytes: Buffer[] = [];
  for (const m of path.slice(1, -1).matchAll(/\\([0-7]{3}|[\s\S])|[^\\]+/g)) {
    const escape = m[1];
    if (escape === undefined) bytes.push(Buffer.from(m[0], "utf8"));
    else if (escape.length === 3) bytes.push(Buffer.from([parseInt(escape, 8)]));
    else bytes.push(Buffer.from([C_QUOTE_ESCAPES[escape] ?? escape.charCodeAt(0)]));
  }
  return Buffer.concat(bytes).toString("utf8");
}

/**
 * Prefix for `git diff` invocations: print non-ASCII names in diff headers as
 * themselves rather than as octal escapes. Names with quotes, backslashes or
 * control characters are still quoted, which {@link unquoteGitPath} undoes.
 */
const DIFF_QUOTE_PATH_OFF = ["-c", "core.quotePath=false"];

/**
 * Get list of untracked files using git status --porcelain -z.
 * When git reports an untracked directory (trailing slash), expands it
 * into all individual files within that directory.
 *
 * `--no-optional-locks`: plain `git status` opportunistically takes index.lock
 * to write back refreshed stat data. The diff view runs this while an agent
 * may be running `git add`/`commit` in the same checkout, and losing that race
 * fails the agent's command. Nothing here reads the refreshed index back.
 * This removes one of the view's two lock-takers, not both: the plain
 * `git diff` alongside it still refreshes the index, and that is deliberate —
 * without it, touched-but-unchanged files would be re-hashed on every poll.
 */
async function getUntrackedFiles(directory: string): Promise<string[]> {
  try {
    const output = await gitAsync(directory, ["--no-optional-locks", "status", "--porcelain", "-z"]);
    const entries = parsePorcelainZ(output)
      .filter((entry) => entry.xy === "??")
      .map((entry) => entry.path);

    const files: string[] = [];
    for (const entry of entries) {
      if (entry.endsWith("/")) {
        // It's a directory — expand into individual files
        const dirPath = join(directory, entry);
        files.push(...(await listFilesRecursively(dirPath, directory)));
      } else {
        files.push(entry);
      }
    }
    return files;
  } catch {
    return [];
  }
}

/**
 * Generate a unified diff for an untracked file.
 * Uses git diff --no-index which exits with code 1 when files differ.
 */
async function generateUntrackedFileDiff(directory: string, filename: string): Promise<string> {
  try {
    return await gitAsync(directory, [...DIFF_QUOTE_PATH_OFF, "diff", "--no-index", "--", "/dev/null", filename]);
  } catch (err: unknown) {
    // git diff --no-index exits with code 1 when there are differences (expected)
    const execError = err as { stdout?: string };
    if (execError.stdout) {
      return execError.stdout;
    }
    return "";
  }
}

/**
 * Split a combined diff string into per-file chunks.
 */
function parseDiffIntoFiles(rawDiff: string): Array<{ filename: string; diff: string; additions: number; deletions: number; isBinary: boolean }> {
  if (!rawDiff.trim()) return [];

  const files: Array<{ filename: string; diff: string; additions: number; deletions: number; isBinary: boolean }> = [];
  const parts = rawDiff.split(/(?=^diff --git )/m);

  for (const part of parts) {
    if (!part.trim()) continue;

    const filename = diffHeaderFilename(part);
    if (filename === undefined) continue;

    // Check for binary file
    if (part.includes("Binary files") && part.includes("differ")) {
      files.push({ filename, diff: part, additions: 0, deletions: 0, isBinary: true });
      continue;
    }

    files.push({ filename, diff: part, ...countDiffLines(part), isBinary: false });
  }

  return files;
}

/**
 * The post-image name from a `diff --git` header.
 *
 * Either side may be C-quoted ("b/tab\there") — see unquoteGitPath. Unquoted,
 * the header is ambiguous when the name itself contains ` b/`: for
 * `a/with b/odd.txt b/with b/odd.txt` a lazy split yields `odd.txt b/with b/odd.txt`.
 * Without a rename both halves are the same name, so a header of exactly the
 * shape `a/<n> b/<n>` is taken as that; only a rename falls through to the split.
 */
function diffHeaderFilename(part: string): string | undefined {
  const line = part.split("\n", 1)[0];
  const rest = line.slice("diff --git ".length);
  if (line.startsWith("diff --git a/") && (rest.length - 5) % 2 === 0) {
    const len = (rest.length - 5) / 2;
    const name = rest.slice(2, len + 2);
    if (rest.slice(len + 2, len + 5) === " b/" && rest.slice(len + 5) === name) return name;
  }
  const headerMatch = line.match(/^diff --git (?:"a\/(?:[^"\\]|\\.)*"|a\/.+?) ("b\/(?:[^"\\]|\\.)*"|b\/.+)/);
  return headerMatch ? unquoteGitPath(headerMatch[1]).slice("b/".length) : undefined;
}

/** Added/removed line counts of a unified diff — file headers (`+++`/`---`) excluded. */
function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { additions, deletions };
}

/**
 * Detect file status from diff content.
 */
function detectFileStatus(diffContent: string): "modified" | "added" | "deleted" | "renamed" {
  if (diffContent.includes("--- /dev/null")) return "added";
  if (diffContent.includes("+++ /dev/null")) return "deleted";
  if (diffContent.includes("rename from")) return "renamed";
  return "modified";
}

/**
 * How many per-file git diffs run at once. Measured, not guessed: `spawn()`
 * itself runs on the main thread, so more in flight means longer stalls for
 * every other request without a faster diff. With 200 untracked files, 2 kept
 * other requests under ~15 ms at about the old serial wall time; 8 let them
 * stall ~70 ms, 16 ~175 ms, for at most ~20% faster diffs.
 */
const UNTRACKED_DIFF_CONCURRENCY = 2;

/** `items.map(fn)` with at most `limit` calls in flight; results keep `items` order. */
async function mapInOrder<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** File size in bytes, or null when it cannot be stat'd (e.g. deleted). */
async function sizeOf(filePath: string): Promise<number | null> {
  try {
    return (await stat(filePath)).size;
  } catch {
    return null;
  }
}

/**
 * Get structured git diff with file metadata, untracked files, and large file gating.
 *
 * Async so a checkout with hundreds of untracked files — one `git diff
 * --no-index` each — no longer freezes the daemon for the whole request. The
 * three read-only listings run concurrently; per-file diffs run with bounded
 * concurrency. Output order is unchanged: staged then unstaged tracked files,
 * then untracked files in `git status` order.
 */
export async function getGitDiffStructured(directory: string): Promise<DiffFileEntry[]> {
  if (!directory || !existsSync(directory)) {
    return [];
  }

  let unstaged: string;
  let staged: string;
  let untrackedFiles: string[];
  try {
    // 1. Tracked file diffs (unstaged + staged) and the untracked listing.
    // getUntrackedFiles never rejects; a failed `git diff` (not a repo) means no diff at all.
    [unstaged, staged, untrackedFiles] = await Promise.all([
      gitAsync(directory, [...DIFF_QUOTE_PATH_OFF, "diff"]),
      gitAsync(directory, [...DIFF_QUOTE_PATH_OFF, "diff", "--cached"]),
      getUntrackedFiles(directory),
    ]);
  } catch {
    return [];
  }

  const trackedFiles = parseDiffIntoFiles((staged + unstaged).trim());

  const tracked = await Promise.all(
    trackedFiles.map(async (tf): Promise<DiffFileEntry> => {
      const fileType = classifyFile(tf.filename);
      // File may have been deleted
      const size = (await sizeOf(join(directory, tf.filename))) ?? 0;

      const status = detectFileStatus(tf.diff);
      const isBinary = tf.isBinary;
      const isMedia = fileType === "image" || fileType === "video";
      const changeSize = Buffer.byteLength(tf.diff, "utf8");
      const isLargeChange = changeSize > LARGE_FILE_THRESHOLD && fileType === "text" && !isBinary;

      return {
        filename: tf.filename,
        status,
        fileType: isBinary && !isMedia ? "binary" : fileType,
        size,
        changeSize,
        contentIncluded: !isLargeChange && !isBinary,
        diff: isLargeChange || isBinary ? null : tf.diff,
        additions: isLargeChange || isBinary ? 0 : tf.additions,
        deletions: isLargeChange || isBinary ? 0 : tf.deletions,
      };
    }),
  );

  // 2. Untracked files
  const untracked = await mapInOrder(untrackedFiles, UNTRACKED_DIFF_CONCURRENCY, async (filename): Promise<DiffFileEntry | null> => {
    const size = await sizeOf(join(directory, filename));
    if (size === null) return null; // Skip files that disappeared

    const fileType = classifyFile(filename);
    const isMedia = fileType === "image" || fileType === "video";

    let diff: string | null = null;
    let additions = 0;
    let changeSize = 0;

    if (fileType === "text") {
      diff = await generateUntrackedFileDiff(directory, filename);
      changeSize = Buffer.byteLength(diff, "utf8");
      if (changeSize > LARGE_FILE_THRESHOLD) {
        diff = null;
      } else {
        additions = countDiffLines(diff).additions;
      }
    }

    const isLargeChange = changeSize > LARGE_FILE_THRESHOLD && fileType === "text";

    return {
      filename,
      status: "untracked",
      fileType: isMedia ? fileType : "text",
      size,
      changeSize,
      contentIncluded: !isLargeChange && fileType === "text",
      diff,
      additions,
      deletions: 0,
    };
  });

  return [...tracked, ...untracked.filter((entry): entry is DiffFileEntry => entry !== null)];
}

/**
 * Get the diff for a single file on demand (for large files loaded after user clicks "show anyway").
 */
export async function getGitFileDiff(directory: string, filename: string): Promise<{ diff: string; additions: number; deletions: number }> {
  validateFilename(filename);

  // Check if it's an untracked file
  const untrackedFiles = await getUntrackedFiles(directory);

  if (untrackedFiles.includes(filename)) {
    const diff = await generateUntrackedFileDiff(directory, filename);
    return { diff, additions: countDiffLines(diff).additions, deletions: 0 };
  }

  // Tracked file: get both staged and unstaged diff for this specific file
  try {
    const [unstaged, staged] = await Promise.all([
      gitAsync(directory, [...DIFF_QUOTE_PATH_OFF, "diff", "--", filename]),
      gitAsync(directory, [...DIFF_QUOTE_PATH_OFF, "diff", "--cached", "--", filename]),
    ]);
    const diff = (staged + unstaged).trim();
    return { diff, ...countDiffLines(diff) };
  } catch {
    return { diff: "", additions: 0, deletions: 0 };
  }
}

/**
 * Read a raw file from a repository for media previews.
 */
export function readRepoFile(directory: string, filename: string): { buffer: Buffer; contentType: string } {
  validateFilename(filename);

  const filePath = join(directory, filename);
  if (!existsSync(filePath)) {
    throw new Error("File not found");
  }

  const buffer = readFileSync(filePath);
  const ext = extname(filename).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".ogv": "video/ogg",
  };
  const contentType = mimeMap[ext] || "application/octet-stream";

  return { buffer, contentType };
}
