/**
 * Distinct prefixes can still produce one full env key: caller `a` with
 * secret `B_TOKEN` and caller `a-b` with secret `TOKEN` both mean `A_B_TOKEN`.
 * Writes that would create such a shared key are refused (set_secrets, the
 * admin API, enabling a connection, caller creation on every path), and in a
 * config that already has one, the first claimant in `callers` order keeps
 * the key while the other resolves nothing from it and can't set or delete it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  envKeyConflictProblems,
  envKeyOwnership,
  getCallerKeysDir,
  getEnvFilePath,
  getRemoteConfigPath,
  getServerKeysDir,
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  resolveSecrets,
  saveRemoteConfig,
  type CallerConfig,
  type RemoteServerConfig,
  type Route,
} from '../shared/config.js';
import { isSecretSetForCaller, setCallerSecrets } from '../shared/env-utils.js';
import { generateKeyBundle, saveKeyBundle } from '../shared/crypto/keys.js';
import {
  createCallerWithKeys,
  deleteCaller,
  issueCallerBundle,
  issueLocalCaller,
} from './caller-bootstrap.js';
import { toolHandlers, type ToolContext } from './tool-dispatch.js';
import type { IngestorManager } from './ingestors/index.js';
import { createApp } from './server.js';
import { hashPassword, generateSalt } from '../auth/password.js';
import { SESSION_COOKIE_NAME } from '../auth/auth.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = fs.existsSync(path.join(repoRoot, 'dist/cli/generate-keys.js'));

const A_VALUE = 'value-a-wrote-for-its-B_TOKEN';
const ENV_KEYS = [
  'A_B_TOKEN',
  'ALICE_GITHUB_TOKEN',
  'ALICE_WORK_GITHUB_TOKEN',
  'ALICE_WORK_TOKEN',
  'A_TOKEN',
];

/** A custom connector whose one secret is `${name}`. */
function connector(alias: string, name: string): Route {
  return {
    alias,
    headers: { Authorization: `Bearer \${${name}}` },
    secrets: { [name]: `\${${name}}` },
    allowedEndpoints: [`https://${alias}.example.com/**`],
  };
}

/** `a`'s `btok` uses secret B_TOKEN; `a-b`'s `tok` uses TOKEN: both A_B_TOKEN. */
const CONNECTORS = [connector('btok', 'B_TOKEN'), connector('tok', 'TOKEN')];

let dir: string;

function config(callers: Record<string, CallerConfig>): RemoteServerConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    callers,
    connectors: CONNECTORS,
    rateLimitPerMinute: 60,
  };
}

/** Write the file directly: saveRemoteConfig would refuse a colliding config. */
function writeRaw(callers: Record<string, CallerConfig>): void {
  fs.writeFileSync(getRemoteConfigPath(), JSON.stringify(config(callers), null, 2));
  loadRemoteConfig();
}

/** The value `alias`'s route for `connection` resolves for `name`, if any. */
function resolved(alias: string, connection: string, name: string): string | undefined {
  const cfg = loadRemoteConfig();
  const routes = resolveRoutes(
    resolveCallerRoutes(cfg, alias),
    resolveSecrets(cfg.callers[alias].env ?? {}),
    alias,
  );
  return routes.find((r) => r.alias === connection)?.secrets[name];
}

function envFile(): string {
  return fs.existsSync(getEnvFilePath()) ? fs.readFileSync(getEnvFilePath(), 'utf8') : '';
}

function agentContext(alias: string): ToolContext {
  return {
    callerAlias: alias,
    origin: 'agent',
    ingestorManager: { stopOne: () => Promise.resolve() } as unknown as IngestorManager,
    refreshRoutes: () => undefined,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-envkey-'));
  process.env.MCP_CONFIG_DIR = dir;
  saveKeyBundle(generateKeyBundle(), getServerKeysDir());
});

