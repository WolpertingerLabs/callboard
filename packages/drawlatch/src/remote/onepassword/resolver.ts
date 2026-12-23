/**
 * The daemon's cache of 1Password values.
 *
 * resolveSecrets() is synchronous and reads this cache; lookups happen here,
 * in the background, never for an agent's request:
 *   - at start, and when a reference that has never been looked up appears;
 *   - for every reference in use, each refresh interval (6 hours by default);
 *   - again after a failure that may pass (backoff with jitter).
 *
 * A failed lookup keeps the last good value (`stale`). Values live in memory
 * only. The budget exists because a personal 1Password account allows 1,000
 * requests a day in total: every lookup is recorded on disk *before* it is
 * made (state.ts), so neither an interrupted lookup nor a restart loop is free.
 */
import { MIN_SCRUBBED_SECRET_LENGTH } from '../../shared/config.js';
import { createLogger } from '../../shared/logger.js';
import type { ReferenceValue } from '../../shared/op-reference.js';
import type { LookupClient, ReferenceResult } from './client.js';
import {
  FAILURE_TEXT,
  loadOnePasswordState,
  saveOnePasswordState,
  type FailureCode,
  type LookupState,
  type ReferenceRecord,
} from './state.js';

const log = createLogger('1password');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Estimated requests drawlatch allows itself in any 24 hours: half of a
 * personal account's 1,000. What a batch really costs isn't documented, so
 * lookupCost() assumes the documented cost of the CLI's `op read` for each
 * reference, plus the sign-in.
 */
export const DAILY_BUDGET = 500;
export const lookupCost = (references: number): number => 5 + 3 * references;

/** After this many lookups in BURST_WINDOW_MS, the next waits BURST_GAP_MS. */
export const BURST_LOOKUPS = 3;
export const BURST_WINDOW_MS = 10 * MINUTE;
export const BURST_GAP_MS = 5 * MINUTE;

const RETRY_MIN_MS = 30 * SECOND;
const RETRY_MAX_MS = 30 * MINUTE;
const RATE_LIMIT_WAITS_MS = [1 * HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR];
/** New references are gathered for this long, so one save is one lookup. */
const GATHER_MS = 250;
/** How long an earlier value is still scrubbed after a rotation, and how many. */
export const PREVIOUS_VALUE_MS = DAY;
const PREVIOUS_VALUES_MAX = 5;
export const MAX_VALUE_BYTES = 64 * 1024;

export const DEFAULT_REFRESH_HOURS = 6;
/** setTimeout can't wait longer than 2^31 ms (24.8 days). */
const MAX_REFRESH_HOURS = 24 * 7;

/** The configured refresh interval in ms. A bad value gets the default, and a log line. */
export function refreshIntervalMs(hours: unknown): number {
  if (hours === undefined) return DEFAULT_REFRESH_HOURS * HOUR;
  if (typeof hours !== 'number' || !(hours >= 1 && hours <= MAX_REFRESH_HOURS)) {
    log.error(
      `onePassword.refreshIntervalHours must be a number from 1 to ${MAX_REFRESH_HOURS}; ` +
        `using ${DEFAULT_REFRESH_HOURS}`,
    );
    return DEFAULT_REFRESH_HOURS * HOUR;
  }
  return hours * HOUR;
}

/** Failures of a whole lookup that a prompt retry may get past. */
const TRANSIENT = new Set<FailureCode>([
  'unreachable',
  'timeout',
  'crashed',
  'state_unwritable',
  'unknown',
]);

interface Entry {
  /** Needs a lookup: never had one, or it failed as a whole with nothing to fall back on. */
  pending: boolean;
  value?: string;
  previous: { value: string; until: number }[];
  record?: ReferenceRecord;
}

export interface ResolverOptions {
  /** The service account token, or undefined when none is set. */
  token: string | undefined;
  client: LookupClient;
  /** The references the config uses now. */
  inUse: () => Iterable<string>;
  refreshMs?: number;
  now?: () => number;
  random?: () => number;
}

