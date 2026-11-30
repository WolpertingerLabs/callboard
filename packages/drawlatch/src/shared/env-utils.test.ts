/**
 * .env writes go through dotenv's grammar: every write must read back, via
 * the same parser the daemon loads .env with, as exactly the map written.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';

import { loadEnvFile, serializeEnv, setEnvVars, setCallerSecrets } from './env-utils.js';
import { updateEnvFile } from '../auth/env-writer.js';
import type { RemoteServerConfig } from './config.js';

let dir: string;
const envFile = () => path.join(dir, '.env');
const parsed = () => dotenv.parse(fs.readFileSync(envFile(), 'utf-8'));
const touched = ['DL_TEST_A', 'DL_TEST_B', 'DL_TEST_C'];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-env-utils-'));
  process.env.MCP_CONFIG_DIR = dir;
});

afterEach(() => {
  delete process.env.MCP_CONFIG_DIR;
  for (const key of touched) Reflect.deleteProperty(process.env, key);
  fs.rmSync(dir, { recursive: true, force: true });
});

const PEM =
  '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\nabc+/=\n-----END PRIVATE KEY-----';

const VALUES: [string, string][] = [
  ['double quote', 'a"b'],
  ['single quote', "a'b"],
  ['backtick', 'a`b'],
  ['backslash', 'a\\b'],
  ['literal backslash-n', 'a\\nb'],
  ['hash', 'a#b'],
  ['space then hash', ' a #b'],
  ['equals signs', 'k=v=w'],
  ['dollar expressions', '$X ${Y}'],
  ['leading and trailing spaces', '  padded  '],
  ['tab', 'a\tb'],
  ['PEM block', PEM],
  ['JSON key with \\n escapes', JSON.stringify({ private_key: PEM, type: 'service_account' })],
  ['multiline with key-like interior lines', 'first\nAUTH_PASSWORD_HASH=x\nZZZ=last'],
  ['multiline with two quote kinds', 'it\'s "quoted"\nline two'],
  ['trailing backslash', 'ends\\'],
  ['quote characters only', `'"\``],
  ['multiline with all three quote characters', 'a\'b"c`d\ne'],
  ['astral character', 'emoji \u{1F600} ok'],
];

describe('setEnvVars round-trips through dotenv', () => {
  it.each(VALUES)('%s', (_label, value) => {
    setEnvVars({ DL_TEST_A: value });
    setEnvVars({ DL_TEST_B: 'unrelated' });
    expect(parsed()).toEqual({ DL_TEST_A: value, DL_TEST_B: 'unrelated' });
    expect(loadEnvFile()).toEqual({ DL_TEST_A: value, DL_TEST_B: 'unrelated' });
    expect(process.env.DL_TEST_A).toBe(value);
  });
});

describe('setEnvVars rejects what .env cannot hold', () => {
  it.each([
    ['carriage return', 'a\rb'],
    ['NUL', 'a\0b'],
    ['escape', 'a\x1bb'],
    ['DEL', 'a\x7fb'],
    ['multiline with all three quote characters and a literal \\n', 'a\'b"c`d\\n\ne'],
  ])('%s, leaving the file unchanged', (_label, value) => {
    setEnvVars({ DL_TEST_A: 'kept' });
    const before = fs.readFileSync(envFile());
    expect(() => setEnvVars({ DL_TEST_B: 'new', DL_TEST_C: value })).toThrow(/DL_TEST_C/);
    expect(fs.readFileSync(envFile()).equals(before)).toBe(true);
    expect(process.env.DL_TEST_B).toBeUndefined();
    expect(process.env.DL_TEST_C).toBeUndefined();
  });

  it('never includes the value in the error', () => {
    expect(() => setEnvVars({ DL_TEST_A: 'sekrit\0value' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('sekrit') as string }),
    );
  });

  it('rejects keys dotenv cannot read back', () => {
    expect(() => serializeEnv({ 'BAD KEY': 'x' })).toThrow(/Invalid .env key/);
    expect(() => serializeEnv({ 'A=B': 'x' })).toThrow(/Invalid .env key/);
  });
});

describe('setEnvVars deletion and file handling', () => {
  it('removes a deleted key from process.env', () => {
    setEnvVars({ DL_TEST_A: 'x', DL_TEST_B: 'y' });
    setEnvVars({ DL_TEST_A: '' });
    expect('DL_TEST_A' in process.env).toBe(false);
    expect(parsed()).toEqual({ DL_TEST_B: 'y' });
  });

  it('creates a new file 0600, keeps it 0600, and leaves no temp files', () => {
    setEnvVars({ DL_TEST_A: 'x' });
    expect(fs.statSync(envFile()).mode & 0o777).toBe(0o600);
    setEnvVars({ DL_TEST_B: 'y' });
    expect(fs.statSync(envFile()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['.env']);
  });

  it('ends a rewrite of a loose existing file at 0600', () => {
    fs.writeFileSync(envFile(), 'DL_TEST_A=x\n');
    fs.chmodSync(envFile(), 0o644);
    setEnvVars({ DL_TEST_B: 'y' });
    expect(fs.statSync(envFile()).mode & 0o777).toBe(0o600);
    expect(parsed()).toEqual({ DL_TEST_A: 'x', DL_TEST_B: 'y' });
  });

  it('re-reads an existing file the way dotenv does, adding no keys', () => {
    // A file as the old line-based writer could leave it, plus a comment.
    const legacy = [
      '# comment',
      'OLD_ONE="\\"first"',
      'OLD_TWO=plain',
      "OLD_THREE='single quoted'",
      'OLD_FOUR="multi',
      'line"',
      '',
    ].join('\n');
    fs.writeFileSync(envFile(), legacy, { mode: 0o600 });
    const before = dotenv.parse(legacy);
    expect(loadEnvFile()).toEqual(before);
    setEnvVars({ DL_TEST_A: 'x' });
    expect(parsed()).toEqual({ ...before, DL_TEST_A: 'x' });
  });
});

describe('files written by an older drawlatch', () => {
  // The old writer escaped `\` and `"` inside double quotes, which dotenv never
  // unescapes: `C:\\repo` reads back with a CR (dotenv expands `\r`), and
  // `\"` keeps its backslash. Those values must be carried through as they read
  // today, not re-validated, so later writes keep working.
  const legacy = [
    'OLD_PATH="C:\\repo"',
    'OLD_QUOTE="say \\"hi\\""',
    'OLD_NL="one\\ntwo"',
    'export OLD_EXPORT=exported',
    'OLD_COLON: colon',
    'OLD_DUP=first',
    'OLD_DUP=second',
    '',
  ].join('\n');
  const before = dotenv.parse(legacy);

  beforeEach(() => {
    fs.writeFileSync(path.join(dir, '.env'), legacy, { mode: 0o600 });
  });

  afterEach(() => {
    for (const k of ['ALICE_NEW', 'AUTH_PASSWORD_HASH', 'AUTH_PASSWORD_SALT']) {
      Reflect.deleteProperty(process.env, k);
    }
  });

  it('really holds a value the new writer would refuse to set', () => {
    expect(before.OLD_PATH).toContain('\r');
    expect(() => setEnvVars({ DL_TEST_A: before.OLD_PATH })).toThrow(/control character/);
  });

  it('keeps every existing value through set_secrets and a password change', () => {
    const cfg: RemoteServerConfig = {
      host: '127.0.0.1',
      port: 0,
      callers: { alice: { connections: [] } },
      rateLimitPerMinute: 60,
    };
    setCallerSecrets({ NEW: 'fresh' }, 'alice', cfg);
    expect(parsed()).toEqual({ ...before, ALICE_NEW: 'fresh' });

    updateEnvFile({ AUTH_PASSWORD_HASH: 'h', AUTH_PASSWORD_SALT: 's' });
    expect(parsed()).toEqual({
      ...before,
      ALICE_NEW: 'fresh',
      AUTH_PASSWORD_HASH: 'h',
      AUTH_PASSWORD_SALT: 's',
    });

    // Deleting a legacy key, and a later write, keep the rest.
    setEnvVars({ OLD_DUP: '' });
    const { OLD_DUP: _dup, ...rest } = before;
    expect(parsed()).toEqual({
      ...rest,
      ALICE_NEW: 'fresh',
      AUTH_PASSWORD_HASH: 'h',
      AUTH_PASSWORD_SALT: 's',
    });
  });

  it('still refuses a bad new value next to legacy entries', () => {
    const raw = fs.readFileSync(path.join(dir, '.env'));
    expect(() => setEnvVars({ DL_TEST_A: 'bad\rvalue' })).toThrow(/DL_TEST_A/);
    expect(fs.readFileSync(path.join(dir, '.env')).equals(raw)).toBe(true);
  });
});

describe('hand-edited lines that run into a neighbour', () => {
  it('rewrites carried entries in the standard form when their text would merge', () => {
    // A value that only looks like an opening quote reads back on its own,
    // but a later quote character would close it and swallow the lines between.
    fs.writeFileSync(path.join(dir, '.env'), 'DL_TEST_A="unclosed\nDL_TEST_B=2\n', {
      mode: 0o600,
    });
    const before = dotenv.parse(fs.readFileSync(path.join(dir, '.env'), 'utf-8'));
    expect(before).toEqual({ DL_TEST_A: '"unclosed', DL_TEST_B: '2' });
    // Kept as written, the new line's closing quote would swallow DL_TEST_B.
    expect(dotenv.parse('DL_TEST_A="unclosed\nDL_TEST_B=2\nDL_TEST_C=x"\n')).not.toEqual({
      ...before,
      DL_TEST_C: 'x"',
    });
    setEnvVars({ DL_TEST_C: 'x"' });
    expect(parsed()).toEqual({ ...before, DL_TEST_C: 'x"' });
    expect(fs.readFileSync(path.join(dir, '.env'), 'utf-8')).not.toContain('DL_TEST_A="unclosed');
  });

  it('writes nothing when the standard form fails the whole-file check too', () => {
    const legacy = 'DL_TEST_A="unclosed\nDL_TEST_B=2\n';
    fs.writeFileSync(path.join(dir, '.env'), legacy, { mode: 0o600 });
    // Fail every whole-file check (the content ends with the new key's line).
    const real = dotenv.parse.bind(dotenv);
    const spy = vi
      .spyOn(dotenv, 'parse')
      .mockImplementation((src) =>
        String(src).includes('DL_TEST_C=') && String(src).includes('DL_TEST_B=') ? {} : real(src),
      );
    try {
      expect(() => setEnvVars({ DL_TEST_C: 'a"b' })).toThrow(/would not read back/);
      const wholeFileChecks = spy.mock.calls.filter(
        ([src]) => String(src).includes('DL_TEST_C=') && String(src).includes('DL_TEST_B='),
      );
      expect(wholeFileChecks).toHaveLength(2); // the first try, then the retry
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(path.join(dir, '.env'), 'utf-8')).toBe(legacy);
    expect(process.env.DL_TEST_C).toBeUndefined();
  });
});

describe('value types and encoding', () => {
  it.each([
    ['a lone high surrogate', 'a\uD800b'],
    ['a lone low surrogate', 'a\uDC00b'],
    ['a reversed pair', '\uDC00\uD800'],
  ])('rejects %s', (_label, value) => {
    expect(() => setEnvVars({ DL_TEST_A: value })).toThrow(/not well-formed Unicode/);
    expect(fs.existsSync(path.join(dir, '.env'))).toBe(false);
  });

  it.each([[42], [true], [null], [{ a: 1 }]])('rejects the non-string value %j', (value) => {
    expect(() => setEnvVars({ DL_TEST_A: value as unknown as string })).toThrow(/must be a string/);
    const cfg: RemoteServerConfig = {
      host: '127.0.0.1',
      port: 0,
      callers: { alice: { connections: [] } },
      rateLimitPerMinute: 60,
    };
    expect(() => setCallerSecrets({ ONE: value as unknown as string }, 'alice', cfg)).toThrow(
      /Secret "ONE" must be a string/,
    );
    expect(fs.existsSync(path.join(dir, '.env'))).toBe(false);
  });
});

describe('setCallerSecrets', () => {
  function config(): RemoteServerConfig {
    return {
      host: '127.0.0.1',
      port: 0,
      callers: { alice: { connections: [] } },
      rateLimitPerMinute: 60,
    };
  }

  afterEach(() => {
    delete process.env.ALICE_ONE;
    delete process.env.ALICE_TWO;
  });

  it('keeps a multiline secret as one key across later writes', () => {
    const cfg = config();
    setCallerSecrets({ ONE: 'first\nALICE_INJECTED=x\nZZZ=last' }, 'alice', cfg);
    setCallerSecrets({ TWO: 'second' }, 'alice', cfg);
    expect(parsed()).toEqual({
      ALICE_ONE: 'first\nALICE_INJECTED=x\nZZZ=last',
      ALICE_TWO: 'second',
    });
  });

  it('writes nothing and leaves the mapping alone when any value is rejected', () => {
    const cfg = config();
    expect(() => setCallerSecrets({ ONE: 'fine', TWO: 'bad\rvalue' }, 'alice', cfg)).toThrow(
      /Secret "TWO"/,
    );
    expect(fs.existsSync(envFile())).toBe(false);
    expect(cfg.callers.alice.env).toBeUndefined();
    expect(process.env.ALICE_ONE).toBeUndefined();
  });

  it('reports a deleted secret as unset', () => {
    const cfg = config();
    setCallerSecrets({ ONE: 'x' }, 'alice', cfg);
    const { status } = setCallerSecrets({ ONE: '' }, 'alice', cfg);
    expect(status).toEqual({ ONE: false });
    expect('ALICE_ONE' in process.env).toBe(false);
    expect(cfg.callers.alice.env).toEqual({});
  });
});
