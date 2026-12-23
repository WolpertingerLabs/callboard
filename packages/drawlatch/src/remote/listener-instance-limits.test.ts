/**
 * Listener instance ceilings, typed param limits and event budgets
 * (ingestors/listener-limits.ts). Every refusal leaves remote.config.json
 * byte-for-byte as it was.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  getRemoteConfigPath,
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  saveRemoteConfig,
  type CallerConfig,
  type ListenerLimitsConfig,
  type RemoteServerConfig,
  type Route,
} from '../shared/config.js';
import { BaseIngestor } from './ingestors/base-ingestor.js';
import { IngestorManager } from './ingestors/manager.js';
import {
  DEFAULT_LISTENER_LIMITS,
  resolveListenerLimits,
  resetListenerLimitWarnings,
} from './ingestors/listener-limits.js';
import { registerIngestorFactory } from './ingestors/registry.js';
import { dispatchTool, type ToolContext } from './tool-dispatch.js';

class LimitFake extends BaseIngestor {
  start(): Promise<void> {
    this.state = 'connected';
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.state = 'stopped';
    return Promise.resolve();
  }
  emitEvent(type: string, data: unknown): void {
    this.pushEvent(type, data);
  }
}

const listener = (alias: string): Route => ({
  alias,
  allowedEndpoints: [],
  ingestor: {
    type: 'websocket',
    websocket: { gatewayUrl: `wss://${alias}.invalid`, protocol: 'limits-fake' },
  },
  listenerConfig: {
    name: alias,
    supportsMultiInstance: true,
    fields: [
      { key: 'board', label: 'Board', type: 'text', instanceKey: true },
      { key: 'ids', label: 'IDs', type: 'text[]' },
      {
        key: 'events',
        label: 'Events',
        type: 'multiselect',
        options: [
          { value: 'push', label: 'Push' },
          { value: 'issue', label: 'Issue' },
        ],
      },
      { key: 'intervalMs', label: 'Interval', type: 'number', min: 1000, max: 3_600_000 },
      { key: 'verbose', label: 'Verbose', type: 'boolean' },
      { key: 'code', label: 'Code', type: 'text', pattern: '^[a-z]+$' },
    ],
  },
});

let dir: string;
let prevConfigDir: string | undefined;

beforeAll(() => {
  prevConfigDir = process.env.MCP_CONFIG_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-instance-limits-'));
  process.env.MCP_CONFIG_DIR = dir;
  registerIngestorFactory(
    'websocket:limits-fake',
    (alias, _c, secrets, size, id) => new LimitFake(alias, 'websocket', secrets, size, id),
  );
});

afterAll(() => {
  if (prevConfigDir === undefined) delete process.env.MCP_CONFIG_DIR;
  else process.env.MCP_CONFIG_DIR = prevConfigDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => resetListenerLimitWarnings());

const managers: IngestorManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stopAll();
});

type Callers = Record<string, Omit<CallerConfig, 'connections'>>;

/** Save a config (callers on connections `a` and `b`) and a manager reading it. */
function setup(callers: Callers, listenerLimits?: Partial<ListenerLimitsConfig>) {
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 60,
    connectors: [listener('a'), listener('b')],
    callers: Object.fromEntries(
      Object.entries(callers).map(([alias, c]) => [alias, { connections: ['a', 'b'], ...c }]),
    ),
    ...(listenerLimits && { listenerLimits }),
  };
  saveRemoteConfig(config);
  const manager = new IngestorManager(config, loadRemoteConfig);
  managers.push(manager);
  const call = (
    origin: 'agent' | 'admin',
    tool: string,
    input: Record<string, unknown>,
    caller = 'c',
  ) => {
    const fresh = loadRemoteConfig();
    const routes = resolveRoutes(resolveCallerRoutes(fresh, caller), {}, caller);
    const ctx: ToolContext = {
      callerAlias: caller,
      origin,
      ingestorManager: manager,
      refreshRoutes: () => undefined,
    };
    return dispatchTool(tool, input, routes, ctx) as Promise<{
      success: boolean;
      error?: string;
      warning?: string;
    }>;
  };
  const create = (
    origin: 'agent' | 'admin',
    connection: string,
    instance_id: string,
    params: Record<string, unknown> = { board: instance_id },
    caller = 'c',
  ) =>
    call(
      origin,
      'set_listener_params',
      { connection, instance_id, params, create_instance: true },
      caller,
    );
  const instances = (connection: string, caller = 'c') =>
    Object.keys(loadRemoteConfig().callers[caller].listenerInstances?.[connection] ?? {});
  const file = () => fs.readFileSync(getRemoteConfigPath(), 'utf-8');
  return { manager, call, create, instances, file };
}

