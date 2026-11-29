/**
 * The channel client authenticates as exactly the caller it is given, never a
 * fallback: the reserved NO_CALLER_ALIAS (a host's "this session has no
 * caller") and any alias that fails CALLER_ALIAS_REGEX are refused before a
 * key is read or a request is sent, even when a "default" caller is set up
 * and a directory under the reserved name has been planted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CALLER_ALIAS_REGEX, NO_CALLER_ALIAS, assertUsableCallerAlias } from '../shared/config.js';
import { CALLER_ALIAS_REGEX as BOOTSTRAP_REGEX } from '../remote/caller-bootstrap.js';
import { createChannelClient } from './client.js';

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-client-'));
const originalEnv = { ...process.env };

beforeAll(() => {
  process.env.MCP_CONFIG_DIR = configDir;
  fs.writeFileSync(
    path.join(configDir, 'proxy.config.json'),
    JSON.stringify({ remoteUrl: 'http://127.0.0.1:1' }),
  );
  for (const dir of ['keys/server', 'keys/callers/default', `keys/callers/${NO_CALLER_ALIAS}`]) {
    fs.mkdirSync(path.join(configDir, dir), { recursive: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...originalEnv, MCP_CONFIG_DIR: configDir };
});

afterAll(() => {
  process.env = originalEnv;
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe('NO_CALLER_ALIAS', () => {
  it('can never be enrolled: it fails the caller-alias rule', () => {
    expect(CALLER_ALIAS_REGEX.test(NO_CALLER_ALIAS)).toBe(false);
    expect(BOOTSTRAP_REGEX).toBe(CALLER_ALIAS_REGEX);
  });

  it('assertUsableCallerAlias refuses it and malformed aliases, and passes a valid one', () => {
    expect(() => assertUsableCallerAlias(NO_CALLER_ALIAS)).toThrow(/No caller/);
    for (const bad of ['../default', 'a/b', '.hidden', '-x', '']) {
      expect(() => assertUsableCallerAlias(bad)).toThrow(/Invalid caller alias/);
    }
    expect(assertUsableCallerAlias('default')).toBe('default');
  });
});

describe('createChannelClient', () => {
  it.each([
    ['MCP_KEY_ALIAS set to the reserved alias', { env: NO_CALLER_ALIAS }, /No caller/],
    ['an explicit reserved callerAlias', { callerAlias: NO_CALLER_ALIAS }, /No caller/],
    ['a traversal alias', { env: '../callers/default' }, /Invalid caller alias/],
  ])(
    'refuses %s without reading keys or sending anything (no fallback to "default")',
    async (_label, how, message) => {
      if ('env' in how) process.env.MCP_KEY_ALIAS = how.env;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const readSpy = vi.spyOn(fs, 'readFileSync');
      const client = createChannelClient({
        ...('callerAlias' in how && { callerAlias: how.callerAlias }),
        log: () => undefined,
      });
      await expect(client.send('list_routes', {})).rejects.toThrow(message);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        readSpy.mock.calls.some(([p]) => String(p).includes(`${path.sep}callers${path.sep}`)),
      ).toBe(false);
    },
  );
});

describe('caller key directory', () => {
  it('refuses a symlinked caller key dir before reading a key or sending anything', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-client-outside-'));
    try {
      fs.symlinkSync(outside, path.join(configDir, 'keys', 'callers', 'linked'));
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const readSpy = vi.spyOn(fs, 'readFileSync');
      const client = createChannelClient({ callerAlias: 'linked', log: () => undefined });
      const err = await client.send('list_routes', {}).catch((e: unknown) => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/Refusing caller keys for "linked"/);
      expect((err as Error).message).not.toContain(outside);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        readSpy.mock.calls.some(([p]) => String(p).includes(`${path.sep}callers${path.sep}`)),
      ).toBe(false);
    } finally {
      fs.rmSync(path.join(configDir, 'keys', 'callers', 'linked'), { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
