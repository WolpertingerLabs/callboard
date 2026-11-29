/**
 * `drawlatch generate-keys caller` runs dist/cli/generate-keys.js, so this
 * test needs `npm run build` first (CI builds before testing) and is skipped
 * without it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateKeyBundle, saveKeyBundle } from '../shared/crypto/keys.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = fs.existsSync(path.join(repoRoot, 'dist/cli/generate-keys.js'));

const ALL = ['exchange.key.pem', 'exchange.pub.pem', 'signing.key.pem', 'signing.pub.pem'];

let tmp: string;
let dir: string;
let outside: string;
let callerDir: string;

function run(alias: string) {
  return spawnSync(
    process.execPath,
    [path.join(repoRoot, 'bin/drawlatch.js'), 'generate-keys', 'caller', alias],
    { env: { ...process.env, MCP_CONFIG_DIR: dir }, encoding: 'utf8', timeout: 30_000 },
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-genkeys-'));
  dir = path.join(tmp, 'cfg');
  outside = path.join(tmp, 'outside');
  callerDir = path.join(dir, 'keys', 'callers', 'alice');
  fs.mkdirSync(path.join(dir, 'keys', 'callers'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'marker'), 'marker');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!built)('generate-keys caller', () => {
  it('creates a new caller keypair', () => {
    const r = run('alice');
    expect(r.status).toBe(0);
    expect(fs.readdirSync(callerDir).sort()).toEqual(ALL);
    expect(fs.statSync(path.join(callerDir, 'signing.key.pem')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(callerDir, 'signing.pub.pem')).mode & 0o777).toBe(0o644);
  });

  it('overwrites the public keys of a bundle-issued caller, as before', () => {
    fs.mkdirSync(callerDir);
    fs.writeFileSync(path.join(callerDir, 'signing.pub.pem'), 'old-signing');
    fs.writeFileSync(path.join(callerDir, 'exchange.pub.pem'), 'old-exchange');
    const r = run('alice');
    expect(r.status).toBe(0);
    expect(fs.readdirSync(callerDir).sort()).toEqual(ALL);
    expect(fs.readFileSync(path.join(callerDir, 'signing.pub.pem'), 'utf8')).toContain(
      'PUBLIC KEY',
    );
  });

  it('still refuses a caller that already has a private key', () => {
    saveKeyBundle(generateKeyBundle(), callerDir);
    const before = fs.readFileSync(path.join(callerDir, 'signing.key.pem'), 'utf8');
    const r = run('alice');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Keys already exist');
    expect(fs.readFileSync(path.join(callerDir, 'signing.key.pem'), 'utf8')).toBe(before);
  });

  it('replaces a symlinked key file rather than writing through it', () => {
    fs.mkdirSync(callerDir);
    fs.symlinkSync(path.join(outside, 'marker'), path.join(callerDir, 'signing.pub.pem'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(callerDir, 'exchange.key.pem'));
    expect(run('alice').status).toBe(0);
    expect(fs.lstatSync(path.join(callerDir, 'signing.pub.pem')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'marker'), 'utf8')).toBe('marker');
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });

  it('leaves nothing behind when it fails part-way', () => {
    fs.mkdirSync(callerDir);
    fs.writeFileSync(path.join(callerDir, 'exchange.pub.pem'), 'old-exchange');
    fs.mkdirSync(path.join(callerDir, 'exchange.key.pem'));
    const r = run('alice');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Could not save keys');
    expect(fs.readdirSync(callerDir).sort()).toEqual(['exchange.key.pem', 'exchange.pub.pem']);
    expect(fs.readFileSync(path.join(callerDir, 'exchange.pub.pem'), 'utf8')).toBe('old-exchange');
  });

  it.each([
    ['live', () => outside],
    ['dangling', () => path.join(outside, 'missing')],
  ])('refuses a %s symlinked caller dir, writing nothing', (_label, target) => {
    fs.symlinkSync(target(), callerDir);
    const r = run('alice');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Invalid caller path/);
    expect(r.stderr).toContain('must be a real directory');
    expect(fs.readdirSync(outside)).toEqual(['marker']);
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
    expect(fs.lstatSync(callerDir).isSymbolicLink()).toBe(true);
  });
});
