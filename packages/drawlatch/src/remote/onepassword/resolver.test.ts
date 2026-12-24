import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LOOKUP_TIMEOUT_MS, type LookupOutcome, type ReferenceResult } from './client.js';
import {
  APPLY_RETRY_MS,
  ASKED_GATHER_MS,
  BURST_GAP_MS,
  DAMAGED_SPEND,
  lookupCost,
  OnePasswordResolver,
  MAX_TIMER_MS,
  PREVIOUS_VALUE_MS,
  REFRESH_BUDGET,
  TOTAL_BUDGET,
  REFRESH_COOLDOWN_MS,
  refreshIntervalMs,
  type ResolverOptions,
} from './resolver.js';
import {
  loadOnePasswordState,
  onePasswordStatePath,
  type LookupRecord,
  type LookupState,
} from './state.js';

const A = 'op://v/i/a';
const B = 'op://v/i/b';
const TOKEN = 'ops_token-canary';
const MIN = 60_000;
const HOUR = 60 * MIN;

let dir: string;
let prevDir: string | undefined;
let logged: string[];
let live: OnePasswordResolver[];

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
  prevDir = process.env.MCP_CONFIG_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-1p-'));
  process.env.MCP_CONFIG_DIR = dir;
  logged = [];
  live = [];
  use = { requests: 1, signedIn: false };
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
  }
});
afterEach(() => {
  for (const r of live) r.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env.MCP_CONFIG_DIR = prevDir;
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

type Answer = Record<string, ReferenceResult> | Extract<LookupOutcome, { ok: false }>['code'];

/** How far the fake client's failures get: by default, no further than one request. */
let use = { requests: 1, signedIn: false };

/** A client that gives these answers in turn, repeating the last. */
function client(...answers: Answer[]) {
  let i = 0;
  return vi.fn((_token: string, _refs: string[], _signal?: AbortSignal): Promise<LookupOutcome> => {
    const a = answers[Math.min(i++, answers.length - 1)];
    return Promise.resolve(
      typeof a === 'string'
        ? { ok: false, code: a, requests: use.requests, signedIn: use.signedIn }
        : { ok: true, results: new Map(Object.entries(a)), requests: 3, signedIn: true },
    );
  });
}

function resolver(c: ResolverOptions['client'], over: Partial<ResolverOptions> = {}) {
  const r = new OnePasswordResolver({
    token: TOKEN,
    client: c,
    inUse: () => [A],
    random: () => 1,
    ...over,
  });
  live.push(r);
  return r;
}

const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const saved = (): LookupState => {
  const s = loadOnePasswordState();
  if (s.status !== 'ok') throw new Error(s.status);
  return s.state;
};
const write = (state: Partial<LookupState>) => {
  fs.mkdirSync(path.dirname(onePasswordStatePath()), { recursive: true });
  fs.writeFileSync(
    onePasswordStatePath(),
    JSON.stringify({ version: 1, lookups: [], rateLimits: 0, references: {}, ...state }),
  );
};

describe('looking up', () => {
  it('does nothing at all without a reference: no lookup, no file, no wait', async () => {
    const c = client({});
    const r = resolver(c, { inUse: () => [] });
    r.start();
    await r.ready(10_000);
    await run(24 * HOUR);
    expect(c).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'data'))).toBe(false);
    expect(logged).toEqual([]);
  });

  it.each([
    [undefined, 'OP_SERVICE_ACCOUNT_TOKEN is not set'],
    ['not-a-token', 'not a service account token'],
  ])('with token %j makes no lookup and says why', async (token, text) => {
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c, { token });
    r.start();
    await r.ready(10_000);
    await run(24 * HOUR);
    expect(c).not.toHaveBeenCalled();
    expect(r.lookup(A)).toBeUndefined();
    expect(logged.join()).toContain(text);
    expect(logged.join()).not.toContain('not-a-token');
  });

  it('gathers references into one lookup, then serves them from memory', async () => {
    const c = client({ [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } });
    const r = resolver(c, { inUse: () => [A, B, A] });
    const changed = vi.fn();
    r.onChange(changed);
    r.start();
    await run(1000);
    expect(c.mock.calls).toEqual([[TOKEN, [A, B], expect.any(AbortSignal)]]);
    expect(changed.mock.calls).toEqual([[new Set([A, B])]]);
    for (let i = 0; i < 50; i++) expect(r.lookup(A)?.value).toBe('aaaa');
    await run(5 * HOUR);
    expect(c).toHaveBeenCalledTimes(1);
  });

  it('looks up a reference that appears later, once, and alone', async () => {
    const c = client({ [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    expect(r.lookup(B)).toBeUndefined();
    r.lookup(B);
    await run(1000);
    expect(c.mock.calls[1][1]).toEqual([B]);
    expect(r.lookup(B)?.value).toBe('bbbb');
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('only looking at a value asks for nothing', async () => {
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    expect(r.lookup(A, true)?.value).toBe('aaaa');
    expect(r.lookup(B, true)).toBeUndefined();
    await run(HOUR);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.status().references.has(B)).toBe(false);
  });

  it('refreshes at the interval, dropping what is no longer used', async () => {
    let inUse = [A, B];
    const c = client({ [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } });
    const r = resolver(c, { inUse: () => inUse });
    r.start();
    await run(1000);
    inUse = [A];
    await run(6 * HOUR);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A, B], [A]]);
    expect(Object.keys(saved().references)).toEqual([A]);
  });

  it('one bad reference leaves the others working, and is not hammered', async () => {
    const c = client({ [A]: { value: 'aaaa' }, [B]: { code: 'not_found' } });
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    await run(1000);
    expect(r.lookup(A)?.value).toBe('aaaa');
    for (let i = 0; i < 20; i++) expect(r.lookup(B)).toBeUndefined();
    await run(5 * HOUR);
    expect(c).toHaveBeenCalledTimes(1);
    expect(saved().references[B]).toMatchObject({ state: 'failed', code: 'not_found' });
  });

  it.each([
    ['', 'empty_value'],
    [' \n ', 'empty_value'],
    ['abc', 'short_value'],
    ['x'.repeat(64 * 1024 + 1), 'large_value'],
  ])('refuses an unusable value (%#)', async (value, code) => {
    const r = resolver(client({ [A]: { value } }));
    r.start();
    await run(1000);
    expect(r.lookup(A)).toBeUndefined();
    expect(saved().references[A].code).toBe(code);
  });

  it('keeps a multi-line value as it is', async () => {
    const pem = '-----BEGIN KEY-----\nabc\n-----END KEY-----\n';
    const r = resolver(client({ [A]: { value: pem } }));
    r.start();
    await run(1000);
    expect(r.lookup(A)?.value).toBe(pem);
  });

  it('ready() gives up waiting on a slow lookup, and does not wait for a finished one', async () => {
    let answer!: (o: LookupOutcome) => void;
    const r = resolver(() => new Promise((resolve) => (answer = resolve)));
    r.start();
    let ready = false;
    void r.ready(10_000).then(() => (ready = true));
    await run(9_900);
    expect(ready).toBe(false);
    await run(200);
    expect(ready).toBe(true);
    answer({ ok: true, results: new Map([[A, { value: 'aaaa' }]]), requests: 3, signedIn: true });
    await run(0);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('applies nothing after stop()', async () => {
    let answer!: (o: LookupOutcome) => void;
    const r = resolver(() => new Promise((resolve) => (answer = resolve)));
    const changed = vi.fn();
    r.onChange(changed);
    r.start();
    await run(1000);
    r.stop();
    answer({ ok: true, results: new Map([[A, { value: 'aaaa' }]]), requests: 3, signedIn: true });
    await run(24 * HOUR);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('failures', () => {
  it('keeps the last value when a refresh fails, and says it is stale', async () => {
    const c = client({ [A]: { value: 'aaaa' } }, 'auth_failed');
    const r = resolver(c);
    r.start();
    await run(6 * HOUR + 1000);
    expect(c).toHaveBeenCalledTimes(2);
    expect(r.lookup(A)?.value).toBe('aaaa');
    expect(saved().references[A]).toMatchObject({ state: 'stale', code: 'auth_failed' });
    expect(saved().references[A].loadedAt).toBeLessThan(saved().references[A].triedAt!);
    await run(HOUR);
    expect(c).toHaveBeenCalledTimes(3);
  });

  it('keeps the last value when only its reference stops resolving', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }, { [A]: { code: 'not_found' } }));
    r.start();
    await run(6 * HOUR + 1000);
    expect(r.lookup(A)?.value).toBe('aaaa');
    expect(saved().references[A]).toMatchObject({ state: 'stale', code: 'not_found' });
  });

  it('retries a passing failure with a growing wait, and recovers', async () => {
    const c = client('unreachable', 'unreachable', { [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    expect(c).toHaveBeenCalledTimes(1);
    await run(28_000);
    expect(c).toHaveBeenCalledTimes(1);
    await run(2_000);
    expect(c).toHaveBeenCalledTimes(2);
    await run(50_000);
    expect(c).toHaveBeenCalledTimes(2);
    await run(11_000);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('retries a refused token hourly only', async () => {
    const c = client('auth_failed');
    resolver(c).start();
    await run(1000);
    await run(59 * MIN);
    expect(c).toHaveBeenCalledTimes(1);
    await run(2 * MIN);
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('survives a client that throws, without logging its text', async () => {
    const r = resolver(() => Promise.reject(new Error('sdk-text-canary')));
    r.start();
    await run(1000);
    expect(saved().references[A].code).toBe('unknown');
    expect(logged.join()).not.toContain('sdk-text-canary');
  });

  it('waits 1, 2, 4, then 6 hours after rate limits, across a restart too', async () => {
    const c = client('rate_limited');
    const r = resolver(c);
    r.start();
    await run(1000);
    await run(HOUR - 2 * MIN);
    expect(c).toHaveBeenCalledTimes(1);
    r.stop();

    const c2 = client('rate_limited');
    resolver(c2).start();
    await run(MIN);
    expect(c2).toHaveBeenCalledTimes(0);
    await run(2 * MIN);
    expect(c2).toHaveBeenCalledTimes(1);
    for (const [hours, calls] of [
      [2, 2],
      [4, 3],
      [6, 4],
      [6, 5],
    ]) {
      await run(hours * HOUR - 2 * MIN);
      expect(c2).toHaveBeenCalledTimes(calls - 1);
      await run(2 * MIN);
      expect(c2).toHaveBeenCalledTimes(calls);
    }
  });
});

describe('rotation', () => {
  it('replaces the value, reports the change once, and keeps the old one for a day', async () => {
    const c = client({ [A]: { value: 'old-value' } }, { [A]: { value: 'new-value' } });
    // 7 hours, so that no refresh falls on the moment the old value expires.
    const r = resolver(c, { refreshMs: 7 * HOUR });
    const changed = vi.fn();
    r.onChange(changed);
    r.start();
    await run(7 * HOUR + 1000);
    expect(r.lookup(A)).toEqual({ value: 'new-value', previous: ['old-value'] });
    expect(changed).toHaveBeenCalledTimes(2);
    await run(PREVIOUS_VALUE_MS - 1000);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(r.lookup(A)?.previous).toEqual(['old-value']);
    await run(2000);
    expect(r.lookup(A)?.previous).toEqual([]);
  });

  it('keeps the values when applying them throws, and logs none of the text', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }));
    r.onChange(() => {
      throw new Error('apply-canary');
    });
    r.start();
    await run(1000);
    expect(r.lookup(A)?.value).toBe('aaaa');
    expect(saved().references[A].state).toBe('ok');
    expect(logged.join()).not.toContain('apply-canary');
  });
});

describe('the budget', () => {
  it('is recorded before the lookup is made', async () => {
    let during: LookupState | undefined;
    const r = resolver(() => {
      during = saved();
      return new Promise(() => undefined);
    });
    r.start();
    await run(1000);
    expect(during?.lookups).toEqual([{ at: expect.any(Number) as number, cost: lookupCost(1) }]);
  });

  it('reports no pause when the clock ticks while it decides', async () => {
    let tick = 0;
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c, { now: () => Date.now() + (tick += 1) }).start();
    await run(6 * HOUR + 1000);
    expect(c).toHaveBeenCalledTimes(2);
    expect(logged.join()).not.toContain('held back');
  });

  it('spaces out a restart loop', async () => {
    let calls = 0;
    for (let i = 0; i < 10; i++) {
      const c = client({ [A]: { value: 'aaaa' } });
      const r = resolver(c);
      r.start();
      await run(5000);
      calls += c.mock.calls.length;
      r.stop();
    }
    expect(calls).toBe(3);
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    // Its own reason, and when it goes on: not the daily limit.
    expect(saved().references[A].code).toBe('spaced_out');
    const { pause } = r.status();
    expect(pause!.reason).toBe('spacing');
    expect(pause!.until! - Date.now()).toBeGreaterThan(BURST_GAP_MS - MIN);
    expect(pause!.until! - Date.now()).toBeLessThanOrEqual(BURST_GAP_MS);
    expect(logged.join()).not.toContain('daily limit');
    await run(BURST_GAP_MS);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('keeps the reason of a failure whose retries are spaced out', async () => {
    const c = client('unreachable');
    const r = resolver(c);
    r.start();
    await run(4 * MIN);
    expect(c).toHaveBeenCalledTimes(3);
    expect(r.status().pause).toMatchObject({ reason: 'spacing' });
    expect(r.status().references.get(A)).toMatchObject({ state: 'failed', code: 'unreachable' });
  });

  it('waits for spent requests to expire', async () => {
    const now = Date.now();
    write({ lookups: [{ at: now - 23 * HOUR, cost: TOTAL_BUDGET }] });
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c).start();
    await run(59 * MIN);
    expect(c).not.toHaveBeenCalled();
    expect(saved().resumesAt).toBe(now + HOUR + MIN);
    await run(3 * MIN);
    expect(c).toHaveBeenCalledTimes(1);
    expect(saved().resumesAt).toBeUndefined();
  });

  it('counts a lookup until its last request is a day old, not its start', async () => {
    write({ lookups: [{ at: Date.now(), cost: TOTAL_BUDGET }] });
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c).start();
    // Its requests may have gone out until it timed out.
    await run(24 * HOUR + LOOKUP_TIMEOUT_MS);
    expect(c).not.toHaveBeenCalled();
    await run(MIN);
    expect(c).toHaveBeenCalledTimes(1);
  });

  it('still counts it after a restart, and after another lookup', async () => {
    write({ lookups: [{ at: Date.now() - 24 * HOUR - 5000, cost: TOTAL_BUDGET - 100 }] });
    const refs = [A];
    const c = client(valued([A, ...many(40)]));
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    expect(r.status().spent).toBe(TOTAL_BUDGET - 100 + lookupCost(1));
    refs.push(...many(40));
    r.configChanged();
    await run(45_000);
    expect(c).toHaveBeenCalledTimes(1);
    await run(15_000);
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('keeps a part of the day for references without a value', async () => {
    write({ lookups: [{ at: Date.now() - HOUR, cost: REFRESH_BUDGET }] });
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c, { refreshMs: HOUR }).start();
    await run(MIN);
    expect(c).toHaveBeenCalledTimes(1);
    await run(20 * HOUR);
    expect(c).toHaveBeenCalledTimes(1);
  });

  it('charges a failure what it sent, unless it got as far as asking', async () => {
    const c = client('unreachable');
    resolver(c, { inUse: () => [A, B] }).start();
    use = { requests: 2, signedIn: false };
    await run(1000);
    expect(saved().lookups.map((l) => l.cost)).toEqual([2]);
    use = { requests: 0, signedIn: false };
    await run(31_000);
    expect(saved().lookups.map((l) => l.cost)).toEqual([2, 1]);
    use = { requests: 4, signedIn: true };
    await run(61_000);
    // A probe: one reference.
    expect(c.mock.calls[2][1]).toEqual([A]);
    expect(saved().lookups.map((l) => l.cost)).toEqual([2, 1, lookupCost(1)]);
    use = { requests: 50, signedIn: true };
    await run(10 * MIN);
    expect(saved().lookups[3].cost).toBe(50);
  });

  it('after a failure asks for one reference, then for the rest', async () => {
    const both = { [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } };
    const c = client('unreachable', both);
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    await run(35_000);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A, B], [A], [B]]);
    expect(r.lookup(B)?.value).toBe('bbbb');
    // The same for a refresh: every reference still gets its turn.
    c.mockResolvedValueOnce({ ok: false, code: 'timeout', requests: 1, signedIn: false });
    c.mockClear();
    await run(6 * HOUR + MIN);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A, B], [A], [A, B]]);
  });

  it('starts with one reference when the last run ended in an outage', async () => {
    resolver(client('unreachable'), { inUse: () => [A, B] }).start();
    await run(1000);
    live[0].stop();
    const c = client({ [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } });
    resolver(c, { inUse: () => [A, B] }).start();
    await run(1000);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A], [B]]);
  });

  it('probes only when the full lookup would still fit', async () => {
    const refs = Array.from({ length: 40 }, (_, i) => `op://v/i/f${i}`);
    // Room for a probe, or for the full lookup, but not for both.
    write({
      lookups: [{ at: Date.now() - 23 * HOUR, cost: TOTAL_BUDGET - lookupCost(refs.length) - 1 }],
      references: { [refs[0]]: { state: 'failed', code: 'unreachable' } },
    });
    const c = client(Object.fromEntries(refs.map((r) => [r, { value: 'aaaa' }])));
    resolver(c, { inUse: () => refs }).start();
    await run(50 * MIN);
    expect(c).not.toHaveBeenCalled();
    await run(12 * MIN);
    expect(c.mock.calls.map(([, asked]) => asked.length)).toEqual([1, 39]);
  });

  // The two kinds of outage: nothing answers (one request per attempt), and
  // 1Password signs us in but doesn't answer the question (the full estimate).
  describe.each([
    ['unreachable', false],
    ['timing out after the sign-in', true],
  ])('an outage: %s', (_kind, signedIn) => {
    const outages = [12 * MIN, HOUR, 8 * HOUR, 24 * HOUR];
    it.each(
      [1, 10, 20, 35].flatMap((n) =>
        outages.flatMap((ms) => [
          [n, ms / MIN, 'a cold start', ms] as const,
          [n, ms / MIN, 'a cold start and restarts', ms] as const,
          [n, ms / MIN, 'a running daemon restarted at the end', ms] as const,
        ]),
      ),
    )('%i references, %i minutes, %s: loads soon after it ends', async (n, _min, how, ms) => {
      const refs = Array.from({ length: n }, (_, i) => `op://v/i/f${i}`);
      let down = how !== 'a running daemon restarted at the end';
      const spent: { at: number; cost: number }[] = [];
      const c: ResolverOptions['client'] = (_t, asked) => {
        const failing = down;
        const cost = failing && !signedIn ? 1 : lookupCost(asked.length);
        spent.push({ at: Date.now(), cost });
        return Promise.resolve(
          failing
            ? { ok: false, code: 'timeout', requests: 1, signedIn }
            : {
                ok: true,
                results: new Map(asked.map((x) => [x, { value: 'aaaa' }])),
                requests: 3,
                signedIn: true,
              },
        );
      };
      // The shortest waits, so the most attempts.
      const boot = () => {
        const r = resolver(c, { inUse: () => refs, random: () => 0 });
        r.start();
        return r;
      };
      let r = boot();
      if (!down) {
        await run(24 * HOUR + 1000); // a day of ordinary refreshes first
        down = true;
      }
      if (how === 'a cold start and restarts') {
        for (let i = 0; i < 4; i++) {
          await run(ms / 4);
          r.stop();
          r = boot();
        }
      } else await run(ms);
      if (how === 'a running daemon restarted at the end') {
        r.stop();
        r = boot();
        await run(1000);
      }
      down = false;
      // The longest wait between attempts, and the gap after a burst.
      await run(HOUR + BURST_GAP_MS + MIN);
      for (const ref of refs) expect(r.lookup(ref)?.value).toBe('aaaa');
      for (const { at } of spent) {
        const day = spent.filter((s) => s.at >= at && s.at < at + 24 * HOUR);
        expect(day.reduce((sum, s) => sum + s.cost, 0)).toBeLessThanOrEqual(TOTAL_BUDGET);
      }
    });
  });

  // One reference is answered, the rest together aren't.
  describe('an outage of full lookups only', () => {
    /** Until everything loads after `ms` of it: minutes taken, and the lookups made. */
    const outage = async (
      n: number,
      ms: number,
      code: 'timeout' | 'rate_limited',
      random: number,
    ) => {
      const refs = Array.from({ length: n }, (_, i) => `op://v/i/f${i}`);
      let down = true;
      const spent: { at: number; cost: number; size: number }[] = [];
      const r = resolver(
        (_t, asked) => {
          spent.push({ at: Date.now(), cost: lookupCost(asked.length), size: asked.length });
          const use = { requests: 3, signedIn: true };
          return Promise.resolve(
            down && asked.length > 1
              ? { ok: false, code, ...use }
              : { ok: true, results: new Map(asked.map((x) => [x, { value: 'aaaa' }])), ...use },
          );
        },
        { inUse: () => refs, random: () => random },
      );
      r.start();
      await run(ms);
      down = false;
      let minutes = 0;
      while (refs.some((ref) => !r.lookup(ref)) && minutes < 25 * 60) {
        await run(MIN);
        minutes++;
      }
      for (const { at } of spent) {
        const day = spent.filter((s) => s.at >= at && s.at < at + 24 * HOUR);
        expect(day.reduce((sum, s) => sum + s.cost, 0)).toBeLessThanOrEqual(TOTAL_BUDGET);
      }
      return { minutes, spent };
    };
    const both = (rows: [number, number][]) =>
      rows.flatMap(([n, m]) => [0, 1].map((random) => [n, m, random] as const));

    it.each(
      both([
        [10, 30],
        [10, 60],
        [10, 180],
        [10, 480],
        [35, 30],
        [35, 60],
        [60, 12],
        [60, 30],
      ]),
    )('%i references, %i minutes (jitter %i): back within the hour', async (n, m, random) => {
      expect((await outage(n, m * MIN, 'timeout', random)).minutes).toBeLessThanOrEqual(60);
    });

    it.each(
      both([
        [35, 480],
        [60, 480],
        [100, 60],
        [100, 480],
      ]),
    )('%i references, %i minutes (jitter %i): back within a day', async (n, m, random) => {
      expect((await outage(n, m * MIN, 'timeout', random)).minutes).toBeLessThanOrEqual(24 * 60);
    });

    it.each([10, 35, 60, 100])('%i references, rate limited: waits 1, 2, 4, 6 h', async (n) => {
      const { minutes, spent } = await outage(n, 20 * HOUR, 'rate_limited', 1);
      const full = spent.filter((s) => s.size > 1).map((s) => s.at);
      const gaps = full.slice(1).map((at, i) => Math.floor((at - full[i]) / HOUR));
      // Beyond that, a big lookup also waits for the budget.
      [1, 2, 4, 6].slice(0, gaps.length).forEach((h, i) => {
        expect(gaps[i]).toBeGreaterThanOrEqual(h);
      });
      if (n <= 35) expect(gaps.slice(0, 4)).toEqual([1, 2, 4, 6]);
      expect(minutes).toBeLessThanOrEqual(24 * 60);
    });
  });

  // A probe and all of them together cost more than refreshes may use in a day.
  it.each([163, 164, 165])('%i references are refreshed again after a failure', async (n) => {
    const refs = many(n);
    const next = Object.fromEntries(refs.map((ref) => [ref, { value: 'bbbb' }]));
    const c = client(valued(refs), 'unreachable', next);
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(5 * 24 * HOUR);
    expect(c.mock.calls.slice(0, 4).map(([, asked]) => asked.length)).toEqual([n, n, 1, n]);
    for (const ref of refs) expect(r.lookup(ref)?.value).toBe('bbbb');
  });

  it('makes no lookup too big for a day', async () => {
    const c = client({});
    const refs = Array.from({ length: 200 }, (_, i) => `op://v/i/f${i}`);
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await r.ready(0);
    await run(48 * HOUR);
    expect(c).not.toHaveBeenCalled();
    expect(logged.join()).toContain('too many references');
  });

  it('recovers without a restart once there are few enough references', async () => {
    let refs = Array.from({ length: 200 }, (_, i) => `op://v/i/f${i}`);
    const kept = refs[0];
    const c = client({ [kept]: { value: 'aaaa' } });
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(HOUR);
    expect(saved().references['op://v/i/f0'].code).toBe('too_many_references');
    refs = [kept];
    await run(MAX_TIMER_MS + 1000);
    expect(c.mock.calls.map(([, asked]) => asked)).toEqual([[kept]]);
    expect(r.lookup(kept)?.value).toBe('aaaa');
  });

  it('treats a time in the future as now, not as free or as forever', async () => {
    const now = Date.now();
    write({
      lookups: [{ at: now + 1000 * HOUR, cost: TOTAL_BUDGET }],
      blockedUntil: now + 1000 * HOUR,
    });
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c).start();
    await run(23 * HOUR);
    expect(c).not.toHaveBeenCalled();
    await run(2 * HOUR);
    expect(c).toHaveBeenCalledTimes(1);
  });
});

