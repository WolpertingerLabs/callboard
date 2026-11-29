/**
 * The egress guard against real local sockets, with every hostname resolved
 * by an injected resolver: no test here touches real DNS. Upstreams listen on
 * 127.0.0.1, which the policies under test allow only by explicit CIDR, so
 * "refused" and "allowed" are both about the guard, not the network.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  connectorEgressWarnings,
  EgressBlockedError,
  egressRefusal,
  guardedFetch,
  guardedWebSocket,
  resetEgressDispatchers,
  resolveEgress,
  setEgressResolverForTesting,
  type EgressResolver,
} from './egress-guard.js';
import { safeFetch } from './safe-fetch.js';
import type { Route } from '../shared/config.js';
import { offlineResolver } from './__fixtures__/offline-resolver.js';

const LOCAL = { allowPrivateNetwork: ['127.0.0.1/32'] };

/** A resolver from a fixed table, counting lookups per name. */
function tableResolver(table: Record<string, string[] | (() => string[])>) {
  const calls: string[] = [];
  const resolve: EgressResolver = (hostname) => {
    calls.push(hostname);
    const entry = Object.hasOwn(table, hostname) ? table[hostname] : undefined;
    if (!entry) {
      return Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
    }
    const addresses = typeof entry === 'function' ? entry() : entry;
    return Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };
  return { resolve, calls };
}

let server: http.Server;
let port: number;
/** Every request the upstream received: Host header and path. */
const received: { host?: string; url?: string }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    received.push({ host: req.headers.host, url: req.url });
    if (req.url === '/redirect-internal') {
      res.writeHead(302, { location: `http://127.0.0.2:${port}/secret` });
      res.end();
      return;
    }
    if (req.url === '/redirect-rebound') {
      res.writeHead(302, { location: `http://rebound.test:${port}/secret` });
      res.end();
      return;
    }
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  setEgressResolverForTesting(offlineResolver);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  setEgressResolverForTesting(offlineResolver);
  received.length = 0;
});

describe('guardedFetch: hostnames', () => {
  it('refuses a hostname that resolves to loopback by default, before connecting', async () => {
    const { resolve, calls } = tableResolver({ 'api.test': ['127.0.0.1'] });
    setEgressResolverForTesting(resolve);
    const err = await guardedFetch(`http://api.test:${port}/`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).cause).toBeInstanceOf(EgressBlockedError);
    expect(calls).toEqual(['api.test']);
    expect(received).toEqual([]);
  });

  it('connects when the policy allows the address, keeping the Host header', async () => {
    setEgressResolverForTesting(tableResolver({ 'api.test': ['127.0.0.1'] }).resolve);
    const res = await guardedFetch(`http://api.test:${port}/hello`, {}, LOCAL);
    expect(await res.text()).toBe('ok');
    expect(received).toEqual([{ host: `api.test:${port}`, url: '/hello' }]);
  });

  it('fails closed when any resolved address is refused, public ones included', async () => {
    for (const mixed of [
      // Under LOCAL only 127.0.0.1 and public addresses pass: each set has
      // one that doesn't, so nothing is dialled.
      ['8.8.8.8', '192.168.0.1'],
      ['127.0.0.1', '10.0.0.1'],
      ['2606:4700:4700::1111', '::1'],
      ['127.0.0.1', 'fd00::1'],
    ]) {
      setEgressResolverForTesting(tableResolver({ 'api.test': mixed }).resolve);
      const err = await guardedFetch(`http://api.test:${port}/`, {}, LOCAL).catch(
        (e: unknown) => e,
      );
      expect((err as Error).cause, mixed.join(',')).toBeInstanceOf(EgressBlockedError);
    }
    expect(received).toEqual([]);
  });

  it('pins the checked address: no second lookup between check and connect', async () => {
    // Rebinding: the first answer is allowed, every later one is internal.
    let n = 0;
    const { resolve, calls } = tableResolver({
      'api.test': () => (n++ === 0 ? ['127.0.0.1'] : ['10.0.0.1']),
    });
    setEgressResolverForTesting(resolve);
    const res = await guardedFetch(`http://api.test:${port}/a`, {}, LOCAL);
    expect(await res.text()).toBe('ok');
    // One lookup for the whole connection: the socket dialled what was checked.
    expect(calls).toEqual(['api.test']);

    // A new connection resolves (and is checked) again, and the rebound
    // answer is refused before anything is sent.
    resetEgressDispatchers();
    const err = await guardedFetch(`http://api.test:${port}/b`, {}, LOCAL).catch((e: unknown) => e);
    expect((err as Error).cause).toBeInstanceOf(EgressBlockedError);
    expect(calls).toEqual(['api.test', 'api.test']);
    expect(received.map((r) => r.url)).toEqual(['/a']);
  });

  it('resolves localhost through the guard like any other name', async () => {
    setEgressResolverForTesting(tableResolver({ localhost: ['127.0.0.1', '::1'] }).resolve);
    const err = await guardedFetch(`http://localhost:${port}/`).catch((e: unknown) => e);
    expect((err as Error).cause).toBeInstanceOf(EgressBlockedError);
  });
});

