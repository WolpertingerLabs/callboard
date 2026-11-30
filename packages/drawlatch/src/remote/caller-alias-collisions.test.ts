/**
 * Caller aliases that normalize to one env prefix (`my-team` / `my_team`,
 * `Alice` / `alice`) would share and overwrite each other's secrets. Creation
 * refuses them on every path; a config that already has such a pair keeps the
 * prefix for the first caller only, and the later one gets no prefixed secrets
 * and can't write any.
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
  callerEnvPrefix,
  collidingCallerAlias,
  getCallerKeysDir,
  getEnvFilePath,
  getServerKeysDir,
  getRemoteConfigPath,
  overlappingCallerPairs,
  loadRemoteConfig,
  resolveCallerRoutes,
  resolveRoutes,
  resolveSecrets,
  saveRemoteConfig,
  type RemoteServerConfig,
} from '../shared/config.js';
import { isSecretSetForCaller, setCallerSecrets } from '../shared/env-utils.js';
import { generateKeyBundle, saveKeyBundle } from '../shared/crypto/keys.js';
import {
  createCallerWithKeys,
  deleteCaller,
  issueCallerBundle,
  issueLocalCaller,
} from './caller-bootstrap.js';
import { createApp } from './server.js';
import { hashPassword, generateSalt } from '../auth/password.js';
import { SESSION_COOKIE_NAME } from '../auth/auth.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = fs.existsSync(path.join(repoRoot, 'dist/cli/generate-keys.js'));

const SHARED_TOKEN = 'token-both-callers-could-have-written';
const ENV_KEYS = ['MY_TEAM_GITHUB_TOKEN', 'ALICE_GITHUB_TOKEN', 'BOB_GITHUB_TOKEN'];

let dir: string;

function writeConfig(callers: RemoteServerConfig['callers']): void {
  saveRemoteConfig({ host: '127.0.0.1', port: 0, callers, rateLimitPerMinute: 60 });
}

/** The GITHUB_TOKEN the caller's github route resolves to, if any. */
function githubToken(alias: string): string | undefined {
  const config = loadRemoteConfig();
  const caller = config.callers[alias];
  const routes = resolveRoutes(
    resolveCallerRoutes(config, alias),
    resolveSecrets(caller.env ?? {}),
    alias,
  );
  return routes[0]?.secrets.GITHUB_TOKEN;
}

function envFile(): string {
  return fs.existsSync(getEnvFilePath()) ? fs.readFileSync(getEnvFilePath(), 'utf8') : '';
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-alias-collide-'));
  process.env.MCP_CONFIG_DIR = dir;
  saveKeyBundle(generateKeyBundle(), getServerKeysDir());
});

afterEach(() => {
  for (const k of ENV_KEYS) Reflect.deleteProperty(process.env, k);
  delete process.env.MCP_CONFIG_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  loadRemoteConfig(); // reset the current-config state to a config without collisions
});

describe('alias normalization helpers', () => {
  it('maps case and -/_ variants to one prefix', () => {
    expect(callerEnvPrefix('my-team')).toBe('MY_TEAM');
    expect(callerEnvPrefix('my_team')).toBe('MY_TEAM');
    expect(callerEnvPrefix('Alice')).toBe(callerEnvPrefix('alice'));
  });

  it('finds a colliding existing caller, but not the alias itself', () => {
    const callers = { 'my-team': {}, bob: {} };
    expect(collidingCallerAlias('my_team', callers)).toBe('my-team');
    expect(collidingCallerAlias('MY-TEAM', callers)).toBe('my-team');
    expect(collidingCallerAlias('my-team', callers)).toBeUndefined();
    expect(collidingCallerAlias('team', callers)).toBeUndefined();
  });

  it('also finds an overlapping prefix in either direction, but not a mere string prefix', () => {
    expect(collidingCallerAlias('a-b', { a: {} })).toBe('a');
    expect(collidingCallerAlias('a', { a_b: {} })).toBe('a_b');
    expect(collidingCallerAlias('alicework', { alice: {} })).toBeUndefined();
  });

  it('lists every overlapping pair, in config order', () => {
    expect(overlappingCallerPairs({ alice: {}, Alice: {}, 'alice-x': {}, bob: {} })).toEqual([
      ['alice', 'Alice'],
      ['alice', 'alice-x'],
      ['Alice', 'alice-x'],
    ]);
  });
});

