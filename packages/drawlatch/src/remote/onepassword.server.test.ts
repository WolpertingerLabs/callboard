/**
 * 1Password references end to end, with a fake lookup: what reaches an
 * upstream, an agent, the admin API, a listener, a log or the disk.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  getEnvFilePath,
  loadRemoteConfig,
  referenceUses,
  resolveCallerRoutes,
  resolveRoutes,
  saveRemoteConfig,
  type RemoteServerConfig,
} from '../shared/config.js';
import {
  EncryptedChannel,
  extractPublicKeys,
  generateKeyBundle,
  type KeyBundle,
} from '../shared/crypto/index.js';
import { setReferenceLookup } from '../shared/op-reference.js';
import {
  HandshakeInitiator,
  type HandshakeReply,
  type ProxyResponse,
} from '../shared/protocol/index.js';
import { generateSalt, hashPassword } from '../auth/password.js';
import { allowLoopbackUpstreams } from './__fixtures__/loopback-egress.js';
import { BaseIngestor } from './ingestors/base-ingestor.js';
import { IngestorManager } from './ingestors/manager.js';
import { registerIngestorFactory } from './ingestors/registry.js';
import type { LookupOutcome } from './onepassword/client.js';
import { OnePasswordResolver } from './onepassword/resolver.js';
import { createApp, takeOnePasswordToken } from './server.js';
import { toolHandlers, type ToolContext } from './tool-dispatch.js';

allowLoopbackUpstreams();

const REF = 'op://Drawlatch/svc/token';
const REF2 = 'op://Drawlatch/svc/other';
const VALUE = `value-canary-${crypto.randomUUID()}`;
const NEXT = `next-canary-${crypto.randomUUID()}`;
const TOKEN = `ops_token-canary-${crypto.randomUUID()}`;

let upstream: http.Server;
let upstreamUrl: string;
let received: string[] = [];
/** What the upstream echoes in its body. */
let echo = '';
let echoHeader = '';

class Fake extends BaseIngestor {
  start(): Promise<void> {
    this.state = 'connected';
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.state = 'stopped';
    return Promise.resolve();
  }
  emitEvent(data: unknown): void {
    this.pushEvent('e', data);
  }
}
let listeners: { fake: Fake; secrets: Record<string, string> }[] = [];

beforeAll(async () => {
  registerIngestorFactory('websocket:op-fake', (alias, _cfg, secrets, size, instanceId) => {
    const fake = new Fake(alias, 'websocket', secrets, size, instanceId);
    listeners.push({ fake, secrets });
    return fake;
  });
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push(
        `${req.url} ${JSON.stringify(req.headers)} ${Buffer.concat(chunks).toString()}`,
      );
      res.setHeader('content-type', 'text/plain');
      if (echoHeader) res.setHeader('x-echo', echoHeader);
      res.end(`auth=${String(req.headers.authorization)} ${echo}`);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

let dir: string;
let savedEnv: NodeJS.ProcessEnv;
let resolver: OnePasswordResolver | undefined;
let manager: IngestorManager | undefined;
let server: http.Server | undefined;
let logged: string[];
/** Current 1Password contents; a missing reference is not found. */
let onePassword: Record<string, string>;
let lookups: string[][];

beforeEach(() => {
  savedEnv = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-1p-server-'));
  process.env.MCP_CONFIG_DIR = dir;
  received = [];
  listeners = [];
  echo = echoHeader = '';
  onePassword = { [REF]: VALUE, [REF2]: 'other-value' };
  lookups = [];
  logged = [];
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
      logged.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' '));
    });
  }
});
afterEach(async () => {
  resolver?.stop();
  await manager?.stopAll();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  resolver = manager = server = undefined;
  setReferenceLookup(undefined);
  vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) Reflect.deleteProperty(process.env, k);
  }
  Object.assign(process.env, savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
});

