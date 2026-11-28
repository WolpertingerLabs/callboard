/**
 * Every git process the daemon starts runs **inert**: nothing configured by
 * the repository itself gets to run a program.
 *
 * A repository's `.git/config`, `.git/info/attributes` and `.git/hooks` are
 * writable by whatever works in that checkout, agents included. Git reads
 * them on ordinary operations (status runs clean filters and fsmonitor, diff
 * runs external diff and textconv, checkout runs smudge filters and hooks),
 * so a daemon-run `git status` would otherwise run a command the repository
 * chose, with the daemon's privileges, outside any tool policy.
 *
 * What this module does, by subcommand tier ({@link classify}):
 *
 *  - **every call** gets {@link GIT_FIXED_ARGS}: no hooks, no fsmonitor, no
 *    submodule recursion, no auto-gc/maintenance. Free.
 *  - **worktree tier** (anything that reads the work tree, and anything
 *    unknown) additionally enumerates the config and overrides every
 *    repository-scope filter or git-lfs command key — restoring the user or
 *    system value when there is one (git-lfs keeps working), blanking it
 *    otherwise. Overrides go through `GIT_CONFIG_COUNT/KEY_n/VALUE_n`, which,
 *    unlike `-c`, can address any subsection name. Diff gets
 *    `--no-ext-diff --no-textconv`, status and diff `--ignore-submodules=dirty`
 *    (a submodule's own config is not ours to enumerate), and the work tree is
 *    pinned with `GIT_WORK_TREE` so `core.worktree` cannot send it elsewhere.
 *  - **checkout tier** additionally refuses a repository whose own config has
 *    a conditional include (its effect cannot be enumerated in advance: it can
 *    depend on the branch being checked out), and sets `GIT_LFS_SKIP_SMUDGE`.
 *
 * Known limit: the overrides are computed one spawn before git reads its
 * config, so a filter defined in that window (milliseconds) is not covered.
 * That is why `start_chat_session`'s branch arguments stay behind the
 * codeExecution gate.
 *
 * Imported only by `git.ts` (and `GIT_FIXED_ARGS` by the permission-rules scan).
 */
import { execFile, execFileSync } from "child_process";
import { mkdtempSync, readFileSync, statSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";
import { findGitRoot } from "./git-root.js";

/** Thrown instead of running git when it could not be made inert. The message is for people. */
export class UnsafeRepoConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeRepoConfigError";
  }
}

export function isUnsafeRepoConfigError(err: unknown): err is UnsafeRepoConfigError {
  return err instanceof UnsafeRepoConfigError;
}

const NO_HOOKS = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "callboard-nohooks-")) : "/dev/null";

