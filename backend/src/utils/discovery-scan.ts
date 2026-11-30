/**
 * Building blocks for transcript discovery that never holds the event loop.
 *
 * Discovery walks a provider's whole transcript store — `~/.claude/projects`,
 * `$CODEX_HOME/sessions`, pi's sessions directory — and every chat-list and
 * chat-search request reaches it. It used to be synchronous (`find` through
 * `execFileSync`, then a `statSync` per file), so one request over a large or
 * slow corpus stopped the daemon for as long as the walk took: no streaming, no
 * approvals, no timers, no other client. Concurrent requests queued behind each
 * other and multiplied it.
 *
 * Each provider now builds its listing from these pieces:
 *
 *  - {@link mapLimit}: async fs work with a bounded number in flight, so a walk
 *    neither serialises on one syscall at a time nor floods libuv's pool.
 *  - {@link ScanBudget}: a cap on entries read and on wall time for the whole
 *    walk. A walk that hits either stops early and says so (`partial`), rather
 *    than running unbounded or failing.
 *  - {@link createYielder}: for the sync work that is left on the loop (header
 *    reads, path decoding, worktree resolution — all memoized, all per item),
 *    give the loop back every few milliseconds.
 *  - {@link SingleFlight}: N simultaneous requests share one walk.
 *
 * Measured (20k transcripts, eight concurrent list requests, warm page cache):
 * the sync walk held the loop for ~2 s; the async walk keeps the worst timer
 * drift around 25-35 ms. A worker thread doing the same walk was also measured
 * and was worse than async fs for the walk alone (up to ~90 ms against ~10 ms),
 * because deserializing the result still lands on the main thread.
 */

/** Limits for one discovery walk. */
export interface ScanLimits {
  /** Directory entries the walk may read before it stops (files and directories). */
  maxEntries: number;
  /** Wall-clock budget for the whole walk, in ms. */
  maxMs: number;
}

/**
 * Defaults sized well above any real corpus (a heavy device has ~10k Claude
 * transcripts) so that a normal listing is never partial, while a pathological
 * or adversarial tree still has a bound.
 */
export const DEFAULT_SCAN_LIMITS: ScanLimits = { maxEntries: 250_000, maxMs: 20_000 };

/** Mutable accounting for one walk. `reason` is set the first time a limit is hit. */
export class ScanBudget {
  private remaining: number;
  private readonly deadline: number;
  reason: string | null = null;

  constructor(readonly limits: ScanLimits = DEFAULT_SCAN_LIMITS) {
    this.remaining = limits.maxEntries;
    this.deadline = Date.now() + limits.maxMs;
  }

  /** True when the walk must stop; records why the first time. */
  get exhausted(): boolean {
    if (this.reason) return true;
    if (this.remaining <= 0) this.reason = `stopped after reading ${this.limits.maxEntries} entries`;
    else if (Date.now() > this.deadline) this.reason = `stopped after ${this.limits.maxMs} ms`;
    return this.reason !== null;
  }

  /**
   * True once the wall-clock budget is spent. For phases that have already
   * paid for their entries (stat'ing files that were listed) and must only
   * stop on time.
   */
  get overtime(): boolean {
    if (Date.now() > this.deadline) this.reason ??= `stopped after ${this.limits.maxMs} ms`;
    return Date.now() > this.deadline;
  }

  /** Entries still allowed. */
  get remainingEntries(): number {
    return Math.max(0, this.remaining);
  }

  /** Account for one entry read. Returns false (and records why) once the cap is reached. */
  take(): boolean {
    if (this.exhausted) return false;
    this.remaining--;
    return true;
  }
}

/**
 * Run `fn` over `items` with at most `limit` calls in flight, preserving order.
 * Stops starting new work once `shouldStop()` returns true; the slots it never
 * started are left `undefined`, so a caller that passes `shouldStop` filters.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      if (shouldStop?.()) return;
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Callers waiting for a turn on the loop; {@link pumpTurns} resumes one per loop iteration. */
const turnQueue: (() => void)[] = [];
let pumpScheduled = false;

function pumpTurns(): void {
  turnQueue.shift()?.();
  // A setImmediate scheduled from inside the check phase runs on the NEXT loop
  // iteration, so timers and I/O get their turn between two resumed slices.
  if (turnQueue.length > 0) setImmediate(pumpTurns);
  else pumpScheduled = false;
}

/**
 * A cooperative yield point for sync work in a loop: `await maybeYield()` is a
 * no-op until `sliceMs` has passed since this caller last had the loop, then
 * waits for a turn. Its first call always waits.
 *
 * Turns are shared across every yielder in the process and handed out one per
 * event-loop iteration. A per-caller `setImmediate` is not enough: N callers
 * that yield together all resume in the same check phase and run their slices
 * back to back — measured at ~150 ms of drift with eight concurrent listings,
 * from 8 ms slices.
 */
export function createYielder(sliceMs = 8): () => Promise<void> | undefined {
  // The first call always waits for a turn: callers that resume together (all
  // the waiters of one shared walk) must not each run a first slice back to back.
  let last = -Infinity;
  return () => {
    if (performance.now() - last < sliceMs) return undefined;
    return new Promise<void>((resolve) => {
      turnQueue.push(() => {
        last = performance.now();
        resolve();
      });
      if (!pumpScheduled) {
        pumpScheduled = true;
        setImmediate(pumpTurns);
      }
    });
  };
}

/**
 * Coalesce concurrent calls by key: while a call for `key` is in flight, every
 * other caller gets the same promise. Settled calls are forgotten, so the next
 * caller starts fresh (caching a settled result is the caller's business).
 */
export class SingleFlight<T> {
  private readonly inflight = new Map<string, Promise<T>>();

  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = fn().finally(() => {
      if (this.inflight.get(key) === p) this.inflight.delete(key);
    });
    this.inflight.set(key, p);
    return p;
  }

  /** Calls in flight. Test seam. */
  get size(): number {
    return this.inflight.size;
  }
}
