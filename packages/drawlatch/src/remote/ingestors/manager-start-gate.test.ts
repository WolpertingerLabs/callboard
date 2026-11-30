/**
 * Who may start which listener. An agent (control_listener over the encrypted
 * channel) may start or restart only an instance the operator's config
 * defines and hasn't disabled; the operator (the dashboard, origin "admin")
 * may also start a disabled or unlisted one. Two starts of one instance make
 * one consumer.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

import type { CallerConfig, RemoteServerConfig, Route } from '../../shared/config.js';
import { dispatchTool, type ToolContext } from '../tool-dispatch.js';
import { BaseIngestor } from './base-ingestor.js';
import { listenerDisabled, resetListenerDisabledWarnings } from './listener-disabled.js';
import { IngestorManager } from './manager.js';
import { registerIngestorFactory } from './registry.js';

/** Every fake listener created, in order. */
const created: GateFake[] = [];

/** Start takes a tick and leaves the state "stopped" until it finishes, as a
 *  webhook listener does while it registers upstream. */
class GateFake extends BaseIngestor {
  stops = 0;
  async start(): Promise<void> {
    await new Promise((r) => setTimeout(r, 5));
    this.state = 'connected';
  }
  stop(): Promise<void> {
    this.stops++;
    this.state = 'stopped';
    return Promise.resolve();
  }
  get instance(): string | undefined {
    return this.instanceId;
  }
}

const listener = (alias: string): Route => ({
  alias,
  allowedEndpoints: [],
  ingestor: {
    type: 'websocket',
    websocket: { gatewayUrl: `wss://${alias}.invalid`, protocol: 'start-gate-fake' },
  },
});

beforeAll(() => {
  registerIngestorFactory('websocket:start-gate-fake', (alias, _cfg, secrets, size, instanceId) => {
    const fake = new GateFake(alias, 'websocket', secrets, size, instanceId);
    created.push(fake);
    return fake;
  });
});

beforeEach(() => {
  created.length = 0;
});

/** A manager reading `config` live, as the daemon re-reads it from disk. */
function setup(caller: Omit<CallerConfig, 'connections'>) {
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 60,
    connectors: [listener('multi'), listener('single')],
    callers: { c: { connections: ['multi', 'single'], ...caller } },
  };
  const manager = new IngestorManager(config, () => config);
  const ctx = (origin: 'agent' | 'admin'): ToolContext => ({
    callerAlias: 'c',
    origin,
    ingestorManager: manager,
    refreshRoutes: () => undefined,
  });
  const control = (
    origin: 'agent' | 'admin',
    action: 'start' | 'stop' | 'restart',
    connection: string,
    instance_id?: string,
  ) =>
    dispatchTool(
      'control_listener',
      { connection, action, ...(instance_id !== undefined && { instance_id }) },
      [],
      ctx(origin),
    ) as Promise<{ success: boolean; error?: string; state?: string }>;
  return { config, manager, control };
}

const twoInstances = () => ({
  listenerInstances: { multi: { on: {}, off: { disabled: true } } },
});

describe('agent start of a disabled instance', () => {
  it('is refused, says the operator must enable it, and starts nothing', async () => {
    const { manager, control } = setup(twoInstances());
    const result = await control('agent', 'start', 'multi', 'off');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled by the operator/);
    expect(result.error).toMatch(/operator must enable it/);
    expect(created).toHaveLength(0);
    expect(manager.has('c', 'multi', 'off')).toBe(false);
  });

  it('is refused for a disabled default (single-instance) listener', async () => {
    const { manager, control } = setup({ ingestorOverrides: { single: { disabled: true } } });
    const result = await control('agent', 'start', 'single');
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/disabled by the operator/);
    expect(created).toHaveLength(0);
    expect(manager.has('c', 'single')).toBe(false);
  });

  it('restart is refused too, before anything is stopped', async () => {
    const { manager, control, config } = setup(twoInstances());
    // Running from before the operator disabled it (a hand edit, no reload).
    await manager.startOne('c', 'multi', 'on');
    config.callers.c.listenerInstances!.multi.on.disabled = true;
    const result = await control('agent', 'restart', 'multi', 'on');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled by the operator/);
    expect(created).toHaveLength(1);
    expect(created[0].stops).toBe(0);
    // Stopping is always allowed.
    await expect(control('agent', 'stop', 'multi', 'on')).resolves.toMatchObject({
      success: true,
    });
  });

  it('a param-change restart (restartOne without options) never starts it', async () => {
    const { manager } = setup(twoInstances());
    const result = await manager.restartOne('c', 'multi', 'off');
    expect(result).toMatchObject({ success: false });
    expect(created).toHaveLength(0);
  });

  it('a bulk start skips it and starts the enabled ones', async () => {
    const { manager, control } = setup(twoInstances());
    const result = await control('agent', 'start', 'multi');
    expect(Array.isArray(result)).toBe(true);
    expect(created.map((f) => f.instance)).toEqual(['on']);
    expect(manager.has('c', 'multi', 'off')).toBe(false);
  });
});

