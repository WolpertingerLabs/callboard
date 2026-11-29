/**
 * Every caller-provisioning path refuses an unsafe caller key directory (a
 * symlink, live or dangling, or a traversal alias) before it changes anything:
 * no file is written outside the config dir, remote.config.json is unchanged,
 * and deletion removes nothing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  getRemoteConfigPath,
  getServerKeysDir,
  loadRemoteConfig,
  saveRemoteConfig,
} from '../shared/config.js';
import { generateKeyBundle, saveKeyBundle } from '../shared/crypto/keys.js';
import { resetAuditLogState } from './audit-log.js';
import { createAdminRouter } from './admin.js';
import {
  createCallerWithKeys,
  deleteCaller,
  issueCallerBundle,
  issueLocalCaller,
  maybeIssueLocalCaller,
} from './caller-bootstrap.js';
import { createApp } from './server.js';
import { IngestorManager } from './ingestors/index.js';
import type { IngestorManager as IngestorManagerType } from './ingestors/index.js';
import { createItem, listItems } from './vault/service.js';
import { resetVaultCache } from './vault/store.js';

let tmp: string;
let dir: string;
let outside: string;
let prevEnv: NodeJS.ProcessEnv;

/** Every file under `d` with its contents. */
function snapshot(d: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(d, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(d, full)] = entry.isFile() ? fs.readFileSync(full, 'utf8') : '<dir>';
  }
  return out;
}

const callersDir = () => path.join(dir, 'keys', 'callers');
const readConfigFile = () => fs.readFileSync(getRemoteConfigPath(), 'utf8');

const TARGETS = [
  ['live', () => outside],
  ['dangling', () => path.join(outside, 'missing')],
] as const;

/** Plant `<root>/<alias>` → target, and return a check that nothing moved. */
function plant(root: string, alias: string, target: string): () => void {
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(target, path.join(root, alias));
  const before = snapshot(outside);
  const config = readConfigFile();
  return () => {
    expect(snapshot(outside)).toEqual(before);
    expect(fs.lstatSync(path.join(root, alias)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
    expect(readConfigFile()).toBe(config);
  };
}

beforeEach(() => {
  prevEnv = { ...process.env };
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-caller-paths-'));
  dir = path.join(tmp, 'cfg');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(dir);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'marker'), 'marker');
  process.env.MCP_CONFIG_DIR = dir;
  delete process.env.DRAWLATCH_LOCAL_CALLER_KEYS_DIR;
  delete process.env.DRAWLATCH_LOCAL_CALLER_ALIAS;
  delete process.env.DRAWLATCH_LOCAL_CALLER_CONNECTIONS;
  resetVaultCache();
  resetAuditLogState();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  saveRemoteConfig({
    host: '127.0.0.1',
    port: 0,
    callers: { default: { connections: [] } },
    rateLimitPerMinute: 60,
  });
  saveKeyBundle(generateKeyBundle(), getServerKeysDir());
});

