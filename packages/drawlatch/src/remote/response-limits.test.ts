/**
 * Response size limits and poll cancellation, against real local servers.
 *
 *   - readBodyCapped (safe-fetch.ts) stops at its limit, counts decoded bytes
 *     (a gzip / brotli bomb is cut off at the limit), and cancelling the body
 *     closes the upstream connection.
 *   - The proxy applies DEFAULT_RESPONSE_MAX_BYTES, or the route's
 *     `maxResponseBytes`.
 *   - Polls are single-flight, stop() aborts the one in flight, and the
 *     header and overall deadlines fire on a hanging upstream.
 *   - Listener WebSockets refuse a message over their size limit.
 */

import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket as UndiciWebSocket } from 'undici';

import {
  readBodyCapped,
  readJsonCapped,
  readTextCapped,
  ResponseTooLargeError,
  safeFetch,
} from './safe-fetch.js';
import { webSocketAgent, type SocketNotes } from './egress-guard.js';
import { executeProxyRequest } from './tool-dispatch.js';
import { PollIngestor } from './ingestors/poll/poll-ingestor.js';
import {
  DEFAULT_RESPONSE_MAX_BYTES,
  MAX_RESPONSE_MAX_BYTES,
  POLL_RESPONSE_MAX_BYTES,
  resolveResponseLimit,
  type ResolvedRoute,
} from '../shared/config.js';
import { PUBLIC_ONLY } from '../shared/egress-policy.js';
import { allowLoopbackUpstreams } from './__fixtures__/loopback-egress.js';

allowLoopbackUpstreams();

// ── Local server ─────────────────────────────────────────────────────

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let base: string;
let handler: Handler = (_req, res) => res.end('[]');
/** Every request received, with whether its connection has since closed. */
let requests: { url: string; closed: boolean; socket: Socket }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    // One request per connection, so a closed connection always means this
    // request's was cancelled or finished, and the client never reuses one.
    res.shouldKeepAlive = false;
    const entry = { url: req.url ?? '', closed: false, socket: req.socket };
    requests.push(entry);
    req.socket.once('close', () => (entry.closed = true));
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  handler = (_req, res) => res.end('[]');
  for (const r of requests) r.socket.destroy();
  requests = [];
});

/** Wait until `cond` holds, or fail after `ms`. */
async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stream `chunk` forever (chunked, no Content-Length) until the socket closes. */
function endless(chunk: Buffer, headers: http.OutgoingHttpHeaders = {}): Handler {
  return (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', ...headers });
    const pump = () => {
      while (!res.destroyed && res.write(chunk));
      if (!res.destroyed) res.once('drain', pump);
    };
    pump();
  };
}

function fetchLocal(path: string, signal?: AbortSignal) {
  return safeFetch(`${base}${path}`, {
    method: 'GET',
    headers: {},
    isAllowed: () => false,
    ...(signal && { signal }),
  });
}

// ── readBodyCapped ───────────────────────────────────────────────────

describe('readBodyCapped', () => {
  it('reads a normal body in full (positive control)', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [1, 2, 3] }));
    };
    const { response } = await fetchLocal('/ok');
    expect(await readJsonCapped(response, 1024)).toEqual({ items: [1, 2, 3] });
  });

  it('accepts a body of exactly the limit', async () => {
    handler = (_req, res) => res.end('x'.repeat(1000));
    const { response } = await fetchLocal('/exact');
    expect(await readTextCapped(response, 1000)).toHaveLength(1000);
  });

  it('cancels an endless body at the limit and closes the upstream connection', async () => {
    handler = endless(Buffer.alloc(16 * 1024, 0x61));
    const { response } = await fetchLocal('/endless');
    const err = await readBodyCapped(response, 256 * 1024).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResponseTooLargeError);
    expect((err as Error).message).toBe(
      'response too large: the upstream body exceeds the 262144-byte limit',
    );
    await until(() => requests[0].closed);
  });

  it('refuses a declared Content-Length over the limit without reading it', async () => {
    let written = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': String(50 * 1024 * 1024) });
      const chunk = Buffer.alloc(64 * 1024);
      const pump = () => {
        while (!res.destroyed && written < 50 * 1024 * 1024 && res.write(chunk)) {
          written += chunk.length;
        }
        if (!res.destroyed) res.once('drain', pump);
      };
      pump();
    };
    const { response } = await fetchLocal('/declared');
    await expect(readBodyCapped(response, 1024 * 1024)).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
    await until(() => requests[0].closed);
    // Nowhere near the declared 50 MiB went over the wire.
    expect(written).toBeLessThan(16 * 1024 * 1024);
  });

  it('caps a gzip bomb on its decoded size', async () => {
    // 64 MiB of zeros, ~64 KiB compressed: under the limit on the wire, far
    // over it decoded.
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-encoding': 'gzip',
        'content-length': String(bomb.length),
        'content-type': 'application/json',
      });
      res.end(bomb);
    };
    const { response } = await fetchLocal('/gzip-bomb');
    const before = process.memoryUsage().arrayBuffers;
    await expect(readBodyCapped(response, 1024 * 1024)).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
    // Nothing like the 64 MiB inflated output was held.
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(32 * 1024 * 1024);
  });

  it('caps a brotli bomb on its decoded size', async () => {
    const bomb = brotliCompressSync(Buffer.alloc(32 * 1024 * 1024));
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'br' });
      res.end(bomb);
    };
    const { response } = await fetchLocal('/br-bomb');
    await expect(readBodyCapped(response, 512 * 1024)).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
  });

  it('decodes a compressed body under the limit (positive control)', async () => {
    const body = JSON.stringify({ data: 'y'.repeat(10_000) });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
      res.end(gzipSync(body));
    };
    const { response } = await fetchLocal('/gzip-ok');
    expect(await readJsonCapped(response, 64 * 1024)).toEqual(JSON.parse(body));
  });
});

