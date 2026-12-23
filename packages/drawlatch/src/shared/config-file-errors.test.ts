/** Errors about broken files and bodies: never the text the parser quotes, never a path for an agent. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSession } from '../auth/sessions.js';
import { readJsonCapped } from '../remote/safe-fetch.js';
import {
  ConfigFileError,
  agentErrorMessage,
  loadProxyConfig,
  loadRemoteConfig,
  readConfigObject,
} from './config.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-cfgerr-'));
  vi.stubEnv('MCP_CONFIG_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('did not throw');
}

describe('readConfigObject', () => {
  const read = (text: string) => {
    const file = path.join(dir, 'x.json');
    fs.writeFileSync(file, text);
    return thrown(() => readConfigObject(file));
  };

  it('says where, not what', () => {
    const err = read('{\n  "a": "secret-canary",\n}');
    expect(err).toBeInstanceOf(ConfigFileError);
    expect(err.message).toBe('x.json is not valid JSON (line 3, column 1)');
    expect(read('["secret-canary"]').message).toBe('x.json must hold a JSON object');
  });

  // Node names no position for the first four.
  it.each([
    ['{\n  "a": secret-canary\n}', 2, 8],
    ['secret-canary', 1, 1],
    ['{"a": tru, "b": "secret-canary at position 3"}', 1, 10],
    ['{"a": .5}', 1, 7],
    ['{"a": "secret-canary"', 1, 22],
    ['{"a": "secret-canary\n"}', 1, 21],
    ['{"a": "\\u12zz"}', 1, 12],
    ['{"a": 1} secret-canary', 1, 10],
    ['', 1, 1],
    // The message quotes this one, position and all.
    [`@ at position 99${' '.repeat(20)}`, 1, 1],
  ])('finds the place in %j', (text, line, column) => {
    expect(read(text).message).toBe(`x.json is not valid JSON (line ${line}, column ${column})`);
  });

  it('gives the reason a file could not be read, without its directory', () => {
    const err = thrown(() => readConfigObject(dir));
    expect(err).toBeInstanceOf(ConfigFileError);
    expect(err.message).toBe(`${path.basename(dir)} could not be read (EISDIR)`);
  });
});

it.each([
  ['remote.config.json', loadRemoteConfig],
  ['proxy.config.json', loadProxyConfig],
])('%s is not quoted when it cannot be parsed', (name, load) => {
  fs.writeFileSync(path.join(dir, name), '{"x": secret-canary}');
  const { message } = thrown(load);
  expect(message).toContain(`${name} is not valid JSON`);
  expect(message).not.toMatch(/canary|Unexpected/);
  expect(message).not.toContain(dir);
});

it('an agent gets neither the file nor its path', () => {
  expect(agentErrorMessage(new ConfigFileError('remote.config.json is …'))).not.toContain('.json');
  const errno = thrown(() => fs.readFileSync(path.join(dir, 'nope')));
  expect(agentErrorMessage(errno)).toContain('ENOENT');
  expect(agentErrorMessage(errno)).not.toContain(dir);
  expect(agentErrorMessage(new Error('an ordinary one'))).toBe('an ordinary one');
  expect(agentErrorMessage(null)).toBe('null');
});

it('a response body is not quoted', async () => {
  const err = await readJsonCapped(new Response('body-canary'), 100).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SyntaxError);
  expect(String(err)).not.toContain('canary');
});

it('the session store is not quoted in the log', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/sessions.json'), 'session-canary');
  expect(getSession('a'.repeat(64))).toBeUndefined();
  expect(warn).toHaveBeenCalled();
  expect(JSON.stringify(warn.mock.calls)).not.toContain('canary');
});
