/**
 * Caller provisioning — drawlatch is the sole issuer of caller key material.
 *
 * One primitive, two delivery modes (see plans/caller-credential-issuance.md):
 *   - `issueCallerBundle()` — mint a keypair IN MEMORY, persist only the public
 *     half, and return the credential bundle (download via the admin API, or the
 *     `drawlatch issue-caller` CLI). The caller PRIVATE key never touches
 *     drawlatch disk; it lives only inside the returned bundle.
 *   - `issueLocalCaller()` — same primitive, but write the UNPACKED key files
 *     straight into a co-located callboard's keys dir over the shared filesystem.
 *     The same-host write IS the trust proof (replaces the old enroll-token dance).
 *
 * `createCallerWithKeys()` (priv+pub on drawlatch disk) is retained for the
 * password-gated `POST /api/admin/callers` create endpoint and tests.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  loadRemoteConfig,
  saveRemoteConfig,
  getCallerKeysDir,
  CALLER_ALIAS_REGEX,
  NO_CALLER_ALIAS,
  callerCollisionMessage,
  callerEnvPrefix,
  collidingCallerAlias,
  samePrefixCallerAlias,
  newCallerEnvKeyCollision,
  envKeyBlockedFor,
  contestedKeysFreedByDeleting,
  newEnvKeyConflicts,
  envKeyConflictError,
  envKeyOwnership,
  type RemoteServerConfig,
  type CallerConfig,
} from '../shared/config.js';
import {
  createCaller,
  exportServerPublicKeys,
  serverFingerprint,
  saveCallerPublicKeys,
} from '../shared/crypto/key-manager.js';
import {
  generateKeyBundle,
  serializeKeyBundle,
  extractPublicKeys,
  serializePublicKeys,
  fingerprint,
  type SerializedPublicKeys,
} from '../shared/crypto/keys.js';
import type { CallerBundleV1, BundleEncryption } from '../shared/protocol/caller-bundle.js';
import {
  generateBundleSalt,
  deriveBundleKey,
  encryptBundleField,
  DEFAULT_SCRYPT_PARAMS,
} from '../shared/protocol/caller-bundle-crypto.js';
import {
  MAX_CALLER_ALIAS_CHARS,
  UnsafeCallerPathError,
  callerChildPath,
  ensureCallerDir,
  isValidCallerAlias,
  removeCallerDir,
  replaceFile,
  replaceFiles,
} from '../shared/caller-paths.js';
import { loadEnvFile, setEnvVars } from '../shared/env-utils.js';
import { createLogger } from '../shared/logger.js';
import { purgeCaller } from './vault/service.js';

const log = createLogger('caller-bootstrap');

/**
 * Valid caller alias, and the reserved "no caller" alias that can never be
 * enrolled (both defined in shared/config.ts, where the channel client uses them).
 */
export { CALLER_ALIAS_REGEX, NO_CALLER_ALIAS };

export interface CreateCallerOptions {
  /** Human-readable display name (defaults to the alias). */
  name?: string;
  /** Connection aliases to grant. When omitted, clones the `default` caller's
   *  connections so a new caller starts with the same access (common expectation). */
  connections?: string[];
}

export interface CreateCallerResult {
  alias: string;
  name: string;
  fingerprint: string;
  /** The caller's freshly-generated public keys (private keys stay on disk). */
  publicKeys: SerializedPublicKeys;
  /** Directory holding the caller's keypair (keys/callers/<alias>/). */
  keysDir: string;
  connections: string[];
}

function assertValidAlias(alias: string): void {
  if (!isValidCallerAlias(alias)) {
    throw new Error(
      'Invalid alias: must start with a letter or number, contain only ' +
        `letters, numbers, hyphens, and underscores, and be at most ${MAX_CALLER_ALIAS_CHARS} characters`,
    );
  }
}

/**
 * Refuse a NEW alias whose env vars an existing caller could reach (equal or
 * overlapping prefixes: see "Caller alias collisions" in shared/config.ts),
 * checked against configured callers and against the names already under
 * keys/callers (a case variant there is the same directory on a
 * case-insensitive filesystem). Re-issuing an existing caller is refused when
 * another caller has the very same prefix (its key directory may be that
 * caller's), or when changed connections would contest an env var.
 */
