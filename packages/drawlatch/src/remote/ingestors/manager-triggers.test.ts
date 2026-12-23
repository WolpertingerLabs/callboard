/**
 * Trigger rules follow a listener through its restarts: the rule engine
 * belongs to the caller, not to the ingestor object that existed at boot.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
  type MockInstance,
} from 'vitest';

import type { RemoteServerConfig } from '../../shared/config.js';
import { setReferenceLookup } from '../../shared/op-reference.js';
import { TriggerRuleEngine } from '../triggers/rule-engine.js';
import { BaseIngestor } from './base-ingestor.js';
import { IngestorManager } from './manager.js';
import { registerIngestorFactory } from './registry.js';

// The dispatch test stubs the global fetch; route the egress guard to it.
vi.mock('../egress-guard.js', async (importOriginal) =>
  (await import('../__fixtures__/stubbable-egress.js')).stubbable(await importOriginal()),
);

const created: Fake[] = [];

class Fake extends BaseIngestor {
  start(): Promise<void> {
    this.state = 'connected';
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.state = 'stopped';
    return Promise.resolve();
  }
  emitEvent(type: string): void {
    this.pushEvent(type, { n: 1 });
  }
}

const config: RemoteServerConfig = {
  host: '127.0.0.1',
  port: 0,
  rateLimitPerMinute: 60,
  connectors: [
    {
      alias: 'src',
      allowedEndpoints: [],
      ingestor: {
        type: 'websocket',
        websocket: { gatewayUrl: 'wss://src.invalid', protocol: 'trigger-fake' },
      },
    },
  ],
  callers: {
    alice: {
      connections: ['src'],
      env: { ANTHROPIC_API_KEY: 'trigger-key' },
      triggerRules: [
        { name: 'r', source: 'src', target: { type: 'claude-remote-trigger', triggerId: 't' } },
      ],
    },
  } as unknown as RemoteServerConfig['callers'],
};

beforeAll(() => {
  registerIngestorFactory('websocket:trigger-fake', (alias, _cfg, secrets, size, instanceId) => {
    const fake = new Fake(alias, 'websocket', secrets, size, instanceId);
    created.push(fake);
    return fake;
  });
});

let handled: string[];
let handleEvent: MockInstance;
beforeEach(() => {
  created.length = 0;
  handled = [];
  handleEvent = vi.spyOn(TriggerRuleEngine.prototype, 'handleEvent').mockImplementation((event) => {
    handled.push(event.eventType);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  setReferenceLookup(undefined);
});

describe('trigger rules', () => {
  it('see events from a listener started at boot, once each', async () => {
    const manager = new IngestorManager(config);
    await manager.startAll();
    created[0].emitEvent('before');
    expect(handled).toEqual(['before']);
    await manager.stopAll();
  });

  it('still see events after the listener is restarted', async () => {
    const manager = new IngestorManager(config);
    await manager.startAll();
    await manager.restartOne('alice', 'src', undefined, { operator: true });
    expect(created).toHaveLength(2);
    created[1].emitEvent('after');
    expect(handled).toEqual(['after']);
    await manager.stopAll();
  });

  it('use a rotated 1Password key, and scrub the earlier one from the log', async () => {
    handleEvent.mockRestore();
    const keys: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const key = (new Headers(init?.headers).get('authorization') ?? '').replace('Bearer ', '');
      keys.push(key);
      return Promise.resolve(new Response('bad key key-one key-two', { status: 401 }));
    });
    const logged: string[] = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
        logged.push(a.map(String).join(' '));
      });
    }
    let current = { value: 'key-one', previous: [] as string[] };
    setReferenceLookup(() => current);
    const cfg = structuredClone(config);
    cfg.callers.alice.env = { ANTHROPIC_API_KEY: 'op://v/i/key' };
    const manager = new IngestorManager(cfg);
    await manager.startAll();
    created[0].emitEvent('one');
    await vi.waitFor(() => expect(keys).toHaveLength(1));
    current = { value: 'key-two', previous: ['key-one'] };
    await manager.secretsChanged(new Set(['op://v/i/key']));
    created[0].emitEvent('two');
    await vi.waitFor(() => expect(keys).toHaveLength(2));
    const dispatches = () =>
      (manager as unknown as { triggerEngines: Map<string, TriggerRuleEngine> }).triggerEngines
        .get('alice')!
        .getDispatchLog();
    await vi.waitFor(() => expect(dispatches()).toHaveLength(2));
    expect(keys).toEqual(['key-one', 'key-two']);
    expect(JSON.stringify(dispatches().at(-1))).toContain('bad key');
    expect(JSON.stringify(dispatches().at(-1))).not.toMatch(/key-one|key-two/);
    expect(logged.join()).not.toMatch(/key-two/);
    await manager.stopAll();
  });
});
