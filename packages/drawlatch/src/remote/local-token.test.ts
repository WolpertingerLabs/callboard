import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  bearerToken,
  configDirProblem,
  createRefusalLogger,
  getLocalStreamTokenPath,
  isLoopbackHostHeader,
  isLoopbackOrigin,
  issueLocalStreamToken,
  issueLocalStreamTokenOnListen,
  localHeaderProblem,
  readLocalStreamToken,
  tokensMatch,
} from './local-token.js';

const posix = process.platform !== 'win32';

const ignoreLog = (_message: string): void => undefined;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-local-token-'));
  fs.chmodSync(dir, 0o700);
});

afterEach(() => {
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('issueLocalStreamToken', () => {
  it('writes a 0600 file that readLocalStreamToken returns', () => {
    const issued = issueLocalStreamToken(dir);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readLocalStreamToken(dir)).toBe(issued.token);
    if (posix) {
      expect(fs.statSync(getLocalStreamTokenPath(dir)).mode & 0o777).toBe(0o600);
    }
    // No temp files left behind.
    expect(fs.readdirSync(dir)).toEqual(['events-stream.token']);
  });

  it('issues a new token on every call', () => {
    const a = issueLocalStreamToken(dir);
    const b = issueLocalStreamToken(dir);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.token).not.toBe(b.token);
    expect(readLocalStreamToken(dir)).toBe(b.token);
  });

  it.runIf(posix)('replaces a symlink at the token path instead of writing through it', () => {
    const victim = path.join(os.tmpdir(), `drawlatch-victim-${process.pid}-${Date.now()}`);
    fs.writeFileSync(victim, 'original\n');
    try {
      fs.symlinkSync(victim, getLocalStreamTokenPath(dir));
      const issued = issueLocalStreamToken(dir);
      expect(issued.ok).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('original\n');
      expect(fs.lstatSync(getLocalStreamTokenPath(dir)).isSymbolicLink()).toBe(false);
    } finally {
      fs.rmSync(victim, { force: true });
    }
  });

  it.runIf(posix)('refuses a group- or world-writable config dir and writes nothing', () => {
    for (const mode of [0o770, 0o702, 0o777]) {
      fs.chmodSync(dir, mode);
      const issued = issueLocalStreamToken(dir);
      expect(issued.ok, mode.toString(8)).toBe(false);
      if (!issued.ok) expect(issued.reason).toMatch(/group- or world-writable/);
      expect(fs.existsSync(getLocalStreamTokenPath(dir))).toBe(false);
    }
  });

  it.runIf(posix)('accepts a read-only-for-others config dir', () => {
    fs.chmodSync(dir, 0o755);
    expect(configDirProblem(dir)).toBeNull();
  });

  it('refuses a missing config dir', () => {
    const issued = issueLocalStreamToken(path.join(dir, 'missing'));
    expect(issued.ok).toBe(false);
  });
});

describe('readLocalStreamToken', () => {
  it('returns null when there is no file or it is empty', () => {
    expect(readLocalStreamToken(dir)).toBeNull();
    fs.writeFileSync(getLocalStreamTokenPath(dir), '\n');
    expect(readLocalStreamToken(dir)).toBeNull();
  });
});

describe('bearerToken / tokensMatch', () => {
  it('parses only a single Bearer credential', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer abc')).toBe('abc');
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken('Bearer')).toBeNull();
    expect(bearerToken('Bearer a b')).toBeNull();
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken('abc')).toBeNull();
  });

  it('compares exactly', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('abc', 'ab')).toBe(false);
    expect(tokensMatch('abc', '')).toBe(false);
  });
});

describe('isLoopbackHostHeader', () => {
  it('needs a loopback name and the local port', () => {
    expect(isLoopbackHostHeader('127.0.0.1:9999', 9999)).toBe(true);
    expect(isLoopbackHostHeader('localhost:9999', 9999)).toBe(true);
    expect(isLoopbackHostHeader('[::1]:9999', 9999)).toBe(true);
    expect(isLoopbackHostHeader('[::1]', 9999)).toBe(false);
    expect(isLoopbackHostHeader('localhost:09999', 9999)).toBe(true);
    expect(isLoopbackHostHeader('localhost:9998', 9999)).toBe(false);
    expect(isLoopbackHostHeader('localhost:', 9999)).toBe(false);
    expect(isLoopbackHostHeader('localhost:abc', 9999)).toBe(false);
    expect(isLoopbackHostHeader('', 9999)).toBe(false);
    expect(isLoopbackHostHeader(undefined, 9999)).toBe(false);
    expect(isLoopbackHostHeader('evil.test:9999', 9999)).toBe(false);
    expect(isLoopbackHostHeader('[::ffff:127.0.0.1]:9999', 9999)).toBe(false);
  });

  it('allows an omitted port only on port 80', () => {
    expect(isLoopbackHostHeader('localhost', 80)).toBe(true);
    expect(isLoopbackHostHeader('[::1]', 80)).toBe(true);
    expect(isLoopbackHostHeader('localhost', 9999)).toBe(false);
  });
});

