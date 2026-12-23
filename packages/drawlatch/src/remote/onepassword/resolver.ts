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
 * One that never got past signing in is then charged only what it sent, so an
 * outage doesn't use the day up.
 */
import { ConfigFileError, MIN_SCRUBBED_SECRET_LENGTH } from '../../shared/config.js';
import { createLogger } from '../../shared/logger.js';
import type { ReferenceValue } from '../../shared/op-reference.js';
import type { LookupClient, ReferenceResult } from './client.js';
import {
  FAILURE_TEXT,
  loadOnePasswordState,
  RUN_STARTED_AT,
  saveOnePasswordState,
  type FailureCode,
  type LookupRecord,
  type LookupState,
  type ReferenceRecord,
} from './state.js';

const log = createLogger('1password');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Requests drawlatch allows itself in any 24 hours, out of a personal
 * account's 1,000. What a batch really costs isn't documented, so
 * lookupCost() assumes the documented cost of the CLI's `op read` for each
 * reference, plus the sign-in. Routine refreshes stop at REFRESH_BUDGET; the
 * rest is for references that have no value, so that using up the first
 * leaves enough to start again. Every lookup counts against TOTAL_BUDGET.
 */
export const REFRESH_BUDGET = 500;
export const TOTAL_BUDGET = 800;
/** Assumed spent when the record is damaged: 800 before and 200 after is 1,000. */
export const DAMAGED_SPEND = 600;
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
/** How long the timer waits at most before looking at the clock again. */
export const MAX_TIMER_MS = 5 * MINUTE;
/** Between two refreshes asked for by hand. */
export const REFRESH_COOLDOWN_MS = MINUTE;
/** As MAX_TIMER_MS, while new values could not be handed on yet. */
export const APPLY_RETRY_MS = 30 * SECOND;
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

interface Lookup {
  refs: string[];
  /** Of every reference, rather than of those without a value. */
  refresh: boolean;
  /** For the first of several references only. */
  probe: boolean;
  /** When it is due, and when it may run. Times are time(). */
  wantedAt: number;
  at: number;
  /** When budget, spacing and rate limit allow it, and why not before. */
  allowedAt: number;
  heldBy: PauseReason;
}

interface Entry {
  /** Needs a lookup: never had one, or it failed as a whole with nothing to fall back on. */
  pending: boolean;
  value?: string;
  previous: { value: string; until: number }[];
  record?: ReferenceRecord;
  /** The value was read with a token since replaced: it goes as soon as the
   *  new one gets any other answer for it. */
  earlierToken?: boolean;
}

/** Why no lookup is made for now. */
export type PauseReason = 'rate_limited' | 'budget' | 'spacing' | 'too_many_references';

export interface ResolverStatus {
  token: 'set' | 'invalid' | 'none';
  /** A lookup is being made right now. */
  lookingUp: boolean;
  /** Times are epoch ms. When 1Password last answered. */
  refreshedAt?: number;
  /** When the next lookup is due, if one is. */
  nextAt?: number;
  /** Requests estimated over the last 24 hours. */
  spent: number;
  /** `until` is absent when time alone won't end it. */
  pause?: { reason: PauseReason; until?: number };
  /** The next refresh by hand is refused before this. */
  refreshableAt?: number;
  references: Map<string, ReferenceRecord>;
}

export type RefreshAnswer =
  /** `joined`: a lookup was being made already, and this request shares it. */
  | { ok: true; joined: boolean }
  | { ok: false; reason: 'no_token' | 'no_references' | 'cooldown' | PauseReason; until?: number };

export interface ResolverOptions {
  /** The service account token, or undefined when none is set. */
  token: string | undefined;
  client: LookupClient;
  /** The references the config uses now. */
  inUse: () => Iterable<string>;
  refreshMs?: number;
  /** The wall clock. */
  now?: () => number;
  random?: () => number;
}

