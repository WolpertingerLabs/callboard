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
import type { LookupClient, LookupOutcome } from './onepassword/client.js';
import { OnePasswordResolver } from './onepassword/resolver.js';
import type {
  AdminCallerConnection,
  AdminConnectionStatus,
  AdminOnePassword,
  AdminSecret,
} from './admin-types.js';
import { createApp, takeOnePasswordToken, withoutMissingValues } from './server.js';
import { toolHandlers, type ToolContext } from './tool-dispatch.js';
import { TriggerRuleEngine } from './triggers/rule-engine.js';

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
let contentType = 'text/plain';

/** Runs while a listener starts or stops, to do something at that moment. */
let whileStarting: ((fake: Fake) => Promise<void>) | undefined;
let whileStopping: ((fake: Fake) => Promise<void>) | undefined;

class Fake extends BaseIngestor {
  async start(): Promise<void> {
    await whileStarting?.(this);
    this.state = 'connected';
  }
  async stop(): Promise<void> {
    await whileStopping?.(this);
    this.state = 'stopped';
  }
  fail(message: string): void {
    this.state = 'error';
    this.errorMessage = message;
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
      res.setHeader('content-type', contentType);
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
/** Stands in for the lookup below, when set. */
let client: LookupClient | undefined;

beforeEach(() => {
  savedEnv = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-1p-server-'));
  process.env.MCP_CONFIG_DIR = dir;
  received = [];
  listeners = [];
  echo = echoHeader = '';
  whileStarting = whileStopping = undefined;
  contentType = 'text/plain';
  onePassword = { [REF]: VALUE, [REF2]: 'other-value' };
  lookups = [];
  client = undefined;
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
async function boot(
  cfg = config(),
  wait = true,
  over: { token?: string; outside?: () => boolean } = {},
) {
  saveRemoteConfig(cfg);
  resolver = new OnePasswordResolver({
    token: 'token' in over ? over.token : TOKEN,
    client: (token, refs, signal): Promise<LookupOutcome> => {
      lookups.push(refs);
      if (client) return client(token, refs, signal);
      return Promise.resolve({
        ok: true,
        requests: 3,
        signedIn: true,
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
    onePasswordTokenOutside: over.outside,
    localStreamToken: () => 'stream-token',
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
  /** The reply to a well-formed handshake start, whatever it is. */
  const init = async (who: string) => {
    const initiator = new HandshakeInitiator(keys[who], extractPublicKeys(serverKeys));
    const res = await fetch(`${base}/handshake/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(initiator.createInit()),
    });
    return res.text();
  };
  return { base, connect, init };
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

  it('start once when the value arrives while an earlier one is starting', async () => {
    process.env.ALICE_P = 'plain-token';
    process.env.ALICE_T = REF;
    const cfg = config({ callers: { alice: { connections: ['first', 'svc'] } } });
    cfg.connectors!.push({ ...cfg.connectors![0], alias: 'first', secrets: { P: '${P}' } });
    await boot(cfg, false);
    whileStarting = async () => {
      whileStarting = undefined;
      resolver!.start();
      await resolver!.ready(5000);
      // Applied, with nothing to start yet: svc is neither running nor held.
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    await manager!.startAll();
    expect(running().map(([k]) => k)).toEqual(['alice:first:_default', 'alice:svc:_default']);
    expect(listeners.map((l) => l.secrets)).toEqual([{ P: 'plain-token' }, { T: VALUE }]);
  });

  it('restart only where the value that changed is used', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = REF2;
    await boot();
    await manager!.startAll();
    const bob = running()[1][1];
    onePassword[REF] = NEXT;
    await refresh();
    await vi.waitFor(() => expect(listeners).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(listeners).toHaveLength(3);
    expect(running().find(([k]) => k.startsWith('bob'))?.[1]).toBe(bob);
  });

  it('stay off when the operator disabled them while they waited', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = REF;
    const cfg = config();
    await boot(cfg, false);
    await manager!.startAll();
    cfg.callers.alice.ingestorOverrides = { svc: { disabled: true } };
    resolver!.start();
    await resolver!.ready(5000);
    await vi.waitFor(() => expect(running()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(running().map(([k]) => k)).toEqual(['bob:svc:_default']);
  });

  it('stay stopped when someone stops them during a restart', async () => {
    process.env.ALICE_T = REF;
    await boot();
    await manager!.startAll();
    for (const [stop, restart] of [
      // For a rotation, by name and by instance; then for a restart by hand.
      [() => manager!.stopOne('alice', 'svc'), () => manager!.secretsChanged(new Set([REF]))],
      [
        () => manager!.stopOne('alice', 'svc', '_default'),
        () => manager!.secretsChanged(new Set([REF])),
      ],
      [() => manager!.stopOne('alice', 'svc'), () => manager!.restartOne('alice', 'svc')],
    ] as const) {
      await manager!.startOne('alice', 'svc', undefined, { operator: true });
      expect(running().some(([k]) => k.startsWith('alice'))).toBe(true);
      let stopping: Promise<unknown> | undefined;
      whileStopping = async () => {
        whileStopping = undefined;
        stopping = stop();
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      await restart();
      await stopping;
      expect(running().some(([k]) => k.startsWith('alice'))).toBe(false);
    }
  });

  // Listeners are restarted one after another, each waiting for the last.
  describe('stopped while another one is being restarted', () => {
    /** alice's `first` and `svc` use REF; `whileFirst` runs while `first` starts again. */
    const start = async (before: () => Promise<unknown>) => {
      process.env.ALICE_T = REF;
      const cfg = config({ callers: { alice: { connections: ['first', 'svc'] } } });
      cfg.connectors!.unshift({ ...cfg.connectors![0], alias: 'first' });
      await boot(cfg);
      await before();
      onePassword[REF] = NEXT;
    };
    const during = (fn: () => unknown) => {
      whileStarting = async () => {
        whileStarting = undefined;
        await fn();
      };
    };
    const FIRST = ['alice:first:_default'];

    it.each([
      ['by name', undefined],
      ['by instance', '_default'],
    ])('stay stopped after a rotation (%s)', async (_how, instance) => {
      await start(() => manager!.startAll());
      during(() => manager!.stopOne('alice', 'svc', instance));
      await manager!.secretsChanged(new Set([REF]));
      expect(running().map(([k]) => k)).toEqual(FIRST);
    });

    it('stay stopped when that stop takes a while', async () => {
      await start(() => manager!.startAll());
      let stopping: Promise<unknown> | undefined;
      during(() => {
        whileStopping = () => new Promise((resolve) => setTimeout(resolve, 30));
        stopping = manager!.stopOne('alice', 'svc');
        whileStopping = undefined;
      });
      await manager!.secretsChanged(new Set([REF]));
      await stopping;
      expect(running().map(([k]) => k)).toEqual(FIRST);
    });

    it('stay stopped after an edit', async () => {
      await start(() => manager!.startAll());
      process.env.ALICE_T = 'new-token';
      during(() => manager!.stopOne('alice', 'svc'));
      await manager!.secretsEdited('alice');
      expect(running().map(([k]) => k)).toEqual(FIRST);
    });

    it.each([
      ['a rotation', () => manager!.secretsChanged(new Set([REF]))],
      ['an edit', () => manager!.secretsEdited('alice')],
    ])('stay off when they were only waiting (%s)', async (_what, act) => {
      await start(async () => {
        setReferenceLookup(undefined);
        await manager!.startAll();
        setReferenceLookup(resolver!.lookup);
      });
      expect(running()).toEqual([]);
      during(() => manager!.stopOne('alice', 'svc'));
      await act();
      expect(running().map(([k]) => k)).toEqual(FIRST);
    });

    it('are left alone when a failed one was replaced already', async () => {
      await start(() => manager!.startAll());
      during(async () => {
        listeners[1].fake.fail('down');
        await manager!.startOne('alice', 'svc');
      });
      await manager!.secretsChanged(new Set([REF]));
      expect(running()).toHaveLength(2);
      expect(listeners).toHaveLength(4);
    });

    it('stay off when startup had not reached them', async () => {
      await start(async () => {
        during(() => manager!.stopOne('alice', 'svc'));
        await manager!.startAll();
      });
      expect(running().map(([k]) => k)).toEqual(FIRST);
    });

    it('stay off when a failed one was just being replaced', async () => {
      await start(() => manager!.startAll());
      listeners[1].fake.fail('down');
      let result: unknown;
      whileStopping = async () => {
        whileStopping = undefined;
        await new Promise((resolve) => setTimeout(resolve, 5));
        result = await manager!.stopOne('alice', 'svc');
      };
      await manager!.startOne('alice', 'svc');
      expect(result).toMatchObject({ success: true });
      expect(running().map(([k]) => k)).toEqual(FIRST);
    });

    it('are restarted once when someone restarted them already', async () => {
      await start(() => manager!.startAll());
      during(() => manager!.restartOne('alice', 'svc'));
      await manager!.secretsChanged(new Set([REF]));
      expect(running()).toHaveLength(2);
      expect(listeners).toHaveLength(4);
    });
  });

  describe('of one connection, started one after another', () => {
    const boots = async () => {
      process.env.ALICE_T = REF;
      const cfg = config();
      cfg.callers = {
        alice: { connections: ['svc'], listenerInstances: { svc: { one: {}, two: {} } } },
      };
      await boot(cfg);
    };
    it.each([
      ['a start by hand', () => manager!.startOne('alice', 'svc')],
      ['startup', () => manager!.startAll()],
      ['a restart', () => manager!.restartOne('alice', 'svc')],
    ])('all stay off when stopped during %s', async (_what, start) => {
      await boots();
      let result: unknown;
      whileStarting = async () => {
        whileStarting = undefined;
        result = await manager!.stopOne('alice', 'svc');
      };
      await start();
      expect(result).toMatchObject({ success: true });
      expect(running()).toEqual([]);
      expect(listeners).toHaveLength(1);
    });

    it.each([
      ['a start by hand', () => manager!.startOne('alice', 'svc')],
      ['startup', () => manager!.startAll()],
    ])('one that is still to come can be stopped during %s', async (_what, start) => {
      await boots();
      let result: unknown;
      whileStarting = async () => {
        whileStarting = undefined;
        result = await manager!.stopOne('alice', 'svc', 'two');
      };
      await start();
      expect(result).toMatchObject({ success: true });
      expect(running().map(([k]) => k)).toEqual(['alice:svc:one']);
      // Only that start was cancelled.
      await manager!.startOne('alice', 'svc', 'two');
      expect(running()).toHaveLength(2);
    });

    it('each get the value current when they start', async () => {
      await boots();
      whileStarting = async () => {
        whileStarting = undefined;
        onePassword[REF] = NEXT;
        await refresh();
      };
      await manager!.startOne('alice', 'svc');
      await vi.waitFor(() => {
        expect(running().map(([, f]) => listeners.find((l) => l.fake === f)?.secrets.T)).toEqual([
          NEXT,
          NEXT,
        ]);
      });
    });
  });

  it('restart the instances nobody stopped meanwhile', async () => {
    process.env.ALICE_T = REF;
    const cfg = config();
    cfg.callers.alice.listenerInstances = { svc: { one: {}, two: {} } };
    await boot(cfg);
    await manager!.startAll();
    const mine = () =>
      running()
        .map(([k]) => k)
        .filter((k) => k.startsWith('alice'));
    expect(mine()).toEqual(['alice:svc:one', 'alice:svc:two']);
    whileStopping = async () => {
      whileStopping = undefined;
      await manager!.stopOne('alice', 'svc', 'two');
    };
    await manager!.restartOne('alice', 'svc');
    expect(mine()).toEqual(['alice:svc:one']);
  });

  it('are not started again by a restart the shutdown overtook', async () => {
    process.env.ALICE_T = REF;
    await boot();
    await manager!.startAll();
    let all: Promise<void> | undefined;
    whileStopping = async () => {
      whileStopping = undefined;
      all = manager!.stopAll();
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await manager!.restartOne('alice', 'svc');
    await all;
    expect(running()).toEqual([]);
  });

  it('scrub current and earlier values from their own error text', async () => {
    process.env.ALICE_T = REF;
    process.env.ALICE_T_PREVIOUS_1 = 'unrelated-secret';
    await boot(
      config({
        connectors: [
          {
            ...config().connectors![0],
            // A secret whose name looks like an earlier value of T.
            secrets: { T: '${T}', T_PREVIOUS_1: '${T_PREVIOUS_1}' },
          },
        ],
        callers: { alice: { connections: ['svc'] } },
      }),
    );
    onePassword[REF] = NEXT;
    await refresh();
    await manager!.startAll();
    listeners[0].fake.fail(`login ${VALUE} ${NEXT} unrelated-secret`);
    expect(listeners[0].fake.getStatus().error).toBe('login ${T} ${T} ${T_PREVIOUS_1}');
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

describe('changing a secret reaches running listeners', () => {
  const running = () => [...(manager as unknown as { ingestors: Map<string, Fake> }).ingestors];
  const keys = () => running().map(([k]) => k);
  const edit = (
    caller: string,
    secrets: Record<string, string>,
    origin: 'admin' | 'agent' = 'admin',
  ) =>
    setSecrets({ secrets }, [], {
      callerAlias: caller,
      origin,
      ingestorManager: manager!,
      refreshRoutes: () => undefined,
    });
  /** alice (svc, and second with only plain secrets) and bob (svc), all running. */
  const start = async (aliceT: string, wait = true) => {
    process.env.ALICE_T = aliceT;
    process.env.ALICE_P = 'plain-other';
    process.env.BOB_T = REF;
    const cfg = config();
    cfg.connectors!.push({ ...cfg.connectors![0], alias: 'second', secrets: { P: '${P}' } });
    cfg.callers.alice = { connections: ['svc', 'second'], selfManage: true };
    await boot(cfg, wait);
    await manager!.startAll();
    return cfg;
  };

  it('a deleted reference stops them, and only them', async () => {
    await start(REF);
    expect(keys()).toHaveLength(3);
    await edit('alice', { T: '' });
    expect(keys()).toEqual(['alice:second:_default', 'bob:svc:_default']);
    expect(JSON.stringify(manager!.getStatuses('alice'))).toContain('A secret it uses was deleted');
    // A later rotation doesn't bring it back.
    onePassword[REF] = NEXT;
    await refresh();
    await vi.waitFor(() => expect(listeners).toHaveLength(4));
    expect(keys()).not.toContain('alice:svc:_default');
  });

  it.each([
    ['a reference by a plain value', REF, 'new-token', 'new-token'],
    ['a plain value by a reference', 'old-token', REF2, 'other-value'],
    ['a reference by another', REF, REF2, 'other-value'],
  ])('replacing %s restarts them with it', async (_what, before, after, value) => {
    await start(before);
    onePassword[REF2] = 'other-value';
    const others = running().filter(([k]) => k !== 'alice:svc:_default');
    await edit('alice', { T: after });
    await vi.waitFor(() => expect(listeners).toHaveLength(4), 3000);
    expect(listeners[3].secrets.T).toBe(value);
    for (const [key, fake] of others) expect(new Map(running()).get(key)).toBe(fake);
  });

  it('replacing a reference by one without a value stops them until it has one', async () => {
    await start(REF);
    onePassword = { [REF]: VALUE };
    await edit('alice', { T: REF2 });
    expect(keys()).not.toContain('alice:svc:_default');
    expect(JSON.stringify(manager!.getStatuses('alice'))).toContain('is unavailable');
  });

  it('one that waited starts with a plain value, and never once its secret is gone', async () => {
    await start(REF, false);
    expect(keys()).toEqual(['alice:second:_default']);
    await edit('alice', { T: 'new-token' });
    expect(keys()).toContain('alice:svc:_default');
    await edit('bob', { T: '' });
    resolver!.start();
    await resolver!.ready(5000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(keys()).not.toContain('bob:svc:_default');
  });

  it('leaves listeners without a reference alone', async () => {
    await start('old-token');
    const before = running();
    await edit('alice', { T: 'new-token', P: '' });
    expect(running()).toEqual(before);
    expect(listeners).toHaveLength(3);
  });

  it('leaves them alone when nothing they use changed', async () => {
    await start(REF);
    await edit('alice', { UNUSED: 'x' });
    expect(listeners).toHaveLength(3);
  });

  it('does nothing from an agent', async () => {
    await start(REF);
    const before = running();
    const edited = vi.spyOn(manager!, 'secretsEdited');
    await edit('alice', { T: 'new-token' }, 'agent');
    await edit('alice', { T: '' }, 'agent');
    expect(edited).not.toHaveBeenCalled();
    expect(running()).toEqual(before);
  });

  it('a deleted caller loses its listeners', async () => {
    const cfg = await start(REF);
    Reflect.deleteProperty(cfg.callers, 'alice');
    await manager!.secretsEdited('alice');
    expect(keys()).toEqual(['alice:second:_default', 'bob:svc:_default']);
  });

  it("reaches the caller's trigger rules", async () => {
    const setSpy = vi.spyOn(TriggerRuleEngine.prototype, 'setSecrets');
    const cfg = config();
    cfg.callers.alice = {
      connections: ['plain'],
      env: { ANTHROPIC_API_KEY: REF },
      triggerRules: [
        { name: 'r', source: 'svc', target: { type: 'remote_trigger', triggerId: 't' } },
      ],
    };
    await boot(cfg);
    await manager!.startAll();
    setSpy.mockClear();
    cfg.callers.alice.env = { ANTHROPIC_API_KEY: 'new-key' };
    await manager!.secretsEdited('alice');
    expect(setSpy.mock.calls).toEqual([[{ ANTHROPIC_API_KEY: 'new-key' }]]);
    // Only plain now: as for listeners, an edit waits for a restart.
    cfg.callers.alice.env = { ANTHROPIC_API_KEY: 'newer-key' };
    await manager!.secretsEdited('alice');
    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it('saves the change and warns when the listeners cannot be updated', async () => {
    await start(REF);
    vi.spyOn(manager!, 'secretsEdited').mockRejectedValue(new Error('no luck'));
    expect(await edit('alice', { T: 'new-token' })).toMatchObject({
      success: true,
      warning: expect.stringContaining('no luck') as string,
    });
    expect(process.env.ALICE_T).toBe('new-token');
  });
});

describe('a config that cannot be parsed', () => {
  /** Fails near the text, as the parser's own message would quote. */
  const breakConfig = () =>
    fs.writeFileSync(path.join(dir, 'remote.config.json'), '{\n  "callers": config-canary }');

  it('is not quoted, or located, for an agent or in the log', async () => {
    process.env.ALICE_T = REF;
    const { init, connect } = await boot();
    const alice = await connect('alice');
    breakConfig();
    const text = JSON.stringify([
      await alice('list_listener_configs', {}).catch(String),
      await alice('set_connection_enabled', { connection: 'svc', enabled: true }),
      await alice('get_listener_params', { connection: 'svc' }),
    ]);
    expect(text).toContain("can't read its configuration right now");
    // The daemon's manager reads the config from disk.
    vi.spyOn(manager as never, 'getConfig' as never).mockImplementation(loadRemoteConfig);
    const control = JSON.stringify(
      await alice('control_listener', { connection: 'svc', action: 'restart' }),
    );
    expect(control).toContain("can't read its configuration right now");
    expect(control).not.toContain('remote.config.json');
    const refused = await init('alice');
    expect(refused).toContain("can't read its configuration right now");
    const all = `${text} ${refused} ${logged.join('\n')}`;
    expect(all).not.toMatch(/canary|Unexpected token/);
    expect(text).not.toContain(dir);
    expect(logged.join('\n')).toContain('remote.config.json is not valid JSON (line 2, column 14)');
  });

  it('leaves running listeners and sessions working, and new values are applied later', async () => {
    process.env.ALICE_T = REF;
    const { connect } = await boot();
    const alice = await connect('alice');
    await manager!.startAll();
    const good = fs.readFileSync(path.join(dir, 'remote.config.json'));
    breakConfig();
    onePassword[REF] = NEXT;
    await refresh();
    fs.writeFileSync(path.join(dir, 'remote.config.json'), good);
    (resolver as unknown as { due: () => void }).due();
    await vi.waitFor(() => expect(listeners.at(-1)?.secrets.T).toBe(NEXT));
    expect((await alice('http_request', get('/x'))).success).toBe(true);
    expect(received.at(-1)).toContain(NEXT);
    expect(logged.join()).not.toContain('canary');
  });
});

it('an upstream body that is not the JSON it claims to be is not quoted', async () => {
  process.env.ALICE_T = REF;
  const { connect } = await boot();
  const alice = await connect('alice');
  contentType = 'application/json';
  echo = 'body-canary';
  const r = await alice('http_request', get('/x'));
  expect(r.success).toBe(false);
  expect(JSON.stringify(r)).toContain('answered HTTP 200 with a body that is not valid JSON');
  expect(JSON.stringify(r)).not.toMatch(/canary|Unexpected token/);
});

it('no listener test runs without its credential, even one that sends nothing', async () => {
  process.env.ALICE_T = 'op://Drawlatch/svc/missing';
  process.env.ALICE_HOOK = 'hook-secret';
  const cfg = config();
  Object.assign(cfg.connectors![0], {
    secrets: { T: '${T}', HOOK: '${HOOK}' },
    testIngestor: { description: 'x', strategy: 'webhook_verify', requireSecrets: ['HOOK'] },
  });
  const { connect } = await boot(cfg);
  const r = await (await connect('alice'))('test_ingestor', { connection: 'svc' });
  expect(r.result).toMatchObject({
    success: false,
    error: expect.stringContaining('is unavailable') as string,
  });
});

describe('who may add a reference', () => {
  const context = (origin: 'agent' | 'admin'): ToolContext => ({
    callerAlias: 'alice',
    origin,
    ingestorManager: {
      has: () => false,
      secretsEdited: () => Promise.resolve(),
    } as unknown as IngestorManager,
    refreshRoutes: () => undefined,
  });

  it.each([
    REF,
    ` ${REF}`,
    'OP://a/b/c',
    'op://bad',
    `"${REF}"`,
    `\u201c${REF}\u201d`,
    `\u200b${REF}`,
  ])('an agent may not, even self-managing: %j', async (value) => {
    saveRemoteConfig(config());
    await expect(
      setSecrets({ secrets: { T: value, OK: 'fine' } }, [], context('agent')),
    ).rejects.toThrow('only the operator');
    expect(process.env.ALICE_OK).toBeUndefined();
    expect(fs.existsSync(getEnvFilePath())).toBe(false);
  });

  it('the operator may, if it is well-formed', async () => {
    saveRemoteConfig(config());
    await expect(
      setSecrets({ secrets: { T: 'op://bad-canary' } }, [], context('admin')),
    ).rejects.toThrow(/^(?!.*bad-canary).*invalid 1Password reference/);
    for (const pasted of [`"${REF}"`, `\u2018${REF}\u2019`, `\ufeff${REF}`]) {
      await expect(setSecrets({ secrets: { T: pasted } }, [], context('admin'))).rejects.toThrow(
        'remove the quotes or invisible characters',
      );
    }
    await setSecrets({ secrets: { T: REF, PLAIN: '"quoted"' } }, [], context('admin'));
    expect(fs.readFileSync(getEnvFilePath(), 'utf8')).toContain(REF);
  });

  it.each(['agent', 'admin'] as const)('listener params take none (%s)', async (origin) => {
    saveRemoteConfig(config({ callers: { alice: { connections: ['trello', 'reddit'] } } }));
    for (const [connection, params] of [
      ['reddit', { subreddit: REF }],
      ['trello', { boardId: ` ${REF}` }],
      ['trello', { boardId: `"${REF}"` }],
      ['reddit', { subreddit: `\u200b${REF}` }],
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

/** Sign in to the dashboard. Returns a client for /api/admin/1password. */
async function cookieOf(base: string): Promise<string> {
  const salt = generateSalt();
  process.env.AUTH_PASSWORD_SALT = salt;
  process.env.AUTH_PASSWORD_HASH = await hashPassword('operator-pass', salt);
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'operator-pass' }),
  });
  expect(login.status).toBe(200);
  return login.headers.getSetCookie()[0].split(';')[0];
}

async function signIn(base: string) {
  const cookie = await cookieOf(base);
  return async (method: string, sub = '', body: unknown = {}, headers = {}) => {
    const res = await fetch(`${base}/api/admin/1password${sub}`, {
      method,
      headers: { cookie, 'Content-Type': 'application/json', ...headers },
      ...(method !== 'GET' && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      text,
      view: text.startsWith('{') ? (JSON.parse(text) as AdminOnePassword) : undefined,
    };
  };
}

describe('the dashboard', () => {
  const OTHER = `ops_token-canary-${crypto.randomUUID()}`;
  const envFile = () =>
    fs.existsSync(getEnvFilePath()) ? fs.readFileSync(getEnvFilePath(), 'utf8') : '';
  const statuses = () => manager!.getAllStatuses().map((s) => `${s.connection}:${s.state}`);

  it('needs the password for every route', async () => {
    const { base } = await boot();
    await signIn(base);
    for (const [method, sub] of [
      ['GET', ''],
      ['PUT', '/token'],
      ['DELETE', '/token'],
      ['POST', '/refresh'],
    ]) {
      const res = await fetch(`${base}/api/admin/1password${sub}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'PUT' && { body: JSON.stringify({ token: OTHER }) }),
      });
      expect([method, res.status]).toEqual([method, 401]);
    }
    expect(envFile()).toBe('');
    expect(resolver!.status().token).toBe('set');
  });

  it('shows who uses each reference, its state and why, and never a value', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = REF;
    process.env.ALICE_OPEN = 'op://Drawlatch/svc/missing';
    const { base } = await boot(
      config({
        callers: {
          alice: { connections: ['svc', 'plain'] },
          bob: { connections: ['svc'], env: { OPEN: 'op://malformed-canary' } },
        },
      }),
    );
    const { status, view, text, headers } = await (await signIn(base))('GET');
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(view).toMatchObject({
      token: { state: 'set', inEnvFile: false, outside: false },
      lookingUp: false,
      budget: { spent: 11, refreshLimit: 500, limit: 800 },
      malformed: [{ caller: 'bob', connection: 'svc', secret: 'OPEN' }],
    });
    expect(view!.references.find((r) => r.ref === REF)).toMatchObject({
      state: 'ok',
      uses: [
        { caller: 'alice', connection: 'svc', secret: 'T' },
        { caller: 'bob', connection: 'svc', secret: 'T' },
      ],
    });
    const missing = view!.references.find((r) => r.ref.endsWith('missing'))!;
    expect(missing.state).toBe('failed');
    expect(missing.reason).toMatch(/^No such vault, item or field.*Check the reference/);
    expect(view!.references).toHaveLength(2);
    expect(text).not.toMatch(/canary/);
  });

  it('a new token is saved, used at once, and left nowhere else', async () => {
    process.env.ALICE_T = REF;
    const used: string[] = [];
    const { base, connect } = await boot(config(), true, { token: undefined });
    const alice = await connect('alice');
    expect((await alice('http_request', get('/x'))).success).toBe(false);
    await manager!.startAll();
    const admin = await signIn(base);
    expect((await admin('GET')).view!.references[0].reason).toBe(
      'No 1Password token is set. Set a service account token.',
    );
    client = (token, refs) => {
      used.push(token);
      return Promise.resolve({
        ok: true,
        requests: 3,
        signedIn: true,
        results: new Map(refs.map((r) => [r, { value: onePassword[r] }])),
      });
    };
    const put = await admin('PUT', '/token', { token: `  ${OTHER}\n` });
    expect(put.status).toBe(200);
    expect(put.view!.token).toEqual({ state: 'set', inEnvFile: true, outside: false });
    await vi.waitFor(() => expect(resolver!.lookup(REF)?.value).toBe(VALUE), 3000);
    expect(used).toEqual([OTHER]);
    expect((await alice('http_request', get('/x'))).success).toBe(true);
    await vi.waitFor(() => expect(statuses()).toContain('svc:connected'));

    expect(envFile()).toBe(`OP_SERVICE_ACCOUNT_TOKEN=${OTHER}\n`);
    expect(fs.statSync(getEnvFilePath()).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(process.env)).not.toContain(OTHER);
    expect(put.text + (await admin('GET')).text + logged.join()).not.toContain('token-canary');
  });

  it.each([
    '',
    'canary-not-a-token',
    'ops_',
    'ops_canary with spaces',
    'ops_canary\nNODE_OPTIONS=x',
    'ops_canary"',
    `ops_canary${'x'.repeat(20_000)}`,
    ['ops_canary'],
    null,
  ])('refuses %j without repeating it', async (token) => {
    const { base } = await boot();
    const r = await (await signIn(base))('PUT', '/token', { token });
    expect(r.status).toBe(400);
    expect(r.text).toContain('Nothing was changed');
    expect(r.text + logged.join()).not.toContain('canary');
    expect(envFile()).toBe('');
    expect(resolver!.status().token).toBe('set');
  });

  it('does not repeat a body it cannot parse, or that is too large', async () => {
    const { base } = await boot();
    const admin = await signIn(base);
    const bad = await admin('PUT', '/token', `{"token": ${OTHER}}`);
    expect([bad.status, bad.text]).toEqual([400, '{"error":"Request body is not valid JSON"}']);
    const large = await admin('PUT', '/token', JSON.stringify({ token: OTHER.repeat(40_000) }));
    expect(large.status).toBe(413);
    expect(bad.text + large.text + logged.join()).not.toMatch(/canary|ops_/);
  });

  it('saving the token in use again looks nothing up', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot();
    const admin = await signIn(base);
    const { view } = await admin('PUT', '/token', { token: TOKEN });
    expect(view!.token).toMatchObject({ state: 'set', inEnvFile: true });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(lookups).toHaveLength(1);
    expect((await admin('GET')).view!.budget.spent).toBe(8);
  });

  it('says when a reference that is held back is looked up again', async () => {
    process.env.ALICE_T = REF;
    const file = path.join(dir, 'data', 'onepassword.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lookup = (cost: number) => ({ at: Date.now() - 60_000, cost });
    const record = (...costs: number[]) =>
      fs.writeFileSync(
        file,
        JSON.stringify({ version: 1, lookups: costs.map(lookup), rateLimits: 0, references: {} }),
      );
    record(8, 8, 8);
    const { base } = await boot();
    const { view } = await (await signIn(base))('GET');
    const [held] = view!.references;
    expect(held).toMatchObject({ state: 'failed' });
    expect(held.reason).toMatch(/^Several lookups were made.*Refresh now/);
    expect(held.reason).not.toContain('daily');
    expect(held.retryAt! - Date.now()).toBeGreaterThan(3 * 60_000);
    expect(held.retryAt! - Date.now()).toBeLessThan(5 * 60_000);
    expect(view!.pause).toEqual({ reason: 'spacing', until: expect.any(Number) as number });
  });

  it('says which configured secrets are unavailable, and nothing without a reference', async () => {
    process.env.ALICE_SLACK_BOT_TOKEN = 'op://Drawlatch/svc/missing';
    process.env.ALICE_SLACK_APP_TOKEN = REF;
    process.env.BOB_SLACK_BOT_TOKEN = 'plain-token';
    process.env.BOB_OPENAI_API_KEY = 'op://Drawlatch/svc/unused';
    const { base } = await boot(
      config({
        callers: { alice: { connections: ['slack'] }, bob: { connections: ['slack'] } },
      }),
    );
    const cookie = await cookieOf(base);
    const read = async <T>(sub: string) =>
      (await (await fetch(`${base}/api/admin${sub}`, { headers: { cookie } })).json()) as T;
    const secrets = await read<AdminSecret[]>('/secrets');
    const marked = secrets.filter((s) => s.unavailable).map((s) => `${s.callerAlias} ${s.name}`);
    expect(marked).toEqual(['alice SLACK_BOT_TOKEN']);
    expect(secrets.filter((s) => s.present)).toHaveLength(3);
    const status = async (who: string) =>
      (await read<AdminConnectionStatus[]>(`/callers/${who}/connection-status`)).filter(
        (c) => 'unavailableSecrets' in c,
      );
    expect(await status('alice')).toMatchObject([
      { alias: 'slack', unavailableSecrets: ['SLACK_BOT_TOKEN'] },
    ]);
    expect(await status('bob')).toEqual([]);
    const refs = async (who: string) =>
      (await read<AdminCallerConnection[]>(`/callers/${who}/connections`))[0].requiredSecrets;
    expect((await refs('alice')).find((s) => s.name === 'SLACK_BOT_TOKEN')).toEqual({
      name: 'SLACK_BOT_TOKEN',
      present: true,
      unavailable: true,
    });
    expect(JSON.stringify(await refs('bob'))).not.toContain('unavailable');
  });

  it('never causes a lookup by being looked at', async () => {
    const DROPPED = 'op://Drawlatch/svc/dropped';
    process.env.ALICE_T = REF;
    // Enabled, but dropped for a problem in its config; and one that is off.
    process.env.ALICE_GOOGLE_OAUTH_REFRESH_TOKEN = DROPPED;
    process.env.ALICE_OPENAI_API_KEY = 'op://Drawlatch/svc/off';
    const cfg = config();
    cfg.callers.alice.connections = ['svc', 'google'];
    const { base } = await boot(cfg);
    const cookie = await cookieOf(base);
    const look = async () => {
      for (const sub of [
        '/1password',
        '/secrets',
        '/callers',
        '/connections',
        '/ingestors',
        '/callers/alice/connection-status',
        '/callers/alice/connections',
        '/callers/alice/ingestors',
        '/callers/alice/listener-configs',
        '/callers/alice/connections/svc/listener/params',
        '/callers/alice/connections/svc/listener/instances',
        '/callers/alice/google',
      ]) {
        const res = await fetch(`${base}/api/admin${sub}`, { headers: { cookie } });
        expect([sub, res.status]).not.toEqual([sub, 404]);
        const text = await res.text();
        if (sub.endsWith('connection-status')) expect(text).toContain('"problem"');
      }
    };
    await look();
    await refresh();
    expect(lookups).toEqual([[REF], [REF]]);
    // Not in use yet as far as the daemon knows: the file was edited by hand.
    process.env.ALICE_OPEN = REF2;
    cfg.callers.alice.env = { FREE: 'op://Drawlatch/svc/env' };
    saveRemoteConfig(cfg);
    await look();
    const { references } = JSON.parse(
      await (await fetch(`${base}/api/admin/1password`, { headers: { cookie } })).text(),
    ) as AdminOnePassword;
    // Says so, which also tells the page that there is nothing to poll for.
    expect(references.filter((r) => r.state === 'waiting').map((r) => r.reason)).toEqual(
      Array(2).fill('Read when its caller connects, or with Refresh now.'),
    );
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(lookups).toEqual([[REF], [REF]]);
  });

  it('what the operator enables is looked up at once, what an agent enables is spaced out', async () => {
    process.env.ALICE_ONE = REF;
    process.env.ALICE_TWO = REF2;
    const cfg = config();
    for (const name of ['one', 'two']) {
      cfg.connectors!.push({
        alias: name,
        secrets: { [name.toUpperCase()]: `\${${name.toUpperCase()}}` },
        allowedEndpoints: [],
      });
    }
    cfg.callers.alice.selfManage = true;
    const file = path.join(dir, 'data', 'onepassword.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lookup = { at: Date.now() - 60_000, cost: 8 };
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        lookups: [lookup, lookup, lookup],
        rateLimits: 0,
        references: {},
      }),
    );
    const { base, connect } = await boot(cfg);
    const call = await connect('alice');
    const cookie = await cookieOf(base);
    expect(
      (await call('set_connection_enabled', { connection: 'one', enabled: true })).success,
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(lookups).toEqual([]);
    expect(resolver!.status().pause).toMatchObject({ reason: 'spacing' });
    const res = await fetch(`${base}/api/admin/callers/alice/connections/two`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(lookups).toEqual([[REF2]]), 3000);
    // Saving what the agent brought in makes it the operator's.
    const save = await fetch(`${base}/api/admin/callers/alice/connections/one/secrets`, {
      method: 'PUT',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secrets: { ONE: REF } }),
    });
    expect(save.status).toBe(200);
    await vi.waitFor(() => expect(lookups).toEqual([[REF2], [REF]]), 3000);
  });

  it('a reference that is about to be read has no such note', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot(config(), true, { token: undefined });
    const { view } = await (await signIn(base))('PUT', '/token', { token: TOKEN });
    expect(view!.references).toEqual([
      { ref: REF, state: 'waiting', uses: [expect.anything() as unknown] },
    ]);
  });

