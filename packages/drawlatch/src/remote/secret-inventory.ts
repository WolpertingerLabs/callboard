/**
 * Every secret-bearing file and directory in the config dir, checked and
 * tightened by the daemon at startup (`repairSecretModes`, secret-file.ts).
 * Add an entry whenever a new credential lands on disk.
 *
 * Named files and known subdirectories only: the config dir is configurable
 * (MCP_CONFIG_DIR) and may hold things that aren't ours, so its top level is
 * never swept wholesale.
 *
 * Not here: OAuth access tokens (held in memory, never written).
 */
import path from 'node:path';

import {
  getConfigDir,
  getEnvFilePath,
  getKeysDir,
  getProxyConfigPath,
  getRemoteConfigPath,
} from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import {
  repairSecretModes,
  type SecretPathEntry,
  type SecretRepairLog,
  type SecretRepairReport,
} from '../shared/secret-file.js';
import { auditRootDir } from './audit-log.js';
import { getLocalStreamTokenPath } from './local-token.js';
import { webhookReplayDir } from './ingestors/webhook/replay-store.js';
import { vaultFile } from './vault/store.js';

/** Public keys stay readable; everything else in a key tree is owner-only. */
const PUBLIC_KEY = /\.pub\.pem$/;

/** The inventory for the current config dir (MCP_CONFIG_DIR, read now). */
export function secretInventory(): SecretPathEntry[] {
  const configDir = getConfigDir();
  const tree = (p: string): SecretPathEntry => ({ path: p, kind: 'tree', publicFiles: PUBLIC_KEY });
  const file = (p: string): SecretPathEntry => ({ path: p, kind: 'file' });
  return [
    { path: configDir, kind: 'dir' },
    file(getEnvFilePath()), // connection secrets, admin password hash
    file(getProxyConfigPath()),
    file(getRemoteConfigPath()), // callers, their env literals
    file(vaultFile()), // vault items (its key is under keys/)
    file(getLocalStreamTokenPath(configDir)), // event-stream bearer token
    tree(getKeysDir()), // server + caller private keys, vault key
    tree(path.join(configDir, 'data')), // dashboard sessions
    tree(auditRootDir()), // ingested event logs
    tree(path.join(configDir, 'logs')),
    tree(webhookReplayDir()), // webhook delivery IDs bound to body hashes
  ];
}

/** Startup check: tighten loose modes across the inventory. Never throws. */
export function repairConfigDirSecretModes(
  log: SecretRepairLog = createLogger('secret-modes'),
): SecretRepairReport {
  const report = repairSecretModes(secretInventory(), log);
  if (report.repaired.length > 0) {
    log.info(`Tightened permissions on ${report.repaired.length} credential path(s).`);
  }
  return report;
}
