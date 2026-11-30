/**
 * set_listener_params with create_instance, and the restart it does after a
 * param change. An agent can't create an instance on a connection whose
 * listener the operator disabled (that would undo the disable), nobody can
 * create one on a connection without multi-instance support, and a refused or
 * failed restart is reported as a warning rather than dropped.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  saveRemoteConfig,
  type CallerConfig,
  type RemoteServerConfig,
  type Route,
} from '../shared/config.js';
import { BaseIngestor } from './ingestors/base-ingestor.js';
import { IngestorManager } from './ingestors/manager.js';
import { registerIngestorFactory } from './ingestors/registry.js';
import { dispatchTool, type ToolContext } from './tool-dispatch.js';

/** Instance IDs whose start throws, set per test. */
const failing = new Set<string>();
const created: (string | undefined)[] = [];

class CreateFake extends BaseIngestor {
  start(): Promise<void> {
    if (this.instanceId && failing.has(this.instanceId)) {
      return Promise.reject(new Error(`cannot start ${this.instanceId}`));
    }
    this.state = 'connected';
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.state = 'stopped';
    return Promise.resolve();
  }
}

const listener = (alias: string, supportsMultiInstance: boolean): Route => ({
  alias,
  allowedEndpoints: [],
  ingestor: {
    type: 'websocket',
    websocket: { gatewayUrl: `wss://${alias}.invalid`, protocol: 'create-instance-fake' },
  },
  listenerConfig: {
    name: alias,
    supportsMultiInstance,
    fields: [{ key: 'board', label: 'Board', type: 'text', instanceKey: true }],
  },
});

let dir: string;
let prevConfigDir: string | undefined;

beforeAll(() => {
  prevConfigDir = process.env.MCP_CONFIG_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-create-instance-'));
  process.env.MCP_CONFIG_DIR = dir;
  registerIngestorFactory('websocket:create-instance-fake', (alias, _c, secrets, size, id) => {
    created.push(id);
    return new CreateFake(alias, 'websocket', secrets, size, id);
  });
});

afterAll(() => {
  if (prevConfigDir === undefined) delete process.env.MCP_CONFIG_DIR;
  else process.env.MCP_CONFIG_DIR = prevConfigDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  failing.clear();
  created.length = 0;
});

/** Save a config with one caller, and a manager reading it from disk. */
function setup(caller: Omit<CallerConfig, 'connections'>) {
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 60,
    connectors: [listener('multi', true), listener('single', false)],
    callers: { c: { connections: ['multi', 'single'], ...caller } },
  };
  saveRemoteConfig(config);
  const manager = new IngestorManager(config, loadRemoteConfig);
  const ctx = (origin: 'agent' | 'admin'): ToolContext => ({
    callerAlias: 'c',
    origin,
    ingestorManager: manager,
    refreshRoutes: () => undefined,
  });
  const call = (origin: 'agent' | 'admin', tool: string, input: Record<string, unknown>) => {
    const fresh = loadRemoteConfig();
    const routes = resolveRoutes(resolveCallerRoutes(fresh, 'c'), {}, 'c');
    return dispatchTool(tool, input, routes, ctx(origin)) as Promise<{
      success: boolean;
      error?: string;
      warning?: string;
    }>;
  };
  const create = (origin: 'agent' | 'admin', connection: string, instance_id: string) =>
    call(origin, 'set_listener_params', {
      connection,
      instance_id,
      params: { board: instance_id },
      create_instance: true,
    });
  const instances = (connection: string) =>
    Object.keys(loadRemoteConfig().callers.c.listenerInstances?.[connection] ?? {});
  return { manager, call, create, instances };
}

