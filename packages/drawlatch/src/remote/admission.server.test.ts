/**
 * Admission on the real app: what `/request`, `/handshake/*`, `/webhooks` and
 * the dashboard auth routes do before (and instead of) reading a body.
 *
 * Boots createApp() on an ephemeral port with an injected config, so nothing
 * touches a real config directory.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import net from 'node:net';
import zlib from 'node:zlib';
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
import { GitHubWebhookIngestor } from './ingestors/webhook/github-webhook-ingestor.js';
import { setTunnelUrl } from './tunnel-state.js';

let server: Server;
let port: number;
let baseUrl: string;
let clientKeys: KeyBundle;
let otherKeys: KeyBundle;
let serverPub: PublicKeyBundle;
let github: GitHubWebhookIngestor;

const WEBHOOK_SECRET = 'admission-test-secret';

beforeAll(async () => {
  clientKeys = generateKeyBundle();
  otherKeys = generateKeyBundle();
  const serverKeys = generateKeyBundle();
  serverPub = extractPublicKeys(serverKeys);
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    connectors: [],
    callers: { 'test-client': { connections: [] }, 'other-client': { connections: [] } },
    rateLimitPerMinute: 1000,
  };
  // One GitHub webhook listener on /webhooks/gh, verifying signatures.
  github = new GitHubWebhookIngestor(
    'github',
    { GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET },
    {
      path: 'gh',
      signatureHeader: 'X-Hub-Signature-256',
      signatureSecret: 'GITHUB_WEBHOOK_SECRET',
    },
  );
  const mgr = new IngestorManager(config);
  vi.spyOn(mgr, 'getWebhookIngestors').mockImplementation((p) => (p === 'gh' ? [github] : []));
  const app = createApp({
    config,
    ownKeys: serverKeys,
    authorizedPeers: [
      { alias: 'test-client', keys: extractPublicKeys(clientKeys) },
      { alias: 'other-client', keys: extractPublicKeys(otherKeys) },
    ],
    ingestorManager: mgr,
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

async function handshake(
  keys0: KeyBundle = clientKeys,
  extraHeaders: Record<string, string> = {},
): Promise<EncryptedChannel> {
  const initiator = new HandshakeInitiator(keys0, serverPub);
  const initResp = await fetch(`${baseUrl}/handshake/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(initiator.createInit()),
  });
  expect(initResp.status).toBe(200);
  const keys = initiator.processReply((await initResp.json()) as HandshakeReply);
  const finishResp = await fetch(`${baseUrl}/handshake/finish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Id': keys.sessionId,
      ...extraHeaders,
    },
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

// ── Fair shares (review blockers) ────────────────────────────────────────

/** Hold a `/request` body open: headers plus one byte of a chunked body. */
async function holdRequestBody(sessionId: string) {
  const held = await partialRequest(
    'POST /request HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n' +
      `X-Session-Id: ${sessionId}\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n`,
    0,
  );
  return held;
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 100));
}

function sendRequest(channel: EncryptedChannel, toolInput: Record<string, unknown> = {}) {
  return fetch(`${baseUrl}/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Id': channel.sessionId },
    body: new Uint8Array(encrypted(channel, toolInput)),
  });
}

describe('one caller cannot block another caller on /request', () => {
  const held: { sock: net.Socket; closed: Promise<void> }[] = [];
  afterEach(async () => {
    for (const h of held) h.sock.destroy();
    await Promise.all(held.map((h) => h.closed));
    held.length = 0;
    await settle();
  });

  it('caps one session at two max-size bodies held at once', async () => {
    const attacker = await handshake();
    // A lengthless body reserves the full cap: two fill this session's share.
    held.push(await holdRequestBody(attacker.sessionId));
    held.push(await holdRequestBody(attacker.sessionId));
    await settle();
    const third = await holdRequestBody(attacker.sessionId);
    held.push(third);
    expect(await third.response).toMatch(/^HTTP\/1\.1 503/);
    expect(await third.response).toMatch(/x-drawlatch-busy: 1/i);
  });

  it("serves another caller's upload and small calls while one caller holds its whole share", async () => {
    // Before per-session and per-caller shares, four lengthless bodies from
    // one session took the whole byte budget and everyone else got 503.
    const sessions = await Promise.all([handshake(), handshake(), handshake()]);
    for (const s of sessions) {
      held.push(await holdRequestBody(s.sessionId));
      held.push(await holdRequestBody(s.sessionId));
    }
    await settle();

    // Same caller, small call: admitted (small bodies reserve no bytes).
    const small = await sendRequest(sessions[0]);
    expect(small.status).toBe(200);

    // Another caller's large upload: admitted.
    const victim = await handshake(otherKeys);
    const file = crypto.randomBytes(20 * 1024 * 1024).toString('base64');
    const upload = await sendRequest(victim, {
      files: [{ field: 'f', data: file, filename: 'f.bin', contentType: 'application/pdf' }],
    });
    expect(upload.status).toBe(200);
    expect((await upload.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }, 30_000);

  it('drops a /request body that trickles below the minimum rate, freeing its share', async () => {
    const attacker = await handshake();
    const h = await holdRequestBody(attacker.sessionId);
    held.push(h);
    const timer = setInterval(() => h.sock.write('1\r\na\r\n'), 500);
    try {
      expect(await h.response).toMatch(/^HTTP\/1\.1 408/);
      await h.closed;
    } finally {
      clearInterval(timer);
    }
  }, 15_000);
});

function signed(body: Buffer): string {
  return `sha256=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
}

/** Hold a webhook body open from the tunnelled client `ip`. */
async function holdWebhook(ip: string) {
  return partialRequest(
    'POST /webhooks/gh HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
      `CF-Connecting-IP: ${ip}\r\nX-GitHub-Event: push\r\nX-Hub-Signature-256: sha256=${'0'.repeat(64)}\r\n` +
      'Content-Length: 1000\r\n\r\n{',
    0,
  );
}

function deliver(
  body: Buffer,
  headers: Record<string, string> = {},
  signature: string = signed(body),
): Promise<Response> {
  return fetch(`${baseUrl}/webhooks/gh`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.200',
      'X-GitHub-Event': 'push',
      'X-GitHub-Delivery': crypto.randomUUID(),
      'X-Hub-Signature-256': signature,
      ...headers,
    },
    body: new Uint8Array(body),
  });
}