function config(over: Partial<RemoteServerConfig> = {}): RemoteServerConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 10_000,
    connectors: [
      {
        alias: 'svc',
        headers: { Authorization: 'Bearer ${T}' },
        secrets: { T: '${T}', OPEN: '${OPEN}' },
        allowedEndpoints: [`${upstreamUrl}/**`, `!${upstreamUrl}/plain/**`],
        testConnection: { url: `${upstreamUrl}/test` },
        testIngestor: {
          description: 'x',
          strategy: 'http_request',
          request: { url: `${upstreamUrl}/ti` },
        },
        ingestor: {
          type: 'websocket',
          websocket: { gatewayUrl: 'wss://x.invalid', protocol: 'op-fake' },
        },
      },
      { alias: 'plain', secrets: {}, allowedEndpoints: [`${upstreamUrl}/plain/**`] },
      {
        alias: 'inurl',
        secrets: { BASE: '${BASE}' },
        allowedEndpoints: ['${BASE}/**'],
      },
    ] as RemoteServerConfig['connectors'],
    callers: { alice: { connections: ['svc', 'plain'] }, bob: { connections: ['svc'] } },
    ...over,
  };
}

/** Boot what main() wires up. Returns a caller's tool client. */
async function boot(cfg = config(), wait = true) {
  saveRemoteConfig(cfg);
  resolver = new OnePasswordResolver({
    token: TOKEN,
    client: (_token, refs): Promise<LookupOutcome> => {
      lookups.push(refs);
      return Promise.resolve({
        ok: true,
        results: new Map(
          refs.map((r) => [
            r,
            Object.hasOwn(onePassword, r) ? { value: onePassword[r] } : { code: 'not_found' },
          ]),
        ),
      });
    },
    inUse: () => referenceUses(loadRemoteConfig()).flatMap((u) => (u.ref ? [u.ref] : [])),
  });
  setReferenceLookup(resolver.lookup);
  const serverKeys = generateKeyBundle();
  const keys: Record<string, KeyBundle> = {
    alice: generateKeyBundle(),
    bob: generateKeyBundle(),
  };
  manager = new IngestorManager(cfg);
  const app = createApp({
    ownKeys: serverKeys,
    authorizedPeers: Object.entries(keys).map(([alias, k]) => ({
      alias,
      keys: extractPublicKeys(k),
    })),
    ingestorManager: manager,
    disableRateLimiting: true,
    onePassword: resolver,
  });
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  if (wait) {
    resolver.start();
    await resolver.ready(5000);
  }

  const connect = async (who: string) => {
    const initiator = new HandshakeInitiator(keys[who], extractPublicKeys(serverKeys));
    const json = { 'Content-Type': 'application/json' };
    const init = await fetch(`${base}/handshake/init`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(initiator.createInit()),
    });
    const session = initiator.processReply((await init.json()) as HandshakeReply);
    await fetch(`${base}/handshake/finish`, {
      method: 'POST',
      headers: { ...json, 'X-Session-Id': session.sessionId },
      body: JSON.stringify(initiator.createFinish(session)),
    });
    const channel = new EncryptedChannel(session);
    return async (toolName: string, toolInput: Record<string, unknown>) => {
      const resp = await fetch(`${base}/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Id': channel.sessionId },
        body: new Uint8Array(
          channel.encryptJSON({
            type: 'proxy_request',
            id: crypto.randomUUID(),
            toolName,
            toolInput,
            timestamp: Date.now(),
          }),
        ),
      });
      return channel.decryptJSON<ProxyResponse>(Buffer.from(await resp.arrayBuffer()));
    };
  };
  return { base, connect };
}

const get = (p: string) => ({ method: 'GET', url: `${upstreamUrl}${p}` });
/** Look everything up again now, as a refresh would. */
async function refresh() {
  const r = resolver as unknown as { refreshAt: number; due: () => void; running: boolean };
  r.refreshAt = 0;
  r.due();
  await vi.waitFor(() => expect(r.running).toBe(false));
}

describe('a reference with a value', () => {
  it('is injected, and scrubbed from the response, without a lookup per request', async () => {
    process.env.ALICE_T = REF;
    const { connect } = await boot();
    const alice = await connect('alice');
    for (let i = 0; i < 5; i++) {
      const r = await alice('http_request', get('/x'));
      expect(r.success).toBe(true);
      expect(JSON.stringify(r)).not.toContain(VALUE);
    }
    expect(received).toHaveLength(5);
    expect(received[0]).toContain(`Bearer ${VALUE}`);
    expect(lookups).toEqual([[REF]]);
  });

  it('after a rotation, reaches live sessions, and the old value is still scrubbed', async () => {
    process.env.ALICE_T = REF;
    const { connect } = await boot();
    const alice = await connect('alice');
    onePassword[REF] = NEXT;
    await refresh();
    echo = `was ${VALUE}`;
    const r = await alice('http_request', get('/x'));
    expect(received[0]).toContain(`Bearer ${NEXT}`);
    expect(JSON.stringify(r)).not.toMatch(/value-canary|next-canary/);
    // The connection's own test and a refused request scrub it as well.
    const t = await alice('test_connection', { connection: 'svc' });
    expect(JSON.stringify(t)).not.toMatch(/value-canary|next-canary/);
  });

  it('scrubs an earlier value of a secret requests may use from response headers', async () => {
    process.env.ALICE_OPEN = REF;
    process.env.ALICE_T = 'plain-token';
    const { connect } = await boot();
    const alice = await connect('alice');
    onePassword[REF] = NEXT;
    await refresh();
    echoHeader = `${VALUE} ${NEXT}`;
    const r = await alice('http_request', get('/x'));
    expect(JSON.stringify(r)).toContain('x-echo');
    expect(JSON.stringify(r)).not.toMatch(/value-canary|next-canary/);
  });

  it('is refused by name, not echoed, when a header gets several lines', async () => {
    process.env.ALICE_T = REF;
    onePassword[REF] = `line-one-canary\nline-two-canary`;
    const { connect } = await boot();
    const r = await (await connect('alice'))('http_request', get('/x'));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain('-canary');
    expect(received).toEqual([]);
  });
});

describe('a reference without a value', () => {
  it('blocks its whole connection, and nothing is sent; others work', async () => {
    process.env.ALICE_T = 'plain-token';
    process.env.ALICE_OPEN = 'op://Drawlatch/svc/missing';
    process.env.BOB_T = 'bob-token';
    const { connect } = await boot();
    const alice = await connect('alice');
    for (const [tool, input] of [
      ['http_request', get('/x')],
      ['http_request', { ...get('/x'), headers: { 'X-A': '${OPEN}' } }],
      ['test_connection', { connection: 'svc' }],
      ['test_ingestor', { connection: 'svc' }],
    ] as const) {
      const text = JSON.stringify(await alice(tool, input));
      expect(text, tool).toContain('is unavailable: a credential it needs could not be loaded');
      expect(text, tool).not.toMatch(/op:|1Password|missing/i);
    }
    expect(received).toEqual([]);
    expect((await alice('http_request', get('/plain/x'))).success).toBe(true);
    // bob uses the same connector with his own plain secret.
    expect((await (await connect('bob'))('http_request', get('/x'))).success).toBe(true);
    expect(received.join()).not.toContain('op://');
  });

  it('says so when the URL names the value and so matches no connection', async () => {
    process.env.ALICE_BASE = 'op://Drawlatch/svc/missing';
    const { connect } = await boot(
      config({
        connectors: [
          { alias: 'inurl', secrets: { BASE: '${BASE}' }, allowedEndpoints: [`${upstreamUrl}/**`] },
        ],
        callers: { alice: { connections: ['inurl'] } },
      }),
    );
    const alice = await connect('alice');
    const named = await alice('http_request', { method: 'GET', url: '${BASE}/x' });
    expect(JSON.stringify(named)).toContain('Connection \\"inurl\\" is unavailable');
    const other = await alice('http_request', { method: 'GET', url: 'https://other.invalid/x' });
    expect(JSON.stringify(other)).toContain('Endpoint not allowed');
  });

  it('mints no OAuth2 token for a connection test', async () => {
    process.env.ALICE_RT = 'op://Drawlatch/svc/missing';
    const { connect } = await boot(
      config({
        connectors: [
          {
            alias: 'oauth',
            secrets: { CI: 'id-value', CS: 'secret-value', RT: '${RT}', X: '${RT}' },
            oauth2: {
              tokenUrl: `${upstreamUrl}/token`,
              grant: 'refresh_token',
              clientAuth: 'body',
              secretRefs: { clientId: 'CI', clientSecret: 'CS', refreshToken: 'RT' },
              scopes: [],
            },
            allowedEndpoints: [`${upstreamUrl}/api/**`],
            testConnection: { url: `${upstreamUrl}/api/x` },
          },
        ],
        callers: { alice: { connections: ['oauth'] } },
      }),
    );
    const r = await (await connect('alice'))('test_connection', { connection: 'oauth' });
    expect(r.result).toMatchObject({
      success: false,
      error: expect.stringContaining('is unavailable') as string,
    });
    expect(r.result).not.toHaveProperty('oauth2');
    expect(received).toEqual([]);
  });

  it('says so when the allowlist itself needs the value', async () => {
    process.env.ALICE_BASE = 'op://Drawlatch/svc/missing';
    const { connect } = await boot(config({ callers: { alice: { connections: ['inurl'] } } }));
    const r = await (await connect('alice'))('http_request', { method: 'GET', url: '${BASE}/x' });
    expect(JSON.stringify(r)).toContain('Connection \\"inurl\\" is unavailable');
  });

  it('starts working on its own once the value arrives', async () => {
    process.env.ALICE_T = REF;
    const { connect } = await boot(config(), false);
    const alice = await connect('alice');
    expect((await alice('http_request', get('/x'))).success).toBe(false);
    resolver!.start();
    await resolver!.ready(5000);
    expect((await alice('http_request', get('/x'))).success).toBe(true);
  });
});

describe('listeners', () => {
  const running = () => [...(manager as unknown as { ingestors: Map<string, Fake> }).ingestors];

  it('wait for the value, start when it arrives, and restart when it changes', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = 'bob-token';
    await boot(config(), false);
    await manager!.startAll();
    expect(running().map(([k]) => k)).toEqual(['bob:svc:_default']);
    const status = JSON.stringify(manager!.getStatuses('alice'));
    expect(status).toContain('is unavailable');
    expect(status).not.toContain('op://');

    resolver!.start();
    await resolver!.ready(5000);
    await vi.waitFor(() => expect(listeners).toHaveLength(2));
    expect(listeners[1].secrets.T).toBe(VALUE);

    onePassword[REF] = NEXT;
    await refresh();
    await vi.waitFor(() => expect(listeners).toHaveLength(3));
    expect(listeners[2].secrets.T).toBe(NEXT);
    // bob's was never touched.
    expect(listeners[0].fake.getStatus().state).toBe('connected');
    // An event quoting the old value is still scrubbed.
    const seen: unknown[] = [];
    listeners[2].fake.on('event', (e: unknown) => seen.push(e));
    listeners[2].fake.emitEvent({ text: `${VALUE} ${NEXT}` });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toMatch(/value-canary|next-canary/);
  });

  it('stay stopped when someone stopped them, waiting or running', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = REF;
    await boot(config(), false);
    await manager!.startAll();
    // By name or by instance, a listener that only waits is stopped too.
    expect(await manager!.stopOne('alice', 'svc')).toMatchObject({ success: true });
    await manager!.startOne('alice', 'svc');
    expect(await manager!.stopOne('alice', 'svc', '_default')).toMatchObject({ success: true });
    resolver!.start();
    await resolver!.ready(5000);
    await vi.waitFor(() => expect(listeners).toHaveLength(1));
    await manager!.stopOne('bob', 'svc');
    onePassword[REF] = NEXT;
    await refresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(running()).toEqual([]);
    expect(listeners).toHaveLength(1);
  });

  it('scrub an earlier value when started at boot after a rotation', async () => {
    process.env.ALICE_T = REF;
    await boot();
    onePassword[REF] = NEXT;
    await refresh();
    await manager!.startAll();
    const seen: unknown[] = [];
    listeners[0].fake.on('event', (e: unknown) => seen.push(e));
    listeners[0].fake.emitEvent({ text: VALUE });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain('value-canary');
  });

  it('are not started by a value being applied while the daemon shuts down', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = REF;
    await boot(config(), false);
    await manager!.startAll();
    vi.spyOn(manager as never, 'secretsChanged' as never).mockResolvedValueOnce(undefined);
    resolver!.start();
    await resolver!.ready(5000);
    const applying = manager!.secretsChanged(new Set([REF]));
    await manager!.stopAll();
    await applying;
    expect(running()).toEqual([]);
  });

  it('are not started by a value that arrives after shutdown', async () => {
    process.env.ALICE_T = REF;
    await boot(config(), false);
    await manager!.startAll();
    await manager!.stopAll();
    await manager!.secretsChanged(new Set([REF]));
    expect(running()).toEqual([]);
  });

  it('refuse a start by hand while the value is missing', async () => {
    process.env.ALICE_T = REF;
    await boot(config(), false);
    const r = await manager!.startOne('alice', 'svc', undefined, { operator: true });
    expect(JSON.stringify(r)).toContain('is unavailable');
    expect(listeners).toEqual([]);
  });
});

/** The handler refuses by throwing; the dispatcher awaits it. */
const setSecrets = async (...args: Parameters<(typeof toolHandlers)[string]>) =>
  toolHandlers.set_secrets(...args);

describe('who may add a reference', () => {
  const context = (origin: 'agent' | 'admin'): ToolContext => ({
    callerAlias: 'alice',
    origin,
    ingestorManager: { has: () => false } as unknown as IngestorManager,
    refreshRoutes: () => undefined,
  });

  it.each([REF, ` ${REF}`, 'OP://a/b/c', 'op://bad'])(
    'an agent may not, even self-managing: %j',
    async (value) => {
      saveRemoteConfig(config());
      await expect(
        setSecrets({ secrets: { T: value, OK: 'fine' } }, [], context('agent')),
      ).rejects.toThrow('only the operator');
      expect(process.env.ALICE_OK).toBeUndefined();
      expect(fs.existsSync(getEnvFilePath())).toBe(false);
    },
  );

  it('the operator may, if it is well-formed', async () => {
    saveRemoteConfig(config());
    await expect(
      setSecrets({ secrets: { T: 'op://bad-canary' } }, [], context('admin')),
    ).rejects.toThrow(/^(?!.*bad-canary).*invalid 1Password reference/);
    await setSecrets({ secrets: { T: REF } }, [], context('admin'));
    expect(fs.readFileSync(getEnvFilePath(), 'utf8')).toContain(REF);
  });

  it.each(['agent', 'admin'] as const)('listener params take none (%s)', async (origin) => {
    saveRemoteConfig(config({ callers: { alice: { connections: ['trello', 'reddit'] } } }));
    for (const [connection, params] of [
      ['reddit', { subreddit: REF }],
      ['trello', { boardId: ` ${REF}` }],
    ] as const) {
      const r = await toolHandlers.set_listener_params(
        { connection, params },
        resolveRoutes(resolveCallerRoutes(loadRemoteConfig(), 'alice')),
        context(origin),
      );
      expect(JSON.stringify(r)).toContain('not supported in listener params');
    }
    expect(JSON.stringify(loadRemoteConfig())).not.toContain('op://');
  });

  it('no caller can set or read the token by an alias that spells it', async () => {
    saveRemoteConfig(config({ callers: { op: { connections: [] } } }));
    await expect(
      setSecrets({ secrets: { SERVICE_ACCOUNT_TOKEN: 'x' } }, [], {
        ...context('admin'),
        callerAlias: 'op',
      }),
    ).rejects.toThrow('reserved');
  });
});

it('takeOnePasswordToken removes the token from the environment', () => {
  const env = { OP_SERVICE_ACCOUNT_TOKEN: ' ops_x \n', OTHER: 'y' };
  expect(takeOnePasswordToken(env)).toBe('ops_x');
  expect(env).toEqual({ OTHER: 'y' });
  expect(takeOnePasswordToken(env)).toBeUndefined();
  expect(takeOnePasswordToken({ OP_SERVICE_ACCOUNT_TOKEN: '  ' })).toBeUndefined();
});

it('no tool, admin GET, log line or file carries a value, the token or a reference', async () => {
  process.env.ALICE_T = REF;
  process.env.ALICE_OPEN = REF2;
  process.env.BOB_T = 'op://Drawlatch/svc/missing';
  const salt = generateSalt();
  process.env.AUTH_PASSWORD_SALT = salt;
  process.env.AUTH_PASSWORD_HASH = await hashPassword('operator-pass', salt);
  const { base, connect } = await boot();
  await manager!.startAll();
  onePassword[REF] = NEXT;
  await refresh();
  echo = VALUE;

  const found: string[] = [];
  const scan = (where: string, text: string, refs = true) => {
    if (/value-canary|next-canary|token-canary/.test(text)) found.push(where);
    if (refs && text.includes('op://Drawlatch')) found.push(`${where} (reference)`);
  };
  for (const who of ['alice', 'bob']) {
    for (const tool of Object.keys(toolHandlers)) {
      const call = await connect(who);
      for (const input of [
        { timeout_ms: 0 },
        { timeout_ms: 0, connection: 'svc', caller: 'alice', name: 'T', ...get('/x') },
        { timeout_ms: 0, connection: 'svc', name: 'OP_SERVICE_ACCOUNT_TOKEN', action: 'restart' },
      ]) {
        // Deleting or replacing the secrets under test would hollow this out.
        if (tool === 'set_secrets') continue;
        scan(`${who}:${tool}`, JSON.stringify(await call(tool, input)));
      }
    }
  }
  expect(received.length).toBeGreaterThan(0);

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'operator-pass' }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const source = ['admin.ts', 'admin-vault.ts', 'admin-google.ts']
    .map((f) => fs.readFileSync(path.join(import.meta.dirname, f), 'utf8'))
    .join('\n');
  const paths = [...source.matchAll(/router\.get\(\s*'([^']+)'/g)].map((m) => m[1]);
  expect(paths.length).toBeGreaterThan(8);
  let answered = 0;
  for (const p of paths.filter((x) => !x.includes('stream'))) {
    const url = p
      .replace(/:(alias|caller)/g, 'alice')
      .replace(/:(connection|conn\w*)/g, 'svc')
      .replace(/:\w+/g, 'x');
    const res = await fetch(`${base}/api/admin${url}`, { headers: { cookie } });
    if (res.ok) answered++;
    scan(`GET ${p}`, await res.text(), false);
  }
  expect(answered).toBeGreaterThan(5);

  // References are named in the operator's log; values never are.
  logged.forEach((l) => scan(`log: ${l.slice(0, 40)}`, l, false));
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) {
      scan(f.name, fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'), false);
    }
  }
  expect(found).toEqual([]);
}, 60_000);
