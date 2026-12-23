/**
 * The daemon's cache of 1Password values.
 *
 * resolveSecrets() is synchronous and reads this cache; lookups happen here,
 * in the background, never for an agent's request:
 *   - at start, and when a reference that has never been looked up appears;
 *   - for every reference in use, each refresh interval (6 hours by default);
 *   - again after a failure that may pass (backoff with jitter);
 *   - when the operator adds a reference, sets another token or asks for it.
 * Lookups the operator is waiting for (`asked`) are held back by the budget and
 * 1Password's rate limit only. The rest, those a restart or an agent causes
 * included, are also spaced out, so that a loop of them can't use the day up.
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
 * How long a lookup counts towards the budget, from its start. Longer than a
 * day, because its requests go out until it ends (LOOKUP_TIMEOUT_MS at most),
 * and because every restart rounds the recorded times.
 */
const BUDGET_WINDOW_MS = DAY + MINUTE;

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

/** After this many lookups in BURST_WINDOW_MS, the next waits BURST_GAP_MS.
 *  Those the operator is waiting for neither wait nor count here. */
export const BURST_LOOKUPS = 3;
export const BURST_WINDOW_MS = 10 * MINUTE;
export const BURST_GAP_MS = 5 * MINUTE;

const RETRY_MIN_MS = 30 * SECOND;
const RETRY_MAX_MS = 30 * MINUTE;
const RATE_LIMIT_WAITS_MS = [1 * HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR];
/** References are gathered for this long: at start, and after the last new
 *  one or token, so that several changes in a row are one lookup. */
const GATHER_MS = 250;
export const ASKED_GATHER_MS = SECOND;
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
  /** The operator is waiting for it. */
  asked: boolean;
  /** When it is due, and when it may run. Times are time(). */
  wantedAt: number;
  at: number;
  /** When budget, spacing and rate limit allow it, and why not before. */
  allowedAt: number;
  heldBy: PauseReason;
}

interface Entry {
  /** Has no value and needs a lookup: never had one, or it failed as a whole. */
  pending: boolean;
  /** When the operator made the change this lookup is for, until it is made. */
  asked?: number;
  value?: string;
  previous: { value: string; until: number }[];
  record?: ReferenceRecord;
  /** The value was read with a token since replaced: it goes as soon as the
   *  new one gets any other answer for it. */
  earlierToken?: boolean;
}

/** Why no lookup is made for now. */
export type PauseReason = 'rate_limited' | 'budget' | 'spacing' | 'too_many_references';
const PAUSE_CODE: Record<PauseReason, FailureCode> = {
  rate_limited: 'rate_limited',
  budget: 'budget_paused',
  spacing: 'spaced_out',
  too_many_references: 'too_many_references',
};
export const PAUSE_CODES: ReadonlySet<FailureCode> = new Set(Object.values(PAUSE_CODE));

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
  /** Values read with a token since replaced are still in use. */
  earlierTokenInUse: boolean;
  references: Map<string, ReferenceRecord>;
}

export type RefreshAnswer =
  /** `joined`: a lookup was being made already, and this request shares it. */
  { ok: true; joined: boolean } | { ok: false; reason: RefreshRefusal; until?: number };
