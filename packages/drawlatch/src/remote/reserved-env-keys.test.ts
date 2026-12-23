/**
 * Env vars the daemon, Node, or a child process reads for itself are never a
 * caller's secret, whatever `<ALIAS>_<NAME>` or `env` mapping spells them: no
 * caller reads, sets, reports or deletes one, and deleting a caller leaves
 * them alone. See "Reserved env keys" in shared/reserved-env-keys.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  getConfigDir,
  getEnvFilePath,
  getServerKeysDir,
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  resolveSecrets,
  saveRemoteConfig,
  type CallerConfig,
  type Route,
} from '../shared/config.js';
import { isSecretSetForCaller } from '../shared/env-utils.js';
import { isReservedEnvKey } from '../shared/reserved-env-keys.js';
import { generateKeyBundle, saveKeyBundle } from '../shared/crypto/keys.js';
import { generateSalt, hashPassword } from '../auth/password.js';
import { deleteCaller } from './caller-bootstrap.js';
import type { IngestorManager } from './ingestors/index.js';
import { createApp } from './server.js';
import { toolHandlers, type ToolContext } from './tool-dispatch.js';

let dir: string;
let savedEnv: NodeJS.ProcessEnv;

/** A custom connector whose one secret is `${name}`. */
function connector(name: string): Route {
  return {
    alias: `c-${name.toLowerCase().replace(/_/g, '-')}`,
    headers: { 'X-Key': `\${${name}}` },
    secrets: { [name]: `\${${name}}` },
    allowedEndpoints: ['https://api.example.com/**'],
  };
}

function save(callers: Record<string, CallerConfig>, connectors: Route[] = []): void {
  saveRemoteConfig({
    host: '127.0.0.1',
    port: 0,
    callers,
    connectors,
    rateLimitPerMinute: 60,
  });
}

function agent(alias: string, origin: 'agent' | 'admin' = 'agent'): ToolContext {
  return {
    callerAlias: alias,
    origin,
    ingestorManager: {
      stopOne: () => Promise.resolve(),
      secretsEdited: () => Promise.resolve(),
    } as unknown as IngestorManager,
    refreshRoutes: () => undefined,
  };
}

const setSecrets = (alias: string, secrets: Record<string, string>, origin?: 'agent' | 'admin') =>
  toolHandlers.set_secrets({ secrets }, [], agent(alias, origin));

const envFile = (): string =>
  fs.existsSync(getEnvFilePath()) ? fs.readFileSync(getEnvFilePath(), 'utf8') : '';

function resolvedSecrets(alias: string): Record<string, string> {
  const cfg = loadRemoteConfig();
  const routes = resolveRoutes(
    resolveCallerRoutes(cfg, alias),
    resolveSecrets(cfg.callers[alias].env ?? {}),
    alias,
  );
  return Object.assign({}, ...routes.map((r) => r.secrets)) as Record<string, string>;
}

beforeEach(() => {
  savedEnv = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-reserved-'));
  process.env.MCP_CONFIG_DIR = dir;
  saveKeyBundle(generateKeyBundle(), getServerKeysDir());
});

afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) Reflect.deleteProperty(process.env, k);
  }
  Object.assign(process.env, savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
  loadRemoteConfig();
});

describe('the dashboard password', () => {
  it('is not changed by a caller whose secret name spells its variable', async () => {
    const salt = generateSalt();
    const hash = await hashPassword('operator-pass', salt);
    process.env.AUTH_PASSWORD_HASH = hash;
    process.env.AUTH_PASSWORD_SALT = salt;
    fs.writeFileSync(getEnvFilePath(), `AUTH_PASSWORD_HASH=${hash}\nAUTH_PASSWORD_SALT=${salt}\n`);
    save({ auth: { connections: [] } });

    const other = generateSalt();
    const otherHash = await hashPassword('other-pass', other);
    try {
      await setSecrets('auth', { PASSWORD_HASH: otherHash, PASSWORD_SALT: other });
    } catch {
      // Refused, as it should be; the login below is what matters.
    }

    const app = createApp({ ownKeys: generateKeyBundle(), authorizedPeers: [] });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address() as AddressInfo;
      const login = async (password: string) =>
        (
          await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password }),
          })
        ).status;
      expect(await login('other-pass')).toBe(401);
      expect(await login('operator-pass')).toBe(200);

      // The operator's own path gets the same refusal, as a 409 with the reason.
      const session = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'operator-pass' }),
      });
      const cookie = session.headers.getSetCookie()[0].split(';')[0];
      const res = await fetch(
        `http://127.0.0.1:${port}/api/admin/callers/auth/connections/github/secrets`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ secrets: { PASSWORD_HASH: 'x' } }),
        },
      );
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('AUTH_PASSWORD_HASH');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(envFile()).toContain(hash);
  });
});

