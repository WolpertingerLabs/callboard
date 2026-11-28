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
 * invalid inline layer would fail open). It is deleted when the session ends,
 * and the directory is swept at daemon startup.
 */
import { chmodSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
import { DATA_DIR } from "../utils/paths.js";

export const CLAUDE_SETTINGS_DIR = join(DATA_DIR, "run", "claude-settings");

function ensurePrivateDir(): void {
  mkdirSync(CLAUDE_SETTINGS_DIR, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by the umask and doesn't touch an existing dir.
  chmodSync(join(DATA_DIR, "run"), 0o700);
  chmodSync(CLAUDE_SETTINGS_DIR, 0o700);
}

export interface ClaudeSettingsFile {
  path: string;
  /** Delete the file. Idempotent. */
  dispose(): void;
}

/** Write `settings` to a fresh 0600 file and return its path. */
export function writeClaudeSettingsFile(settings: object): ClaudeSettingsFile {
  ensurePrivateDir();
  const path = join(CLAUDE_SETTINGS_DIR, `${process.pid}-${randomBytes(8).toString("hex")}.json`);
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

/**
 * Delete every settings file left behind by an earlier daemon (one that crashed
 * mid-session). Files are named `<pid>-…`; this process's own are kept.
 * Safe at startup even if a CLI from before is still running: it read its file
 * when it started. Returns how many were removed.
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
    // Never this daemon's own: a session may be about to spawn with it (a
    // missing file makes the CLI exit, so that would fail closed, but still fail).
    if (name.startsWith(`${process.pid}-`)) continue;
    try {
      unlinkSync(join(CLAUDE_SETTINGS_DIR, name));
      removed++;
    } catch {
      /* raced, or not ours to remove */
    }
  }
  return removed;
}
