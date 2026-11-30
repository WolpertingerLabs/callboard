/**
 * Admission on the real app: what `/request`, `/handshake/*`, `/webhooks` and
 * the dashboard auth routes do before (and instead of) reading a body.
 *
 * Boots createApp() on an ephemeral port with an injected config, so nothing
 * touches a real config directory.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import net from 'node:net';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { cleanupSessions, createApp, HANDSHAKE_TTL } from './server.js';
import { REQUEST_BODY_MAX_BYTES, type RemoteServerConfig } from '../shared/config.js';
import {
  generateKeyBundle,
  extractPublicKeys,
  EncryptedChannel,
  type KeyBundle,
  type PublicKeyBundle,
} from '../shared/crypto/index.js';
import {
  HandshakeInitiator,
  type HandshakeReply,
  type ProxyRequest,
  type ProxyResponse,
} from '../shared/protocol/index.js';
import { IngestorManager } from './ingestors/manager.js';

let server: Server;
let port: number;
let baseUrl: string;
let clientKeys: KeyBundle;
let serverPub: PublicKeyBundle;

beforeAll(async () => {
  clientKeys = generateKeyBundle();
  const serverKeys = generateKeyBundle();
  serverPub = extractPublicKeys(serverKeys);
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    connectors: [],
    callers: { 'test-client': { connections: [] } },
    rateLimitPerMinute: 1000,
  };
  const app = createApp({
    config,
    ownKeys: serverKeys,
    authorizedPeers: [{ alias: 'test-client', keys: extractPublicKeys(clientKeys) }],
    ingestorManager: new IngestorManager(config),
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function handshake(): Promise<EncryptedChannel> {
  const initiator = new HandshakeInitiator(clientKeys, serverPub);
  const initResp = await fetch(`${baseUrl}/handshake/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initiator.createInit()),
  });
  expect(initResp.status).toBe(200);
  const keys = initiator.processReply((await initResp.json()) as HandshakeReply);
  const finishResp = await fetch(`${baseUrl}/handshake/finish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Id': keys.sessionId },
    body: JSON.stringify(initiator.createFinish(keys)),
  });
  expect(finishResp.status).toBe(200);
  return new EncryptedChannel(keys);
}

function encrypted(channel: EncryptedChannel, toolInput: Record<string, unknown>): Buffer {
  const request: ProxyRequest = {
    type: 'proxy_request',
    id: crypto.randomUUID(),
    toolName: 'list_routes',
    toolInput,
    timestamp: Date.now(),
  };
  return channel.encryptJSON(request);
}

/**
 * Open a raw connection, send `head` and `firstBytes` of a body, and report
 * what came back. The body is never finished, so a response at all means the
 * server answered without waiting for (or buffering) the rest.
 */
async function partialRequest(
  head: string,
  firstBytes: number,
): Promise<{ sock: net.Socket; response: Promise<string>; closed: Promise<void> }> {
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  sock.on('error', () => undefined);
  let data = '';
  const response = new Promise<string>((resolve) => {
    sock.on('data', (d: Buffer) => {
      data += d.toString();
      if (data.includes('\r\n\r\n')) resolve(data);
    });
  });
  const closed = once(sock, 'close').then(() => undefined);
  sock.write(head);
  if (firstBytes > 0) sock.write(Buffer.alloc(firstBytes, 0x61));
  return { sock, response, closed };
}

const FIFTY_MB = 50 * 1024 * 1024;