/** `n` instances named `<prefix>0..`, as a listenerInstances map entry. */
const many = (prefix: string, n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, {}]));

describe('instance ceilings', () => {
  it('refuses an agent past the per-connection ceiling, and writes nothing', async () => {
    const { create, instances, file } = setup({ c: {} }, { maxInstancesPerConnection: 2 });
    expect((await create('agent', 'a', 'one')).success).toBe(true);
    expect((await create('agent', 'a', 'two')).success).toBe(true);
    const before = file();
    const result = await create('agent', 'a', 'three');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Instance limit reached: connection "a"/);
    expect(file()).toBe(before);
    expect(instances('a')).toEqual(['one', 'two']);
    // Another connection still has room.
    expect((await create('agent', 'b', 'three')).success).toBe(true);
  });

  it('refuses an agent past the per-caller ceiling across connections', async () => {
    const { create, instances, file } = setup(
      { c: { listenerInstances: { a: many('x', 2) } } },
      { maxInstancesPerCaller: 3 },
    );
    expect((await create('agent', 'b', 'one')).success).toBe(true);
    const before = file();
    const result = await create('agent', 'b', 'two');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/this caller already has 3/);
    expect(file()).toBe(before);
    expect(instances('b')).toEqual(['one']);
  });

  it('counts every caller against the global ceiling, for the operator too', async () => {
    const { create, instances, file } = setup(
      { c: {}, d: { listenerInstances: { a: many('d', 3) } } },
      { maxInstancesGlobal: 3 },
    );
    const before = file();
    for (const origin of ['agent', 'admin'] as const) {
      const result = await create(origin, 'a', 'mine');
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/global limit is 3/);
    }
    expect(file()).toBe(before);
    expect(instances('a')).toEqual([]);
  });

  it('lets the operator exceed the per-connection and per-caller ceilings', async () => {
    const { create, instances } = setup(
      { c: { listenerInstances: { a: many('x', 2) } } },
      { maxInstancesPerConnection: 2, maxInstancesPerCaller: 2 },
    );
    expect((await create('agent', 'a', 'more')).success).toBe(false);
    expect((await create('admin', 'a', 'more')).success).toBe(true);
    expect(instances('a')).toEqual(['x0', 'x1', 'more']);
  });

  it('applies defaults when listenerLimits is absent, and ignores invalid settings', () => {
    expect(resolveListenerLimits({})).toEqual(DEFAULT_LISTENER_LIMITS);
    expect(
      resolveListenerLimits({
        listenerLimits: { maxInstancesGlobal: -1, maxInstancesPerCaller: 7 },
      }),
    ).toMatchObject({
      maxInstancesGlobal: DEFAULT_LISTENER_LIMITS.maxInstancesGlobal,
      maxInstancesPerCaller: 7,
    });
  });

  it('refuses an over-long new instance ID', async () => {
    const { create, instances } = setup({ c: {} });
    const result = await create('agent', 'a', 'x'.repeat(65));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/instance_id is 65 characters/);
    expect(instances('a')).toEqual([]);
  });

  it('positive control: creation within every limit works and the instance starts', async () => {
    const { create, call, manager, instances } = setup({ c: {} });
    const result = await create('agent', 'a', 'board-1', {
      board: 'b1',
      ids: ['1', '2'],
      events: ['push'],
      intervalMs: 60_000,
      verbose: true,
      code: 'abc',
    });
    expect(result).toMatchObject({ success: true });
    expect(instances('a')).toEqual(['board-1']);
    await expect(
      call('agent', 'control_listener', {
        connection: 'a',
        action: 'start',
        instance_id: 'board-1',
      }),
    ).resolves.toMatchObject({ success: true });
    expect(manager.has('c', 'a', 'board-1')).toBe(true);
  });
});

