/**
 * Listener params whose schema field is `type: 'secret'` are write-only: no
 * listener tool may return a stored value, in a result, an echo, a warning,
 * an ingestor status or event, or an error. Non-secret fields still read back,
 * and a write that omits a secret (or sends back the marker) keeps it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  saveRemoteConfig,
  type RemoteServerConfig,
} from '../shared/config.js';
import type { IngestorManager } from './ingestors/index.js';
import { IngestorManager as RealIngestorManager } from './ingestors/manager.js';
import {
  LISTENER_PARAM_REDACTED,
  projectListenerParams,
  scrubListenerSecrets,
  secretParamValues,
} from './listener-redaction.js';
import {
  LISTENER_SCRUBBED_TOOLS,
  dispatchTool,
  toolHandlers,
  type ToolContext,
} from './tool-dispatch.js';

const SENTINEL = 'sentinel-listener-secret-7f3a9c';
const SINGLE_SENTINEL = 'sentinel-single-secret-41b8e2';
const UNDECLARED_SENTINEL = 'sentinel-undeclared-key-0d5e11';
const DEFAULT_SENTINEL = 'sentinel-secret-default-c2a7f0';
const NEW_SENTINEL = 'sentinel-newly-written-9e6b34';
const ALL_SENTINELS = [
  SENTINEL,
  SINGLE_SENTINEL,
  UNDECLARED_SENTINEL,
  DEFAULT_SENTINEL,
  NEW_SENTINEL,
];

function expectNoSentinel(value: unknown): void {
  const text = value instanceof Error ? value.message : JSON.stringify(value);
  for (const s of ALL_SENTINELS) {
    expect(text).not.toContain(s);
    // No prefix or suffix hint either.
    expect(text).not.toContain(s.slice(0, 12));
    expect(text).not.toContain(s.slice(-8));
  }
}

/** An ingestor manager whose every output echoes the stored secrets. */
function leakyManager(opts: { throwOnRestart?: boolean; throwOnStatus?: boolean } = {}) {
  const echo = `upstream said token=${SENTINEL} and ${SINGLE_SENTINEL}`;
  return {
    has: () => true,
    notStartedReason: () => echo,
    startOne: () => Promise.resolve({ success: false, error: echo }),
    stopOne: () => Promise.resolve({ success: true, note: echo }),
    restartOne: () =>
      opts.throwOnRestart
        ? Promise.reject(new Error(echo))
        : Promise.resolve({ success: true, note: echo }),
    getStatuses: () => {
      if (opts.throwOnStatus) throw new Error(`status failed: ${echo}`);
      return [{ connection: 'acme', state: 'error', error: echo, bufferedEvents: 0 }];
    },
    getEvents: () => [{ id: 1, data: { echo, [SENTINEL]: 'as a key' } }],
    getAllEvents: () => [{ id: 1, data: { echo } }],
  } as unknown as IngestorManager;
}

