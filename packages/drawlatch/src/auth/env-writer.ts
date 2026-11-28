import { writeFileSync, existsSync, mkdirSync } from 'node:fs';

import { getConfigDir, getEnvFilePath } from '../shared/config.js';
import { writeEnvUpdates } from '../shared/env-utils.js';

/** Ensure the daemon's config dir and .env file exist before reading/writing. */
function ensureEnvFile(): void {
  mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
  const envFile = getEnvFilePath();
  if (!existsSync(envFile)) {
    writeFileSync(envFile, '', { mode: 0o600 });
  }
}

/**
 * Read the current .env file, update or add the specified key/value pairs,
 * and replace it atomically (0600 for a new file). Keys in `keysToRemove` are
 * deleted entirely. Goes through the same dotenv-checked writer as secrets
 * (`writeEnvUpdates`), so comments in the file are not kept. Does not touch
 * process.env.
 */
export function updateEnvFile(updates: Record<string, string>, keysToRemove: string[] = []): void {
  ensureEnvFile();
  writeEnvUpdates(updates, keysToRemove);
}
