/**
 * A listener is only ever constructed from what the config says at that
 * moment. Every way to start one has a slow step before it (an earlier
 * listener starting, its own predecessor stopping); here the operator edits
 * the config during that step, and what the listener was then constructed
 * with is checked.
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
const REF3 = 'op://Vault/item/three';

/** Runs once, in the next start or stop of the listener it names (`connection` or `connection/instance`). */
let slow: { on: 'start' | 'stop'; of: string; run: () => Promise<void> } | undefined;
let made: { of: string; secrets: Record<string, string>; fake: Fake }[] = [];

class Fake extends BaseIngestor {
  readonly of = this.connectionAlias + (this.instanceId ? `/${this.instanceId}` : '');
  brokenStop = false;
  private async step(on: 'start' | 'stop'): Promise<void> {
    if (slow?.on !== on || slow.of !== this.of) return;
    const { run } = slow;
    slow = undefined;
    // As a real one: nothing else runs before start() or stop() has returned.
    await Promise.resolve();
    await run();
  }
  async start(): Promise<void> {
    await this.step('start');
    this.state = 'connected';
  }
  async stop(): Promise<void> {
    if (this.brokenStop) throw new Error('cannot stop');
    await this.step('stop');
    this.state = 'stopped';
  }
  fail(): void {
    this.state = 'error';
  }
}
registerIngestorFactory('websocket:fresh-fake', (alias, _cfg, secrets, size, instanceId) => {
  const fake = new Fake(alias, 'websocket', secrets, size, instanceId);
  made.push({ of: fake.of, secrets, fake });
  return fake;
});