describe('agent start of an unconfigured instance', () => {
  it('is refused for an ID the config does not define', async () => {
    const { manager, control } = setup(twoInstances());
    const result = await control('agent', 'start', 'multi', 'adhoc');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not configured/);
    expect(created).toHaveLength(0);
    expect(manager.has('c', 'multi', 'adhoc')).toBe(false);
  });

  it('is refused for an instance ID on a connection with no instances', async () => {
    const { control } = setup({});
    const result = await control('agent', 'start', 'single', 'extra');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not configured/);
    expect(created).toHaveLength(0);
  });

  it('restart is refused too', async () => {
    const { control } = setup(twoInstances());
    const result = await control('agent', 'restart', 'multi', 'adhoc');
    expect(result.success).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('is refused by the manager by default (no options)', async () => {
    const { manager } = setup(twoInstances());
    await expect(manager.startOne('c', 'multi', 'adhoc')).resolves.toMatchObject({
      success: false,
    });
    expect(created).toHaveLength(0);
  });
});

describe('double start', () => {
  it('two concurrent starts of one instance create one consumer', async () => {
    const { manager, control } = setup(twoInstances());
    const [a, b] = await Promise.all([
      control('agent', 'start', 'multi', 'on'),
      control('agent', 'start', 'multi', 'on'),
    ]);
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(created).toHaveLength(1);
    expect(manager.getStatuses('c')).toHaveLength(1);
  });

  it('two concurrent starts of the default listener create one consumer', async () => {
    const { control } = setup({});
    await Promise.all([control('agent', 'start', 'single'), control('agent', 'start', 'single')]);
    expect(created).toHaveLength(1);
  });

  it('a start of a running instance is a no-op', async () => {
    const { control } = setup(twoInstances());
    await control('agent', 'start', 'multi', 'on');
    const again = await control('agent', 'start', 'multi', 'on');
    expect(again).toMatchObject({ success: true, state: 'connected' });
    expect(created).toHaveLength(1);
  });

  it('replacing a failed instance stops the old one first', async () => {
    const { manager, control } = setup(twoInstances());
    await control('agent', 'start', 'multi', 'on');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- force the failed state
    (created[0] as any).state = 'error';
    await control('agent', 'start', 'multi', 'on');
    expect(created).toHaveLength(2);
    expect(created[0].stops).toBe(1);
    expect(manager.getStatuses('c')).toHaveLength(1);
  });
});