export class OnePasswordResolver {
  private readonly entries = new Map<string, Entry>();
  private state: LookupState = { version: 1, lookups: [], rateLimits: 0, references: {} };
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private started = false;
  /** When every reference is next refreshed. */
  private refreshAt = Infinity;
  /** No retry of a failed lookup before this. */
  private retryAt = 0;
  private failures = 0;
  private pausedLogged = false;
  private readonly settled: Promise<void>;
  private settle!: () => void;
  private changed: (refs: ReadonlySet<string>) => void = () => undefined;

  private readonly token: string | undefined;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly refreshMs: number;

  constructor(private readonly options: ResolverOptions) {
    this.token = options.token;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.refreshMs = options.refreshMs ?? refreshIntervalMs(undefined);
    this.settled = new Promise((resolve) => (this.settle = resolve));
  }

  /** Called with the references whose value appeared or changed, after the cache has them. */
  onChange(fn: (refs: ReadonlySet<string>) => void): void {
    this.changed = fn;
  }

  /** Look up everything the config uses. With no reference in use, does nothing at all. */
  start(): void {
    this.started = true;
    const refs = [...this.options.inUse()];
    for (const ref of refs) this.want(ref);
    if (this.entries.size === 0) this.settle();
    else log.info(`${this.entries.size} 1Password reference(s) in use`);
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.settle();
  }

  /** Resolves once the first lookup has finished, however it went, or after `ms`. */
  async ready(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * The cached value (synchronous; see op-reference.ts). A reference never
   * seen before is queued for a lookup; one that failed is not, so asking
   * again costs nothing.
   */
  readonly lookup = (ref: string): ReferenceValue | undefined => {
    const entry = this.want(ref);
    if (entry.value === undefined) return undefined;
    const now = this.now();
    return {
      value: entry.value,
      previous: entry.previous.filter((p) => p.until > now).map((p) => p.value),
    };
  };

  // ── Internals ─────────────────────────────────────────────────────────────

  private want(ref: string): Entry {
    let entry = this.entries.get(ref);
    if (!entry) {
      entry = { pending: true, previous: [] };
      this.entries.set(ref, entry);
      if (this.started) this.schedule();
    }
    return entry;
  }

  private waiting(): string[] {
    return [...this.entries].filter(([, e]) => e.pending).map(([ref]) => ref);
  }

  /** The earliest time the budget, spacing and rate limit allow a lookup of `count`. */
  private allowedAt(count: number, now: number): number {
    const { lookups, blockedUntil = 0 } = this.state;
    let at = Math.max(now, blockedUntil);
    const recent = lookups.filter((l) => now - l.at < BURST_WINDOW_MS);
    if (recent.length >= BURST_LOOKUPS) {
      at = Math.max(at, recent[recent.length - 1].at + BURST_GAP_MS);
    }
    // Drop the oldest lookups until this one fits; it may run once they expire.
    let spent = lookups.reduce((sum, l) => (now - l.at < DAY ? sum + l.cost : sum), 0);
    for (const l of lookups) {
      if (spent + lookupCost(count) <= DAILY_BUDGET) break;
      if (now - l.at >= DAY) continue;
      spent -= l.cost;
      at = Math.max(at, l.at + DAY);
    }
    return spent + lookupCost(count) <= DAILY_BUDGET ? at : Infinity;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.started || this.stopped || this.running || this.entries.size === 0) return;
    if (!this.token?.startsWith('ops_')) {
      this.failAll(this.waiting(), this.token === undefined ? 'no_token' : 'invalid_token');
      this.settle();
      return;
    }
    this.loadStateOnce();
    const now = this.now();
    const waiting = this.waiting().length;
    const wantedAt = Math.min(
      this.refreshAt,
      waiting > 0 ? Math.max(this.retryAt, now + GATHER_MS) : Infinity,
    );
    if (wantedAt === Infinity) return;
    const allowed = this.allowedAt(wantedAt >= this.refreshAt ? this.entries.size : waiting, now);
    if (allowed > wantedAt && allowed > now) this.reportPause(allowed);
    const at = Math.max(wantedAt, allowed);
    if (at === Infinity) return;
    // Long waits are cut short: the wall clock may move, or the machine sleep.
    this.timer = setTimeout(() => this.due(), Math.min(Math.max(0, at - now), HOUR));
    this.timer.unref();
  }

