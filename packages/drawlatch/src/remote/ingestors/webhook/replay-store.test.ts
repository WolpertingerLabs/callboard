import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { repairConfigDirSecretModes } from '../../secret-inventory.js';
import { ReplayStore, bodyHash, webhookReplayDir, webhookReplayFile } from './replay-store.js';

const dirs: string[] = [];
function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-replay-'));
  dirs.push(dir);
  return path.join(dir, 'sub', 'store.jsonl');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const h = (s: string) => bodyHash(Buffer.from(s));

describe('ReplayStore', () => {
  it('classifies new, duplicate and conflicting deliveries', () => {
    const store = new ReplayStore();
    expect(store.check('a', h('one'))).toBe('new');
    store.record('a', h('one'));
    expect(store.check('a', h('one'))).toBe('duplicate');
    // Same ID, different body.
    expect(store.check('a', h('two'))).toBe('conflict');
    // Same body, different ID.
    expect(store.check('b', h('one'))).toBe('conflict');
    expect(store.check('b', h('two'))).toBe('new');
  });

  it('forgets bindings after the retention window', () => {
    let now = 1_000_000;
    const store = new ReplayStore({ retentionMs: 1000, now: () => now });
    store.record('a', h('one'));
    now += 999;
    expect(store.check('a', h('one'))).toBe('duplicate');
    now += 2;
    expect(store.check('a', h('one'))).toBe('new');
    expect(store.size).toBe(0);
  });

  it('stays bounded in memory and on disk', () => {
    const file = tempFile();
    const store = new ReplayStore({ file, maxEntries: 50 });
    for (let i = 0; i < 1000; i++) store.record(`id-${i}`, h(`body-${i}`));
    expect(store.size).toBe(50);
    // The oldest went first.
    expect(store.check('id-0', h('body-0'))).toBe('new');
    expect(store.check('id-999', h('body-999'))).toBe('duplicate');
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(2 * 50 + 1);
  });

  it('keeps bindings across a restart (a new store on the same file)', () => {
    const file = tempFile();
    const first = new ReplayStore({ file });
    first.record('a', h('one'));
    first.record('b', h('two'));

    const second = new ReplayStore({ file });
    expect(second.check('a', h('one'))).toBe('duplicate');
    expect(second.check('c', h('two'))).toBe('conflict');
    expect(second.check('c', h('three'))).toBe('new');
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
  });

  it('skips a torn line and drops expired entries when loading', () => {
    const file = tempFile();
    let now = 5_000_000;
    const first = new ReplayStore({ file, retentionMs: 1000, now: () => now });
    first.record('old', h('old'));
    now += 5000;
    first.record('new', h('new'));
    fs.appendFileSync(file, '{"i":"torn","h":');

    const second = new ReplayStore({ file, retentionMs: 1000, now: () => now });
    expect(second.size).toBe(1);
    expect(second.check('new', h('new'))).toBe('duplicate');
    // Compacted on load.
    expect(fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('does not append through a symlink planted at its path', () => {
    const file = tempFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const target = path.join(path.dirname(file), 'elsewhere');
    fs.writeFileSync(target, 'untouched');
    fs.symlinkSync(target, file);
    const store = new ReplayStore({ file, maxEntries: 2 });
    store.record('a', h('one'));
    expect(fs.readFileSync(target, 'utf-8')).toBe('untouched');
    // Still bound in memory.
    expect(store.check('a', h('one'))).toBe('duplicate');
    // Compaction replaces the link rather than writing through it.
    for (let i = 0; i < 10; i++) store.record(`id-${i}`, h(`b-${i}`));
    expect(fs.readFileSync(target, 'utf-8')).toBe('untouched');
  });

  it('destroy() removes the file', () => {
    const file = tempFile();
    const store = new ReplayStore({ file });
    store.record('a', h('one'));
    store.destroy();
    expect(fs.existsSync(file)).toBe(false);
    expect(store.check('a', h('one'))).toBe('new');
  });
});

describe('replay file modes', () => {
  const mode = (p: string): number => fs.statSync(p).mode & 0o777;

  it('creates its directory 0700 and its file 0600 under a loose umask', () => {
    const previous = process.umask(0o002);
    try {
      const file = tempFile();
      const store = new ReplayStore({ file, maxEntries: 2 });
      store.record('a', h('one'));
      expect(mode(path.dirname(file))).toBe(0o700);
      expect(mode(file)).toBe(0o600);
      // Compaction (writeSecretFile) keeps it 0600.
      for (let i = 0; i < 10; i++) store.record(`id-${i}`, h(`b-${i}`));
      expect(mode(file)).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  it('tightens a loose existing file on its next append', () => {
    const file = tempFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);
    new ReplayStore({ file }).record('a', h('one'));
    expect(mode(file)).toBe(0o600);
  });

  it('is in the startup repair inventory', () => {
    const previous = process.env.MCP_CONFIG_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-replay-inventory-'));
    dirs.push(dir);
    process.env.MCP_CONFIG_DIR = dir;
    try {
      const file = webhookReplayFile('c:github:_default');
      expect(path.dirname(file)).toBe(webhookReplayDir());
      fs.mkdirSync(webhookReplayDir(), { recursive: true });
      fs.chmodSync(webhookReplayDir(), 0o755);
      fs.writeFileSync(file, '');
      fs.chmodSync(file, 0o644);
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const report = repairConfigDirSecretModes(log);
      expect(report.repaired).toEqual(expect.arrayContaining([webhookReplayDir(), file]));
      expect(mode(webhookReplayDir())).toBe(0o700);
      expect(mode(file)).toBe(0o600);
    } finally {
      if (previous === undefined) delete process.env.MCP_CONFIG_DIR;
      else process.env.MCP_CONFIG_DIR = previous;
    }
  });
});
