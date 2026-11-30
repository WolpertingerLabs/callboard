/**
 * Source guard for credential file modes (secret-file.ts).
 *
 * 1. The modules that write the config dir's credential files (.env, the two
 *    configs, private keys, the CLI's scaffolds and caller bundles) write them
 *    through `writeSecretFile` (or `writeFileAtomic`, its alias): their raw
 *    write calls may only target the non-secret files listed for them.
 * 2. Spelling out 0o600 / 0o700 by hand is how a writer ends up depending on
 *    the umask or keeping an old file's mode. Only the modules below may, each
 *    for a stated reason; a new one should use the helper (or, if it truly
 *    needs its own O_EXCL / append / descriptor handling, be added here with
 *    its reason).
 *
 * Comments are stripped first, so prose about modes doesn't count.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.(ts|js|mjs)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name) ? [p] : [];
  });
}

const read = (rel: string): string => stripComments(fs.readFileSync(path.join(PKG, rel), 'utf8'));

/** Raw write calls, and the rest of the line they start on (their arguments). */
const RAW_WRITE =
  /\b(writeFileSync|appendFileSync|createWriteStream|writeFile|writeNewFile)\(([^\n]*)/g;

/** Secret writers → first arguments their raw writes may still take (non-secret files). */
const WRITERS: Record<string, RegExp | null> = {
  'src/shared/config.ts': null, // remote.config.json (saveRemoteConfig)
  'src/shared/env-utils.ts': null, // .env
  'src/auth/env-writer.ts': null, // .env (admin password)
  'src/remote/admin-google.ts': null, // remote.config.json
  'src/shared/crypto/keys.ts': /^path\.join\(dir, '(signing|exchange)\.pub\.pem'\)/, // public keys
  'bin/drawlatch.js': /^(PID_FILE,|$)/, // pid file; the version cache (args on the next line)
};

describe('credential files are written through the secret-file helper', () => {
  it.each(Object.entries(WRITERS))('%s', (rel, allowed) => {
    const source = read(rel);
    expect(source).toMatch(/\b(writeSecretFile|writeFileAtomic)\(/);
    const offenders = [...source.matchAll(RAW_WRITE)]
      .filter((m) => !allowed?.test(m[2].trim()))
      .map((m) => `${m[1]}(${m[2].trim()}`);
    expect(offenders).toEqual([]);
  });

  it('the CLI scaffolds configs and .env, and writes caller bundles, through the helper', () => {
    const cli = read('bin/drawlatch.js');
    for (const target of ['proxyConfigPath', 'remoteConfigPath', 'ENV_FILE', 'outPath']) {
      expect(cli).toMatch(new RegExp(`writeSecretFile\\(${target},`));
    }
    expect(cli).toMatch(/mkdirSync\(LOG_DIR, \{ recursive: true, mode: 0o700 \}\)/);
    expect(cli).toMatch(/openSync\(LOG_FILE, "a", 0o600\)/);
  });

  it('the daemon checks the inventory at startup', () => {
    expect(read('src/remote/server.ts')).toMatch(/\brepairConfigDirSecretModes\(\)/);
  });
});

/** Modules that may spell out 0o600 / 0o700 themselves, and why. */
const HAND_ROLLED_MODES: Record<string, string> = {
  'src/shared/secret-file.ts': 'the helper itself',
  'src/shared/config.ts': 'mkdir 0700 of the config dir; repaired at startup',
  'src/shared/env-utils.ts': 'mkdir 0700 of the config dir; repaired at startup',
  'src/shared/migrations.ts': 'mkdir 0700 of a migrated key dir',
  'src/shared/caller-paths.ts': 'caller dirs 0700; writeNewFile is O_EXCL|O_NOFOLLOW and fchmods',
  'src/shared/crypto/key-manager.ts': 'per-file modes passed to writeNewFile (fchmod)',
  'src/cli/generate-keys.ts': 'per-file modes passed to replaceFiles (fchmod)',
  'src/remote/caller-bootstrap.ts': 'per-file modes passed to replaceFiles (fchmod)',
  'src/auth/sessions.ts': 'fresh O_EXCL 0600 temp file, renamed, then chmod',
  'src/remote/local-token.ts': 'O_EXCL temp file, fchmod',
  'src/remote/vault/crypto.ts': 'O_EXCL key file, fchmod (vault files stay in vault/)',
  'src/remote/vault/store.ts': 'O_EXCL temp file, fchmod (vault files stay in vault/)',
  'src/remote/audit-log.ts': 'append-only logs, dirs and files chmod/fchmod',
  'bin/drawlatch.js': 'log dir and log file opened for append; version cache',
};

describe('no new hand-rolled credential modes', () => {
  it('only the listed modules spell out 0o600 / 0o700', () => {
    const offenders = [...sourceFiles(path.join(PKG, 'src')), ...sourceFiles(path.join(PKG, 'bin'))]
      .filter((file) => /\b0o[67]00\b/.test(stripComments(fs.readFileSync(file, 'utf8'))))
      .map((file) => path.relative(PKG, file))
      .filter((rel) => !Object.hasOwn(HAND_ROLLED_MODES, rel));
    expect(offenders).toEqual([]);
  });
});
