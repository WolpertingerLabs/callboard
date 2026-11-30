import { existsSync } from 'node:fs';

import { getConfigDir, getEnvFilePath } from '../shared/config.js';
import { writeEnvUpdates } from '../shared/env-utils.js';
import { ensureSecretDir, writeSecretFile } from '../shared/secret-file.js';

/** Ensure the daemon's config dir and .env file exist before reading/writing. */
function ensureEnvFile(): void {
  ensureSecretDir(getConfigDir());
  const envFile = getEnvFilePath();
  if (!existsSync(envFile)) {
    writeSecretFile(envFile, '');
  }
}

/**
 * Read the current .env file, update or add the specified key/value pairs,
 * and replace it atomically, mode 0600. Keys in `keysToRemove` are
 * deleted entirely. Goes through the same dotenv-checked writer as secrets
 * (`writeEnvUpdates`), so comments in the file are not kept. Does not touch
 * process.env.
 */
export function updateEnvFile(updates: Record<string, string>, keysToRemove: string[] = []): void {
  ensureEnvFile();
  writeEnvUpdates(updates, keysToRemove);
}