afterEach(() => {
  for (const k of ENV_KEYS) Reflect.deleteProperty(process.env, k);
  delete process.env.MCP_CONFIG_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  loadRemoteConfig(); // back to an empty config
});

describe('claims', () => {
  it('a connection secret and an env mapping each claim their full key', () => {
    const cfg = config({
      a: { connections: ['btok'] },
      x: { connections: [], env: { FOO: '${A_B_TOKEN}' } },
    });
    const { owners, conflicts } = envKeyOwnership(cfg);
    expect(owners.get('A_B_TOKEN')).toBe('a');
    expect(conflicts).toEqual([{ key: 'A_B_TOKEN', owner: 'a', other: 'x' }]);
  });

  it('a literal env value overrides the connection secret and claims nothing', () => {
    const cfg = config({ a: { connections: ['btok'], env: { B_TOKEN: 'literal' } } });
    expect(envKeyOwnership(cfg).owners.has('A_B_TOKEN')).toBe(false);
  });
});

describe("creating a caller whose namespace holds another caller's secret", () => {
  beforeEach(() => {
    saveRemoteConfig(config({ default: { connections: [] }, a: { connections: ['btok'] } }));
  });

  function unchanged(): void {
    expect(Object.keys(loadRemoteConfig().callers).sort()).toEqual(['a', 'default']);
    expect(fs.existsSync(path.join(getCallerKeysDir(), 'a-b'))).toBe(false);
  }

  it('createCallerWithKeys, issueCallerBundle and issueLocalCaller refuse a-b', () => {
    expect(() => createCallerWithKeys('a-b')).toThrow(/can't be created/);
    expect(() => issueCallerBundle({ alias: 'a-b', endpointUrl: 'http://x' })).toThrow(
      /can't be created/,
    );
    expect(() => issueLocalCaller({ alias: 'a_b', keysDir: path.join(dir, 'cb') })).toThrow(
      /can't be created/,
    );
    unchanged();
  });

  it("the other direction: a new `a` that would use a-b's key", () => {
    writeRaw({ default: { connections: [] }, 'a-b': { connections: ['tok'] } });
    expect(() => createCallerWithKeys('a', { connections: ['btok'] })).toThrow(/can't be created/);
    // Without that secret, `a` is fine: no general block on nested aliases.
    expect(createCallerWithKeys('a', { connections: [] }).alias).toBe('a');
  });

  describe.skipIf(!built)('CLI', () => {
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), ...args], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });

    it('issue-caller and generate-keys refuse a-b', () => {
      let r = cli('issue-caller', 'a-b', '-o', path.join(dir, 'b.json'));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("can't be created");
      r = cli('generate-keys', 'caller', 'a-b');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("can't be created");
      unchanged();
    });
  });
});

