/**
 * Route-level test for the local-only `GET /events/stream` SSE feed.
 *
 * The feed carries every ingested event for every caller. A reverse proxy on
 * the same host connects from loopback, and so does a DNS-rebinding page.
 * These tests prove a request that announces a proxy hop, names a foreign
 * Host, carries a foreign Origin or cross-site fetch metadata, or lacks the
 * local token is refused even though its socket is 127.0.0.1, while a direct
 * local client with the token still gets the stream.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from './server.js';
import type { RemoteServerConfig } from '../shared/config.js';
import { generateKeyBundle } from '../shared/crypto/index.js';

let server: Server;
let url: string;
let port: number;
let tmpDir: string;

const TOKEN = 'test-local-stream-token-0123456789abcdef';
const auth = { Authorization: `Bearer ${TOKEN}` };

/** GET /events/stream with exact headers (fetch won't let a test set Host). */
function rawGet(
  headers: Record<string, string>,
  target: Server = server,
): Promise<{ status: number; body: string }> {
  const p = (target.address() as AddressInfo).port;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: p, path: '/events/stream', method: 'GET', headers },
      (res) => {
        if (res.statusCode === 200) {
          resolve({ status: 200, body: '' });
          res.destroy();
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-events-stream-'));
  process.env.MCP_CONFIG_DIR = tmpDir;
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    callers: {},
    rateLimitPerMinute: 60,
  };
  const app = createApp({
    config,
    ownKeys: generateKeyBundle(),
    authorizedPeers: [],
    disableRateLimiting: true,
    localStreamToken: TOKEN,
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      url = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.MCP_CONFIG_DIR;
});

describe('GET /events/stream loopback guard', () => {
  it('streams to a direct loopback client (control)', async () => {
    const controller = new AbortController();
    const res = await fetch(`${url}/events/stream`, {
      signal: controller.signal,
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    controller.abort();
  });

  it('refuses a loopback request carrying X-Forwarded-For', async () => {
    const res = await fetch(`${url}/events/stream`, {
      headers: { ...auth, 'X-Forwarded-For': '192.168.1.50' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: local access only' });
  });

  it('refuses a request shaped like the cloudflared tunnel (CF-Connecting-IP)', async () => {
    // cloudflared connects from loopback; Cloudflare's edge adds these.
    for (const headers of [
      { 'CF-Connecting-IP': '203.0.113.7' },
      { 'CF-Connecting-IP': '203.0.113.7', 'X-Forwarded-For': '203.0.113.7' },
    ]) {
      const res = await fetch(`${url}/events/stream`, { headers: { ...auth, ...headers } });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(await res.json()).toEqual({ error: 'Forbidden: local access only' });
    }
  });

  it('refuses a loopback request carrying Forwarded or Via', async () => {
    for (const headers of [{ Forwarded: 'for=192.168.1.50' }, { Via: '1.1 caddy' }]) {
      const res = await fetch(`${url}/events/stream`, { headers: { ...auth, ...headers } });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      await res.body?.cancel();
    }
  });
});

describe('GET /events/stream local token', () => {
  it('refuses a request with no token (401)', async () => {
    const res = await fetch(`${url}/events/stream`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized: missing or invalid local token' });
  });

  it('refuses a wrong token, a token prefix and a non-Bearer scheme', async () => {
    for (const value of [
      'Bearer wrong-token',
      `Bearer ${TOKEN.slice(0, -1)}`,
      `Bearer ${TOKEN}x`,
      `Basic ${TOKEN}`,
      TOKEN,
    ]) {
      const res = await fetch(`${url}/events/stream`, { headers: { Authorization: value } });
      expect(res.status, value).toBe(401);
      await res.body?.cancel();
    }
  });

  it('does not accept the token in the query string', async () => {
    const res = await fetch(`${url}/events/stream?token=${TOKEN}`);
    expect(res.status).toBe(401);
    await res.body?.cancel();
  });

  it('answers 503 when the daemon has no token loaded', async () => {
    const app = createApp({
      config: { host: '127.0.0.1', port: 0, callers: {}, rateLimitPerMinute: 60 },
      ownKeys: generateKeyBundle(),
      authorizedPeers: [],
      disableRateLimiting: true,
    });
    const noToken = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const p = (noToken.address() as AddressInfo).port;
      const res = await rawGet({ Host: `127.0.0.1:${p}`, ...auth }, noToken);
      expect(res.status).toBe(503);
    } finally {
      noToken.closeAllConnections();
      await new Promise<void>((resolve) => noToken.close(() => resolve()));
    }
  });
});

describe('GET /events/stream Host / Origin / Sec-Fetch-Site (DNS rebinding)', () => {
  it('accepts loopback names with the listening port', async () => {
    for (const host of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `LOCALHOST:${port}`,
      `[::1]:${port}`,
    ]) {
      const res = await rawGet({ Host: host, ...auth });
      expect(res.status, host).toBe(200);
    }
  });

  it('refuses a rebinding-style Host even with a valid token', async () => {
    for (const host of [
      `attacker.example:${port}`,
      `127.0.0.1.attacker.example:${port}`,
      `localhost.:${port}`,
      `sub.localhost:${port}`,
      `127.0.0.2:${port}`,
      `0.0.0.0:${port}`,
      `127.0.0.1:${port + 1}`,
      '127.0.0.1',
      'localhost',
      `127.0.0.1:${port}:1`,
      `[::1]x:${port}`,
    ]) {
      const res = await rawGet({ Host: host, ...auth });
      expect(res.status, host).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: 'Forbidden: local access only' });
    }
  });

  it('refuses a foreign or null Origin, and accepts the local origin', async () => {
    for (const origin of [
      'http://attacker.example',
      `http://attacker.example:${port}`,
      'null',
      `https://127.0.0.1:${port}`,
      `http://127.0.0.1:${port + 1}`,
      `http://localhost:${port}/path`,
    ]) {
      const res = await rawGet({ Host: `127.0.0.1:${port}`, Origin: origin, ...auth });
      expect(res.status, origin).toBe(403);
    }
    const ok = await rawGet({
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      ...auth,
    });
    expect(ok.status).toBe(200);
  });

  it('refuses cross-site and same-site fetch metadata', async () => {
    for (const site of ['cross-site', 'same-site', 'bogus']) {
      const res = await rawGet({ Host: `localhost:${port}`, 'Sec-Fetch-Site': site, ...auth });
      expect(res.status, site).toBe(403);
    }
    for (const site of ['same-origin', 'none']) {
      const res = await rawGet({ Host: `localhost:${port}`, 'Sec-Fetch-Site': site, ...auth });
      expect(res.status, site).toBe(200);
    }
  });

  it('checks Host before the token, so a rebinding page learns nothing from 401 vs 403', async () => {
    const res = await rawGet({ Host: `attacker.example:${port}` });
    expect(res.status).toBe(403);
  });
});
