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
 * unrelated process is never signalled.
 *
 * What is then signalled is the CLI's own process tree, snapshotted by walking
 * parent pids down from it before the first signal — never "everything
 * carrying the marker". The marker is inherited by whatever a chat's tools
 * start, including processes deliberately detached from the tree (`setsid`,
 * `nohup`: a dev daemon an agent started, and that daemon's own runs), and it
 * can't be scrubbed from `/proc/<pid>/environ`. Those are left alone, exactly
 * as a graceful shutdown leaves them. Within the tree the marker is an extra
 * requirement, a Callboard daemon (and its ancestors) is never signalled, and
 * identity is re-checked before every signal: SIGTERM, then SIGKILL after a
 * bounded wait.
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
import { join } from "path";
import { createLogger } from "../utils/logger.js";

const log = createLogger("provider-process");

/** The env var every provider spawn carries: a fresh random value per spawn. */
export const RUN_MARKER_ENV = "CALLBOARD_RUN_MARKER";

// A daemon started from inside a chat's tool (an agent running `callboard
// restart`, or starting a dev daemon) inherits that run's marker. It is not
// this process's own, so it must not leak to children spawned with the
// daemon's environment. This only changes `process.env`: `/proc/self/environ`
// keeps the value it was started with, which is why the marker is never used
// to *select* processes — see {@link terminateOrphan}.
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

/** pid → parent pid for every process, read once. */
function parentMap(): Map<number, number> {
  const out = new Map<number, number>();
  for (const pid of allPids()) {
    const ppid = parentPid(pid);
    if (ppid !== null) out.set(pid, ppid);
  }
  return out;
}

/** `root` and every process below it, walking parent pids down from it. */
function descendantsOf(root: number, parents: Map<number, number> = parentMap()): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parents) {
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** The environment `pid` started with, or null when unreadable. */
function environOf(pid: number): Map<string, string> | null {
  try {
    const env = new Map<string, string>();
    for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
    return env;
  } catch {
    return null;
  }
}

/**
 * Whether `pid` is itself a Callboard daemon: its data directory (from its own
 * environment) names it in `daemon-heartbeat.json` or `callboard.pid`. A
 * daemon a chat started is never signalled, whatever tree it sits in.
 */
export function isCallboardDaemon(pid: number): boolean {
  const env = environOf(pid);
  if (!env) return false;
  const dataDir = env.get("CALLBOARD_DATA_DIR") || (env.get("HOME") ? join(env.get("HOME")!, ".callboard") : null);
  if (!dataDir) return false;
  try {
    const beat = JSON.parse(readFileSync(join(dataDir, "daemon-heartbeat.json"), "utf8")) as { pid?: unknown };
    if (beat.pid === pid) return true;
  } catch {
    // No heartbeat there.
  }
  try {
    if (Number(readFileSync(join(dataDir, "callboard.pid"), "utf8").trim()) === pid) return true;
  } catch {
    // No pid file there.
  }
  return false;
}

interface TreeMember {
  pid: number;
  startTime: string;
}

/**
 * The recorded CLI's process tree, as it is now: the CLI and everything below
 * it, each fingerprinted, keeping only processes that carry the run's marker,
 * and dropping this process and its ancestors, any Callboard daemon, and every
 * ancestor of one (a `tsx watch` wrapper around a dev daemon).
 *
 * Selection is by the tree, never by the marker: a process that left the tree
 * before the crash (`setsid`, `nohup`, a double fork — re-parented to init)
 * still carries the marker, and is left alone exactly as a graceful shutdown
 * leaves it. That includes a daemon a chat started, and that daemon's runs.
 */
function treeSnapshot(rec: ProviderProcessRecord): TreeMember[] {
  if (isCallboardDaemon(rec.pid)) return [];
  const parents = parentMap();
  const skip = selfAndAncestors();
  const tree = descendantsOf(rec.pid, parents);
  for (const pid of tree) {
    if (!isCallboardDaemon(pid)) continue;
    // Spare the daemon, and the chain between it and the CLI.
    for (let p: number | undefined = pid; p !== undefined && p !== rec.pid; p = parents.get(p)) skip.add(p);
  }
  const out: TreeMember[] = [];
  for (const pid of tree) {
    if (skip.has(pid) || isZombie(pid) || !environHasMarker(pid, rec.marker)) continue;
    const startTime = processStartTime(pid);
    if (startTime) out.push({ pid, startTime });
  }
  return out;
}

/** Members of `snapshot` still alive and still the same process (start time and marker). */
function stillAlive(snapshot: TreeMember[], marker: string): TreeMember[] {
  return snapshot.filter((m) => !isZombie(m.pid) && processStartTime(m.pid) === m.startTime && environHasMarker(m.pid, marker));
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
 * Stop a recorded orphan and the processes in its tree: SIGTERM the CLI (which
 * takes its own tool tree down, as at a graceful shutdown), then SIGTERM and
 * finally SIGKILL whatever is left of the tree as it was snapshotted before
 * the first signal. Resolves true once none of those is alive, false if
 * something survived SIGKILL (uninterruptible sleep). Never signals a process
 * outside that tree, or one whose start time or marker no longer match.
 */
export async function terminateOrphan(rec: ProviderProcessRecord, opts: TerminateOptions = {}): Promise<boolean> {
  const graceMs = opts.graceMs ?? 15_000;
  const pollMs = opts.pollMs ?? 250;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  if (!isRecordedProcessAlive(rec)) return true;

  // The tree before anything is signalled: once the CLI dies its children are
  // re-parented, and could no longer be told from processes that left on purpose.
  const snapshot = treeSnapshot(rec);
  const cli = snapshot.find((m) => m.pid === rec.pid);
  if (cli) signal(cli.pid, cli.startTime, rec.marker, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && cli && stillAlive([cli], rec.marker).length) await sleep(pollMs);

  for (const m of stillAlive(snapshot, rec.marker)) signal(m.pid, m.startTime, rec.marker, m.pid === rec.pid ? "SIGKILL" : "SIGTERM");
  const second = Date.now() + Math.min(graceMs, 5_000);
  while (Date.now() < second && stillAlive(snapshot, rec.marker).length) await sleep(pollMs);
  for (const m of stillAlive(snapshot, rec.marker)) signal(m.pid, m.startTime, rec.marker, "SIGKILL");
  const last = Date.now() + 2_000;
  while (Date.now() < last && stillAlive(snapshot, rec.marker).length) await sleep(pollMs);
  const left = stillAlive(snapshot, rec.marker);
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