describe('one client cannot block a webhook path', () => {
  const held: { sock: net.Socket; closed: Promise<void> }[] = [];
  beforeAll(() => setTunnelUrl('https://admission-test.trycloudflare.com'));
  afterAll(() => setTunnelUrl(null));
  afterEach(async () => {
    for (const h of held) h.sock.destroy();
    await Promise.all(held.map((h) => h.closed));
    held.length = 0;
    await settle();
  });

  it('caps one client at two slow bodies per path', async () => {
    held.push(await holdWebhook('203.0.113.50'), await holdWebhook('203.0.113.50'));
    await settle();
    const third = await holdWebhook('203.0.113.50');
    held.push(third);
    expect(await third.response).toMatch(/^HTTP\/1\.1 503/);
  });

  it('accepts a real delivery while another client holds eight slow bodies', async () => {
    // Before per-client keying, eight slow bodies on a path refused every
    // delivery to it with 503.
    for (let i = 0; i < 8; i++) held.push(await holdWebhook('203.0.113.60'));
    await settle();
    const resp = await deliver(Buffer.from(JSON.stringify({ hello: 'world' })));
    expect(resp.status).toBe(200);
  });

  it('refuses a delivery without a signature header before reading its body', async () => {
    const { response, closed } = await partialRequest(
      'POST /webhooks/gh HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
        `Content-Length: ${FIFTY_MB}\r\n\r\n`,
      1024,
    );
    expect(await response).toMatch(/^HTTP\/1\.1 403/);
    await closed;
  });

  it('accepts a gzip-encoded delivery, signed over the decoded body', async () => {
    const body = Buffer.from(JSON.stringify({ zipped: true }));
    const resp = await deliver(zlib.gzipSync(body), { 'Content-Encoding': 'gzip' }, signed(body));
    expect(resp.status).toBe(200);
  });

  it('refuses a compressed body that inflates past the cap', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x20));
    expect(bomb.length).toBeLessThan(64 * 1024);
    const resp = await deliver(bomb, { 'Content-Encoding': 'gzip' }, signed(Buffer.alloc(1)));
    expect(resp.status).toBe(413);
  });

  it('refuses an encoding it does not decode', async () => {
    const resp = await deliver(Buffer.from('{}'), { 'Content-Encoding': 'zstd' });
    expect(resp.status).toBe(415);
  });
});

describe('remote handshakes cannot block local ones', () => {
  it('admits a direct local handshake while forwarded clients hold the gate', async () => {
    const held = [];
    for (let i = 0; i < 4; i++) {
      held.push(
        await partialRequest(
          'POST /handshake/init HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
            'X-Forwarded-For: 198.51.100.77\r\nContent-Length: 1000\r\n\r\n{',
          0,
        ),
      );
    }
    await settle();
    // A fifth forwarded handshake from the same client is refused…
    const fifth = await partialRequest(
      'POST /handshake/init HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
        'X-Forwarded-For: 198.51.100.77\r\nContent-Length: 1000\r\n\r\n{',
      0,
    );
    expect(await fifth.response).toMatch(/^HTTP\/1\.1 503/);
    // …but a local one still completes.
    await handshake();
    for (const h of [...held, fifth]) h.sock.destroy();
    await Promise.all([...held, fifth].map((h) => h.closed));
  });
});
