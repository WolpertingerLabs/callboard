/**
 * The worker boundary: whatever happens inside, the daemon gets a code. The
 * inline workers stand in for the SDK misbehaving; the last block runs the real
 * worker file, with a mock SDK for its error mapping and once with the real
 * one (a malformed token, which it refuses before any network use).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { runLookupWorker, workerEnv, workerLookup } from './client.js';
import type { WorkerReply } from './client.js';

const script = (code: string) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
const CRASH =
  "process.nextTick(() => { throw new Error('panic-canary'); }); setInterval(() => {}, 1000);";
const REPORT_ENV = `
  import { parentPort, workerData } from 'node:worker_threads';
  console.log('stdout-canary');
  console.error('stderr-canary');
  const value = JSON.stringify(process.env);
  parentPort.postMessage({ ok: true, results: [[workerData.refs[0], { value }]] });`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('runLookupWorker', () => {
  it.each([
    ['throws outside any promise', script(CRASH), 'crashed'],
    ['exits silently', script('process.exit(0)'), 'crashed'],
    ['never yields', script('for (;;) {}'), 'timeout'],
    ['does not exist', new URL('./no-such-worker.mjs', import.meta.url), 'crashed'],
  ])('a worker that %s is contained', async (_what, entry, code) => {
    await expect(runLookupWorker('ops_x', ['op://a/b/c'], entry, 1500)).resolves.toEqual({
      ok: false,
      code,
      requests: 0,
      signedIn: false,
    });
  });

  it('knows what a worker did even when it dies', async () => {
    const code = `
      const { workerData } = require('node:worker_threads');
      Atomics.add(workerData.use, 0, 7);
      Atomics.store(workerData.use, 1, 1);
      process.exit(0);`;
    const entry = script(`import { createRequire } from 'node:module';
      const require = createRequire('/'); ${code}`);
    expect(await runLookupWorker('ops_x', ['r'], entry)).toMatchObject({
      code: 'crashed',
      requests: 7,
      signedIn: true,
    });
  });

  it('ends the worker when told to, and knows what it had cost', async () => {
    const code = `
      import { workerData } from 'node:worker_threads';
      Atomics.add(workerData.use, 0, 2);
      setInterval(() => {}, 1000);`;
    const ending = new AbortController();
    const outcome = runLookupWorker('ops_x', ['r'], script(code), 30_000, ending.signal);
    await new Promise((resolve) => setTimeout(resolve, 500));
    ending.abort();
    expect(await outcome).toMatchObject({ ok: false, requests: 2, signedIn: false });
    const late = runLookupWorker('ops_x', ['r'], script(code), 30_000, ending.signal);
    expect(await late).toMatchObject({ ok: false, requests: 0 });
  });

  it('passes the worker only the proxy settings, and discards its output', async () => {
    vi.stubEnv('ALICE_GITHUB_TOKEN', 'secret');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:1');
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const outcome = await runLookupWorker('ops_x', ['r'], script(REPORT_ENV));
    const text = [...out.mock.calls, ...err.mock.calls].map(([chunk]) => String(chunk)).join('');
    expect(text).not.toContain('-canary');
    if (!outcome.ok) throw new Error(outcome.code);
    const result = outcome.results.get('r');
    const env = JSON.parse((result as { value: string }).value) as Record<string, string>;
    expect(env).toEqual(workerEnv());
    expect(env.HTTPS_PROXY).toBe('http://proxy.invalid:1');
    expect(env).not.toHaveProperty('ALICE_GITHUB_TOKEN');
    expect(env).not.toHaveProperty('PATH');
  });
});

describe('the worker', () => {
  const use = new Int32Array(2);
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Run worker.ts in this thread against a mock SDK. */
  async function reply(sdk: () => unknown, refs = ['op://a/b/c']): Promise<WorkerReply> {
    const postMessage = vi.fn();
    use.fill(0);
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({
      parentPort: { postMessage },
      workerData: { token: 'ops_x', refs, use },
    }));
    vi.doMock('@1password/sdk', sdk as () => Record<string, unknown>);
    try {
      await import('./worker.js');
    } finally {
      vi.doUnmock('node:worker_threads');
      vi.doUnmock('@1password/sdk');
    }
    expect(postMessage).toHaveBeenCalledTimes(1);
    return postMessage.mock.calls[0][0] as WorkerReply;
  }
  const failing = (err: unknown) => () => ({
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the SDK rejects with plain strings
    createClient: () => Promise.reject(err),
  });

  class RateLimitExceededError extends Error {}
  it.each([
    [new RateLimitExceededError('x'), 'rate_limited'],
    [new Error('authentication error: rate limit exceeded'), 'rate_limited'],
    [new Error('authentication error: internal server error'), 'unreachable'],
    [new Error('error sending request for url'), 'unreachable'],
    [new Error('you are not authenticated'), 'auth_failed'],
    [new Error('invalid user input: service account token had invalid format'), 'auth_failed'],
    ['a plain string', 'unknown'],
  ])('maps a failure to a code, dropping its text (%#)', async (err, code) => {
    expect(await reply(failing(err))).toEqual({ ok: false, code });
  });

  it('reports a missing SDK', async () => {
    const missing = () => {
      throw new Error('Cannot find package');
    };
    expect(await reply(missing)).toEqual({ ok: false, code: 'sdk_unavailable' });
  });

  it('maps each reference', async () => {
    const individualResponses = {
      ok: { content: { secret: 'v' } },
      gone: { error: { type: 'itemNotFound', message: 'text-canary' } },
      many: { error: { type: 'tooManyItems' } },
      odd: { error: { type: 'constructor' } },
      empty: {},
    };
    const refs = [...Object.keys(individualResponses), 'absent', 'toString'];
    const r = await reply(
      () => ({
        createClient: () =>
          Promise.resolve({
            secrets: { resolveAll: () => Promise.resolve({ individualResponses }) },
          }),
      }),
      refs,
    );
    expect(r).toEqual({
      ok: true,
      results: [
        ['ok', { value: 'v' }],
        ['gone', { code: 'not_found' }],
        ['many', { code: 'ambiguous' }],
        ['odd', { code: 'unknown' }],
        ['empty', { code: 'unknown' }],
        ['absent', { code: 'unknown' }],
        ['toString', { code: 'unknown' }],
      ],
    });
  });

  it('counts requests, and whether it got past the sign-in', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline')));
    const signIn = async () => {
      for (let i = 0; i < 2; i++) await fetch('https://x.invalid/').catch(() => undefined);
    };
    await reply(() => ({
      createClient: async () => {
        await signIn();
        throw new Error('error sending request');
      },
    }));
    expect([...use]).toEqual([2, 0]);
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline')));
    await reply(() => ({
      createClient: async () => {
        await signIn();
        return { secrets: { resolveAll: () => Promise.reject(new Error('timeout')) } };
      },
    }));
    expect([...use]).toEqual([2, 1]);
  });

  it('loads the real SDK in a real worker', async () => {
    await expect(workerLookup('ops_!!', ['op://a/b/c'])).resolves.toEqual({
      ok: false,
      code: 'auth_failed',
      requests: 0,
      signedIn: false,
    });
  });
});

describe('the SDK', () => {
  const src = path.resolve(import.meta.dirname, '../..');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
  );
  const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');

  it('is imported by the worker only', () => {
    const importers = files.filter((f) => /(import\(|from )'@1password/.test(read(f)));
    expect(importers).toEqual([path.join('remote', 'onepassword', 'worker.ts')]);
  });

  it('cannot be swapped by a setting: no variable or config picks the client or worker', () => {
    // The only environment read is the proxy allowlist, as a default argument.
    for (const f of ['client.ts', 'worker.ts', 'resolver.ts', 'state.ts']) {
      const env = read(path.join('remote', 'onepassword', f)).match(/process\.env\S*/g) ?? [];
      expect(env, f).toEqual(f === 'client.ts' ? ['process.env):'] : []);
    }
    const uses = files.flatMap((f) => (read(f).includes('runLookupWorker(') ? [f] : []));
    expect(uses).toEqual([path.join('remote', 'onepassword', 'client.ts')]);
    expect(read('remote/server.ts')).toContain('client: workerLookup,');
  });
});