let dir: string;
let manager: IngestorManager;
let values: Record<string, string>;
let logged: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-fresh-'));
  vi.stubEnv('MCP_CONFIG_DIR', dir);
  vi.stubEnv('ALICE_T', undefined);
  made = [];
  logged = [];
  slow = undefined;
  values = { [REF]: 'value-1', [REF2]: 'value-2', [REF3]: 'value-3' };
  setReferenceLookup((ref) => (ref in values ? { value: values[ref], previous: [] } : undefined));
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
  }
});
afterEach(async () => {
  for (const m of made) m.fake.brokenStop = false;
  await manager.stopAll();
  setReferenceLookup(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const configFile = () => path.join(dir, 'remote.config.json');
const edit = (change: (config: RemoteServerConfig) => void) => {
  const config = structuredClone(loadRemoteConfig());
  change(config);
  saveRemoteConfig(config);
};

/** Where alice's secret T is configured: her `env` map, or `.env`. */
type Where = 'env map' | '.env';
let where: Where;
const setT = (value: string | undefined) => {
  if (where === '.env') {
    vi.stubEnv('ALICE_T', value);
    return;
  }
  edit((c) => {
    c.callers.alice.env = value === undefined ? {} : { T: value };
  });
};

/** alice has `first` and `target`, both with T; `target` perhaps as instances `one` and `two`. */
function setUp(t: string, instances = false) {
  const connector = (alias: string) => ({
    alias,
    secrets: { T: '${T}' },
    allowedEndpoints: [],
    ingestor: {
      type: 'websocket' as const,
      websocket: { gatewayUrl: 'wss://x.invalid', protocol: 'fresh-fake' },
    },
  });
  saveRemoteConfig({
    host: '127.0.0.1',
    port: 1,
    rateLimitPerMinute: 60,
    connectors: [connector('first'), connector('target')] as RemoteServerConfig['connectors'],
    callers: {
      alice: {
        connections: instances ? ['target'] : ['first', 'target'],
        ...(instances && { listenerInstances: { target: { one: {}, two: {} } } }),
      },
    },
  });
  setT(t);
  manager = new IngestorManager(loadRemoteConfig(), loadRemoteConfig);
}

const running = () => [
  ...(manager as unknown as { ingestors: Map<string, Fake> }).ingestors.values(),
];
const secretsOf = (fake: Fake) => made.find((m) => m.fake === fake)!.secrets;

interface StartPath {
  instances?: boolean;
  /** Which listener's what is slow, and which is constructed after it. */
  slow: ['start' | 'stop', string];
  target?: string;
  /** The change lands when the target has been constructed, and is starting. */
  during?: boolean;
  /** Not for a plain secret: nothing would start. */
  referenceOnly?: boolean;
  before?: () => Promise<unknown>;
  act: () => Promise<unknown>;
}
const operator = { operator: true };
const bootAll = () => manager.startAll();
const targetFake = () => made.find((m) => m.of === 'target')!.fake;
const PATHS: Record<string, StartPath> = {
  boot: { slow: ['start', 'first'], act: bootAll },
  'boot, several instances': { instances: true, slow: ['start', 'target/one'], act: bootAll },
  'a late value': {
    referenceOnly: true,
    slow: ['start', 'first'],
    before: async () => {
      values = {};
      await manager.startAll();
      values = { [REF]: 'value-1', [REF2]: 'value-2', [REF3]: 'value-3' };
    },
    act: () => manager.secretsChanged(new Set([REF])),
  },
  'a rotation': {
    referenceOnly: true,
    slow: ['start', 'first'],
    before: async () => {
      await manager.startAll();
      values[REF] = 'value-2';
    },
    act: () => manager.secretsChanged(new Set([REF])),
  },
  'a rotation, its own stop': {
    referenceOnly: true,
    slow: ['stop', 'target'],
    before: async () => {
      await manager.startAll();
      values[REF] = 'value-2';
    },
    act: () => manager.secretsChanged(new Set([REF])),
  },
  'an admin edit': {
    referenceOnly: true,
    slow: ['start', 'first'],
    before: async () => {
      await manager.startAll();
      setT(REF2);
    },
    act: () => manager.secretsEdited('alice'),
  },
  'an agent start, being started': {
    slow: ['start', 'target'],
    during: true,
    referenceOnly: true,
    act: () => manager.startOne('alice', 'target'),
  },
  'an agent start of several': {
    instances: true,
    slow: ['start', 'target/one'],
    act: () => manager.startOne('alice', 'target'),
  },
  'an operator start of several': {
    instances: true,
    slow: ['start', 'target/one'],
    act: () => manager.startOne('alice', 'target', undefined, operator),
  },
  'an agent restart': {
    slow: ['stop', 'target'],
    before: bootAll,
    act: () => manager.restartOne('alice', 'target'),
  },
  'an operator restart': {
    slow: ['stop', 'target'],
    before: bootAll,
    act: () => manager.restartOne('alice', 'target', undefined, operator),
  },
  'a restart of several': {
    instances: true,
    slow: ['stop', 'target/one'],
    before: bootAll,
    act: () => manager.restartOne('alice', 'target', undefined, operator),
  },
  'replacing a failed one': {
    slow: ['stop', 'target'],
    before: async () => {
      await manager.startAll();
      targetFake().fail();
    },
    act: () => manager.startOne('alice', 'target'),
  },
  'the operator replacing a failed one': {
    slow: ['stop', 'target'],
    before: async () => {
      await manager.startAll();
      targetFake().fail();
    },
    act: () => manager.startOne('alice', 'target', undefined, operator),
  },
};

const CHANGES = {
  'deletes the secret': () => setT(undefined),
  'changes the secret': (reference: boolean) => setT(reference ? REF3 : 'value-3'),
  'deletes the caller': () => {
    edit((c) => {
      Reflect.deleteProperty(c.callers, 'alice');
    });
  },
  'removes the connection': () => {
    edit((c) => {
      c.callers.alice.connections = ['first'];
    });
  },
  'disables the listener': () => {
    edit((c) => {
      const { alice } = c.callers;
      if (alice.listenerInstances) {
        alice.listenerInstances.target.one.disabled = true;
        alice.listenerInstances.target.two.disabled = true;
      } else alice.ingestorOverrides = { target: { disabled: true } };
    });
  },
};

describe.each([
  ['a reference in the env map', 'env map', REF],
  ['a reference in .env', '.env', REF],
  ['a plain secret in the env map', 'env map', 'value-1'],
  ['a plain secret in .env', '.env', 'value-1'],
] as const)('%s', (_name, place, first) => {
  const reference = first === REF;
  const rows = Object.entries(PATHS)
    .filter(([, p]) => reference || !p.referenceOnly)
    .flatMap(([name]) => Object.keys(CHANGES).map((change) => [name, change] as const));

  it.each(rows)('%s: the operator %s meanwhile', async (name, change) => {
    const p = PATHS[name];
    where = place;
    setUp(first, p.instances);
    await p.before?.();
    let editing: Promise<void> | undefined;
    let earlier = 0;
    slow = {
      on: p.slow[0],
      of: p.slow[1],
      run: async () => {
        earlier = made.length;
        CHANGES[change as keyof typeof CHANGES](reference);
        // What the dashboard does after an edit of secrets or callers.
        if (/secret|caller/.test(change)) editing = manager.secretsEdited('alice');
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    };
    await p.act();
    expect(slow).toBeUndefined();
    await editing;

    const later = made.slice(earlier).filter((m) => m.of.startsWith('target'));
    const live = running().filter((f) => f.of.startsWith('target'));
    const OLD = /value-[12]/;
    if (change === 'changes the secret') {
      expect(later.length).toBeGreaterThan(0);
      for (const m of later) expect(m.secrets).toEqual({ T: 'value-3' });
      if (reference) for (const f of live) expect(secretsOf(f)).toEqual({ T: 'value-3' });
      expect(live.length).toBeGreaterThan(0);
    } else if (change === 'deletes the secret') {
      for (const m of later) expect(m.secrets).toEqual({});
      if (reference) for (const f of live) expect(JSON.stringify(secretsOf(f))).not.toMatch(OLD);
    } else {
      // Not constructed at all any more.
      expect(later).toEqual([]);
      if (reference && change === 'deletes the caller') expect(live).toEqual([]);
    }
  });
});

describe('a config that cannot be read at that moment', () => {
  const broken = '{ "callers": config-canary';

  it.each(Object.entries(PATHS).filter(([, p]) => !p.during))(
    '%s: starts nothing from what was read before, and can be started later',
    async (_name, p) => {
      where = '.env';
      setUp(REF, p.instances);
      await p.before?.();
      const good = fs.readFileSync(configFile());
      let earlier = 0;
      slow = {
        on: p.slow[0],
        of: p.slow[1],
        run: () => {
          earlier = made.length;
          fs.writeFileSync(configFile(), broken);
          return Promise.resolve();
        },
      };
      // Boot also reads it for trigger rules, at the end.
      await p.act().catch(() => undefined);
      expect(made.slice(earlier).filter((m) => m.of.startsWith('target'))).toEqual([]);
      expect(running().filter((f) => f.of === (p.instances ? 'target/two' : 'target'))).toEqual([]);
      expect(logged.join('\n')).toMatch(/Not starting alice:target.*not valid JSON \(line/);
      expect(logged.join('\n')).not.toContain('canary');
      // The status says why, without naming the file.
      expect(JSON.stringify(manager.getStatuses('alice'))).toContain(
        "can't read its configuration",
      );
      expect(JSON.stringify(manager.getStatuses('alice'))).not.toContain('.json');

      // The next new value or edit starts it.
      fs.writeFileSync(configFile(), good);
      await manager.secretsEdited('alice');
      const target = running().filter((f) => f.of.startsWith('target'));
      expect(target).toHaveLength(p.instances ? 2 : 1);
      for (const f of target) expect(secretsOf(f).T).toBe(values[loadT()]);
      const instance = p.instances ? 'two' : '_default';
      expect(manager.notStartedReason('alice', 'target', instance)).toBeUndefined();

      // It isn't waiting any more: another reference's value doesn't start it.
      for (const f of target) f.fail();
      const count = made.length;
      await manager.secretsChanged(new Set(['op://Vault/other/value']));
      expect(made).toHaveLength(count);
    },
  );
  const loadT = () => process.env.ALICE_T!;

  it('a restart by hand is refused before anything is stopped', async () => {
    where = '.env';
    setUp(REF);
    await manager.startAll();
    const before = running();
    fs.writeFileSync(configFile(), broken);
    await expect(manager.restartOne('alice', 'target')).rejects.toThrow('not valid JSON');
    expect(running()).toEqual(before);
  });
});

describe('the operator', () => {
  beforeEach(() => {
    where = '.env';
    setUp(REF);
    edit((c) => {
      c.callers.alice.ingestorOverrides = { target: { disabled: true } };
    });
  });

  it('may start a disabled listener, which a rotation then restarts', async () => {
    await manager.startAll();
    expect(running().map((f) => f.of)).toEqual(['first']);
    await manager.startOne('alice', 'target', undefined, operator);
    values[REF] = 'value-2';
    await manager.secretsChanged(new Set([REF]));
    expect(running().map((f) => [f.of, secretsOf(f).T])).toEqual([
      ['first', 'value-2'],
      ['target', 'value-2'],
    ]);
    await manager.restartOne('alice', 'target', undefined, operator);
    expect(running()).toHaveLength(2);
  });
});

it('an edit still reaches a listener that could not be stopped before', async () => {
  where = '.env';
  setUp(REF);
  await manager.startAll();
  targetFake().brokenStop = true;
  expect(await manager.stopOne('alice', 'target')).toMatchObject({ success: false });
  targetFake().brokenStop = false;
  setT(undefined);
  await manager.secretsEdited('alice');
  expect(running()).toEqual([]);
});
