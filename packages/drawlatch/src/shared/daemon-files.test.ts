import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isSameDaemon,
  openDaemonLog,
  parsePid,
  readLogTail,
  readPidFile,
  rotateInPlace,
  rotatedLogNames,
  signalDaemon,
  startLogSizeWatch,
  writePidFile,
  type DaemonIdentity,
} from './daemon-files.js';

const supported = process.platform === 'linux' || process.platform === 'darwin';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = fs.existsSync(path.join(repoRoot, 'dist/shared/daemon-files.js'));

let dir: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-files-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  // Only the processes this file started.
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A process we own that is not a daemon: `sleep`. */
function startSleep(): ChildProcess {
  const child = spawn('sleep', ['600'], { stdio: 'ignore' });
  children.push(child);
  return child;
}

/** A process whose argv looks like a daemon's: node, the entry, then `extra`. */
function startFakeDaemon(entry: string, extra: string[] = []): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', entry, ...extra], {
    stdio: 'ignore',
  });
  children.push(child);
  return child;
}

function pidOf(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error('spawn failed');
  return child.pid;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitForArgv(pid: number, needle: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if (r.stdout.includes(needle)) return;
    await new Promise((res) => setTimeout(res, 20));
  }
}

describe('parsePid', () => {
  it('takes the whole string or nothing', () => {
    expect(parsePid('1234')).toBe(1234);
    expect(parsePid('1234abc')).toBeNull();
    expect(parsePid(' 12')).toBeNull();
    expect(parsePid('1')).toBeNull();
    expect(parsePid('0')).toBeNull();
    expect(parsePid('-5')).toBeNull();
    expect(parsePid('')).toBeNull();
  });
});

describe.skipIf(!supported)('PID file identity', () => {
  const identity = (): DaemonIdentity => ({
    entry: path.join(dir, 'server.js'),
    marker: `--test-daemon=${dir}`,
  });
  const pidFile = (): string => path.join(dir, 'd.pid');

  it('a live process that is not the daemon is stale: file removed, never signalled', () => {
    const sleep = startSleep();
    const kill = vi.spyOn(process, 'kill');
    // A new-format record whose start time is someone else's.
    fs.writeFileSync(
      pidFile(),
      `${sleep.pid}\n${JSON.stringify({ v: 1, start: '1', boot: 'x', entry: identity().entry, marker: identity().marker })}\n`,
    );
    const state = readPidFile(pidFile(), identity());
    expect(state.state).toBe('absent');
    expect(state.stale).toMatch(/different process/);
    expect(fs.existsSync(pidFile())).toBe(false);
    expect(kill.mock.calls.every(([, sig]) => sig === 0 || sig === undefined)).toBe(true);
    expect(alive(pidOf(sleep))).toBe(true);
  });

  it('an old one-line PID file naming an unrelated live process is stale, never signalled', () => {
    const sleep = startSleep();
    const kill = vi.spyOn(process, 'kill');
    fs.writeFileSync(pidFile(), `${sleep.pid}\n`);
    const state = readPidFile(pidFile(), identity());
    expect(state).toMatchObject({ state: 'absent', pid: sleep.pid });
    expect(state.stale).toMatch(/not this daemon/);
    expect(fs.existsSync(pidFile())).toBe(false);
    expect(kill.mock.calls.every(([, sig]) => sig === 0 || sig === undefined)).toBe(true);
    expect(alive(pidOf(sleep))).toBe(true);
  });

  it('an old one-line PID file naming the daemon is accepted by command line and start time', async () => {
    const child = startFakeDaemon(identity().entry);
    await waitForArgv(pidOf(child), identity().entry);
    fs.writeFileSync(pidFile(), `${child.pid}\n`);
    expect(readPidFile(pidFile(), identity())).toMatchObject({ state: 'running', pid: child.pid });
  });

  it('an old PID file older than its process is unverified, kept, and not signalled', async () => {
    const child = startFakeDaemon(identity().entry);
    await waitForArgv(pidOf(child), identity().entry);
    fs.writeFileSync(pidFile(), `${child.pid}\n`);
    const hourAgo = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(pidFile(), hourAgo, hourAgo);
    const state = readPidFile(pidFile(), identity());
    expect(state).toMatchObject({ state: 'unverified', pid: child.pid });
    expect(fs.existsSync(pidFile())).toBe(true);
    expect(alive(pidOf(child))).toBe(true);
  });

  it("an old PID file naming another data dir's daemon is stale (dev vs prod)", async () => {
    const other = `--test-daemon=${dir}-other`;
    const child = startFakeDaemon(identity().entry, [other]);
    await waitForArgv(pidOf(child), other);
    fs.writeFileSync(pidFile(), `${child.pid}\n`);
    const state = readPidFile(pidFile(), identity());
    expect(state.state).toBe('absent');
    expect(state.stale).toMatch(/another data dir/);
    expect(alive(pidOf(child))).toBe(true);
  });

  it('a recorded daemon is running, signalled, and no longer "same" once it exits', async () => {
    const child = startFakeDaemon(identity().entry, [identity().marker]);
    writePidFile(pidFile(), pidOf(child), identity());
    expect(fs.readFileSync(pidFile(), 'utf8').split('\n')[0]).toBe(String(child.pid));
    expect(fs.statSync(pidFile()).mode & 0o777).toBe(0o600);
    const state = readPidFile(pidFile(), identity());
    expect(state.state).toBe('running');
    if (state.state !== 'running') return;
    const exited = new Promise((res) => child.once('exit', res));
    expect(signalDaemon(state, identity(), 'SIGTERM')).toBe(true);
    await exited;
    expect(isSameDaemon(state, identity())).toBe(false);
    expect(signalDaemon(state, identity(), 'SIGKILL')).toBe(false);
  });

  it('a dead PID or garbage removes the file', () => {
    const sleep = spawnSync('true');
    fs.writeFileSync(pidFile(), `${sleep.pid}\n`);
    expect(readPidFile(pidFile(), identity()).state).toBe('absent');
    expect(fs.existsSync(pidFile())).toBe(false);
    fs.writeFileSync(pidFile(), '12abc\n');
    expect(readPidFile(pidFile(), identity()).state).toBe('absent');
    expect(fs.existsSync(pidFile())).toBe(false);
  });
});