describe('guardedFetch: IP-literal URLs', () => {
  // Every spelling URL parsing turns into an internal address. Nothing is
  // resolved: the literal is classified directly.
  const literals = [
    'http://127.0.0.1:PORT/',
    'http://[::1]:PORT/',
    'http://[::ffff:127.0.0.1]:PORT/',
    'http://[::ffff:7f00:1]:PORT/',
    'http://0x7f.0.0.1:PORT/',
    'http://2130706433:PORT/',
    'http://0177.0.0.1:PORT/',
    'http://127.1:PORT/',
    'http://169.254.169.254/',
    'http://[fe80::1]/',
    'http://[fd00::1]/',
    'http://0.0.0.0:PORT/',
    'http://10.0.0.1/',
  ];
  it.each(literals)('%s is refused by default', async (template) => {
    const { resolve, calls } = tableResolver({});
    setEgressResolverForTesting(resolve);
    const url = template.replace('PORT', String(port));
    const err = await guardedFetch(url, { signal: AbortSignal.timeout(5000) }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).cause).toBeInstanceOf(EgressBlockedError);
    expect(calls).toEqual([]);
  });

  it('allows a literal inside an opted-in CIDR', async () => {
    const res = await guardedFetch(`http://127.0.0.1:${port}/lit`, {}, LOCAL);
    expect(await res.text()).toBe('ok');
  });

  it('allowPrivateNetwork: true still refuses the metadata address', async () => {
    const err = await guardedFetch('http://169.254.169.254/latest/meta-data/', {
      signal: AbortSignal.timeout(5000),
    }).catch((e: unknown) => e);
    expect((err as Error).cause).toBeInstanceOf(EgressBlockedError);
    expect(((err as Error).cause as EgressBlockedError).category).toBe('metadata');
  });
});