afterEach(() => {
  vi.restoreAllMocks();
  resetVaultCache();
  process.env = prevEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe.each(TARGETS)('a %s symlinked caller key dir', (_label, target) => {
  it('createCallerWithKeys refuses it', () => {
    const unchanged = plant(callersDir(), 'linked', target());
    expect(() => createCallerWithKeys('linked')).toThrow(/Invalid caller path/);
    unchanged();
  });

  it('issueCallerBundle refuses it before saving the config', () => {
    const unchanged = plant(callersDir(), 'linked', target());
    expect(() => issueCallerBundle({ alias: 'linked', endpointUrl: 'http://x' })).toThrow(
      /Invalid caller path/,
    );
    unchanged();
  });

  it('issueLocalCaller refuses it in drawlatch keys dir', () => {
    const unchanged = plant(callersDir(), 'linked', target());
    const cbKeys = path.join(tmp, 'callboard-keys');
    expect(() => issueLocalCaller({ alias: 'linked', keysDir: cbKeys })).toThrow(
      /Invalid caller path/,
    );
    unchanged();
    expect(fs.existsSync(path.join(cbKeys, 'callers', 'linked'))).toBe(false);
  });

  it("issueLocalCaller refuses it in callboard's keys dir", () => {
    const cbKeys = path.join(tmp, 'callboard-keys');
    const unchanged = plant(path.join(cbKeys, 'callers'), 'linked', target());
    expect(() => issueLocalCaller({ alias: 'linked', keysDir: cbKeys })).toThrow(
      /Invalid caller path/,
    );
    unchanged();
    expect(fs.existsSync(path.join(cbKeys, 'server'))).toBe(false);
  });

  it('maybeIssueLocalCaller returns null and logs', () => {
    const cbKeys = path.join(tmp, 'callboard-keys');
    const unchanged = plant(path.join(cbKeys, 'callers'), 'callboard-local', target());
    process.env.DRAWLATCH_LOCAL_CALLER_KEYS_DIR = cbKeys;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(maybeIssueLocalCaller()).toBeNull();
    expect(err).toHaveBeenCalled();
    unchanged();
  });

  it('maybeIssueLocalCaller returns null when the drawlatch-side dir is linked', () => {
    const cbKeys = path.join(tmp, 'callboard-keys');
    const config = loadRemoteConfig();
    config.callers['callboard-local'] = { connections: [] };
    saveRemoteConfig(config);
    const unchanged = plant(callersDir(), 'callboard-local', target());
    process.env.DRAWLATCH_LOCAL_CALLER_KEYS_DIR = cbKeys;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(maybeIssueLocalCaller()).toBeNull();
    unchanged();
  });

  it('deleteCaller refuses it, leaving config, vault items and target intact', async () => {
    createCallerWithKeys('victim', { connections: [] });
    await createItem('victim', { name: 'gh', kind: 'token', values: { value: 'fake' } }, 'agent');
    fs.rmSync(path.join(callersDir(), 'victim'), { recursive: true });
    const unchanged = plant(callersDir(), 'victim', target());
    expect(() => deleteCaller('victim')).toThrow(/Invalid caller path/);
    unchanged();
    resetVaultCache();
    expect(listItems('victim', {}).items.map((i) => i.name)).toEqual(['gh']);
  });
});

describe('caller key paths', () => {
  it('deleteCaller refuses a traversal alias from a hand-edited config', () => {
    const config = loadRemoteConfig();
    config.callers['../../outside'] = { connections: [] };
    saveRemoteConfig(config);
    const before = snapshot(outside);
    const configText = readConfigFile();
    expect(() => deleteCaller('../../outside')).toThrow(/Invalid caller path/);
    expect(snapshot(outside)).toEqual(before);
    expect(readConfigFile()).toBe(configText);
  });

  it('a real caller is still created, issued and deleted', () => {
    const created = createCallerWithKeys('alice', { connections: [] });
    expect(created.keysDir).toBe(path.join(callersDir(), 'alice'));
    const cbKeys = path.join(tmp, 'callboard-keys');
    const local = issueLocalCaller({ alias: 'bob', keysDir: cbKeys });
    expect(fs.readdirSync(local.callerKeysDir).sort()).toEqual([
      'exchange.key.pem',
      'exchange.pub.pem',
      'signing.key.pem',
      'signing.pub.pem',
    ]);
    expect(fs.statSync(path.join(local.callerKeysDir, 'signing.key.pem')).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(cbKeys, 'server')).sort()).toEqual([
      'exchange.pub.pem',
      'signing.pub.pem',
    ]);
    issueCallerBundle({ alias: 'alice', endpointUrl: 'http://x' });
    expect(fs.readdirSync(path.join(callersDir(), 'alice')).sort()).toEqual([
      'exchange.pub.pem',
      'signing.pub.pem',
    ]);
    deleteCaller('alice');
    expect(fs.existsSync(path.join(callersDir(), 'alice'))).toBe(false);
    expect(Object.hasOwn(loadRemoteConfig().callers, 'alice')).toBe(false);
  });

  it('issueLocalCaller replaces symlinked key files in a real dir without writing through', () => {
    const cbKeys = path.join(tmp, 'callboard-keys');
    fs.mkdirSync(path.join(cbKeys, 'callers', 'bob'), { recursive: true });
    fs.mkdirSync(path.join(cbKeys, 'server'), { recursive: true });
    fs.symlinkSync(
      path.join(outside, 'marker'),
      path.join(cbKeys, 'callers', 'bob', 'signing.key.pem'),
    );
    fs.symlinkSync(path.join(outside, 'missing'), path.join(cbKeys, 'server', 'signing.pub.pem'));
    issueLocalCaller({ alias: 'bob', keysDir: cbKeys });
    expect(fs.readFileSync(path.join(outside, 'marker'), 'utf8')).toBe('marker');
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
    expect(fs.lstatSync(path.join(cbKeys, 'callers', 'bob', 'signing.key.pem')).isFile()).toBe(
      true,
    );
  });
});

describe('admin API and peer loading', () => {
  async function withAdmin(fn: (base: string) => Promise<void>): Promise<void> {
    const app = express();
    app.use('/api/admin', express.json());
    app.use(
      '/api/admin',
      createAdminRouter({
        getSessionsSnapshot: () => [],
        ingestorManager: () => ({}) as unknown as IngestorManagerType,
        loadConfig: () => loadRemoteConfig(),
        resolveRoutesForCaller: () => [],
        refreshCaller: () => undefined,
        reloadPeer: () => undefined,
        removePeer: () => undefined,
        version: 'test',
        port: 0,
        startedAt: Date.now(),
      }),
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`);
    } finally {
      server.close();
    }
  }

  it('GET /callers shows a symlinked caller as having no keys, and still lists the rest', async () => {
    createCallerWithKeys('alice', { connections: [] });
    const config = loadRemoteConfig();
    config.callers.linked = { connections: [] };
    saveRemoteConfig(config);
    fs.mkdirSync(path.join(outside, 'k'));
    saveKeyBundle(generateKeyBundle(), path.join(outside, 'k'));
    fs.symlinkSync(path.join(outside, 'k'), path.join(callersDir(), 'linked'));
    await withAdmin(async (base) => {
      const res = await fetch(`${base}/callers`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        alias: string;
        keysDirExists: boolean;
        fingerprint: string | null;
      }[];
      const linked = body.find((c) => c.alias === 'linked');
      expect(linked).toMatchObject({ keysDirExists: false, fingerprint: null });
      expect(body.find((c) => c.alias === 'alice')?.fingerprint).toMatch(/^[0-9a-f]{2}:/);
    });
  });

  it.each(TARGETS)('POST and DELETE /callers return 400 over a %s link', async (_label, target) => {
    const unchanged = plant(callersDir(), 'linked', target());
    await withAdmin(async (base) => {
      const post = await fetch(`${base}/callers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'linked' }),
      });
      expect(post.status).toBe(400);
      unchanged();
      const config = loadRemoteConfig();
      config.callers.linked = { connections: [] };
      saveRemoteConfig(config);
      const del = await fetch(`${base}/callers/linked`, { method: 'DELETE' });
      expect(del.status).toBe(400);
      expect(Object.hasOwn(loadRemoteConfig().callers, 'linked')).toBe(true);
    });
    expect(fs.lstatSync(path.join(callersDir(), 'linked')).isSymbolicLink()).toBe(true);
  });

  it('loadCallerPeers skips a symlinked caller and loads the others', () => {
    createCallerWithKeys('alice', { connections: [] });
    fs.mkdirSync(path.join(outside, 'k'));
    saveKeyBundle(generateKeyBundle(), path.join(outside, 'k'));
    fs.symlinkSync(path.join(outside, 'k'), path.join(callersDir(), 'linked'));
    const config = loadRemoteConfig();
    config.callers.linked = { connections: [] };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createApp({
      config,
      ownKeys: generateKeyBundle(),
      ingestorManager: new IngestorManager(config),
      disableRateLimiting: true,
    });
    const logged = log.mock.calls.map((c) => String(c[0]));
    expect(logged).toContain('[remote] Loaded authorized peer: alice');
    expect(logged).not.toContain('[remote] Loaded authorized peer: linked');
    expect(logged).toContain('[remote] 1 authorized peer(s)');
    expect(err.mock.calls.some((c) => String(c[0]).includes('Skipping peer "linked"'))).toBe(true);
  });
});