  it('what a new caller uses is looked up at once', async () => {
    const cfg = config();
    cfg.connectors!.push({ alias: 'own', secrets: { T: REF2 }, allowedEndpoints: [] });
    const { base } = await boot(cfg);
    const cookie = await cookieOf(base);
    const res = await fetch(`${base}/api/admin/callers`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'carol', connections: ['own'] }),
    });
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(lookups).toEqual([[REF2]]), 3000);
  });

  it('changes nothing when the .env file cannot be written', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot();
    const admin = await signIn(base);
    fs.rmSync(getEnvFilePath(), { force: true });
    fs.mkdirSync(getEnvFilePath());
    const r = await admin('PUT', '/token', { token: OTHER });
    expect([r.status, r.text]).toEqual([500, expect.stringContaining('Nothing was changed')]);
    const used: string[] = [];
    client = (token) => {
      used.push(token);
      return Promise.resolve({
        ok: true,
        requests: 3,
        signedIn: true,
        results: new Map([[REF, { value: VALUE }]]),
      });
    };
    await refresh();
    expect(used).toEqual([TOKEN]);
    expect(resolver!.lookup(REF)?.value).toBe(VALUE);
    // Removal still ends its use here, and says the file has to be edited.
    const del = await admin('DELETE', '/token');
    expect([del.status, del.text]).toEqual([500, expect.stringContaining('no longer in use')]);
    expect(resolver!.lookup(REF)).toBeUndefined();
  });

  it('removing the token cuts off live sessions and listeners at once', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = 'plain-token';
    fs.writeFileSync(getEnvFilePath(), `KEEP=1\nOP_SERVICE_ACCOUNT_TOKEN=${TOKEN}\n`);
    const { base, connect } = await boot();
    await manager!.startAll();
    const alice = await connect('alice');
    const bob = await connect('bob');
    const [ofAlice, ofBob] = listeners;
    const del = await (await signIn(base))('DELETE', '/token');
    expect(del.status).toBe(200);
    expect(del.view!.token).toEqual({ state: 'none', inEnvFile: false, outside: false });
    expect(del.view!.references[0]).toMatchObject({ state: 'failed' });
    expect(envFile()).toBe('KEEP=1\n');

    const r = await alice('http_request', get('/x'));
    expect(JSON.stringify(r)).toContain('is unavailable');
    expect(received).toEqual([]);
    expect((await bob('http_request', get('/x'))).success).toBe(true);
    await vi.waitFor(() => expect(ofAlice.fake.getStatus().state).toBe('stopped'));
    expect(ofBob.fake.getStatus().state).toBe('connected');
    expect(listeners).toHaveLength(2);

    // With a token again, both are back without anyone starting them.
    await (
      await signIn(base)
    )('PUT', '/token', { token: OTHER });
    await vi.waitFor(() => expect(listeners).toHaveLength(3), 3000);
    expect((await alice('http_request', get('/x'))).success).toBe(true);
  });

  it('does so even while the config cannot be read', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = 'plain-token';
    const cfg = config();
    cfg.callers.alice.env = { ANTHROPIC_API_KEY: REF, KEEP: 'plain' };
    cfg.callers.alice.triggerRules = [
      { name: 'r', source: 'svc', target: { type: 'remote_trigger', triggerId: 't' } },
    ];
    const { base, connect } = await boot(cfg);
    await manager!.startAll();
    const { triggerEngines } = manager as unknown as {
      triggerEngines: Map<string, { secrets: Record<string, string> }>;
    };
    expect(triggerEngines.get('alice')!.secrets).toEqual({
      ANTHROPIC_API_KEY: VALUE,
      KEEP: 'plain',
    });
    const alice = await connect('alice');
    const bob = await connect('bob');
    const admin = await signIn(base);
    const file = path.join(dir, 'remote.config.json');
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{ "config-canary": ');
    const del = await admin('DELETE', '/token');
    expect(del.status).toBe(500);
    expect(del.text).toContain("That was done, but Drawlatch can't list");
    expect(del.text + logged.join()).not.toContain('canary');
    const r = await alice('http_request', get('/x'));
    expect(JSON.stringify(r)).toContain('is unavailable');
    expect(received).toEqual([]);
    expect((await bob('http_request', get('/x'))).success).toBe(true);
    await vi.waitFor(() => expect(listeners[0].fake.getStatus().state).toBe('stopped'));
    expect(listeners[1].fake.getStatus().state).toBe('connected');
    expect(triggerEngines.get('alice')!.secrets).toEqual({ KEEP: 'plain' });
    fs.writeFileSync(file, good);
  });

  it('leaves no trace of a value in the route it cuts off, and other routes as they are', async () => {
    process.env.ALICE_T = REF;
    process.env.BOB_T = 'plain-token';
    await boot();
    const routes = ['alice', 'bob'].map(
      (who) => resolveRoutes(resolveCallerRoutes(loadRemoteConfig(), who), undefined, who)[0],
    );
    expect(JSON.stringify(routes[0])).toContain(VALUE);
    expect(withoutMissingValues(routes[0], new Set([REF]))).toBe(routes[0]);
    setReferenceLookup(() => undefined);
    const cut = withoutMissingValues(routes[0], new Set([REF]));
    expect(cut.unavailableSecrets).toEqual(['T']);
    expect(JSON.stringify(cut)).not.toContain('canary');
    expect(withoutMissingValues(routes[1], new Set([REF]))).toBe(routes[1]);
  });

  it('a lookup in flight brings nothing back after a removal', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot();
    let finish!: (o: LookupOutcome) => void;
    let signal: AbortSignal | undefined;
    client = (_t, _r, s) => {
      signal = s;
      return new Promise((resolve) => (finish = resolve));
    };
    const admin = await signIn(base);
    expect((await admin('POST', '/refresh')).view!.lookingUp).toBe(true);
    await admin('DELETE', '/token');
    expect(signal!.aborted).toBe(true);
    finish({
      ok: true,
      requests: 3,
      signedIn: true,
      results: new Map([[REF, { value: NEXT }]]),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(resolver!.lookup(REF)).toBeUndefined();
    const { view } = await admin('GET');
    expect(view!.references[0].state).toBe('failed');
    expect(view).not.toHaveProperty('refreshedAt');
    // Its cost still counts.
    expect(view!.budget.spent).toBe(16);
  });

  it('is honest about a token from outside the .env file', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot(config(), true, { outside: () => true });
    const admin = await signIn(base);
    expect((await admin('GET')).view!.token).toEqual({
      state: 'set',
      inEnvFile: false,
      outside: true,
    });
    const del = await admin('DELETE', '/token');
    expect(del.view!.token).toEqual({ state: 'none', inEnvFile: false, outside: true });
    expect(resolver!.lookup(REF)).toBeUndefined();
  });

  it('refreshes once for any number of clicks, then says when it may again', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot();
    const admin = await signIn(base);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    client = async (_t, refs) => {
      await held;
      return {
        ok: true,
        requests: 3,
        signedIn: true,
        results: new Map(refs.map((r) => [r, { value: NEXT }])),
      };
    };
    const clicks = await Promise.all([1, 2, 3].map(() => admin('POST', '/refresh')));
    expect(clicks.map((c) => c.status)).toEqual([200, 200, 200]);
    expect(lookups).toHaveLength(2);
    finish();
    await vi.waitFor(() => expect(resolver!.lookup(REF)?.value).toBe(NEXT));
    const again = await admin('POST', '/refresh');
    expect(again.status).toBe(429);
    expect(again.text).toContain('less than a minute ago');
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(50);
    expect(lookups).toHaveLength(2);
  });

  it('refreshes only for a JSON request, which another origin cannot send', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot();
    const admin = await signIn(base);
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const r = await admin('POST', '/refresh', '{}', { 'Content-Type': type });
      expect(r.status).toBe(415);
    }
    expect(lookups).toHaveLength(1);
    // And a preflight is not answered for one.
    const res = await fetch(`${base}/api/admin/1password/token`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:1', 'Access-Control-Request-Method': 'PUT' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it.each([
    [undefined, REF, 'No usable 1Password token'],
    [TOKEN, 'plain', 'No secret uses a 1Password reference'],
  ])('refuses to refresh without a token or a reference (%#)', async (token, secret, text) => {
    process.env.ALICE_T = secret;
    const { base } = await boot(config(), true, { token });
    const r = await (await signIn(base))('POST', '/refresh');
    expect([r.status, r.text]).toEqual([409, expect.stringContaining(text)]);
    expect(lookups).toEqual([]);
  });

  it('the live event stream carries events, and never the token or a value', async () => {
    process.env.ALICE_T = REF;
    const { base } = await boot();
    const admin = await signIn(base);
    const abort = new AbortController();
    const res = await fetch(`${base}/events/stream`, {
      headers: { Authorization: 'Bearer stream-token' },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    let seen = '';
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of res.body!) seen += decoder.decode(chunk);
    })().catch(() => undefined);
    await manager!.startAll();
    onePassword[REF] = NEXT;
    await admin('POST', '/refresh');
    await vi.waitFor(() => expect(resolver!.lookup(REF)?.value).toBe(NEXT));
    await vi.waitFor(() => expect(listeners.length).toBeGreaterThan(2));
    listeners.at(-1)!.fake.emitEvent({ text: 'an event' });
    await admin('PUT', '/token', { token: OTHER });
    await admin('DELETE', '/token');
    await vi.waitFor(() => expect(seen).toContain('an event'));
    abort.abort();
    await reading;
    expect(seen).not.toMatch(/canary|op:/);
  });

  it('no tool sets, removes or refreshes anything', () => {
    expect(Object.keys(toolHandlers).filter((t) => /1p|password|token|refresh/i.test(t))).toEqual(
      [],
    );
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
  const source = ['admin.ts', 'admin-vault.ts', 'admin-google.ts', 'admin-onepassword.ts']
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
