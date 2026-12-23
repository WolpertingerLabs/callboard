/**
 * `drawlatch doctor` runs from bin/drawlatch.js, which imports dist/, so this
 * test needs `npm run build` first (CI builds before testing) and is skipped
 * without it.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = fs.existsSync(path.join(repoRoot, 'dist/shared/config.js'));

describe.skipIf(!built)('drawlatch doctor', () => {
  it('fails the withheld-secrets check for an affected custom connector and exits 1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'remote.config.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: 1, // nothing listens here: the health check fails fast
          rateLimitPerMinute: 60,
          callers: {},
          connectors: [
            {
              alias: 'legacy',
              description: 'Use ?key=${API_KEY}',
              headers: { 'X-Api-Key': '${API_KEY}' },
              secrets: { API_KEY: '${API_KEY}' },
              allowedEndpoints: ['https://api.example.com/**'],
            },
          ],
        }),
      );
      const run = spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), 'doctor'], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(run.stdout).toMatch(/Connector "legacy": withheld secrets\s+FAIL/);
      expect(run.stdout).toContain('add "API_KEY" to the connector\'s placeholderSecrets');
      expect(run.status).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Run `drawlatch doctor` against a temp config dir holding `config`. */
  function doctor(config: Record<string, unknown>, command = 'doctor') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
    try {
      fs.writeFileSync(path.join(dir, 'remote.config.json'), JSON.stringify(config));
      const env: NodeJS.ProcessEnv = { ...process.env, MCP_CONFIG_DIR: dir };
      for (const k of Object.keys(env)) if (k.includes('GOOGLE_')) Reflect.deleteProperty(env, k);
      return spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), command], {
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  describe('1Password', () => {
    const REF = 'op://Drawlatch/GitHub/token';
    const config = (env: Record<string, string>) => ({
      host: '127.0.0.1',
      port: 1,
      rateLimitPerMinute: 60,
      callers: { alice: { connections: ['github'], env } },
    });
    /** Doctor's 1Password lines, with this `.env` and lookup record. */
    function lines(env: Record<string, string>, dotenv = '', state?: unknown) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
      try {
        fs.writeFileSync(path.join(dir, 'remote.config.json'), JSON.stringify(config(env)));
        fs.writeFileSync(path.join(dir, '.env'), dotenv);
        const file = path.join(dir, 'data/onepassword.json');
        if (state !== undefined) {
          fs.mkdirSync(path.dirname(file));
          fs.writeFileSync(file, typeof state === 'string' ? state : JSON.stringify(state));
        }
        const run = spawnSync(
          process.execPath,
          [path.join(repoRoot, 'bin/drawlatch.js'), 'doctor'],
          { env: { ...process.env, MCP_CONFIG_DIR: dir }, encoding: 'utf8', timeout: 30_000 },
        );
        // Offline: it never makes a lookup, so never writes the record.
        if (state === undefined) expect(fs.existsSync(file)).toBe(false);
        return run.stdout + run.stderr;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    const record = (r: unknown) => ({
      version: 1,
      lookups: [],
      rateLimits: 0,
      references: { [REF]: r },
    });
    const TOKEN = 'OP_SERVICE_ACCOUNT_TOKEN=ops_token-canary\n';

    it('says nothing without a token or a reference', () => {
      expect(lines({ GITHUB_TOKEN: 'plain' })).not.toMatch(/1Password|op:\/\//i);
    });

    it('asks for the token, and shows a reference not looked up yet', () => {
      const out = lines({ GITHUB_TOKEN: REF });
      expect(out).toMatch(/1Password token \(OP_SERVICE_ACCOUNT_TOKEN\)\s+FAIL/);
      expect(out).toMatch(/1Password SDK \(@1password\/sdk\)\s+PASS/);
      expect(out).toMatch(/alice\/github: GITHUB_TOKEN\s+not looked up yet\n\s+op:\/\/Drawlatch/);
    });

    it('reports a loaded, a stale and a failed reference, never the token', () => {
      const at = Date.parse('2026-01-01T00:00:00Z');
      const ok = lines({ GITHUB_TOKEN: REF }, TOKEN, record({ state: 'ok', loadedAt: at }));
      expect(ok).toMatch(/1Password token \(OP_SERVICE_ACCOUNT_TOKEN\)\s+PASS/);
      expect(ok).toContain(`${REF} (read 2026-01-01T00:00:00.000Z)`);
      const stale = lines(
        { GITHUB_TOKEN: REF },
        TOKEN,
        record({ state: 'stale', code: 'auth_failed', loadedAt: at, triedAt: at }),
      );
      expect(stale).toContain('1Password refused the service account token');
      expect(stale).toContain('still uses the value read 2026-01-01');
      const failed = lines(
        { GITHUB_TOKEN: REF },
        TOKEN,
        record({ state: 'failed', code: 'not_found' }),
      );
      expect(failed).toMatch(/no such vault, item or field.*This connection is unavailable/);
      expect(ok + stale + failed).not.toContain('token-canary');
    });

    it('reports a malformed reference and a damaged record without quoting either', () => {
      const out = lines({ GITHUB_TOKEN: 'op://pasted-canary' }, TOKEN, '{"version": state-canary');
      expect(out).toContain('github secret GITHUB_TOKEN is not a valid 1Password reference');
      expect(out).toMatch(/1Password lookup record \(data\/onepassword.json\)\s+FAIL/);
      expect(out).not.toContain('-canary');
    });
  });

  it('checks the google credentials of the mode each caller selects, and dropped connections', () => {
    const run = doctor({
      host: '127.0.0.1',
      port: 1,
      rateLimitPerMinute: 60,
      callers: {
        household: {
          connections: ['google'],
          google: { auth: 'user', services: { sheets: 'edit' } },
        },
        mail: {
          connections: ['google'],
          google: {
            auth: 'service-account',
            subject: 'alice@example.com',
            services: { gmail: 'read' },
          },
        },
        broken: {
          connections: ['google'],
          google: { auth: 'user', services: { drive: 'full' } },
        },
        stale: { connections: ['github', 'google-sheetz'] },
        migrated: { connections: ['github', 'google-docs-sa'] },
      },
    });
    expect(run.stdout).toMatch(/household\/google: GOOGLE_OAUTH_REFRESH_TOKEN\s+FAIL/);
    expect(run.stdout).not.toMatch(/household\/google: GOOGLE_SERVICE_ACCOUNT_KEY/);
    expect(run.stdout).toMatch(/mail\/google: GOOGLE_SERVICE_ACCOUNT_KEY\s+FAIL/);
    expect(run.stdout).not.toMatch(/mail\/google: GOOGLE_OAUTH/);
    expect(run.stdout).toMatch(/broken\/google: dropped\s+FAIL/);
    // The block is the problem: no secret FAILs that send the operator elsewhere.
    expect(run.stdout).not.toMatch(/broken\/google: GOOGLE_/);
    expect(run.stdout).toContain('-> google.services.drive: "full" is not offered');
    expect(run.stdout).toMatch(/Caller "stale": config\s+FAIL/);
    expect(run.stdout).toContain('-> Unknown connection "google-sheetz"');
    expect(run.stdout).toMatch(/migrated\/google-docs-sa: dropped\s+FAIL/);
    expect(run.stdout).toContain(
      '-> Connection "google-docs-sa" was removed: use "google" with callers.migrated.google.services.docs = "edit" (auth "service-account"). See CONNECTIONS.md → Google.',
    );
    expect(run.status).toBe(1);
  });

  it('reports a secret whose env var is reserved', () => {
    const run = doctor({
      host: '127.0.0.1',
      port: 1,
      rateLimitPerMinute: 60,
      callers: { log: { connections: ['levels'] } },
      connectors: [
        {
          alias: 'levels',
          secrets: { LEVEL: '${LEVEL}' },
          allowedEndpoints: ['https://api.example.com/**'],
        },
      ],
    });
    expect(run.stdout).toMatch(/Reserved env var\s+FAIL/);
    expect(run.stdout).toContain('Caller "log": its secret LEVEL would be the env var LOG_LEVEL');
  });

  it('config shows a dropped google, and an unknown name as unknown, not as a custom connector', () => {
    const run = doctor(
      {
        host: '127.0.0.1',
        port: 1,
        rateLimitPerMinute: 60,
        callers: {
          nogoogle: { connections: ['google', 'github'] },
          broken: {
            connections: ['google'],
            google: { auth: 'user', services: { drive: 'full' } },
          },
          ok: { connections: ['google'], google: { auth: 'user', services: { docs: 'edit' } } },
          stale: { connections: ['github', 'google-sheetz', 'google-docs'] },
        },
      },
      'config',
    );
    expect(run.stdout).toMatch(
      /nogoogle[\s\S]*google: dropped: connection "google" needs callers\.nogoogle\.google/,
    );
    expect(run.stdout).toMatch(/broken[\s\S]*google: dropped: google\.services\.drive: "full"/);
    expect(run.stdout).toContain('google: GOOGLE_OAUTH_CLIENT_ID: NOT SET');
    expect(run.stdout).toContain(
      'google-sheetz: unknown connection (neither a built-in template nor a custom connector)',
    );
    expect(run.stdout).not.toContain('google-sheetz (custom connector)');
    expect(run.stdout).toContain('google-docs: Connection "google-docs" was removed');
  });
  it('fails the caller-keys check for a symlinked caller key dir', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-outside-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'remote.config.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: 1,
          rateLimitPerMinute: 60,
          callers: { linked: { connections: [] } },
        }),
      );
      fs.writeFileSync(path.join(outside, 'signing.pub.pem'), 'x');
      fs.writeFileSync(path.join(outside, 'exchange.pub.pem'), 'x');
      fs.mkdirSync(path.join(dir, 'keys', 'callers'), { recursive: true });
      fs.symlinkSync(outside, path.join(dir, 'keys', 'callers', 'linked'));
      const run = spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), 'doctor'], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(run.stdout).toMatch(/Caller keys for "linked"\s+FAIL/);
      expect(run.stdout).toContain(
        'unsafe caller key path: replace keys/callers/linked with a real directory',
      );
      expect(run.stdout).toContain('then run: drawlatch generate-keys caller linked');
      expect(run.status).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
  it('says to remove the dir first when a private key is there but a public key is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'remote.config.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: 1,
          rateLimitPerMinute: 60,
          callers: { half: { connections: [] }, pubonly: { connections: [] } },
        }),
      );
      fs.mkdirSync(path.join(dir, 'keys', 'callers', 'half'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'keys', 'callers', 'half', 'signing.key.pem'), 'x');
      fs.mkdirSync(path.join(dir, 'keys', 'callers', 'pubonly'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'keys', 'callers', 'pubonly', 'exchange.pub.pem'), 'x');
      const run = spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), 'doctor'], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(run.stdout).toContain(
        'keys/callers/half/ holds a private key but not both public keys: remove that directory, then run: drawlatch generate-keys caller half',
      );
      expect(run.stdout).toContain('-> Run: drawlatch generate-keys caller pubonly');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