function assertNoAliasCollision(
  alias: string,
  config: RemoteServerConfig,
  connections: string[],
): void {
  if (alias in config.callers) {
    const twin = samePrefixCallerAlias(alias, config.callers);
    if (twin !== undefined) {
      throw new Error(
        `Caller "${alias}" can't be issued credentials: it collides with caller "${twin}" ` +
          '(the aliases differ only in letter case or "-" versus "_"). Delete or rename one of them.',
      );
    }
    const after: RemoteServerConfig = {
      ...config,
      callers: { ...config.callers, [alias]: { ...config.callers[alias], connections } },
    };
    const added = newEnvKeyConflicts(config, after);
    if (added.length > 0) throw envKeyConflictError(added);
    return;
  }
  const known: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const a of Object.keys(config.callers)) known[a] = true;
  try {
    for (const entry of fs.readdirSync(getCallerKeysDir())) known[entry] = true;
  } catch {
    // No keys/callers yet.
  }
  const existing = collidingCallerAlias(alias, known);
  if (existing !== undefined) throw new Error(callerCollisionMessage(alias, existing));
  const clash = newCallerEnvKeyCollision(config, alias, { connections });
  if (clash !== undefined) throw new Error(clash);
}

/** Clone the `default` caller's connections (the new-caller default access). */
function defaultConnections(config: RemoteServerConfig): string[] {
  const defaultCaller = config.callers.default as CallerConfig | undefined;
  return [...(defaultCaller?.connections ?? [])];
}

/**
 * Create a caller WITH a fresh keypair on drawlatch disk (priv+pub), registered
 * in remote.config.json. Used by the dashboard "New caller" action.
 *
 * Throws on invalid alias, or if the caller (config entry or key dir) exists.
 */
export function createCallerWithKeys(
  alias: string,
  opts: CreateCallerOptions = {},
): CreateCallerResult {
  assertValidAlias(alias);

  const config = loadRemoteConfig();
  // Throws on an unsafe key path, before anything is written.
  if (alias in config.callers || callerKeyDirExists(alias)) {
    throw new Error(`Caller "${alias}" already exists`);
  }
  assertNoAliasCollision(alias, config, opts.connections ?? defaultConnections(config));

  // Generate the caller's keypair under keys/callers/<alias>/.
  const { publicKeys, fingerprint: fp } = createCaller(alias);
  const keysDir = callerChildPath(getCallerKeysDir(), alias);

  const name = opts.name ?? alias;
  const connections = opts.connections ?? defaultConnections(config);

  // New callers start locked: their agent can't enable connections or set
  // secrets for itself. The operator flips it in the dashboard if wanted.
  config.callers[alias] = { name, connections, selfManage: false };
  saveRemoteConfig(config);

  log.info(
    `Created caller "${alias}" with keypair (${connections.length} connection(s), fingerprint ${fp})`,
  );

  return {
    alias,
    name,
    fingerprint: fp,
    publicKeys,
    keysDir,
    connections,
  };
}

/**
 * Whether a caller key directory already holds key material. Throws
 * UnsafeCallerPathError if the alias or its key directory is unsafe.
 */
function callerKeyDirExists(alias: string): boolean {
  const dir = callerChildPath(getCallerKeysDir(), alias);
  return (
    fs.existsSync(path.join(dir, 'signing.pub.pem')) ||
    fs.existsSync(path.join(dir, 'signing.key.pem'))
  );
}

// ── Issuance primitive ──────────────────────────────────────────────────────

export interface IssueCallerOptions {
  alias: string;
  /** Human-readable display name (preserved on re-issue; defaults to alias). */
  name?: string;
  /** Connections to authorize. Preserved on re-issue; clones `default` for new. */
  connections?: string[];
  /** drawlatch endpoint this caller identity is scoped to (pinned in the bundle). */
  endpointUrl: string;
  /** When set, `caller.*.priv` is scrypt+AES-256-GCM wrapped in the bundle. */
  passphrase?: string;
  /** ISO timestamp override (tests). Defaults to now. */
  createdAt?: string;
}

