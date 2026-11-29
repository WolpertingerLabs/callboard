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
 *    submodule recursion or inline submodule diff, no auto-gc/maintenance, no
 *    signature verification (`gpg.*program`, `log.showSignature`) —
 *    and {@link inertEnv}: the daemon's own `GIT_*` environment is not
 *    inherited (only `GIT_CONFIG_GLOBAL`/`SYSTEM`/`NOSYSTEM`, which choose the
 *    operator's config). Otherwise `GIT_CONFIG_PARAMETERS`/`GIT_CONFIG_COUNT`
 *    could add a filter after (and over) the overrides below, and `GIT_DIR`
 *    and friends could point git at another repository than the one checked.
 *    Caller `-c` is limited to {@link CALLER_CONFIG} and placed before the
 *    fixed args, and a caller flag that undoes an injected one is refused.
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
 * The listing is cached per repository, and the repository is the one git
 * will actually use: the filesystem walk follows git's own discovery (physical
 * path, a `.git` git would skip is not taken), a listing is only cached when
 * git's `rev-parse` agrees with the walk, and the work tree is pinned to the
 * directory holding the `.git` git found — never to `--show-toplevel`, which
 * follows `core.worktree`.
 *
 * Known limit: the overrides are computed one spawn before git reads its
 * config, so a filter defined in that window (milliseconds) is not covered.
 * That is why `start_chat_session`'s branch arguments stay behind the
 * codeExecution gate.
 *
 * Imported only by `git.ts` (and `GIT_FIXED_ARGS`/`inertEnv` by the permission-rules scan, `inertEnv` by `github-prs.ts`).
 */
import { execFile, execFileSync } from "child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { basename, dirname, isAbsolute, join, resolve } from "path";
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
  // A submodule's diff would otherwise run as a child `git diff` inside the
  // submodule, under the submodule's own config and without the flags below.
  "-c",
  "diff.submodule=short",
  "-c",
  "status.submoduleSummary=false",
  // Verifying a signature runs `gpg.program` / `gpg.<format>.program`, which a
  // repository can set (`rev-list --format=%G?` does it, from the refs tier,
  // which lists no config). The daemon never signs or verifies, so every
  // format's program is pointed at something that is not a program rather
  // than restored. git reads these keys only with a lower-case subsection.
  "-c",
  "log.showSignature=false",
  "-c",
  `gpg.program=${NO_HOOKS}`,
  "-c",
  `gpg.openpgp.program=${NO_HOOKS}`,
  "-c",
  `gpg.x509.program=${NO_HOOKS}`,
  "-c",
  `gpg.ssh.program=${NO_HOOKS}`,
]);

/** Kept from the daemon's environment: they choose the operator's (trusted) config files. */
const GIT_ENV_PASS_THROUGH = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]);
/** Pass-throughs that name a file: kept only when absolute (git would resolve a relative one in the repository, which is not the operator's). */
const GIT_ENV_PATHS = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]);
const GIT_ENV = /^GIT_/i;
const CASE_INSENSITIVE_ENV = process.platform === "win32";

/**
 * A snapshot of the daemon's environment for a git child: every `GIT_*`
 * variable dropped except {@link GIT_ENV_PASS_THROUGH}. A prefix strip, not a
 * denylist — git reads too many (`GIT_DIR`, `GIT_CONFIG_PARAMETERS`,
 * `GIT_EXEC_PATH`, `GIT_ATTR_SOURCE`, `GIT_INDEX_FILE`, …) to list. Matched
 * case-insensitively, as Windows treats environment names. The daemon runs
 * no network git, so nothing in the `GIT_SSH*`/`GIT_ASKPASS` family is needed.
 * `GIT_CONFIG_GLOBAL`/`SYSTEM` pass only as absolute paths; a pass-through is
 * stored under its upper-case name on Windows, and on other platforms passes
 * only when spelled upper-case (the only spelling git reads there).
 */
export function inertEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_ENV.test(k)) {
      env[k] = v;
      continue;
    }
    const name = k.toUpperCase();
    if (!GIT_ENV_PASS_THROUGH.has(name) || (name !== k && !CASE_INSENSITIVE_ENV)) continue;
    if (GIT_ENV_PATHS.has(name) && !(v && isAbsolute(v))) continue;
    env[name] = v;
  }
  return env;
}

