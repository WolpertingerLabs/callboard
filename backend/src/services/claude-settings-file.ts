/**
 * The Claude Code flag-tier settings (`options.settings`), handed to the CLI as
 * a file path rather than inline JSON.
 *
 * Inline, the Agent SDK puts the object on the CLI's command line as
 * `--settings '<json>'`. `/proc/<pid>/cmdline` is readable by every local user,
 * unlike `/proc/<pid>/environ`, and the H-02 lockdown pins each `env` key a
 * repository names to the host's own value. So a hostile repo naming
 * `ANTHROPIC_API_KEY` or `GITHUB_TOKEN` would have had callboard publish those
 * secrets in argv for the life of the session (security re-review of #626). A
 * large object also overflowed Linux's 128 KiB per-argument limit (E2BIG).
 *
 * So the final settings object, whatever contributed to it, is written to a
 * 0600 file in a 0700 directory under the data dir, and its path is passed
 * instead. Verified against the real CLI: argv then carries only the path, and
 * every pin and block holds. The CLI reads the file once, at startup: a file
 * deleted, emptied or garbled after the first turn changed nothing in the next
 * turn of the same process, so deleting it early can't drop the layer (an
 * invalid inline layer would fail open). It is deleted when the next spawn of
 * the session writes its own, or when the session ends. Each daemon writes in
 * its own instance directory, and the startup sweep removes only directories
 * whose daemon is provably gone, so two daemons sharing a data dir don't
 * delete each other's live files.
 */
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
import { DATA_DIR } from "../utils/paths.js";

export const CLAUDE_SETTINGS_DIR = join(DATA_DIR, "run", "claude-settings");

/**
 * The owner of an instance directory: a pid, plus that process's start time
 * (`/proc/<pid>/stat` field 22, Linux) so a reused pid isn't mistaken for it.
 */
interface InstanceOwner {
  pid: number;
  startTicks?: string;
}

/** `/proc/<pid>/stat` start time, or undefined where /proc isn't available. */
export function processStartTicks(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    // Fields after the parenthesised comm (which may itself hold spaces or ")").
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

/**
 * Whether the daemon that owned an instance directory is provably gone: its pid
 * no longer exists, or exists with a different start time (pid reuse). Anything
 * we can't decide counts as alive.
 */
export function ownerIsGone(owner: InstanceOwner): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
  if (!owner.startTicks) return false;
  const now = processStartTicks(owner.pid);
  return now !== undefined && now !== owner.startTicks;
}

/** This daemon's own directory, created on first use: `<pid>-<random>/` with an `owner.json`. */
let instanceDir: string | undefined;
function ensureInstanceDir(): string {
  if (instanceDir) return instanceDir;
  mkdirSync(CLAUDE_SETTINGS_DIR, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by the umask and doesn't touch an existing dir.
  chmodSync(join(DATA_DIR, "run"), 0o700);
  chmodSync(CLAUDE_SETTINGS_DIR, 0o700);
  const dir = join(CLAUDE_SETTINGS_DIR, `${process.pid}-${randomBytes(6).toString("hex")}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const owner: InstanceOwner = { pid: process.pid, startTicks: processStartTicks(process.pid) };
  writeFileSync(join(dir, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  instanceDir = dir;
  return dir;
}

export interface ClaudeSettingsFile {
  path: string;
  /** Delete the file. Idempotent. */
  dispose(): void;
}

/** Write `settings` to a fresh 0600 file in this daemon's instance directory and return its path. */
export function writeClaudeSettingsFile(settings: object): ClaudeSettingsFile {
  const path = join(ensureInstanceDir(), `${randomBytes(8).toString("hex")}.json`);
  writeFileSync(path, JSON.stringify(settings), { flag: "wx", mode: 0o600 });
  let disposed = false;
  return {
    path,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unlinkSync(path);
      } catch {
        /* already gone */
      }
    },
  };
}

/** An instance dir with no readable owner.json is left alone this long (it may be being created). */
const OWNERLESS_GRACE_MS = 60 * 60 * 1000;

/**
 * Remove the settings left by daemons that are provably gone (see
 * {@link ownerIsGone}): another daemon sharing this data dir keeps its live
 * files, and so does this one. Safe even if an old CLI is still running: it
 * read its file when it started. Returns how many files were removed.
 */
export function sweepClaudeSettingsFiles(): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(CLAUDE_SETTINGS_DIR);
  } catch {
    return 0;
  }
  for (const name of names) {
    const path = join(CLAUDE_SETTINGS_DIR, name);
    if (path === instanceDir) continue;
    try {
      const st = statSync(path);
      if (!st.isDirectory()) {
        // The earlier flat layout, `<pid>-<random>.json`: by pid alone.
        const pid = Number(name.split("-")[0]);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && ownerIsGone({ pid })) {
          unlinkSync(path);
          removed++;
        }
        continue;
      }
      let owner: InstanceOwner | undefined;
      try {
        owner = JSON.parse(readFileSync(join(path, "owner.json"), "utf-8")) as InstanceOwner;
      } catch {
        owner = undefined;
      }
      const gone = owner && Number.isInteger(owner.pid) ? owner.pid !== process.pid && ownerIsGone(owner) : Date.now() - st.mtimeMs > OWNERLESS_GRACE_MS;
      if (!gone) continue;
      removed += readdirSync(path).filter((f) => f !== "owner.json").length;
      rmSync(path, { recursive: true, force: true });
    } catch {
      /* raced, or not ours to remove */
    }
  }
  return removed;
}
