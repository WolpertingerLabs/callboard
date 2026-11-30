/**
 * Startup `.env` loading, with the checks from `dotenv-format.ts` applied
 * before anything reaches `process.env`.
 *
 * Plain `dotenv.config` applies whatever the file says, last assignment wins.
 * Before the instance-name fix an API key could get extra assignments written
 * into the data directory's `.env`, and a file written then is still on disk
 * after the upgrade. So each file is checked first:
 *
 * - an INSTANCE_NAME that fails `isValidInstanceName` is not applied;
 * - auth keys (`AUTH_ENV_KEY_GROUPS`) assigned more than once with values that
 *   disagree are not applied from that file — login then behaves as if this
 *   file set no password, rather than trusting whichever line came last;
 * - other disagreeing duplicates are warned about;
 * - operator-only keys (`OPERATOR_ONLY_ENV_KEYS`) are never applied: they come
 *   from the daemon's own environment, and a file value copied into
 *   `process.env` would reach the next daemon through a restart. See
 *   `utils/operator-env.ts`.
 *
 * Everything else is applied exactly as `dotenv.config({ override: true })`
 * would.
 */
import { existsSync, readFileSync } from "fs";
import dotenv from "dotenv";
import { checkEnvContent } from "./dotenv-format.js";
import { isValidInstanceName } from "./paths.js";
import { isOperatorOnlyEnvKey } from "./operator-env.js";

/** The per-key checks applied to every `.env` the daemon loads. */
export const ENV_VALUE_VALIDATORS: Record<string, (value: string) => boolean> = {
  // Empty is "not set": ensureInstanceName fills it in, so it is not warned about.
  INSTANCE_NAME: (value) => value === "" || isValidInstanceName(value),
};

/**
 * Load `file` into `target` (default `process.env`) with override semantics,
 * after the checks above. Returns what was applied, or undefined when the file
 * does not exist. Warnings go to `warn` (default `console.warn`).
 */
export function loadCheckedEnvFile(
  file: string,
  opts: { target?: NodeJS.ProcessEnv | Record<string, string | undefined>; warn?: (msg: string) => void } = {},
): Record<string, string> | undefined {
  if (!existsSync(file)) return undefined;
  const target = opts.target ?? process.env;
  const warn = opts.warn ?? ((msg: string) => console.warn(`[callboard] ${msg}`));
  const { parsed, warnings } = checkEnvContent(readFileSync(file, "utf-8"), file, ENV_VALUE_VALIDATORS);
  for (const w of warnings) warn(w);
  const ignored = Object.keys(parsed).filter(isOperatorOnlyEnvKey).sort();
  for (const key of ignored) delete parsed[key];
  if (ignored.length) {
    warn(
      `${file} sets ${ignored.join(", ")}, which Callboard reads from its own process environment only. Ignoring ${ignored.length > 1 ? "them" : "it"} from this file.`,
    );
  }
  dotenv.populate(target as NodeJS.ProcessEnv, parsed, { override: true });
  return parsed;
}
