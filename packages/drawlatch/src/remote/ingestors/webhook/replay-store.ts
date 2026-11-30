/**
 * Replay store for signed webhook deliveries.
 *
 * A provider's signature proves who built a body, not that this is the first
 * time it arrives: anyone holding one signed delivery can send it again. This
 * store binds each accepted delivery's ID to the SHA-256 of its raw body, and
 * refuses a later delivery that reuses either half of a binding with a
 * different other half:
 *
 *  - same ID, same body: a duplicate (a provider retry, or a replay of it).
 *    Acknowledged, never buffered again.
 *  - same ID, different body, or same body under a different ID: a conflict.
 *    Refused.
 *
 * Entries are kept for {@link DEFAULT_REPLAY_RETENTION_MS} and at most
 * {@link DEFAULT_REPLAY_MAX_ENTRIES} of them (the oldest go first), so both
 * memory and the file stay bounded. When a file is given, the bindings
 * survive a daemon restart: each accepted delivery is appended as one JSON
 * line, and the file is rewritten (atomically) from the live entries once it
 * holds twice as many lines as the store may keep.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getConfigDir } from '../../../shared/config.js';
import { createLogger } from '../../../shared/logger.js';
import { SECRET_FILE_MODE, ensureSecretDir, writeSecretFile } from '../../../shared/secret-file.js';

const log = createLogger('webhook');

/** How long a delivery binding is kept: 72 hours. */
export const DEFAULT_REPLAY_RETENTION_MS = 72 * 60 * 60 * 1000;

/**
 * Where listeners' replay files live (one per listener key). Owner-only like
 * the rest of the config dir's ingested data: 0700, files 0600, and in the
 * daemon's startup repair inventory (remote/secret-inventory.ts).
 */
export function webhookReplayDir(): string {
  return path.join(getConfigDir(), 'webhook-replay');
}

/** The replay file for a listener key (`caller:connection:instance`). */
export function webhookReplayFile(listenerKey: string): string {
  const name = crypto.createHash('sha256').update(listenerKey).digest('hex').slice(0, 32);
  return path.join(webhookReplayDir(), `${name}.jsonl`);
}

/** The most delivery bindings one listener keeps. */
export const DEFAULT_REPLAY_MAX_ENTRIES = 20_000;

/** What the store makes of a delivery. */
export type ReplayVerdict = 'new' | 'duplicate' | 'conflict';

export interface ReplayStoreOptions {
  /** JSONL file to persist bindings in. Omitted = memory only. */
  file?: string;
  retentionMs?: number;
  maxEntries?: number;
  /** Clock, for tests. */
  now?: () => number;
}

interface Entry {
  hash: string;
  at: number;
}

/** SHA-256 of a raw body, base64url. */
export function bodyHash(rawBody: Buffer): string {
  return crypto.createHash('sha256').update(rawBody).digest('base64url');
}

export class ReplayStore {
  readonly retentionMs: number;
  readonly maxEntries: number;
  private readonly file: string | undefined;
  private readonly now: () => number;
  /** Delivery ID → binding, oldest first (insertion order). */
  private readonly byId = new Map<string, Entry>();
  /** Body hash → delivery ID. */
  private readonly byHash = new Map<string, string>();
  /** Lines in the file, live or not. */
  private fileLines = 0;

