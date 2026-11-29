import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCaller,
  exportServerPublicKeys,
  saveCallerPublicKeys,
  callerFingerprint,
  serverFingerprint,
} from './key-manager.js';
import {
  generateKeyBundle,
  saveKeyBundle,
  extractPublicKeys,
  serializePublicKeys,
  loadPublicKeys,
} from './keys.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-manager-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('createCaller', () => {
  it('creates a new caller with keypairs', () => {
    const result = createCaller('test-caller', { configDir: tmpDir });
    expect(result.publicKeys.signing).toContain('PUBLIC KEY');
    expect(result.publicKeys.exchange).toContain('PUBLIC KEY');
    expect(result.fingerprint).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){15}$/);

    // Verify files exist
    const keyDir = path.join(tmpDir, 'keys', 'callers', 'test-caller');
    expect(fs.existsSync(path.join(keyDir, 'signing.pub.pem'))).toBe(true);
    expect(fs.existsSync(path.join(keyDir, 'signing.key.pem'))).toBe(true);
    expect(fs.existsSync(path.join(keyDir, 'exchange.pub.pem'))).toBe(true);
    expect(fs.existsSync(path.join(keyDir, 'exchange.key.pem'))).toBe(true);
  });

  it('throws if alias already exists', () => {
    createCaller('dup', { configDir: tmpDir });
    expect(() => createCaller('dup', { configDir: tmpDir })).toThrow('already exists');
  });
});

describe('exportServerPublicKeys', () => {
  it('exports server public keys', () => {
    const serverDir = path.join(tmpDir, 'keys', 'server');
    const bundle = generateKeyBundle();
    saveKeyBundle(bundle, serverDir);

    const exported = exportServerPublicKeys({ configDir: tmpDir });
    expect(exported.signing).toContain('PUBLIC KEY');
    expect(exported.exchange).toContain('PUBLIC KEY');
  });
});

describe('saveCallerPublicKeys', () => {
  it('round-trips caller public keys', () => {
    const bundle = generateKeyBundle();
    const pub = serializePublicKeys(extractPublicKeys(bundle));

    saveCallerPublicKeys('my-caller', pub, { configDir: tmpDir });
    const saved = serializePublicKeys(
      loadPublicKeys(path.join(tmpDir, 'keys', 'callers', 'my-caller')),
    );

    expect(saved.signing).toBe(pub.signing);
    expect(saved.exchange).toBe(pub.exchange);
  });
});

describe('fingerprints', () => {
  it('computes caller fingerprint', () => {
    const result = createCaller('fp-test', { configDir: tmpDir });
    const fp = callerFingerprint('fp-test', { configDir: tmpDir });
    expect(fp).toBe(result.fingerprint);
  });

  it('computes caller fingerprint from public keys only', () => {
    const bundle = generateKeyBundle();
    const pub = serializePublicKeys(extractPublicKeys(bundle));
    saveCallerPublicKeys('fp-caller', pub, { configDir: tmpDir });
    const fp = callerFingerprint('fp-caller', { configDir: tmpDir });
    expect(fp).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){15}$/);
  });

  it('computes server fingerprint', () => {
    const serverDir = path.join(tmpDir, 'keys', 'server');
    const bundle = generateKeyBundle();
    saveKeyBundle(bundle, serverDir);
    const fp = serverFingerprint({ configDir: tmpDir });
    expect(fp).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){15}$/);
  });
});

describe('caller key paths', () => {
  let outside: string;
  let callers: string;

  /** Every file under `dir` with its contents. */
  function snapshot(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const full = path.join(entry.parentPath, entry.name);
      out[path.relative(dir, full)] = entry.isFile() ? fs.readFileSync(full, 'utf8') : '<dir>';
    }
    return out;
  }

  function pubKeys() {
    return serializePublicKeys(extractPublicKeys(generateKeyBundle()));
  }

  beforeEach(() => {
    outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'marker'), 'marker');
    callers = path.join(tmpDir, 'cfg', 'keys', 'callers');
    fs.mkdirSync(callers, { recursive: true });
  });

  const opts = () => ({ configDir: path.join(tmpDir, 'cfg') });

  it.each([
    ['live', () => outside],
    ['dangling', () => path.join(outside, 'missing')],
  ])('refuses a %s symlinked caller dir in every write', (_label, target) => {
    fs.symlinkSync(target(), path.join(callers, 'linked'));
    const before = snapshot(outside);
    expect(() => createCaller('linked', opts())).toThrow(/Invalid caller path/);
    expect(() => saveCallerPublicKeys('linked', pubKeys(), opts())).toThrow(/Invalid caller path/);
    expect(() => callerFingerprint('linked', opts())).toThrow(/Invalid caller path/);
    expect(snapshot(outside)).toEqual(before);
    expect(fs.lstatSync(path.join(callers, 'linked')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });

  it('refuses a traversal alias', () => {
    const before = snapshot(outside);
    for (const alias of ['../../../outside/trav', '..', 'a/b']) {
      expect(() => createCaller(alias, opts())).toThrow(/Invalid caller path/);
      expect(() => saveCallerPublicKeys(alias, pubKeys(), opts())).toThrow(/Invalid caller path/);
    }
    expect(snapshot(outside)).toEqual(before);
    expect(fs.existsSync(path.join(tmpDir, 'outside', 'trav'))).toBe(false);
  });

  it('createCaller writes 0644 public and 0600 private files', () => {
    createCaller('alice', opts());
    const dir = path.join(callers, 'alice');
    for (const [f, mode] of [
      ['signing.pub.pem', 0o644],
      ['exchange.pub.pem', 0o644],
      ['signing.key.pem', 0o600],
      ['exchange.key.pem', 0o600],
    ] as const) {
      expect(fs.statSync(path.join(dir, f)).mode & 0o777).toBe(mode);
    }
  });

  it('createCaller refuses a symlinked key file and removes only what it created', () => {
    const dir = path.join(callers, 'alice');
    fs.mkdirSync(dir);
    fs.symlinkSync(path.join(outside, 'missing'), path.join(dir, 'signing.key.pem'));
    expect(() => createCaller('alice', opts())).toThrow('already exists');
    expect(fs.readdirSync(dir)).toEqual(['signing.key.pem']);
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });

  it('saveCallerPublicKeys replaces a symlinked signing.pub.pem rather than writing through it', () => {
    const dir = path.join(callers, 'alice');
    fs.mkdirSync(dir);
    fs.symlinkSync(path.join(outside, 'marker'), path.join(dir, 'signing.pub.pem'));
    const keys = pubKeys();
    saveCallerPublicKeys('alice', keys, opts());
    expect(fs.lstatSync(path.join(dir, 'signing.pub.pem')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'signing.pub.pem'), 'utf8')).toBe(keys.signing);
    expect(fs.readFileSync(path.join(outside, 'marker'), 'utf8')).toBe('marker');
  });

  it('re-issue drops stale private keys', () => {
    createCaller('alice', opts());
    saveCallerPublicKeys('alice', pubKeys(), opts());
    expect(fs.readdirSync(path.join(callers, 'alice')).sort()).toEqual([
      'exchange.pub.pem',
      'signing.pub.pem',
    ]);
  });
});