describe('typed param limits', () => {
  // Refused rather than clamped: a clamp would store and report a value the
  // caller didn't ask for.
  it.each([1, 999, 4_999])('refuses an intervalMs of %d (below the minimum)', async (ms) => {
    const { create, instances, file } = setup({ c: {} });
    const before = file();
    const result = await create('agent', 'a', 'fast', { board: 'b', intervalMs: ms });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/intervalMs: .* below the minimum 5000/);
    expect(file()).toBe(before);
    expect(instances('a')).toEqual([]);
  });

  it('honours an operator-raised minPollIntervalMs', async () => {
    const { create } = setup({ c: {} }, { minPollIntervalMs: 60_000 });
    expect((await create('agent', 'a', 'x', { intervalMs: 30_000 })).error).toMatch(
      /below the minimum 60000/,
    );
    expect((await create('agent', 'a', 'x', { intervalMs: 60_000 })).success).toBe(true);
  });

  it.each([
    ['a long string', { board: 'x'.repeat(1025) }, /board: is 1025 characters/],
    ['a long list', { ids: Array.from({ length: 101 }, String) }, /ids: has 101 entries/],
    ['a long list entry', { ids: ['ok', 'y'.repeat(2000)] }, /ids: entry 1 is 2000 characters/],
    ['a non-string', { board: { nested: true } }, /board: must be a string/],
    ['a list of non-strings', { ids: [1, 2] }, /ids: entry 0 must be a string/],
    ['an unknown option', { events: ['push', 'delete'] }, /events: unknown option/],
    ['a number as string', { intervalMs: '60000' }, /intervalMs: must be a number/],
    ['an above-max number', { intervalMs: 1e12 }, /above the maximum/],
    ['a non-boolean', { verbose: 'yes' }, /verbose: must be true or false/],
    ['a pattern mismatch', { code: 'ABC' }, /code: does not match/],
  ])('refuses %s, on create and on edit, for the operator too', async (_label, params, error) => {
    const { create, call, instances, file } = setup({
      c: { listenerInstances: { a: { old: {} } } },
    });
    const before = file();
    for (const origin of ['agent', 'admin'] as const) {
      const created = await create(origin, 'a', 'new', params);
      expect(created.success).toBe(false);
      expect(created.error).toMatch(error);
      const edited = await call(origin, 'set_listener_params', {
        connection: 'a',
        instance_id: 'old',
        params,
      });
      expect(edited.success).toBe(false);
    }
    expect(file()).toBe(before);
    expect(instances('a')).toEqual(['old']);
  });

  it('refuses params whose merged size exceeds maxParamsBytes', async () => {
    const { call, file } = setup(
      { c: { listenerInstances: { a: { old: { params: { board: 'x'.repeat(900) } } } } } },
      { maxParamsBytes: 1500 },
    );
    const before = file();
    const result = await call('agent', 'set_listener_params', {
      connection: 'a',
      instance_id: 'old',
      params: { code: 'y'.repeat(900) },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/the limit is 1500/);
    expect(file()).toBe(before);
  });

  it('still accepts clearing a value (null or empty)', async () => {
    const { call } = setup({
      c: { listenerInstances: { a: { old: { params: { board: 'x' } } } } },
    });
    const result = await call('agent', 'set_listener_params', {
      connection: 'a',
      instance_id: 'old',
      params: { board: '', intervalMs: null },
    });
    expect(result.success).toBe(true);
  });
});

describe('the global cap when running instances', () => {
  it('boot starts only up to the cap from an over-cap config', async () => {
    const { manager, call } = setup(
      {
        c: { listenerInstances: { a: many('x', 3) } },
        d: { listenerInstances: { b: many('y', 3) } },
      },
      { maxInstancesGlobal: 4 },
    );
    await manager.startAll();
    // Default (single-instance) listeners, c:b and d:a here, don't count.
    // The two over the cap are listed too, as stopped.
    const named = manager.getAllStatuses().filter((st) => st.instanceId !== undefined);
    expect(named.filter((st) => st.state !== 'stopped')).toHaveLength(4);
    expect(named.filter((st) => st.error?.includes('global limit'))).toHaveLength(2);
    // Callers start in config order: all of c's, then d's first.
    const runs = (caller: string, conn: string, id: string) => manager.has(caller, conn, id);
    expect(['x0', 'x1', 'x2'].every((id) => runs('c', 'a', id))).toBe(true);
    expect([runs('d', 'b', 'y0'), runs('d', 'b', 'y1'), runs('d', 'b', 'y2')]).toEqual([
      true,
      false,
      false,
    ]);
    // A further start, agent or operator, is refused while 4 run.
    for (const origin of ['agent', 'admin'] as const) {
      const result = await call(
        origin,
        'control_listener',
        { connection: 'b', action: 'start', instance_id: 'y1' },
        'd',
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/global limit is 4/);
    }
    expect(runs('d', 'b', 'y1')).toBe(false);
    // The reason is on the instance listing.
    const listed = (await call('agent', 'list_listener_instances', { connection: 'b' }, 'd')) as {
      instances?: { instanceId: string; notStarted?: string }[];
    };
    expect(listed.instances?.find((i) => i.instanceId === 'y2')?.notStarted).toMatch(
      /global limit is 4/,
    );
    expect(listed.instances?.find((i) => i.instanceId === 'y0')?.notStarted).toBeUndefined();
    // Restarting a running one is not a new one.
    await expect(manager.restartOne('c', 'a', 'x0')).resolves.toMatchObject({ success: true });
    // Stopping one frees a slot.
    await manager.stopOne('c', 'a', 'x2');
    await expect(manager.startOne('d', 'b', 'y1')).resolves.toMatchObject({ success: true });
  });

  it('concurrent starts cannot overshoot the cap', async () => {
    const { manager } = setup(
      { c: { listenerInstances: { a: many('x', 5) } } },
      { maxInstancesGlobal: 2 },
    );
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => manager.startOne('c', 'a', `x${i}`)),
    );
    expect((results as { success: boolean }[]).filter((r) => r.success)).toHaveLength(2);
    expect(manager.getAllStatuses().filter((st) => st.state !== 'stopped')).toHaveLength(2);
  });
});