describe('writes that would create a shared key', () => {
  it('a sets B_TOKEN while a-b uses TOKEN (agent path)', () => {
    saveRemoteConfig(config({ a: { connections: [] }, 'a-b': { connections: ['tok'] } }));
    expect(() =>
      toolHandlers.set_secrets({ secrets: { B_TOKEN: 'x' } }, [], agentContext('a')),
    ).toThrow(/already used by another caller/);
    expect(process.env.A_B_TOKEN).toBeUndefined();
    expect(envFile()).not.toContain('A_B_TOKEN');
  });

  it('a-b sets TOKEN while a uses B_TOKEN, and may not delete it either', () => {
    saveRemoteConfig(config({ a: { connections: ['btok'] }, 'a-b': { connections: [] } }));
    for (const value of ['x', '']) {
      expect(() => setCallerSecrets({ TOKEN: value }, 'a-b', loadRemoteConfig())).toThrow(
        /already used by another caller/,
      );
    }
    expect(envFile()).not.toContain('A_B_TOKEN');
  });

  it('a sets B_TOKEN while a-b exists, even before a-b uses TOKEN (it could)', () => {
    saveRemoteConfig(config({ a: { connections: [] }, 'a-b': { connections: [] } }));
    expect(() => setCallerSecrets({ B_TOKEN: 'x' }, 'a', loadRemoteConfig())).toThrow(
      /already used by another caller/,
    );
  });

  it("enabling a connection whose secret is another caller's key (agent path)", async () => {
    saveRemoteConfig(config({ a: { connections: [] }, 'a-b': { connections: [] } }));
    const cfg = loadRemoteConfig();
    setCallerSecrets({ TOKEN: 'from-a-b' }, 'a-b', cfg);
    saveRemoteConfig(cfg);
    await expect(
      toolHandlers.set_connection_enabled(
        { connection: 'btok', enabled: true },
        [],
        agentContext('a'),
      ),
    ).rejects.toThrow(/already used by another caller/);
    expect(loadRemoteConfig().callers.a.connections).toEqual([]);
    expect(resolved('a', 'btok', 'B_TOKEN')).toBeUndefined();
  });

  it("a hand-off through saveRemoteConfig: an env mapping onto another caller's key", () => {
    saveRemoteConfig(config({ a: { connections: ['btok'] }, x: { connections: [] } }));
    const cfg = loadRemoteConfig();
    cfg.callers.x.env = { STOLEN: '${A_B_TOKEN}' };
    expect(() => saveRemoteConfig(cfg)).toThrow(/already used by another caller/);
    expect(loadRemoteConfig().callers.x.env).toBeUndefined();
  });

  describe('admin API', () => {
    let server: Server;
    let url: string;
    let cookie: string;

    beforeEach(async () => {
      saveRemoteConfig(config({ a: { connections: [] }, 'a-b': { connections: ['tok'] } }));
      const salt = generateSalt();
      process.env.AUTH_PASSWORD_HASH = await hashPassword('envkey-pass', salt);
      process.env.AUTH_PASSWORD_SALT = salt;
      const app = createApp({ ownKeys: generateKeyBundle(), authorizedPeers: [] });
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
          resolve();
        });
      });
      const login = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'envkey-pass' }),
      });
      cookie = login.headers
        .getSetCookie()
        .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))!
        .split(';')[0];
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      delete process.env.AUTH_PASSWORD_HASH;
      delete process.env.AUTH_PASSWORD_SALT;
    });

    const send = (method: string, p: string, body: unknown) =>
      fetch(`${url}${p}`, {
        method,
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      });

    it('setting secrets is 409', async () => {
      const res = await send('PUT', '/api/admin/callers/a/connections/btok/secrets', {
        secrets: { B_TOKEN: 'x' },
      });
      expect(res.status).toBe(409);
      expect(envFile()).not.toContain('A_B_TOKEN');
    });

    it('enabling the connection is 409', async () => {
      const cfg = loadRemoteConfig();
      setCallerSecrets({ TOKEN: 'from-a-b' }, 'a-b', cfg);
      saveRemoteConfig(cfg);
      const res = await send('POST', '/api/admin/callers/a/connections/btok', { enabled: true });
      expect(res.status).toBe(409);
      expect(loadRemoteConfig().callers.a.connections).toEqual([]);
    });

    it('creating a caller is 409', async () => {
      saveRemoteConfig(config({ a: { connections: ['btok'] } }));
      const res = await send('POST', '/api/admin/callers', { alias: 'a-b' });
      expect(res.status).toBe(409);
    });
  });
});