/**
 * Issue (or re-issue / rotate) a caller credential bundle.
 *
 *   1. Generate the Ed25519 + X25519 keypair IN MEMORY.
 *   2. Register/update the caller in remote.config.json (connections, name,
 *      source='bundle-issued').
 *   3. Persist ONLY the public keys to keys/callers/<alias>/ (the private key
 *      never touches drawlatch disk).
 *   4. Assemble the v1 bundle (caller priv+pub, server pub-only, endpoint,
 *      fingerprints, connections), optionally passphrase-wrapping the two
 *      private PEMs.
 *   5. Zero the derived key material from memory and return the bundle.
 *
 * Re-issuing an existing caller mints a FRESH keypair and overwrites the stored
 * public key — invalidating the prior credential (the old private key can no
 * longer authenticate). The bundle is returned once; drawlatch keeps no copy of
 * the private material, so it is unrecoverable afterward.
 */
export function issueCallerBundle(opts: IssueCallerOptions): CallerBundleV1 {
  const { alias, endpointUrl, passphrase } = opts;
  assertValidAlias(alias);
  if (typeof endpointUrl !== 'string' || endpointUrl.trim() === '') {
    throw new Error('endpointUrl is required');
  }

  const config = loadRemoteConfig();
  const existing = config.callers[alias] as CallerConfig | undefined;
  assertNoAliasCollision(
    alias,
    config,
    opts.connections ?? existing?.connections ?? defaultConnections(config),
  );

  // Mint the keypair in memory and serialize before any disk writes.
  const bundleKeys = generateKeyBundle();
  const serialized = serializeKeyBundle(bundleKeys);
  const publicKeys = serializePublicKeys(extractPublicKeys(bundleKeys));
  const callerFp = fingerprint(extractPublicKeys(bundleKeys));

  // Resolve name + connections (preserve existing values on re-issue).
  const name = opts.name ?? existing?.name ?? alias;
  const connections = opts.connections ?? existing?.connections ?? defaultConnections(config);

  // Check the key directory and read the server keys before saving the config,
  // so a refused path or a missing server key leaves the config unchanged.
  ensureCallerDir(getCallerKeysDir(), alias);
  const serverPub = exportServerPublicKeys();
  const serverFp = serverFingerprint();

  // Register/update the caller, preserving any unrelated fields (env, overrides…).
  config.callers[alias] = {
    // New callers start locked (selfManage: false); a re-issue keeps whatever
    // the existing entry has, including an absent (permissive) flag.
    ...(existing ?? { selfManage: false }),
    name,
    connections,
    source: 'bundle-issued',
  };
  saveRemoteConfig(config);

  // Persist ONLY the public keys (drops any stale private files from a prior mint).
  saveCallerPublicKeys(alias, publicKeys);

  // Optionally passphrase-wrap the two private PEMs. The derived key is zeroed
  // immediately after use; the plaintext PEMs are only referenced transiently.
  let encryption: BundleEncryption | null = null;
  let callerSigningPriv = serialized.signing.privateKey;
  let callerExchangePriv = serialized.exchange.privateKey;
  if (passphrase !== undefined && passphrase !== '') {
    encryption = {
      kdf: 'scrypt',
      salt: generateBundleSalt(),
      ...DEFAULT_SCRYPT_PARAMS,
      alg: 'aes-256-gcm',
    };
    const key = deriveBundleKey(passphrase, encryption);
    callerSigningPriv = encryptBundleField(serialized.signing.privateKey, key);
    callerExchangePriv = encryptBundleField(serialized.exchange.privateKey, key);
    key.fill(0);
  }

  const bundle: CallerBundleV1 = {
    version: 1,
    callerAlias: alias,
    fingerprint: callerFp,
    createdAt: opts.createdAt ?? new Date().toISOString(),
    expiresAt: null,
    endpointUrl,
    serverKeyFingerprint: serverFp,
    connections,
    caller: {
      signing: { priv: callerSigningPriv, pub: serialized.signing.publicKey },
      exchange: { priv: callerExchangePriv, pub: serialized.exchange.publicKey },
    },
    server: {
      signing: { pub: serverPub.signing },
      exchange: { pub: serverPub.exchange },
    },
    encryption,
  };

  // Best-effort: drop our references to the in-memory private material. (JS
  // strings can't be explicitly zeroed; the guarantee that matters — the private
  // key is never written to drawlatch disk — is enforced above.)
  callerSigningPriv = '';
  callerExchangePriv = '';

  log.info(
    `Issued caller "${alias}" (${connections.length} connection(s), fingerprint ${callerFp}` +
      `${encryption ? ', passphrase-wrapped' : ''}${existing ? ', re-issue' : ''})`,
  );

  return bundle;
}