  constructor(options: ReplayStoreOptions = {}) {
    this.retentionMs = options.retentionMs ?? DEFAULT_REPLAY_RETENTION_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_REPLAY_MAX_ENTRIES);
    this.file = options.file;
    this.now = options.now ?? Date.now;
    if (this.file) this.load(this.file);
  }

  /** Bindings currently kept. */
  get size(): number {
    return this.byId.size;
  }

  /** Classify a delivery without recording it. */
  check(id: string, hash: string): ReplayVerdict {
    this.prune();
    const known = this.byId.get(id);
    if (known) return known.hash === hash ? 'duplicate' : 'conflict';
    if (this.byHash.has(hash)) return 'conflict';
    return 'new';
  }

  /** Record an accepted delivery's binding. */
  record(id: string, hash: string): void {
    const at = this.now();
    this.add(id, hash, at);
    this.prune();
    if (!this.file) return;
    try {
      this.ensureDir(this.file);
      // Append-only, which writeSecretFile (a whole-file replace) doesn't do:
      // O_NOFOLLOW so a symlink planted at the path is never written through,
      // and fchmod so the mode is exactly 0600 whatever the umask or an older
      // file's mode.
      const fd = fs.openSync(
        this.file,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow(),
        SECRET_FILE_MODE,
      );
      try {
        fs.fchmodSync(fd, SECRET_FILE_MODE);
        fs.writeSync(fd, JSON.stringify({ i: id, h: hash, t: at }) + '\n');
      } finally {
        fs.closeSync(fd);
      }
      this.fileLines++;
      if (this.fileLines > 2 * this.maxEntries) this.compact(this.file);
    } catch (err) {
      // The in-memory binding still holds; only persistence across a restart is lost.
      log.warn(
        `Could not persist a webhook replay binding to ${this.file}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /** Remove the persisted file (the listener instance was deleted). */
  destroy(): void {
    this.byId.clear();
    this.byHash.clear();
    if (!this.file) return;
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      // Best effort: entries in it expire anyway.
    }
    this.fileLines = 0;
  }

  private add(id: string, hash: string, at: number): void {
    const previous = this.byId.get(id);
    if (previous) {
      this.byId.delete(id);
      if (this.byHash.get(previous.hash) === id) this.byHash.delete(previous.hash);
    }
    this.byId.set(id, { hash, at });
    this.byHash.set(hash, id);
  }

  /** Drop expired bindings and, past the count bound, the oldest. */
  private prune(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, entry] of this.byId) {
      if (entry.at > cutoff && this.byId.size <= this.maxEntries) break;
      this.byId.delete(id);
      if (this.byHash.get(entry.hash) === id) this.byHash.delete(entry.hash);
    }
  }

  private load(file: string): void {
    let text: string;
    try {
      // O_NOFOLLOW: a symlink at the path is not read (ELOOP, below).
      const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow());
      try {
        text = fs.readFileSync(fd, 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        log.warn(
          `Could not read webhook replay bindings from ${file}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
      // A symlink where the file belongs: replace it with an empty file of
      // our own, so appends (which refuse to follow it) work again.
      if (code === 'ELOOP') {
        try {
          this.compact(file);
        } catch {
          // Appends will keep failing and say so; bindings stay in memory.
        }
      }
      return;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      this.fileLines++;
      try {
        const parsed = JSON.parse(line) as { i?: unknown; h?: unknown; t?: unknown };
        if (
          typeof parsed.i === 'string' &&
          typeof parsed.h === 'string' &&
          typeof parsed.t === 'number' &&
          Number.isFinite(parsed.t)
        ) {
          this.add(parsed.i, parsed.h, parsed.t);
        }
      } catch {
        // A torn last line from a crash: skip it.
      }
    }
    this.prune();
    if (this.fileLines > this.byId.size) {
      try {
        this.compact(file);
      } catch (err) {
        log.warn(
          `Could not compact webhook replay bindings in ${file}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  private compact(file: string): void {
    const lines: string[] = [];
    for (const [id, entry] of this.byId) {
      lines.push(JSON.stringify({ i: id, h: entry.hash, t: entry.at }) + '\n');
    }
    this.ensureDir(file);
    // writeSecretFile replaces a symlink's target, not the link: remove a
    // link planted at the path first, so it is never written through.
    if (isSymlink(file)) fs.rmSync(file, { force: true });
    writeSecretFile(file, lines.join(''));
    this.fileLines = lines.length;
  }

  private ensureDir(file: string): void {
    ensureSecretDir(path.dirname(file));
  }
}

// Undefined on Windows, whatever the typings say.
const noFollow = (): number => ('O_NOFOLLOW' in fs.constants ? fs.constants.O_NOFOLLOW : 0);

function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}