describe('metadata hostnames', () => {
  it.each([
    ['metadata.google.internal', '169.254.169.254'],
    ['metadata.tencentyun.com', '169.254.0.23'],
    ['imds.test', 'fd00:ec2::254'],
    ['alibaba.test', '100.100.100.200'],
  ])(
    '%s (resolving to %s) is refused even under allowPrivateNetwork: true',
    async (name, address) => {
      setEgressResolverForTesting(tableResolver({ [name]: [address] }).resolve);
      for (const policy of [{}, { allowPrivateNetwork: true as const }]) {
        const err = await guardedFetch(`http://${name}/computeMetadata/v1/`, {}, policy).catch(
          (e: unknown) => e,
        );
        expect(((err as Error).cause as EgressBlockedError).category).toBe('metadata');
      }
    },
  );

  it('an exact CIDR opens the one address it names', async () => {
    setEgressResolverForTesting(
      tableResolver({ 'metadata.google.internal': ['169.254.169.254'] }).resolve,
    );
    await expect(
      resolveEgress('metadata.google.internal', { allowPrivateNetwork: ['169.254.169.254/32'] }),
    ).resolves.toHaveLength(1);
    await expect(
      resolveEgress('metadata.google.internal', { allowPrivateNetwork: ['169.254.0.0/16'] }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });
});

describe('safeFetch: every redirect hop goes through the guard', () => {
  it('refuses a hop to an internal literal, and never sends it', async () => {
    setEgressResolverForTesting(tableResolver({ 'api.test': ['127.0.0.1'] }).resolve);
    const err = await safeFetch(`http://api.test:${port}/redirect-internal`, {
      method: 'GET',
      headers: { 'x-api-key': 'k' },
      isAllowed: () => true,
      egress: LOCAL,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
    expect(received.map((r) => r.url)).toEqual(['/redirect-internal']);
  });

  it('refuses a hop to a host that resolves internally', async () => {
    setEgressResolverForTesting(
      tableResolver({ 'api.test': ['127.0.0.1'], 'rebound.test': ['10.0.0.7'] }).resolve,
    );
    const err = await safeFetch(`http://api.test:${port}/redirect-rebound`, {
      method: 'GET',
      headers: {},
      isAllowed: () => true,
      egress: LOCAL,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
    expect((err as Error).message).not.toContain('10.0.0.7');
    expect((err as Error).message).not.toContain('rebound.test');
  });

  it('rethrows the refusal as-is with redactErrors too', async () => {
    const err = await safeFetch(`http://127.0.0.1:${port}/`, {
      method: 'GET',
      headers: {},
      isAllowed: () => true,
      redactErrors: true,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
  });
});

describe('TLS keeps the hostname', () => {
  const opensslAvailable = (() => {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!opensslAvailable)(
    'sends the hostname as SNI and verifies the certificate against it',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-egress-tls-'));
      try {
        execFileSync(
          'openssl',
          [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-keyout',
            path.join(dir, 'key.pem'),
            '-out',
            path.join(dir, 'cert.pem'),
            '-days',
            '1',
            '-subj',
            '/CN=api.test',
          ],
          { stdio: 'ignore' },
        );
        const sni: string[] = [];
        const tlsServer = https.createServer(
          {
            key: fs.readFileSync(path.join(dir, 'key.pem')),
            cert: fs.readFileSync(path.join(dir, 'cert.pem')),
            SNICallback: (name, cb) => {
              sni.push(name);
              cb(null);
            },
          },
          (_req, res) => res.end('tls'),
        );
        await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
        const tlsPort = (tlsServer.address() as AddressInfo).port;
        setEgressResolverForTesting(tableResolver({ 'api.test': ['127.0.0.1'] }).resolve);
        const err = await guardedFetch(`https://api.test:${tlsPort}/`, {}, LOCAL).catch(
          (e: unknown) => e,
        );
        await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
        // The self-signed certificate is not trusted: verification still runs,
        // against the hostname, on the pinned connection.
        expect((err as Error).cause).not.toBeInstanceOf(EgressBlockedError);
        expect(String((err as { cause?: { code?: string } }).cause?.code)).toMatch(
          /CERT|SELF_SIGNED/,
        );
        expect(sni).toEqual(['api.test']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('guardedWebSocket', () => {
  it('refuses anything but wss:', () => {
    expect(() => guardedWebSocket('ws://gateway.test/')).toThrow(/wss:/);
    expect(() => guardedWebSocket('https://gateway.test/')).toThrow(/wss:/);
    expect(() => guardedWebSocket('not a url')).toThrow(/wss:/);
  });

  it('resolves through the guard and never opens a refused socket', async () => {
    const { resolve, calls } = tableResolver({ 'gateway.test': ['127.0.0.1'] });
    setEgressResolverForTesting(resolve);
    const ws = guardedWebSocket(`wss://gateway.test:${port}/`);
    const outcome = await new Promise<string>((done) => {
      ws.addEventListener('open', () => done('open'));
      ws.addEventListener('close', () => done('closed'));
    });
    expect(outcome).toBe('closed');
    expect(calls).toEqual(['gateway.test']);
    expect(received).toEqual([]);
  });

  it('reports why the guard refused it', async () => {
    setEgressResolverForTesting(tableResolver({ 'gateway.test': ['fd00:ec2::254'] }).resolve);
    const ws = guardedWebSocket('wss://gateway.test/', { allowPrivateNetwork: true });
    await new Promise<void>((done) => ws.addEventListener('close', () => done()));
    expect(egressRefusal(ws)?.category).toBe('metadata');
  });

  it('reports nothing for a socket the guard allowed', async () => {
    // Connection refused by the (closed) port, not by the guard.
    const ws = guardedWebSocket('wss://127.0.0.1:1/', LOCAL);
    await new Promise<void>((done) => ws.addEventListener('close', () => done()));
    expect(egressRefusal(ws)).toBeUndefined();
  });
});

describe('resolveEgress', () => {
  it('returns the checked addresses or throws', async () => {
    setEgressResolverForTesting(
      tableResolver({ 'pub.test': ['8.8.8.8'], 'priv.test': ['192.168.0.2'] }).resolve,
    );
    await expect(resolveEgress('pub.test')).resolves.toEqual([{ address: '8.8.8.8', family: 4 }]);
    await expect(resolveEgress('priv.test')).rejects.toBeInstanceOf(EgressBlockedError);
    await expect(resolveEgress('priv.test', { allowPrivateNetwork: true })).resolves.toHaveLength(
      1,
    );
    await expect(resolveEgress('[::1]')).rejects.toBeInstanceOf(EgressBlockedError);
  });
});

describe('connectorEgressWarnings (daemon startup)', () => {
  const connector = (alias: string, extra: Partial<Route>): Route => ({
    alias,
    allowedEndpoints: [],
    ...extra,
  });

  it('warns once per connector whose host the guard would refuse, naming no host or address', async () => {
    setEgressResolverForTesting(
      tableResolver({
        'nas.lan': ['192.168.1.50'],
        'api.example.com': ['8.8.8.8'],
        'auth.lan': ['10.1.1.1'],
        'mixed.example': ['8.8.8.8', '127.0.0.1'],
      }).resolve,
    );
    const warnings = await connectorEgressWarnings([
      connector('nas', { allowedEndpoints: ['http://nas.lan/api/**', 'http://nas.lan:8080/**'] }),
      connector('public', { allowedEndpoints: ['https://api.example.com/**'] }),
      connector('literal', { allowedEndpoints: ['http://10.0.0.5:9000/**'] }),
      connector('opted-in', {
        allowedEndpoints: ['http://nas.lan/**'],
        allowPrivateNetwork: ['192.168.1.0/24'],
      }),
      connector('wildcard', { allowedEndpoints: ['https://*.lan/**', 'https://${HOST}/**'] }),
      connector('unresolvable', { allowedEndpoints: ['https://nowhere.invalid/**'] }),
      connector('token', {
        allowedEndpoints: ['https://api.example.com/**'],
        oauth2: {
          tokenUrl: 'https://auth.lan/token',
          grant: 'client_credentials',
          secretRefs: { clientId: 'A', clientSecret: 'B' },
        },
      }),
      connector('mixed', { allowedEndpoints: ['https://mixed.example/**'] }),
      connector('metadata', { allowedEndpoints: ['http://169.254.169.254/**'] }),
      connector('multicast', {
        allowedEndpoints: ['http://224.0.0.1/**'],
        allowPrivateNetwork: true,
      }),
    ]);
    const names = warnings.map((w) => /Connector "([^"]+)"/.exec(w)?.[1]);
    expect(names).toEqual(['nas', 'literal', 'token', 'mixed', 'metadata', 'multicast']);
    for (const w of warnings) {
      expect(w).not.toMatch(/\d+\.\d+\.\d+\.\d+|nas\.lan|auth\.lan|mixed\.example/);
    }
    expect(warnings[0]).toContain('allowPrivateNetwork');
    expect(warnings[5]).not.toContain('allowPrivateNetwork');
  });
});