describe('the clock', () => {
  /** Move the wall clock only, as a correction does. */
  const correct = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it.each([-30 * 24 * HOUR, -8 * HOUR])('set back by %i ms does not delay a retry', async (ms) => {
    const c = client('unreachable', { [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    correct(ms);
    await run(31_000);
    expect(r.lookup(A)?.value).toBe('aaaa');
    correct(ms);
    await run(6 * HOUR + 1000);
    expect(c).toHaveBeenCalledTimes(3);
  });

  it('that ran on while the machine slept makes a refresh due soon after', async () => {
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c).start();
    await run(1000);
    // Asleep: neither timers nor the monotonic clock moved.
    correct(8 * HOUR);
    await run(MAX_TIMER_MS + 1000);
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('writes wall-clock times to the record', async () => {
    resolver(client({ [A]: { value: 'aaaa' } })).start();
    await run(1000);
    correct(-8 * HOUR);
    await run(6 * HOUR);
    const { lookups, references } = saved();
    expect(Math.abs(lookups[1].at - Date.now())).toBeLessThan(5000);
    expect(Math.abs(references[A].loadedAt! - Date.now())).toBeLessThan(5000);
  });
});

describe('a config that cannot be read', () => {
  it('keeps the references and values, says so once, and recovers', async () => {
    let refs: string[] | undefined = [A, B];
    const c = client({ [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } });
    const r = resolver(c, {
      inUse: () => {
        if (!refs) throw new SyntaxError('Unexpected token, "config-canary" is not valid JSON');
        return refs;
      },
    });
    r.start();
    await run(1000);
    refs = undefined;
    await run(18 * HOUR + 1000);
    expect(c).toHaveBeenCalledTimes(4);
    expect(r.lookup(B)?.value).toBe('bbbb');
    expect(logged.filter((l) => l.includes('Keeping the current'))).toHaveLength(1);
    expect(logged.join()).not.toContain('config-canary');
    refs = [A];
    await run(6 * HOUR);
    expect(c.mock.calls.at(-1)![1]).toEqual([A]);
  });

  it('at start is not fatal', async () => {
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c, {
      inUse: () => {
        throw new Error('broken');
      },
    });
    r.start();
    r.lookup(A);
    await run(1000);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('applies new values once it can', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }));
    let broken = true;
    const applied: string[][] = [];
    r.onChange((refs) => {
      if (broken) throw new Error('apply-canary');
      applied.push([...refs]);
    });
    r.start();
    await run(1000);
    expect(applied).toEqual([]);
    broken = false;
    await run(APPLY_RETRY_MS);
    expect(applied).toEqual([[A]]);
    await run(HOUR);
    expect(applied).toEqual([[A]]);
    expect(logged.join()).not.toContain('apply-canary');
  });
});

describe('the state file', () => {
  it('is 0600 in a 0700 directory, and holds no value or token', async () => {
    const r = resolver(client({ [A]: { value: 'value-canary' } }));
    r.start();
    await run(1000);
    const file = onePasswordStatePath();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain('value-canary');
    expect(text).not.toContain(TOKEN);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['onepassword.json']);
    expect(logged.join()).not.toMatch(/value-canary|token-canary/);
  });

  it.each([
    '',
    '{"version":1,"lookups":[{"at":canary',
    '[]',
    'null',
    '{"version":2,"lookups":[],"rateLimits":0,"references":{}}',
    '{"version":1,"lookups":[{"at":"x","cost":1}],"rateLimits":0,"references":{}}',
    '{"version":1,"lookups":[{"at":1,"cost":-5}],"rateLimits":0,"references":{}}',
    '{"version":1,"lookups":[],"rateLimits":0,"references":{"a":{"state":"?"}}}',
    '{"version":1,"lookups":[],"rateLimits":0,"references":{},"blockedUntil":"x"}',
  ])('damaged (%#): goes slowly instead of starting afresh', async (text) => {
    write({});
    fs.writeFileSync(onePasswordStatePath(), text);
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(BURST_GAP_MS - 1000);
    expect(c).not.toHaveBeenCalled();
    await run(2000);
    expect(c).toHaveBeenCalledTimes(1);
    const spent = saved().lookups.reduce((sum, l) => sum + l.cost, 0);
    expect(spent).toBeGreaterThanOrEqual(DAMAGED_SPEND);
    expect(logged.join()).not.toContain('canary');
  });

  // 800 may have been spent before the damage; 1Password's limit is 1,000.
  it.each([
    [65, 1],
    [66, 0],
  ])('damaged: leaves 200 for the next day (%i references)', async (count, times) => {
    write({});
    fs.writeFileSync(onePasswordStatePath(), '');
    const refs = Array.from({ length: count }, (_, i) => `op://v/i/f${i}`);
    const c = client(Object.fromEntries(refs.map((r) => [r, { value: 'aaaa' }])));
    resolver(c, { inUse: () => refs }).start();
    await run(23 * HOUR);
    expect(c).toHaveBeenCalledTimes(times);
  });

  it.each(['true', 1, {}, null, false])('ignores a malformed `asked`: %j', async (asked) => {
    const lookup = { at: Date.now() - MIN, cost: 8, asked } as unknown as LookupRecord;
    write({ lookups: [lookup, lookup, lookup] });
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c).start();
    await run(1000);
    expect(c).not.toHaveBeenCalled();
    expect(fs.readFileSync(onePasswordStatePath(), 'utf8')).not.toContain('asked');
  });

  it('is damaged, not missing, when it cannot be read', () => {
    fs.mkdirSync(onePasswordStatePath(), { recursive: true });
    expect(loadOnePasswordState()).toEqual({ status: 'damaged' });
  });

  it('makes no lookup it cannot record, and recovers when it can', async () => {
    fs.writeFileSync(path.join(dir, 'data'), 'in the way');
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(6 * MIN);
    expect(c).not.toHaveBeenCalled();
    expect(logged.join()).toContain('so none was made');
    fs.rmSync(path.join(dir, 'data'));
    await run(HOUR);
    expect(r.lookup(A)?.value).toBe('aaaa');
    // The unreadable record's assumed burst, and the one lookup made.
    expect(saved().lookups).toHaveLength(4);
  });
});