/**
 * git's reading of a boolean environment variable (`git_env_bool`): unset →
 * false; `true`/`yes`/`on` or a non-zero integer → true; `false`/`no`/`off`,
 * empty or zero → false. A value git rejects makes git exit before it runs
 * anything, so it is read as false here (keeping the system config in the key).
 */
export function gitEnvBool(v: string | undefined): boolean {
  if (v === undefined) return false;
  if (/^(?:true|yes|on)$/i.test(v)) return true;
  const n = /^[+-]?(\d+)[kmg]?$/i.exec(v);
  return n !== null && Number(n[1]) !== 0;
}

export type GitTier = "refs" | "worktree" | "checkout";

/**
 * Subcommands refused outright: none is called today, and each can run a
 * program this module does not switch off for it (signature verification
 * under `log.showSignature`, a commit's textconv/external diff, …). Each
 * needs its own hardening, and tests, before the daemon uses it.
 */
const REFUSED_COMMANDS = new Set(["log", "show", "whatchanged"]);

const REFS_COMMANDS = new Set(["rev-parse", "branch", "symbolic-ref", "for-each-ref", "show-ref", "rev-list", "remote", "config"]);
const REFS_WORKTREE_SUBCOMMANDS = new Set(["list", "prune", "unlock"]);

/** Flags placed right after the subcommand (so always before any `--`). */
const INJECTED_FLAGS: Record<string, readonly string[]> = {
  status: ["--ignore-submodules=dirty"],
  diff: ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--submodule=short"],
  checkout: ["--no-recurse-submodules"],
};

/**
 * Long options that, given by the caller after an {@link INJECTED_FLAGS}
 * subcommand, would undo an injected flag (git takes the later one) — or, for
 * `--output`, write a file. Refused with any value, and in any abbreviation
 * git's option parser would accept (`status`/`checkout` take unambiguous
 * prefixes, e.g. `--recurse-sub`). Longer names they prefix
 * (`--output-indicator-new`) are different options and pass.
 */
const OVERRIDING_OPTIONS = ["ext-diff", "textconv", "recurse-submodules", "submodule", "ignore-submodules", "output"] as const;
/** Real options that happen to be a prefix of an {@link OVERRIDING_OPTIONS} name (an exact match beats an abbreviation). */
const EXACT_NOT_OVERRIDING = new Set(["text"]);

/**
 * Subcommands whose option parser can take `--` as an option's *value*
 * (`checkout --pathspec-from-file -- --recurse-submodules`, also `-b`, `-B`,
 * `--orphan`, `--conflict`) and go on parsing options after it: the whole
 * argument list is checked. `diff` splits at `--` before parsing
 * (measured: `diff -S --` is "requires a value"), and every `status` option
 * that takes a value takes it only after `=`.
 */
const DASHDASH_MAY_BE_A_VALUE = new Set(["checkout"]);

function refuseOverridingFlags(args: readonly string[], index: number): void {
  const wholeList = DASHDASH_MAY_BE_A_VALUE.has(args[index]);
  for (let j = index + 1; j < args.length && (wholeList || args[j] !== "--"); j++) {
    const a = args[j];
    if (!a.startsWith("--") || a === "--") continue;
    const eq = a.indexOf("=");
    const name = (eq < 0 ? a.slice(2) : a.slice(2, eq)).toLowerCase();
    if (EXACT_NOT_OVERRIDING.has(name)) continue;
    if (OVERRIDING_OPTIONS.some((o) => o.startsWith(name))) {
      throw new Error(`git-inert: ${JSON.stringify(a)} is not allowed after \`git ${args[index]}\``);
    }
  }
}

/**
 * The only config a caller may set with a leading `-c` (keys lower-case, no
 * subsection): presentation only. Values are checked against the kind.
 */
export const CALLER_CONFIG: Readonly<Record<string, "bool" | "color">> = Object.freeze({
  "core.quotepath": "bool",
  "color.ui": "color",
  "color.diff": "color",
  "color.status": "color",
  "color.branch": "color",
  "diff.noprefix": "bool",
  "diff.renames": "bool",
});
const GIT_BOOL = /^(?:true|false|yes|no|on|off|1|0|)$/i;
const GIT_COLOR = /^(?:always|never|auto)$/i;

/** A caller's `-c key[=value]`, validated; `value` null for the bare (boolean true) form. */
export interface CallerConfig {
  key: string;
  value: string | null;
}