describe('listener tools never return secret-typed params', () => {
  let dir: string;

  function ctx(manager = leakyManager()): ToolContext {
    return {
      callerAlias: 'alice',
      ingestorManager: manager,
      refreshRoutes: () => undefined,
      origin: 'agent',
    };
  }

  function routes() {
    const cfg = loadRemoteConfig();
    return resolveRoutes(resolveCallerRoutes(cfg, 'alice'), {}, 'alice');
  }

  function stored() {
    return loadRemoteConfig().callers.alice;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-listener-redaction-'));
    process.env.MCP_CONFIG_DIR = dir;
    const config: RemoteServerConfig = {
      host: '127.0.0.1',
      port: 0,
      connectors: [
        {
          alias: 'acme',
          name: 'Acme (test fixture)',
          allowedEndpoints: [],
          listenerConfig: {
            name: 'Acme Listener',
            supportsMultiInstance: true,
            fields: [
              { key: 'region', label: 'Region', type: 'text', instanceKey: true },
              { key: 'apiToken', label: 'API Token', type: 'secret' },
              {
                key: 'signingKey',
                label: 'Signing key',
                type: 'secret',
                default: DEFAULT_SENTINEL,
              },
            ],
          },
        },
      ],
      callers: {
        alice: {
          connections: ['acme'],
          ingestorOverrides: {
            acme: { params: { region: 'eu', apiToken: SINGLE_SENTINEL } },
          },
          listenerInstances: {
            acme: {
              one: {
                params: {
                  region: 'one',
                  apiToken: SENTINEL,
                  // Hand-written by an operator: not in the schema, so not
                  // known to be safe.
                  legacyToken: UNDECLARED_SENTINEL,
                },
              },
            },
          },
        },
      },
      rateLimitPerMinute: 60,
    };
    saveRemoteConfig(config);
  });

  afterEach(() => {
    delete process.env.MCP_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('get_listener_params marks secrets present and returns non-secret fields', async () => {
    const multi = (await dispatchTool(
      'get_listener_params',
      { connection: 'acme', instance_id: 'one' },
      routes(),
      ctx(),
    )) as { params: Record<string, unknown>; defaults: Record<string, unknown> };
    expectNoSentinel(multi);
    expect(multi.params).toEqual({
      region: 'one',
      apiToken: LISTENER_PARAM_REDACTED,
      legacyToken: LISTENER_PARAM_REDACTED,
    });
    expect(multi.defaults).toEqual({ signingKey: LISTENER_PARAM_REDACTED });

    const single = (await dispatchTool(
      'get_listener_params',
      { connection: 'acme' },
      routes(),
      ctx(),
    )) as { params: Record<string, unknown>; instances: string[] };
    expectNoSentinel(single);
    expect(single.params).toEqual({ region: 'eu', apiToken: LISTENER_PARAM_REDACTED });
    expect(single.instances).toEqual(['one']);
  });

  it('the encrypted-path handler table is wrapped too', async () => {
    const result = await toolHandlers.get_listener_params(
      { connection: 'acme', instance_id: 'one' },
      routes(),
      ctx(),
    );
    expectNoSentinel(result);
    expect(JSON.stringify(result)).toContain('"region":"one"');
  });

  it('list_listener_instances redacts every instance', async () => {
    const result = (await dispatchTool(
      'list_listener_instances',
      { connection: 'acme' },
      routes(),
      ctx(),
    )) as { instances: { instanceId: string; params: Record<string, unknown> }[] };
    expectNoSentinel(result);
    expect(result.instances[0].params.region).toBe('one');
    expect(result.instances[0].params.apiToken).toBe(LISTENER_PARAM_REDACTED);
  });

  it('list_listener_configs masks a secret field default', async () => {
    const result = (await dispatchTool('list_listener_configs', {}, routes(), ctx())) as {
      fields: { key: string; default?: unknown }[];
    }[];
    expectNoSentinel(result);
    const field = result[0].fields.find((f) => f.key === 'signingKey');
    expect(field?.default).toBe(LISTENER_PARAM_REDACTED);
  });

  it('set_listener_params without the secret keeps it, and the echo hides it', async () => {
    const result = (await dispatchTool(
      'set_listener_params',
      { connection: 'acme', instance_id: 'one', params: { region: 'two' } },
      routes(),
      ctx(),
    )) as { success: boolean; params: Record<string, unknown> };
    expect(result.success).toBe(true);
    expectNoSentinel(result);
    expect(result.params.region).toBe('two');
    expect(result.params.apiToken).toBe(LISTENER_PARAM_REDACTED);
    expect(stored().listenerInstances?.acme.one.params).toMatchObject({
      region: 'two',
      apiToken: SENTINEL,
    });
  });

  it('writing the marker back keeps the stored secret', async () => {
    const read = (await dispatchTool(
      'get_listener_params',
      { connection: 'acme' },
      routes(),
      ctx(),
    )) as { params: Record<string, unknown> };
    await dispatchTool(
      'set_listener_params',
      { connection: 'acme', params: { ...read.params, region: 'us' } },
      routes(),
      ctx(),
    );
    expect(stored().ingestorOverrides?.acme.params).toEqual({
      region: 'us',
      apiToken: SINGLE_SENTINEL,
    });
  });

  it('an agent can write a secret but not read it back; clearing is explicit', async () => {
    const write = await dispatchTool(
      'set_listener_params',
      { connection: 'acme', params: { apiToken: NEW_SENTINEL } },
      routes(),
      ctx(),
    );
    expectNoSentinel(write);
    expect(stored().ingestorOverrides?.acme.params?.apiToken).toBe(NEW_SENTINEL);
    expectNoSentinel(
      await dispatchTool('get_listener_params', { connection: 'acme' }, routes(), ctx()),
    );

    const cleared = (await dispatchTool(
      'set_listener_params',
      { connection: 'acme', params: { apiToken: null } },
      routes(),
      ctx(),
    )) as { params: Record<string, unknown> };
    expect(cleared.params.apiToken).toBeNull();
    expect(stored().ingestorOverrides?.acme.params?.apiToken).toBeNull();
  });

  it('a restart-failure warning carries no secret', async () => {
    const result = await dispatchTool(
      'set_listener_params',
      { connection: 'acme', instance_id: 'one', params: { region: 'three' } },
      routes(),
      ctx(leakyManager({ throwOnRestart: true })),
    );
    expect(JSON.stringify(result)).toContain('warning');
    expectNoSentinel(result);
  });

  it('errors from validation carry no secret', async () => {
    const result = await dispatchTool(
      'set_listener_params',
      { connection: 'acme', params: { [SENTINEL]: SENTINEL } },
      routes(),
      ctx(),
    );
    expect(JSON.stringify(result)).toContain('Unknown parameter keys');
    expectNoSentinel(result);
  });

  it('status, events, control and thrown errors are scrubbed', async () => {
    for (const [tool, input] of [
      ['ingestor_status', {}],
      ['poll_events', {}],
      ['poll_events', { connection: 'acme' }],
      ['control_listener', { connection: 'acme', action: 'start' }],
      ['control_listener', { connection: 'acme', action: 'stop', instance_id: 'one' }],
      ['control_listener', { connection: 'acme', action: 'restart' }],
    ] as const) {
      const result = await dispatchTool(tool, input, routes(), ctx());
      expectNoSentinel(result);
    }
    const err = await dispatchTool(
      'ingestor_status',
      {},
      routes(),
      ctx(leakyManager({ throwOnStatus: true })),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('status failed');
    expectNoSentinel(err);

    // Last: it removes the instance whose secret the manager echoes.
    expectNoSentinel(
      await dispatchTool(
        'delete_listener_instance',
        { connection: 'acme', instance_id: 'one' },
        routes(),
        ctx(),
      ),
    );
  });

  it('every listener tool is wrapped', () => {
    for (const name of LISTENER_SCRUBBED_TOOLS) {
      expect(typeof toolHandlers[name]).toBe('function');
    }
    expect(LISTENER_SCRUBBED_TOOLS).toEqual(
      expect.arrayContaining([
        'get_listener_params',
        'set_listener_params',
        'list_listener_instances',
        'resolve_listener_options',
        'ingestor_status',
        'poll_events',
        'wait_for_events',
      ]),
    );
  });
});

describe('projectListenerParams', () => {
  const fields = [
    { key: 'board', label: 'Board', type: 'text' as const },
    { key: 'token', label: 'Token', type: 'secret' as const },
  ];

  it('keeps unset values so presence stays visible', () => {
    expect(projectListenerParams({ token: '', board: 'b' }, fields)).toEqual({
      token: '',
      board: 'b',
    });
    expect(projectListenerParams({ token: null }, fields)).toEqual({ token: null });
  });

  it('treats every key as write-only when the schema is unknown', () => {
    expect(projectListenerParams({ board: 'b' }, undefined)).toEqual({
      board: LISTENER_PARAM_REDACTED,
    });
    expect(projectListenerParams({ board: 'b', token: 't' }, undefined, 'omit')).toEqual({});
  });

  it('omit mode drops write-only keys', () => {
    expect(projectListenerParams({ board: 'b', token: 't', extra: 'x' }, fields, 'omit')).toEqual({
      board: 'b',
    });
  });
});

describe('scrubListenerSecrets', () => {
  it('replaces values, in their wire forms, in nested strings, keys and toJSON output', () => {
    const secret = 'sentinel listener/secret 7f3a9c';
    const out = scrubListenerSecrets(
      {
        a: [`x${secret}y`],
        [secret]: 1,
        url: `https://x.example/?t=${encodeURIComponent(secret)}`,
        when: { toJSON: () => `at ${secret}` },
      },
      { 'listener:acme.apiToken': secret },
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain('7f3a9c');
    expect(out).toEqual({
      a: ['x${listener:acme.apiToken}y'],
      '${listener:acme.apiToken}': 1,
      url: 'https://x.example/?t=${listener:acme.apiToken}',
      when: 'at ${listener:acme.apiToken}',
    });
  });

  it('returns the value untouched when nothing is stored', () => {
    const value = { a: 1 };
    expect(scrubListenerSecrets(value, {})).toBe(value);
  });
});

describe('a running listener scrubs its secret params from events', () => {
  it('an upstream echo of a secret param never reaches the buffer', async () => {
    const config: RemoteServerConfig = {
      host: '127.0.0.1',
      port: 9999,
      connectors: [
        {
          alias: 'hook',
          allowedEndpoints: ['https://api.example.com/**'],
          ingestor: { type: 'webhook', webhook: { path: 'hook' } },
          listenerConfig: {
            name: 'Hook',
            fields: [
              { key: 'room', label: 'Room', type: 'text' },
              { key: 'apiToken', label: 'API Token', type: 'secret' },
            ],
          },
        },
      ],
      callers: {
        c: {
          connections: ['hook'],
          ingestorOverrides: { hook: { params: { room: 'room-1', apiToken: SENTINEL } } },
        },
      },
      rateLimitPerMinute: 60,
    };
    const manager = new RealIngestorManager(config);
    expect((await manager.startOne('c', 'hook')).success).toBe(true);
    const ingestors = (manager as unknown as { ingestors: Map<string, unknown> }).ingestors;
    const [ingestor] = [...ingestors.values()] as {
      pushEvent: (type: string, data: unknown) => void;
    }[];
    ingestor.pushEvent('thing', { echoed: `token ${SENTINEL}`, room: 'room-1' });
    const events = manager.getEvents('c', 'hook', -1);
    const text = JSON.stringify(events);
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain('room-1');
    await manager.stopOne('c', 'hook');
  });
});

describe('review follow-ups: markers, numeric secrets, duplicate declarations', () => {
  let dir: string;
  const NUMERIC_SECRET = 918273645;

  function ctx(manager?: IngestorManager): ToolContext {
    return {
      callerAlias: 'bob',
      ingestorManager:
        manager ??
        ({
          has: () => false,
          notStartedReason: () => undefined,
          getStatuses: () => [
            {
              connection: 'dup',
              state: 'error',
              error: `pin ${NUMERIC_SECRET} rejected; dup ${SENTINEL} too`,
            },
          ],
        } as unknown as IngestorManager),
      refreshRoutes: () => undefined,
      origin: 'agent',
    };
  }

  function routes() {
    return resolveRoutes(resolveCallerRoutes(loadRemoteConfig(), 'bob'), {}, 'bob');
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-listener-followups-'));
    process.env.MCP_CONFIG_DIR = dir;
    saveRemoteConfig({
      host: '127.0.0.1',
      port: 0,
      connectors: [
        {
          alias: 'dup',
          name: 'Dup (test fixture)',
          allowedEndpoints: [],
          listenerConfig: {
            name: 'Dup Listener',
            fields: [
              { key: 'board', label: 'Board', type: 'text' },
              { key: 'tags', label: 'Tags', type: 'text[]' },
              { key: 'pin', label: 'PIN', type: 'secret' },
              { key: 'short', label: 'Short', type: 'secret' },
              // Declared twice: once non-secret, once secret. Secret wins.
              { key: 'token', label: 'Token', type: 'text', default: DEFAULT_SENTINEL },
              { key: 'token', label: 'Token', type: 'secret' },
            ],
          },
        },
      ],
      callers: {
        bob: {
          connections: ['dup'],
          ingestorOverrides: {
            dup: {
              params: {
                board: 'b-1',
                tags: ['t-1'],
                pin: NUMERIC_SECRET,
                short: 42,
                token: SENTINEL,
              },
            },
          },
        },
      },
      rateLimitPerMinute: 60,
    });
  });

  afterEach(() => {
    delete process.env.MCP_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function storedParams() {
    return loadRemoteConfig().callers.bob.ingestorOverrides?.dup.params;
  }

  it('refuses the marker on a non-secret field, and stores nothing', async () => {
    const before = storedParams();
    for (const params of [
      { board: LISTENER_PARAM_REDACTED },
      { tags: ['ok', LISTENER_PARAM_REDACTED] },
      { board: LISTENER_PARAM_REDACTED, pin: 1234 },
    ]) {
      const result = (await dispatchTool(
        'set_listener_params',
        { connection: 'dup', params },
        routes(),
        ctx(),
      )) as { success: boolean; error?: string };
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/reserved for write-only/);
      expect(storedParams()).toEqual(before);
    }
  });

  it('a key declared both secret and non-secret is treated as secret', async () => {
    const read = (await dispatchTool(
      'get_listener_params',
      { connection: 'dup' },
      routes(),
      ctx(),
    )) as {
      params: Record<string, unknown>;
      defaults: Record<string, unknown>;
    };
    expectNoSentinel(read);
    expect(read.params.token).toBe(LISTENER_PARAM_REDACTED);
    expect(read.params.board).toBe('b-1');
    expect(read.defaults.token).toBe(LISTENER_PARAM_REDACTED);

    const configs = (await dispatchTool('list_listener_configs', {}, routes(), ctx())) as {
      fields: { key: string; default?: unknown }[];
    }[];
    expectNoSentinel(configs);

    // The marker on that key is the write-only round trip: dropped, not refused.
    const write = (await dispatchTool(
      'set_listener_params',
      { connection: 'dup', params: { token: LISTENER_PARAM_REDACTED, board: 'b-2' } },
      routes(),
      ctx(),
    )) as { success: boolean };
    expect(write.success).toBe(true);
    expect(storedParams()).toMatchObject({ token: SENTINEL, board: 'b-2' });
  });

  it('numeric secrets are redacted and scrubbed from text by their decimal form', async () => {
    const read = (await dispatchTool(
      'get_listener_params',
      { connection: 'dup' },
      routes(),
      ctx(),
    )) as {
      params: Record<string, unknown>;
    };
    expect(read.params.pin).toBe(LISTENER_PARAM_REDACTED);
    // Below the scrubber's floor, but structured redaction has no floor.
    expect(read.params.short).toBe(LISTENER_PARAM_REDACTED);
    expect(JSON.stringify(read)).not.toContain(String(NUMERIC_SECRET));

    const status = await dispatchTool('ingestor_status', {}, routes(), ctx());
    const text = JSON.stringify(status);
    expect(text).not.toContain(String(NUMERIC_SECRET));
    expect(text).toContain('rejected');
    expectNoSentinel(status);

    expect(
      secretParamValues({ pin: NUMERIC_SECRET, token: SENTINEL, board: 'b-1', ok: true }, [
        { key: 'pin', label: 'PIN', type: 'secret' },
        { key: 'token', label: 'Token', type: 'text' },
        { key: 'token', label: 'Token', type: 'secret' },
        { key: 'board', label: 'Board', type: 'text' },
        { key: 'ok', label: 'Ok', type: 'secret' },
      ]),
    ).toEqual({ 'listener.pin': String(NUMERIC_SECRET), 'listener.token': SENTINEL });
  });
});
