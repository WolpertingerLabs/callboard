/**
 * Rotated refresh tokens are scoped to (credential, canonical token endpoint),
 * and shared by every caller holding that credential.
 *
 * Two real loopback token servers record every refresh token they receive,
 * rotate on every grant, and detect reuse: a refresh token presented twice
 * revokes its whole token family, as several providers do. The TokenManager
 * talks to them through the real egress-guarded fetch (loopback opted in), so
 * the request path is the production one.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OAuth2Config } from '../../shared/config.js';
import { egressPolicyFor } from '../../shared/egress-policy.js';
import { canonicalTokenUrl, TokenManager, type TokenKey } from './token-manager.js';

const CLIENT_ID = 'shared-client-id';
const CLIENT_SECRET = 'shared-client-secret';
const REFRESH_TOKEN = 'shared-original-refresh-token';

const secrets: Record<string, string> = {
  C_ID: CLIENT_ID,
  C_SECRET: CLIENT_SECRET,
  C_REFRESH: REFRESH_TOKEN,
};
const resolveSecret = (name: string): string | undefined => secrets[name];

const OTHER_REFRESH_TOKEN = 'other-callers-own-refresh-token';
/** A caller with its own refresh token (same client). */
const resolveOtherSecret = (name: string): string | undefined =>
  name === 'C_REFRESH' ? OTHER_REFRESH_TOKEN : secrets[name];

const LOOPBACK = egressPolicyFor(['127.0.0.1/32']);

interface TokenServer {
  name: string;
  url: string;
  port: number;
  /** Every refresh_token value received, in order. */
  received: string[];
  /** Every refresh token this server issued. */
  issued: string[];
  /** How many token families were revoked for reuse. */
  revocations: number;
  /** When set, the next response waits for this promise. */
  hold?: Promise<void>;
  close: () => Promise<void>;
}

async function startTokenServer(name: string): Promise<TokenServer> {
  let n = 0;
  const state = { received: [] as string[], issued: [] as string[], revocations: 0 } as TokenServer;
  /** Which family each refresh token belongs to (a configured one starts its own). */
  const familyOf = new Map<string, string>();
  const spent = new Set<string>();
  const revoked = new Set<string>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const sent = form.get('refresh_token') ?? '';
        state.received.push(sent);
        if (state.hold) await state.hold;
        const family = familyOf.get(sent) ?? sent;
        if (spent.has(sent) && !revoked.has(family)) {
          revoked.add(family);
          state.revocations++;
        }
        if (revoked.has(family)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        spent.add(sent);
        n++;
        const rotated = `${name}-rotated-${n}`;
        state.issued.push(rotated);
        familyOf.set(rotated, family);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `${name}-access-${n}`,
            expires_in: 3600,
            refresh_token: rotated,
          }),
        );
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.name = name;
  state.port = port;
  state.url = `http://127.0.0.1:${port}/oauth/token`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}

function config(tokenUrl: string, overrides: Partial<OAuth2Config> = {}): OAuth2Config {
  return {
    tokenUrl,
    grant: 'refresh_token',
    clientAuth: 'basic',
    secretRefs: { clientId: 'C_ID', clientSecret: 'C_SECRET', refreshToken: 'C_REFRESH' },
    ...overrides,
  };
}