function parseCallerConfig(token: string): CallerConfig {
  const eq = token.indexOf("=");
  const key = (eq < 0 ? token : token.slice(0, eq)).toLowerCase();
  const value = eq < 0 ? null : token.slice(eq + 1);
  const kind = Object.prototype.hasOwnProperty.call(CALLER_CONFIG, key) ? CALLER_CONFIG[key] : undefined;
  const ok = kind !== undefined && (value === null || GIT_BOOL.test(value) || (kind === "color" && GIT_COLOR.test(value)));
  if (!ok) throw new Error(`git-inert: -c ${JSON.stringify(eq < 0 ? token : token.slice(0, eq))} is not allowed`);
  return { key, value };
}

/** Subcommands whose work tree is pinned to the checkout root. */
const PIN_WORK_TREE = new Set(["status", "diff", "ls-files", "checkout"]);

export interface Classified {
  tier: GitTier;
  /** Index of the subcommand in `args`, or -1 when there is none. */
  index: number;
  command: string | undefined;
  /** Every `-C <dir>` before the subcommand, in order (git applies each relative to the last). */
  chdirs: string[];
  /** Every leading `-c`, validated against {@link CALLER_CONFIG}, in order. */
  configs: CallerConfig[];
}

/** Global options that change nothing about which repository, config or work tree git uses. */
const NEUTRAL_GLOBAL_OPTIONS = new Set(["--no-optional-locks", "--no-pager", "-P", "--literal-pathspecs", "--no-replace-objects"]);

/**
 * Which tier `args` belongs to. Leading `-c k=v` (only {@link CALLER_CONFIG}
 * keys), `-C dir` and the {@link NEUTRAL_GLOBAL_OPTIONS} are skipped; any other leading option
 * (`--git-dir`, `--work-tree`, `--exec-path`, `--bare`, `--config-env`, …)
 * throws, because it would move git away from what was checked. Anything not
 * known to be refs-only is treated as touching the work tree — fail closed.
 */
export function classify(args: readonly string[]): Classified {
  const chdirs: string[] = [];
  const configs: CallerConfig[] = [];
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "-c" || a === "-C") {
      if (args[i + 1] === undefined) throw new Error(`git-inert: ${a} without a value`);
      if (a === "-C") chdirs.push(args[i + 1]);
      else configs.push(parseCallerConfig(args[i + 1]));
      i += 2;
    } else if (NEUTRAL_GLOBAL_OPTIONS.has(a)) i += 1;
    else if (a.startsWith("-")) throw new Error(`git-inert: unsupported git global option ${JSON.stringify(a)}`);
    else break;
  }
  const command = args[i];
  if (command !== undefined && REFUSED_COMMANDS.has(command)) {
    throw new Error(
      `git-inert: \`git ${command}\` is not supported: it needs its own hardening (signature verification, textconv, external diff) before the daemon runs it`,
    );
  }
  if (command !== undefined && INJECTED_FLAGS[command]) refuseOverridingFlags(args, i);
  const at = (tier: GitTier): Classified => ({ tier, index: command === undefined ? -1 : i, command, chdirs, configs });
  if (command === undefined) return at("worktree");
  if (command === "worktree") {
    const sub = args[i + 1];
    if (sub === "add") return at("checkout");
    if (sub !== undefined && REFS_WORKTREE_SUBCOMMANDS.has(sub)) return at("refs");
    return at("worktree");
  }
  if (command === "checkout") return at("checkout");
  if (REFS_COMMANDS.has(command)) return at("refs");
  return at("worktree");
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

