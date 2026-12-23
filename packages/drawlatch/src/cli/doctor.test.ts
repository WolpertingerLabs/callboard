/**
 * `drawlatch doctor` runs from bin/drawlatch.js, which imports dist/, so this
 * test needs `npm run build` first (CI builds before testing) and is skipped
 * without it.
 */
import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
    const TOKEN = 'OP_SERVICE_ACCOUNT_TOKEN=ops_token-canary\n';
    const RUN = Date.parse('2026-01-01T00:00:00Z');
    /** What doctor finds. `running` is the startedAt a daemon answers with, if one does. */
    interface Setup {
      env?: Record<string, string>;
      dotenv?: string;
      state?: unknown;
      running?: number | null;
      shellToken?: string;
      prepare?: (dir: string) => void;
    }

    /** Doctor's output. Run without blocking, so that the fake daemon can answer it. */
    async function lines(setup: Setup): Promise<string> {
      const { env = { GITHUB_TOKEN: REF }, dotenv = TOKEN, state, running } = setup;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
      const daemon = http.createServer((_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'ok', startedAt: running ?? undefined }));
      });
      let port = 1; // nothing listens here
      if (running !== undefined) {
        await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve));
        ({ port } = daemon.address() as AddressInfo);
      }
      try {
        fs.writeFileSync(
          path.join(dir, 'remote.config.json'),
          JSON.stringify({
            host: '127.0.0.1',
            port,
            rateLimitPerMinute: 60,
            callers: { alice: { connections: ['github'], env } },
          }),
        );
        fs.writeFileSync(path.join(dir, '.env'), dotenv);
        const file = path.join(dir, 'data/onepassword.json');
        if (state !== undefined) {
          fs.mkdirSync(path.dirname(file));
          fs.writeFileSync(file, typeof state === 'string' ? state : JSON.stringify(state));
        }
        setup.prepare?.(dir);
        const child = spawn(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), 'doctor'], {
          env: {
            ...process.env,
            MCP_CONFIG_DIR: dir,
            ...(setup.shellToken && { OP_SERVICE_ACCOUNT_TOKEN: setup.shellToken }),
          },
          timeout: 30_000,
        });
        let out = '';
        child.stdout.on('data', (c: Buffer) => (out += c.toString()));
        child.stderr.on('data', (c: Buffer) => (out += c.toString()));
        await new Promise((resolve) => child.on('close', resolve));
        // Offline: it never makes a lookup, so never writes the record.
        if (state === undefined) expect(fs.existsSync(file)).toBe(false);
        expect(out).not.toContain('-canary');
        expect(out).not.toMatch(/never|undefined|NaN/);
        return out;
      } finally {
        daemon.closeAllConnections();
        daemon.close();
        fs.chmodSync(dir, 0o700);
        if (fs.existsSync(path.join(dir, 'data'))) fs.chmodSync(path.join(dir, 'data'), 0o700);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    const record = (r: unknown, over = {}) => ({
      version: 1,
      startedAt: RUN,
      lookups: [],
      rateLimits: 0,
      references: { [REF]: r },
      ...over,
    });
    const LINE = /alice\/github: GITHUB_TOKEN\s+(\w+)/;
    const verdict = (out: string) => LINE.exec(out)?.[1];

    it('says nothing without a reference, even with a token in the shell', async () => {
      const out = await lines({
        env: { GITHUB_TOKEN: 'plain' },
        dotenv: '',
        shellToken: 'not-a-service-account',
      });
      expect(out).not.toMatch(/1Password|op:\/\//i);
      expect(verdict(out)).toBe('PASS');
    });

    it('passes only a value the running daemon has', async () => {
      const ok = await lines({ state: record({ state: 'ok', loadedAt: RUN }), running: RUN });
      expect(ok).toMatch(/1Password token \(OP_SERVICE_ACCOUNT_TOKEN\)\s+PASS/);
      expect(ok).toMatch(/1Password SDK \(@1password\/sdk\)\s+PASS/);
      expect(verdict(ok)).toBe('PASS');
      expect(ok).toContain(`${REF} (read 2026-01-01T00:00:00.000Z)`);
      // The daemon restarted since: its memory is new, the record isn't.
      for (const over of [{ startedAt: RUN - 1 }, { startedAt: undefined }]) {
        const old = await lines({
          state: record({ state: 'ok', loadedAt: RUN }, over),
          running: RUN,
        });
        expect(verdict(old)).toBe('FAIL');
        expect(old).toContain('not looked up since the daemon started');
      }
      expect(verdict(await lines({ running: RUN }))).toBe('FAIL');
    });

    it('suggests a restart for a daemon from before this feature', async () => {
      const out = await lines({ running: null });
      expect(verdict(out)).toBe('FAIL');
      expect(out).toContain('older version. Run: drawlatch restart');
    });

    it('claims nothing while no daemon answers', async () => {
      const none = await lines({});
      expect(verdict(none)).toBe('unknown');
      expect(none).not.toContain('Last time');
      const before = await lines({ state: record({ state: 'ok', triedAt: RUN }) });
      expect(verdict(before)).toBe('unknown');
      expect(before).toContain('Last time: loaded (tried 2026-01-01T00:00:00.000Z)');
    });

    it('asks for a token that is missing, or is not a service account one', async () => {
      const failed = record({ state: 'failed', code: 'no_token' });
      const missing = await lines({ dotenv: '', state: failed, running: RUN });
      expect(missing).toMatch(/1Password token \(OP_SERVICE_ACCOUNT_TOKEN\)\s+FAIL/);
      expect(verdict(missing)).toBe('FAIL');
      expect(await lines({ dotenv: 'OP_SERVICE_ACCOUNT_TOKEN=wrong-canary\n' })).toMatch(
        /1Password token \(OP_SERVICE_ACCOUNT_TOKEN\)\s+FAIL/,
      );
    });

    it('says why one failed, and what still works', async () => {
      const stale = await lines({
        state: record({ state: 'stale', code: 'auth_failed', loadedAt: RUN, triedAt: RUN }),
        running: RUN,
      });
      expect(verdict(stale)).toBe('FAIL');
      expect(stale).toContain('1Password refused the service account token');
      expect(stale).toContain('still uses the earlier value (read 2026-01-01');
      const failed = await lines({
        state: record({ state: 'failed', code: 'not_found' }),
        running: RUN,
      });
      expect(failed).toMatch(/no such vault, item or field.*This connection is unavailable/);
    });

    it('shows when lookups resume', async () => {
      const at = Date.now() + 3_600_000;
      for (const over of [{ resumesAt: at }, { blockedUntil: at }]) {
        const out = await lines({
          state: record({ state: 'failed', code: 'budget_paused' }, over),
          running: RUN,
        });
        expect(out).toContain(`lookups resume at ${new Date(at).toISOString()}`);
      }
      const past = record({ state: 'ok', loadedAt: RUN }, { resumesAt: RUN });
      expect(await lines({ state: past, running: RUN })).not.toContain('resume');
    });

    it('reports a malformed reference and a damaged record without quoting either', async () => {
      const out = await lines({
        env: { GITHUB_TOKEN: '"op://pasted-canary"' },
        state: '{"version": state-canary',
      });
      expect(out).toContain('github secret GITHUB_TOKEN is not a valid 1Password reference');
      expect(out).toMatch(/1Password lookup record \(data\/onepassword.json\)\s+FAIL/);
      expect(LINE.test(out)).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)('reports a data directory it cannot write', async () => {
      const readOnly = await lines({
        state: record({ state: 'ok', loadedAt: RUN }),
        running: RUN,
        prepare: (dir) => {
          fs.chmodSync(path.join(dir, 'data/onepassword.json'), 0o400);
          fs.chmodSync(path.join(dir, 'data'), 0o500);
        },
      });
      expect(readOnly).toMatch(/1Password lookup record.*FAIL/);
      expect(readOnly).toContain('is not writable, so the daemon makes no lookup');
      // The daemon writes the file in place when only that is possible.
      const inPlace = await lines({
        state: record({ state: 'ok', loadedAt: RUN }),
        running: RUN,
        prepare: (dir) => fs.chmodSync(path.join(dir, 'data'), 0o500),
      });
      expect(inPlace).not.toContain('1Password lookup record');
      const uncreatable = await lines({ prepare: (dir) => fs.chmodSync(dir, 0o500) });
      expect(uncreatable).toContain('is not writable');
    });
  });

  it('fails a config it cannot parse, saying where and not what', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-doctor-'));
    try {
      for (const name of ['remote.config.json', 'proxy.config.json']) {
        fs.writeFileSync(path.join(dir, name), '{\n  "callers": secret-canary }');
      }
      const run = spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), 'doctor'], {
        env: { ...process.env, MCP_CONFIG_DIR: dir },
        encoding: 'utf8',
        timeout: 30_000,
      });
      for (const name of ['Remote config (remote', 'Proxy config (proxy']) {
        const at = run.stdout.indexOf(`${name}.config.json)`);
        expect(run.stdout.slice(at, at + 200)).toMatch(
          /^.*FAIL\n.*not valid JSON \(line 2, column 14\)/,
        );
      }
      expect(run.stdout + run.stderr).not.toContain('canary');
      expect(run.stdout).not.toContain('Run: drawlatch start');
      expect(run.status).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