describe('operator enable, then agent start (positive control)', () => {
  it('starts once the operator clears disabled', async () => {
    const { manager, control, config } = setup(twoInstances());
    expect((await control('agent', 'start', 'multi', 'off')).success).toBe(false);
    delete config.callers.c.listenerInstances!.multi.off.disabled;
    const result = await control('agent', 'start', 'multi', 'off');
    expect(result).toMatchObject({ success: true, state: 'connected' });
    expect(manager.has('c', 'multi', 'off')).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('a configured, enabled default listener starts and restarts', async () => {
    const { control } = setup({});
    await expect(control('agent', 'start', 'single')).resolves.toMatchObject({ success: true });
    await expect(control('agent', 'restart', 'single')).resolves.toMatchObject({ success: true });
    expect(created).toHaveLength(2);
    expect(created[0].stops).toBe(1);
  });
});

describe('admin (dashboard) paths', () => {
  it('may start a disabled instance', async () => {
    const { manager, control } = setup(twoInstances());
    await expect(control('admin', 'start', 'multi', 'off')).resolves.toMatchObject({
      success: true,
    });
    expect(manager.has('c', 'multi', 'off')).toBe(true);
  });

  it('may start and restart an unlisted instance', async () => {
    const { manager, control } = setup(twoInstances());
    await expect(control('admin', 'start', 'multi', 'adhoc')).resolves.toMatchObject({
      success: true,
    });
    await expect(control('admin', 'restart', 'multi', 'adhoc')).resolves.toMatchObject({
      success: true,
    });
    expect(manager.has('c', 'multi', 'adhoc')).toBe(true);
  });

  it('starts, stops and restarts configured listeners as before', async () => {
    const { control } = setup(twoInstances());
    await expect(control('admin', 'start', 'multi', 'on')).resolves.toMatchObject({
      success: true,
    });
    await expect(control('admin', 'restart', 'multi')).resolves.toBeInstanceOf(Array);
    await expect(control('admin', 'stop', 'multi', 'on')).resolves.toMatchObject({
      success: true,
    });
  });
});

describe('a connection-level disable covers every instance', () => {
  const disabledConnection = () => ({
    ingestorOverrides: { multi: { disabled: true } },
    listenerInstances: { multi: { on: {}, other: {} } },
  });

  it('an agent start of a named instance is refused, and nothing starts', async () => {
    const { manager, control } = setup(disabledConnection());
    const result = await control('agent', 'start', 'multi', 'on');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled by the operator/);
    expect(result.error).toMatch(/any instance of it/);
    expect(created).toHaveLength(0);
    expect(manager.has('c', 'multi')).toBe(false);
  });

  it('an agent start of all instances is refused', async () => {
    const { control } = setup(disabledConnection());
    const result = await control('agent', 'start', 'multi');
    expect(result).toMatchObject({ success: false });
    expect(created).toHaveLength(0);
  });

  it('an agent restart (one or all) is refused', async () => {
    const { control } = setup(disabledConnection());
    expect((await control('agent', 'restart', 'multi', 'on')).success).toBe(false);
    expect((await control('agent', 'restart', 'multi')).success).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('boot starts none of its instances, and still starts other connections', async () => {
    const { manager } = setup(disabledConnection());
    await manager.startAll();
    expect(created.map((f) => f.instance)).toEqual([undefined]);
    expect(manager.has('c', 'single')).toBe(true);
    expect(manager.has('c', 'multi')).toBe(false);
    await manager.stopAll();
  });

  it('the operator can still start an instance from the dashboard', async () => {
    const { manager, control } = setup(disabledConnection());
    await expect(control('admin', 'start', 'multi', 'on')).resolves.toMatchObject({
      success: true,
    });
    expect(manager.has('c', 'multi', 'on')).toBe(true);
  });

  it('once the operator enables the connection, agent starts and boot work (positive control)', async () => {
    const { manager, control, config } = setup(disabledConnection());
    config.callers.c.ingestorOverrides = { multi: {} };
    await expect(control('agent', 'start', 'multi', 'on')).resolves.toMatchObject({
      success: true,
    });
    await manager.stopAll();
    created.length = 0;
    await manager.startAll();
    expect(created.map((f) => f.instance).sort()).toEqual(['on', 'other', undefined].sort());
    await manager.stopAll();
  });
});

describe('a stop or restart while a start is in progress', () => {
  it('a stop mid-start wins: the start reports failure and nothing is left running', async () => {
    const { manager, control } = setup(twoInstances());
    const starting = control('agent', 'start', 'multi', 'on');
    // The fake's start takes a tick; stop while it's pending.
    await new Promise((r) => setImmediate(r));
    await expect(control('agent', 'stop', 'multi', 'on')).resolves.toMatchObject({
      success: true,
    });
    const result = await starting;
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/stopped while it was starting/);
    expect(manager.has('c', 'multi', 'on')).toBe(false);
    expect(created).toHaveLength(1);
    expect(created[0].getStatus().state).toBe('stopped');
  });

  it('a start after a stop mid-start does not join the cancelled attempt', async () => {
    const { manager, control } = setup(twoInstances());
    const first = control('agent', 'start', 'multi', 'on');
    await new Promise((r) => setImmediate(r));
    await control('agent', 'stop', 'multi', 'on');
    const second = await control('agent', 'start', 'multi', 'on');
    await first;
    expect(second).toMatchObject({ success: true, state: 'connected' });
    expect(manager.has('c', 'multi', 'on')).toBe(true);
    // Exactly one running, and it's the tracked one.
    const running = created.filter((f) => f.getStatus().state === 'connected');
    expect(running).toHaveLength(1);
    expect(manager.getStatuses('c')).toHaveLength(1);
  });

  it('a restart mid-start ends with exactly one tracked, running consumer', async () => {
    const { manager, control } = setup(twoInstances());
    const first = control('agent', 'start', 'multi', 'on');
    await new Promise((r) => setImmediate(r));
    const restarted = await control('agent', 'restart', 'multi', 'on');
    await first;
    expect(restarted).toMatchObject({ success: true, state: 'connected' });
    expect(created.filter((f) => f.getStatus().state === 'connected')).toHaveLength(1);
    expect(manager.getStatuses('c')).toEqual([
      expect.objectContaining({ instanceId: 'on', state: 'connected' }),
    ]);
  });

  it('stopAll mid-start leaves nothing running', async () => {
    const { manager, control } = setup(twoInstances());
    const starting = control('agent', 'start', 'multi', 'on');
    await new Promise((r) => setImmediate(r));
    await manager.stopAll();
    await starting;
    expect(manager.getStatuses('c')).toHaveLength(0);
    expect(created.every((f) => f.getStatus().state === 'stopped')).toBe(true);
  });
});

describe('a non-boolean "disabled" (hand-edited config) fails closed', () => {
  let warn: ReturnType<typeof vi.spyOn<Console, 'warn'>>;
  beforeEach(() => {
    resetListenerDisabledWarnings();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });
  const warnings = (): string[] => warn.mock.calls.map((c: unknown[]) => String(c[0]));

  it.each([
    ['"true"', 'true'],
    ['1', 1],
    ['null', null],
    ['"false"', 'false'],
    ['{}', {}],
  ])(
    'connection-level %s: agents and boot treat the connection as disabled',
    async (_name, value) => {
      const { manager, control } = setup({
        ingestorOverrides: { multi: { disabled: value as never } },
        listenerInstances: { multi: { on: {} } },
      });
      const result = await control('agent', 'start', 'multi', 'on');
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/disabled by the operator/);
      await manager.startAll();
      expect(manager.has('c', 'multi')).toBe(false);
      expect(manager.has('c', 'single')).toBe(true);
      await manager.stopAll();
    },
  );

  it('instance-level "true", 0 or "" disables that instance', async () => {
    const { manager, control } = setup({
      listenerInstances: {
        multi: {
          s: { disabled: 'true' as never },
          z: { disabled: 0 as never },
          e: { disabled: '' as never },
          on: { disabled: false },
        },
      },
    });
    for (const id of ['s', 'z', 'e']) {
      expect((await control('agent', 'start', 'multi', id)).success).toBe(false);
    }
    await manager.startAll();
    expect(created.map((f) => f.instance)).toContain('on');
    expect(manager.has('c', 'multi', 's')).toBe(false);
    expect(manager.has('c', 'multi', 'z')).toBe(false);
    expect(manager.has('c', 'multi', 'e')).toBe(false);
    await manager.stopAll();
  });

  it('warns once per place, naming the connection, and not for booleans', async () => {
    const { manager, control } = setup({
      ingestorOverrides: { multi: { disabled: 'yes' as never }, single: { disabled: true } },
    });
    await control('agent', 'start', 'multi');
    await control('agent', 'start', 'multi');
    await manager.startAll();
    const about = warnings().filter((w) => w.includes('non-boolean'));
    expect(about).toHaveLength(1);
    expect(about[0]).toContain('c:multi');
    // The value itself isn't logged, only its type.
    expect(about[0]).not.toContain('yes');
    expect(warnings().some((w) => w.includes('c:single'))).toBe(false);
    await manager.stopAll();
  });

  it('only absent and false leave it enabled (positive control)', () => {
    expect(listenerDisabled(undefined, 'x')).toBe(false);
    expect(listenerDisabled(false, 'x')).toBe(false);
    expect(listenerDisabled(true, 'x')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});