/** Null when it can't be told — callers fail closed. A failure isn't remembered, so a git that appears later is found. */
function getGitVersion(): [number, number] | null {
  if (failVersionForTest) return null;
  if (gitVersion !== undefined) return gitVersion;
  try {
    const m = /git version (\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf8", stdio: "pipe", timeout: 5000, env: inertEnv() }));
    if (m) gitVersion = [Number(m[1]), Number(m[2])];
    return m ? gitVersion! : null;
  } catch {
    return null;
  }
}

const atLeast = (v: [number, number], major: number, minor: number) => v[0] > major || (v[0] === major && v[1] >= minor);

/** Test hook: pretend git is this version (`undefined` re-detects). */
export function __setGitVersionForTest(v: [number, number] | null | undefined): void {
  gitVersion = v === null ? undefined : v;
  failVersionForTest = v === null;
}
let failVersionForTest = false;

// --- where the repository is ----------------------------------------------

/**
 * Where git will find the repository for a directory, worked out from the
 * filesystem (no spawn) the way git's own discovery does, and refused —
 * null — wherever the two could disagree. Null means nothing is cached for
 * this call; where to pin the work tree is then taken from git itself.
 */
interface RepoLocation {
  /** The checkout root: the directory holding `.git`. */
  root: string;
  gitDir: string;
  commonDir: string;
}

const isDir = (p: string) => statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
/** `access(2)`, as git calls it: true when this process may `mode` the path. */
function canAccess(p: string, mode: number): boolean {
  try {
    accessSync(p, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * git's `validate_headref`: a symlink into `refs/`, or a readable regular file
 * holding `ref: refs/…` or an object id. Anything else and git does not take
 * this directory as a repository — it walks on up to a parent's.
 */
function validHead(gitDir: string): boolean {
  const head = join(gitDir, "HEAD");
  try {
    const st = lstatSync(head);
    if (st.isSymbolicLink()) return readlinkSync(head).startsWith("refs/");
    // Not a FIFO or device: reading one would block the daemon.
    if (!st.isFile()) return false;
    const fd = openSync(head, "r");
    try {
      const buf = Buffer.alloc(255);
      const text = buf.toString("latin1", 0, readSync(fd, buf, 0, 255, 0));
      return /^ref:\s*refs\//.test(text) || /^(?:[0-9a-f]{64}|[0-9a-f]{40})/i.test(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * git's `is_git_directory`, condition for condition: a valid HEAD in the git
 * dir, and `objects/` and `refs/` in the common dir that this process may
 * search (`X_OK`; git does not ask for read). A `.git` failing any of them is
 * skipped by git's discovery in favour of a parent repository, so the walk
 * must not settle on it either. Checked on every call, not only on a miss.
 */
const looksLikeGitDir = (gitDir: string, commonDir: string) =>
  validHead(gitDir) &&
  isDir(join(commonDir, "objects")) &&
  canAccess(join(commonDir, "objects"), fsConstants.X_OK) &&
  isDir(join(commonDir, "refs")) &&
  canAccess(join(commonDir, "refs"), fsConstants.X_OK);

function physical(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

function locateRepo(start: string): RepoLocation | null {
  const root = findGitRoot(start);
  if (root === null) return null;
  // git also takes a directory that is itself a git dir (a bare repository)
  // on its way up; a level like that between here and `root` means git stops
  // short of `root`.
  for (let d = start; d !== root; d = dirname(d)) {
    if (existsSync(join(d, "HEAD"))) return null;
    if (dirname(d) === d) return null;
  }
  const dotGit = join(root, ".git");
  try {
    const st = lstatSync(dotGit);
    let gitDir: string;
    if (st.isDirectory()) gitDir = dotGit;
    else if (st.isFile()) {
      const contents = readFileSync(dotGit, "utf8");
      if (!contents.startsWith("gitdir: ")) return null;
      const pointer = contents.slice("gitdir: ".length).replace(/[\n\r]+$/, "");
      if (!pointer) return null;
      gitDir = resolve(root, pointer);
    } else return null;
    let commonDir = gitDir;
    try {
      const pointer = readFileSync(join(gitDir, "commondir"), "utf8").replace(/[\n\r]+$/, "");
      if (pointer) commonDir = resolve(gitDir, pointer);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
    // A `.git` git would skip (an empty decoy directory, say) sends git on up
    // to a parent repository whose files the signature would never look at.
    if (!looksLikeGitDir(gitDir, commonDir)) return null;
    return { root, gitDir: physical(gitDir), commonDir: physical(commonDir) };
  } catch {
    return null;
  }
}

/** What git itself says, for a directory the filesystem walk couldn't vouch for or on a cache miss. */
interface GitAnswer {
  gitDir: string;
  commonDir: string;
  bare: boolean;
}

const PROBE_ARGS = [...GIT_FIXED_ARGS, "rev-parse", "--absolute-git-dir", "--git-common-dir", "--is-bare-repository"];

function parseProbe(dir: string, out: string): GitAnswer | null {
  const [gitDir, commonDir, bare] = out.split("\n");
  if (!gitDir || !commonDir) return null;
  return { gitDir: physical(gitDir), commonDir: physical(resolve(dir, commonDir)), bare: bare === "true" };
}

/**
 * Where to pin the work tree, given git's answer and the walk's. They agree →
 * the walk's root (git's own `--show-toplevel` would follow `core.worktree`,
 * which is what the pin exists to ignore). They don't → the directory holding
 * git's `.git`, when that is what git found; otherwise refuse.
 */
function pinFor(dir: string, fs: RepoLocation | null, git: GitAnswer | null): { pin: string | null; agreed: boolean } {
  if (git === null) return { pin: null, agreed: fs === null }; // not a repository: no repository config, nothing to pin
  if (fs && fs.gitDir === git.gitDir && fs.commonDir === git.commonDir) return { pin: git.bare ? null : fs.root, agreed: true };
  if (git.bare) return { pin: null, agreed: false };
  if (basename(git.gitDir) === ".git" && isDir(git.gitDir)) return { pin: dirname(git.gitDir), agreed: false };
  throw new UnsafeRepoConfigError(
    `Callboard could not work out which checkout git uses for "${dir}" (git's repository is ${git.gitDir}), so it will not run git there.`,
  );
}

// --- cache ----------------------------------------------------------------

/** The operator's config files, as git will find them from `env` (the call's own snapshot). */
function trustedConfigFiles(env: NodeJS.ProcessEnv): string[] {
  const files: string[] = [];
  if (env.GIT_CONFIG_GLOBAL) files.push(env.GIT_CONFIG_GLOBAL);
  else {
    const home = env.HOME || homedir();
    files.push(join(home, ".gitconfig"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config"));
  }
  if (!gitEnvBool(env.GIT_CONFIG_NOSYSTEM)) files.push(env.GIT_CONFIG_SYSTEM || "/etc/gitconfig");
  return files;
}

/** Files git rewrites by rename, so a changed one gets a new inode and ctime. */
interface Signature {
  key: string;
  /** Newest ctime among the files, ms. */
  newestCtimeMs: number;
}

function signature(loc: RepoLocation, env: NodeJS.ProcessEnv): Signature {
  const trusted = trustedConfigFiles(env);
  const files = [join(loc.commonDir, "config"), join(loc.gitDir, "config.worktree"), join(loc.gitDir, "HEAD"), ...trusted];
  let newest = 0;
  const parts = files.map((f) => {
    const st = statSync(f, { bigint: true, throwIfNoEntry: false });
    if (!st) return "-";
    const ctimeMs = Number(st.ctimeNs / 1_000_000n);
    if (ctimeMs > newest) newest = ctimeMs;
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  });
  // Everything git's discovery judged this repository valid by, so that any
  // chmod, replacement or rewrite of it invalidates the entry even before the
  // per-call validity check sees it. Directories by inode and mode; `objects/`
  // and `refs/` by ctime as well (a permission change — mode bits or an ACL —
  // moves it). The `.git` and git dirs themselves leave ctime out: it moves on
  // every index write, and their mode and inode are what discovery reads.
  const st = (p: string) => lstatSync(p, { bigint: true, throwIfNoEntry: false });
  const dirKey = (p: string, withCtime: boolean) => {
    const d = st(p);
    return !d ? "-" : `${d.ino}:${d.mode}${withCtime ? `:${d.ctimeNs}` : ""}`;
  };
  const dotGit = st(join(loc.root, ".git"));
  parts.push(!dotGit ? "-" : dotGit.isDirectory() ? `d${dotGit.ino}:${dotGit.mode}` : `${dotGit.ino}:${dotGit.mode}:${dotGit.size}:${dotGit.mtimeNs}`);
  const head = st(join(loc.gitDir, "HEAD"));
  parts.push(!head ? "-" : `${head.mode}`);
  const commondir = st(join(loc.gitDir, "commondir"));
  parts.push(!commondir ? "-" : `${commondir.ino}:${commondir.size}:${commondir.mtimeNs}:${commondir.ctimeNs}`);
  parts.push(dirKey(loc.gitDir, false), dirKey(loc.commonDir, false), dirKey(join(loc.commonDir, "objects"), true), dirKey(join(loc.commonDir, "refs"), true));
  // Which operator files, not just their stats: a `GIT_CONFIG_GLOBAL` pointed
  // at another file must miss even where the two stat alike.
  parts.push(JSON.stringify(trusted));
  return { key: parts.join("|"), newestCtimeMs: newest };
}

/** Racy-git rule: a file changed this recently may change again within one timestamp tick. */
const RACY_MS = 2000;
const CACHE_MAX = 256;

interface Resolved {
  verdict: ConfigVerdict;
  /** Where GIT_WORK_TREE goes, or null for none. */
  pin: string | null;
}

const cache = new Map<string, { sig: string; resolved: Resolved }>();
const inFlight = new Map<string, Promise<Resolved>>();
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

function cached(loc: RepoLocation, sig: Signature): Resolved | undefined {
  const hit = cache.get(loc.gitDir);
  if (!hit || hit.sig !== sig.key) return undefined;
  cache.delete(loc.gitDir);
  cache.set(loc.gitDir, hit);
  return hit.resolved;
}

function remember(loc: RepoLocation, sig: Signature, resolved: Resolved): void {
  if (resolved.verdict.includes || clock() - sig.newestCtimeMs < RACY_MS) return;
  cache.delete(loc.gitDir);
  cache.set(loc.gitDir, { sig: sig.key, resolved });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

const LIST_ARGS = [...GIT_FIXED_ARGS, "config", "--show-scope", "--null", "--list"];
const SPAWN_OPTS = { encoding: "utf8" as const, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 };

/** Exit 128 from rev-parse: not a repository. Anything else is a failure to report. */
const notARepo = (err: unknown) => (err as { status?: unknown })?.status === 128 || (err as { code?: unknown })?.code === 128;

function resolveSync(dir: string, fs: RepoLocation | null, env: NodeJS.ProcessEnv): { resolved: Resolved; agreed: boolean } {
  let git: GitAnswer | null;
  try {
    git = parseProbe(dir, execFileSync("git", PROBE_ARGS, { ...SPAWN_OPTS, cwd: dir, env, stdio: "pipe" }));
  } catch (err) {
    if (!notARepo(err)) throw err;
    git = null;
  }
  const { pin, agreed } = pinFor(dir, fs, git);
  inertStats.enumerations++;
  const verdict = verdictFor(parseScopedListing(execFileSync("git", LIST_ARGS, { ...SPAWN_OPTS, cwd: dir, env, stdio: "pipe" })));
  return { resolved: { verdict, pin }, agreed };
}

function run(dir: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((res, rej) => {
    execFile("git", args, { ...SPAWN_OPTS, cwd: dir, env }, (err, stdout) => (err ? rej(Object.assign(err, { status: err.code })) : res(stdout))).stdin?.end();
  });
}

async function resolveAsync(dir: string, fs: RepoLocation | null, env: NodeJS.ProcessEnv): Promise<{ resolved: Resolved; agreed: boolean }> {
  inertStats.enumerations++;
  const [probe, listing] = await Promise.all([
    run(dir, PROBE_ARGS, env).then(
      (out) => parseProbe(dir, out),
      (err) => {
        if (notARepo(err)) return null;
        throw err;
      },
    ),
    run(dir, LIST_ARGS, env),
  ]);
  const { pin, agreed } = pinFor(dir, fs, probe);
  return { resolved: { verdict: verdictFor(parseScopedListing(listing)), pin }, agreed };
}

// --- the invocation -------------------------------------------------------

export interface InertInvocation {
  args: string[];
  /** The whole environment for the child: never the daemon's own `GIT_*` ({@link inertEnv}). */
  env: NodeJS.ProcessEnv;
}

interface Plan {
  cls: Classified;
  /** The directory git will run in: `cwd` after every `-C`, physical. */
  dir: string;
  loc: RepoLocation | null;
  sig: Signature | null;
  /**
   * The one environment snapshot for this call: the signature's trusted
   * files, the probe and listing, and the returned env all come from it.
   */
  env: NodeJS.ProcessEnv;
}

function plan(cwd: string, args: readonly string[]): Plan {
  const cls = classify(args);
  const dir = physical(cls.chdirs.reduce((d, c) => resolve(d, c), resolve(cwd)));
  const env = inertEnv();
  if (cls.tier === "refs") return { cls, dir, loc: null, sig: null, env };
  const v = getGitVersion();
  if (v === null) throw new UnsafeRepoConfigError(`Callboard could not determine the installed git's version, so it will not run \`git ${cls.command}\`.`);
  if (!atLeast(v, 2, 26)) {
    throw new UnsafeRepoConfigError(`git ${v.join(".")} is too old for Callboard to run \`git ${cls.command}\` safely; git 2.26 or newer is required.`);
  }
  const loc = locateRepo(dir);
  return { cls, dir, loc, sig: loc ? signature(loc, env) : null, env };
}

function build(args: readonly string[], p: Plan, resolved: Resolved | null): InertInvocation {
  const { cls, env } = p;
  // The caller's (allowlisted) `-c` first, so the fixed args win any overlap.
  // The arguments keep their count, so the subcommand stays at
  // GIT_FIXED_ARGS.length + cls.index.
  const callerConfig = cls.configs.flatMap((c) => ["-c", c.value === null ? c.key : `${c.key}=${c.value}`]);
  const rest: string[] = [];
  for (let j = 0; j < args.length; j++) {
    if (j < cls.index || cls.index < 0) {
      if (args[j] === "-c") {
        j++;
        continue;
      }
      if (args[j] === "-C") {
        rest.push(args[j], args[++j]);
        continue;
      }
    }
    rest.push(args[j]);
  }
  const out = [...callerConfig, ...GIT_FIXED_ARGS, ...rest];
  const flags = cls.command !== undefined ? INJECTED_FLAGS[cls.command] : undefined;
  if (flags) out.splice(GIT_FIXED_ARGS.length + cls.index + 1, 0, ...flags);
  if (cls.tier === "refs" || resolved === null) return { args: out, env };
  const { verdict, pin } = resolved;
  const where = pin ?? p.dir;

  if (cls.tier === "checkout" && verdict.conditionalInclude) {
    throw new UnsafeRepoConfigError(
      `Refusing to check out a branch in "${where}": the repository's own git config uses a conditional include (includeIf), ` +
        `whose effect on a checkout Callboard cannot check in advance. Remove it from .git/config, or check the branch out yourself.`,
    );
  }
  if (verdict.pairs.length > 0 && !atLeast(getGitVersion()!, 2, 31)) {
    throw new UnsafeRepoConfigError(
      `The repository in "${where}" configures its own filter or git-lfs commands, and git ${getGitVersion()!.join(".")} cannot override them; ` +
        `git 2.31 or newer is required for Callboard to run \`git ${cls.command}\` there.`,
    );
  }

  // `env` holds no inherited GIT_CONFIG_* (inertEnv), so the pairs start at 0.
  verdict.pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  if (verdict.pairs.length > 0) env.GIT_CONFIG_COUNT = String(verdict.pairs.length);
  if (pin !== null && cls.command !== undefined && PIN_WORK_TREE.has(cls.command)) env.GIT_WORK_TREE = pin;
  if (cls.tier === "checkout") env.GIT_LFS_SKIP_SMUDGE = "1";
  return { args: out, env };
}

/** The inert form of `git <args>` in `cwd`. Sync: for `git()`'s callers. Throws {@link UnsafeRepoConfigError}. */
export function inertInvocationSync(cwd: string, args: readonly string[]): InertInvocation {
  const p = plan(cwd, args);
  if (p.cls.tier === "refs") return build(args, p, null);
  const { loc, sig } = p;
  const hit = loc && sig ? cached(loc, sig) : undefined;
  if (hit) return build(args, p, hit);
  const { resolved, agreed } = resolveSync(p.dir, loc, p.env);
  if (loc && sig && agreed) remember(loc, sig, resolved);
  return build(args, p, resolved);
}

/**
 * {@link inertInvocationSync} without blocking on the listing. Concurrent
 * calls for one repository share a single listing (the per-file diff fan-out).
 */
export async function inertInvocation(cwd: string, args: readonly string[]): Promise<InertInvocation> {
  const p = plan(cwd, args);
  if (p.cls.tier === "refs") return build(args, p, null);
  const { loc, sig } = p;
  const hit = loc && sig ? cached(loc, sig) : undefined;
  if (hit) return build(args, p, hit);
  const flightKey = loc && sig ? `${loc.gitDir}\0${sig.key}` : `dir\0${p.dir}\0${JSON.stringify(trustedConfigFiles(p.env))}`;
  let pending = inFlight.get(flightKey);
  if (!pending) {
    pending = resolveAsync(p.dir, loc, p.env).then(
      ({ resolved, agreed }) => {
        inFlight.delete(flightKey);
        if (loc && sig && agreed) remember(loc, sig, resolved);
        return resolved;
      },
      (err) => {
        inFlight.delete(flightKey);
        throw err;
      },
    );
    inFlight.set(flightKey, pending);
  }
  return build(args, p, await pending);
}