describe('rotated refresh tokens are scoped to endpoint and credential', () => {
  let a: TokenServer;
  let b: TokenServer;
  let clock: number;
  let tm: TokenManager;

  beforeEach(async () => {
    a = await startTokenServer('A');
    b = await startTokenServer('B');
    clock = 1_000_000;
    tm = new TokenManager({ now: () => clock });
  });

  afterEach(async () => {
    await Promise.all([a.close(), b.close()]);
  });

  const token = (key: TokenKey, cfg: OAuth2Config, resolve = resolveSecret) =>
    tm.getToken(key, cfg, resolve, { egress: LOOPBACK }).then((t) => t.accessToken);

  /** Expire every cached access token. */
  const expireAll = () => {
    clock += 2 * 3600 * 1000;
  };

  it('never sends a token rotated by endpoint A to endpoint B', async () => {
    const alice = { connection: 'svc-a', caller: 'alice' };
    const aliceB = { connection: 'svc-b', caller: 'alice' };

    expect(await token(alice, config(a.url))).toBe('A-access-1');
    expect(await token(aliceB, config(b.url))).toBe('B-access-1');
    expireAll();
    expect(await token(alice, config(a.url))).toBe('A-access-2');
    expect(await token(aliceB, config(b.url))).toBe('B-access-2');

    // Each endpoint got the configured token, then only its own rotation.
    expect(a.received).toEqual([REFRESH_TOKEN, 'A-rotated-1']);
    expect(b.received).toEqual([REFRESH_TOKEN, 'B-rotated-1']);
    for (const t of a.issued) expect(b.received).not.toContain(t);
    for (const t of b.issued) expect(a.received).not.toContain(t);
  });

  it('keeps one connection at two endpoints apart too', async () => {
    // Same connection alias, same caller, same credentials; only the URL moves.
    const key = { connection: 'svc', caller: 'alice' };
    await token(key, config(a.url));
    await token(key, config(b.url));
    expect(b.received).toEqual([REFRESH_TOKEN]);
  });

  it('shares one rotation between callers holding the same credential at one endpoint', async () => {
    // Regression: with a provider that revokes a token family on reuse,
    // per-caller rotations would make bob replay the spent configured token
    // after alice's rotation, revoking the family for both of them.
    const alice = { connection: 'svc', caller: 'alice' };
    const bob = { connection: 'svc', caller: 'bob' };

    expect(await token(alice, config(a.url))).toBe('A-access-1');
    expect(await token(bob, config(a.url))).toBe('A-access-2');
    expireAll();
    expect(await token(bob, config(a.url))).toBe('A-access-3');
    expect(await token(alice, config(a.url))).toBe('A-access-4');

    expect(a.received).toEqual([REFRESH_TOKEN, 'A-rotated-1', 'A-rotated-2', 'A-rotated-3']);
    expect(a.revocations).toBe(0);
  });

  it('serializes callers sharing a credential at one endpoint', async () => {
    const results = await Promise.all(
      ['alice', 'bob', 'carol'].map((caller) =>
        token({ connection: 'svc', caller }, config(a.url)),
      ),
    );
    expect(results.sort()).toEqual(['A-access-1', 'A-access-2', 'A-access-3']);
    // Each request sent the rotation the previous one received.
    expect(a.received).toEqual([REFRESH_TOKEN, 'A-rotated-1', 'A-rotated-2']);
    expect(a.revocations).toBe(0);
  });

  it('keeps callers with different credentials apart', async () => {
    const alice = { connection: 'svc', caller: 'alice' };
    const bob = { connection: 'svc', caller: 'bob' };

    await token(alice, config(a.url));
    await token(bob, config(a.url), resolveOtherSecret);
    expireAll();
    await token(bob, config(a.url), resolveOtherSecret);
    await token(alice, config(a.url));

    expect(a.received).toEqual([
      REFRESH_TOKEN, // alice: configured
      OTHER_REFRESH_TOKEN, // bob: his own configured token, not alice's A-rotated-1
      'A-rotated-2', // bob: the rotation of his own token
      'A-rotated-1', // alice: the rotation of hers
    ]);
    expect(a.revocations).toBe(0);
  });

  it('treats equivalent spellings of one token URL as one endpoint', async () => {
    const key = { connection: 'svc', caller: 'alice' };
    const spelled = `HTTP://127.0.0.1:${a.port}/oauth/x/../token#frag`;
    expect(canonicalTokenUrl(spelled)).toBe(a.url);
    await token(key, config(a.url));
    expireAll();
    await token({ connection: 'svc2', caller: 'alice' }, config(spelled));
    expect(a.received).toEqual([REFRESH_TOKEN, 'A-rotated-1']);
  });

  it('does not make one endpoint wait for another', async () => {
    let release!: () => void;
    a.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const atA = token({ connection: 'svc-a', caller: 'alice' }, config(a.url));
    await vi.waitFor(() => expect(a.received).toHaveLength(1));
    // A is still holding its answer; B completes regardless.
    expect(await token({ connection: 'svc-b', caller: 'alice' }, config(b.url))).toBe('B-access-1');
    release();
    expect(await atA).toBe('A-access-1');
    expect(a.received).toEqual([REFRESH_TOKEN]);
    expect(b.received).toEqual([REFRESH_TOKEN]);
  });

  it('two callers refreshing one credential at two endpoints at once stay apart', async () => {
    const round = () =>
      Promise.all([
        token({ connection: 'svc', caller: 'alice' }, config(a.url)),
        token({ connection: 'svc', caller: 'bob' }, config(b.url)),
        token({ connection: 'svc', caller: 'bob' }, config(a.url)),
        token({ connection: 'svc', caller: 'alice' }, config(b.url)),
      ]);
    expect((await round()).every((r) => /^[AB]-access-\d$/.test(r))).toBe(true);
    expireAll();
    await round();
    // Each server saw one serialized chain of its own rotations, starting from
    // the configured token, and never a token the other server issued.
    for (const s of [a, b]) {
      expect(s.received).toEqual([REFRESH_TOKEN, ...s.issued.slice(0, 3)]);
      expect(s.revocations).toBe(0);
    }
    for (const t of a.issued) expect(b.received).not.toContain(t);
    for (const t of b.issued) expect(a.received).not.toContain(t);
  });

  // ── Positive controls: sharing that must keep working ────────────────────

  it('still coalesces concurrent requests for one identity into one call', async () => {
    const key = { connection: 'svc', caller: 'alice' };
    const results = await Promise.all(Array.from({ length: 5 }, () => token(key, config(a.url))));
    expect(new Set(results)).toEqual(new Set(['A-access-1']));
    expect(a.received).toEqual([REFRESH_TOKEN]);
  });

  it("still serializes one caller's connections that share a token at one endpoint", async () => {
    const results = await Promise.all([
      token({ connection: 'svc', caller: 'alice' }, config(a.url)),
      token(
        { connection: 'svc-scoped', caller: 'alice' },
        config(a.url, { scopes: ['x'], verifyGrantedScopes: false }),
      ),
    ]);
    expect(results.sort()).toEqual(['A-access-1', 'A-access-2']);
    // The second request sent the rotation the first one received.
    expect(a.received).toEqual([REFRESH_TOKEN, 'A-rotated-1']);
  });

  it('logs no refresh or access token', async () => {
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const prev = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'debug';
    try {
      await token({ connection: 'svc', caller: 'alice' }, config(a.url));
      expireAll();
      await token({ connection: 'svc', caller: 'alice' }, config(a.url));
      const logged = spies
        .flatMap((s): unknown[] => s.mock.calls.flat())
        .map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
        .join('\n');
      for (const secret of [REFRESH_TOKEN, CLIENT_SECRET, ...a.issued, 'A-access-1']) {
        expect(logged).not.toContain(secret);
      }
    } finally {
      if (prev === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = prev;
      for (const s of spies) s.mockRestore();
    }
  });
});

describe('canonicalTokenUrl', () => {
  it('normalises scheme, host case, default port, dot segments and fragment', () => {
    expect(canonicalTokenUrl('HTTPS://Accounts.Example.COM:443/a/./b/../token#x')).toBe(
      'https://accounts.example.com/a/token',
    );
  });

  it('keeps the port, path and query that make endpoints distinct', () => {
    expect(canonicalTokenUrl('https://h:8443/token')).toBe('https://h:8443/token');
    expect(canonicalTokenUrl('https://h/token?tenant=1')).toBe('https://h/token?tenant=1');
    expect(canonicalTokenUrl('https://h/token')).not.toBe(canonicalTokenUrl('https://h/token/'));
  });
});
