import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_CALLER_ALIAS_CHARS,
  UnsafeCallerPathError,
  callerChildPath,
  ensureCallerDir,
  isValidCallerAlias,
  removeCallerDir,
  replaceFile,
  replaceFiles,
  writeNewFile,
} from './caller-paths.js';
import { migrateKeyLayout } from './migrations.js';
import { NO_CALLER_ALIAS } from './config.js';

let tmp: string;
let root: string;
let outside: string;

/** Every file under `dir` with its contents, for "nothing changed" checks. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = entry.isFile() ? fs.readFileSync(full, 'utf8') : '<dir>';
  }
  return out;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-caller-paths-'));
  root = path.join(tmp, 'root');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'marker'), 'marker');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('isValidCallerAlias', () => {
  it('refuses anything that is not one plain caller-alias segment', () => {
    for (const bad of [
      '..',
      '../x',
      'a/../x',
      'a\\b',
      'a/b',
      '',
      'a\0b',
      'x'.repeat(MAX_CALLER_ALIAS_CHARS + 1),
      NO_CALLER_ALIAS,
      '.hidden',
      undefined,
      42,
    ]) {
      expect(isValidCallerAlias(bad)).toBe(false);
      expect(() => callerChildPath(root, bad)).toThrow(UnsafeCallerPathError);
    }
    expect(isValidCallerAlias('x'.repeat(MAX_CALLER_ALIAS_CHARS))).toBe(true);
    expect(isValidCallerAlias('callboard-local_2')).toBe(true);
  });
});

describe('callerChildPath', () => {
  it('returns a missing child as is, and accepts a real directory', () => {
    expect(callerChildPath(root, 'alice')).toBe(path.join(root, 'alice'));
    fs.mkdirSync(path.join(root, 'alice'));
    expect(callerChildPath(root, 'alice')).toBe(path.join(root, 'alice'));
  });

  it.each([
    ['a live link', () => outside],
    ['a dangling link', () => path.join(outside, 'missing')],
    ['an inward link', () => path.join(root, 'other')],
  ])('refuses %s, without naming a path', (_label, target) => {
    fs.mkdirSync(path.join(root, 'other'));
    fs.symlinkSync(target(), path.join(root, 'linked'));
    const err = (() => {
      try {
        callerChildPath(root, 'linked');
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).toBeInstanceOf(UnsafeCallerPathError);
    expect(err?.message).toMatch(/^Invalid caller path/);
    expect(err?.message).not.toContain(tmp);
  });

  it('accepts a symlinked root', () => {
    const realRoot = path.join(tmp, 'real-root');
    fs.mkdirSync(path.join(realRoot, 'alice'), { recursive: true });
    fs.symlinkSync(realRoot, path.join(tmp, 'link-root'));
    expect(callerChildPath(path.join(tmp, 'link-root'), 'alice')).toBe(
      path.join(tmp, 'link-root', 'alice'),
    );
  });
});

describe('ensureCallerDir', () => {
  it('creates a 0700 directory, and the root if needed', () => {
    const nested = path.join(root, 'keys', 'callers');
    const dir = ensureCallerDir(nested, 'alice');
    expect(dir).toBe(path.join(nested, 'alice'));
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(ensureCallerDir(nested, 'alice')).toBe(dir);
  });

  it.each([
    ['live', () => outside],
    ['dangling', () => path.join(outside, 'missing')],
  ])('refuses a %s link and creates nothing through it', (_label, target) => {
    const before = snapshot(outside);
    fs.symlinkSync(target(), path.join(root, 'linked'));
    expect(() => ensureCallerDir(root, 'linked')).toThrow(UnsafeCallerPathError);
    expect(snapshot(outside)).toEqual(before);
    expect(fs.lstatSync(path.join(root, 'linked')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });

  it('refuses a link planted between the check and the mkdir', () => {
    const realMkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((
      p: fs.PathLike,
      opts?: fs.MakeDirectoryOptions,
    ) => {
      if (String(p) === path.join(root, 'racy')) fs.symlinkSync(outside, String(p));
      return realMkdir(p, opts);
    }) as typeof fs.mkdirSync);
    expect(() => ensureCallerDir(root, 'racy')).toThrow(UnsafeCallerPathError);
  });

  it('refuses a regular file in place of the directory', () => {
    fs.writeFileSync(path.join(root, 'alice'), 'x');
    expect(() => ensureCallerDir(root, 'alice')).toThrow(UnsafeCallerPathError);
  });
});

describe('writeNewFile', () => {
  it('creates a file with the given mode', () => {
    const file = path.join(root, 'f');
    writeNewFile(file, 'data', 0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('data');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses an existing file, a live link and a dangling link', () => {
    fs.writeFileSync(path.join(root, 'existing'), 'old');
    fs.symlinkSync(path.join(outside, 'marker'), path.join(root, 'live'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'dangling'));
    for (const name of ['existing', 'live', 'dangling']) {
      expect(() => writeNewFile(path.join(root, name), 'new', 0o600)).toThrow(/EEXIST/);
    }
    expect(fs.readFileSync(path.join(root, 'existing'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(outside, 'marker'), 'utf8')).toBe('marker');
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });
});

describe('replaceFile', () => {
  it('replaces a file atomically and leaves no temp file', () => {
    fs.writeFileSync(path.join(root, 'f'), 'old');
    replaceFile(root, 'f', 'new', 0o644);
    expect(fs.readFileSync(path.join(root, 'f'), 'utf8')).toBe('new');
    expect(fs.statSync(path.join(root, 'f')).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(root)).toEqual(['f']);
  });

  it('replaces a symlink rather than writing through it', () => {
    fs.symlinkSync(path.join(outside, 'marker'), path.join(root, 'f'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'g'));
    replaceFile(root, 'f', 'new', 0o644);
    replaceFile(root, 'g', 'new', 0o644);
    expect(fs.lstatSync(path.join(root, 'f')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(root, 'f'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(outside, 'marker'), 'utf8')).toBe('marker');
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });
});

describe('replaceFiles', () => {
  const files = [
    { name: 'a.pub.pem', data: 'A', mode: 0o644 },
    { name: 'b.key.pem', data: 'B', mode: 0o600 },
    { name: 'c.key.pem', data: 'C', mode: 0o600 },
  ];

  it('replaces existing files and symlinks together, following none', () => {
    fs.writeFileSync(path.join(root, 'a.pub.pem'), 'old');
    fs.symlinkSync(path.join(outside, 'marker'), path.join(root, 'b.key.pem'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'c.key.pem'));
    replaceFiles(root, files);
    for (const f of files) {
      expect(fs.lstatSync(path.join(root, f.name)).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(root, f.name), 'utf8')).toBe(f.data);
      expect(fs.statSync(path.join(root, f.name)).mode & 0o777).toBe(f.mode);
    }
    expect(fs.readdirSync(root).sort()).toEqual(['a.pub.pem', 'b.key.pem', 'c.key.pem']);
    expect(fs.readFileSync(path.join(outside, 'marker'), 'utf8')).toBe('marker');
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });

  it('refuses a directory at a target before writing anything', () => {
    fs.writeFileSync(path.join(root, 'a.pub.pem'), 'old');
    fs.mkdirSync(path.join(root, 'c.key.pem'));
    expect(() => replaceFiles(root, files)).toThrow(UnsafeCallerPathError);
    expect(fs.readdirSync(root).sort()).toEqual(['a.pub.pem', 'c.key.pem']);
    expect(fs.readFileSync(path.join(root, 'a.pub.pem'), 'utf8')).toBe('old');
  });

  it('changes nothing when a staged write fails', () => {
    fs.writeFileSync(path.join(root, 'a.pub.pem'), 'old');
    const realWrite = fs.writeFileSync;
    let calls = 0;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(
      (...args: Parameters<typeof fs.writeFileSync>) => {
        if (++calls === 3) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return realWrite(...args);
      },
    );
    expect(() => replaceFiles(root, files)).toThrow(/disk full/);
    expect(fs.readdirSync(root)).toEqual(['a.pub.pem']);
    expect(fs.readFileSync(path.join(root, 'a.pub.pem'), 'utf8')).toBe('old');
  });
});

describe('removeCallerDir', () => {
  it('removes a real directory and reports an absent one', () => {
    fs.mkdirSync(path.join(root, 'alice'));
    fs.writeFileSync(path.join(root, 'alice', 'k'), 'x');
    expect(removeCallerDir(root, 'alice')).toBe(true);
    expect(fs.existsSync(path.join(root, 'alice'))).toBe(false);
    expect(removeCallerDir(root, 'alice')).toBe(false);
  });

  it('refuses a link and a traversal alias, removing nothing', () => {
    const before = snapshot(outside);
    fs.symlinkSync(outside, path.join(root, 'linked'));
    expect(() => removeCallerDir(root, 'linked')).toThrow(UnsafeCallerPathError);
    expect(() => removeCallerDir(root, '../outside')).toThrow(UnsafeCallerPathError);
    expect(snapshot(outside)).toEqual(before);
    expect(fs.lstatSync(path.join(root, 'linked')).isSymbolicLink()).toBe(true);
  });
});

describe('migrateKeyLayout', () => {
  it('skips a peer whose callers/<alias> target is a symlink, and keeps peers/', () => {
    const keys = path.join(tmp, 'keys');
    fs.mkdirSync(path.join(keys, 'peers', 'linked'), { recursive: true });
    fs.mkdirSync(path.join(keys, 'peers', 'good'), { recursive: true });
    fs.mkdirSync(path.join(keys, 'callers'), { recursive: true });
    for (const p of ['linked', 'good']) {
      fs.writeFileSync(path.join(keys, 'peers', p, 'signing.pub.pem'), `pub-${p}`);
    }
    fs.symlinkSync(outside, path.join(keys, 'callers', 'linked'));
    const before = snapshot(outside);

    migrateKeyLayout(keys);

    expect(snapshot(outside)).toEqual(before);
    expect(fs.lstatSync(path.join(keys, 'callers', 'linked')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(keys, 'callers', 'good', 'signing.pub.pem'), 'utf8')).toBe(
      'pub-good',
    );
    expect(fs.existsSync(path.join(keys, 'peers', 'linked', 'signing.pub.pem'))).toBe(true);
  });

  it('does not copy through a symlinked key file in a real target', () => {
    const keys = path.join(tmp, 'keys');
    fs.mkdirSync(path.join(keys, 'peers', 'alice'), { recursive: true });
    fs.mkdirSync(path.join(keys, 'callers', 'alice'), { recursive: true });
    fs.writeFileSync(path.join(keys, 'peers', 'alice', 'signing.pub.pem'), 'pub');
    fs.symlinkSync(
      path.join(outside, 'missing'),
      path.join(keys, 'callers', 'alice', 'signing.pub.pem'),
    );
    migrateKeyLayout(keys);
    expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  });
});
