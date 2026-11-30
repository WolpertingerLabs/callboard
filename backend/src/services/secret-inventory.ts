/**
 * Every secret-bearing file and directory under the data directory, checked
 * and tightened at daemon startup (`repairSecretModes`, `utils/secret-file.ts`).
 *
 * Paths are spelled here rather than imported from their owners so this runs
 * before any service module loads. `secret-file.guard.test.ts` pins each file
 * entry to the module that writes it and checks that module writes through the
 * helper. Add an entry here whenever a new credential lands on disk.
 *
 * Not here, on purpose:
 * - `$CODEX_HOME` and `~/.claude`: the engines' own homes, which they manage.
 * - Sandbox session dirs (`sandbox-desktop/`, `sandbox-deliverables/`): their
 *   owners create them 0700 all the way down and refuse anything else; only
 *   the roots are listed. The session token inside is deliberately 0444.
 * - Drawlatch OAuth tokens: held in memory by the daemon, never written.
 */
import { join } from "path";
import { DATA_DIR, DEFAULT_MCP_LOCAL_DIR, DEFAULT_MCP_REMOTE_DIR, ENV_FILE, LEGACY_MCP_LOCAL_DIR, LEGACY_MCP_REMOTE_DIR } from "../utils/paths.js";
import { repairSecretModes, type SecretPathEntry, type SecretRepairLog, type SecretRepairReport } from "../utils/secret-file.js";

/** Public keys stay readable; everything else in a key tree is owner-only. */
const PUBLIC_KEY = /\.pub\.pem$/;

/** Files under the data dir that hold credentials or auth state, relative to it. */
export const SECRET_FILES = [
  ".env", // password hash + salt, provider settings
  "api-keys.json", // API key hashes
  "sessions.json", // login session tokens
  "agent-settings.json", // Anthropic / OpenRouter / Codex / pi keys
  "user-contact.json", // operator contact details (PII)
  "trusted-folders.json", // which folders may run repo hooks
] as const;

/** Directories under the data dir that hold credentials, records or runtime state, relative to it. */
export const SECRET_DIRS = [
  "chats", // chat records
  "held",
  "queue",
  "events",
  "workspaces",
  "run", // per-instance Claude settings files
  "sandbox-desktop", // sandbox sessions and their tokens
  "sandbox-deliverables",
  "storage",
] as const;

/** Directories walked entirely: every dir 0700, every file 0600 (public keys aside). */
export const SECRET_TREES = [
  "operator", // caller grant store + its seal key
  "pi-agent", // pi's auth.json
  "logs",
] as const;

export function secretInventory(dataDir: string = DATA_DIR): SecretPathEntry[] {
  // Every name here is an existing data-dir entry, classified in protected-paths.ts.
  const at = (name: string) => join(dataDir, ...[name]);
  const drawlatchDirs =
    dataDir === DATA_DIR
      ? [DEFAULT_MCP_LOCAL_DIR, DEFAULT_MCP_REMOTE_DIR, LEGACY_MCP_LOCAL_DIR, LEGACY_MCP_REMOTE_DIR]
      : [".drawlatch.local", ".drawlatch.remote", ".drawlatch", ".drawlatch-remote"].map(at);
  return [
    { path: dataDir, kind: "dir" },
    ...SECRET_FILES.map((name): SecretPathEntry => ({ path: name === ".env" && dataDir === DATA_DIR ? ENV_FILE : at(name), kind: "file" })),
    ...SECRET_DIRS.map((name): SecretPathEntry => ({ path: at(name), kind: "dir" })),
    ...SECRET_TREES.map((name): SecretPathEntry => ({ path: at(name), kind: "tree", publicFiles: PUBLIC_KEY })),
    // Drawlatch config dirs: keys, vault, configs, .env, caller dirs, the event-stream token.
    ...drawlatchDirs.map((path): SecretPathEntry => ({ path, kind: "tree", publicFiles: PUBLIC_KEY })),
  ];
}

/** Startup check: tighten loose modes across the inventory. Never throws. */
export function repairDataDirSecretModes(log: SecretRepairLog, dataDir: string = DATA_DIR): SecretRepairReport {
  const report = repairSecretModes(secretInventory(dataDir), log);
  if (report.repaired.length > 0) log.info(`Tightened permissions on ${report.repaired.length} credential path(s).`);
  return report;
}
