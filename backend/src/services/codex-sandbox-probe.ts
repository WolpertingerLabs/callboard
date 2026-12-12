/**
 * Can this Codex binary run a Callboard permission profile on this host?
 *
 * Codex enforces a profile's `none` entries (Callboard's protected control
 * paths, protected-paths.ts) with its bwrap-based filesystem sandbox. Where
 * bwrap can't start (Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1`,
 * some containers), profile mode fails the whole session at `thread/start`
 * ("fs sandbox helper failed"), where the legacy `--sandbox` tiers fail only
 * when a command runs (measured on codex-cli 0.172.0 and 0.177.3). So before a chat uses a
 * profile, the binary runs one — `codex sandbox` with the same profile shape,
 * reading a file under a `none` entry, which must fail — and the answer is
 * cached per binary for the daemon's life (until {@link resetCodexSandboxProbe},
 * which engine status' Recheck calls). A timed-out probe is retried after
 * {@link PROBE_TIMEOUT_RETRY_MS}.
 *
 * On failure the chat falls back to the legacy tier with `view_image` off,
 * which is logged and shown in engine status: shell commands and `apply_patch`
 * in that fallback can reach protected files (README).
 *
 * The probe runs with a private, empty `CODEX_HOME` (not under `/tmp`, which
 * Codex refuses for its helper aliases), so it tests the host and the binary,
 * not the user's config. A managed `requirements.toml` that forbids the
 * profile isn't seen here; the chat itself reports that.
 */
import { spawn } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { DATA_DIR } from "../utils/paths.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("codex-sandbox-probe");
const require = createRequire(import.meta.url);

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** The profile name Callboard defines with `-c` for every confined Codex run. */
export const CODEX_PROFILE_NAME = "callboard_managed";

export interface CodexSandboxProbeResult {
  /** The binary can run a permission profile here. */
  supported: boolean;
  /** One line for logs and engine status. */
  detail: string;
  /** When the probe ran (ISO). */
  checkedAt: string;
  /** The probe timed out: an answer about a slow machine, not about the sandbox, so it is retried later. */
  timedOut?: boolean;
}

/** How long a timed-out probe's answer stands before the next session probes again. */
export const PROBE_TIMEOUT_RETRY_MS = 60_000;

/** Per binary: the probe, and (for a timed-out one) when its answer expires. */
const cache = new Map<string, { pending: Promise<CodexSandboxProbeResult>; expiresAt?: number }>();

/** The last confined Codex chat that couldn't get the profile, and why (engine status). */
let lastUnprotectedChat: { reason: string; at: string } | undefined;

/** Record that a chat ran on the legacy tier because its writable locations couldn't be made swap-safe. */
export function recordUnprotectedCodexChat(reason: string): void {
  lastUnprotectedChat = { reason, at: new Date().toISOString() };
}

/** The last such chat since the daemon started (or the last reset), if any. */
export function lastUnprotectedCodexChat(): { reason: string; at: string } | undefined {
  return lastUnprotectedChat;
}

/** Forget every cached answer (engine status Recheck, tests). */
export function resetCodexSandboxProbe(): void {
  cache.clear();
  lastUnprotectedChat = undefined;
}

/** The command that runs `binary` (an override path), or the bundled CLI when absent. */
function command(binary: string | undefined): { cmd: string; prefix: string[] } {
  if (binary) return { cmd: binary, prefix: [] };
  try {
    return { cmd: process.execPath, prefix: [join(dirname(require.resolve("@openai/codex/package.json")), "bin", "codex.js")] };
  } catch {
    return { cmd: "codex", prefix: [] };
  }
}

/** Cache key: the binary and its mtime, so a replaced binary is probed again. */
function cacheKey(binary: string | undefined): string {
  if (!binary) return "bundled";
  try {
    return `${binary}@${statSync(binary).mtimeMs}`;
  } catch {
    return binary;
  }
}

/** Injected in tests. */
export interface ProbeDeps {
  run?: (cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<ProbeRun>;
  probeDir?: string;
  timeoutMs?: number;
  /** Default {@link PROBE_TIMEOUT_RETRY_MS}. */
  retryAfterMs?: number;
}

export interface ProbeRun {
  code: number | null;
  stderr: string;
  timedOut?: boolean;
}

/** The probe's command exits 3 when it could read the `none` file: the profile ran but didn't deny. */
const READ_THROUGH_EXIT = 3;

function defaultRun(cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }, timeoutMs: number): Promise<ProbeRun> {
  return new Promise((resolve) => {
    let stderr = "";
    let done = false;
    // Its own process group, so a timeout kills the whole tree: the node
    // wrapper (codex.js), the native codex behind it, and the sandboxed child.
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "ignore", "pipe"], detached: true });
    const finish = (code: number | null, timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stderr, ...(timedOut && { timedOut: true }) });
    };
    const timer = setTimeout(() => {
      stderr += "timed out";
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      finish(null, true);
    }, timeoutMs);
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 4096) stderr += c.toString();
    });
    child.on("error", (e) => {
      stderr += e.message;
      finish(null);
    });
    child.on("exit", (code) => finish(code));
  });
}

