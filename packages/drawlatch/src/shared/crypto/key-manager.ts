/**
 * High-level key management API.
 *
 * Provides CRUD operations over the drawlatch key directory structure
 * so that callboard (and other consumers) can manage keys programmatically
 * without touching the filesystem directly.
 *
 * Key layout:
 *   keys/callers/<alias>/  — Caller keypairs (one per alias)
 *   keys/server/           — Server keypair (single, flat)
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  generateKeyBundle,
  serializeKeyBundle,
  loadKeyBundle,
  loadPublicKeys,
  extractPublicKeys,
  serializePublicKeys,
  deserializePublicKeys,
  fingerprint,
  type SerializedPublicKeys,
} from './keys.js';
import { getCallerKeysDir, getServerKeysDir, getConfigDir } from '../config.js';
import { callerChildPath, ensureCallerDir, replaceFile, writeNewFile } from '../caller-paths.js';

export interface CreateCallerResult {
  publicKeys: SerializedPublicKeys;
  fingerprint: string;
}

interface KeyManagerOpts {
  configDir?: string;
}

function resolveConfigDir(opts?: KeyManagerOpts): string {
  if (opts?.configDir) return opts.configDir;
  return getConfigDir();
}

function callerKeysDir(opts?: KeyManagerOpts): string {
  if (opts?.configDir) return path.join(opts.configDir, 'keys', 'callers');
  return getCallerKeysDir();
}

/** `keys/callers/<alias>`, refused if the alias or the path is unsafe. */
function callerDir(alias: string, opts?: KeyManagerOpts): string {
  return callerChildPath(callerKeysDir(opts), alias);
}

function serverKeysDir(opts?: KeyManagerOpts): string {
  if (opts?.configDir) return path.join(opts.configDir, 'keys', 'server');
  return getServerKeysDir();
}

/**
 * Create a new caller identity (Ed25519 + X25519 keypairs).
 * Saves under `keys/callers/<alias>/`, which must be a real directory (a
 * symlink is refused). Throws if any of the caller's key files already exist.
 */
export function createCaller(alias: string, opts?: KeyManagerOpts): CreateCallerResult {
  fs.mkdirSync(resolveConfigDir(opts), { recursive: true, mode: 0o700 });
  const dir = ensureCallerDir(callerKeysDir(opts), alias);

  const bundle = generateKeyBundle();
  const serialized = serializeKeyBundle(bundle);
  const files: [string, string, number][] = [
    ['signing.pub.pem', serialized.signing.publicKey, 0o644],
    ['exchange.pub.pem', serialized.exchange.publicKey, 0o644],
    ['signing.key.pem', serialized.signing.privateKey, 0o600],
    ['exchange.key.pem', serialized.exchange.privateKey, 0o600],
  ];
  const written: string[] = [];
  try {
    for (const [name, data, mode] of files) {
      const file = path.join(dir, name);
      writeNewFile(file, data, mode);
      written.push(file);
    }
  } catch (err) {
    // Remove only what this call created; anything already there stays.
    for (const file of written) fs.rmSync(file, { force: true });
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Caller "${alias}" already exists`);
    }
    throw err;
  }

  const pub = extractPublicKeys(bundle);
  return {
    publicKeys: serializePublicKeys(pub),
    fingerprint: fingerprint(pub),
  };
}

/**
 * Export public keys for the server.
 * Reads from `keys/server/`.
 */
export function exportServerPublicKeys(opts?: KeyManagerOpts): SerializedPublicKeys {
  const dir = serverKeysDir(opts);
  const pub = loadPublicKeys(dir);
  return serializePublicKeys(pub);
}

/**
 * Persist ONLY a caller's public keys under `keys/callers/<alias>/`.
 *
 * This is the public-only save path used by credential issuance: drawlatch mints
 * the keypair in memory, hands the private half out in the bundle, and keeps only
 * the public half on disk (so the private key never touches drawlatch's disk).
 *
 * Any stale PRIVATE key files left from a legacy on-disk mint (the old local
 * bootstrap wrote priv+pub here) are removed, so re-issuing a previously
 * full-keypair caller restores the public-only invariant.
 */
export function saveCallerPublicKeys(
  alias: string,
  keys: SerializedPublicKeys,
  opts?: KeyManagerOpts,
): void {
  // Validate the keys are parseable before touching the disk.
  deserializePublicKeys(keys);

  const dir = ensureCallerDir(callerKeysDir(opts), alias);
  replaceFile(dir, 'signing.pub.pem', keys.signing, 0o644);
  replaceFile(dir, 'exchange.pub.pem', keys.exchange, 0o644);

  // Drop any private key material from an earlier on-disk mint.
  for (const f of ['signing.key.pem', 'exchange.key.pem']) {
    fs.rmSync(path.join(dir, f), { force: true });
  }
}

/**
 * Get the fingerprint of a caller's keys.
 */
export function callerFingerprint(alias: string, opts?: KeyManagerOpts): string {
  const dir = callerDir(alias, opts);
  // Try full bundle first (has private keys), fall back to public-only
  try {
    const bundle = loadKeyBundle(dir);
    return fingerprint(extractPublicKeys(bundle));
  } catch {
    const pub = loadPublicKeys(dir);
    return fingerprint(pub);
  }
}

/**
 * Get the fingerprint of the server's keys.
 */
export function serverFingerprint(opts?: KeyManagerOpts): string {
  const dir = serverKeysDir(opts);
  // Try full bundle first (has private keys), fall back to public-only
  try {
    const bundle = loadKeyBundle(dir);
    return fingerprint(extractPublicKeys(bundle));
  } catch {
    const pub = loadPublicKeys(dir);
    return fingerprint(pub);
  }
}
