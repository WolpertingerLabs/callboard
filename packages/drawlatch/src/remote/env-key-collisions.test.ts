/**
 * Distinct prefixes can still produce one full env var: caller `a` with
 * secret `B_TOKEN` and caller `a-b` with secret `TOKEN` both mean `A_B_TOKEN`.
 * Creating a caller whose prefix overlaps an existing one is refused on every
 * path, in either direction. In a config that already has such a pair, every
 * var under the longer prefix belongs to neither caller: neither reads, sets
 * or deletes it, whether or not anyone claims it yet. Separately, a var two
 * callers claim (through connections or `env` references) belongs to neither,
 * and a change that would create one is refused.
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
  callerCollisionProblems,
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

const A_VALUE = 'hand-set-for-a-as-B_TOKEN';
const ENV_KEYS = [
  'A_B_TOKEN',
  'A_B_STRAY',
  'A_GITHUB_TOKEN',
  'A_B_GITHUB_TOKEN',
  'P_TOKEN',
  'ALICE_GITHUB_TOKEN',
  'ALICEWORK_GITHUB_TOKEN',
  'BOB_GITHUB_TOKEN',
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

/** Write the file directly, as a hand edit or an older drawlatch would have. */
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
    ingestorManager: {
      stopOne: () => Promise.resolve(),
      secretsEdited: () => Promise.resolve(),
    } as unknown as IngestorManager,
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
  it('a connection secret and an env reference each claim their full key', () => {
    const cfg = config({
      a: { connections: ['btok'] },
      x: { connections: [], env: { FOO: '${A_B_TOKEN}' } },
    });
    const { owners, conflicts } = envKeyOwnership(cfg);
    expect(owners.get('A_B_TOKEN')).not.toBe('a');
    expect(conflicts).toEqual([{ key: 'A_B_TOKEN', aliases: ['a', 'x'] }]);
  });

  it('a literal env value overrides the connection secret and claims nothing', () => {
    const cfg = config({ a: { connections: ['btok'], env: { B_TOKEN: 'literal' } } });
    expect(envKeyOwnership(cfg).owners.has('A_B_TOKEN')).toBe(false);
  });
});

describe('creating a caller whose prefix overlaps an existing one', () => {
  function unchanged(aliases: string[]): void {
    expect(Object.keys(loadRemoteConfig().callers).sort()).toEqual(aliases);
  }

  it('a-b next to a is refused on every bootstrap path, even with nothing claimed', () => {
    // The reviewer's read repro: A_B_TOKEN hand-set for `a`, whose btok isn't enabled yet.
    saveRemoteConfig(config({ default: { connections: [] }, a: { connections: [] } }));
    process.env.A_B_TOKEN = A_VALUE;
    expect(() => createCallerWithKeys('a-b', { connections: ['tok'] })).toThrow(
      /overlapping secret prefix/,
    );
    expect(() => issueCallerBundle({ alias: 'a-b', endpointUrl: 'http://x' })).toThrow(
      /overlapping secret prefix/,
    );
    expect(() => issueLocalCaller({ alias: 'A_b', keysDir: path.join(dir, 'cb') })).toThrow(
      /overlapping secret prefix/,
    );
    unchanged(['a', 'default']);
    expect(fs.existsSync(path.join(getCallerKeysDir(), 'a-b'))).toBe(false);
  });

  it('a next to a-b is refused too (the other direction)', () => {
    saveRemoteConfig(config({ default: { connections: [] }, 'a-b': { connections: [] } }));
    expect(() => createCallerWithKeys('a', { connections: [] })).toThrow(
      /overlapping secret prefix/,
    );
    unchanged(['a-b', 'default']);
  });

  it('an overlapping key directory name counts, as generate-keys already did', () => {
    saveRemoteConfig(config({ default: { connections: [] } }));
    fs.mkdirSync(path.join(getCallerKeysDir(), 'Carol'), { recursive: true });
    expect(() => createCallerWithKeys('carol')).toThrow(/"Carol" already exists/);
    unchanged(['default']);
  });

  describe.skipIf(!built)('CLI', () => {
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), ...args], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });

    it('issue-caller and generate-keys refuse both directions', () => {
      saveRemoteConfig(config({ default: { connections: [] }, a: { connections: [] } }));
      let r = cli('issue-caller', 'a-b', '-o', path.join(dir, 'b.json'));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('overlapping secret prefix');
      r = cli('generate-keys', 'caller', 'a-b');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('overlapping secret prefix');
      saveRemoteConfig(config({ default: { connections: [] }, 'a-b': { connections: [] } }));
      r = cli('generate-keys', 'caller', 'a');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('overlapping secret prefix');
      expect(fs.existsSync(path.join(getCallerKeysDir(), 'a'))).toBe(false);
    });
  });

  describe('admin API', () => {
    let server: Server;
    let url: string;
    let cookie: string;

    beforeEach(async () => {
      saveRemoteConfig(config({ default: { connections: [] }, a: { connections: [] } }));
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

    it('POST /api/admin/callers and …/issue are 409', async () => {
      expect((await send('POST', '/api/admin/callers', { alias: 'a-b' })).status).toBe(409);
      expect(
        (await send('POST', '/api/admin/callers/a_b/issue', { endpointUrl: 'http://x' })).status,
      ).toBe(409);
      unchanged(['a', 'default']);
    });

    it('setting a secret in a shared namespace is 409', async () => {
      writeRaw({ a: { connections: [] }, 'a-b': { connections: [] } });
      const res = await send('PUT', '/api/admin/callers/a-b/connections/tok/secrets', {
        secrets: { TOKEN: 'x' },
      });
      expect(res.status).toBe(409);
      expect(envFile()).not.toContain('A_B_TOKEN');
    });
  });
});