/** Prepended to every daemon git call. */
export const GIT_FIXED_ARGS: readonly string[] = Object.freeze([
  "-c",
  `core.hooksPath=${NO_HOOKS}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
]);

export type GitTier = "refs" | "worktree" | "checkout";

const REFS_COMMANDS = new Set(["rev-parse", "branch", "symbolic-ref", "for-each-ref", "show-ref", "rev-list", "remote", "config"]);
const REFS_WORKTREE_SUBCOMMANDS = new Set(["list", "prune", "unlock"]);

/** Flags placed right after the subcommand (so always before any `--`). */
const INJECTED_FLAGS: Record<string, readonly string[]> = {
  status: ["--ignore-submodules=dirty"],
  diff: ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"],
  checkout: ["--no-recurse-submodules"],
};

/** Subcommands whose work tree is pinned to the checkout root. */
const PIN_WORK_TREE = new Set(["status", "diff", "ls-files", "checkout"]);

export interface Classified {
  tier: GitTier;
  /** Index of the subcommand in `args`, or -1 when there is none. */
  index: number;
  command: string | undefined;
}

/**
 * Which tier `args` belongs to. Leading `-c k=v`, `-C dir` and
 * `--no-optional-locks` are skipped. Anything not known to be refs-only is
 * treated as touching the work tree — fail closed.
 */
export function classify(args: readonly string[]): Classified {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "-c" || a === "-C") i += 2;
    else if (a === "--no-optional-locks") i += 1;
    else break;
  }
  const command = args[i];
  if (command === undefined) return { tier: "worktree", index: -1, command };
  if (command === "worktree") {
    const sub = args[i + 1];
    if (sub === "add") return { tier: "checkout", index: i, command };
    if (sub !== undefined && REFS_WORKTREE_SUBCOMMANDS.has(sub)) return { tier: "refs", index: i, command };
    return { tier: "worktree", index: i, command };
  }
  if (command === "checkout") return { tier: "checkout", index: i, command };
  if (REFS_COMMANDS.has(command)) return { tier: "refs", index: i, command };
  return { tier: "worktree", index: i, command };
}

// --- config enumeration ---------------------------------------------------

const UNTRUSTED_SCOPES = new Set(["local", "worktree", "command"]);
const FILTER_KEY = /^filter\.(.+)\.(clean|smudge|process|required)$/s;
const LFS_KEY = /^lfs\.(extension|customtransfer)\.(.+)\.(clean|smudge|path|args)$|^lfs\.standalonetransferagent$/s;

interface ConfigEntry {
  scope: string;
  key: string;
  value: string | null;
}

/** `git config --show-scope --null --list`: records are `scope\0key\nvalue\0` (no `\n` for a valueless key). */
export function parseScopedListing(out: string): ConfigEntry[] {
  const parts = out.split("\0");
  const entries: ConfigEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i];
    const kv = parts[i + 1];
    const nl = kv.indexOf("\n");
    entries.push({ scope, key: nl < 0 ? kv : kv.slice(0, nl), value: nl < 0 ? null : kv.slice(nl + 1) });
  }
  return entries;
}

/** What one config listing means for an inert call. Independent of the subcommand. */
export interface ConfigVerdict {
  /** `GIT_CONFIG_KEY_n`/`VALUE_n` pairs, in order. */
  pairs: Array<[string, string]>;
  /** The repository's own config has an `includeIf` (checkouts are refused). */
  conditionalInclude: boolean;
  /** The repository's own config includes another file (not stat'd, so never cached). */
  includes: boolean;
}

export function verdictFor(entries: ConfigEntry[]): ConfigVerdict {
  const trusted = new Map<string, string>();
  const touched = new Set<string>();
  let conditionalInclude = false;
  let includes = false;
  for (const e of entries) {
    const untrusted = UNTRUSTED_SCOPES.has(e.scope);
    if (untrusted && e.key.startsWith("includeif.")) conditionalInclude = includes = true;
    if (untrusted && e.key.startsWith("include.")) includes = true;
    if (!FILTER_KEY.test(e.key) && !LFS_KEY.test(e.key)) continue;
    // The last trusted value wins, as it does for git; system before global.
    if (untrusted) touched.add(e.key);
    else trusted.set(e.key, e.value ?? "");
  }
  const pairs: Array<[string, string]> = [];
  const emitted = new Set<string>();
  const emit = (k: string, v: string) => {
    if (emitted.has(k)) return;
    emitted.add(k);
    pairs.push([k, v]);
  };
  for (const key of touched) {
    // Restore the operator's value, or neutralise. Names verbatim: a
    // subsection is case-sensitive and may contain anything but a newline.
    const trustedValue = trusted.get(key);
    emit(key, trustedValue ?? (key.endsWith(".required") ? "false" : ""));
    const fm = FILTER_KEY.exec(key);
    if (fm) {
      const required = `filter.${fm[1]}.required`;
      // A blanked `required=true` filter fails the checkout closed; turn it off
      // unless the operator's own config says otherwise.
      if (!trusted.has(required)) emit(required, "false");
    }
  }
  return { pairs, conditionalInclude, includes };
}

// --- git version ----------------------------------------------------------

let gitVersion: [number, number] | null | undefined;

function getGitVersion(): [number, number] | null {
  if (gitVersion !== undefined) return gitVersion;
  try {
    const m = /git version (\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8", stdio: "pipe", timeout: 5000 }));
    gitVersion = m ? [Number(m[1]), Number(m[2])] : null;
  } catch {
    gitVersion = null;
  }
  return gitVersion;
}

const atLeast = (v: [number, number] | null, major: number, minor: number) => v === null || v[0] > major || (v[0] === major && v[1] >= minor);

/** Test hook: pretend git is this version (`undefined` re-detects). */
export function __setGitVersionForTest(v: [number, number] | undefined): void {
  gitVersion = v;
}

// --- cache ----------------------------------------------------------------

/**
 * Where the config a listing depends on lives, found from the filesystem (no
 * spawn). Null when the location can't be worked out — then nothing is cached.
 */
interface RepoLocation {
  root: string;
  gitDir: string;
  commonDir: string;
}

function locateRepo(root: string): RepoLocation | null {
  const dotGit = join(root, ".git");
  try {
    const st = statSync(dotGit);
    let gitDir: string;
    if (st.isDirectory()) gitDir = dotGit;
    else {
      const contents = readFileSync(dotGit, "utf8");
      if (!contents.startsWith("gitdir: ")) return null;
      const pointer = contents.slice("gitdir: ".length).replace(/[\n\r]+$/, "");
      if (!pointer) return null;
      gitDir = resolve(root, pointer);
    }
    let commonDir = gitDir;
    try {
      const pointer = readFileSync(join(gitDir, "commondir"), "utf8").replace(/[\n\r]+$/, "");
      if (pointer) commonDir = resolve(gitDir, pointer);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
    return { root, gitDir, commonDir };
  } catch {
    return null;
  }
}

function trustedConfigFiles(): string[] {
  const env = process.env;
  const files: string[] = [];
  if (env.GIT_CONFIG_GLOBAL) files.push(env.GIT_CONFIG_GLOBAL);
  else {
    const home = env.HOME || homedir();
    files.push(join(home, ".gitconfig"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config"));
  }
  const noSystem = env.GIT_CONFIG_NOSYSTEM;
  if (!noSystem || noSystem === "0" || noSystem === "false") files.push(env.GIT_CONFIG_SYSTEM || "/etc/gitconfig");
  return files;
}

/** Files git rewrites by rename, so a changed one gets a new inode and ctime. */
interface Signature {
  key: string;
  /** Newest ctime among the files, ms. */
  newestCtimeMs: number;
}

function signature(loc: RepoLocation): Signature {
  const files = [join(loc.commonDir, "config"), join(loc.gitDir, "config.worktree"), join(loc.gitDir, "HEAD"), ...trustedConfigFiles()];
  let newest = 0;
  const parts = files.map((f) => {
    const st = statSync(f, { bigint: true, throwIfNoEntry: false });
    if (!st) return "-";
    const ctimeMs = Number(st.ctimeNs / 1_000_000n);
    if (ctimeMs > newest) newest = ctimeMs;
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  });
  return { key: parts.join("|"), newestCtimeMs: newest };
}

/** Racy-git rule: a file changed this recently may change again within one timestamp tick. */
const RACY_MS = 2000;
const CACHE_MAX = 256;

const cache = new Map<string, { sig: string; verdict: ConfigVerdict }>();
const inFlight = new Map<string, Promise<ConfigVerdict>>();
let clock: () => number = Date.now;

/** Test hook: replace the clock the racy rule compares against (`undefined` restores it). */
export function __setInertClockForTest(fn: (() => number) | undefined): void {
  clock = fn ?? Date.now;
}

export function __clearInertCacheForTest(): void {
  cache.clear();
  inFlight.clear();
}

/** How many times a listing was actually spawned — for tests and the perf probe. */
export const inertStats = { enumerations: 0 };

function cached(gitDir: string, sig: Signature): ConfigVerdict | undefined {
  const hit = cache.get(gitDir);
  if (!hit || hit.sig !== sig.key) return undefined;
  cache.delete(gitDir);
  cache.set(gitDir, hit);
  return hit.verdict;
}

function remember(gitDir: string, sig: Signature, verdict: ConfigVerdict): void {
  if (verdict.includes || clock() - sig.newestCtimeMs < RACY_MS) return;
  cache.delete(gitDir);
  cache.set(gitDir, { sig: sig.key, verdict });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

const LIST_ARGS = [...GIT_FIXED_ARGS, "config", "--show-scope", "--null", "--list"];
const LIST_OPTS = { encoding: "utf8" as const, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 };

function enumerateSync(cwd: string): ConfigVerdict {
  inertStats.enumerations++;
  return verdictFor(parseScopedListing(execFileSync("git", LIST_ARGS, { ...LIST_OPTS, cwd, stdio: "pipe" })));
}

function enumerateAsync(cwd: string): Promise<ConfigVerdict> {
  inertStats.enumerations++;
  return new Promise((res, rej) => {
    execFile("git", LIST_ARGS, { ...LIST_OPTS, cwd }, (err, stdout) => (err ? rej(err) : res(verdictFor(parseScopedListing(stdout))))).stdin?.end();
  });
}

// --- the invocation -------------------------------------------------------

export interface InertInvocation {
  args: string[];
  /** Undefined: inherit the daemon's environment unchanged. */
  env: NodeJS.ProcessEnv | undefined;
}

interface Plan {
  cls: Classified;
  root: string | null;
  loc: RepoLocation | null;
  sig: Signature | null;
}

function plan(cwd: string, args: readonly string[]): Plan {
  const cls = classify(args);
  if (cls.tier === "refs") return { cls, root: null, loc: null, sig: null };
  const v = getGitVersion();
  if (!atLeast(v, 2, 26)) {
    throw new UnsafeRepoConfigError(`git ${v!.join(".")} is too old for Callboard to run \`git ${cls.command}\` safely; git 2.26 or newer is required.`);
  }
  // No `.git` at or above cwd. Usually no repository at all (the listing is
  // then the user's config only), but a bare repository has no `.git` either
  // and git still reads its config — so list it, uncached, and pin nothing.
  const root = findGitRoot(resolve(cwd));
  if (root === null) return { cls, root, loc: null, sig: null };
  const loc = locateRepo(root);
  return { cls, root, loc, sig: loc ? signature(loc) : null };
}