  private due(): void {
    const now = this.now();
    const refresh = now >= this.refreshAt;
    let refs = this.waiting();
    if (refresh) {
      // The config may have dropped some since; their values go too.
      const inUse = new Set(this.options.inUse());
      for (const ref of [...this.entries.keys()]) if (!inUse.has(ref)) this.entries.delete(ref);
      refs = [...this.entries.keys()];
      if (refs.length === 0) {
        this.refreshAt = Infinity;
        return;
      }
    }
    const wanted = refresh || (refs.length > 0 && now >= this.retryAt);
    if (!wanted || this.allowedAt(refs.length, now) > now) {
      this.schedule();
      return;
    }
    void this.run(refs);
  }

  private async run(refs: string[]): Promise<void> {
    this.running = true;
    try {
      const code = this.record(refs.length);
      const outcome = code
        ? ({ ok: false, code } as const)
        : await this.options.client(this.token!, refs);
      if (this.stopped) return;
      if (outcome.ok) this.succeeded(refs, outcome.results);
      else this.failed(refs, outcome.code);
    } catch {
      // A client never rejects; if one does, its text isn't ours to log.
      if (!this.stopped) this.failed(refs, 'unknown');
    } finally {
      this.running = false;
      this.settle();
      this.schedule();
    }
  }

  /** Count a lookup, on disk, before it is made. Unrecorded means not made. */
  private record(count: number): FailureCode | undefined {
    const now = this.now();
    this.state.lookups = this.state.lookups.filter((l) => now - l.at < DAY);
    this.state.lookups.push({ at: now, cost: lookupCost(count) });
    if (this.save()) return undefined;
    // Not made, so not spent.
    this.state.lookups.pop();
    return 'state_unwritable';
  }