// ── Local mode (auto-share to a co-located callboard) ───────────────────────

export interface IssueLocalCallerOptions {
  /** Caller alias (default 'callboard-local'). */
  alias?: string;
  /** Human-readable display name. */
  name?: string;
  /** Connections to authorize (defaults to cloning `default`). */
  connections?: string[];
  /** callboard's keys dir (the directory that holds `callers/` and `server/`). */
  keysDir: string;
}

export interface IssueLocalCallerResult {
  alias: string;
  fingerprint: string;
  /** The caller key directory written inside callboard's keys dir. */
  callerKeysDir: string;
  connections: string[];
}

/**
 * Issue a caller and write the UNPACKED key files straight into a co-located
 * callboard's keys dir over the shared filesystem (same-host write is the trust
 * proof). drawlatch keeps only the public key; callboard gets the private key on
 * its own disk — bit-for-bit the steady state of the old pairing flow, with no
 * token dance.
 *
 * Writes, under `<keysDir>`:
 *   - callers/<alias>/{signing,exchange}.{key,pub}.pem  (0600 / 0644)
 *   - server/{signing,exchange}.pub.pem                 (0644)
 */
export function issueLocalCaller(opts: IssueLocalCallerOptions): IssueLocalCallerResult {
  const alias = opts.alias ?? 'callboard-local';
  assertValidAlias(alias);

  const config = loadRemoteConfig();
  const existing = config.callers[alias] as CallerConfig | undefined;
  assertNoAliasCollision(
    alias,
    config,
    opts.connections ?? existing?.connections ?? defaultConnections(config),
  );

  const bundleKeys = generateKeyBundle();
  const serialized = serializeKeyBundle(bundleKeys);
  const publicKeys = serializePublicKeys(extractPublicKeys(bundleKeys));
  const callerFp = fingerprint(extractPublicKeys(bundleKeys));

  const connections = opts.connections ?? existing?.connections ?? defaultConnections(config);
  const name = opts.name ?? existing?.name ?? alias;

  // Resolve and create every target directory, and read the server keys,
  // before saving the config: a refused path leaves the config unchanged.
  ensureCallerDir(getCallerKeysDir(), alias);
  const callerKeysDir = ensureCallerDir(path.join(opts.keysDir, 'callers'), alias);
  const serverDir = path.join(opts.keysDir, 'server');
  fs.mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const serverPub = exportServerPublicKeys();

  config.callers[alias] = {
    // New callers start locked; an existing entry keeps its own setting.
    ...(existing ?? { selfManage: false }),
    name,
    connections,
    source: 'local-auto',
  };
  saveRemoteConfig(config);

  // drawlatch keeps only the public half.
  saveCallerPublicKeys(alias, publicKeys);

  // Write the unpacked key files into callboard's keys dir.
  replaceFiles(callerKeysDir, [
    { name: 'signing.pub.pem', data: serialized.signing.publicKey, mode: 0o644 },
    { name: 'exchange.pub.pem', data: serialized.exchange.publicKey, mode: 0o644 },
    { name: 'signing.key.pem', data: serialized.signing.privateKey, mode: 0o600 },
    { name: 'exchange.key.pem', data: serialized.exchange.privateKey, mode: 0o600 },
  ]);

  // And the server's public keys so callboard can pin the server identity.
  replaceFile(serverDir, 'signing.pub.pem', serverPub.signing, 0o644);
  replaceFile(serverDir, 'exchange.pub.pem', serverPub.exchange, 0o644);

  log.info(
    `Auto-shared local caller "${alias}" to ${callerKeysDir} ` +
      `(${connections.length} connection(s), fingerprint ${callerFp})`,
  );

  return { alias, fingerprint: callerFp, callerKeysDir, connections };
}