describe('/request admission', () => {
  it('refuses a 50 MB body with no valid session without reading it, and closes', async () => {
    const { response, closed } = await partialRequest(
      'POST /request HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n' +
        `X-Session-Id: ${'0'.repeat(64)}\r\nContent-Length: ${FIFTY_MB}\r\n\r\n`,
      64 * 1024,
    );
    // Answered after 64 KiB of a declared 50 MB: nothing waited for the body.
    expect(await response).toMatch(/^HTTP\/1\.1 401/);
    await closed;
  });

  it('refuses a body with no session header before reading it', async () => {
    const { response, closed } = await partialRequest(
      'POST /request HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n' +
        `Content-Length: ${FIFTY_MB}\r\n\r\n`,
      1024,
    );
    expect(await response).toMatch(/^HTTP\/1\.1 400/);
    await closed;
  });

  it('refuses a declared length over the limit from a valid session before reading it', async () => {
    const channel = await handshake();
    const { response, closed } = await partialRequest(
      'POST /request HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n' +
        `X-Session-Id: ${channel.sessionId}\r\nContent-Length: ${REQUEST_BODY_MAX_BYTES + 1}\r\n\r\n`,
      1024,
    );
    expect(await response).toMatch(/^HTTP\/1\.1 413/);
    await closed;
  });

  it('caps concurrent body reads per session', async () => {
    const channel = await handshake();
    const head =
      'POST /request HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n' +
      `X-Session-Id: ${channel.sessionId}\r\nContent-Length: 1000\r\n\r\n`;
    // Four bodies held open (the per-session cap), each with one byte sent.
    const held = await Promise.all([1, 2, 3, 4].map(() => partialRequest(head, 1)));
    await new Promise((r) => setTimeout(r, 100));

    const fifth = await fetch(`${baseUrl}/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Id': channel.sessionId },
      body: new Uint8Array(encrypted(channel, {})),
    });
    expect(fifth.status).toBe(503);

    for (const h of held) h.sock.destroy();
    await Promise.all(held.map((h) => h.closed));
    await new Promise((r) => setTimeout(r, 50));

    // Slots come back once those requests are gone.
    const after = await fetch(`${baseUrl}/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Id': channel.sessionId },
      body: new Uint8Array(encrypted(channel, {})),
    });
    expect(after.status).toBe(200);
  });

  it('accepts a legitimate request at the largest upload size (positive control)', async () => {
    const channel = await handshake();
    // One 25 MiB file, base64-encoded as the MCP client sends it.
    const file = crypto.randomBytes(25 * 1024 * 1024).toString('base64');
    const body = encrypted(channel, {
      method: 'POST',
      url: 'https://example.invalid/upload',
      files: [{ field: 'file', data: file, filename: 'f.bin', contentType: 'application/pdf' }],
      body: { note: 'x'.repeat(64 * 1024) },
    });
    expect(body.length).toBeLessThanOrEqual(REQUEST_BODY_MAX_BYTES);
    const resp = await fetch(`${baseUrl}/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Id': channel.sessionId },
      body: new Uint8Array(body),
    });
    expect(resp.status).toBe(200);
    const decoded = channel.decryptJSON<ProxyResponse>(Buffer.from(await resp.arrayBuffer()));
    expect(decoded.success).toBe(true);
  }, 30_000);

  it('limits repeated unknown-session attempts from a tunnelled client', async () => {
    // A request carrying forwarding headers isn't a direct loopback client,
    // so its failures count.
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) {
      const resp = await fetch(`${baseUrl}/request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Session-Id': 'bogus',
          'X-Forwarded-For': '198.51.100.9',
        },
        body: new Uint8Array(10),
      });
      statuses.push(resp.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(30)).toEqual([429, 429]);
  });
});

describe('/handshake admission', () => {
  it('completes a handshake and serves a request (positive control)', async () => {
    const channel = await handshake();
    const resp = await fetch(`${baseUrl}/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Id': channel.sessionId },
      body: new Uint8Array(encrypted(channel, {})),
    });
    expect(resp.status).toBe(200);
  });

  it('refuses /handshake/finish for an unknown session before reading the body', async () => {
    const { response, closed } = await partialRequest(
      'POST /handshake/finish HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
        `X-Session-Id: nope\r\nContent-Length: ${FIFTY_MB}\r\n\r\n`,
      1024,
    );
    expect(await response).toMatch(/^HTTP\/1\.1 404/);
    await closed;
  });

  it('refuses an oversized handshake body', async () => {
    const resp = await fetch(`${baseUrl}/handshake/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(64 * 1024) }),
    });
    expect(resp.status).toBe(413);
  });
});

describe('/webhooks admission', () => {
  it('refuses a path with no ingestor before reading the body', async () => {
    const { response, closed } = await partialRequest(
      'POST /webhooks/none HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
        `Content-Length: ${FIFTY_MB}\r\n\r\n`,
      1024,
    );
    expect(await response).toMatch(/^HTTP\/1\.1 404/);
    await closed;
  });
});

describe('/api/auth admission', () => {
  it('refuses an oversized login body', async () => {
    const resp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(64 * 1024) }),
    });
    expect(resp.status).toBe(413);
  });
});

describe('unfinished handshakes', () => {
  it('drop their preemptive session when the handshake expires', () => {
    const sessions = new Map([['s1', { lastActivity: 1_000 }]]);
    const pending = new Map([['s1', { createdAt: 1_000 }]]);
    cleanupSessions(sessions, pending, 1_000 + HANDSHAKE_TTL + 1);
    expect(pending.size).toBe(0);
    expect(sessions.size).toBe(0);
  });
});
