/**
 * Provider subprocesses that outlive the daemon — find them, and stop them
 * before a cut-off chat is resumed.
 *
 * A daemon killed without warning (SIGKILL, a crash, the OOM killer) leaves
 * its Claude Code / Codex CLI processes running, re-parented to init. Such an
 * orphan keeps executing the tool call it was in, and keeps writing to the
 * session's transcript. Resuming the chat while it lives runs the same work
 * twice, concurrently, and forks the transcript. (A graceful shutdown is
 * different: the SDK's exit hook SIGTERMs the CLI, which takes its tool tree
 * down and exits within seconds.)
 *
 * ## Recording a spawn
 *
 * Every provider spawn gets a random marker in its environment
 * ({@link RUN_MARKER_ENV}; `claude.ts` sets it on each query's `env`, which
 * both the Claude SDK and the Codex SDK hand to the CLI). {@link watchProviderProcess}
 * then finds the daemon's child carrying that marker and records, on the
 * chat, its pid plus a fingerprint: the kernel start time (`/proc/<pid>/stat`
 * field 22), the machine's boot id, and the marker itself.
 *
 * The marker is used rather than replacing the SDK's spawn
 * (`spawnClaudeCodeProcess`): the SDK's own spawn also keeps the CLI's stderr
 * tail for its error messages and orders `exit` after stderr closes, and the
 * Codex SDK has no spawn hook at all.
 *
 * ## Recognising an orphan
 *
 * At boot a recorded process is the previous run's only when **all** of these
 * hold: the machine has not rebooted (same boot id), the pid exists, its start
 * time is the recorded one, and its environment carries the recorded marker.
 * A reused pid fails the start-time check and the marker check, so an
 * unrelated process is never signalled. The process (and anything else still
 * carrying its marker: the tool commands it started, which inherit the
 * environment) is sent SIGTERM, then SIGKILL after a bounded wait; identity
 * is re-checked before every signal.
 *
 * ## Where this cannot see
 *
 * Linux only (`/proc`). Elsewhere nothing is recorded. pi runs in the daemon
 * itself, so no pi agent can outlive it, though a tool command pi started can,
 * and pi's tools take the daemon's environment rather than a marker. For a
 * chat with no record, `interrupted-runs.ts` falls back to a conservative
 * rule: no auto-continue after an unclean shutdown, or while its transcript
 * has been written since this boot, and a warning on the Review list.
 */
import { readFileSync, readdirSync, existsSync } from "fs";
import { randomUUID } from "crypto";
import { createLogger } from "../utils/logger.js";

const log = createLogger("provider-process");

/** The env var every provider spawn carries: a fresh random value per spawn. */
export const RUN_MARKER_ENV = "CALLBOARD_RUN_MARKER";

// A daemon started from inside a chat's tool (an agent running `callboard
// restart`) inherits that run's marker. It is not this process's own, and must
// not leak to children spawned with the daemon's environment.
delete process.env[RUN_MARKER_ENV];

/** A provider subprocess as recorded on the chat (`Chat.runProcess`). */
export interface ProviderProcessRecord {
  pid: number;
  /** Kernel start time, `/proc/<pid>/stat` field 22 (clock ticks since boot). */
  startTime: string;
  /** `/proc/sys/kernel/random/boot_id` when it was recorded. */
  bootId?: string;
  /** The {@link RUN_MARKER_ENV} value it was spawned with. */
  marker: string;
}

export function newRunMarker(): string {
  return randomUUID();
}

/** Whether this platform lets us record and recognise processes. */
export function processTrackingAvailable(): boolean {
  return process.platform === "linux" && existsSync("/proc/self/stat");
}

let bootIdCache: string | null | undefined;

/** This machine's boot id, or null when unknown. */
export function currentBootId(): string | null {
  if (bootIdCache !== undefined) return bootIdCache;
  try {
    bootIdCache = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    bootIdCache = null;
  }
  return bootIdCache;
}

/** Fields of `/proc/<pid>/stat` after the command name (which may itself hold spaces and parens). */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    // Field 3 (state) is the first after ")".
    return stat
      .slice(close + 2)
      .trim()
      .split(/\s+/);
  } catch {
    return null;
  }
}

/** Kernel start time of `pid` (stat field 22), or null when it is gone or unreadable. */
export function processStartTime(pid: number): string | null {
  const fields = statFields(pid);
  // fields[0] is field 3, so field 22 is fields[19].
  return fields && fields.length > 19 ? fields[19] : null;
}

/** Parent pid of `pid` (stat field 4), or null. */
function parentPid(pid: number): number | null {
  const fields = statFields(pid);
  const ppid = fields ? Number(fields[1]) : NaN;
  return Number.isInteger(ppid) ? ppid : null;
}

/** Whether `pid` is a zombie (stat field 3 = Z): exited, not yet reaped. */
function isZombie(pid: number): boolean {
  return statFields(pid)?.[0] === "Z";
}

/** Whether `pid`'s environment carries `marker`. False when unreadable (another user's process). */
export function environHasMarker(pid: number, marker: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`${RUN_MARKER_ENV}=${marker}`);
  } catch {
    return false;
  }
}

/** Direct children of this process. */
function ownChildren(): number[] {
  const out = new Set<number>();
  try {
    for (const tid of readdirSync("/proc/self/task")) {
      try {
        for (const p of readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim().split(/\s+/)) if (p) out.add(Number(p));
      } catch {
        // A thread that exited, or a kernel without the children file.
      }
    }
  } catch {
    // No /proc/self/task.
  }
  if (out.size === 0) {
    // Kernels built without CONFIG_PROC_CHILDREN: scan for our ppid.
    for (const pid of allPids()) if (parentPid(pid) === process.pid) out.add(pid);
  }
  return [...out];
}

