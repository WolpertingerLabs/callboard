import { ensureDataDir, writeEnvAssignments } from "./paths.js";

/**
 * Read the current .env file contents, update or add the specified
 * key-value pairs, and write the file back with mode 0o600.
 *
 * Goes through the shared safe writer (`dotenv-format.ts`'s
 * `setEnvAssignments`): each key ends up as exactly one line — the first
 * existing line for it is replaced, later duplicates are dropped, a new key is
 * appended before any trailing blank lines — and every value is quoted as
 * needed and proved to parse back to itself. A value with a line break,
 * control character or other content that cannot round-trip throws
 * `EnvValueError` and nothing is written.
 *
 * Keys listed in `keysToRemove` will have their lines deleted entirely
 * (used to remove the plaintext AUTH_PASSWORD after migration).
 */
export function updateEnvFile(updates: Record<string, string>, keysToRemove: string[] = []): void {
  ensureDataDir();
  writeEnvAssignments(updates, keysToRemove);
}