/**
 * First-boot hook: when drawlatch is supervised by a co-located callboard (which
 * sets DRAWLATCH_LOCAL_CALLER_KEYS_DIR to its own keys dir), auto-share a default
 * caller into that dir — but only once (skipped if the caller already exists).
 *
 * Replaces the retired enroll-token / `/sync/auto-enroll` path.
 */
export function maybeIssueLocalCaller(): IssueLocalCallerResult | null {
  const keysDir = process.env.DRAWLATCH_LOCAL_CALLER_KEYS_DIR;
  if (!keysDir) return null;

  const alias = process.env.DRAWLATCH_LOCAL_CALLER_ALIAS ?? 'callboard-local';
  const connectionsEnv = process.env.DRAWLATCH_LOCAL_CALLER_CONNECTIONS;
  const connections = connectionsEnv
    ? connectionsEnv
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
    : undefined;

  try {
    const config = loadRemoteConfig();
    if (alias in config.callers && callerKeyDirExists(alias)) {
      // Already provisioned on a prior boot — nothing to do.
      return null;
    }
    return issueLocalCaller({ alias, keysDir, ...(connections && { connections }) });
  } catch (err) {
    log.error(`Could not auto-share local caller "${alias}":`, err);
    return null;
  }
}

// ── Delete ──────────────────────────────────────────────────────────────────

export interface DeleteCallerResult {
  alias: string;
  /**
   * What happened to `keys/callers/<alias>/`: removed, absent already, or left
   * in place because it is unsafe (a symlink, or the alias is not a valid
   * caller path). Nothing is ever followed. `left-shared`: kept because it is
   * also a remaining caller's (aliases differing only in letter case, on a
   * case-insensitive filesystem).
   */
  keysDir: 'removed' | 'absent' | 'left-unsafe' | 'left-shared';
  /** Set when the key directory was left in place: say so to the operator. */
  warning?: string;
  /**
   * Names (never values) of the env vars cleared because this deletion ended
   * an overlap with another caller's prefix: their owner was ambiguous, so
   * the remaining caller's values must be entered again. Absent when none.
   */
  clearedEnvVars?: string[];
}

/**
 * Delete a caller: removes its config entry, prefixed env vars, vault items,
 * and key dir. The `default` caller cannot be deleted.
 *
 * An unsafe key directory (a symlink, or a hand-edited alias that is not a
 * valid caller path) does not block the deletion: the config entry, env vars
 * and vault items still go, and the key directory is left as it is, never
 * followed, with a warning in the result. The same holds when the directory
 * is swapped for a symlink while the deletion runs.
 */
