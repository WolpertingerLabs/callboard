/**
 * End to end through the tool path: a webhook `eventFilter` set with
 * set_listener_params takes effect when the listener restarts (and after a
 * daemon restart), so an excluded signed event is never buffered or emitted;
 * and GitHub replay bindings survive a daemon restart.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  saveRemoteConfig,
  type RemoteServerConfig,
} from '../../shared/config.js';
import { dispatchTool, type ToolContext } from '../tool-dispatch.js';
import { IngestorManager } from './manager.js';
import type { IngestedEvent } from './types.js';

const SECRET = 'policy-test-secret';

let dir: string;
let prevConfigDir: string | undefined;

beforeAll(() => {
  prevConfigDir = process.env.MCP_CONFIG_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-webhook-policy-'));
  process.env.MCP_CONFIG_DIR = dir;
});

afterAll(() => {
  if (prevConfigDir === undefined) delete process.env.MCP_CONFIG_DIR;
  else process.env.MCP_CONFIG_DIR = prevConfigDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  // Each test starts without the previous one's replay bindings.
  fs.rmSync(path.join(dir, 'webhook-replay'), { recursive: true, force: true });
  const config: RemoteServerConfig = {
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 60,
    callers: {
      c: {
        connections: ['github'],
        // Literal secrets; no GITHUB_TOKEN/repoFilter, so no lifecycle calls.
        env: { GITHUB_WEBHOOK_SECRET: SECRET },
      },
    },
  };
  saveRemoteConfig(config);
  return daemon();
}

/** A manager reading the saved config, as the daemon does. */
function daemon() {
  const manager = new IngestorManager(loadRemoteConfig(), loadRemoteConfig);
  const emitted: IngestedEvent[] = [];
  manager.onEvent((e) => emitted.push(e));
  const ctx: ToolContext = {
    callerAlias: 'c',
    origin: 'agent',
    ingestorManager: manager,
    refreshRoutes: () => undefined,
  };
  const call = (tool: string, input: Record<string, unknown>) => {
    const fresh = loadRemoteConfig();
    const routes = resolveRoutes(resolveCallerRoutes(fresh, 'c'), fresh.callers.c.env ?? {}, 'c');
    return dispatchTool(tool, input, routes, ctx) as Promise<{
      success: boolean;
      error?: string;
      warning?: string;
    }>;
  };
  const deliver = (event: string, payload: object, delivery: string) => {
    const body = JSON.stringify(payload);
    const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
    const headers = {
      'x-github-event': event,
      'x-hub-signature-256': sig,
      'x-github-delivery': delivery,
    };
    const results = manager
      .getWebhookIngestors('github')
      .map((i) => i.handleWebhook(headers, Buffer.from(body)));
    return results.some((r) => r.accepted);
  };
  const buffered = () => manager.getEvents('c', 'github').map((e) => e.eventType);
  return { manager, emitted, call, deliver, buffered };
}

describe('webhook eventFilter through set_listener_params', () => {
  it('takes effect on restart: an excluded event is never buffered or emitted', async () => {
    const d = setup();
    await d.manager.startAll();
    expect(d.deliver('issues', { n: 1 }, 'd-1')).toBe(true);
    expect(d.buffered()).toEqual(['issues']);

    const set = await d.call('set_listener_params', {
      connection: 'github',
      params: { eventFilter: ['push'] },
    });
    expect(set.success).toBe(true);
    expect(set.warning).toBeUndefined();

    // The restart cleared the buffer; the new listener filters.
    d.emitted.length = 0;
    d.deliver('issues', { n: 2 }, 'd-2');
    d.deliver('push', { n: 3 }, 'd-3');
    expect(d.buffered()).toEqual(['push']);
    expect(d.emitted.map((e) => e.eventType)).toEqual(['push']);
    await d.manager.stopAll();

    // A daemon restart reads it from the saved config too.
    const again = daemon();
    await again.manager.startAll();
    again.deliver('issues', { n: 4 }, 'd-4');
    again.deliver('push', { n: 5 }, 'd-5');
    expect(again.buffered()).toEqual(['push']);
    expect(again.emitted.map((e) => e.eventType)).toEqual(['push']);

    // And clearing it captures everything again.
    await again.call('set_listener_params', { connection: 'github', params: { eventFilter: [] } });
    again.deliver('issues', { n: 6 }, 'd-6');
    expect(again.buffered()).toEqual(['issues']);
    await again.manager.stopAll();
  });

  it("warns when the operator's top-level override shadows the param", async () => {
    const d = setup();
    const config = loadRemoteConfig();
    config.callers.c.ingestorOverrides = { github: { eventFilter: ['push'] } };
    saveRemoteConfig(config);
    const set = await d.call('set_listener_params', {
      connection: 'github',
      params: { eventFilter: ['issues'] },
    });
    expect(set.success).toBe(true);
    expect(set.warning).toMatch(/eventFilter has no effect/);

    // A daemon starting from this config.
    const running = daemon();
    await running.manager.startAll();
    running.deliver('issues', { n: 1 }, 'd-1');
    expect(running.buffered()).toEqual([]);
    await running.manager.stopAll();
  });
});