describe('an overlapping pair already in the config', () => {
  beforeEach(() => {
    process.env.A_B_TOKEN = A_VALUE;
    process.env.A_GITHUB_TOKEN = 'a-github';
    fs.writeFileSync(getEnvFilePath(), `A_B_TOKEN=${A_VALUE}\nA_GITHUB_TOKEN=a-github\n`);
  });

  for (const order of [
    ['a', 'a-b'],
    ['a-b', 'a'],
  ]) {
    describe(`listed ${order.join(', ')}`, () => {
      beforeEach(() => {
        const callers: Record<string, CallerConfig> = {
          a: { connections: ['btok', 'github'] },
          'a-b': { connections: ['tok'] },
        };
        writeRaw(Object.fromEntries(order.map((k) => [k, callers[k]])));
      });

      it('neither caller reads the shared var (read repro)', () => {
        expect(resolved('a-b', 'tok', 'TOKEN')).toBeUndefined();
        expect(resolved('a', 'btok', 'B_TOKEN')).toBeUndefined();
        expect(isSecretSetForCaller('TOKEN', 'a-b')).toBe(false);
        expect(isSecretSetForCaller('B_TOKEN', 'a')).toBe(false);
      });

      it("a keeps its vars outside a-b's namespace", () => {
        expect(resolved('a', 'github', 'GITHUB_TOKEN')).toBe('a-github');
      });

      it('neither caller sets or deletes it (overwrite repro), on any path', () => {
        for (const [alias, name] of [
          ['a-b', 'TOKEN'],
          ['a', 'B_TOKEN'],
          ['a-b', 'NEW_ONE'],
          ['a', 'B_NEW_ONE'],
        ]) {
          for (const value of ['attacker', '']) {
            expect(() => setCallerSecrets({ [name]: value }, alias, loadRemoteConfig())).toThrow(
              /already used by another caller, or could be/,
            );
          }
        }
        expect(() =>
          toolHandlers.set_secrets({ secrets: { TOKEN: 'attacker' } }, [], agentContext('a-b')),
        ).toThrow(/already used by another caller/);
        expect(process.env.A_B_TOKEN).toBe(A_VALUE);
        expect(envFile()).toContain(A_VALUE);
      });

      it('is logged as an error naming both, and the daemon still starts', () => {
        const errors: string[] = [];
        const orig = console.error;
        console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
        try {
          expect(createApp({ ownKeys: generateKeyBundle(), authorizedPeers: [] })).toBeTruthy();
        } finally {
          console.error = orig;
        }
        const line = errors.find((e) => e.includes('have overlapping secret prefixes'));
        expect(line).toContain(`"${order[0]}" and "${order[1]}"`);
        expect(line).toContain('A_B_*');
        expect(line).toContain('Rename one of them');
      });
    });
  }

  it('deleting a clears every contested var, so a-b reads nothing (rename repro)', () => {
    process.env.A_B_STRAY = 'hand-set-nobody-claims';
    process.env.Z_TOKEN = 'z-own';
    fs.writeFileSync(
      getEnvFilePath(),
      `A_B_TOKEN=${A_VALUE}\nA_B_STRAY=hand-set-nobody-claims\nA_GITHUB_TOKEN=a-github\nZ_TOKEN=z-own\n`,
    );
    writeRaw({
      a: { connections: ['btok'], env: { B_TOKEN: '${A_B_TOKEN}' } },
      'a-b': { connections: ['tok'] },
      z: { connections: ['tok'] },
    });
    const out: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ['log', 'warn', 'error'] as const) {
      console[k] = (...args: unknown[]) => void out.push(args.map(String).join(' '));
    }
    let result: ReturnType<typeof deleteCaller>;
    try {
      result = deleteCaller('a');
    } finally {
      Object.assign(console, orig);
    }
    expect(result.clearedEnvVars).toEqual(['A_B_STRAY', 'A_B_TOKEN']);
    // Names only, never values, in the result and the log.
    expect(JSON.stringify(result)).not.toContain(A_VALUE);
    expect(out.join('\n')).toContain('A_B_STRAY, A_B_TOKEN');
    expect(out.join('\n')).not.toContain(A_VALUE);
    expect(out.join('\n')).not.toContain('hand-set-nobody-claims');

    expect(resolved('a-b', 'tok', 'TOKEN')).toBeUndefined();
    expect(isSecretSetForCaller('TOKEN', 'a-b')).toBe(false);
    expect(process.env.A_B_TOKEN).toBeUndefined();
    expect(process.env.A_B_STRAY).toBeUndefined();
    expect(envFile()).not.toContain('A_B_');
    // Other callers' vars, and a's own var outside the overlap, aren't touched.
    expect(envFile()).toContain('Z_TOKEN=z-own');
    expect(envFile()).toContain('A_GITHUB_TOKEN=a-github');
    expect(resolved('z', 'tok', 'TOKEN')).toBe('z-own');
    Reflect.deleteProperty(process.env, 'Z_TOKEN');
  });

  it('three levels: deleting the middle caller clears only what is no longer contested', () => {
    process.env.A_B_X = 'ab-x';
    process.env.A_B_C_TOKEN = 'abc';
    fs.writeFileSync(getEnvFilePath(), 'A_B_X=ab-x\nA_B_C_TOKEN=abc\n');
    writeRaw({
      a: { connections: [] },
      'a-b': { connections: [] },
      'a-b-c': { connections: ['tok'] },
    });
    const result = deleteCaller('a-b');
    // A_B_TOKEN (from beforeEach) and A_B_X were contested only by a and a-b;
    // A_B_C_* is still contested by a and a-b-c.
    expect(result.clearedEnvVars).toEqual(['A_B_TOKEN', 'A_B_X']);
    expect(process.env.A_B_X).toBeUndefined();
    expect(process.env.A_B_C_TOKEN).toBe('abc');
    expect(envFile()).toContain('A_B_C_TOKEN=abc');
    expect(callerCollisionProblems(loadRemoteConfig().callers)).toEqual([
      expect.stringContaining('Callers "a" and "a-b-c"'),
    ]);
    expect(resolved('a-b-c', 'tok', 'TOKEN')).toBeUndefined();
    expect(() => setCallerSecrets({ B_C_TOKEN: 'x' }, 'a', loadRemoteConfig())).toThrow(
      /already used by another caller/,
    );
    for (const k of ['A_B_X', 'A_B_C_TOKEN']) Reflect.deleteProperty(process.env, k);
  });

  it('if .env cannot be rewritten, the delete is refused and the block stays', () => {
    writeRaw({ a: { connections: ['btok'] }, 'a-b': { connections: ['tok'] } });
    // Neither the file nor its directory writable: writeFileAtomic has no way in.
    fs.chmodSync(getEnvFilePath(), 0o400);
    fs.chmodSync(dir, 0o500);
    try {
      expect(() => deleteCaller('a')).toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.chmodSync(getEnvFilePath(), 0o600);
    }
    expect(Object.keys(loadRemoteConfig().callers).sort()).toEqual(['a', 'a-b']);
    expect(resolved('a-b', 'tok', 'TOKEN')).toBeUndefined();
    expect(envFile()).toContain(A_VALUE);
  });
});

