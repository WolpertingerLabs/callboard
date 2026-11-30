/**
 * Unit tests for admission.ts: the bounded rate-limit store, client keying,
 * the concurrency gate, and the streaming body reader (size cap, deadline,
 * idle timeout), each driven through a real HTTP server where it matters.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import net from 'node:net';
import zlib from 'node:zlib';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  admit,
  BoundedRateLimitStore,
  clientKey,
  ConcurrencyGate,
  readBody,
  WindowCounterStore,
} from './admission.js';

// ── WindowCounterStore ───────────────────────────────────────────────────

describe('WindowCounterStore', () => {
  it('counts hits per key within a window and starts a new window after it', () => {
    let now = 1_000;
    const store = new WindowCounterStore({ windowMs: 60_000, sweepMs: 0, now: () => now });
    expect(store.hit('a').count).toBe(1);
    expect(store.hit('a').count).toBe(2);
    expect(store.hit('b').count).toBe(1);
    now += 60_000;
    expect(store.hit('a').count).toBe(1);
  });

  it('never holds more than maxKeys, evicting the least recently used', () => {
    const store = new WindowCounterStore({ windowMs: 60_000, maxKeys: 100, sweepMs: 0 });
    for (let i = 0; i < 10_000; i++) store.hit(`ip-${i}`);
    expect(store.size).toBe(100);
    expect(store.peek('ip-0')).toBeUndefined();
    expect(store.peek('ip-9999')?.count).toBe(1);
  });

  it('keeps a recently used key when newer keys push the table over the cap', () => {
    const store = new WindowCounterStore({ windowMs: 60_000, maxKeys: 3, sweepMs: 0 });
    store.hit('old');
    store.hit('b');
    store.hit('c');
    store.hit('old'); // now most recently used
    store.hit('d'); // evicts 'b'
    expect(store.peek('old')?.count).toBe(2);
    expect(store.peek('b')).toBeUndefined();
  });

  it('sweep drops expired windows, so a burst of one-off addresses does not stay', () => {
    let now = 0;
    const store = new WindowCounterStore({ windowMs: 1_000, sweepMs: 0, now: () => now });
    for (let i = 0; i < 500; i++) store.hit(`ip-${i}`);
    expect(store.size).toBe(500);
    now = 1_000;
    store.sweep();
    expect(store.size).toBe(0);
  });

  it('peek drops an expired entry on access', () => {
    let now = 0;
    const store = new WindowCounterStore({ windowMs: 1_000, sweepMs: 0, now: () => now });
    store.hit('a');
    now = 5_000;
    expect(store.peek('a')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('BoundedRateLimitStore adapts it for express-rate-limit', () => {
    const counters = new WindowCounterStore({ windowMs: 60_000, sweepMs: 0 });
    const store = new BoundedRateLimitStore(counters);
    expect(store.increment('k').totalHits).toBe(1);
    expect(store.increment('k').totalHits).toBe(2);
    store.decrement('k');
    expect(store.get('k')?.totalHits).toBe(1);
    store.resetKey('k');
    expect(store.get('k')).toBeUndefined();
  });
});

// ── clientKey ────────────────────────────────────────────────────────────

function fakeReq(remoteAddress: string, headers: Record<string, string> = {}) {
  return { socket: { remoteAddress }, headers } as unknown as express.Request;
}

describe('clientKey', () => {
  it('uses the socket address', () => {
    expect(clientKey(fakeReq('203.0.113.7'), false)).toBe('203.0.113.7');
  });

  it('ignores CF-Connecting-IP when no tunnel is active', () => {
    expect(clientKey(fakeReq('127.0.0.1', { 'cf-connecting-ip': '198.51.100.1' }), false)).toBe(
      '127.0.0.1',
    );
  });

  it('ignores CF-Connecting-IP from a non-loopback socket even with a tunnel', () => {
    expect(clientKey(fakeReq('203.0.113.7', { 'cf-connecting-ip': '198.51.100.1' }), true)).toBe(
      '203.0.113.7',
    );
  });

  it('separates tunnelled clients by CF-Connecting-IP', () => {
    const a = clientKey(fakeReq('127.0.0.1', { 'cf-connecting-ip': '198.51.100.1' }), true);
    const b = clientKey(fakeReq('127.0.0.1', { 'cf-connecting-ip': '198.51.100.2' }), true);
    expect(a).toBe('tunnel:198.51.100.1');
    expect(b).not.toBe(a);
  });

  it('ignores a malformed CF-Connecting-IP', () => {
    expect(clientKey(fakeReq('127.0.0.1', { 'cf-connecting-ip': 'not an ip!' }), true)).toBe(
      '127.0.0.1',
    );
  });

  it('groups IPv6 addresses by prefix', () => {
    const a = clientKey(fakeReq('2001:db8:1:1::1'), false);
    const b = clientKey(fakeReq('2001:db8:1:1::2'), false);
    expect(a).toBe(b);
  });
});

// ── ConcurrencyGate ──────────────────────────────────────────────────────

describe('ConcurrencyGate', () => {
  it('caps overall and per key, and frees a slot exactly once', () => {
    const gate = new ConcurrencyGate({ max: 3, maxPerKey: 2 });
    const a1 = gate.tryAcquire('a');
    const a2 = gate.tryAcquire('a');
    expect(gate.tryAcquire('a')).toBeNull();
    const b1 = gate.tryAcquire('b');
    expect(gate.tryAcquire('c')).toBeNull();
    a1?.();
    a1?.();
    expect(gate.inFlight).toBe(2);
    expect(gate.tryAcquire('c')).not.toBeNull();
    a2?.();
    b1?.();
  });

  it('caps declared bytes, counting a lengthless body as the limit', () => {
    const gate = new ConcurrencyGate({ max: 10, maxBytes: 100, bodyLimit: 60 });
    const r1 = gate.tryAcquire('a', 50);
    expect(gate.tryAcquire('b')).toBeNull(); // 50 + 60 > 100
    expect(gate.tryAcquire('b', 50)).not.toBeNull();
    r1?.();
    expect(gate.keys).toBe(1);
  });
});

describe('ConcurrencyGate shares', () => {
  it('caps reserved bytes per key, so one key cannot take the whole budget', () => {
    const gate = new ConcurrencyGate({ maxBytes: 400, maxBytesPerKey: 200, bodyLimit: 100 });
    const held = [gate.tryAcquire('a'), gate.tryAcquire('a')];
    expect(gate.tryAcquire('a')).toBeNull();
    expect(gate.tryAcquire('b')).not.toBeNull();
    for (const r of held) r?.();
    expect(gate.reservedBytes).toBe(100);
  });

  it('admits small declared bodies whatever the byte budget', () => {
    const gate = new ConcurrencyGate({ maxBytes: 100, bodyLimit: 100, smallBytes: 10 });
    gate.tryAcquire('a');
    expect(gate.tryAcquire('b', 50)).toBeNull();
    expect(gate.tryAcquire('b', 10)).not.toBeNull();
  });

  it('admit() takes all gates or none', async () => {
    const a = new ConcurrencyGate({ max: 5 });
    const b = new ConcurrencyGate({ max: 0 });
    const app = express();
    app.post(
      '/x',
      admit([
        [a, () => 'k'],
        [b, () => 'k'],
      ]),
      (_req, res) => res.send('ok'),
    );
    const port = await serve(app);
    const resp = await fetch(`http://127.0.0.1:${port}/x`, { method: 'POST' });
    expect(resp.status).toBe(503);
    expect(resp.headers.get('x-drawlatch-busy')).toBe('1');
    expect(a.inFlight).toBe(0);
  });

  it('skips the gates for requests the skip option picks', async () => {
    const gate = new ConcurrencyGate({ max: 0 });
    const app = express();
    app.post(
      '/x',
      admit(gate, () => 'k', { skip: () => true }),
      (_req, res) => res.send('ok'),
    );
    const port = await serve(app);
    expect((await fetch(`http://127.0.0.1:${port}/x`, { method: 'POST' })).status).toBe(200);
  });
});

// ── readBody over HTTP ───────────────────────────────────────────────────

let server: Server | undefined;

afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

async function serve(app: express.Express): Promise<number> {
  return new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve((server?.address() as AddressInfo).port));
  });
}

/** Write a request by hand and collect whatever the server answers until it closes. */
async function rawRequest(
  port: number,
  head: string,
  feed: (sock: net.Socket) => Promise<void> | void,
): Promise<{ response: string; closed: boolean }> {
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  let response = '';
  sock.on('data', (d: Buffer) => (response += d.toString()));
  sock.on('error', () => undefined);
  const closed = once(sock, 'close').then(() => true);
  sock.write(head);
  await feed(sock);
  const result = await Promise.race([
    closed,
    new Promise<false>((r) => setTimeout(() => r(false), 5_000)),
  ]);
  sock.destroy();
  return { response, closed: result };
}