describe('delete_listener_instance on what the operator disabled', () => {
  it('refuses an agent deleting an instance on a disabled connection; the operator may', async () => {
    const { call, instances } = setup({
      c: { ingestorOverrides: { a: { disabled: true } }, listenerInstances: { a: { ops: {} } } },
    });
    const del = { connection: 'a', instance_id: 'ops' };
    const refused = await call('agent', 'delete_listener_instance', del);
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/disabled by the operator/);
    expect(instances('a')).toEqual(['ops']);
    expect((await call('admin', 'delete_listener_instance', del)).success).toBe(true);
    expect(instances('a')).toEqual([]);
  });

  it('refuses an agent deleting a disabled instance', async () => {
    const { call, instances } = setup({
      c: { listenerInstances: { a: { ops: { disabled: true }, mine: {} } } },
    });
    const refused = await call('agent', 'delete_listener_instance', {
      connection: 'a',
      instance_id: 'ops',
    });
    expect(refused.error).toMatch(/instance "ops" is disabled/);
    // Positive control: an enabled instance is the agent's to delete.
    expect(
      (await call('agent', 'delete_listener_instance', { connection: 'a', instance_id: 'mine' }))
        .success,
    ).toBe(true);
    expect(instances('a')).toEqual(['ops']);
  });
});