describe('a shared key already in the config', () => {
  beforeEach(() => {
    process.env.A_B_TOKEN = A_VALUE;
    fs.writeFileSync(getEnvFilePath(), `A_B_TOKEN=${A_VALUE}\n`);
  });

  it("a first: a keeps it, a-b resolves nothing and can't set or delete it", () => {
    writeRaw({
      a: { connections: ['btok'], env: { B_TOKEN: '${A_B_TOKEN}' } },
      'a-b': { connections: ['tok'] },
    });
    expect(envKeyConflictProblems(loadRemoteConfig())).toEqual([
      expect.stringContaining('Callers "a" and "a-b" both use the secret env var A_B_TOKEN'),
    ]);
    expect(resolved('a', 'btok', 'B_TOKEN')).toBe(A_VALUE);
    expect(resolved('a-b', 'tok', 'TOKEN')).toBeUndefined();
    expect(isSecretSetForCaller('TOKEN', 'a-b')).toBe(false);
    expect(isSecretSetForCaller('B_TOKEN', 'a', loadRemoteConfig().callers.a.env)).toBe(true);
    for (const value of ['overwrite', '']) {
      expect(() => setCallerSecrets({ TOKEN: value }, 'a-b', loadRemoteConfig())).toThrow(
        /already used by another caller/,
      );
    }
    expect(process.env.A_B_TOKEN).toBe(A_VALUE);
    expect(envFile()).toContain(A_VALUE);
  });

  it('a-b first: a-b keeps it, a resolves nothing', () => {
    writeRaw({
      'a-b': { connections: ['tok'] },
      a: { connections: ['btok'] },
    });
    expect(resolved('a-b', 'tok', 'TOKEN')).toBe(A_VALUE);
    expect(resolved('a', 'btok', 'B_TOKEN')).toBeUndefined();
    expect(isSecretSetForCaller('B_TOKEN', 'a')).toBe(false);
    expect(() => setCallerSecrets({ B_TOKEN: 'x' }, 'a', loadRemoteConfig())).toThrow(
      /already used by another caller/,
    );
  });

  it('is logged as an error when the daemon starts', () => {
    writeRaw({ a: { connections: ['btok'] }, 'a-b': { connections: ['tok'] } });
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
    try {
      createApp({ ownKeys: generateKeyBundle(), authorizedPeers: [] });
    } finally {
      console.error = orig;
    }
    expect(errors.some((e) => e.includes('ERROR: Callers "a" and "a-b"'))).toBe(true);
  });

  it("doesn't block unrelated changes, and deleting the other caller keeps the key", () => {
    writeRaw({
      a: { connections: ['btok'] },
      'a-b': { connections: ['tok'], env: { TOKEN: '${A_B_TOKEN}' } },
    });
    const cfg = loadRemoteConfig();
    cfg.callers.a.name = 'renamed';
    saveRemoteConfig(cfg);
    deleteCaller('a-b');
    expect(process.env.A_B_TOKEN).toBe(A_VALUE);
    expect(envFile()).toContain(A_VALUE);
    expect(resolved('a', 'btok', 'B_TOKEN')).toBe(A_VALUE);
  });
});

describe('nested aliases without shared keys work (positive control)', () => {
  it('alice and alice-work, created in either order, each keep their own secrets', () => {
    for (const order of [
      ['alice', 'alice-work'],
      ['alice-work', 'alice'],
    ]) {
      saveRemoteConfig(config({ default: { connections: ['github'] } }));
      for (const alias of order) createCallerWithKeys(alias);
      let cfg = loadRemoteConfig();
      setCallerSecrets({ GITHUB_TOKEN: 'alice-token' }, 'alice', cfg);
      saveRemoteConfig(cfg);
      cfg = loadRemoteConfig();
      setCallerSecrets({ GITHUB_TOKEN: 'work-token', TOKEN: 'work-plain' }, 'alice-work', cfg);
      saveRemoteConfig(cfg);
      expect(envKeyConflictProblems(loadRemoteConfig())).toEqual([]);
      expect(resolved('alice', 'github', 'GITHUB_TOKEN')).toBe('alice-token');
      expect(resolved('alice-work', 'github', 'GITHUB_TOKEN')).toBe('work-token');
      expect(isSecretSetForCaller('TOKEN', 'alice-work')).toBe(true);
      for (const alias of order) deleteCaller(alias);
      for (const k of ENV_KEYS) Reflect.deleteProperty(process.env, k);
    }
  });
});