// ── Proxy ────────────────────────────────────────────────────────────

describe('executeProxyRequest response limit', () => {
  function route(extra: Partial<ResolvedRoute> = {}): ResolvedRoute {
    return {
      headers: {},
      secrets: {},
      withheldSecrets: [],
      allowedEndpoints: [`${base}/**`],
      resolveSecretsInBody: false,
      ...extra,
    };
  }

  it('resolveResponseLimit: default, clamp, and fail-closed on malformed values', () => {
    expect(resolveResponseLimit(undefined)).toBe(DEFAULT_RESPONSE_MAX_BYTES);
    expect(resolveResponseLimit(2048)).toBe(2048);
    expect(resolveResponseLimit(Number.MAX_SAFE_INTEGER)).toBe(MAX_RESPONSE_MAX_BYTES);
    for (const bad of [0, -1, 1.5, NaN, '5000', null]) {
      expect(resolveResponseLimit(bad)).toBe(DEFAULT_RESPONSE_MAX_BYTES);
    }
  });

  it("enforces the route's maxResponseBytes, and returns a body under it", async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('z'.repeat(req.url === '/big' ? 4096 : 1024));
    };
    const small = await executeProxyRequest({ method: 'GET', url: `${base}/small` }, [
      route({ maxResponseBytes: 2048 }),
    ]);
    expect(small.body).toHaveLength(1024);

    await expect(
      executeProxyRequest({ method: 'GET', url: `${base}/big` }, [
        route({ maxResponseBytes: 2048 }),
      ]),
    ).rejects.toThrow('response too large: the upstream body exceeds the 2048-byte limit');
  });

  it('applies DEFAULT_RESPONSE_MAX_BYTES to an endless body and closes the connection', async () => {
    handler = endless(Buffer.alloc(64 * 1024, 0x62), { 'content-type': 'application/json' });
    await expect(
      executeProxyRequest({ method: 'GET', url: `${base}/x` }, [route()]),
    ).rejects.toThrow(`exceeds the ${DEFAULT_RESPONSE_MAX_BYTES}-byte limit`);
    await until(() => requests[0].closed);
  });
});

// ── Polls ────────────────────────────────────────────────────────────

