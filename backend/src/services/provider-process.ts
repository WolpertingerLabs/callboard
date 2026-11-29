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
 * requirement, and identity is re-checked before every signal: SIGTERM, then
 * SIGKILL after a bounded wait, re-walking the tree from the survivors before
 * each phase. Nothing in the tree is spared: an in-tree process (a daemon a
 * tool started without detaching it) dies with the tree, as it would at a
 * graceful shutdown. A tool that drops the environment (`env -i`, `sudo`,
 * `systemd-run`) starts descendants without the marker; those are reached
 * only by the CLI's own teardown on SIGTERM — again as at a graceful shutdown.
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
import { readFile as readFileAsync, readdir as readdirAsync } from "fs/promises";
import { randomUUID } from "crypto";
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

// ── The kill path: asynchronous throughout ──────────────────────────
//
// `terminateOrphan` is started from the boot sweep, before `listen`. Nothing
// in it reads synchronously: every /proc read goes through the thread pool
// and is bounded by a timeout, so no process state (a target stuck holding
// its memory lock, say) can stall the daemon's boot. It reads only /proc,
// never a path another process's environment names.

// A read that doesn't answer in time is *unknown*, never "gone": reading
// `/proc/<pid>/environ` takes the target's mmap lock, so it blocks on exactly
// the process most likely to still be working (stuck in a page fault on NFS,
// heavy swap). Every caller treats unknown as alive — the chat stays refused
// (fail closed). And since a blocked read holds a libuv thread-pool thread
// until the kernel answers, at most {@link PROC_READS_IN_FLIGHT} are ever
// outstanding, counting stuck ones: the rest of the daemon's `fs` keeps the
// other threads (the pool is 4 by default).

/** How long one /proc read (queueing included) may take before it is unknown. */
const PROC_READ_TIMEOUT_MS = 2_000;
/** Most /proc reads outstanding at once, stuck ones included. */
const PROC_READS_IN_FLIGHT = 2;

/** Thrown by {@link readProc} when a read did not answer in time. */
class ProcReadUnknown extends Error {
  constructor(path: string) {
    super(`No answer reading ${path} within ${procReader.timeoutMs} ms`);
  }
}

const procReader = {
  read: (path: string): Promise<string> => readFileAsync(path, "utf8"),
  timeoutMs: PROC_READ_TIMEOUT_MS,
};

/** Tests only: replace how /proc is read (a slow read), or restore it with `null`. */
export function setProcReaderForTesting(override: { read?: (path: string) => Promise<string>; timeoutMs?: number } | null): void {
  procReader.read = override?.read ?? ((path) => readFileAsync(path, "utf8"));
  procReader.timeoutMs = override?.timeoutMs ?? PROC_READ_TIMEOUT_MS;
}

let inFlight = 0;
const waiting: (() => void)[] = [];

/**
 * A /proc file's contents; null when it doesn't exist or can't be read
 * (the process is gone, or isn't ours). Throws {@link ProcReadUnknown} when
 * no answer came in time — including time spent waiting for a free slot.
 */