export class OnePasswordResolver {
  private readonly entries = new Map<string, Entry>();
  /** Lookups in the last 24 hours, oldest first. Times here are time(). */
  private lookups: LookupRecord[] = [];
  private blockedUntil = 0;
  private rateLimits = 0;
  private resumesAt: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private started = false;
  /** When every reference is next refreshed. */
  private refreshAt = Infinity;
  /** No retry of a failed lookup before this. */
  private retryAt = 0;
  /** Failed lookups since every reference was last answered. */
  private failures = 0;
  /** A probe has succeeded since the last failure: the full lookup is next. */
  private probed = false;
  private pausedLogged = false;
  private configFailed = false;
  /** Values the rest of the daemon hasn't been given yet. */
  private readonly unapplied = new Set<string>();
  private readonly settled: Promise<void>;
  private settle!: () => void;
  private changed: (refs: ReadonlySet<string>) => void = () => undefined;

  private token: string | undefined;
  /** Ends the lookup in flight, whose outcome is then ignored. */
  private abort = new AbortController();
  private refreshedAt: number | undefined;
  /** When a refresh by hand was last started. */
  private askedAt = -Infinity;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly refreshMs: number;

  constructor(private readonly options: ResolverOptions) {
    this.token = options.token;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.refreshMs = options.refreshMs ?? refreshIntervalMs(undefined);
    this.settled = new Promise((resolve) => (this.settle = resolve));
    this.lastWall = this.now();
  }

  /**
   * Called with the references whose value appeared or changed, after the
   * cache has them. If it throws, it is called again later with the same ones.
   */
  onChange(fn: (refs: ReadonlySet<string>) => void): void {
    this.changed = fn;
  }

  /** Look up everything the config uses. With no reference in use, does nothing at all. */
  start(): void {
    this.started = true;
    for (const ref of this.inUse() ?? []) this.want(ref);
    if (this.entries.size === 0) this.settle();
    else log.info(`${this.entries.size} 1Password reference(s) in use`);
    this.schedule();
  }

  /**
   * Use this token from now on, or none. A lookup in flight is ended, and
   * nothing it finds is kept.
   *
   * Without a token every value is dropped at once, and what uses them is
   * told. With another one they stay until it has been answered: a mistyped
   * token doesn't take every connection down. A reference it then can't read
   * loses its value (see `earlierToken`).
   */
  setToken(token: string | undefined): void {
    this.token = token;
    this.abort.abort();
    this.abort = new AbortController();
    this.running = false;
    this.failures = 0;
    this.probed = false;
    this.retryAt = 0;
    this.pausedLogged = false;
    this.resumesAt = undefined;
    for (const [ref, entry] of this.entries) {
      entry.pending = true;
      if (token !== undefined) {
        entry.earlierToken = entry.value !== undefined;
        continue;
      }
      if (entry.value !== undefined) this.unapplied.add(ref);
      this.entries.set(ref, { pending: true, previous: [] });
    }
    log.info(token === undefined ? 'Token removed; every value was dropped' : 'Token set');
    if (token === undefined) {
      this.refreshedAt = undefined;
      this.refreshAt = Infinity;
      this.apply();
    } else if (this.entries.size > 0) this.refreshAt = this.time();
    this.schedule();
  }

  /**
   * Look every reference up again now, because the operator asked. Within the
   * same budget and rate-limit waits as any refresh. When the refresh part of
   * the budget is used up, only what has no value is looked up.
   */
  refreshNow(): RefreshAnswer {
    if (!this.token?.startsWith('ops_')) return { ok: false, reason: 'no_token' };
    this.forgetUnused();
    for (const ref of this.inUse() ?? []) this.want(ref);
    if (this.entries.size === 0) return { ok: false, reason: 'no_references' };
    if (this.running) return { ok: true, joined: true };
    this.loadStateOnce();
    const now = this.time();
    const again = this.askedAt + REFRESH_COOLDOWN_MS;
    if (now < again) return { ok: false, reason: 'cooldown', until: this.wallTime(again) };

    const all = [...this.entries.values()];
    const missing = all.filter((e) => e.value === undefined);
    // After a failure, one reference is tried first (see next()).
    const cost = (n: number): number =>
      lookupCost(n) + (this.failures > 0 && !this.probed && n > 1 ? lookupCost(1) : 0);
    const full = cost(all.length);
    const at = this.allowedAt(full, REFRESH_BUDGET, now);
    let chosen = all;
    if (at > now && missing.length > 0) {
      const fits = lookupCost(missing.length) <= REFRESH_BUDGET;
      if (fits && this.allowedAt(cost(missing.length), TOTAL_BUDGET, now) <= now) chosen = missing;
    }
    if (at > now && chosen === all) {
      return {
        ok: false,
        reason: this.pauseReason(at, full, REFRESH_BUDGET, now),
        ...(at !== Infinity && { until: this.wallTime(at) }),
      };
    }
    this.askedAt = now;
    this.retryAt = 0;
    for (const entry of chosen) entry.pending = true;
    this.due();
    return { ok: true, joined: false };
  }