describe('per-instance event budgets', () => {
  const fake = () => new LimitFake('conn', 'websocket', {}, 100, 'i');
  const roomy = { maxEventsPerMinute: 1e6, maxEventBytes: 1e6, maxBufferBytes: 1e6 };

  it('has no budget until one is set', () => {
    const f = fake();
    for (let i = 0; i < 50; i++) f.emitEvent('e', { i });
    expect(f.getEvents()).toHaveLength(50);
  });

  it('drops events over the per-minute rate', () => {
    const f = fake();
    f.setBudget({ ...roomy, maxEventsPerMinute: 3 });
    for (let i = 0; i < 10; i++) f.emitEvent('e', { i });
    expect(f.getEvents().map((e) => (e.data as { i: number }).i)).toEqual([0, 1, 2]);
  });

  it('replaces an oversized payload with a stub', () => {
    const f = fake();
    f.setBudget({ ...roomy, maxEventBytes: 100 });
    f.emitEvent('big', { blob: 'z'.repeat(500) });
    f.emitEvent('small', { ok: true });
    const [big, small] = f.getEvents();
    expect(big.data).toMatchObject({ _drawlatch: { bytes: 511, limit: 100 } });
    expect(small.data).toEqual({ ok: true });
  });

  it('evicts the oldest events to keep the buffer under its byte budget', () => {
    const f = fake();
    // Each payload is {"s":"<90 chars>"} = 98 bytes; three fit in 300.
    f.setBudget({ ...roomy, maxBufferBytes: 300 });
    for (let i = 0; i < 6; i++) f.emitEvent('e', { s: String(i).repeat(90) });
    const kept = f.getEvents().map((e) => (e.data as { s: string }).s[0]);
    expect(kept).toEqual(['3', '4', '5']);
    expect(f.getStatus().bufferedEvents).toBe(3);
  });

  it('keeps byte accounting right across ring-buffer evictions', () => {
    const f = new LimitFake('conn', 'websocket', {}, 2, 'i');
    f.setBudget({ ...roomy, maxBufferBytes: 300 });
    for (let i = 0; i < 10; i++) f.emitEvent('e', { s: String(i).repeat(90) });
    // Capacity 2 evicts first; the byte budget (3 events) never has to.
    expect(f.getEvents().map((e) => (e.data as { s: string }).s[0])).toEqual(['8', '9']);
  });

  it('treats 0 like any invalid setting: the default, with a warning', () => {
    expect(
      resolveListenerLimits({
        listenerLimits: { maxEventsPerMinute: 0, maxInstancesGlobal: 0, maxEventPoolBytes: 0 },
      }),
    ).toMatchObject({
      maxEventsPerMinute: DEFAULT_LISTENER_LIMITS.maxEventsPerMinute,
      maxInstancesGlobal: DEFAULT_LISTENER_LIMITS.maxInstancesGlobal,
      maxEventPoolBytes: DEFAULT_LISTENER_LIMITS.maxEventPoolBytes,
    });
  });

  it('the manager gives started instances the configured budget', async () => {
    const { manager } = setup(
      { c: { listenerInstances: { a: { x: {} } } } },
      { maxEventsPerMinute: 2 },
    );
    await manager.startOne('c', 'a', 'x');
    const ingestor = running(manager, 'c:a:x');
    for (let i = 0; i < 5; i++) ingestor.emitEvent('e', { i });
    expect(ingestor.getEvents()).toHaveLength(2);
  });

  it('keeps the rate window across a restart', async () => {
    const { manager } = setup(
      { c: { listenerInstances: { a: { x: {} } } } },
      { maxEventsPerMinute: 2 },
    );
    await manager.startOne('c', 'a', 'x');
    running(manager, 'c:a:x').emitEvent('e', { i: 0 });
    running(manager, 'c:a:x').emitEvent('e', { i: 1 });
    await manager.restartOne('c', 'a', 'x');
    const after = running(manager, 'c:a:x');
    after.emitEvent('e', { i: 2 });
    expect(after.getEvents()).toHaveLength(0);
  });
});

/** The running ingestor for a key (test access to the manager's map). */
function running(manager: IngestorManager, key: string): LimitFake {
  const ingestor = (manager as unknown as { ingestors: Map<string, LimitFake> }).ingestors.get(key);
  if (!ingestor) throw new Error(`${key} is not running`);
  return ingestor;
}

/** Every running ingestor, with its caller. */
function allRunning(manager: IngestorManager): [string, LimitFake][] {
  return [...(manager as unknown as { ingestors: Map<string, LimitFake> }).ingestors.entries()];
}

/** Serialized bytes of every event actually buffered, optionally for one caller. */
function bufferedBytes(manager: IngestorManager, caller?: string): number {
  let total = 0;
  for (const [key, ingestor] of allRunning(manager)) {
    if (caller !== undefined && !key.startsWith(`${caller}:`)) continue;
    for (const e of ingestor.getEvents()) total += Buffer.byteLength(JSON.stringify(e.data));
  }
  return total;
}