describe('a var two callers claim', () => {
  // `q`'s env names P_TOKEN; `p`'s `tok` connection would claim it as TOKEN.
  beforeEach(() => {
    process.env.P_TOKEN = 'p-token';
  });

  it('already in the config: belongs to neither, logged at startup', () => {
    writeRaw({
      p: { connections: ['tok'] },
      q: { connections: [], env: { FOO: '${P_TOKEN}' } },
    });
    expect(resolved('p', 'tok', 'TOKEN')).toBeUndefined();
    expect(isSecretSetForCaller('FOO', 'q', loadRemoteConfig().callers.q.env)).toBe(false);
    expect(() => setCallerSecrets({ TOKEN: 'x' }, 'p', loadRemoteConfig())).toThrow(
      /already used by another caller/,
    );
    expect(envKeyConflictProblems(loadRemoteConfig())).toEqual([
      expect.stringContaining('Callers "p", "q" all use the secret env var P_TOKEN'),
    ]);
  });

  it('enabling the connection that would claim it is refused (agent path)', async () => {
    saveRemoteConfig(
      config({ p: { connections: [] }, q: { connections: [], env: { FOO: '${P_TOKEN}' } } }),
    );
    await expect(
      toolHandlers.set_connection_enabled(
        { connection: 'tok', enabled: true },
        [],
        agentContext('p'),
      ),
    ).rejects.toThrow(/already used by another caller/);
    expect(loadRemoteConfig().callers.p.connections).toEqual([]);
  });

  it('an env reference onto a var another caller uses is refused on save', () => {
    saveRemoteConfig(config({ p: { connections: ['tok'] }, q: { connections: [] } }));
    const cfg = loadRemoteConfig();
    cfg.callers.q.env = { STOLEN: '${P_TOKEN}' };
    expect(() => saveRemoteConfig(cfg)).toThrow(/already used by another caller/);
    expect(loadRemoteConfig().callers.q.env).toBeUndefined();
    expect(resolved('p', 'tok', 'TOKEN')).toBe('p-token');
  });
});