const many = (n: number) => Array.from({ length: n }, (_, i) => `op://v/i/f${i}`);
const valued = (refs: string[]) => Object.fromEntries(refs.map((r) => [r, { value: 'aaaa' }]));

describe('another token, or none', () => {
  const OTHER = 'ops_other-canary';

  it('removal drops every value, earlier ones too, and says so once', async () => {
    const c = client({ [A]: { value: 'aaaa' } }, { [A]: { value: 'bbbb' } });
    const r = resolver(c);
    r.start();
    await run(6 * HOUR + 1000);
    expect(r.lookup(A)).toEqual({ value: 'bbbb', previous: ['aaaa'] });
    const changed = vi.fn();
    r.onChange(changed);
    r.setToken(undefined);
    expect(changed.mock.calls).toEqual([[new Set([A])]]);
    expect(r.lookup(A)).toBeUndefined();
    await run(24 * HOUR);
    expect(c).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(r.status()).toMatchObject({ token: 'none', lookingUp: false });
    expect(r.status()).not.toHaveProperty('refreshedAt');
    expect(r.status()).not.toHaveProperty('nextAt');
    expect(saved().references[A]).toMatchObject({ state: 'failed', code: 'no_token' });
  });

  it('removal is handed on later when it cannot be now', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }));
    r.start();
    await run(1000);
    let broken = true;
    const applied: string[][] = [];
    r.onChange((refs) => {
      if (broken) throw new Error('broken');
      applied.push([...refs]);
    });
    r.setToken(undefined);
    await run(APPLY_RETRY_MS * 3);
    expect(applied).toEqual([]);
    broken = false;
    await run(APPLY_RETRY_MS);
    expect(applied).toEqual([[A]]);
  });

  it.each([undefined, OTHER])('ends the lookup in flight; only its cost stays (%s)', async (to) => {
    const ends: ((o: LookupOutcome) => void)[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const c = vi.fn((_t: string, _r: string[], signal?: AbortSignal): Promise<LookupOutcome> => {
      signals.push(signal);
      return new Promise((resolve) => ends.push(resolve));
    });
    const r = resolver(c);
    const changed = vi.fn();
    r.onChange(changed);
    r.start();
    await run(1000);
    r.setToken(to);
    expect(signals[0]!.aborted).toBe(true);
    const old = new Map([[A, { value: 'old-value' }]]);
    ends[0]({ ok: true, results: old, requests: 3, signedIn: true });
    await run(0);
    expect(r.lookup(A)).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    expect(Object.values(saved().references).filter((x) => x.state === 'ok')).toEqual([]);
    expect(saved().lookups[0].cost).toBe(lookupCost(1));
    await run(1000);
    expect(c.mock.calls.map(([t]) => t)).toEqual(to ? [TOKEN, OTHER] : [TOKEN]);
    if (to) {
      expect(r.status().lookingUp).toBe(true);
      expect(signals[1]!.aborted).toBe(false);
    }
  });

  it.each(['answers', 'throws'])('an ended lookup that still %s changes nothing', async (how) => {
    const ends: { resolve: (o: LookupOutcome) => void; reject: (e: Error) => void }[] = [];
    const c = vi.fn(
      (_t: string, _r: string[]): Promise<LookupOutcome> =>
        new Promise((resolve, reject) => ends.push({ resolve, reject })),
    );
    const r = resolver(c);
    r.start();
    await run(1000);
    r.setToken(OTHER);
    await run(1000);
    expect(c).toHaveBeenCalledTimes(2);
    if (how === 'throws') ends[0].reject(new Error('gone'));
    else ends[0].resolve({ ok: true, results: new Map(), requests: 1, signedIn: true });
    await run(MIN);
    // The second one is still running, alone, and nothing was marked as failed.
    expect(r.status().lookingUp).toBe(true);
    expect(c).toHaveBeenCalledTimes(2);
    expect(r.status().references.size).toBe(0);
  });

  it('replacing keeps each value until the new token is answered for it', async () => {
    const c = client(
      { [A]: { value: 'aaaa' }, [B]: { value: 'bbbb' } },
      'auth_failed',
      { [A]: { value: 'aaaa' } },
      { [A]: { value: 'aaaa' }, [B]: { code: 'not_found' } },
    );
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    await run(1000);
    const changed = vi.fn();
    r.onChange(changed);
    r.setToken(OTHER);
    await run(1000);
    expect(c.mock.calls[1][0]).toBe(OTHER);
    // A mistyped token takes nothing down.
    expect(r.lookup(A)?.value).toBe('aaaa');
    expect(r.lookup(B)?.value).toBe('bbbb');
    expect(r.status().references.get(B)).toMatchObject({ state: 'stale', code: 'auth_failed' });
    expect(changed).not.toHaveBeenCalled();
    await run(2 * HOUR);
    expect(r.lookup(A)?.value).toBe('aaaa');
    expect(r.lookup(B)).toBeUndefined();
    expect(changed.mock.calls).toEqual([[new Set([B])]]);
    expect(r.status().references.get(B)).toMatchObject({ state: 'failed', code: 'not_found' });
  });

  it('keeps the value of a reference that fails later under the same token', async () => {
    const c = client(
      { [A]: { value: 'aaaa' } },
      { [A]: { value: 'aaaa' } },
      { [A]: { code: 'not_found' } },
    );
    const r = resolver(c);
    r.start();
    await run(1000);
    r.setToken(OTHER);
    await run(7 * HOUR);
    expect(c).toHaveBeenCalledTimes(3);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('neither resets the budget nor a rate limit', async () => {
    const c = client('rate_limited', { [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    const { spent } = r.status();
    for (let i = 0; i < 5; i++) {
      r.setToken(undefined);
      r.setToken(OTHER);
      await run(1000);
    }
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.status()).toMatchObject({ spent, pause: { reason: 'rate_limited' } });
    await run(HOUR);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('tries each new token promptly, once per pause in the changes', async () => {
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    for (let i = 0; i < 6; i++) {
      r.setToken(`ops_${i}`);
      await run(300);
      r.setToken(`ops_${i}b`);
      await run(1000);
    }
    expect(c.mock.calls.map(([t]) => t).slice(1)).toEqual(
      [0, 1, 2, 3, 4, 5].map((i) => `ops_${i}b`),
    );
    expect(r.status()).not.toHaveProperty('pause');
  });

  it('one set after a removal is used promptly, however often', async () => {
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    await run(1000);
    for (let i = 0; i < 5; i++) {
      r.setToken(undefined);
      await run(5000);
      r.setToken(TOKEN);
      await run(ASKED_GATHER_MS);
      expect(r.lookup(A)?.value).toBe('aaaa');
    }
    expect(c).toHaveBeenCalledTimes(6);
  });

  it('the token in use, saved again, changes nothing', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let answer!: (o: LookupOutcome) => void;
    const c = vi.fn((_t: string, _r: string[], signal?: AbortSignal): Promise<LookupOutcome> => {
      signals.push(signal);
      return new Promise((resolve) => (answer = resolve));
    });
    const r = resolver(c);
    r.start();
    await run(1000);
    r.setToken(TOKEN);
    expect(signals[0]!.aborted).toBe(false);
    answer({ ok: true, results: new Map([[A, { value: 'aaaa' }]]), requests: 3, signedIn: true });
    await run(0);
    const before = r.status();
    for (let i = 0; i < 5; i++) r.setToken(TOKEN);
    await run(HOUR);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.status()).toMatchObject({ spent: before.spent, earlierTokenInUse: false });
  });

  it('re-reads what has a value within the refresh limit, and says it is not done yet', async () => {
    const refs = many(60); // 185 requests each time
    const c = client(valued(refs));
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    r.setToken('ops_1');
    await run(1000);
    expect(c).toHaveBeenCalledTimes(2);
    expect(r.status().earlierTokenInUse).toBe(false);
    // 555 would be more than 500, though less than 800.
    r.setToken('ops_2');
    await run(HOUR);
    expect(c).toHaveBeenCalledTimes(2);
    expect(r.status()).toMatchObject({ earlierTokenInUse: true, pause: { reason: 'budget' } });
    expect(r.lookup(refs[0])?.value).toBe('aaaa');
    expect(r.status().references.get(refs[0])).toMatchObject({ state: 'ok' });
    // Then it is made, by itself.
    await run(23 * HOUR + MIN);
    expect(c.mock.calls.at(-1)![0]).toBe('ops_2');
    expect(r.status().earlierTokenInUse).toBe(false);
  });

  it('reads what has no value at once, when the rest has to wait', async () => {
    const refs = [...many(60), B];
    write({ lookups: [{ at: Date.now() - HOUR, cost: 200 }] });
    const c = client({ ...valued(refs), [B]: { code: 'not_found' } }, valued(refs));
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    r.setToken(OTHER);
    await run(1000);
    expect(c.mock.calls.slice(1)).toEqual([[OTHER, [B], expect.any(AbortSignal)]]);
    expect(r.lookup(B)?.value).toBe('aaaa');
    expect(r.status()).toMatchObject({ earlierTokenInUse: true, pause: { reason: 'budget' } });
    await run(2 * HOUR);
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('a probe for values that are there counts as a refresh too', async () => {
    const c = client(valued([A, B]), 'unreachable', valued([A, B]));
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    await run(1000);
    write({});
    r.setToken(OTHER);
    await run(1000);
    expect(c).toHaveBeenCalledTimes(2);
    (r as unknown as { lookups: LookupState['lookups'] }).lookups.push({
      at: (r as unknown as { time(): number }).time(),
      cost: REFRESH_BUDGET - 20,
    });
    await run(2 * HOUR);
    expect(c).toHaveBeenCalledTimes(2);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('after a failure it is retried like any other lookup', async () => {
    const c = client({ [A]: { value: 'aaaa' } }, 'unreachable');
    const r = resolver(c);
    r.start();
    await run(1000);
    r.setToken(OTHER);
    await run(1000);
    expect(c).toHaveBeenCalledTimes(2);
    await run(28_000);
    expect(c).toHaveBeenCalledTimes(2);
    await run(2_000);
    expect(c).toHaveBeenCalledTimes(3);
    await run(2 * MIN);
    expect(c).toHaveBeenCalledTimes(4);
    // Spaced out again; why the last one failed is still what is shown.
    await run(2 * MIN);
    expect(c).toHaveBeenCalledTimes(4);
    expect(r.status().pause).toMatchObject({ reason: 'spacing' });
    expect(r.status().references.get(A)).toMatchObject({ state: 'stale', code: 'unreachable' });
  });

  it.each([undefined, TOKEN])(
    'reads what was added to the config by hand (before: %s)',
    async (token) => {
      const refs = [A];
      const c = client(valued([A, B]));
      const r = resolver(c, { inUse: () => refs, token });
      r.start();
      await run(1000);
      refs.push(B);
      r.setToken(OTHER);
      await run(ASKED_GATHER_MS + 100);
      expect(r.lookup(A, true)?.value).toBe('aaaa');
      expect(r.lookup(B, true)?.value).toBe('aaaa');
    },
  );

  it('saving one does not end the wait between refreshes by hand', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }));
    r.start();
    await run(1000);
    expect(r.refreshNow()).toMatchObject({ ok: true });
    await run(0);
    r.setToken(OTHER);
    await run(1000);
    expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'cooldown' });
    r.setToken(undefined);
    r.setToken(TOKEN);
    await run(1000);
    expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'cooldown' });
  });

  it('logs neither token', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }));
    r.start();
    r.setToken(OTHER);
    await run(1000);
    expect(logged.join() + fs.readFileSync(onePasswordStatePath(), 'utf8')).not.toContain('canary');
  });
});