export function deleteCaller(alias: string): DeleteCallerResult {
  if (alias === 'default') {
    throw new Error('Cannot delete the "default" caller');
  }

  const config = loadRemoteConfig();
  if (!(alias in config.callers)) {
    throw new Error(`Caller "${alias}" not found`);
  }

  // Check the key directory before changing anything: an unsafe one is left
  // alone (and reported), so nothing below can follow it.
  const callersRoot = getCallerKeysDir();
  let keyDirSafe = true;
  try {
    callerChildPath(callersRoot, alias);
  } catch (err) {
    if (!(err instanceof UnsafeCallerPathError)) throw err;
    keyDirSafe = false;
  }

  // Purge the caller's vault namespace first, so a later caller with the same
  // alias inherits nothing. If the vault can't be read (say its key is
  // missing), the deletion fails here with the caller still intact rather
  // than leaving items behind for whoever reuses the alias.
  const purged = purgeCaller(alias);
  if (purged.items + purged.revokedGrants + purged.withdrawnRequests > 0) {
    log.info(
      `Purged vault for "${alias}": ${purged.items} item(s), ${purged.revokedGrants} grant(s) ` +
        `revoked, ${purged.withdrawnRequests} request(s) withdrawn`,
    );
  }

  // A remaining caller with the same env prefix (a collision made before
  // creation refused them) may share this caller's key directory on a
  // case-insensitive filesystem: leave that to it.
  const prefix = callerEnvPrefix(alias);
  const sharers = Object.keys(config.callers).filter(
    (a) => a !== alias && callerEnvPrefix(a) === prefix,
  );

  // Clean up prefixed env vars referenced by this caller's env mapping, but
  // none a remaining caller claims (see "Env key claims" in shared/config.ts).
  const caller = config.callers[alias];
  const { [alias]: _gone, ...others } = config.callers;
  const envUpdates: Record<string, string> = {};
  if (caller.env) {
    const stillClaimed = envKeyOwnership({ ...config, callers: others }).owners;
    for (const mapping of Object.values(caller.env)) {
      const envMatch = /^\$\{(.+)\}$/.exec(mapping);
      if (!envMatch) continue;
      // Contested (an overlapping alias could own it) or still claimed: leave it.
      if (envKeyBlockedFor(config, alias, envMatch[1])) continue;
      if (stillClaimed.has(envMatch[1])) continue;
      envUpdates[envMatch[1]] = ''; // empty string = delete
    }
  }
  // If this deletion ends an overlap, nobody can tell who wrote the vars that
  // were contested, and the survivor would read them as its own: clear them
  // all, whoever's `env` named them. Same write as above, before the config
  // changes: if it fails, the caller (and so the block) stays.
  const cleared = contestedKeysFreedByDeleting(config, alias, [
    ...Object.keys(loadEnvFile()),
    ...Object.keys(process.env),
  ]);
  for (const key of cleared) envUpdates[key] = '';
  if (Object.keys(envUpdates).length > 0) setEnvVars(envUpdates);
  if (cleared.length > 0) {
    log.warn(
      `Deleting caller "${alias}" ended an overlap with another caller's secret prefix; ` +
        `cleared ${cleared.length} contested variable(s) from .env, since their owner was ` +
        `ambiguous: ${cleared.join(', ')}. Enter the remaining caller's values again.`,
    );
  }
  const sharedKeyDirWith = keyDirSafe ? sharedKeyDirOwner(callersRoot, alias, sharers) : undefined;

  const { [alias]: _removed, ...remainingCallers } = config.callers;
  config.callers = remainingCallers;
  saveRemoteConfig(config);

  // Remove the caller's key directory (checked again: never follows a symlink).
  let keysDir: DeleteCallerResult['keysDir'] = 'left-unsafe';
  if (sharedKeyDirWith !== undefined) {
    keysDir = 'left-shared';
    const warning =
      `Caller "${alias}" was removed from config and vault. Its key directory was left in ` +
      `place because it is also caller "${sharedKeyDirWith}"'s (the aliases differ only in ` +
      'letter case on a case-insensitive filesystem).';
    log.warn(warning);
    return { alias, keysDir, warning, ...(cleared.length > 0 && { clearedEnvVars: cleared }) };
  }
  if (keyDirSafe) {
    try {
      keysDir = removeCallerDir(callersRoot, alias) ? 'removed' : 'absent';
    } catch (err) {
      if (!(err instanceof UnsafeCallerPathError)) {
        const code = (err as NodeJS.ErrnoException).code ?? 'error';
        throw new Error(
          `Caller "${alias}" was removed from config and vault, but its key directory ` +
            `could not be removed (${code})`,
        );
      }
    }
  }

  if (keysDir === 'left-unsafe') {
    const warning =
      `Caller "${alias}" was removed from config and vault, but its key directory was left ` +
      'in place because it is unsafe (a symlink, or not a valid caller path). Nothing was ' +
      'followed; remove it by hand.';
    log.warn(warning);
    return { alias, keysDir, warning, ...(cleared.length > 0 && { clearedEnvVars: cleared }) };
  }
  log.info(`Deleted caller "${alias}"`);
  return { alias, keysDir, ...(cleared.length > 0 && { clearedEnvVars: cleared }) };
}

/**
 * Which of `others` has the very same key directory as `alias` (one directory
 * under two names, on a case-insensitive filesystem), if any.
 */
function sharedKeyDirOwner(root: string, alias: string, others: string[]): string | undefined {
  const id = (a: string): string | undefined => {
    try {
      const st = fs.statSync(callerChildPath(root, a));
      return `${st.dev}:${st.ino}`;
    } catch {
      return undefined;
    }
  };
  const mine = id(alias);
  if (mine === undefined) return undefined;
  return others.find((a) => id(a) === mine);
}

/** Re-exported for callers that want to introspect config without re-importing. */
export type { RemoteServerConfig };