describe('aliases whose prefixes do not overlap are unaffected (positive control)', () => {
  it('alice, alicework and bob, created in any order, keep their own secrets', () => {
    for (const order of [
      ['alice', 'alicework', 'bob'],
      ['bob', 'alicework', 'alice'],
    ]) {
      saveRemoteConfig(config({ default: { connections: ['github'] } }));
      for (const alias of order) createCallerWithKeys(alias);
      for (const alias of order) {
        const cfg = loadRemoteConfig();
        setCallerSecrets({ GITHUB_TOKEN: `${alias}-token` }, alias, cfg);
        saveRemoteConfig(cfg);
      }
      const cfg = loadRemoteConfig();
      expect(envKeyConflictProblems(cfg)).toEqual([]);
      for (const alias of order) {
        expect(resolved(alias, 'github', 'GITHUB_TOKEN')).toBe(`${alias}-token`);
        expect(isSecretSetForCaller('GITHUB_TOKEN', alias, cfg.callers[alias].env)).toBe(true);
      }
      // Deleting a caller that overlaps nobody clears only its own vars.
      const [first, ...others] = order;
      expect(deleteCaller(first).clearedEnvVars).toBeUndefined();
      expect(envFile()).not.toContain(`${first}-token`);
      for (const alias of others) {
        expect(resolved(alias, 'github', 'GITHUB_TOKEN')).toBe(`${alias}-token`);
        expect(envFile()).toContain(`${alias}-token`);
      }
      for (const alias of others) deleteCaller(alias);
      for (const k of ENV_KEYS) Reflect.deleteProperty(process.env, k);
    }
  });
});