describe("the operator's changes", () => {
  /** A daemon with one reference loaded, and a way to add more. */
  const started = async (c: ResolverOptions['client']) => {
    const refs = [A];
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    const add = (...more: string[]) => {
      refs.push(...more);
      r.configChanged();
    };
    return { r, add };
  };

  it('are looked up promptly, however many, and only what is new', async () => {
    const more = many(8);
    const c = client(valued([A, ...more]));
    const { r, add } = await started(c);
    for (const ref of more) {
      add(ref);
      await run(ASKED_GATHER_MS);
      expect(c.mock.calls.at(-1)![1]).toEqual([ref]);
      expect(r.lookup(ref)?.value).toBe('aaaa');
      await run(20_000);
    }
    expect(c).toHaveBeenCalledTimes(9);
    expect(r.status()).not.toHaveProperty('pause');
  });

  it('made in quick succession are one lookup', async () => {
    const more = many(5);
    const c = client(valued([A, ...more]));
    const { add } = await started(c);
    for (const ref of more) {
      add(ref);
      await run(ASKED_GATHER_MS - 100);
    }
    expect(c).toHaveBeenCalledTimes(1);
    await run(200);
    expect(c.mock.calls.slice(1).map(([, refs]) => refs)).toEqual([more]);
  });

  it('do not wait for a retry; an answer then brings the rest', async () => {
    const c = client('auth_failed', valued([A, B]));
    const { r, add } = await started(c);
    add(B);
    await run(ASKED_GATHER_MS + 100);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A], [B], [A]]);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('that fail are retried with the usual waits, not at once', async () => {
    const c = client(valued([A]), 'unreachable');
    const { add } = await started(c);
    add(B);
    await run(ASKED_GATHER_MS + 20_000);
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('made while a lookup is running still count when that one fails', async () => {
    const ends: ((o: LookupOutcome) => void)[] = [];
    const c = vi.fn(
      (_t: string, _r: string[]): Promise<LookupOutcome> =>
        new Promise((resolve) => ends.push(resolve)),
    );
    const { add } = await started(c);
    add(B);
    await run(5000);
    expect(c).toHaveBeenCalledTimes(1);
    ends[0]({ ok: false, code: 'auth_failed', requests: 1, signedIn: false });
    await run(1000);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A], [B]]);
  });

  it('wait for the daily budget, and say so', async () => {
    write({ lookups: [{ at: Date.now() - HOUR, cost: TOTAL_BUDGET - 10 }] });
    const c = client(valued([A, B]));
    const { r, add } = await started(c);
    add(B);
    await run(HOUR);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.status().references.get(B)).toMatchObject({ state: 'failed', code: 'budget_paused' });
    expect(r.status().pause).toMatchObject({ reason: 'budget' });
    expect(saved().resumesAt).toBeDefined();
  });

  it('wait while 1Password limits requests, and say so', async () => {
    const c = client('rate_limited', valued([A, B]));
    const { r, add } = await started(c);
    add(B);
    await run(59 * MIN);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.status().references.get(B)).toMatchObject({ code: 'rate_limited' });
    await run(2 * MIN);
    expect(r.lookup(B)?.value).toBe('aaaa');
  });

  it('do not count towards the spacing of a restart, only towards the budget', async () => {
    const more = [B, ...many(3)];
    const c = client(valued([A, ...more]));
    const { r, add } = await started(c);
    for (const ref of more) {
      add(ref);
      await run(2000);
    }
    r.setToken('ops_other-canary');
    await run(2000);
    expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    await run(2000);
    expect(c).toHaveBeenCalledTimes(7);
    const spent = 5 * lookupCost(1) + 2 * lookupCost(5);
    expect(r.status().spent).toBe(spent);
    r.stop();
    // Two restarts have room next to the first start; then they are spaced.
    for (const calls of [1, 1, 0]) {
      const again = client(valued([A]));
      const next = resolver(again);
      next.start();
      await run(5000);
      expect(again).toHaveBeenCalledTimes(calls);
      next.stop();
      if (calls === 0) {
        expect(next.status().spent).toBe(spent + 2 * lookupCost(1));
        expect(next.status().references.get(A)).toMatchObject({ code: 'spaced_out' });
      }
    }
  });

  it('that failed are retried as spaced out as any retry', async () => {
    const c = client(valued([A]), 'unreachable');
    const { add } = await started(c);
    add(B);
    // The start and two retries are the burst. The change itself isn't in it.
    await run(5 * MIN);
    expect(c).toHaveBeenCalledTimes(4);
    expect(saved().lookups.map((l) => l.asked ?? false)).toEqual([false, true, false, false]);
  });

  it('are told from what an agent brings into use, which is gathered and spaced out', async () => {
    const [D, ...agents] = many(6);
    const refs = [A];
    const c = client(valued([A, B, D, ...agents]));
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    for (const ref of agents) {
      refs.push(ref);
      r.lookup(ref);
      await run(1500);
    }
    // With the start, three; the rest wait together.
    expect(c.mock.calls.map(([, asked]) => asked)).toEqual([[A], [agents[0]], [agents[1]]]);
    expect(r.status().pause).toMatchObject({ reason: 'spacing' });
    // The operator's own change isn't held up by them, and doesn't bring them along.
    refs.push(B);
    r.configChanged();
    await run(ASKED_GATHER_MS + 100);
    expect(c.mock.calls.slice(3).map(([, asked]) => asked)).toEqual([[B]]);
    // Nor does a change that has nothing to do with them.
    r.configChanged();
    await run(2000);
    expect(c).toHaveBeenCalledTimes(4);
    await run(BURST_GAP_MS);
    expect(c.mock.calls.slice(4).map(([, asked]) => asked)).toEqual([agents.slice(2)]);
  });

  it('include saving a reference an agent brought in, which then waits no longer', async () => {
    const [D, ...more] = many(4);
    const refs = [A];
    const c = client(valued([A, D, ...more]));
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    for (const ref of more) {
      refs.push(ref);
      r.lookup(ref);
      await run(1500);
    }
    refs.push(D);
    r.lookup(D);
    await run(1500);
    expect(c).toHaveBeenCalledTimes(3);
    r.configChanged([D, A, 'op://v/not/used']);
    await run(ASKED_GATHER_MS + 100);
    expect(c.mock.calls.slice(3).map(([, asked]) => asked)).toEqual([[D]]);
    expect(saved().lookups.at(-1)!.asked).toBe(true);
  });

  it('that cannot be read from the config change nothing', async () => {
    const c = client(valued([A]));
    let broken = false;
    const r = resolver(c, {
      inUse: () => {
        if (broken) throw new Error('config-canary');
        return [A];
      },
    });
    r.start();
    await run(1000);
    broken = true;
    r.configChanged();
    await run(MIN);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.lookup(A)?.value).toBe('aaaa');
    expect(logged.join()).not.toContain('config-canary');
  });

  // The guarantee behind all of it.
  it.each([
    ['references added one by one', 1],
    ['60 references, tokens in turn', 60],
    ['60 references, the token removed and set', 60],
    ['a mix of everything', 35],
  ])('never use more than the daily budget: %s', async (how, n) => {
    const refs = many(n);
    const spent: { at: number; cost: number }[] = [];
    let calls = 0;
    const r = resolver(
      (_t, asked) => {
        spent.push({ at: Date.now(), cost: lookupCost(asked.length) });
        const use = { requests: 3, signedIn: true };
        return Promise.resolve(
          how === 'a mix of everything' && ++calls % 3 === 0
            ? { ok: false, code: 'timeout', ...use }
            : { ok: true, results: new Map(Object.entries(valued(asked))), ...use },
        );
      },
      { inUse: () => refs },
    );
    r.start();
    const mixed = how === 'a mix of everything';
    for (let i = 0; i < 30 * 12; i++) {
      await run(5 * MIN);
      if (how.startsWith('references') || (mixed && i % 7 === 0)) {
        refs.push(`op://v/new/f${i}`);
        if (mixed && i % 2 === 0) r.lookup(refs.at(-1)!);
        else r.configChanged();
      }
      if (how.includes('tokens in turn') || (mixed && i % 5 === 0)) r.setToken(`ops_${i % 2}`);
      if (how.includes('removed') || (mixed && i % 11 === 0)) {
        r.setToken(undefined);
        r.setToken('ops_x');
      }
      if (mixed) r.refreshNow();
    }
    expect(spent.length).toBeGreaterThan(2);
    let most = 0;
    for (const { at } of spent) {
      const day = spent.filter((s) => s.at >= at && s.at < at + 24 * HOUR);
      most = Math.max(
        most,
        day.reduce((sum, s) => sum + s.cost, 0),
      );
    }
    expect(most).toBeLessThanOrEqual(TOTAL_BUDGET);
    expect(most).toBeGreaterThan(REFRESH_BUDGET - lookupCost(60));
  });
});