describe('GitHub replay bindings across a daemon restart', () => {
  it('refuses a body replayed under a new delivery ID after the restart', async () => {
    const d = setup();
    await d.manager.startAll();
    expect(d.deliver('push', { n: 1 }, 'first')).toBe(true);
    await d.manager.stopAll();

    const again = daemon();
    await again.manager.startAll();
    expect(again.deliver('push', { n: 1 }, 'second')).toBe(false);
    expect(again.buffered()).toEqual([]);
    // A legitimate new delivery is still accepted.
    expect(again.deliver('push', { n: 2 }, 'third')).toBe(true);
    expect(again.buffered()).toEqual(['push']);
    await again.manager.stopAll();
  });
});

describe("the operator's connection-level filter binds every instance", () => {
  it('an agent-created instance cannot widen it', async () => {
    setup();
    const config = loadRemoteConfig();
    config.callers.c.ingestorOverrides = { github: { eventFilter: ['push'] } };
    saveRemoteConfig(config);
    const d = daemon();

    // Wider than the operator's filter, and no filter at all.
    for (const [id, params] of [
      ['wider', { eventFilter: ['issues', 'push'] }],
      ['plain', { bufferSize: 50 }],
    ] as const) {
      const created = await d.call('set_listener_params', {
        connection: 'github',
        instance_id: id,
        params,
        create_instance: true,
      });
      expect(created.success).toBe(true);
      const started = await d.call('control_listener', {
        connection: 'github',
        instance_id: id,
        action: 'start',
      });
      expect(started.success).toBe(true);
    }

    d.deliver('issues', { n: 1 }, 'd-1');
    d.deliver('push', { n: 2 }, 'd-2');
    // push from each instance; issues from neither.
    expect(d.buffered()).toEqual(['push', 'push']);
    expect(d.emitted.map((e) => e.eventType)).toEqual(['push', 'push']);
    await d.manager.stopAll();
  });

  it('an instance whose filter shares nothing with it is refused, and status says why', async () => {
    setup();
    const config = loadRemoteConfig();
    config.callers.c.ingestorOverrides = { github: { eventFilter: ['push'] } };
    config.callers.c.listenerInstances = {
      github: { disjoint: { params: { eventFilter: ['issues'] } } },
    };
    saveRemoteConfig(config);
    const d = daemon();
    await d.manager.startAll();
    expect(d.manager.getWebhookIngestors('github')).toHaveLength(0);
    const status = (await d.call('ingestor_status', {})) as unknown as {
      instanceId?: string;
      state: string;
      error?: string;
    }[];
    expect(status).toEqual([
      expect.objectContaining({
        instanceId: 'disjoint',
        state: 'stopped',
        error: expect.stringMatching(/Not started: .*shares nothing/) as unknown as string,
      }),
    ]);
    // And an explicit start is refused the same way.
    const started = await d.call('control_listener', {
      connection: 'github',
      instance_id: 'disjoint',
      action: 'start',
    });
    expect(started.success).toBe(false);
    expect(started.error).toMatch(/shares nothing/);
    await d.manager.stopAll();
  });
});

describe('a listener refused at boot', () => {
  it('shows the reason in ingestor_status', async () => {
    setup();
    const config = loadRemoteConfig();
    // Hand-edited: a filter of the wrong type stops the listener (fails closed).
    config.callers.c.ingestorOverrides = { github: { params: { eventFilter: 'push' } } };
    saveRemoteConfig(config);
    const d = daemon();
    await d.manager.startAll();
    const status = (await d.call('ingestor_status', {})) as unknown as {
      connection: string;
      state: string;
      error?: string;
    }[];
    expect(status).toEqual([
      expect.objectContaining({
        connection: 'github',
        state: 'stopped',
        error: expect.stringMatching(/Not started: Invalid listener params/) as unknown as string,
      }),
    ]);
    await d.manager.stopAll();
  });
});