/**
 * The probe's command, run inside the profile: succeeds only when the `none`
 * file can't be read (a no-op succeeding isn't enough: a profile that runs but
 * doesn't deny must not pass).
 */
export function probeCommand(blockedFile: string): string[] {
  return ["sh", "-c", `cat "$1" >/dev/null 2>&1 && exit ${READ_THROUGH_EXIT}; exit 0`, "sh", blockedFile];
}

/** The `-c` arguments of the probe's profile: the same shape a chat gets. */
export function probeProfileArgs(blocked: string): string[] {
  return [
    "-c",
    `default_permissions=${JSON.stringify(CODEX_PROFILE_NAME)}`,
    "-c",
    `permissions.${CODEX_PROFILE_NAME}.extends=":workspace"`,
    "-c",
    `permissions.${CODEX_PROFILE_NAME}.network={enabled=false}`,
    "-c",
    `permissions.${CODEX_PROFILE_NAME}.filesystem={${JSON.stringify(blocked)}="none"}`,
  ];
}

/** Whether `binary` (an override path; absent = bundled) can run a profile here. Cached. */
export function probeCodexSandboxProfile(binary: string | undefined, deps: ProbeDeps = {}): Promise<CodexSandboxProbeResult> {
  // Tests: the node setup pins the answer, so no snapshot or assertion depends
  // on whether the machine running the suite can start bwrap. Only under
  // Vitest, and never when a runner is injected (this module's own tests).
  const pinned = process.env.VITEST ? process.env.CALLBOARD_TEST_CODEX_SANDBOX_PROBE : undefined;
  if (pinned && !deps.run)
    return Promise.resolve({ supported: pinned === "supported", detail: "pinned by the test setup", checkedAt: new Date(0).toISOString() });
  const key = cacheKey(binary);
  const cached = cache.get(key);
  let pending = cached && (cached.expiresAt === undefined || Date.now() < cached.expiresAt) ? cached.pending : undefined;
  if (!pending) {
    pending = (async (): Promise<CodexSandboxProbeResult> => {
      const dir = deps.probeDir ?? join(DATA_DIR, "run", "codex-sandbox-probe");
      const home = join(dir, "codex-home");
      const blocked = join(dir, "blocked");
      const blockedFile = join(blocked, "probe.txt");
      try {
        for (const d of [home, blocked]) mkdirSync(d, { recursive: true, mode: 0o700 });
        writeFileSync(blockedFile, "callboard sandbox probe\n", { mode: 0o600 });
      } catch (err) {
        return {
          supported: false,
          detail: `could not prepare the probe directory (${(err as NodeJS.ErrnoException).code ?? "error"})`,
          checkedAt: new Date().toISOString(),
        };
      }
      const { cmd, prefix } = command(binary);
      const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? dir, CODEX_HOME: home };
      const args = [...prefix, "sandbox", ...probeProfileArgs(blocked), "--", ...probeCommand(blockedFile)];
      const run = deps.run ?? ((c: string, a: string[], o: { cwd: string; env: Record<string, string> }) => defaultRun(c, a, o, deps.timeoutMs ?? 15_000));
      const { code, stderr, timedOut } = await run(cmd, args, { cwd: dir, env });
      const checkedAt = new Date().toISOString();
      if (code === 0) return { supported: true, detail: "Codex's filesystem sandbox runs Callboard's permission profile here", checkedAt };
      if (code === READ_THROUGH_EXIT)
        return { supported: false, detail: "Codex ran Callboard's permission profile but a `none` path stayed readable", checkedAt };
      if (timedOut) return { supported: false, detail: "Codex's sandbox probe timed out; it is tried again later", checkedAt, timedOut: true };
      // Only a short, fixed-shape reason: the first line, control characters stripped.
      const reason =
        stderr
          .split("\n")
          .find((l) => l.trim())
          ?.replace(CONTROL_CHARS, " ")
          .trim()
          .slice(0, 200) || `exit ${code ?? "(none)"}`;
      return { supported: false, detail: `Codex's filesystem sandbox can't start here (${reason})`, checkedAt };
    })();
    const entry: { pending: Promise<CodexSandboxProbeResult>; expiresAt?: number } = { pending };
    cache.set(key, entry);
    const retryAfter = deps.retryAfterMs ?? PROBE_TIMEOUT_RETRY_MS;
    void pending.then((r) => {
      // A timeout says the machine was slow, not that the sandbox can't run:
      // the next session after the backoff probes again.
      if (r.timedOut) entry.expiresAt = Date.now() + retryAfter;
      if (!r.supported)
        log.warn(
          `Codex permission profiles unavailable for ${binary ?? "the bundled Codex"}: ${r.detail}. Confined Codex chats fall back to the legacy sandbox tiers with view_image off; their shell commands and apply_patch can reach Callboard's protected control files.`,
        );
    });
  }
  return pending;
}