describe('creation refuses a colliding alias', () => {
  beforeEach(() => {
    writeConfig({
      default: { name: 'Default', connections: [] },
      'my-team': { name: 'Team', connections: [] },
      alice: { name: 'Alice', connections: [] },
    });
  });

  function unchanged(): void {
    expect(Object.keys(loadRemoteConfig().callers).sort()).toEqual(['alice', 'default', 'my-team']);
    expect(fs.existsSync(path.join(getCallerKeysDir(), 'my_team'))).toBe(false);
    expect(fs.existsSync(path.join(getCallerKeysDir(), 'Alice'))).toBe(false);
  }

  it('createCallerWithKeys', () => {
    expect(() => createCallerWithKeys('my_team')).toThrow(/"my-team" already exists/);
    expect(() => createCallerWithKeys('Alice')).toThrow(/"alice" already exists/);
    unchanged();
  });

  it('issueCallerBundle', () => {
    expect(() => issueCallerBundle({ alias: 'my_team', endpointUrl: 'http://x' })).toThrow(
      /already exists/,
    );
    expect(() => issueCallerBundle({ alias: 'Alice', endpointUrl: 'http://x' })).toThrow(
      /already exists/,
    );
    unchanged();
  });

  it('issueLocalCaller', () => {
    const keysDir = path.join(dir, 'callboard-keys');
    expect(() => issueLocalCaller({ alias: 'my_team', keysDir })).toThrow(/already exists/);
    expect(fs.existsSync(path.join(keysDir, 'callers', 'my_team'))).toBe(false);
    unchanged();
  });

  it('still re-issues an existing caller, and creates a distinct one', () => {
    expect(issueCallerBundle({ alias: 'my-team', endpointUrl: 'http://x' }).callerAlias).toBe(
      'my-team',
    );
    expect(createCallerWithKeys('other-team').alias).toBe('other-team');
  });

  describe('admin API', () => {
    let server: Server;
    let url: string;
    let cookie: string;

    beforeEach(async () => {
      const salt = generateSalt();
      process.env.AUTH_PASSWORD_HASH = await hashPassword('collide-pass', salt);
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
        body: JSON.stringify({ password: 'collide-pass' }),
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

    const post = (p: string, body: unknown) =>
      fetch(`${url}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      });

    it('POST /api/admin/callers is 409', async () => {
      const res = await post('/api/admin/callers', { alias: 'my_team' });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('"my-team"');
      unchanged();
    });

    it('POST /api/admin/callers/:alias/issue is 409', async () => {
      const res = await post('/api/admin/callers/Alice/issue', { endpointUrl: 'http://x' });
      expect(res.status).toBe(409);
      unchanged();
    });
  });

  describe.skipIf(!built)('CLI', () => {
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), ...args], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });

    it('issue-caller', () => {
      const r = cli('issue-caller', 'my_team', '-o', path.join(dir, 'b.json'));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('already exists');
      expect(fs.existsSync(path.join(dir, 'b.json'))).toBe(false);
      unchanged();
    });

    it('issue-caller --into', () => {
      const r = cli('issue-caller', 'Alice', '--into', path.join(dir, 'cb'));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('already exists');
      unchanged();
    });

    it('generate-keys caller, against config and against existing key directories', () => {
      let r = cli('generate-keys', 'caller', 'my_team');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('"my-team" already exists');
      // A key directory with no config entry counts too (as on a case-insensitive disk).
      fs.mkdirSync(path.join(getCallerKeysDir(), 'Carol'), { recursive: true });
      r = cli('generate-keys', 'caller', 'carol');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('"Carol" already exists');
      expect(fs.existsSync(path.join(getCallerKeysDir(), 'carol'))).toBe(false);
      unchanged();
      // Positive control.
      r = cli('generate-keys', 'caller', 'dave');
      expect(r.status).toBe(0);
    });
  });
});

describe('an existing collision at startup', () => {
  beforeEach(() => {
    // Written directly: saveRemoteConfig refuses a config with a contested key.
    // Both callers wrote MY_TEAM_GITHUB_TOKEN before creation refused them, so
    // nobody can tell whose value it is.
    fs.writeFileSync(
      getRemoteConfigPath(),
      JSON.stringify({
        host: '127.0.0.1',
        port: 0,
        rateLimitPerMinute: 60,
        callers: {
          'my-team': {
            name: 'First',
            connections: ['github'],
            env: { GITHUB_TOKEN: '${MY_TEAM_GITHUB_TOKEN}' },
          },
          my_team: {
            name: 'Second',
            connections: ['github'],
            selfManage: true,
            env: { GITHUB_TOKEN: '${MY_TEAM_GITHUB_TOKEN}' },
          },
        },
      }),
    );
    process.env.MY_TEAM_GITHUB_TOKEN = SHARED_TOKEN;
    fs.writeFileSync(getEnvFilePath(), `MY_TEAM_GITHUB_TOKEN=${SHARED_TOKEN}\n`);
    loadRemoteConfig();
  });

  it('is reported, naming both callers', () => {
    const problems = callerCollisionProblems(loadRemoteConfig().callers);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('Callers "my-team" and "my_team" differ only in letter case');
    expect(problems[0]).toContain('Rename one of them');
  });

  it('is logged as an error, and the daemon still starts', () => {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(' '));
    try {
      expect(createApp({ ownKeys: generateKeyBundle(), authorizedPeers: [] })).toBeTruthy();
    } finally {
      console.error = orig;
    }
    expect(errors.some((e) => e.includes('ERROR: Callers "my-team" and "my_team"'))).toBe(true);
  });

  it('gives the shared secrets to neither caller', () => {
    for (const alias of ['my-team', 'my_team']) {
      expect(githubToken(alias)).toBeUndefined();
      expect(
        isSecretSetForCaller('GITHUB_TOKEN', alias, loadRemoteConfig().callers[alias].env),
      ).toBe(false);
    }
  });

  it("refuses both callers' secret writes, leaving the value intact", () => {
    for (const alias of ['my-team', 'my_team']) {
      for (const value of ['attacker', '']) {
        expect(() => setCallerSecrets({ GITHUB_TOKEN: value }, alias, loadRemoteConfig())).toThrow(
          /already used by another caller/,
        );
      }
    }
    expect(process.env.MY_TEAM_GITHUB_TOKEN).toBe(SHARED_TOKEN);
    expect(envFile()).toContain(SHARED_TOKEN);
  });

  it('refuses to issue credentials for either caller', () => {
    for (const alias of ['my-team', 'my_team']) {
      expect(() => issueCallerBundle({ alias, endpointUrl: 'http://x' })).toThrow(
        /can't be issued credentials/,
      );
    }
    expect(() => issueLocalCaller({ alias: 'my_team', keysDir: path.join(dir, 'cb') })).toThrow(
      /can't be issued credentials/,
    );
    expect(fs.existsSync(path.join(getCallerKeysDir(), 'my_team'))).toBe(false);
  });

  it('deleting either caller clears the shared env vars, and the survivor gets nothing', () => {
    const result = deleteCaller('my_team');
    expect(result.clearedEnvVars).toEqual(['MY_TEAM_GITHUB_TOKEN']);
    expect(process.env.MY_TEAM_GITHUB_TOKEN).toBeUndefined();
    expect(envFile()).not.toContain(SHARED_TOKEN);
    expect(callerCollisionProblems(loadRemoteConfig().callers)).toEqual([]);
    expect(githubToken('my-team')).toBeUndefined();
    // The survivor's value can be entered again.
    const cfg = loadRemoteConfig();
    setCallerSecrets({ GITHUB_TOKEN: 'entered-again' }, 'my-team', cfg);
    saveRemoteConfig(cfg);
    expect(githubToken('my-team')).toBe('entered-again');
  });
});

describe('configs without collisions load unchanged (positive control)', () => {
  beforeEach(() => {
    writeConfig({
      alice: { name: 'Alice', connections: ['github'] },
      bob: { name: 'Bob', connections: ['github'] },
      'my-team': { name: 'Team', connections: ['github'] },
    });
    process.env.ALICE_GITHUB_TOKEN = 'alice-token';
    process.env.BOB_GITHUB_TOKEN = 'bob-token';
    process.env.MY_TEAM_GITHUB_TOKEN = 'team-token';
  });

  it("resolves, reports and writes each caller's own secrets", () => {
    expect(callerCollisionProblems(loadRemoteConfig().callers)).toEqual([]);
    expect(githubToken('alice')).toBe('alice-token');
    expect(githubToken('bob')).toBe('bob-token');
    expect(githubToken('my-team')).toBe('team-token');
    for (const a of ['alice', 'bob', 'my-team']) {
      expect(isSecretSetForCaller('GITHUB_TOKEN', a)).toBe(true);
    }
    const config = loadRemoteConfig();
    setCallerSecrets({ GITHUB_TOKEN: 'team-token-2' }, 'my-team', config);
    expect(process.env.MY_TEAM_GITHUB_TOKEN).toBe('team-token-2');
    expect(config.callers['my-team'].env).toEqual({ GITHUB_TOKEN: '${MY_TEAM_GITHUB_TOKEN}' });
  });
});
