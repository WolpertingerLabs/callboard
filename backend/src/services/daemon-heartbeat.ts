/**
 * Daemon heartbeat — when was the previous process last known alive?
 *
 * A restart, crash or power loss gives no notice, so the boot that finds a
 * run left registered (`interrupted-runs.ts`) cannot know when that run was
 * cut off. This file answers it to within one interval: the daemon rewrites
 * `DATA_DIR/daemon-heartbeat.json` every 60 s, and once more as a graceful
 * shutdown begins, and the next boot reads the previous value before writing
 * its own.
 *
 * Provider-agnostic, and it costs the boot one small read rather than a
 * transcript read per cut-off chat.
 *
 * File: { pid, bootedAt, lastAliveAt } (ISO times).
 */
import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { DATA_DIR } from "../utils/paths.js";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("daemon-heartbeat");

/** When this process booted (ms) — captured at module load, before any run can start. */
export const BOOT_AT = Date.now();

export const HEARTBEAT_INTERVAL_MS = 60_000;

export interface DaemonHeartbeat {
  pid?: number;
  bootedAt?: string;
  lastAliveAt?: string;
}

function heartbeatPath(): string {
  return join(DATA_DIR, "daemon-heartbeat.json");
}

let previous: DaemonHeartbeat | null | undefined;

/**
 * The previous process's last heartbeat, or null when there is none (first
 * boot, unreadable file). Read once, on first call, and memoised; this
 * process's first write reads it first, so the answer is always the previous
 * process's, never this one's.
 */
export function readPreviousHeartbeat(): DaemonHeartbeat | null {
  if (previous !== undefined) return previous;
  previous = null;
  try {
    const path = heartbeatPath();
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const p = parsed as Record<string, unknown>;
        previous = {
          ...(typeof p.pid === "number" && { pid: p.pid }),
          ...(typeof p.bootedAt === "string" && { bootedAt: p.bootedAt }),
          ...(typeof p.lastAliveAt === "string" && !Number.isNaN(Date.parse(p.lastAliveAt)) && { lastAliveAt: p.lastAliveAt }),
        };
      }
    }
  } catch (err) {
    log.warn(`Could not read the previous daemon heartbeat: ${err instanceof Error ? err.message : err}`);
  }
  return previous;
}

/** Record that this process is alive now. Never throws. */
export function writeHeartbeat(): void {
  readPreviousHeartbeat();
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    const beat: DaemonHeartbeat = { pid: process.pid, bootedAt: new Date(BOOT_AT).toISOString(), lastAliveAt: new Date().toISOString() };
    atomicWriteFileSync(heartbeatPath(), JSON.stringify(beat), { fsync: false });
  } catch (err) {
    log.warn(`Could not write the daemon heartbeat: ${err instanceof Error ? err.message : err}`);
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Write now and every `intervalMs` after. Unref'd, so it never holds the process open. Idempotent. */
export function startDaemonHeartbeat(intervalMs: number = HEARTBEAT_INTERVAL_MS): void {
  if (timer) return;
  writeHeartbeat();
  timer = setInterval(writeHeartbeat, intervalMs);
  timer.unref?.();
}

/** Tests only. */
export function resetDaemonHeartbeatForTesting(): void {
  if (timer) clearInterval(timer);
  timer = null;
  previous = undefined;
}