  /** How things stand, for the operator. Never a value or the token. */
  status(): ResolverStatus {
    const now = this.time();
    const usable = this.token?.startsWith('ops_') === true;
    const next = usable && this.entries.size > 0 ? this.next(now) : undefined;
    const refreshableAt = this.askedAt + REFRESH_COOLDOWN_MS;
    let pause: ResolverStatus['pause'];
    if (
      next &&
      !this.running &&
      (next.allowedAt > next.wantedAt || (next.heldBy === 'rate_limited' && next.allowedAt > now))
    ) {
      pause = {
        reason: next.heldBy,
        ...(next.allowedAt !== Infinity && { until: this.wallTime(next.allowedAt) }),
      };
    }
    return {
      token: this.token === undefined ? 'none' : usable ? 'set' : 'invalid',
      lookingUp: this.running,
      ...(this.refreshedAt !== undefined && { refreshedAt: this.refreshedAt }),
      ...(next && !this.running && next.at !== Infinity && { nextAt: this.wallTime(next.at) }),
      spent: this.spent(now),
      ...(pause && { pause }),
      ...(refreshableAt > now && { refreshableAt: this.wallTime(refreshableAt) }),
      references: new Map(
        [...this.entries].flatMap(([ref, e]) => (e.record ? [[ref, e.record] as const] : [])),
      ),
    };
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
    const now = this.time();
    return {
      value: entry.value,
      previous: entry.previous.filter((p) => p.until > now).map((p) => p.value),
    };
  };

  // ── Internals ─────────────────────────────────────────────────────────────

  private elapsed = 0;
  private lastMono = performance.now();
  private lastWall: number;

  /**
   * Milliseconds on a clock of our own that never runs backwards. It follows
   * the monotonic clock, so correcting the system's time doesn't stall a
   * retry. That clock stops while the machine sleeps, so when the wall clock
   * got well ahead since the last call, the difference is added: a refresh
   * that came due in the meantime is due.
   */
  private time(): number {
    const mono = performance.now();
    const wall = this.now();
    const passed = mono - this.lastMono;
    const wallPassed = wall - this.lastWall;
    this.elapsed += wallPassed - passed > MINUTE ? wallPassed : passed;
    this.lastMono = mono;
    this.lastWall = wall;
    return this.elapsed;
  }

  /** A time() as a wall-clock time, for the record on disk. */
  private wallTime(t: number): number {
    return Math.round(this.now() + t - this.time());
  }

  /** The references the config uses, or undefined while it can't be read. */
  private inUse(): Set<string> | undefined {
    try {
      const refs = new Set(this.options.inUse());
      this.configFailed = false;
      return refs;
    } catch (err) {
      if (!this.configFailed) {
        const why = err instanceof ConfigFileError ? err.message : 'the config is invalid';
        log.error(`Keeping the current 1Password references: ${why}`);
      }
      this.configFailed = true;
      return undefined;
    }
  }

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

  private spent(now: number): number {
    return this.lookups.reduce((sum, l) => (now - l.at < DAY ? sum + l.cost : sum), 0);
  }

