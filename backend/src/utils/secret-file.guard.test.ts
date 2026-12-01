/**
 * Source guard for credential file modes (utils/secret-file.ts).
 *
 * 1. Every credential file in the startup inventory (services/secret-inventory.ts)
 *    is pinned to the module that writes it, and that module writes it through
 *    `writeSecretFileSync`: none of its raw write calls (`writeFileSync`,
 *    `atomicWriteFileSync`, ...) may target anything but the non-secret paths
 *    listed for it.
 * 2. Spelling out 0o600 / 0o700 by hand is how a writer ends up depending on
 *    the umask or keeping an old file's mode. Only the modules below may, each
 *    for a stated reason; a new one should call the helper instead (or, if it
 *    truly needs its own O_EXCL / append / descriptor handling, be added here
 *    with its reason).
 *
 * Comments are stripped first, so prose about modes doesn't count.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SECRET_DIRS, SECRET_FILES, SECRET_TREES } from "../services/secret-inventory.js";
import { OPEN_DATA_DIR_ENTRIES, PROTECTED_DATA_DIR_ENTRIES } from "../services/protected-paths.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(SRC, "..", "..");

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "__fixtures__" ? [] : sourceFiles(path);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name) ? [path] : [];
  });
}

const read = (rel: string) => stripComments(readFileSync(join(SRC, rel), "utf8"));

/** Raw write calls, and the rest of the line they start on (their arguments). */
const RAW_WRITE = /\b(writeFileSync|atomicWriteFileSync|writeFileDurableSync|appendFileSync|createWriteStream|writeFile)\(([^\n]*)/g;

/**
 * Each inventory file → the module that writes it, and the first arguments its
 * raw writes may still take (non-secret files written by the same module).
 */
const WRITERS: Record<(typeof SECRET_FILES)[number], { module: string; rawWritesAllowed?: RegExp }> = {
  ".env": { module: "utils/paths.ts", rawWritesAllowed: /^IGNORED_DIRS_CONFIG_FILE,/ },
  "api-keys.json": { module: "utils/json-file-store.ts" },
  "sessions.json": { module: "utils/json-file-store.ts" },
  "agent-settings.json": { module: "services/agent-settings.ts" },
  "user-contact.json": { module: "services/user-contact.ts" },
  "trusted-folders.json": { module: "services/repo-config-trust.ts" },
};

describe("credential files are written through the secret-file helper", () => {
  // secret-inventory.ts joins its names through a helper the protected-paths
  // scan can't read, so check here that each is already a classified entry.
  it("every inventory name is a data-dir entry protected-paths.ts already classifies", () => {
    const known = new Set([...PROTECTED_DATA_DIR_ENTRIES.map((e) => e.name), ...OPEN_DATA_DIR_ENTRIES]);
    expect([...SECRET_FILES, ...SECRET_DIRS, ...SECRET_TREES].filter((name) => !known.has(name))).toEqual([]);
  });

  it("every inventory file has a pinned writer", () => {
    expect(Object.keys(WRITERS).sort()).toEqual([...SECRET_FILES].sort());
  });

  // The two JSON stores name their files in their own modules.
  it.each([
    ["services/api-keys.ts", "api-keys.json"],
    ["services/sessions.ts", "sessions.json"],
  ])("%s keeps %s in the JSON file store", (module, file) => {
    const source = read(module);
    expect(source).toContain(file);
    expect(source).toMatch(/createJsonFileStore(<[^>]*>)?\(/);
    expect([...source.matchAll(RAW_WRITE)]).toEqual([]);
  });

  it.each(Object.entries(WRITERS))("%s: %o", (_file, { module, rawWritesAllowed }) => {
    const source = read(module);
    expect(source).toMatch(/from "\.{1,2}\/(utils\/)?secret-file\.js"/);
    expect(source).toMatch(/\bwriteSecretFile(InPlace)?Sync\(/);
    const offenders = [...source.matchAll(RAW_WRITE)].filter((m) => !rawWritesAllowed?.test(m[2].trim())).map((m) => `${m[1]}(${m[2].trim()}`);
    expect(offenders).toEqual([]);
  });

  it("the caller grant store, its seal key and imported private keys go through the helper", () => {
    const grants = read("services/caller-grants.ts");
    expect(grants).toMatch(/writeSecretFileSync\(KEY_FILE,/);
    expect(grants).toMatch(/writeSecretFileSync\(GRANTS_FILE,/);
    const bundle = read("services/bundle-import.ts");
    expect(bundle.match(/writeSecretFileSync\(join\(callerDir, "(signing|exchange)\.key\.pem"\)/g)).toHaveLength(2);
    for (const m of bundle.matchAll(RAW_WRITE)) expect(m[2]).toMatch(/^join\((callerDir|serverDir), "(signing|exchange)\.pub\.pem"\),/);
  });
});

/** Modules that may spell out 0o600/0o700 themselves, and why. */
const HAND_ROLLED_MODES: Record<string, string> = {
  "utils/secret-file.ts": "the helper itself",
  "services/agent-settings.ts": "mkdir 0700 of the drawlatch config dirs; repaired at startup",
  "services/bundle-import.ts": "mkdir 0700 of key dirs; repaired at startup",
  "services/caller-grants.ts": "refuses a foreign-owned operator dir, then chmods it; files go through the helper",
  "services/repo-config-trust.ts": "O_EXCL lock file",
  "services/held-message-service.ts": "atomic write of a fresh 0600 temp file",
  "services/local-daemon.ts": "mkdir 0700 of the drawlatch config dir",
  "services/claude-settings-file.ts": "fresh O_EXCL files in its own 0700 run dir, chmod'ed",
  "services/app-plugin-hookless.ts": "fresh files in a fresh 0700 temp tree",
  "services/codex-sandbox-probe.ts": "throwaway probe files",
  "services/sandbox-builds.ts": "append-only build logs in a 0700 dir",
  "services/sandbox-containers.ts": "session dirs 0700 all the way down, chmod'ed; O_EXCL files",
  "services/sandbox-deliverables.ts": "O_EXCL|O_NOFOLLOW files in its own 0700 tree",
  "services/sandbox-desktop-settings.ts": "fresh 0600 temp file renamed into place",
  "services/sandbox-profile-store.ts": "O_EXCL files in its own 0700 tree, chmod'ed",
  "services/sandbox-profiles.ts": "download temp file in a 0700 dir",
  "utils/worktree-trash.ts": "O_EXCL|O_NOFOLLOW temp file",
};

describe("no new hand-rolled credential modes", () => {
  it("only the listed modules spell out 0o600 / 0o700", () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => /\b0o[67]00\b/.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(SRC, file))
      .filter((rel) => !(rel in HAND_ROLLED_MODES));
    expect(offenders).toEqual([]);
  });

  it("the data dir is created through ensureDataDir (0700), never a bare mkdir", () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => /\bmkdir(Sync)?\(\s*DATA_DIR\b/.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("the CLI and the managed drawlatch daemon open their logs owner-only (openDaemonLog)", () => {
    const cli = stripComments(readFileSync(join(REPO, "bin", "callboard.js"), "utf8"));
    expect(cli).toMatch(/openDaemonLog\(LOG_FILE\)/);
    expect(cli).not.toMatch(/openSync\(/);
    expect(cli).toMatch(/writePidFile\(PID_FILE,/);
    const daemon = read("services/local-daemon.ts");
    expect(daemon).toMatch(/openDaemonLog\(logFile\)/);
    expect(daemon).not.toMatch(/openSync\(/);
  });
});