describe('daemon log', () => {
  let umask: number;
  beforeEach(() => {
    umask = process.umask(0o022);
  });
  afterEach(() => {
    process.umask(umask);
  });

  it('creates the dir 0700 and the file 0600 under umask 022', () => {
    const file = path.join(dir, 'logs', 'd.log');
    fs.closeSync(openDaemonLog(file));
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('tightens an existing loose dir and file', () => {
    const logs = path.join(dir, 'logs');
    fs.mkdirSync(logs, { mode: 0o755 });
    fs.chmodSync(logs, 0o755);
    const file = path.join(logs, 'd.log');
    fs.writeFileSync(file, 'old\n', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    fs.closeSync(openDaemonLog(file));
    expect(fs.statSync(logs).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('old\n');
  });

  it('refuses a symlink at the log path', () => {
    const file = path.join(dir, 'd.log');
    fs.writeFileSync(path.join(dir, 'target'), '');
    fs.symlinkSync(path.join(dir, 'target'), file);
    expect(() => openDaemonLog(file)).toThrow();
  });

  it('rotates at open and keeps a bounded number of files, touching nothing else', () => {
    const file = path.join(dir, 'd.log');
    fs.writeFileSync(path.join(dir, 'd.log.backup'), 'mine');
    fs.writeFileSync(path.join(dir, 'd.log.9'), 'mine too');
    fs.writeFileSync(file, 'loose\n'.repeat(5), { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    for (let i = 0; i < 8; i++) {
      const fd = openDaemonLog(file, { maxBytes: 10, keep: 3 });
      fs.writeSync(fd, `run ${i} ${'x'.repeat(20)}\n`);
      fs.closeSync(fd);
    }
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual(['d.log', 'd.log.1', 'd.log.2', 'd.log.3', 'd.log.9', 'd.log.backup']);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^run 7 /);
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toMatch(/^run 6 /);
    expect(fs.readFileSync(`${file}.3`, 'utf8')).toMatch(/^run 4 /);
    for (const name of rotatedLogNames(file, 3)) {
      expect(fs.statSync(name).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(path.join(dir, 'd.log.backup'), 'utf8')).toBe('mine');
  });

  it('an oversized loose log is made 0600 as it is rotated aside', () => {
    const file = path.join(dir, 'd.log');
    fs.writeFileSync(file, 'x'.repeat(50), { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    fs.closeSync(openDaemonLog(file, { maxBytes: 10 }));
    expect(fs.statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).size).toBe(0);
  });

  it('a log below the size is appended to, not rotated', () => {
    const file = path.join(dir, 'd.log');
    for (let i = 0; i < 3; i++) {
      const fd = openDaemonLog(file, { maxBytes: 1000 });
      fs.writeSync(fd, `line ${i}\n`);
      fs.closeSync(fd);
    }
    expect(fs.readdirSync(dir)).toEqual(['d.log']);
    expect(fs.readFileSync(file, 'utf8')).toBe('line 0\nline 1\nline 2\n');
  });

  it('rotates in place through a shared descriptor, keeping a bounded number of copies', () => {
    const file = path.join(dir, 'd.log');
    const fd = openDaemonLog(file);
    for (let i = 0; i < 6; i++) {
      fs.writeSync(fd, `chunk ${i}\n`);
      rotateInPlace(file, fd, 2);
    }
    fs.writeSync(fd, 'after\n');
    fs.closeSync(fd);
    expect(fs.readdirSync(dir).sort()).toEqual(['d.log', 'd.log.1', 'd.log.2']);
    expect(fs.readFileSync(file, 'utf8')).toBe('after\n');
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toBe('chunk 5\n');
    expect(fs.readFileSync(`${file}.2`, 'utf8')).toBe('chunk 4\n');
    expect(fs.statSync(`${file}.1`).mode & 0o777).toBe(0o600);
  });

  it('the size watch rotates only the file its descriptor really is', async () => {
    const file = path.join(dir, 'd.log');
    const fd = openDaemonLog(file);
    fs.writeSync(fd, 'y'.repeat(200));
    const other = path.join(dir, 'other.log');
    fs.writeFileSync(other, 'z'.repeat(200));
    const stopOther = startLogSizeWatch(other, { fd, maxBytes: 100, intervalMs: 10 });
    const stop = startLogSizeWatch(file, { fd, maxBytes: 100, keep: 2, intervalMs: 10 });
    for (let i = 0; i < 100 && !fs.existsSync(`${file}.1`); i++) {
      await new Promise((res) => setTimeout(res, 10));
    }
    stop();
    stopOther();
    fs.closeSync(fd);
    expect(fs.statSync(file).size).toBe(0);
    expect(fs.statSync(`${file}.1`).size).toBe(200);
    expect(fs.readFileSync(other, 'utf8')).toBe('z'.repeat(200));
    expect(fs.existsSync(`${other}.1`)).toBe(false);
  });

  it('readLogTail reads only the end of a large file', () => {
    const file = path.join(dir, 'big.log');
    const line = `${'a'.repeat(99)}\n`;
    const fd = fs.openSync(file, 'w');
    for (let i = 0; i < 50; i++) fs.writeSync(fd, line.repeat(2000)); // ~10 MB
    fs.writeSync(fd, 'second to last\nlast\n');
    fs.closeSync(fd);
    const readSync = vi.spyOn(fs, 'readSync');
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    expect(readLogTail(file, 2)).toEqual(['second to last', 'last']);
    const bytes = readSync.mock.results.reduce((n, r) => n + (r.value as number), 0);
    expect(bytes).toBeLessThanOrEqual(1024 * 1024);
    expect(readFileSync).not.toHaveBeenCalled();
    // A bound smaller than the request: whole lines only, from the end.
    const tail = readLogTail(file, 1000, 1000);
    expect(tail.length).toBeLessThan(15);
    expect(tail.at(-1)).toBe('last');
    expect(tail.slice(0, -2).every((l) => l === 'a'.repeat(99))).toBe(true);
  });
});

describe.skipIf(!built || !supported)('drawlatch CLI with a stale PID file', () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(repoRoot, 'bin/drawlatch.js'), ...args], {
      env: { ...process.env, MCP_CONFIG_DIR: dir, DRAWLATCH_PORT: '0' },
      encoding: 'utf8',
      timeout: 30_000,
    });

  it('stop leaves an unrelated live process alone and removes the stale file', () => {
    const sleep = startSleep();
    const pidFile = path.join(dir, 'drawlatch.pid');
    fs.writeFileSync(pidFile, `${sleep.pid}\n`);
    const r = cli('stop');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Removed a stale PID file');
    expect(r.stdout).toContain('not running');
    expect(alive(pidOf(sleep))).toBe(true);
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it('stop refuses, with instructions, when the PID cannot be verified', async () => {
    const entry = path.join(repoRoot, 'dist/remote/server.js');
    const child = startFakeDaemon(entry);
    await waitForArgv(pidOf(child), entry);
    const pidFile = path.join(dir, 'drawlatch.pid');
    fs.writeFileSync(pidFile, `${child.pid}\n`);
    const hourAgo = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(pidFile, hourAgo, hourAgo);
    const r = cli('stop');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('was not signalled');
    expect(r.stdout).toContain(`kill ${child.pid}`);
    expect(alive(pidOf(child))).toBe(true);
    expect(fs.existsSync(pidFile)).toBe(true);
  });

  it('logs prints the tail of the log without following', () => {
    fs.mkdirSync(path.join(dir, 'logs'));
    fs.writeFileSync(path.join(dir, 'logs', 'drawlatch.log'), 'one\ntwo\nthree\n');
    const r = cli('logs', '-n', '2', '--requests');
    expect(r.stdout).toContain('two\nthree');
    expect(r.stdout).not.toContain('one');
  });
});