  private succeeded(refs: string[], results: Map<string, ReferenceResult>): void {
    this.failures = 0;
    this.retryAt = 0;
    this.pausedLogged = false;
    this.state.rateLimits = 0;
    delete this.state.blockedUntil;
    const now = this.now();
    this.refreshAt = Math.min(
      this.refreshAt > now ? this.refreshAt : Infinity,
      now + this.refreshMs,
    );
    const changed = new Set<string>();
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (!entry) continue;
      const result = checkValue(results.get(ref) ?? { code: 'unknown' });
      if ('code' in result) {
        this.fail(ref, entry, result.code);
        continue;
      }
      entry.pending = false;
      entry.record = { state: 'ok', loadedAt: now, triedAt: now };
      entry.previous = entry.previous.filter((p) => p.until > now && p.value !== result.value);
      if (entry.value === result.value) continue;
      if (entry.value !== undefined) {
        entry.previous.unshift({ value: entry.value, until: now + PREVIOUS_VALUE_MS });
        entry.previous.length = Math.min(entry.previous.length, PREVIOUS_VALUES_MAX);
      }
      entry.value = result.value;
      changed.add(ref);
    }
    this.save();
    const ok = refs.filter((ref) => this.entries.get(ref)?.record?.state === 'ok').length;
    log.info(`Looked up ${refs.length} reference(s): ${ok} loaded, ${changed.size} new or changed`);
    if (changed.size === 0) return;
    try {
      this.changed(changed);
    } catch {
      // The values are in place; the text could be anything, so it isn't logged.
      log.error('Could not apply the new values everywhere; restart drawlatch to be sure');
    }
  }

  /** The lookup as a whole failed: every earlier value stays. */
  private failed(refs: string[], code: FailureCode): void {
    const now = this.now();
    this.failures++;
    if (code === 'rate_limited') {
      const waits = RATE_LIMIT_WAITS_MS;
      const wait = waits[Math.min(this.state.rateLimits, waits.length - 1)];
      this.state.rateLimits++;
      // Saved, so a restart waits as well.
      this.state.blockedUntil = now + wait;
      this.retryAt = now + wait;
    } else if (TRANSIENT.has(code)) {
      const wait = Math.min(RETRY_MIN_MS * 2 ** (this.failures - 1), RETRY_MAX_MS);
      this.retryAt = now + wait * (0.5 + this.random() / 2);
    } else {
      // A refused token or a missing SDK needs the operator; look again now and then.
      this.retryAt = now + HOUR;
    }
    this.failAll(refs, code);
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (entry) entry.pending = entry.value === undefined;
    }
    this.save();
    // Those with a value are stale until a refresh, retried on the same terms.
    if (this.refreshAt <= now || refs.some((r) => this.entries.get(r)?.value !== undefined)) {
      this.refreshAt = this.retryAt;
    }
  }

  private failAll(refs: string[], code: FailureCode): void {
    if (refs.length === 0) return;
    log.error(`1Password: ${refs.length} reference(s) not loaded: ${FAILURE_TEXT[code]}`);
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (entry) this.fail(ref, entry, code, true);
    }
  }

  private fail(ref: string, entry: Entry, code: FailureCode, quiet = false): void {
    entry.pending = false;
    entry.record = {
      state: entry.value === undefined ? 'failed' : 'stale',
      code,
      ...(entry.record?.loadedAt !== undefined && { loadedAt: entry.record.loadedAt }),
      triedAt: this.now(),
    };
    if (!quiet) {
      log.error(
        `${ref}: ${FAILURE_TEXT[code]}` +
          (entry.value === undefined ? '' : '; still using the last value'),
      );
    }
  }

  private reportPause(until: number): void {
    if (this.pausedLogged) return;
    this.pausedLogged = true;
    const when = until === Infinity ? 'too many references' : new Date(until).toISOString();
    log.warn(`1Password lookups are held back to protect the request quota (until: ${when})`);
    const code = until === this.state.blockedUntil ? 'rate_limited' : 'budget_paused';
    for (const ref of this.waiting()) {
      const entry = this.entries.get(ref)!;
      entry.record = { state: 'failed', code };
    }
    this.save();
    // Nothing is coming soon: don't keep the listeners waiting.
    this.settle();
  }

  private stateLoaded = false;
  private loadStateOnce(): void {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    const now = this.now();
    const loaded = loadOnePasswordState();
    if (loaded.status === 'ok') {
      const { lookups, blockedUntil, rateLimits } = loaded.state;
      this.state = {
        version: 1,
        // A time in the future (the clock moved back) counts as now.
        lookups: lookups
          .map((l) => ({ ...l, at: Math.min(l.at, now) }))
          .filter((l) => now - l.at < DAY)
          .sort((a, b) => a.at - b.at),
        ...(blockedUntil !== undefined && {
          blockedUntil: Math.min(blockedUntil, now + RATE_LIMIT_WAITS_MS[3]),
        }),
        rateLimits,
        references: {},
      };
    } else if (loaded.status === 'damaged') {
      // What was spent is unknown: assume half the budget, just now, as a
      // burst, so the next lookup waits for BURST_GAP_MS.
      log.error(
        'data/onepassword.json could not be read; assuming recent lookups and going slowly',
      );
      this.state.lookups = Array.from({ length: BURST_LOOKUPS }, () => ({
        at: now,
        cost: Math.ceil(DAILY_BUDGET / 2 / BURST_LOOKUPS),
      }));
    }
  }

  /** Write the record; false (and one log line) when it can't be. */
  private save(): boolean {
    this.state.references = Object.fromEntries(
      [...this.entries].flatMap(([ref, e]) => (e.record ? [[ref, e.record] as const] : [])),
    );
    try {
      saveOnePasswordState(this.state);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'error';
      log.error(`Could not write data/onepassword.json (${code})`);
      return false;
    }
  }
}

/**
 * Values drawlatch can't use safely are failures, not secrets: an empty one
 * would send a blank credential, and one under the scrubber's minimum length
 * would never be scrubbed. A multi-line value (a PEM block, a JSON key) is
 * fine here; a header that receives one is refused when the request is built.
 */
function checkValue(result: ReferenceResult): ReferenceResult {
  if ('code' in result) return result;
  if (result.value.trim() === '') return { code: 'empty_value' };
  if (result.value.length < MIN_SCRUBBED_SECRET_LENGTH) return { code: 'short_value' };
  if (Buffer.byteLength(result.value) > MAX_VALUE_BYTES) return { code: 'large_value' };
  return result;
}