async function readProc(path: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gaveUp = false;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve("timeout");
    }, procReader.timeoutMs);
    timer.unref?.();
  });
  const attempt = (async (): Promise<string | null> => {
    if (inFlight >= PROC_READS_IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
    // Nobody is waiting for it any more: don't take a thread for nothing.
    if (gaveUp) {
      waiting.shift()?.();
      return null;
    }
    inFlight++;
    try {
      return await procReader.read(path).catch(() => null);
    } finally {
      // The slot is held until the read itself returns, however long after
      // the caller gave up on it.
      inFlight--;
      waiting.shift()?.();
    }
  })();
  try {
    const result = await Promise.race([attempt, timeout]);
    if (result === "timeout") throw new ProcReadUnknown(path);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const isUnknown = (err: unknown) => err instanceof ProcReadUnknown;

interface ProcInfo {
  ppid: number;
  state: string;
  startTime: string;
}

async function procInfo(pid: number): Promise<ProcInfo | null> {
  const stat = await readProc(`/proc/${pid}/stat`);
  if (!stat) return null;
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const f = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const ppid = Number(f[1]);
  if (f.length <= 19 || !Number.isInteger(ppid)) return null;
  return { state: f[0], ppid, startTime: f[19] };
}

async function hasMarker(pid: number, marker: string): Promise<boolean> {
  const env = await readProc(`/proc/${pid}/environ`);
  return !!env && env.split("\0").includes(`${RUN_MARKER_ENV}=${marker}`);
}

async function allPidsAsync(): Promise<number[]> {
  try {
    return (await readdirAsync("/proc")).filter((n) => /^\d+$/.test(n)).map(Number);
  } catch {
    return [];
  }
}

/** {@link isRecordedProcessAlive}, without a synchronous read. */
export async function isRecordedProcessAliveAsync(rec: ProviderProcessRecord): Promise<boolean> {
  if (!processTrackingAvailable()) return false;
  if (!Number.isInteger(rec.pid) || rec.pid <= 1 || rec.pid === process.pid) return false;
  const bootId = currentBootId();
  if (rec.bootId && bootId && rec.bootId !== bootId) return false;
  try {
    const info = await procInfo(rec.pid);
    if (!info || info.state === "Z" || info.startTime !== rec.startTime) return false;
    return await hasMarker(rec.pid, rec.marker);
  } catch (err) {
    // Unknown counts as alive: the chat stays refused.
    if (isUnknown(err)) return true;
    throw err;
  }
}

/** This process and its ancestors: never signalled, whatever their environment says. */
async function selfAndAncestorsAsync(): Promise<Set<number>> {
  const out = new Set<number>([process.pid]);
  let pid: number | null = process.ppid;
  for (let i = 0; pid && pid > 1 && i < 64 && !out.has(pid); i++) {
    out.add(pid);
    pid = (await procInfo(pid).catch(() => null))?.ppid ?? null;
  }
  return out;
}

interface TreeMember {
  pid: number;
  startTime: string;
}

/**
 * The live processes at and below `roots`, walking parent pids down from them
 * — fingerprinted, keeping only those that carry the run's marker, and never
 * this process or its ancestors.
 *
 * Selection is by the tree, never by the marker: a process that left the tree
 * before the crash (`setsid`, `nohup`, a double fork — re-parented to init)
 * still carries the marker, and is left alone exactly as a graceful shutdown
 * leaves it. That includes a daemon a chat started, and that daemon's runs.
 */
async function treeBelow(roots: number[], marker: string): Promise<{ members: TreeMember[]; unknown: number }> {
  const pids = await allPidsAsync();
  const infos = new Map<number, ProcInfo>();
  await Promise.all(
    pids.map(async (pid) => {
      // A stat with no answer can't be placed in any tree; the recorded CLI
      // itself is covered regardless (terminateOrphan checks it last).
      const info = await procInfo(pid).catch(() => null);
      if (info) infos.set(pid, info);
    }),
  );
  const children = new Map<number, number[]>();
  for (const [pid, info] of infos) {
    const list = children.get(info.ppid);
    if (list) list.push(pid);
    else children.set(info.ppid, [pid]);
  }
  const skip = await selfAndAncestorsAsync();
  const seen = new Set<number>();
  const queue = roots.filter((r) => infos.has(r));
  const tree: number[] = [];
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    tree.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  const out: TreeMember[] = [];
  let unknown = 0;
  await Promise.all(
    tree.map(async (pid) => {
      const info = infos.get(pid)!;
      if (skip.has(pid) || info.state === "Z") return;
      try {
        if (!(await hasMarker(pid, marker))) return;
      } catch (err) {
        if (!isUnknown(err)) return;
        // In the tree, marker unknown: still a target. It is never signalled
        // while unverified (signals need a positive identity check), and
        // `stillAlive` counts it alive while unknown — so it keeps the kill
        // from reporting "gone", across every later walk, even once it has
        // been re-parented out of the tree. If it becomes readable and
        // carries the marker, it is signalled like any other member.
        unknown++;
      }
      out.push({ pid, startTime: info.startTime });
    }),
  );
  return { members: out, unknown };
}

/** Members still alive and still the same process (start time and marker). Unknown counts as alive. */
async function stillAlive(members: TreeMember[], marker: string): Promise<TreeMember[]> {
  const alive = await Promise.all(
    members.map(async (m) => {
      try {
        const info = await procInfo(m.pid);
        return !!info && info.state !== "Z" && info.startTime === m.startTime && (await hasMarker(m.pid, marker));
      } catch (err) {
        if (isUnknown(err)) return true;
        throw err;
      }
    }),
  );
  return members.filter((_, i) => alive[i]);
}

/**
 * The targets for the next phase: whatever is still alive of the targets so
 * far, plus anything those survivors have forked since (a test runner starting
 * workers during the grace period). Still bounded by the tree.
 */
async function rewalk(targets: TreeMember[], marker: string): Promise<{ members: TreeMember[]; unknown: number }> {
  const alive = await stillAlive(targets, marker);
  if (!alive.length) return { members: [], unknown: 0 };
  const byPid = new Map(alive.map((m) => [m.pid, m]));
  const below = await treeBelow(
    alive.map((a) => a.pid),
    marker,
  );
  for (const m of below.members) if (!byPid.has(m.pid)) byPid.set(m.pid, m);
  return { members: [...byPid.values()], unknown: below.unknown };
}

export interface TerminateOptions {
  /** How long SIGTERM gets before SIGKILL. */
  graceMs?: number;
  /** Poll interval while waiting. */
  pollMs?: number;
  /** Tests only: how a signal is sent (default `process.kill`). */
  sendSignal?: (pid: number, sig: NodeJS.Signals) => void;
}

/**
 * Stop a recorded orphan and the processes in its tree: SIGTERM the CLI (which
 * takes its own tool tree down, as at a graceful shutdown), then SIGTERM and
 * finally SIGKILL whatever is left of the tree — re-walked before each phase
 * from the survivors, so it stays bounded by the tree. Resolves true only
 * once every process it targeted is gone, false if any survived (SIGKILL
 * can't reach uninterruptible sleep), so the chat stays unresumable rather
 * than resume beside it. Never signals a process outside the tree, or one
 * whose start time or marker no longer match.
 */
export async function terminateOrphan(rec: ProviderProcessRecord, opts: TerminateOptions = {}): Promise<boolean> {
  const graceMs = opts.graceMs ?? 15_000;
  const pollMs = opts.pollMs ?? 250;
  const send = opts.sendSignal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const signal = async (m: TreeMember, sig: NodeJS.Signals) => {
    // Identity again, immediately before the signal — positively: an
    // unknown answer is not grounds to signal.
    try {
      const info = await procInfo(m.pid);
      if (!info || info.state === "Z" || info.startTime !== m.startTime || !(await hasMarker(m.pid, rec.marker))) return;
    } catch {
      return;
    }
    try {
      send(m.pid, sig);
    } catch {
      // Already gone, or not ours to signal.
    }
  };
  const waitUntilGone = async (members: TreeMember[], ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end && (await stillAlive(members, rec.marker)).length) await sleep(pollMs);
  };
  if (!(await isRecordedProcessAliveAsync(rec))) return true;
  // The recorded CLI itself, always among the targets checked at the end —
  // even if its own stat went unanswered when the tree was walked.
  const cli: TreeMember = { pid: rec.pid, startTime: rec.startTime };
  const withCli = (members: TreeMember[]) => (members.some((m) => m.pid === cli.pid) ? members : [cli, ...members]);

  // The tree before anything is signalled: once the CLI dies its children are
  // re-parented, and could no longer be told from processes that left on purpose.
  let walk = await treeBelow([rec.pid], rec.marker);
  let targets = withCli(walk.members);
  await signal(cli, "SIGTERM");
  await waitUntilGone([cli], graceMs);

  walk = await rewalk(targets, rec.marker);
  targets = withCli(walk.members);
  for (const m of targets) await signal(m, m.pid === rec.pid ? "SIGKILL" : "SIGTERM");
  await waitUntilGone(targets, Math.min(graceMs, 5_000));

  walk = await rewalk(targets, rec.marker);
  targets = withCli(walk.members);
  for (const m of targets) await signal(m, "SIGKILL");
  await waitUntilGone(targets, 2_000);

  // Fail closed: anything still alive, or not known to be gone, is "not gone".
  // Unverified members are among the targets (see treeBelow), so this covers them.
  const left = await stillAlive(targets, rec.marker);
  if (left.length) log.warn(`Processes from a previous run survived SIGKILL (or could not be checked): ${left.map((p) => p.pid).join(", ")}`);
  if (walk.unknown) log.warn(`${walk.unknown} process(es) in a previous run's tree could not be checked`);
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