/** alias, secret name, the reserved variable they spell. */
const SPELLINGS: [string, string, string][] = [
  ['auth', 'PASSWORD_HASH', 'AUTH_PASSWORD_HASH'],
  ['Auth', 'PASSWORD_SALT', 'AUTH_PASSWORD_SALT'],
  ['auth-password', 'HASH', 'AUTH_PASSWORD_HASH'],
  ['session', 'COOKIE_NAME', 'SESSION_COOKIE_NAME'],
  ['mcp', 'KEY_ALIAS', 'MCP_KEY_ALIAS'],
  ['log', 'LEVEL', 'LOG_LEVEL'],
  ['drawlatch', 'HOST', 'DRAWLATCH_HOST'],
  ['drawlatch-local', 'CALLER_KEYS_DIR', 'DRAWLATCH_LOCAL_CALLER_KEYS_DIR'],
  ['node', 'OPTIONS', 'NODE_OPTIONS'],
  ['node', 'TLS_REJECT_UNAUTHORIZED', 'NODE_TLS_REJECT_UNAUTHORIZED'],
  ['https', 'PROXY', 'HTTPS_PROXY'],
  ['no', 'PROXY', 'NO_PROXY'],
  ['ld', 'PRELOAD', 'LD_PRELOAD'],
  ['ssl', 'CERT_FILE', 'SSL_CERT_FILE'],
  ['tunnel', 'TRANSPORT_PROTOCOL', 'TUNNEL_TRANSPORT_PROTOCOL'],
];

describe.each(SPELLINGS)('caller %s with secret %s', (alias, name, key) => {
  const VALUE = 'daemon-owned-value';

  beforeEach(() => {
    process.env[key] = VALUE;
    fs.writeFileSync(getEnvFilePath(), `${key}=${VALUE}\n`);
    save({ [alias]: { connections: [connector(name).alias!] } }, [connector(name)]);
  });

  it('does not read or report the variable', () => {
    expect(resolvedSecrets(alias)).toEqual({});
    expect(isSecretSetForCaller(name, alias)).toBe(false);
  });

  it.each(['agent', 'admin'] as const)('is refused setting or deleting it (%s)', (origin) => {
    for (const value of ['replacement', '']) {
      expect(() => setSecrets(alias, { [name]: value, OK_NAME: 'fine' }, origin)).toThrow(
        new RegExp(`"${name}".*${key}.*reserved`),
      );
    }
    expect(process.env[key]).toBe(VALUE);
    // Nothing else in the call was written either.
    expect(envFile()).toBe(`${key}=${VALUE}\n`);
  });

  it('leaves it in place when the caller is deleted', () => {
    const cfg = loadRemoteConfig();
    cfg.callers[alias].env = { [name]: `\${${key}}` };
    saveRemoteConfig(cfg);
    deleteCaller(alias);
    expect(process.env[key]).toBe(VALUE);
    expect(envFile()).toContain(`${key}=${VALUE}`);
  });

  it('is named in the boot log', () => {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(' '));
    try {
      createApp({ ownKeys: generateKeyBundle(), authorizedPeers: [] });
    } finally {
      console.error = orig;
    }
    const line = errors.find((e) => e.includes(key) && e.includes('reserved'));
    expect(line).toContain(`"${alias}"`);
    expect(line).not.toContain(VALUE);
  });
});

describe('the list', () => {
  it('covers every variable the source reads directly', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const files = fs
      .readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('e2e'))
      .map((f) => path.join(root, 'src', f));
    files.push(path.join(root, 'bin/drawlatch.js'));
    const read = new Set<string>();
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      // `process.env.X`, `env.X` on a passed-in environment, and `process.env['X']`.
      for (const m of text.matchAll(/\benv(?:\.|\[['"])([A-Z][A-Z0-9_]*)\b/g)) read.add(m[1]);
    }
    expect(read.size).toBeGreaterThan(10);
    expect([...read].filter((key) => !isReservedEnvKey(key))).toEqual([]);
  });
});

describe('other ways to name a reserved variable', () => {
  it('deleting one of two overlapping callers does not clear it', () => {
    process.env.AUTH_PASSWORD_HASH = 'h';
    fs.writeFileSync(getEnvFilePath(), 'AUTH_PASSWORD_HASH=h\nAUTH_PASSWORD_OTHER=x\n');
    save({ auth: { connections: [] }, 'auth-password': { connections: [] } });
    const result = deleteCaller('auth-password');
    expect(result.clearedEnvVars ?? []).not.toContain('AUTH_PASSWORD_HASH');
    deleteCaller('auth');
    expect(process.env.AUTH_PASSWORD_HASH).toBe('h');
    expect(envFile()).toContain('AUTH_PASSWORD_HASH=h');
  });

  it('an env mapping cannot delete PATH or HOME, in any letter case', () => {
    process.env.https_proxy = 'http://p';
    save({
      x: { connections: [], env: { A: '${PATH}', B: '${HOME}', C: '${https_proxy}' } },
    });
    const { PATH, HOME } = process.env;
    expect(isSecretSetForCaller('A', 'x', { A: '${PATH}' })).toBe(false);
    deleteCaller('x');
    expect(process.env.PATH).toBe(PATH);
    expect(process.env.HOME).toBe(HOME);
    expect(process.env.https_proxy).toBe('http://p');
  });

  it('an ordinary secret of a caller with such an alias still works', async () => {
    save({ auth: { connections: [connector('GITHUB_TOKEN').alias!] } }, [
      connector('GITHUB_TOKEN'),
    ]);
    await setSecrets('auth', { GITHUB_TOKEN: 'gh-value' });
    expect(resolvedSecrets('auth')).toEqual({ GITHUB_TOKEN: 'gh-value' });
    expect(getConfigDir()).toBe(dir);
  });
});