describe('the daemon-wide event byte pool', () => {
  // Small budgets so a handful of events reach them. A payload here is
  // {"s":"<n chars>"}, n + 8 bytes.
  const limits = {
    maxEventPoolBytes: 10_000,
    maxCallerEventBytes: 4_000,
    maxBufferBytes: 2_000,
    maxEventBytes: 1_000,
  };
  const payload = (n: number, tag = 'x') => ({ s: tag.repeat(n) });

  it('one delivery to many identical instances counts every copy, within pool and shares', async () => {
    const { manager } = setup(
      {
        c: { listenerInstances: { a: many('x', 10) } },
        d: { listenerInstances: { a: many('y', 10) } },
        e: { listenerInstances: { a: many('z', 10) } },
      },
      limits,
    );
    await manager.startAll();
    const instances = allRunning(manager).filter(([key]) => !key.endsWith(':_default'));
    expect(instances).toHaveLength(30);
    for (let round = 0; round < 8; round++) {
      // The same large webhook, delivered to every matching instance.
      for (const [, ingestor] of instances) ingestor.emitEvent('push', payload(892));
      expect(manager.eventBytes()).toBeLessThanOrEqual(limits.maxEventPoolBytes);
      for (const caller of ['c', 'd', 'e']) {
        expect(manager.eventBytes(caller)).toBeLessThanOrEqual(limits.maxCallerEventBytes);
        // The accounting matches what is really buffered.
        expect(manager.eventBytes(caller)).toBe(bufferedBytes(manager, caller));
      }
    }
    expect(manager.eventBytes()).toBe(bufferedBytes(manager));
    // Each caller's latest deliveries are what's kept.
    for (const [, ingestor] of instances.slice(0, 1)) {
      expect(ingestor.getEvents().length).toBeLessThanOrEqual(2);
    }
  });

  it("an over-share caller loses its own oldest events, not other callers'", async () => {
    const { manager } = setup(
      {
        hog: { listenerInstances: { a: many('h', 5) } },
        quiet: { listenerInstances: { a: { q: {} } } },
      },
      limits,
    );
    await manager.startAll();
    const quiet = running(manager, 'quiet:a:q');
    quiet.emitEvent('e', payload(100, 'q'));
    for (let i = 0; i < 50; i++) {
      for (let h = 0; h < 5; h++) running(manager, `hog:a:h${h}`).emitEvent('e', payload(900));
    }
    expect(manager.eventBytes('hog')).toBeLessThanOrEqual(limits.maxCallerEventBytes);
    expect(quiet.getEvents()).toHaveLength(1);
  });

  it("keeps the operator's default listener events when agents fill the pool (positive control)", async () => {
    // Three agent callers at their share would hold 12 000 bytes: the
    // pool (10 000) binds before their shares do.
    const { manager } = setup(
      {
        ops: {},
        a1: { listenerInstances: { a: many('p', 5) } },
        a2: { listenerInstances: { a: many('q', 5) } },
        a3: { listenerInstances: { a: many('r', 5) } },
      },
      limits,
    );
    await manager.startAll();
    const ops = running(manager, 'ops:b:_default');
    // The operator's listener receives a normal flow, interleaved with the
    // agents' floods, before and after the pool is full.
    for (let i = 0; i < 40; i++) {
      if (i % 4 === 0) ops.emitEvent('msg', { n: i });
      for (const caller of ['a1', 'a2', 'a3']) {
        const prefix = { a1: 'p', a2: 'q', a3: 'r' }[caller];
        running(manager, `${caller}:a:${prefix}${i % 5}`).emitEvent('e', payload(900));
      }
      expect(manager.eventBytes()).toBeLessThanOrEqual(limits.maxEventPoolBytes);
    }
    expect(ops.getEvents().map((e) => (e.data as { n: number }).n)).toEqual([
      0, 4, 8, 12, 16, 20, 24, 28, 32, 36,
    ]);
    // And the agents still keep their most recent events.
    for (const caller of ['a1', 'a2', 'a3']) expect(manager.eventBytes(caller)).toBeGreaterThan(0);
  });

  it('gives the bytes back when an instance stops', async () => {
    const { manager } = setup({ c: { listenerInstances: { a: { x: {} } } } }, limits);
    await manager.startOne('c', 'a', 'x');
    running(manager, 'c:a:x').emitEvent('e', payload(500));
    expect(manager.eventBytes('c')).toBe(508);
    await manager.stopOne('c', 'a', 'x');
    expect(manager.eventBytes()).toBe(0);
  });

  it('stubs a payload larger than the caller share', async () => {
    const { manager } = setup(
      { c: { listenerInstances: { a: { x: {} } } } },
      { ...limits, maxCallerEventBytes: 500, maxEventBytes: 1_000 },
    );
    await manager.startOne('c', 'a', 'x');
    running(manager, 'c:a:x').emitEvent('e', payload(800));
    expect(running(manager, 'c:a:x').getEvents()[0].data).toMatchObject({
      _drawlatch: { limit: 500 },
    });
    expect(manager.eventBytes('c')).toBeLessThanOrEqual(500);
  });
});

describe('the reserved instance ID "_default"', () => {
  it.each(['agent', 'admin'] as const)('is refused at create (%s)', async (origin) => {
    const { create, instances } = setup({ c: {} });
    const result = await create(origin, 'a', '_default');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/reserved/);
    expect(instances('a')).toEqual([]);
  });

  it('is not started from a hand-edited config, nor by control_listener', async () => {
    const { manager, call } = setup({ c: { listenerInstances: { a: { _default: {}, ok: {} } } } });
    await manager.startAll();
    expect(manager.has('c', 'a', 'ok')).toBe(true);
    expect(manager.getAllStatuses().filter((st) => st.connection === 'a')).toHaveLength(1);
    const result = await call('admin', 'control_listener', {
      connection: 'a',
      action: 'start',
      instance_id: '_default',
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/reserved/);
  });
});