describe('readBody', () => {
  function bodyApp(options: Parameters<typeof readBody>[0], gate?: ConcurrencyGate) {
    const app = express();
    const chain: express.RequestHandler[] = [];
    if (gate) chain.push(admit(gate, () => 'k'));
    chain.push(readBody(options));
    app.post('/x', ...chain, (req, res) => {
      res.json({ bytes: (req.body as Buffer).length });
    });
    return app;
  }

  it('reads a body within the limit', async () => {
    const port = await serve(bodyApp({ limit: 1024 }));
    const resp = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(1000),
    });
    expect(await resp.json()).toEqual({ bytes: 1000 });
  });

  it('refuses an oversized declared length without reading it, and closes', async () => {
    const port = await serve(bodyApp({ limit: 1024 }));
    const { response, closed } = await rawRequest(
      port,
      'POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 52428800\r\n\r\n',
      () => undefined,
    );
    expect(response).toMatch(/^HTTP\/1\.1 413/);
    expect(closed).toBe(true);
  });

  it('aborts a chunked body as soon as it goes over the limit', async () => {
    const port = await serve(bodyApp({ limit: 1024 }));
    const { response, closed } = await rawRequest(
      port,
      'POST /x HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n',
      (sock) => {
        // 4 KiB in one chunk; the sender never finishes.
        sock.write(`1000\r\n${'a'.repeat(4096)}\r\n`);
      },
    );
    expect(response).toMatch(/^HTTP\/1\.1 413/);
    expect(closed).toBe(true);
  });

  it('times out a trickle body that keeps sending under the idle timeout', async () => {
    const port = await serve(bodyApp({ limit: 1024, deadlineMs: 300, idleMs: 200 }));
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const { response, closed } = await rawRequest(
      port,
      'POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n',
      (sock) => {
        timer = setInterval(() => sock.write('a'), 50);
      },
    );
    clearInterval(timer);
    expect(response).toMatch(/^HTTP\/1\.1 408/);
    expect(closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('times out a body that stalls', async () => {
    const port = await serve(bodyApp({ limit: 1024, deadlineMs: 5_000, idleMs: 200 }));
    const { response, closed } = await rawRequest(
      port,
      'POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabc',
      () => undefined,
    );
    expect(response).toMatch(/^HTTP\/1\.1 408/);
    expect(closed).toBe(true);
  });

  it('drops a body averaging below minBytesPerSec after the grace period', async () => {
    const port = await serve(
      bodyApp({
        limit: 1024,
        deadlineMs: 10_000,
        idleMs: 5_000,
        minBytesPerSec: 100,
        graceMs: 200,
      }),
    );
    let timer: NodeJS.Timeout | undefined;
    const { response, closed } = await rawRequest(
      port,
      'POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n',
      (sock) => {
        timer = setInterval(() => sock.write('a'), 100); // 10 B/s
      },
    );
    clearInterval(timer);
    expect(response).toMatch(/^HTTP\/1\.1 408/);
    expect(closed).toBe(true);
  });

  it('decodes gzip when asked, counting the decoded size', async () => {
    const port = await serve(bodyApp({ limit: 1024, decompress: true }));
    const ok = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'Content-Encoding': 'gzip' },
      body: new Uint8Array(zlib.gzipSync(Buffer.alloc(1000, 0x61))),
    });
    expect(await ok.json()).toEqual({ bytes: 1000 });
    const big = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'Content-Encoding': 'gzip' },
      body: new Uint8Array(zlib.gzipSync(Buffer.alloc(4096, 0x61))),
    });
    expect(big.status).toBe(413);
  });

  it('caps the decoded-to-sent ratio', async () => {
    const port = await serve(bodyApp({ limit: 1024 * 1024, decompress: true, maxRatio: 4 }));
    const resp = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'Content-Encoding': 'gzip' },
      body: new Uint8Array(zlib.gzipSync(Buffer.alloc(512 * 1024, 0x61))),
    });
    expect(resp.status).toBe(413);
  });

  it('refuses an encoded body unless asked to decode it', async () => {
    const port = await serve(bodyApp({ limit: 1024 }));
    const resp = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'Content-Encoding': 'gzip' },
      body: new Uint8Array(zlib.gzipSync(Buffer.from('hi'))),
    });
    expect(resp.status).toBe(415);
  });

  it('refuses the wrong media type without reading', async () => {
    const port = await serve(bodyApp({ limit: 1024, type: 'application/json', json: true }));
    const resp = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hi',
    });
    expect(resp.status).toBe(415);
  });

  it('releases the gate slot once the body is in, and when a refused request closes', async () => {
    const gate = new ConcurrencyGate({ max: 1 });
    const port = await serve(bodyApp({ limit: 1024, deadlineMs: 300, idleMs: 300 }, gate));
    const ok = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      body: new Uint8Array(10),
    });
    expect(ok.status).toBe(200);
    expect(gate.inFlight).toBe(0);

    // Hold the only slot with a stalled body: a second request is refused.
    const sock = net.connect(port, '127.0.0.1');
    await once(sock, 'connect');
    sock.on('error', () => undefined);
    sock.resume();
    const sockClosed = once(sock, 'close');
    sock.write('POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\na');
    await new Promise((r) => setTimeout(r, 50));
    const busy = await fetch(`http://127.0.0.1:${port}/x`, {
      method: 'POST',
      body: new Uint8Array(10),
    });
    expect(busy.status).toBe(503);
    await sockClosed;
    expect(gate.inFlight).toBe(0);
  });
});
