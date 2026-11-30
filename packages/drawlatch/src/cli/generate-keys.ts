#!/usr/bin/env node
/**
 * Key generation CLI.
 *
 * Generates Ed25519 (signing) + X25519 (key exchange) keypairs for either
 * a caller identity or the server, and saves them with correct
 * file permissions (0600 for private keys, 0644 for public keys).
 *
 * Usage:
 *   npx tsx src/cli/generate-keys.ts caller [alias]  # Generate caller keys
 *   npx tsx src/cli/generate-keys.ts server           # Generate server keys
 *   npx tsx src/cli/generate-keys.ts --dir /path       # Custom directory
 */

import {
  generateKeyBundle,
  saveKeyBundle,
  serializeKeyBundle,
  loadKeyBundle,
  fingerprint,
  extractPublicKeys,
} from '../shared/crypto/index.js';
import {
  getCallerKeysDir,
  getServerKeysDir,
  getConfigDir,
  loadRemoteConfig,
  callerCollisionMessage,
  collidingCallerAlias,
  newCallerEnvKeyCollision,
  CALLER_ALIAS_REGEX,
} from '../shared/config.js';
import { callerChildPath, ensureCallerDir, replaceFiles } from '../shared/caller-paths.js';
import fs from 'node:fs';
import path from 'node:path';

function usage(): void {
  console.log(`
Drawlatch key generation

Usage:
  generate-keys caller [alias]   Generate caller keypair
                                  Alias defaults to "default" if omitted.
                                  Keys are stored in keys/callers/<alias>/
  generate-keys server            Generate server keypair
                                  Keys are stored in keys/server/
  generate-keys --dir <path>      Generate keypair in a custom directory
  generate-keys show <path>       Show fingerprint of an existing keypair

Keys are saved as PEM files:
  <dir>/signing.pub.pem       Ed25519 public key (safe to share)
  <dir>/signing.key.pem       Ed25519 private key (keep secret!)
  <dir>/exchange.pub.pem      X25519 public key (safe to share)
  <dir>/exchange.key.pem      X25519 private key (keep secret!)
`);
}

/**
 * A caller's keys go only into a real `keys/callers/<alias>/` directory (a
 * symlinked or otherwise unsafe one is refused). Existing public keys, from a
 * bundle-issued caller say, are overwritten as before, but by rename, so a
 * symlinked key file is replaced rather than written through. All four files
 * are staged before any is renamed into place, so a failure changes nothing.
 */
function callerKeyWriter(alias: string): (bundle: ReturnType<typeof generateKeyBundle>) => void {
  return (bundle) => {
    const dir = ensureCallerDir(getCallerKeysDir(), alias);
    const s = serializeKeyBundle(bundle);
    replaceFiles(dir, [
      { name: 'signing.pub.pem', data: s.signing.publicKey, mode: 0o644 },
      { name: 'exchange.pub.pem', data: s.exchange.publicKey, mode: 0o644 },
      { name: 'signing.key.pem', data: s.signing.privateKey, mode: 0o600 },
      { name: 'exchange.key.pem', data: s.exchange.privateKey, mode: 0o600 },
    ]);
  };
}

function generateAndSave(
  targetDir: string,
  label: string,
  save: (bundle: ReturnType<typeof generateKeyBundle>) => void = (b) => saveKeyBundle(b, targetDir),
): void {
  // Check if keys already exist
  if (fs.existsSync(path.join(targetDir, 'signing.key.pem'))) {
    console.error(`\n⚠️  Keys already exist in ${targetDir}`);
    console.error('   Delete them first if you want to regenerate.');

    const existing = loadKeyBundle(targetDir);
    const fp = fingerprint(extractPublicKeys(existing));
    console.log(`\n   Existing fingerprint: ${fp}\n`);
    process.exit(1);
  }

  console.log(`\nGenerating ${label} keypair...`);
  const bundle = generateKeyBundle();
  try {
    save(bundle);
  } catch (err) {
    console.error(`\n✗ Could not save keys: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const pub = extractPublicKeys(bundle);
  const fp = fingerprint(pub);

  console.log(`\n✓ Keys saved to: ${targetDir}`);
  console.log(`  Fingerprint: ${fp}`);
  console.log(`\n  Files:`);
  console.log(`    ${path.join(targetDir, 'signing.pub.pem')}     (public, share this)`);
  console.log(`    ${path.join(targetDir, 'signing.key.pem')}     (PRIVATE, protect this)`);
  console.log(`    ${path.join(targetDir, 'exchange.pub.pem')}    (public, share this)`);
  console.log(`    ${path.join(targetDir, 'exchange.key.pem')}    (PRIVATE, protect this)`);
  console.log('');
}

function showFingerprint(dir: string): void {
  const bundle = loadKeyBundle(dir);
  const pub = extractPublicKeys(bundle);
  console.log(`Fingerprint: ${fingerprint(pub)}`);
}

// ── Main ───────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  usage();
  process.exit(0);
}

// Ensure base config directory exists
fs.mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });

if (args[0] === 'caller') {
  const alias = args[1] && !args[1].startsWith('-') ? args[1] : 'default';
  if (!CALLER_ALIAS_REGEX.test(alias)) {
    console.error(
      `Invalid caller alias "${alias}": must start with a letter or number and contain only letters, numbers, hyphens, and underscores`,
    );
    process.exit(1);
  }
  // Refuse an alias that shares its secret prefix, or on a case-insensitive
  // filesystem its key directory, with a configured caller or an existing key
  // directory (see "Caller alias collisions" in shared/config.ts).
  const known: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const a of Object.keys(loadRemoteConfig().callers)) known[a] = true;
  try {
    for (const entry of fs.readdirSync(getCallerKeysDir())) known[entry] = true;
  } catch {
    // No keys/callers yet.
  }
  const existing = collidingCallerAlias(alias, known);
  if (existing !== undefined) {
    console.error(callerCollisionMessage(alias, existing));
    process.exit(1);
  }
  // And full env keys: a new alias whose namespace holds another caller's secret.
  const remoteConfig = loadRemoteConfig();
  if (!(alias in remoteConfig.callers)) {
    const clash = newCallerEnvKeyCollision(remoteConfig, alias, { connections: [] });
    if (clash !== undefined) {
      console.error(clash);
      process.exit(1);
    }
  }
  let callerDir: string;
  try {
    callerDir = callerChildPath(getCallerKeysDir(), alias);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(
      `   keys/callers/${alias} must be a real directory, not a symlink. Replace it with one ` +
        '(drawlatch never follows it), then run this again.',
    );
    process.exit(1);
  }
  generateAndSave(callerDir, `caller — alias "${alias}"`, callerKeyWriter(alias));
} else if (args[0] === 'server') {
  generateAndSave(getServerKeysDir(), 'server');
} else if (args[0] === '--dir' && args[1]) {
  generateAndSave(args[1], 'custom');
} else if (args[0] === 'show' && args[1]) {
  showFingerprint(args[1]);
} else {
  console.error(`Unknown argument: ${args[0]}`);
  usage();
  process.exit(1);
}
