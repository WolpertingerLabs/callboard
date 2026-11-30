/**
 * Keys the daemon takes from its own process environment only — the README's
 * "process environment only" variables — and the boot-time snapshot of them.
 *
 * Each is read while the server's modules load, before `index.ts` applies the
 * data directory's and the package root's `.env`, so on a cold start a value in
 * either file is never seen. That alone was not enough: the loader still
 * copied the file's value into `process.env`, and everything that inherits
 * `process.env` carried it on — `POST /api/restart` spawns `callboard restart`
 * with it, `callboard start` spreads its own environment into the new daemon,
 * and an agent's shell that runs `callboard restart` inherits it too. One
 * restart later the `.env` value was the "process environment" value. For
 * `CALLBOARD_TRUSTED_ORIGINS` and `CALLBOARD_UNPROTECTED_CONTROL_PATHS` that is
 * a security boundary: an agent that can write `.env` must not be able to
 * widen what the daemon trusts.
 *
 * So two things hold these keys to the operator's value:
 *
 * - `loadCheckedEnvFile` never applies them from a file (and says so), so
 *   `process.env` never holds a `.env`-derived value for them;
 * - {@link operatorChildEnv} rebuilds them from the snapshot taken here, at
 *   module load, for any process the daemon spawns to replace itself — in case
 *   anything assigned one at runtime.
 */

/** Read from the daemon's environment only; a `.env` assignment is ignored. Keep in step with the README. */
export const OPERATOR_ONLY_ENV_KEYS: readonly string[] = [
  "CALLBOARD_DATA_DIR",
  "CALLBOARD_WORKSPACES_DIR",
  "CALLBOARD_MAX_BACKGROUND_HOLD_MS",
  "CALLBOARD_SANDBOX_IMAGE",
  "CALLBOARD_UNPROTECTED_CONTROL_PATHS",
  "CALLBOARD_TRUSTED_ORIGINS",
  // Disk quotas (utils/disk-quotas.ts): an agent that can write `.env` must not raise them.
  "CALLBOARD_CANVAS_MAX_VERSIONS",
  "CALLBOARD_CANVAS_MAX_MB",
  "CALLBOARD_CANVAS_TOTAL_MB",
  "CALLBOARD_UPLOADS_TOTAL_MB",
  "CALLBOARD_UPLOAD_ORPHAN_HOURS",
  "SESSION_COOKIE_NAME",
  "LOG_LEVEL",
];

export function isOperatorOnlyEnvKey(key: string): boolean {
  return OPERATOR_ONLY_ENV_KEYS.includes(key);
}

/** What the operator's environment said for each key when this module loaded: before any `.env`. */
const BOOT_SNAPSHOT: Readonly<Record<string, string | undefined>> = Object.freeze(
  Object.fromEntries(OPERATOR_ONLY_ENV_KEYS.map((key) => [key, process.env[key]])),
);

/**
 * `env` (default `process.env`) with every operator-only key set back to its
 * boot value, or removed when the operator did not set it. For the
 * environment of a process that becomes the next daemon.
 */
export function operatorChildEnv(
  env: NodeJS.ProcessEnv = process.env,
  snapshot: Readonly<Record<string, string | undefined>> = BOOT_SNAPSHOT,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of OPERATOR_ONLY_ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}