describe('isLoopbackOrigin / localHeaderProblem', () => {
  it('accepts only the exact local http origin', () => {
    expect(isLoopbackOrigin('http://127.0.0.1:9999', 9999)).toBe(true);
    expect(isLoopbackOrigin('http://[::1]:9999', 9999)).toBe(true);
    expect(isLoopbackOrigin('http://localhost', 80)).toBe(true);
    expect(isLoopbackOrigin('http://localhost:9999/', 9999)).toBe(false);
    expect(isLoopbackOrigin('null', 9999)).toBe(false);
    expect(isLoopbackOrigin('file://', 9999)).toBe(false);
  });

  it('treats case like the Host check: a case-only difference is the same origin', () => {
    // Browsers serialise Origin in lower case; scheme and host are
    // case-insensitive, so an upper-case form names the same local origin.
    expect(isLoopbackOrigin('http://LOCALHOST:9999', 9999)).toBe(true);
    expect(isLoopbackOrigin('HTTP://LocalHost:9999', 9999)).toBe(true);
    expect(isLoopbackOrigin('http://LOCALHOST.attacker.example:9999', 9999)).toBe(false);
  });

  it('reports the first failing check', () => {
    expect(localHeaderProblem({ host: 'localhost:1' }, 1)).toBeNull();
    expect(localHeaderProblem({ host: 'localhost:1' }, undefined)).toBe('unknown local port');
    expect(localHeaderProblem({ host: 'x:1' }, 1)).toBe('host');
    expect(localHeaderProblem({ host: 'localhost:1', origin: 'http://x' }, 1)).toBe('origin');
    expect(localHeaderProblem({ host: 'localhost:1', 'sec-fetch-site': 'cross-site' }, 1)).toBe(
      'sec-fetch-site',
    );
  });
});

function listenOn(server: http.Server, port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    server.once('error', (err: NodeJS.ErrnoException) => resolve(err));
    server.listen(port, '127.0.0.1', () => resolve(null));
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
}

describe('issueLocalStreamTokenOnListen', () => {
  it('issues the token only once the server is listening', async () => {
    const server = http.createServer();
    const logs: string[] = [];
    const get = issueLocalStreamTokenOnListen(server, dir, (m) => logs.push(m));
    expect(get()).toBeNull();
    expect(fs.existsSync(getLocalStreamTokenPath(dir))).toBe(false);
    try {
      expect(await listenOn(server, 0)).toBeNull();
      expect(get()).not.toBeNull();
      expect(readLocalStreamToken(dir)).toBe(get());
      expect(logs).toEqual([]);
    } finally {
      await close(server);
    }
  });

  it("leaves a running daemon's token alone when a second start can't bind", async () => {
    const running = http.createServer();
    const getRunning = issueLocalStreamTokenOnListen(running, dir, ignoreLog);
    expect(await listenOn(running, 0)).toBeNull();
    const port = (running.address() as AddressInfo).port;
    const before = readLocalStreamToken(dir);
    expect(before).toBe(getRunning());

    const second = http.createServer();
    const getSecond = issueLocalStreamTokenOnListen(second, dir, ignoreLog);
    try {
      const err = await listenOn(second, port);
      expect(err?.code).toBe('EADDRINUSE');
      expect(getSecond()).toBeNull();
      expect(readLocalStreamToken(dir)).toBe(before);
      expect(fs.readdirSync(dir)).toEqual(['events-stream.token']);
    } finally {
      await close(second);
      await close(running);
    }
  });

  it.runIf(posix)('removes a stale token file when the config dir is unsafe', async () => {
    fs.writeFileSync(getLocalStreamTokenPath(dir), 'stale-token\n', { mode: 0o600 });
    fs.chmodSync(dir, 0o770);
    const server = http.createServer();
    const logs: string[] = [];
    const get = issueLocalStreamTokenOnListen(server, dir, (m) => logs.push(m));
    try {
      expect(await listenOn(server, 0)).toBeNull();
      expect(get()).toBeNull();
      expect(fs.existsSync(getLocalStreamTokenPath(dir))).toBe(false);
      expect(logs.join('\n')).toMatch(/Event stream disabled: .*group- or world-writable/);
    } finally {
      await close(server);
    }
  });

  it.runIf(posix)('removes a symlink at the token path without touching its target', async () => {
    const victim = path.join(os.tmpdir(), `drawlatch-victim-${process.pid}-${Date.now()}`);
    fs.writeFileSync(victim, 'original\n');
    fs.symlinkSync(victim, getLocalStreamTokenPath(dir));
    fs.chmodSync(dir, 0o707);
    const server = http.createServer();
    issueLocalStreamTokenOnListen(server, dir, ignoreLog);
    try {
      expect(await listenOn(server, 0)).toBeNull();
      expect(fs.existsSync(getLocalStreamTokenPath(dir))).toBe(false);
      expect(fs.readFileSync(victim, 'utf8')).toBe('original\n');
    } finally {
      await close(server);
      fs.rmSync(victim, { force: true });
    }
  });
});

describe('createRefusalLogger', () => {
  it('logs once per reason per window and reports what it held back', () => {
    let t = 1_000_000;
    const lines: string[] = [];
    const refuse = createRefusalLogger(
      (m) => lines.push(m),
      60_000,
      () => t,
    );
    refuse('host');
    refuse('host');
    refuse('host');
    refuse('origin');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('[remote] Refused /events/stream request (host check)');
    expect(lines[1]).toContain('(origin check)');
    t += 59_999;
    refuse('host');
    expect(lines).toHaveLength(2);
    t += 1;
    refuse('host');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('3 more refused for this reason');
    t += 60_000;
    refuse('host');
    expect(lines[3]).toBe('[remote] Refused /events/stream request (host check)');
  });
});