describe('PollIngestor single-flight, stop and deadlines', () => {
  function poller(timings: { headersTimeoutMs?: number; requestTimeoutMs?: number } = {}) {
    return new PollIngestor(
      'test',
      {},
      { url: `${base}/items`, intervalMs: 5_000 },
      {},
      undefined,
      undefined,
      undefined,
      [`${base}/**`],
      PUBLIC_ONLY,
      timings,
    );
  }
  const pollNow = (p: PollIngestor) => (p as unknown as { poll(): Promise<void> }).poll();

  it('overlapping polls send one request', async () => {
    let release!: () => void;
    handler = (_req, res) => {
      release = () => res.end('[{"id":1}]');
    };
    const p = poller();
    const calls = [pollNow(p), pollNow(p), pollNow(p)];
    await until(() => requests.length === 1);
    await sleep(100);
    expect(requests).toHaveLength(1);
    release();
    await Promise.all(calls);
    expect(p.getEvents()).toHaveLength(1);
    await p.stop();
  });

  it('stop() aborts the poll in flight: the connection closes, nothing happens after', async () => {
    let respond: (() => void) | undefined;
    handler = (_req, res) => {
      respond = () => {
        if (!res.destroyed) res.end('[{"id":1}]');
      };
    };
    const p = poller();
    const started = p.start();
    await until(() => requests.length === 1);
    await p.stop();
    await started;
    await until(() => requests[0].closed);
    respond?.();
    await sleep(100);

    const status = p.getStatus();
    expect(status.state).toBe('stopped');
    expect(status.error).toBeUndefined();
    expect(p.getEvents()).toHaveLength(0);
    // No retry was scheduled.
    expect(requests).toHaveLength(1);
  });

  it('a start after a stop polls again (positive control)', async () => {
    handler = (_req, res) => res.end('[{"id":7}]');
    const p = poller();
    await p.start();
    await p.stop();
    await p.start();
    expect(p.getStatus().state).toBe('connected');
    expect(requests).toHaveLength(2);
    await p.stop();
  });

  it('the headers deadline fires on an upstream that never answers', async () => {
    handler = () => undefined; // never responds
    const p = poller({ headersTimeoutMs: 200 });
    const t0 = Date.now();
    await p.start();
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(p.getStatus().state).toBe('reconnecting');
    expect(p.getStatus().error).toBe('poll timed out waiting for response headers after 200ms');
    await until(() => requests[0].closed);
    await p.stop();
  });

  it('the overall deadline fires on a body that never finishes', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('[');
      const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write(' ')), 20);
    };
    const p = poller({ headersTimeoutMs: 5_000, requestTimeoutMs: 300 });
    await p.start();
    expect(p.getStatus().error).toBe('poll timed out after 300ms');
    await until(() => requests[0].closed);
    await p.stop();
  });

  it('a poll body over POLL_RESPONSE_MAX_BYTES is refused', async () => {
    handler = endless(Buffer.alloc(64 * 1024, 0x20), { 'content-type': 'application/json' });
    const p = poller();
    await p.start();
    expect(p.getStatus().error).toBe(
      `response too large: the upstream body exceeds the ${POLL_RESPONSE_MAX_BYTES}-byte limit`,
    );
    await until(() => requests[0].closed);
    await p.stop();
  });
});

// ── WebSocket message limit ──────────────────────────────────────────

describe('listener WebSocket message limit', () => {
  let wsServer: http.Server;
  let wsUrl: string;
  /** Payload sizes the server sends, one text frame each, after the handshake. */
  let frames: number[] = [];
  let serverSockets: Socket[] = [];
  const allSockets: Socket[] = [];

  function textFrame(size: number): Buffer {
    let header: Buffer;
    if (size < 126) header = Buffer.from([0x81, size]);
    else if (size < 65_536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(size, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(size), 2);
    }
    return Buffer.concat([header, Buffer.alloc(size, 0x61)]);
  }

  beforeAll(async () => {
    wsServer = http.createServer();
    wsServer.on('upgrade', (req, socket: Socket) => {
      serverSockets.push(socket);
      allSockets.push(socket);
      const accept = createHash('sha1')
        .update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.on('error', () => undefined);
      socket.on('data', () => undefined);
      for (const size of frames) socket.write(textFrame(size));
    });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    wsUrl = `ws://127.0.0.1:${(wsServer.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    for (const s of allSockets) s.destroy();
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
  });

  function receive(maxMessageBytes: number) {
    const notes: SocketNotes = {};
    const agent = webSocketAgent(PUBLIC_ONLY, maxMessageBytes, notes);
    const ws = new UndiciWebSocket(wsUrl, { dispatcher: agent });
    const messages: number[] = [];
    ws.addEventListener('message', (e) => messages.push(String(e.data).length));
    const closed = new Promise<number>((resolve) =>
      ws.addEventListener('close', (e) => resolve(e.code)),
    );
    return { ws, messages, closed, agent, notes };
  }

  it('delivers a message under the limit (positive control)', async () => {
    frames = [1000];
    const { ws, messages, agent } = receive(64 * 1024);
    await until(() => messages.length === 1);
    expect(messages).toEqual([1000]);
    ws.close();
    await agent.close();
  });

  it('delivers the same 2 MiB message under a 4 MiB limit (control for the next test)', async () => {
    frames = [100, 2 * 1024 * 1024];
    const { ws, messages, agent, notes } = receive(4 * 1024 * 1024);
    await until(() => messages.length === 2);
    expect(messages).toEqual([100, 2 * 1024 * 1024]);
    ws.close();
    // A normal close (1000) is not a too-large close.
    await sleep(50);
    expect(notes.tooLarge).toBeUndefined();
    await agent.close();
  });

  it('refuses a message over the limit and closes the socket', async () => {
    frames = [100, 2 * 1024 * 1024];
    serverSockets = [];
    const { messages, closed, agent, notes } = receive(1024 * 1024);
    // undici fails the connection (it sends close 1009, Message Too Big, and
    // drops the socket without waiting for the server's reply).
    await closed;
    expect(messages).toEqual([100]);
    // undici's close event says 1006; the dispatcher recorded why.
    expect(notes.tooLarge).toBe(1024 * 1024);
    await until(() => serverSockets[0].destroyed || serverSockets[0].readableEnded);
    await agent.close();
  });
});