describe('refreshing by hand', () => {
  it('asks again for everything, including what was not found, once a minute', async () => {
    const c = client(
      { [A]: { value: 'aaaa' }, [B]: { code: 'not_found' } },
      { [A]: { value: 'aaab' }, [B]: { value: 'bbbb' } },
    );
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    await run(HOUR);
    expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    expect(r.refreshNow()).toEqual({ ok: true, joined: true });
    await run(0);
    expect(c.mock.calls[1][1]).toEqual([A, B]);
    expect(r.lookup(A)?.value).toBe('aaab');
    expect(r.lookup(B)?.value).toBe('bbbb');
    const again = Date.now() + REFRESH_COOLDOWN_MS;
    const refused = r.refreshNow();
    expect(refused).toMatchObject({ ok: false, reason: 'cooldown' });
    expect(Math.abs((refused as { until: number }).until - again)).toBeLessThan(100);
    expect(r.status().refreshableAt).toBeDefined();
    await run(REFRESH_COOLDOWN_MS);
    expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    await run(0);
    expect(c).toHaveBeenCalledTimes(3);
    expect(r.status().refreshedAt).toBeDefined();
  });

  it('shares a lookup of everything that is running anyway', async () => {
    const ends: (() => void)[] = [];
    const c = vi.fn(
      (_t: string, asked: string[]): Promise<LookupOutcome> =>
        new Promise((resolve) => {
          const results = new Map(Object.entries(valued(asked)));
          ends.push(() => resolve({ ok: true, requests: 3, signedIn: true, results }));
        }),
    );
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    for (const wait of [1000, 6 * HOUR]) {
      await run(wait);
      expect(r.refreshNow()).toEqual({ ok: true, joined: true });
      ends.at(-1)!();
      await run(5000);
    }
    expect(c.mock.calls.map(([, asked]) => asked)).toEqual([
      [A, B],
      [A, B],
    ]);
  });

  it('makes one lookup at a time, also when another was about to start', async () => {
    const refs = [A];
    const ends: (() => void)[] = [];
    const c = vi.fn(
      (_t: string, asked: string[]): Promise<LookupOutcome> =>
        new Promise((resolve) => {
          const results = new Map(Object.entries(valued(asked)));
          ends.push(() => resolve({ ok: true, requests: 3, signedIn: true, results }));
        }),
    );
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    ends[0]();
    await run(1000);
    refs.push(B);
    r.configChanged();
    expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    await run(20_000);
    expect(c.mock.calls.map(([, asked]) => asked)).toEqual([[A], [A, B]]);
    ends[1]();
    await run(5000);
    expect(c).toHaveBeenCalledTimes(2);
  });

  describe('while only some are being looked up', () => {
    /** A and B loaded, and a lookup of `added` running until `end` is called. */
    const during = async (state?: Partial<LookupState>) => {
      if (state) write(state);
      const refs = [A, B];
      const ends: ((o?: LookupOutcome) => void)[] = [];
      let now = 0;
      let most = 0;
      const c = vi.fn((_t: string, asked: string[]): Promise<LookupOutcome> => {
        most = Math.max(most, ++now);
        const good: LookupOutcome = {
          ok: true,
          requests: 3,
          signedIn: true,
          results: new Map(Object.entries(valued(asked))),
        };
        return new Promise((resolve) => {
          const end = (o: LookupOutcome = good) => {
            now--;
            resolve(o);
          };
          if (c.mock.calls.length === 1) end();
          else ends.push(end);
        });
      });
      const r = resolver(c, { inUse: () => refs });
      r.start();
      await run(1000);
      const added = 'op://v/i/added';
      refs.push(added);
      r.configChanged();
      await run(ASKED_GATHER_MS + 100);
      const asked = () => c.mock.calls.slice(1).map(([, x]) => x);
      expect(asked()).toEqual([[added]]);
      return { r, refs, added, ends, asked, most: () => most };
    };

    it('reads the rest after it, once for any number of clicks', async () => {
      const { r, added, ends, asked, most } = await during();
      expect(r.refreshNow()).toEqual({ ok: true, joined: false });
      expect(r.refreshNow()).toEqual({ ok: true, joined: true });
      await run(1000);
      expect(asked()).toHaveLength(1);
      ends[0]();
      await run(100);
      expect(asked()).toEqual([[added], [A, B, added]]);
      expect(r.refreshNow()).toEqual({ ok: true, joined: true });
      ends[1]();
      await run(5000);
      expect(asked()).toHaveLength(2);
      expect(most()).toBe(1);
      expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'cooldown' });
    });

    it('also when that one fails', async () => {
      const { r, added, ends, asked } = await during();
      r.refreshNow();
      await run(1000);
      ends[0]({ ok: false, code: 'timeout', requests: 1, signedIn: false });
      await run(100);
      // One reference first, as after any failure.
      expect(asked()).toEqual([[added], [A]]);
      expect(r.refreshNow()).toEqual({ ok: true, joined: true });
      ends[1]();
      await run(100);
      expect(asked()[2]).toEqual([A, B, added]);
      ends[2]({ ok: false, code: 'timeout', requests: 1, signedIn: false });
      // That was it: from here on it is a retry like any other.
      await run(10_000);
      expect(asked()).toHaveLength(3);
    });

    it('does not wait for a reference that is no longer used', async () => {
      const { r, refs, added, ends, asked } = await during();
      r.refreshNow();
      refs.splice(1, 1);
      ends[0]();
      await run(100);
      expect(asked()[1]).toEqual([A, added]);
      ends[1]();
      await run(REFRESH_COOLDOWN_MS);
      refs.push(B);
      r.configChanged();
      await run(ASKED_GATHER_MS + 100);
      expect(asked()[2]).toEqual([B]);
      expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    });

    it('is refused when the rest can no longer be read today', async () => {
      const { r, ends, asked } = await during({
        lookups: [{ at: Date.now() - HOUR, cost: REFRESH_BUDGET - lookupCost(2) - 1 }],
      });
      // Only what is being read already has no value.
      expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'budget' });
      ends[0]();
      await run(5000);
      expect(asked()).toHaveLength(1);
    });

    it('is refused so soon after another', async () => {
      const refs = [A];
      let end: (() => void) | undefined;
      const c = vi.fn((_t: string, asked: string[]): Promise<LookupOutcome> => {
        const good = { ok: true as const, requests: 3, signedIn: true };
        const results = new Map(Object.entries(valued(asked)));
        return new Promise((resolve) => {
          if (asked.includes(B)) end = () => resolve({ ...good, results });
          else resolve({ ...good, results });
        });
      });
      const r = resolver(c, { inUse: () => refs });
      r.start();
      await run(1000);
      r.refreshNow();
      await run(1000);
      refs.push(B);
      r.configChanged();
      await run(ASKED_GATHER_MS + 100);
      expect(end).toBeDefined();
      expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'cooldown' });
    });
  });

  it('is refused while 1Password limits requests', async () => {
    const c = client({ [A]: { value: 'aaaa' } }, 'rate_limited');
    const r = resolver(c);
    r.start();
    await run(6 * HOUR + 1000);
    expect(c).toHaveBeenCalledTimes(2);
    await run(2 * MIN);
    expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'rate_limited' });
    expect(r.status().pause).toMatchObject({ reason: 'rate_limited' });
    await run(MIN);
    expect(c).toHaveBeenCalledTimes(2);
  });

  it('says until when 1Password limits requests, not when the next refresh is', async () => {
    const r = resolver(client({ [A]: { value: 'aaaa' } }, 'rate_limited'));
    r.start();
    await run(1000);
    r.refreshNow();
    await run(1000);
    const { pause, nextAt } = r.status();
    expect(pause!.reason).toBe('rate_limited');
    expect(Math.abs(pause!.until! - Date.now() - HOUR)).toBeLessThan(5000);
    expect(nextAt! - Date.now()).toBeGreaterThan(5 * HOUR);
    await run(HOUR + 1000);
    expect(r.status()).not.toHaveProperty('pause');
  });

  it('gets past a retry that is waiting, not past the budget', async () => {
    const refs = many(60);
    write({ lookups: [{ at: Date.now() - HOUR, cost: 200 }] });
    const c = client(valued(refs));
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    expect(r.refreshNow()).toMatchObject({ ok: false, reason: 'budget' });
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.status().spent).toBe(200 + lookupCost(60));
    expect(r.status().spent).toBeLessThanOrEqual(REFRESH_BUDGET);
  });

  it('uses the rest of the day only for what has no value', async () => {
    const refs = [...many(60), B];
    write({ lookups: [{ at: Date.now() - HOUR, cost: 200 }] });
    const c = client({ ...valued(refs), [B]: { code: 'not_found' } });
    const r = resolver(c, { inUse: () => refs });
    r.start();
    await run(1000);
    expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    await run(0);
    expect(c.mock.calls[1][1]).toEqual([B]);
  });

  it('is not spaced out', async () => {
    const c = client({ [A]: { value: 'aaaa' } });
    const r = resolver(c);
    r.start();
    for (let i = 0; i < 6; i++) {
      await run(REFRESH_COOLDOWN_MS + 1000);
      expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    }
    await run(0);
    expect(c).toHaveBeenCalledTimes(7);
  });

  it('says when there are too many references for any day', async () => {
    const r = resolver(client({}), { inUse: () => many(166) });
    r.start();
    await run(1000);
    expect(r.refreshNow()).toEqual({ ok: false, reason: 'too_many_references' });
    expect(r.status().pause).toEqual({ reason: 'too_many_references' });
  });

  it('tries at once after an outage, starting with one reference', async () => {
    const c = client('unreachable', valued([A, B]));
    const r = resolver(c, { inUse: () => [A, B] });
    r.start();
    await run(1000);
    expect(r.refreshNow()).toEqual({ ok: true, joined: false });
    await run(1000);
    expect(c.mock.calls.map(([, refs]) => refs)).toEqual([[A, B], [A], [B]]);
    expect(r.lookup(B)?.value).toBe('aaaa');
  });
});

it('status holds no value and no token', async () => {
  const r = resolver(client({ [A]: { value: 'value-canary' } }));
  r.start();
  await run(1000);
  const s = r.status();
  expect(JSON.stringify({ ...s, references: [...s.references] })).not.toContain('canary');
  expect(s).toMatchObject({ token: 'set', spent: 8 });
  expect(s.nextAt! - Date.now()).toBeGreaterThan(5 * HOUR);
});

it('refreshIntervalMs accepts 1 to 168 hours and defaults to 6', () => {
  expect(refreshIntervalMs(undefined)).toBe(6 * HOUR);
  expect(refreshIntervalMs(1)).toBe(HOUR);
  expect(refreshIntervalMs(168)).toBe(168 * HOUR);
  for (const bad of [0, 0.5, 169, NaN, Infinity, '6', null]) {
    expect(refreshIntervalMs(bad)).toBe(6 * HOUR);
  }
});
