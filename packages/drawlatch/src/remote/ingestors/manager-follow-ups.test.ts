/**
 * What the manager does when the config changes, breaks or loses something
 * around its listeners' secrets: overrides, waiting listeners, retries.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadRemoteConfig,
  saveRemoteConfig,
  type RemoteServerConfig,
} from '../../shared/config.js';
import { setReferenceLookup } from '../../shared/op-reference.js';
import { BaseIngestor } from './base-ingestor.js';
import { IngestorManager, OVERRIDE_CHECK_MS } from './manager.js';
import { registerIngestorFactory } from './registry.js';

const REF = 'op://Vault/item/one';
const REF2 = 'op://Vault/item/two';
const RETRY_MS = 30_000;

let made: { of: string; secrets: Record<string, string>; fake: Fake }[] = [];
/** Runs once, while the named listener starts. */
let whileStarting: { of: string; run: () => Promise<void> } | undefined;
let whileStopping: { of: string; run: () => Promise<void> } | undefined;
/** Connections whose listener can't be constructed. */
let broken: Set<string>;

class Fake extends BaseIngestor {
  readonly of = this.connectionAlias + (this.instanceId ? `/${this.instanceId}` : '');
  async start(): Promise<void> {
    await Promise.resolve();
    if (whileStarting?.of === this.of) {
      const { run } = whileStarting;
      whileStarting = undefined;
      await run();
    }
    this.state = 'connected';
  }
  async stop(): Promise<void> {
    await Promise.resolve();
    if (whileStopping?.of === this.of) {
      const { run } = whileStopping;
      whileStopping = undefined;
      await run();
    }
    this.state = 'stopped';
  }
}
registerIngestorFactory('websocket:follow-fake', (alias, _cfg, secrets, size, instanceId) => {
  if (broken.has(alias)) throw new Error('factory-canary');
  const fake = new Fake(alias, 'websocket', secrets, size, instanceId);
  made.push({ of: fake.of, secrets, fake });
  return fake;
});

