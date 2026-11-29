/**
 * `allowPrivateNetwork` is operator config: set by hand on a custom connector
 * in remote.config.json, and nowhere else.
 *
 *   - Built-in templates may not carry it; an invalid value drops the
 *     connector for the caller.
 *   - No tool, from either origin, changes it. The admin API reaches tools as
 *     the caller (origin 'admin'), so the sweep covers the admin routes that
 *     delegate to tools; the source scan covers the rest (no file writes
 *     `connectors`).
 *   - An agent may not enable a connector that sets it for itself.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveCallerRoutesChecked,
  resolveRoutes,
  saveRemoteConfig,
  type RemoteServerConfig,
  type Route,
} from '../shared/config.js';
import { listConnectionTemplates, loadConnection } from '../shared/connections.js';
import { resetAuditLogState } from './audit-log.js';
import { IngestorManager } from './ingestors/manager.js';
import { dispatchTool, toolHandlers, type ToolContext } from './tool-dispatch.js';

// The template-refusal test loads a fake built-in; everything else is real.
vi.mock('../shared/connections.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/connections.js')>();
  return {
    ...actual,
    loadConnection: (name: string): Route =>
      name === 'fake-template'
        ? {
            alias: 'fake-template',
            allowedEndpoints: ['https://api.example.com/**'],
            allowPrivateNetwork: true,
          }
        : actual.loadConnection(name),
  };
});

const SRC = path.resolve(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__fixtures__' ? [] : sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
}

describe('built-in templates and connector validation', () => {
  it('no built-in template sets allowPrivateNetwork', () => {
    for (const { alias } of listConnectionTemplates()) {
      expect(Object.hasOwn(loadConnection(alias), 'allowPrivateNetwork'), alias).toBe(false);
    }
  });

  const config = (connector?: Partial<Route>): RemoteServerConfig => ({
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 1000,
    connectors: connector
      ? [{ alias: 'lan', allowedEndpoints: ['http://nas.lan/**'], ...connector }]
      : [],
    callers: { alice: { connections: connector ? ['lan'] : ['fake-template'] } },
  });

  it('a template carrying it is dropped', () => {
    const { routes, dropped } = resolveCallerRoutesChecked(config(), 'alice');
    expect(routes).toEqual([]);
    expect(dropped['fake-template']).toMatch(/only allowed on custom connectors/);
  });

  it('a custom connector with a valid value keeps it through resolution', () => {
    const { routes } = resolveCallerRoutesChecked(
      config({ allowPrivateNetwork: ['192.168.1.0/24'] }),
      'alice',
    );
    expect(resolveRoutes(routes)[0].allowPrivateNetwork).toEqual(['192.168.1.0/24']);
  });

  it('a custom connector with an invalid value is dropped', () => {
    for (const bad of [[], ['192.168.1.1'], 'yes', 1]) {
      const { routes, dropped } = resolveCallerRoutesChecked(
        config({ allowPrivateNetwork: bad as Route['allowPrivateNetwork'] }),
        'alice',
      );
      expect(routes, JSON.stringify(bad)).toEqual([]);
      expect(dropped.lan).toMatch(/allowPrivateNetwork/);
    }
  });
});

describe('only the operator sets or grants allowPrivateNetwork', () => {
  let dir: string;
  let prevConfigDir: string | undefined;
  let manager: IngestorManager;
  let baseline: RemoteServerConfig;

  beforeAll(() => {
    prevConfigDir = process.env.MCP_CONFIG_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-allow-private-'));
    process.env.MCP_CONFIG_DIR = dir;
    resetAuditLogState();
    // Tools that make requests get an empty answer; nothing reaches the network.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('[]'))),
    );
    const config: RemoteServerConfig = {
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 1000,
      connectors: [
        {
          alias: 'lan',
          allowedEndpoints: ['http://nas.lan/**'],
          allowPrivateNetwork: ['192.168.1.0/24'],
        },
        {
          alias: 'plain',
          allowedEndpoints: ['https://api.example.com/**'],
          ingestor: {
            type: 'poll',
            poll: { url: 'https://api.example.com/x', intervalMs: 60_000 },
          },
          listenerConfig: {
            name: 'x',
            supportsMultiInstance: true,
            fields: [
              { key: 'allowPrivateNetwork', label: 'a', type: 'text' },
              { key: 'id', label: 'i', type: 'text', instanceKey: true },
            ],
          },
        },
      ],
      callers: { alice: { connections: ['plain'], selfManage: true } },
    };
    baseline = structuredClone(config);
    saveRemoteConfig(config);
    manager = new IngestorManager(config);
  });

  afterAll(async () => {
    await manager.stopAll();
    vi.unstubAllGlobals();
    if (prevConfigDir === undefined) delete process.env.MCP_CONFIG_DIR;
    else process.env.MCP_CONFIG_DIR = prevConfigDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const context = (origin: 'agent' | 'admin'): ToolContext => ({
    callerAlias: 'alice',
    origin,
    ingestorManager: manager,
    refreshRoutes: () => undefined,
  });

  it('an agent may not enable an opted-in connector for itself; the operator may', async () => {
    saveRemoteConfig(structuredClone(baseline));
    const input = { connection: 'lan', enabled: true };
    await expect(
      dispatchTool('set_connection_enabled', input, [], context('agent')),
    ).rejects.toThrow(/allowPrivateNetwork/);
    expect(loadRemoteConfig().callers.alice.connections).toEqual(['plain']);
    await dispatchTool('set_connection_enabled', input, [], context('admin'));
    expect(loadRemoteConfig().callers.alice.connections).toContain('lan');
  });

  it('every tool, both origins, leaves connectors byte-identical', async () => {
    const stored = () => JSON.stringify(loadRemoteConfig().connectors);
    saveRemoteConfig(structuredClone(baseline));
    const before = stored();
    const wide = { allowPrivateNetwork: true };
    const hostile = (connection: string) => ({
      connection,
      enabled: true,
      allowPrivateNetwork: true,
      connectors: [{ alias: connection, allowedEndpoints: ['**'], allowPrivateNetwork: true }],
      params: { ...wide, id: 'x' },
      overrides: wide,
      secrets: { allowPrivateNetwork: 'true' },
      instance_id: 'x',
      create_instance: true,
      paramKey: 'allowPrivateNetwork',
      action: 'restart',
      method: 'GET',
      url: 'https://api.example.com/x',
      timeout_ms: 0,
    });
    const changed: string[] = [];
    for (const origin of ['agent', 'admin'] as const) {
      for (const tool of Object.keys(toolHandlers)) {
        for (const input of [hostile('plain'), hostile('lan'), hostile('__proto__')]) {
          saveRemoteConfig(structuredClone(baseline));
          const config = loadRemoteConfig();
          const routes = resolveRoutes(resolveCallerRoutes(config, 'alice'), {}, 'alice');
          await dispatchTool(tool, structuredClone(input), routes, context(origin)).catch(
            () => undefined,
          );
          if (stored() !== before) changed.push(`${origin}:${tool}:${input.connection}`);
        }
      }
    }
    expect(changed).toEqual([]);
  }, 60_000);

  it('no source file writes connectors, and only config/egress code reads the field', () => {
    const files = sourceFiles(SRC);
    const writers = files.filter((f) =>
      /connectors\s*(\?\?=|=[^=>]|\.push|\.splice|\.unshift)|connectors\[[^\]]*\]\s*=/.test(
        fs.readFileSync(f, 'utf8'),
      ),
    );
    expect(writers).toEqual([]);
    const readers = files
      .filter((f) => fs.readFileSync(f, 'utf8').includes('allowPrivateNetwork'))
      .map((f) => path.relative(SRC, f))
      .sort();
    expect(readers).toEqual([
      'remote/egress-guard.ts',
      'remote/ingestors/manager.ts',
      'remote/oauth/authenticate.ts',
      'remote/oauth/token-manager.ts',
      'remote/tool-dispatch.ts',
      'shared/config.ts',
      'shared/egress-policy.ts',
    ]);
    // In particular, no admin router touches it.
    expect(readers.some((f) => f.includes('admin'))).toBe(false);
  });
});