function build(cwd: string, args: readonly string[], p: Plan, verdict: ConfigVerdict | null): InertInvocation {
  const { cls } = p;
  const out = [...GIT_FIXED_ARGS, ...args];
  const flags = cls.command !== undefined ? INJECTED_FLAGS[cls.command] : undefined;
  if (flags) out.splice(GIT_FIXED_ARGS.length + cls.index + 1, 0, ...flags);
  if (cls.tier === "refs" || verdict === null) return { args: out, env: undefined };

  if (cls.tier === "checkout" && verdict.conditionalInclude) {
    throw new UnsafeRepoConfigError(
      `Refusing to check out a branch in "${p.root ?? cwd}": the repository's own git config uses a conditional include (includeIf), ` +
        `whose effect on a checkout Callboard cannot check in advance. Remove it from .git/config, or check the branch out yourself.`,
    );
  }
  if (verdict.pairs.length > 0 && !atLeast(getGitVersion(), 2, 31)) {
    throw new UnsafeRepoConfigError(
      `The repository in "${p.root ?? cwd}" configures its own filter or git-lfs commands, and git ${getGitVersion()!.join(".")} cannot override them; ` +
        `git 2.31 or newer is required for Callboard to run \`git ${cls.command}\` there.`,
    );
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  const base = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  const start = Number.isInteger(base) && base > 0 ? base : 0;
  verdict.pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${start + i}`] = k;
    env[`GIT_CONFIG_VALUE_${start + i}`] = v;
  });
  if (verdict.pairs.length > 0) env.GIT_CONFIG_COUNT = String(start + verdict.pairs.length);
  if (p.root !== null && cls.command !== undefined && PIN_WORK_TREE.has(cls.command)) env.GIT_WORK_TREE = p.root;
  if (cls.tier === "checkout") env.GIT_LFS_SKIP_SMUDGE = "1";
  return { args: out, env };
}

/** The inert form of `git <args>` in `cwd`. Sync: for `git()`'s callers. Throws {@link UnsafeRepoConfigError}. */
export function inertInvocationSync(cwd: string, args: readonly string[]): InertInvocation {
  const p = plan(cwd, args);
  if (p.cls.tier === "refs") return build(cwd, args, p, null);
  let verdict = p.loc && p.sig ? cached(p.loc.gitDir, p.sig) : undefined;
  if (!verdict) {
    verdict = enumerateSync(cwd);
    if (p.loc && p.sig) remember(p.loc.gitDir, p.sig, verdict);
  }
  return build(cwd, args, p, verdict);
}

/**
 * {@link inertInvocationSync} without blocking on the listing. Concurrent
 * calls for one repository share a single listing (the per-file diff fan-out).
 */
export async function inertInvocation(cwd: string, args: readonly string[]): Promise<InertInvocation> {
  const p = plan(cwd, args);
  if (p.cls.tier === "refs") return build(cwd, args, p, null);
  const { loc, sig } = p;
  if (!loc || !sig) return build(cwd, args, p, await enumerateAsync(cwd));
  const hit = cached(loc.gitDir, sig);
  if (hit) return build(cwd, args, p, hit);
  const flightKey = `${loc.gitDir}\0${sig.key}`;
  let pending = inFlight.get(flightKey);
  if (!pending) {
    pending = enumerateAsync(cwd).then(
      (verdict) => {
        inFlight.delete(flightKey);
        remember(loc.gitDir, sig, verdict);
        return verdict;
      },
      (err) => {
        inFlight.delete(flightKey);
        throw err;
      },
    );
    inFlight.set(flightKey, pending);
  }
  return build(cwd, args, p, await pending);
}