let dir: string;
let manager: IngestorManager;
let values: Record<string, string>;
let logged: string[];

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-follow-'));
  vi.stubEnv('MCP_CONFIG_DIR', dir);
  made = [];
  logged = [];
  broken = new Set();
  whileStarting = whileStopping = undefined;
  values = { [REF]: 'value-1', [REF2]: 'other-1' };
  setReferenceLookup((ref) => (ref in values ? { value: values[ref], previous: [] } : undefined));
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
  }
});
afterEach(async () => {
  await manager.stopAll();
  setReferenceLookup(undefined);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const configFile = () => path.join(dir, 'remote.config.json');
function setUp(change: (config: RemoteServerConfig) => void = () => undefined) {
  const connector = (alias: string) => ({
    alias,
    secrets: { T: '${T}' },
    allowedEndpoints: [],
    ingestor: {
      type: 'websocket' as const,
      websocket: { gatewayUrl: 'wss://x.invalid', protocol: 'follow-fake' },
    },
  });
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 1,
    rateLimitPerMinute: 60,
    connectors: ['a', 'b', 'c'].map(connector),
    callers: { alice: { connections: ['a', 'b', 'c'], env: { T: REF } } },
  };
  change(config);
  saveRemoteConfig(config);
  manager = new IngestorManager(loadRemoteConfig(), loadRemoteConfig);
}
const edit = (change: (config: RemoteServerConfig) => void) => {
  const config = structuredClone(loadRemoteConfig());
  change(config);
  saveRemoteConfig(config);
};
const running = () =>
  [...(manager as unknown as { ingestors: Map<string, Fake> }).ingestors.values()].map((f) => f.of);
const live = (of: string) => made.filter((m) => m.of === of).at(-1)!;
const operator = { operator: true };
const rotate = async (value: string) => {
  values[REF] = value;
  await manager.secretsChanged(new Set([REF]));
};
const disable = (disabled: boolean) =>
  edit((c) => {
    c.callers.alice.ingestorOverrides = { a: { disabled } };
  });

describe("the operator's override of a disabled listener", () => {
  it('ends when the connection is enabled again, even if nothing restarts it then', async () => {
    setUp();
    disable(true);
    await manager.startOne('alice', 'a', undefined, operator);
    await rotate('value-2');
    expect(live('a').secrets.T).toBe('value-2');

    disable(false);
    await manager.secretsChanged(new Set([REF2]));
    disable(true);
    await rotate('value-3');
    expect(running()).toEqual([]);
  });

  it('ends when it is enabled, even if nothing else happens before it is disabled', async () => {
    setUp();
    disable(true);
    await manager.startOne('alice', 'a', undefined, operator);
    // Still in force for as long as the listener stays disabled.
    await vi.advanceTimersByTimeAsync(3 * OVERRIDE_CHECK_MS);
    await rotate('value-2');
    expect(live('a').secrets.T).toBe('value-2');
    await vi.advanceTimersByTimeAsync(3 * OVERRIDE_CHECK_MS);

    disable(false);
    await vi.advanceTimersByTimeAsync(OVERRIDE_CHECK_MS);
    disable(true);
    await rotate('value-3');
    expect(running()).toEqual([]);
    // Nothing is left to watch.
    await vi.advanceTimersByTimeAsync(OVERRIDE_CHECK_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is checked for without holding the process open', async () => {
    setUp();
    disable(true);
    vi.useRealTimers();
    await manager.startOne('alice', 'a', undefined, operator);
    const { overrideCheck } = manager as unknown as { overrideCheck?: NodeJS.Timeout };
    expect(overrideCheck?.hasRef()).toBe(false);
  });

  it('is not one when the listener was enabled as it started', async () => {
    setUp();
    disable(false);
    await manager.startOne('alice', 'a', undefined, operator);
    disable(true);
    await rotate('value-2');
    expect(running()).toEqual([]);
  });

  it('is not one either when it was enabled while it restarted', async () => {
    setUp();
    disable(true);
    await manager.startOne('alice', 'a', undefined, operator);
    whileStopping = {
      of: 'a',
      run: () => {
        disable(false);
        return Promise.resolve();
      },
    };
    await rotate('value-2');
    expect(running()).toEqual(['a']);
    disable(true);
    await rotate('value-3');
    expect(running()).toEqual([]);
  });

  it('lasts through a config that cannot be read', async () => {
    setUp();
    disable(true);
    await manager.startOne('alice', 'a', undefined, operator);
    const saved = fs.readFileSync(configFile());
    fs.writeFileSync(configFile(), '{');
    await vi.advanceTimersByTimeAsync(OVERRIDE_CHECK_MS);
    fs.writeFileSync(configFile(), saved);
    await rotate('value-2');
    expect(live('a').secrets.T).toBe('value-2');
    await manager.stopAll();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('of one kind of refusal is not one of another', async () => {
    setUp((c) => {
      c.callers.alice.listenerInstances = { a: { one: { disabled: true } } };
    });
    await manager.startOne('alice', 'a', 'one', operator);
    edit((c) => {
      c.callers.alice.listenerInstances!.a.one.disabled = false;
      c.callers.alice.ingestorOverrides = { a: { disabled: true } };
    });
    await rotate('value-2');
    expect(running()).toEqual([]);
  });

  it('covers only the listener that was forced, not instances added since', async () => {
    setUp();
    disable(true);
    await manager.startOne('alice', 'a', undefined, operator);
    edit((c) => {
      c.callers.alice.listenerInstances = { a: { one: {}, two: {} } };
    });
    await rotate('value-2');
    expect(made.map((m) => m.of)).toEqual(['a']);
  });

  it('does not cover an instance disabled on its own while an earlier one starts', async () => {
    setUp((c) => {
      c.callers.alice.listenerInstances = { a: { one: {}, two: {} } };
      c.callers.alice.ingestorOverrides = { a: { disabled: true } };
    });
    whileStarting = {
      of: 'a/one',
      run: () => {
        edit((c) => {
          c.callers.alice.ingestorOverrides = {};
          c.callers.alice.listenerInstances!.a.two.disabled = true;
        });
        return Promise.resolve();
      },
    };
    await manager.startOne('alice', 'a', undefined, operator);
    expect(running()).toEqual(['a/one']);
  });
});

it.each(['a value', 'the config'])(
  'a deleted caller leaves nothing waiting for %s',
  async (what) => {
    if (what === 'a value') values = {};
    setUp();
    const saved = fs.readFileSync(configFile(), 'utf8');
    if (what === 'the config') fs.writeFileSync(configFile(), '{');
    await manager.startAll();
    fs.writeFileSync(configFile(), saved);
    expect(manager.getStatuses('alice')).toHaveLength(3);
    edit((c) => {
      Reflect.deleteProperty(c.callers, 'alice');
    });
    await manager.secretsEdited('alice');
    expect(manager.getStatuses('alice')).toEqual([]);
    const { heldForSecrets } = manager as unknown as { heldForSecrets: Map<string, string[]> };
    expect(heldForSecrets.size).toBe(0);
  },
);

it('one listener that cannot be constructed does not stop the others at boot', async () => {
  broken.add('b');
  setUp();
  await manager.startAll();
  expect(running()).toEqual(['a', 'c']);
  const status = manager.getStatuses('alice').find((s) => s.connection === 'b');
  expect(status).toMatchObject({ state: 'stopped' });
  expect(status!.error).toContain('could not be created');
  expect(JSON.stringify(status)).not.toContain('factory-canary');
  expect(logged.join('\n')).toContain('factory-canary');
  // By hand, once whatever it was is fixed.
  broken.clear();
  expect(await manager.startOne('alice', 'b')).toMatchObject({ success: true });
});

describe('a config that cannot be read for a while', () => {
  const good = () => fs.readFileSync(configFile());

  it('does not lose a rotation that was being applied', async () => {
    setUp();
    await manager.startAll();
    const saved = good();
    whileStopping = {
      of: 'b',
      run: () => {
        fs.writeFileSync(configFile(), '{');
        return Promise.resolve();
      },
    };
    await rotate('value-2');
    expect(running()).not.toContain('b');
    await vi.advanceTimersByTimeAsync(3 * RETRY_MS);
    expect(running()).not.toContain('b');

    fs.writeFileSync(configFile(), saved);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(running().sort()).toEqual(['a', 'b', 'c']);
    for (const of of ['a', 'b', 'c']) expect(live(of).secrets.T).toBe('value-2');
  });

  it('does not start what someone stopped meanwhile, or anything after shutdown', async () => {
    setUp();
    const saved = good();
    fs.writeFileSync(configFile(), '{');
    await manager.startAll();
    await manager.stopOne('alice', 'a');
    fs.writeFileSync(configFile(), saved);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(running().sort()).toEqual(['b', 'c']);

    fs.writeFileSync(configFile(), '{');
    await manager.startAll();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await manager.stopAll();
    expect(vi.getTimerCount()).toBe(0);
    fs.writeFileSync(configFile(), saved);
    const count = made.length;
    await vi.advanceTimersByTimeAsync(5 * RETRY_MS);
    expect(made).toHaveLength(count);
  });

  it('sets up trigger rules at boot once it can be read', async () => {
    setUp((c) => {
      c.callers.alice.triggerRules = [
        { name: 'r', source: 'a', trigger: { triggerId: 't', promptTemplate: 'x' } },
      ] as unknown as RemoteServerConfig['callers'][string]['triggerRules'];
    });
    const saved = good();
    fs.writeFileSync(configFile(), '{');
    await manager.startAll();
    const { triggerEngines } = manager as unknown as { triggerEngines: Map<string, unknown> };
    expect(triggerEngines.size).toBe(0);
    fs.writeFileSync(configFile(), saved);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(triggerEngines.size).toBe(1);
    expect(running().sort()).toEqual(['a', 'b', 'c']);
  });

  it('stops listeners whose value is gone, and they wait', async () => {
    setUp((c) => {
      (c.connectors as { alias: string; secrets: Record<string, string> }[])[1].secrets = {
        T: 'plain',
      };
    });
    await manager.startAll();
    fs.writeFileSync(configFile(), '{');
    values = {};
    await manager.stopWithoutValue(new Set([REF]));
    expect(running()).toEqual(['b']);
    expect(manager.getStatuses('alice')).toHaveLength(3);
  });
});

describe('listeners whose secret is taken away', () => {
  /** What takes T from a and b, and gives c another value at the same time. */
  const setUpTwo = () =>
    setUp((c) => {
      (c.connectors as { alias: string; secrets: Record<string, string> }[])[2].secrets = {
        T: '${U}',
      };
      c.callers.alice.env!.U = REF2;
    });
  const ways: [string, () => Promise<void>][] = [
    [
      'the token is removed',
      () => {
        values = {};
        return manager.secretsChanged(new Set([REF, REF2]));
      },
    ],
    [
      'the token is removed, and the config cannot be read',
      () => {
        values = {};
        fs.writeFileSync(configFile(), '{');
        return manager.stopWithoutValue(new Set([REF, REF2]));
      },
    ],
    [
      'the secrets are deleted',
      () => {
        edit((c) => {
          c.callers.alice.env = {};
        });
        return manager.secretsEdited('alice');
      },
    ],
    [
      'the secrets now name a reference without a value',
      () => {
        edit((c) => {
          c.callers.alice.env = { T: 'op://Vault/item/new', U: 'op://Vault/item/new' };
        });
        return manager.secretsEdited('alice');
      },
    ],
  ];

  it.each(ways)('all stop at once, however slow the first is: %s', async (_how, take) => {
    setUpTwo();
    await manager.startAll();
    let finish!: () => void;
    whileStopping = { of: 'a', run: () => new Promise((resolve) => (finish = resolve)) };
    const done = take();
    await vi.advanceTimersByTimeAsync(10);
    const state = (of: string) => live(of).fake.getStatus().state;
    expect(['a', 'b', 'c'].map(state)).toEqual(['connected', 'stopped', 'stopped']);
    finish();
    await done;
    expect(running()).toEqual([]);
    expect(manager.getStatuses('alice').every((s) => s.error)).toBe(true);
  });

  it.each(ways)('one that cannot be stopped says so in its status: %s', async (_how, take) => {
    setUpTwo();
    await manager.startAll();
    const stop = vi.spyOn(live('a').fake, 'stop').mockRejectedValue(new Error('stop-canary'));
    await take();
    expect(running()).toEqual(['a']);
    for (const statuses of [manager.getStatuses('alice'), manager.getAllStatuses()]) {
      const mine = statuses.filter((s) => s.connection === 'a');
      expect(mine).toHaveLength(1);
      expect(mine[0].error).toMatch(/could not be stopped and may still be running/);
      expect(JSON.stringify(statuses)).not.toContain('stop-canary');
    }
    expect(logged.join('\n')).not.toContain('Stopped alice:a');
    // A later stop that works ends that.
    stop.mockRestore();
    await manager.stopOne('alice', 'a');
    expect(JSON.stringify(manager.getStatuses('alice'))).not.toContain('may still be running');
  });

  it.each(ways.slice(0, 2))('one that cannot be stopped does not wait: %s', async (_how, take) => {
    setUpTwo();
    await manager.startAll();
    vi.spyOn(live('a').fake, 'stop').mockRejectedValue(new Error('stop-canary'));
    const had = [values, fs.readFileSync(configFile(), 'utf8')] as const;
    await take();
    const { heldForSecrets } = manager as unknown as { heldForSecrets: Map<string, string[]> };
    expect([...heldForSecrets.keys()].sort()).toEqual(['alice:b:_default', 'alice:c:_default']);
    // So none starts beside it once the value is back.
    values = had[0];
    fs.writeFileSync(configFile(), had[1]);
    await manager.secretsChanged(new Set([REF, REF2]));
    expect(running().sort()).toEqual(['a', 'b', 'c']);
    expect(made.filter((m) => m.of === 'a')).toHaveLength(1);
  });

  it('start with a value that arrives while they stop, unless someone stopped them', async () => {
    setUpTwo();
    await manager.startAll();
    let finish!: () => void;
    whileStopping = { of: 'a', run: () => new Promise((resolve) => (finish = resolve)) };
    values = {};
    const removed = manager.secretsChanged(new Set([REF, REF2]));
    await vi.advanceTimersByTimeAsync(10);
    const stopped = manager.stopOne('alice', 'b');
    values = { [REF]: 'value-2', [REF2]: 'other-2' };
    const back = manager.secretsChanged(new Set([REF, REF2]));
    finish();
    await Promise.all([removed, stopped, back]);
    expect(running().sort()).toEqual(['a', 'c']);
    expect(live('a').secrets.T).toBe('value-2');

    whileStopping = { of: 'c', run: () => new Promise((resolve) => (finish = resolve)) };
    values = {};
    const again = manager.secretsChanged(new Set([REF2]));
    await vi.advanceTimersByTimeAsync(10);
    const byHand = manager.stopOne('alice', 'c');
    finish();
    await Promise.all([again, byHand]);
    await rotate('value-3');
    values = { [REF]: 'value-3', [REF2]: 'other-3' };
    await manager.secretsChanged(new Set([REF2]));
    expect(running()).toEqual(['a']);
  });

  it('are stopped before others are given a new value', async () => {
    setUpTwo();
    await manager.startAll();
    const order: string[] = [];
    vi.spyOn(live('b').fake, 'stop').mockImplementation(() => {
      order.push('b');
      return Promise.resolve();
    });
    vi.spyOn(live('c').fake, 'stop').mockImplementation(() => {
      order.push('c');
      return Promise.resolve();
    });
    values = { [REF2]: 'other-2' };
    await manager.secretsChanged(new Set([REF2, REF]));
    expect(order).toEqual(['b', 'c']);
    expect(running()).toEqual(['c']);
    expect(live('c').secrets.T).toBe('other-2');
  });

  it('start again with a value, but not once the secret was deleted meanwhile', async () => {
    setUpTwo();
    await manager.startAll();
    const saved = fs.readFileSync(configFile());
    values = {};
    fs.writeFileSync(configFile(), '{');
    await manager.stopWithoutValue(new Set([REF, REF2]));
    fs.writeFileSync(configFile(), saved);
    edit((c) => {
      c.callers.alice.env = { U: 'plain-now' };
    });
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(running()).toEqual(['c']);
    expect(live('c').secrets.T).toBe('plain-now');
  });
});

it('the view of every caller lists waiting listeners', async () => {
  values = {};
  setUp();
  await manager.startAll();
  expect(manager.getAllStatuses()).toEqual(
    ['a', 'b', 'c'].map((connection) =>
      expect.objectContaining({ callerAlias: 'alice', connection, state: 'stopped' }),
    ),
  );
});

describe('a secret deleted while instances start one after another', () => {
  const instances = (c: RemoteServerConfig) => {
    c.callers.alice.listenerInstances = { a: { one: {}, two: {} } };
  };
  const deleteT = (of: string) => ({
    of,
    run: async () => {
      edit((c) => {
        c.callers.alice.env = {};
      });
      await manager.secretsEdited('alice');
    },
  });

  it.each([
    ['boot', () => manager.startAll()],
    ['a start', () => manager.startOne('alice', 'a')],
  ])('%s: the later ones do not start, if it was a reference', async (_name, start) => {
    setUp(instances);
    whileStarting = deleteT('a/one');
    await start();
    expect(made.map((m) => m.of)).toEqual(['a/one']);
    expect(running()).toEqual([]);
  });

  it('a restart: none starts again', async () => {
    setUp(instances);
    await manager.startOne('alice', 'a');
    made = [];
    whileStopping = deleteT('a/one');
    await manager.restartOne('alice', 'a');
    expect(made).toEqual([]);
  });

  it('a plain secret: as before', async () => {
    setUp((c) => {
      instances(c);
      c.callers.alice.env = { T: 'plain' };
    });
    whileStarting = deleteT('a/one');
    await manager.startOne('alice', 'a');
    expect(made.map((m) => m.of)).toEqual(['a/one', 'a/two']);
  });
});