function allPids(): number[] {
  try {
    return readdirSync("/proc")
      .filter((n) => /^\d+$/.test(n))
      .map(Number);
  } catch {
    return [];
  }
}

/** This daemon's child spawned with `marker`, fingerprinted — or null when there is none (yet). */
export function findOwnChildWithMarker(marker: string): ProviderProcessRecord | null {
  for (const pid of ownChildren()) {
    if (!environHasMarker(pid, marker)) continue;
    const startTime = processStartTime(pid);
    if (!startTime) continue;
    const bootId = currentBootId();
    return { pid, startTime, ...(bootId && { bootId }), marker };
  }
  return null;
}

/**
 * True when `rec` still names a live process: same machine boot, the pid
 * exists with the recorded start time, and it carries the recorded marker.
 * Any mismatch — a reboot, a reused pid, a process of another user — is false.
 */
export function isRecordedProcessAlive(rec: ProviderProcessRecord): boolean {
  if (!processTrackingAvailable()) return false;
  if (!Number.isInteger(rec.pid) || rec.pid <= 1 || rec.pid === process.pid) return false;
  const bootId = currentBootId();
  if (rec.bootId && bootId && rec.bootId !== bootId) return false;
  if (processStartTime(rec.pid) !== rec.startTime) return false;
  if (isZombie(rec.pid)) return false;
  return environHasMarker(rec.pid, rec.marker);
}

/** This process and its ancestors: never signalled, whatever their environment says. */
function selfAndAncestors(): Set<number> {
  const out = new Set<number>([process.pid]);
  let pid: number | null = process.ppid;
  for (let i = 0; pid && pid > 1 && i < 64 && !out.has(pid); i++) {
    out.add(pid);
    pid = parentPid(pid);
  }
  return out;
}

/** Every live process carrying `marker` (the recorded CLI and the tool commands it started), minus us and our ancestors. */
function processesWithMarker(marker: string): { pid: number; startTime: string }[] {
  const skip = selfAndAncestors();
  const out: { pid: number; startTime: string }[] = [];
  for (const pid of allPids()) {
    if (skip.has(pid) || isZombie(pid) || !environHasMarker(pid, marker)) continue;
    const startTime = processStartTime(pid);
    if (startTime) out.push({ pid, startTime });
  }
  return out;
}

function signal(pid: number, startTime: string, marker: string, sig: NodeJS.Signals): void {
  // Identity again, immediately before the signal.
  if (processStartTime(pid) !== startTime || !environHasMarker(pid, marker)) return;
  try {
    process.kill(pid, sig);
  } catch {
    // Already gone, or not ours to signal.
  }
}

export interface TerminateOptions {
  /** How long SIGTERM gets before SIGKILL. */
  graceMs?: number;
  /** Poll interval while waiting. */
  pollMs?: number;
}

/**
 * Stop a recorded orphan and everything still carrying its marker: SIGTERM,
 * then SIGKILL for whatever is left after `graceMs`. Resolves true once
 * nothing carrying the marker is alive, false if something survived SIGKILL
 * (another user's process, uninterruptible sleep). Never signals a process
 * whose start time or marker don't match.
 */
export async function terminateOrphan(rec: ProviderProcessRecord, opts: TerminateOptions = {}): Promise<boolean> {
  const graceMs = opts.graceMs ?? 15_000;
  const pollMs = opts.pollMs ?? 250;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const remaining = () => processesWithMarker(rec.marker);

  // The recorded CLI first: on SIGTERM it takes its own tool tree down.
  if (isRecordedProcessAlive(rec)) signal(rec.pid, rec.startTime, rec.marker, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isRecordedProcessAlive(rec)) break;
    await sleep(pollMs);
  }
  // Anything still carrying the marker: the CLI if it ignored SIGTERM, or a
  // tool command it left behind.
  for (const p of remaining()) signal(p.pid, p.startTime, rec.marker, p.pid === rec.pid ? "SIGKILL" : "SIGTERM");
  const second = Date.now() + Math.min(graceMs, 5_000);
  while (Date.now() < second && remaining().length) await sleep(pollMs);
  for (const p of remaining()) signal(p.pid, p.startTime, rec.marker, "SIGKILL");
  const last = Date.now() + 2_000;
  while (Date.now() < last && remaining().length) await sleep(pollMs);
  const left = remaining();
  if (left.length) log.warn(`Processes from a previous run survived SIGKILL: ${left.map((p) => p.pid).join(", ")}`);
  return left.length === 0;
}

export interface WatchOptions {
  /** How long to look for the spawned child. */
  findTimeoutMs?: number;
  pollMs?: number;
}

/**
 * After a spawn with `marker`, find the child and hand its record to
 * `onFound` (once). Stops looking when `keepLooking()` turns false (the run
 * ended) or after `findTimeoutMs`. A no-op where processes can't be tracked.
 */
export function watchProviderProcess(marker: string, onFound: (rec: ProviderProcessRecord) => void, keepLooking: () => boolean, opts: WatchOptions = {}): void {
  if (!processTrackingAvailable()) return;
  const findTimeoutMs = opts.findTimeoutMs ?? 30_000;
  const pollMs = opts.pollMs ?? 200;
  const deadline = Date.now() + findTimeoutMs;
  const tick = () => {
    try {
      if (!keepLooking()) return;
      const rec = findOwnChildWithMarker(marker);
      if (rec) {
        onFound(rec);
        return;
      }
    } catch (err) {
      log.warn(`Looking for a provider process failed: ${err instanceof Error ? err.message : err}`);
      return;
    }
    if (Date.now() < deadline) setTimeout(tick, pollMs).unref?.();
  };
  setTimeout(tick, 0).unref?.();
}