describe('create_instance on a connection whose listener the operator disabled', () => {
  const disabled = { ingestorOverrides: { multi: { disabled: true } } };

  it('is refused for an agent, and nothing is written or started', async () => {
    const { create, instances, call } = setup(disabled);
    const result = await create('agent', 'multi', 'sneaky');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled by the operator/);
    expect(instances('multi')).toEqual([]);
    // And there is nothing to start either.
    expect(
      (await call('agent', 'control_listener', { connection: 'multi', action: 'start' })).success,
    ).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('is refused even when other instances already exist', async () => {
    const { create, instances } = setup({
      ...disabled,
      listenerInstances: { multi: { old: {} } },
    });
    expect((await create('agent', 'multi', 'new')).success).toBe(false);
    expect(instances('multi')).toEqual(['old']);
  });

  it('editing an existing instance is still allowed (params only, nothing starts)', async () => {
    const { call, instances } = setup({ ...disabled, listenerInstances: { multi: { old: {} } } });
    const result = await call('agent', 'set_listener_params', {
      connection: 'multi',
      instance_id: 'old',
      params: { board: 'b' },
    });
    expect(result.success).toBe(true);
    expect(instances('multi')).toEqual(['old']);
    expect(created).toHaveLength(0);
  });

  it('is refused for an agent when the disable is a non-boolean ("true")', async () => {
    const { create, instances } = setup({
      ingestorOverrides: { multi: { disabled: 'true' as never } },
    });
    expect((await create('agent', 'multi', 'sneaky')).success).toBe(false);
    expect(instances('multi')).toEqual([]);
  });

  it('is allowed for the operator (dashboard)', async () => {
    const { create, instances } = setup(disabled);
    expect((await create('admin', 'multi', 'ops')).success).toBe(true);
    expect(instances('multi')).toEqual(['ops']);
  });
});

describe('create_instance on a connection without multi-instance support', () => {
  it.each(['agent', 'admin'] as const)('is refused (%s)', async (origin) => {
    const { create, instances } = setup({});
    const result = await create(origin, 'single', 'extra');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/does not support multi-instance/);
    expect(instances('single')).toEqual([]);
  });
});

describe('create_instance on an enabled multi-instance connection (positive control)', () => {
  it('an agent creates an instance and can then start it', async () => {
    const { create, call, manager } = setup({});
    expect((await create('agent', 'multi', 'board-1')).success).toBe(true);
    await expect(
      call('agent', 'control_listener', {
        connection: 'multi',
        action: 'start',
        instance_id: 'board-1',
      }),
    ).resolves.toMatchObject({ success: true });
    expect(manager.has('c', 'multi', 'board-1')).toBe(true);
    await manager.stopAll();
  });
});

describe('the restart after a param change', () => {
  it('reports failed instances of a restart-all as a warning', async () => {
    const { call, manager } = setup({ listenerInstances: { multi: { a: {}, b: {} } } });
    await manager.startOne('c', 'multi');
    failing.add('b');
    const result = await call('agent', 'set_listener_params', {
      connection: 'multi',
      params: { board: 'x' },
    });
    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/not restarted/);
    expect(result.warning).toMatch(/b: cannot start b/);
    expect(result.warning).not.toMatch(/\ba:/);
    await manager.stopAll();
  });

  it('reports a refused restart as a warning, and leaves the listener running', async () => {
    const { call, manager } = setup({ listenerInstances: { multi: { a: {} } } });
    await manager.startOne('c', 'multi', 'a');
    // The operator disables the connection by hand while it runs.
    const fresh = loadRemoteConfig();
    fresh.callers.c.ingestorOverrides = { multi: { disabled: true } };
    saveRemoteConfig(fresh);
    const result = await call('agent', 'set_listener_params', {
      connection: 'multi',
      instance_id: 'a',
      params: { board: 'y' },
    });
    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/disabled by the operator/);
    expect(manager.has('c', 'multi', 'a')).toBe(true);
    await manager.stopAll();
  });

  it('gives no warning when the restart succeeds (positive control)', async () => {
    const { call, manager } = setup({ listenerInstances: { multi: { a: {} } } });
    await manager.startOne('c', 'multi', 'a');
    const result = await call('agent', 'set_listener_params', {
      connection: 'multi',
      instance_id: 'a',
      params: { board: 'z' },
    });
    expect(result).toMatchObject({ success: true });
    expect(result.warning).toBeUndefined();
    await manager.stopAll();
  });
});