export type RefreshRefusal =
  | 'no_token'
  | 'no_references'
  | 'cooldown'
  | Exclude<PauseReason, 'spacing'>;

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
  /** Lookups in the last BUDGET_WINDOW_MS, oldest first. Times here are time(). */
  private lookups: LookupRecord[] = [];
  private blockedUntil = 0;
  private rateLimits = 0;
  private resumesAt: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  /** What the running lookup asks for. */
  private inFlight: ReadonlySet<string> = new Set();
  private stopped = false;
  private started = false;
  /** When every reference is next refreshed. */
  private refreshAt = Infinity;
  /** The operator is waiting for that refresh. */
  private refreshAsked = false;
  /** No lookup before this: more changes may follow. */
  private gatherUntil = 0;
  /** No retry of a failed lookup before this. */
  private retryAt = 0;
  /** Failed lookups since every reference was last answered. */
  private failures = 0;
  /** A probe has succeeded since the last failure: the full lookup is next. */
  private probed = false;
  private pauseLogged: PauseReason | undefined;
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
  /** The references that one has yet to look up. */
  private readonly byHand = new Set<string>();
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
    for (const ref of this.inUse() ?? []) this.want(ref);
    this.started = true;
    this.gatherUntil = this.time() + GATHER_MS;
    if (this.entries.size === 0) this.settle();
    else log.info(`${this.entries.size} 1Password reference(s) in use`);
    this.schedule();
  }

  /**
   * Use this token from now on, or none. A lookup in flight is ended, and
   * nothing it finds is kept. The token already in use changes nothing.
   *
   * Without a token every value is dropped at once, and what uses them is
   * told. With another one they stay until it has been answered: a mistyped
   * token doesn't take every connection down. A reference it then can't read
   * loses its value (see `earlierToken`). Reading those again is a refresh like
   * any other, and may have to wait for its part of the budget.
   */
  setToken(token: string | undefined): void {
    if (token === this.token) return;
    this.token = token;
    this.abort.abort();
    this.abort = new AbortController();
    this.running = false;
    this.failures = 0;
    this.probed = false;
    this.retryAt = 0;
    this.pauseLogged = undefined;
    this.resumesAt = undefined;
    this.refreshAt = Infinity;
    this.refreshAsked = false;
    // Those added to the config by hand too.
    this.configChanged();
    const now = this.time();
    for (const [ref, entry] of this.entries) {
      if (entry.value !== undefined && token !== undefined) {
        entry.earlierToken = true;
        this.refreshAt = now;
        this.refreshAsked = true;
        continue;
      }
      if (entry.value !== undefined) this.unapplied.add(ref);
      this.entries.set(ref, { pending: true, asked: now, previous: [] });
    }
    log.info(token === undefined ? 'Token removed; every value was dropped' : 'Token set');
    if (token === undefined) {
      this.refreshedAt = undefined;
      this.apply();
    }
    this.gatherUntil = now + ASKED_GATHER_MS;
    this.schedule();
  }

  /**
   * The operator changed the config: they are waiting for the references that
   * are new in it. Call it before anything resolves the new config: what
   * lookup() meets first counts as found by the daemon, or caused by an agent,
   * unless it is one of those they `saved` themselves.
   */
  configChanged(saved: Iterable<string> = []): void {
    if (!this.started) return;
    this.wantNew();
    for (const ref of saved) {
      const entry = this.entries.get(ref);
      if (!entry) continue;
      entry.asked = this.time();
      this.gatherUntil = entry.asked + ASKED_GATHER_MS;
      this.schedule();
    }
  }

  /** Whether it was looked up, or will be. Not if it was added to the config
   *  by hand and nothing has come across it. */
  knows(ref: string): boolean {
    return this.entries.has(ref);
  }

  /**
   * Look every reference up again now, because the operator asked. Within the
   * same budget and rate-limit waits as any refresh. When the refresh part of
   * the budget is used up, only what has no value is looked up. While a lookup
   * of only some is running, this one follows it.
   */
  refreshNow(): RefreshAnswer {
    if (!this.token?.startsWith('ops_')) return { ok: false, reason: 'no_token' };
    this.forgetUnused();
    this.wantNew();
    if (this.entries.size === 0) return { ok: false, reason: 'no_references' };
    const joins =
      this.byHand.size > 0 || [...this.entries.keys()].every((r) => this.inFlight.has(r));
    if (this.running && joins) return { ok: true, joined: true };
    this.loadStateOnce();
    const now = this.time();
    const again = this.askedAt + REFRESH_COOLDOWN_MS;
    if (now < again) return { ok: false, reason: 'cooldown', until: this.wallTime(again) };

    const missing = [...this.entries].filter(([, e]) => e.value === undefined);
    const unread = missing
      .map(([ref]) => ref)
      .filter((r) => !this.running || !this.inFlight.has(r));
    const all = this.plan([...this.entries.keys()], now, { refresh: true, asked: true });
    const possible =
      all.at <= now ||
      (unread.length > 0 && this.plan(unread, now, { refresh: false, asked: true }).at <= now);
    if (!possible) {
      return {
        ok: false,
        // Never spaced out: `asked`.
        reason: all.heldBy as Exclude<PauseReason, 'spacing'>,
        ...(all.at !== Infinity && { until: this.wallTime(all.at) }),
      };
    }
    this.askedAt = now;
    if (all.at <= now && missing.length < this.entries.size) this.refreshAsked = true;
    for (const ref of this.refreshAsked ? this.entries.keys() : unread) this.byHand.add(ref);
    for (const [, entry] of missing) {
      entry.pending = true;
      entry.asked = now;
    }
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
      earlierTokenInUse: [...this.entries.values()].some((e) => e.earlierToken === true),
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
   * seen before is queued for a lookup, unless this is only to `peek`; one
   * that failed is not, so asking again costs nothing.
   */
  readonly lookup = (ref: string, peek = false): ReferenceValue | undefined => {
    const entry = peek ? this.entries.get(ref) : this.want(ref);
    if (entry?.value === undefined) return undefined;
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

  /** want() what the config uses, for the operator. */
  private wantNew(): void {
    for (const ref of this.inUse() ?? []) this.want(ref, true);
  }

  /**
   * The entry for `ref`, queued for a lookup if it is new. `asked`: by the
   * operator. Otherwise a session or listener came across it, which an agent
   * can bring about: it may enable a connection whose secret is a reference.
   */
  private want(ref: string, asked = false): Entry {
    let entry = this.entries.get(ref);
    if (!entry) {
      entry = { pending: true, previous: [] };
      this.entries.set(ref, entry);
      if (this.started) {
        const now = this.time();
        if (asked) entry.asked = now;
        this.gatherUntil = now + ASKED_GATHER_MS;
        this.schedule();
      }
    }
    return entry;
  }

  private waiting(): string[] {
    return [...this.entries].filter(([, e]) => e.pending).map(([ref]) => ref);
  }

  private spent(now: number): number {
    return this.lookups.reduce((sum, l) => (now - l.at < BUDGET_WINDOW_MS ? sum + l.cost : sum), 0);
  }

  /** Why allowedAt() said `at`. */
  private pauseReason(at: number, cost: number, budget: number, now: number): PauseReason {
    if (at === Infinity) return 'too_many_references';
    if (this.blockedUntil > now && at <= this.blockedUntil) return 'rate_limited';
    return this.spent(now) + cost > budget ? 'budget' : 'spacing';
  }

  /**
   * The earliest time rate limit, budget and (if `spaced`) spacing allow a
   * lookup of this cost. Spacing is about the daemon's own lookups: what the
   * operator asked for doesn't keep a restart soon after it waiting.
   */
  private allowedAt(cost: number, budget: number, now: number, spaced: boolean): number {
    let at = Math.max(now, this.blockedUntil);
    const recent = this.lookups.filter((l) => !l.asked && now - l.at < BURST_WINDOW_MS);
    if (spaced && recent.length >= BURST_LOOKUPS) {
      at = Math.max(at, recent[recent.length - 1].at + BURST_GAP_MS);
    }
    // Drop the oldest lookups until this one fits; it may run once they expire.
    let spent = this.spent(now);
    for (const l of this.lookups) {
      if (spent + cost <= budget) break;
      if (now - l.at >= BUDGET_WINDOW_MS) continue;
      spent -= l.cost;
      at = Math.max(at, l.at + BUDGET_WINDOW_MS);
    }
    return spent + cost <= budget ? at : Infinity;
  }

  /**
   * The next lookup: what the operator is waiting for first, then references
   * without a value, else the refresh of them all.
   */
  private next(now: number): Lookup {
    const waiting = this.waiting();
    const all = [...this.entries.keys()];
    if (this.refreshAsked) {
      // Everything in one, unless that has to wait and something has no value.
      const refresh = this.plan(all, now, { refresh: true, asked: true });
      if (waiting.length === 0 || refresh.at <= now) return refresh;
    }
    const asked = waiting.filter((ref) => this.entries.get(ref)!.asked !== undefined);
    if (asked.length > 0) return this.plan(asked, now, { refresh: false, asked: true });
    const refresh = waiting.length === 0;
    return this.plan(refresh ? all : waiting, now, { refresh, asked: false });
  }

  /**
   * When these references can be looked up. After a failure it is a probe, for
   * one reference: a cheap way to find out that 1Password is back, made only
   * while the full lookup that follows it still fits in the budget.
   */
  private plan(
    refs: string[],
    now: number,
    { refresh, asked }: { refresh: boolean; asked: boolean },
  ): Lookup {
    const wantedAt = asked ? now : Math.max(refresh ? this.refreshAt : now, this.retryAt);
    const full = lookupCost(refs.length);
    const probe = this.failures > 0 && !this.probed && refs.length > 1;
    const budget = refresh ? REFRESH_BUDGET : TOTAL_BUDGET;
    const cost = Math.min(probe ? lookupCost(1) + full : full, budget);
    const allowedAt = full > REFRESH_BUDGET ? Infinity : this.allowedAt(cost, budget, now, !asked);
    return {
      refs: probe ? refs.slice(0, 1) : refs,
      refresh,
      probe,
      asked,
      wantedAt,
      at: Math.max(wantedAt, allowedAt),
      allowedAt,
      heldBy: this.pauseReason(allowedAt, cost, budget, now),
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
    const next = this.next(now);
    if (next.wantedAt === Infinity) return;
    if (next.at > next.wantedAt) this.reportPause(next);
    // Checked now and then even when the time is far off: the machine may
    // sleep, or the config be trimmed to fit the budget.
    // Sooner while values wait for the config to become readable.
    const longest = this.unapplied.size > 0 ? APPLY_RETRY_MS : MAX_TIMER_MS;
    const wait = Math.min(Math.max(next.at, this.gatherUntil) - now, longest);
    this.timer = setTimeout(() => this.due(), wait);
    this.timer.unref();
  }

  /** The config may have dropped some references; their values go too. */
  private forgetUnused(): void {
    const inUse = this.inUse();
    for (const ref of [...this.entries.keys()]) {
      if (!inUse || inUse.has(ref)) continue;
      this.entries.delete(ref);
      this.byHand.delete(ref);
    }
  }

  private due(): void {
    this.apply();
    // What is due now follows the running one (see run()).
    if (this.running) return;
    const now = this.time();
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
    this.inFlight = new Set(refs);
    // Counted in full, on disk, before it is made; unrecorded means not made.
    const record: LookupRecord = {
      at: this.time(),
      cost: lookupCost(refs.length),
      ...(lookup.asked && { asked: true }),
    };
    try {
      this.lookups = this.lookups.filter((l) => record.at - l.at < BUDGET_WINDOW_MS);
      this.lookups.push(record);
      this.resumesAt = undefined;
      if (!this.save()) {
        this.lookups.pop();
        this.failed(refs, 'state_unwritable', 0, record.at);
        return;
      }
      const outcome = await this.options.client(this.token!, refs, signal);
      // A lookup that got no further than signing in cost the requests it
      // made. After that only 1Password knows, so the estimate stands.
      record.cost = Math.max(outcome.signedIn ? record.cost : 1, outcome.requests);
      // Stopped, or the token was replaced or removed: only the cost counts.
      if (this.stopped || signal.aborted) this.save();
      else if (outcome.ok) this.succeeded(lookup, outcome.results);
      else this.failed(refs, outcome.code, record.cost, record.at);
    } catch {
      // A client never rejects; if one does, its text isn't ours to log.
      if (!this.stopped && !signal.aborted) this.failed(refs, 'unknown', record.cost, record.at);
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
    this.pauseLogged = undefined;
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
      if (all) this.refreshAsked = false;
    }
    let changed = 0;
    let loaded = 0;
    for (const ref of lookup.refs) {
      this.byHand.delete(ref);
      const entry = this.entries.get(ref);
      if (!entry) continue;
      entry.asked = undefined;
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

  /** The lookup as a whole failed: every earlier value stays. What it was for is
   *  tried again by itself; only a change made since `startedAt` still counts as asked. */
  private failed(refs: string[], code: FailureCode, cost: number, startedAt: number): void {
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
    // Asked for while this one was running: that still follows.
    if (this.askedAt <= startedAt) {
      this.refreshAsked = false;
      this.byHand.clear();
    }
    for (const entry of this.entries.values()) {
      // What has a value waits for the next refresh.
      if (entry.value !== undefined) entry.pending = false;
      if (entry.asked !== undefined && entry.asked <= startedAt) entry.asked = undefined;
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

  private reportPause({ at, heldBy }: Lookup): void {
    const code = PAUSE_CODE[heldBy];
    const resumesAt = at === Infinity ? undefined : at;
    if (this.pauseLogged !== heldBy) {
      const when = resumesAt && ` until ${new Date(this.wallTime(resumesAt)).toISOString()}`;
      log.warn(`1Password lookups are held back${when ?? ''}: ${FAILURE_TEXT[code]}`);
    }
    let changed = this.pauseLogged !== heldBy || this.resumesAt !== resumesAt;
    this.pauseLogged = heldBy;
    this.resumesAt = resumesAt;
    for (const ref of this.waiting()) {
      const entry = this.entries.get(ref)!;
      const was = entry.record?.code;
      // Retries are spaced out as well: why the last one failed says more.
      if (was === code || (heldBy === 'spacing' && was && !PAUSE_CODES.has(was))) continue;
      entry.record = { state: 'failed', code };
      changed = true;
    }
    if (changed) this.save();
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
        .filter((l) => now - l.at < BUDGET_WINDOW_MS)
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
      lookups: this.lookups.map((l) => ({ ...l, at: this.wallTime(l.at) })),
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