  /** Why allowedAt() said `at`. */
  private pauseReason(at: number, cost: number, budget: number, now: number): PauseReason {
    if (at === Infinity || cost > budget) return 'too_many_references';
    if (this.blockedUntil > now && at <= this.blockedUntil) return 'rate_limited';
    return this.spent(now) + cost > budget ? 'budget' : 'spacing';
  }

  /** The earliest time spacing, rate limit and budget allow a lookup of this cost. */
  private allowedAt(cost: number, budget: number, now: number): number {
    let at = Math.max(now, this.blockedUntil);
    const recent = this.lookups.filter((l) => now - l.at < BURST_WINDOW_MS);
    if (recent.length >= BURST_LOOKUPS) {
      at = Math.max(at, recent[recent.length - 1].at + BURST_GAP_MS);
    }
    // Drop the oldest lookups until this one fits; it may run once they expire.
    let spent = this.spent(now);
    for (const l of this.lookups) {
      if (spent + cost <= budget) break;
      if (now - l.at >= DAY) continue;
      spent -= l.cost;
      at = Math.max(at, l.at + DAY);
    }
    return spent + cost <= budget ? at : Infinity;
  }

  /**
   * The next lookup: references without a value first, else the refresh of
   * them all. After a failure it is a probe, for one reference: a cheap way
   * to find out that 1Password is back, made only while the full lookup that
   * follows it still fits in the budget.
   */
  private next(now: number): Lookup {
    const waiting = this.waiting();
    const refresh = waiting.length === 0;
    const refs = refresh ? [...this.entries.keys()] : waiting;
    const wantedAt = Math.max(refresh ? this.refreshAt : now, this.retryAt);
    const full = lookupCost(refs.length);
    const probe = this.failures > 0 && !this.probed && refs.length > 1;
    const cost = probe ? lookupCost(1) + full : full;
    const budget = refresh && !probe ? REFRESH_BUDGET : TOTAL_BUDGET;
    const allowed = full > REFRESH_BUDGET ? Infinity : this.allowedAt(cost, budget, now);
    return {
      refs: probe ? refs.slice(0, 1) : refs,
      refresh,
      probe,
      wantedAt,
      at: Math.max(wantedAt, allowed),
      allowedAt: allowed,
      heldBy: this.pauseReason(allowed, cost, budget, now),
    };
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.started || this.stopped || this.running || this.entries.size === 0) return;
    this.loadStateOnce();
    if (!this.token?.startsWith('ops_')) {
      const waiting = this.waiting();
      if (waiting.length > 0) {
        this.failAll(waiting, this.token === undefined ? 'no_token' : 'invalid_token');
        this.save();
      }
      this.settle();
      // Values that were dropped, but not everywhere yet.
      if (this.unapplied.size > 0) {
        this.timer = setTimeout(() => {
          this.apply();
          this.schedule();
        }, APPLY_RETRY_MS);
        this.timer.unref();
      }
      return;
    }
    const now = this.time();
    const { at, wantedAt, refresh } = this.next(now);
    if (wantedAt === Infinity) return;
    if (at > wantedAt) this.reportPause(at);
    // Checked now and then even when the time is far off: the machine may
    // sleep, or the config be trimmed to fit the budget.
    // Sooner while values wait for the config to become readable.
    const longest = this.unapplied.size > 0 ? APPLY_RETRY_MS : MAX_TIMER_MS;
    const wait = Math.min(Math.max(at - now, refresh ? 0 : GATHER_MS), longest);
    this.timer = setTimeout(() => this.due(), wait);
    this.timer.unref();
  }

  /** The config may have dropped some references; their values go too. */
  private forgetUnused(): void {
    const inUse = this.inUse();
    for (const ref of [...this.entries.keys()]) {
      if (inUse && !inUse.has(ref)) this.entries.delete(ref);
    }
  }

  private due(): void {
    const now = this.time();
    this.apply();
    let next = this.next(now);
    if (next.at === Infinity || (next.refresh && now >= next.wantedAt)) {
      this.forgetUnused();
      if (this.entries.size === 0) return;
      next = this.next(now);
    }
    if (next.at > now) this.schedule();
    else void this.run(next);
  }

  private async run(lookup: Lookup): Promise<void> {
    this.running = true;
    const { signal } = this.abort;
    const { refs } = lookup;
    // Counted in full, on disk, before it is made; unrecorded means not made.
    const record: LookupRecord = { at: this.time(), cost: lookupCost(refs.length) };
    try {
      this.lookups = this.lookups.filter((l) => record.at - l.at < DAY);
      this.lookups.push(record);
      this.resumesAt = undefined;
      if (!this.save()) {
        this.lookups.pop();
        this.failed(refs, 'state_unwritable', 0);
        return;
      }
      const outcome = await this.options.client(this.token!, refs, signal);
      // A lookup that got no further than signing in cost the requests it
      // made. After that only 1Password knows, so the estimate stands.
      record.cost = Math.max(outcome.signedIn ? record.cost : 1, outcome.requests);
      // Stopped, or the token was replaced or removed: only the cost counts.
      if (this.stopped || signal.aborted) this.save();
      else if (outcome.ok) this.succeeded(lookup, outcome.results);
      else this.failed(refs, outcome.code, record.cost);
    } catch {
      // A client never rejects; if one does, its text isn't ours to log.
      if (!this.stopped && !signal.aborted) this.failed(refs, 'unknown', record.cost);
    } finally {
      // setToken() has started over already if it ended this one.
      if (!signal.aborted) {
        this.running = false;
        this.settle();
        this.schedule();
      }
    }
  }

  private succeeded(lookup: Lookup, results: Map<string, ReferenceResult>): void {
    this.retryAt = 0;
    this.pausedLogged = false;
    this.blockedUntil = 0;
    // A probe says 1Password answers, not that the full lookup will work: if
    // that fails again, the waits keep growing.
    this.probed = lookup.probe;
    if (!lookup.probe) {
      this.failures = 0;
      this.rateLimits = 0;
    }
    const now = this.time();
    const wall = this.now();
    // After a probe, everything it stood in for is still due.
    if (!lookup.probe) {
      const next = now + this.refreshMs;
      const all = lookup.refresh || lookup.refs.length === this.entries.size;
      this.refreshedAt = wall;
      this.refreshAt = all ? next : Math.min(this.refreshAt, next);
    }
    let changed = 0;
    let loaded = 0;
    for (const ref of lookup.refs) {
      const entry = this.entries.get(ref);
      if (!entry) continue;
      const result = checkValue(results.get(ref) ?? { code: 'unknown' });
      if ('code' in result) {
        if (entry.earlierToken) {
          // Read with a token since replaced, and not readable with this one.
          entry.value = undefined;
          entry.previous = [];
          this.unapplied.add(ref);
        }
        entry.earlierToken = false;
        this.fail(ref, entry, result.code);
        continue;
      }
      entry.earlierToken = false;
      loaded++;
      entry.pending = false;
      entry.record = { state: 'ok', loadedAt: wall, triedAt: wall };
      entry.previous = entry.previous.filter((p) => p.until > now && p.value !== result.value);
      if (entry.value === result.value) continue;
      if (entry.value !== undefined) {
        entry.previous.unshift({ value: entry.value, until: now + PREVIOUS_VALUE_MS });
        entry.previous.length = Math.min(entry.previous.length, PREVIOUS_VALUES_MAX);
      }
      entry.value = result.value;
      changed++;
      this.unapplied.add(ref);
    }
    this.save();
    log.info(
      `Looked up ${lookup.refs.length} reference(s): ${loaded} loaded, ${changed} new or changed`,
    );
    this.apply();
  }

  /** Hand new values to the rest of the daemon; what fails is tried again at the next due(). */
  private apply(): void {
    if (this.unapplied.size === 0) return;
    try {
      this.changed(new Set(this.unapplied));
      this.unapplied.clear();
    } catch (err) {
      const why = err instanceof ConfigFileError ? err.message : 'unexpected error';
      log.error(`Could not apply new 1Password values yet, will try again: ${why}`);
    }
  }

  /** The lookup as a whole failed: every earlier value stays. */
  private failed(refs: string[], code: FailureCode, cost: number): void {
    const now = this.time();
    this.failures++;
    this.probed = false;
    if (code === 'rate_limited') {
      const waits = RATE_LIMIT_WAITS_MS;
      // Saved, so a restart waits as well.
      this.blockedUntil = now + waits[Math.min(this.rateLimits, waits.length - 1)];
      this.rateLimits++;
      this.retryAt = this.blockedUntil;
    } else if (TRANSIENT.has(code)) {
      // The more quota an attempt used, the further apart they are, so that
      // an hour of failing lookups doesn't use up the day.
      const scale = Math.max(1, cost / lookupCost(1));
      const wait = Math.min(RETRY_MIN_MS * scale * 2 ** (this.failures - 1), RETRY_MAX_MS);
      this.retryAt = now + wait * (0.5 + this.random() / 2);
    } else {
      // A refused token or a missing SDK needs the operator; look again now and then.
      this.retryAt = now + HOUR;
    }
    this.failAll(refs, code);
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (entry) entry.pending = true;
    }
    // What has a value waits for the next refresh.
    for (const entry of this.entries.values()) {
      if (entry.value !== undefined) entry.pending = false;
    }
    this.save();
  }

  private failAll(refs: string[], code: FailureCode): void {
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
    this.resumesAt = until === Infinity ? undefined : until;
    const when =
      until === Infinity
        ? 'there are too many references'
        : `until ${new Date(this.wallTime(until)).toISOString()}`;
    log.warn(`1Password lookups are held back to protect the request quota: ${when}`);
    const code =
      until === Infinity
        ? 'too_many_references'
        : until === this.blockedUntil
          ? 'rate_limited'
          : 'budget_paused';
    for (const ref of this.waiting()) {
      const entry = this.entries.get(ref)!;
      // One with a value (the token was replaced) still has it.
      if (entry.value === undefined) entry.record = { state: 'failed', code };
    }
    this.save();
    // Nothing is coming soon: don't keep the listeners waiting.
    this.settle();
  }

  private stateLoaded = false;
  private loadStateOnce(): void {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    const now = this.time();
    const wall = this.now();
    const loaded = loadOnePasswordState();
    if (loaded.status === 'ok') {
      const { lookups, blockedUntil, rateLimits, references } = loaded.state;
      this.lookups = lookups
        // A time in the future (the clock moved back) counts as now.
        .map((l) => ({ ...l, at: now - Math.max(0, wall - l.at) }))
        .filter((l) => now - l.at < DAY)
        .sort((a, b) => a.at - b.at);
      if (blockedUntil !== undefined) {
        this.blockedUntil = now + Math.min(blockedUntil - wall, RATE_LIMIT_WAITS_MS[3]);
      }
      this.rateLimits = rateLimits;
      // The last run ended in an outage, which may not be over: probe first.
      if (Object.values(references).some((r) => r.code && TRANSIENT.has(r.code))) this.failures = 1;
    } else if (loaded.status === 'damaged') {
      // As a burst just now, so the next lookup also waits for BURST_GAP_MS.
      log.error(
        'data/onepassword.json could not be read; assuming recent lookups and going slowly',
      );
      const cost = Math.ceil(DAMAGED_SPEND / BURST_LOOKUPS);
      this.lookups = Array.from({ length: BURST_LOOKUPS }, () => ({ at: now, cost }));
    }
  }

  /** Write the record; false (and one log line) when it can't be. */
  private save(): boolean {
    const state: LookupState = {
      version: 1,
      startedAt: RUN_STARTED_AT,
      lookups: this.lookups.map((l) => ({ at: this.wallTime(l.at), cost: l.cost })),
      ...(this.blockedUntil > this.time() && { blockedUntil: this.wallTime(this.blockedUntil) }),
      ...(this.resumesAt !== undefined && { resumesAt: this.wallTime(this.resumesAt) }),
      rateLimits: this.rateLimits,
      references: Object.fromEntries(
        [...this.entries].flatMap(([ref, e]) => (e.record ? [[ref, e.record] as const] : [])),
      ),
    };
    try {
      saveOnePasswordState(state);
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
