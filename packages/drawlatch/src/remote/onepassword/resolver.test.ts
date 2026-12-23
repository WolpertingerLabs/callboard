import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LookupOutcome, ReferenceResult } from './client.js';
import {
  BURST_GAP_MS,
  DAILY_BUDGET,
  lookupCost,
  OnePasswordResolver,
  PREVIOUS_VALUE_MS,
  refreshIntervalMs,
  type ResolverOptions,
} from './resolver.js';
import { loadOnePasswordState, onePasswordStatePath, type LookupState } from './state.js';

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

/** A client that gives these answers in turn, repeating the last. */
function client(...answers: Answer[]) {
  let i = 0;
  return vi.fn((_token: string, _refs: string[]): Promise<LookupOutcome> => {
    const a = answers[Math.min(i++, answers.length - 1)];
    return Promise.resolve(
      typeof a === 'string'
        ? { ok: false, code: a }
        : { ok: true, results: new Map(Object.entries(a)) },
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
    expect(c.mock.calls).toEqual([[TOKEN, [A, B]]]);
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
    answer({ ok: true, results: new Map([[A, { value: 'aaaa' }]]) });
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
    answer({ ok: true, results: new Map([[A, { value: 'aaaa' }]]) });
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
    resolver(c, { now: () => Date.now() + tick++ }).start();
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
    expect(saved().references[A].code).toBe('budget_paused');
    await run(BURST_GAP_MS);
    expect(c).toHaveBeenCalledTimes(1);
    expect(r.lookup(A)?.value).toBe('aaaa');
  });

  it('never exceeds the daily estimate, however often it fails', async () => {
    const c = client('unreachable');
    resolver(c, { inUse: () => [A, B], random: () => 0 }).start();
    await run(24 * HOUR);
    expect(c.mock.calls.length * lookupCost(2)).toBeLessThanOrEqual(DAILY_BUDGET);
    expect(c.mock.calls.length).toBeGreaterThan(10);
  });

  it('waits for spent requests to expire', async () => {
    const now = Date.now();
    write({ lookups: [{ at: now - 23 * HOUR, cost: DAILY_BUDGET }] });
    const c = client({ [A]: { value: 'aaaa' } });
    resolver(c).start();
    await run(59 * MIN);
    expect(c).not.toHaveBeenCalled();
    await run(2 * MIN);
    expect(c).toHaveBeenCalledTimes(1);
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

  it('treats a time in the future as now, not as free or as forever', async () => {
    const now = Date.now();
    write({
      lookups: [{ at: now + 1000 * HOUR, cost: DAILY_BUDGET }],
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
    expect(spent).toBeGreaterThanOrEqual(DAILY_BUDGET / 2);
    expect(logged.join()).not.toContain('canary');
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

it('refreshIntervalMs accepts 1 to 168 hours and defaults to 6', () => {
  expect(refreshIntervalMs(undefined)).toBe(6 * HOUR);
  expect(refreshIntervalMs(1)).toBe(HOUR);
  expect(refreshIntervalMs(168)).toBe(168 * HOUR);
  for (const bad of [0, 0.5, 169, NaN, Infinity, '6', null]) {
    expect(refreshIntervalMs(bad)).toBe(6 * HOUR);
  }
});
