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
import { IngestorManager } from './manager.js';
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
