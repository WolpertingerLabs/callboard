/**
 * Credential files and directories are 0600/0700 whatever the umask, a rewrite
 * of a loose file ends 0600, and the startup repair tightens modes without
 * following links (secret-file.ts, remote/secret-inventory.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { repairSecretModes, writeSecretFile, ensureSecretDir } from './secret-file.js';
import { repairConfigDirSecretModes } from '../remote/secret-inventory.js';
import { saveRemoteConfig, getEnvFilePath, getRemoteConfigPath } from './config.js';
import { setEnvVars } from './env-utils.js';
import { updateEnvFile } from '../auth/env-writer.js';
import { generateKeyBundle, saveKeyBundle } from './crypto/index.js';
import { createSession } from '../auth/sessions.js';
import { issueLocalStreamToken, getLocalStreamTokenPath } from '../remote/local-token.js';

const mode = (p: string): number => fs.statSync(p).mode & 0o777;
const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

let root: string;
let configDir: string;
let previousUmask: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-secret-modes-'));
  // Not created yet: the writers below must create it themselves.
  configDir = path.join(root, 'config');
  process.env.MCP_CONFIG_DIR = configDir;
  previousUmask = process.umask(0o002);
});
afterEach(() => {
  process.umask(previousUmask);
  delete process.env.MCP_CONFIG_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('every inventory item is created owner-only under a permissive umask', () => {
  it('config dir, .env, remote config, keys, sessions and the event-stream token', () => {
    updateEnvFile({ ADMIN_TEST: 'x' });
    expect(mode(configDir)).toBe(0o700);
    expect(mode(getEnvFilePath())).toBe(0o600);
    setEnvVars({ DL_TEST_SECRET: 'y' });
    expect(mode(getEnvFilePath())).toBe(0o600);

    saveRemoteConfig({ host: '127.0.0.1', port: 1, rateLimitPerMinute: 1, callers: {} });
    expect(mode(getRemoteConfigPath())).toBe(0o600);

    const keyDir = path.join(configDir, 'keys', 'server');
    saveKeyBundle(generateKeyBundle(), keyDir);
    expect(mode(path.join(configDir, 'keys'))).toBe(0o700);
    expect(mode(keyDir)).toBe(0o700);
    expect(mode(path.join(keyDir, 'signing.key.pem'))).toBe(0o600);
    expect(mode(path.join(keyDir, 'exchange.key.pem'))).toBe(0o600);

    createSession(Date.now() + 60_000);
    expect(mode(path.join(configDir, 'data'))).toBe(0o700);
    expect(mode(path.join(configDir, 'data', 'sessions.json'))).toBe(0o600);

    issueLocalStreamToken(configDir);
    expect(mode(getLocalStreamTokenPath(configDir))).toBe(0o600);
  });

  it('a private key rewritten over a 0644 file ends 0600', () => {
    const keyDir = path.join(root, 'keys');
    saveKeyBundle(generateKeyBundle(), keyDir);
    fs.chmodSync(path.join(keyDir, 'signing.key.pem'), 0o644);
    saveKeyBundle(generateKeyBundle(), keyDir);
    expect(mode(path.join(keyDir, 'signing.key.pem'))).toBe(0o600);
    expect(mode(path.join(keyDir, 'signing.pub.pem'))).toBe(0o644);
  });

  it('creates every missing parent directory 0700', () => {
    const deep = path.join(root, 'a', 'b');
    ensureSecretDir(deep);
    expect(mode(path.join(root, 'a'))).toBe(0o700);
    expect(mode(deep)).toBe(0o700);
  });
});

describe('writeSecretFile', () => {
  it('ends a rewrite of a 0644 file at 0600, even under umask 0', () => {
    process.umask(0);
    const f = path.join(root, 'secret.json');
    fs.writeFileSync(f, 'old');
    fs.chmodSync(f, 0o644);
    writeSecretFile(f, 'new');
    expect(fs.readFileSync(f, 'utf8')).toBe('new');
    expect(mode(f)).toBe(0o600);
  });

  it('falls back to an in-place write in a read-only dir, still 0600', () => {
    if (process.getuid?.() === 0) return; // root writes anywhere
    const dir = path.join(root, 'ro');
    fs.mkdirSync(dir);
    const f = path.join(dir, 'x.json');
    fs.writeFileSync(f, 'old');
    fs.chmodSync(f, 0o644);
    fs.chmodSync(dir, 0o555);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      writeSecretFile(f, 'new');
    } finally {
      fs.chmodSync(dir, 0o755);
      warn.mockRestore();
    }
    expect(fs.readFileSync(f, 'utf8')).toBe('new');
    expect(mode(f)).toBe(0o600);
  });
});

describe('startup repair', () => {
  it('tightens loose modes across the inventory, logging paths but never contents', () => {
    fs.mkdirSync(path.join(configDir, 'keys', 'callers', 'alice'), { recursive: true });
    fs.chmodSync(configDir, 0o755);
    fs.chmodSync(path.join(configDir, 'keys', 'callers', 'alice'), 0o755);
    fs.writeFileSync(getEnvFilePath(), 'DEFAULT_GITHUB_TOKEN=ghp_supersecretvalue\n');
    fs.chmodSync(getEnvFilePath(), 0o644);
    const priv = path.join(configDir, 'keys', 'callers', 'alice', 'signing.key.pem');
    const pub = path.join(configDir, 'keys', 'callers', 'alice', 'signing.pub.pem');
    fs.writeFileSync(priv, 'PRIVATE');
    fs.chmodSync(priv, 0o640);
    fs.writeFileSync(pub, 'PUBLIC');
    fs.chmodSync(pub, 0o644);
    // Something unrelated in the config dir's top level is never touched.
    const other = path.join(configDir, 'notes.txt');
    fs.writeFileSync(other, 'x');
    fs.chmodSync(other, 0o644);

    const log = quietLog();
    const report = repairConfigDirSecretModes(log);

    expect(mode(configDir)).toBe(0o700);
    expect(mode(getEnvFilePath())).toBe(0o600);
    expect(mode(priv)).toBe(0o600);
    expect(mode(path.join(configDir, 'keys', 'callers', 'alice'))).toBe(0o700);
    expect(mode(pub)).toBe(0o644);
    expect(mode(other)).toBe(0o644);
    expect(report.repaired).toEqual(expect.arrayContaining([getEnvFilePath(), priv]));
    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(logged).toContain(getEnvFilePath());
    expect(logged).not.toContain('supersecretvalue');
    expect(repairConfigDirSecretModes(quietLog()).repaired).toEqual([]);
  });

  it('never follows a symlink: skips it with a warning and leaves its target alone', () => {
    fs.mkdirSync(path.join(configDir, 'keys'), { recursive: true });
    const outside = fs.mkdtempSync(path.join(root, 'outside-'));
    fs.chmodSync(outside, 0o755);
    const target = path.join(outside, 'not-ours');
    fs.writeFileSync(target, 'x');
    fs.chmodSync(target, 0o644);
    fs.symlinkSync(target, getEnvFilePath());
    fs.symlinkSync(outside, path.join(configDir, 'keys', 'linked'));

    const log = quietLog();
    const report = repairConfigDirSecretModes(log);

    expect(mode(target)).toBe(0o644);
    expect(mode(outside)).toBe(0o755);
    expect(report.symlinks).toEqual(
      expect.arrayContaining([getEnvFilePath(), path.join(configDir, 'keys', 'linked')]),
    );
    expect(log.warn.mock.calls.flat().join('\n')).toContain('symlink');
  });

  it('reports, and does not chmod or descend into, an entry owned by another user', () => {
    const f = path.join(root, 'f');
    fs.writeFileSync(f, 'x');
    fs.chmodSync(f, 0o644);
    const log = quietLog();
    const other = (process.getuid?.() ?? 0) + 4242;
    const report = repairSecretModes([{ path: f, kind: 'file' }], log, { uid: other });
    expect(report.foreign).toEqual([f]);
    expect(mode(f)).toBe(0o644);
    expect(log.error.mock.calls.flat().join('\n')).toMatch(/SECURITY: .*owned by uid/);
  });
});
