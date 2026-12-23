/**
 * What main() does around 1Password: takes the token out of the environment
 * before anything else runs, and gives the first lookup a chance to finish
 * before listeners start. Also which variables its tunnel may set. The lookup
 * worker and cloudflared are replaced; everything else is the real daemon.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { getServerKeysDir, saveRemoteConfig } from '../shared/config.js';
import { generateKeyBundle, saveKeyBundle } from '../shared/crypto/index.js';
import { setReferenceLookup } from '../shared/op-reference.js';
import { IngestorManager } from './ingestors/manager.js';
import type { LookupOutcome } from './onepassword/client.js';
import { main } from './server.js';

const REF = 'op://Drawlatch/svc/token';
const TUNNEL = 'https://tunnel.invalid';

const fakes = vi.hoisted(() => ({
  lookup: vi.fn<(token: string, refs: string[]) => Promise<unknown>>(),
  startTunnel: vi.fn<() => Promise<{ url: string; stop: () => Promise<void> }>>(),
}));
vi.mock('./onepassword/client.js', () => ({ workerLookup: fakes.lookup }));
vi.mock('./tunnel.js', async (original) => ({
  ...(await original<typeof import('./tunnel.js')>()),
  startTunnel: fakes.startTunnel,
  waitForTunnelReady: () => Promise.resolve(true),
}));

let dir: string;
let savedEnv: NodeJS.ProcessEnv;
let servers: http.Server[];
let managers: IngestorManager[];
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
let savedHandlers: Map<string, ((signal: NodeJS.Signals) => void)[]>;

beforeEach(async () => {
  savedEnv = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-1p-main-'));
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  for (const k of Object.keys(process.env)) {
    if (/^(DRAWLATCH|MCP|OP)_/.test(k)) Reflect.deleteProperty(process.env, k);
  }
  Object.assign(process.env, { HOME: dir, MCP_CONFIG_DIR: dir, DRAWLATCH_PORT: String(port) });
  saveKeyBundle(generateKeyBundle(), getServerKeysDir());
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  // main() returns nothing: collect what has to be closed.
  servers = [];
  managers = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own `this` below
  const listen = http.Server.prototype.listen;
  vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
    this: http.Server,
    ...args: unknown[]
  ) {
    servers.push(this);
    return (listen as (...a: unknown[]) => http.Server).apply(this, args);
  });
  savedHandlers = new Map(SIGNALS.map((s) => [s, process.listeners(s)]));
  fakes.lookup.mockReset();
  fakes.startTunnel.mockReset();
});

afterEach(async () => {
  for (const s of SIGNALS) {
    for (const fn of process.listeners(s)) {
      if (!savedHandlers.get(s)!.includes(fn)) process.off(s, fn);
    }
  }
  for (const m of managers) await m.stopAll();
  for (const s of servers) {
    s.closeAllConnections();
    // Calls back with an error if it is closed already.
    await new Promise((resolve) => s.close(resolve));
  }
  setReferenceLookup(undefined);
  vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) Reflect.deleteProperty(process.env, k);
  }
  Object.assign(process.env, savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
});

function spyOnStartAll() {
  return vi.spyOn(IngestorManager.prototype, 'startAll').mockImplementation(function (
    this: IngestorManager,
  ) {
    managers.push(this);
    return Promise.resolve();
  });
}

it('removes the token from the environment, and starts listeners after the first lookup', async () => {
  saveRemoteConfig({
    host: '127.0.0.1',
    port: 1,
    rateLimitPerMinute: 60,
    callers: { alice: { connections: ['github'], env: { GITHUB_TOKEN: REF } } },
  });
  process.env.OP_SERVICE_ACCOUNT_TOKEN = 'ops_token';
  const startAll = spyOnStartAll();
  let finish!: (o: LookupOutcome) => void;
  let tokenInEnv: string | undefined = 'not asked';
  fakes.lookup.mockImplementation(() => {
    tokenInEnv = process.env.OP_SERVICE_ACCOUNT_TOKEN;
    return new Promise<LookupOutcome>((resolve) => (finish = resolve));
  });

  main();
  expect(process.env).not.toHaveProperty('OP_SERVICE_ACCOUNT_TOKEN');
  await vi.waitFor(() => expect(fakes.lookup).toHaveBeenCalledTimes(1), 5000);
  expect(fakes.lookup).toHaveBeenCalledWith('ops_token', [REF], expect.any(AbortSignal));
  expect(tokenInEnv).toBeUndefined();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(startAll).not.toHaveBeenCalled();

  finish({ ok: true, requests: 3, signedIn: true, results: new Map([[REF, { value: 'loaded' }]]) });
  await vi.waitFor(() => expect(startAll).toHaveBeenCalledTimes(1), 5000);
});

it.each([
  ['the environment', { env: true }, true],
  ['the environment, though .env has one too', { env: true, file: true }, true],
  ['.env', { file: true }, false],
  ['the .env of the working directory', { legacy: true }, true],
  ['nowhere', {}, false],
])('knows whether the dashboard can remove a token from %s', async (_what, from, outside) => {
  const { env, file, legacy } = from as { env?: true; file?: true; legacy?: true };
  const line = 'OP_SERVICE_ACCOUNT_TOKEN=ops_file\n';
  const cwd = path.join(dir, 'cwd');
  fs.mkdirSync(cwd);
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  if (env) process.env.OP_SERVICE_ACCOUNT_TOKEN = 'ops_env';
  if (file) fs.writeFileSync(path.join(dir, '.env'), line);
  if (legacy) fs.writeFileSync(path.join(cwd, '.env'), line);
  // The environment is looked at when the module loads.
  vi.resetModules();
  const fresh = await import('./server.js');
  expect(fresh.takeOnePasswordToken()).toBe(
    env ? 'ops_env' : outside || file ? 'ops_file' : undefined,
  );
  expect(fresh.tokenFromOutside()).toBe(outside);
  // Once .env exists, the one in the working directory is no longer read.
  fs.writeFileSync(path.join(dir, '.env'), line);
  expect(fresh.tokenFromOutside()).toBe(env === true);
});

it('starts no listener when stopped during the first lookup', async () => {
  saveRemoteConfig({
    host: '127.0.0.1',
    port: 1,
    rateLimitPerMinute: 60,
    callers: { alice: { connections: ['github'], env: { GITHUB_TOKEN: REF } } },
  });
  process.env.OP_SERVICE_ACCOUNT_TOKEN = 'ops_token';
  const startAll = spyOnStartAll();
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  fakes.lookup.mockImplementation(() => new Promise(() => undefined));

  main();
  await vi.waitFor(() => expect(fakes.lookup).toHaveBeenCalledTimes(1), 5000);
  const [shutdown] = process
    .listeners('SIGTERM')
    .filter((fn) => !savedHandlers.get('SIGTERM')!.includes(fn));
  shutdown('SIGTERM');
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), 5000);
  expect(startAll).not.toHaveBeenCalled();
});

it('its tunnel sets callback variables, but no reserved one, by either name', async () => {
  const hook = (alias: string, variable: string) => ({
    alias,
    secrets: {},
    allowedEndpoints: [],
    ingestor: {
      type: 'webhook' as const,
      webhook: { path: alias, callbackUrl: `\${${variable}}` },
    },
  });
  saveRemoteConfig({
    host: '127.0.0.1',
    port: 1,
    rateLimitPerMinute: 60,
    tunnel: true,
    connectors: [
      hook('fine', 'HOOK_URL'),
      hook('bare', 'XDG_CONFIG_HOME'),
      hook('prefixed', 'NO_BUFFER_UTIL'),
    ],
    callers: { ws: { connections: ['fine', 'bare', 'prefixed'] } },
  });
  for (const k of ['XDG_CONFIG_HOME', 'WS_NO_BUFFER_UTIL']) Reflect.deleteProperty(process.env, k);
  const startAll = spyOnStartAll();
  fakes.startTunnel.mockResolvedValue({ url: TUNNEL, stop: () => Promise.resolve() });

  main();
  await vi.waitFor(() => expect(startAll).toHaveBeenCalledTimes(1), 5000);
  expect(process.env.HOOK_URL).toBe(`${TUNNEL}/webhooks/fine`);
  expect(process.env.WS_HOOK_URL).toBe(`${TUNNEL}/webhooks/fine`);
  expect(process.env).not.toHaveProperty('XDG_CONFIG_HOME');
  expect(process.env).not.toHaveProperty('WS_NO_BUFFER_UTIL');
  expect(fakes.lookup).not.toHaveBeenCalled();
});
