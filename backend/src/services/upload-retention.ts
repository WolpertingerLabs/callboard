/**
 * Retention for uploads nothing ever used.
 *
 * `POST /api/images/upload` stores files before any chat exists, so a client
 * can fill the store with uploads it never sends. This removes them, and
 * nothing else. It fails closed: anything it cannot read, list or record
 * stops the sweep before it deletes a file.
 *
 * - **The referenced ledger** (`<data dir>/uploads-referenced.txt`, one id per
 *   line) records every upload that was ever used: loaded to be sent
 *   (`loadImageBuffers`, the one path every send, rerun, queued and held
 *   message goes through), recovered from a transcript, uploaded to a chat,
 *   or found referenced by a sweep. An id in it is never swept.
 * - **Seeding.** The ledger is trusted only once it carries the seeded line,
 *   written together with every upload a *complete* listing of `images/`
 *   found, so nothing stored before the ledger existed is ever touched. A
 *   listing that fails leaves it unseeded (no sweep), and the next use tries
 *   again. Every rewrite is a superset of what the file held (temp file, then
 *   rename); the ledger never loses an id.
 * - **Recording.** A use is appended at once. If the append fails, the id is
 *   held in memory as pending (no sweep runs while anything is pending; every
 *   later use and sweep retries the append) and its file's mtime is bumped, so
 *   even a later process gives it a full grace period.
 * - **The sweep** considers at most {@link MAX_CANDIDATES} regular files in
 *   `images/` whose name starts with an upload id that is not recorded and
 *   whose last write is older than the grace period
 *   (`CALLBOARD_UPLOAD_ORPHAN_HOURS`, default a week). It then reads every
 *   chat record (`getAllChatsChecked`: it stops unless every record read),
 *   every draft and every held message, extracts the upload ids they name
 *   into a set, records the candidates found there, and removes the rest. It
 *   yields to the event loop between batches, so a directory full of planted
 *   names cannot stall the daemon.
 * - Deletion is one exact name in `images/`, never a symlink, never a
 *   directory (utils/safe-unlink.ts), checked against the ledger and the
 *   file's age again in the same tick as the unlink.
 */
import { appendFileSync, lstatSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../utils/paths.js";
import { SECRET_FILE_MODE, writeSecretFileSync } from "../utils/secret-file.js";
import { diskQuotas } from "../utils/disk-quotas.js";
import { createLogger } from "../utils/logger.js";
import { IMAGES_DIR, IMAGES_DIR_NAME, noteUploadRemoved, recountUploadStore, sweepUploadTemp } from "./upload-quota.js";
import { unlinkKnownFile } from "../utils/safe-unlink.js";

const log = createLogger("upload-retention");

export const REFERENCED_LEDGER = join(DATA_DIR, "uploads-referenced.txt");
const LEDGER_HEADER = "# Callboard: uploads that were used. Ids here are never removed by the orphan sweep.";
/** Present only in a ledger written together with a complete listing of the store. */
const SEEDED_LINE = "# seeded: every upload stored when this ledger was created is listed";

/** Most files one sweep considers (and so removes); the rest wait for the next sweep. */
export const MAX_CANDIDATES = 1000;
/** Directory entries or candidates handled between yields to the event loop. */
const YIELD_EVERY = 250;

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD_ID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_LENGTH = 36;

/** The upload id a stored file name begins with, or null when it does not name an upload. */
function uploadIdOf(name: string): string | null {
  const id = name.slice(0, UUID_LENGTH);
  if (!UPLOAD_ID.test(id)) return null;
  // `<id><ext>` (an image) or `<id>_<name>` (any other file), or the bare id.
  const rest = name.slice(UUID_LENGTH);
  return rest === "" || rest[0] === "." || rest[0] === "_" ? id.toLowerCase() : null;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

// ── The ledger ─────────────────────────────────────────────────────────

/** Ids recorded in the ledger file; null until a seeded ledger has been read or written. */
let ledger: Set<string> | null = null;
/** Ids marked used whose append has not succeeded yet. */
const pending = new Set<string>();
/** Why the ledger is not usable right now, for the log. */
let ledgerProblem = "";

/** Test seams: replace a filesystem step to inject a failure. */
export const retentionIo = {
  readLedger: (path: string) => readFileSync(path, "utf-8"),
  appendLedger: (path: string, data: string) => appendFileSync(path, data, { mode: SECRET_FILE_MODE }),
  writeLedger: (path: string, data: string) => writeSecretFileSync(path, data),
  listImages: () => readdirSync(IMAGES_DIR, { withFileTypes: true }),
  readDir: (dir: string) => readdirSync(dir),
  readFile: (path: string) => readFileSync(path, "utf-8"),
};
const defaultIo = { ...retentionIo };

/** Every upload id in `images/`; throws when it cannot be listed (other than not existing yet). */
function storedIds(): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = retentionIo.listImages();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries.flatMap((entry) => {
    const id = uploadIdOf(entry.name);
    return id ? [id] : [];
  });
}

function parseLedger(text: string): Set<string> {
  const set = new Set<string>();
  for (const line of text.split("\n")) {
    const id = line.trim().toLowerCase();
    if (UPLOAD_ID.test(id)) set.add(id);
  }
  return set;
}

/**
 * Load the ledger, seeding it if it has never been seeded. True when it is
 * usable: read, and seeded. False (and nothing written) when the file could
 * not be read or the store could not be listed; the next call tries again.
 */
function loadLedger(): boolean {
  if (ledger) return true;
  try {
    let text: string | null = null;
    try {
      text = retentionIo.readLedger(REFERENCED_LEDGER);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const fileIds = text === null ? new Set<string>() : parseLedger(text);
    if (text !== null && text.split("\n").some((line) => line.trim() === SEEDED_LINE)) {
      ledger = fileIds;
    } else {
      // Never seeded (or written by a build that did not record seeding):
      // add everything stored now, from a listing that must succeed.
      const all = new Set([...fileIds, ...storedIds(), ...pending]);
      retentionIo.writeLedger(REFERENCED_LEDGER, [LEDGER_HEADER, SEEDED_LINE, ...all, ""].join("\n"));
      ledger = all;
      for (const id of all) pending.delete(id);
    }
    ledgerProblem = "";
    flushPending();
    return true;
  } catch (err) {
    ledger = null;
    ledgerProblem = errText(err);
    log.warn(`The upload ledger is not usable yet (${ledgerProblem}); no upload will be swept until it is`);
    return false;
  }
}

/** Bump the mtime of each id's stored file: a fallback record of use that survives a restart for one grace period. */
function bumpMtimes(ids: Iterable<string>): void {
  const wanted = new Set(ids);
  if (wanted.size === 0) return;
  try {
    const now = new Date();
    for (const entry of retentionIo.listImages()) {
      const id = uploadIdOf(entry.name);
      if (id && wanted.has(id) && entry.isFile()) {
        try {
          utimesSync(join(IMAGES_DIR, entry.name), now, now);
        } catch {
          /* best effort */
        }
      }
    }
  } catch {
    /* best effort */
  }
}

/** Append every pending id. True when nothing is left pending. */
function flushPending(): boolean {
  if (pending.size === 0) return true;
  if (!ledger) return false;
  const ids = [...pending];
  try {
    retentionIo.appendLedger(REFERENCED_LEDGER, ids.map((id) => `${id}\n`).join(""));
  } catch (err) {
    log.warn(`Could not record ${ids.length} referenced upload(s) (${errText(err)}); no upload will be swept until they are`);
    bumpMtimes(ids);
    return false;
  }
  for (const id of ids) {
    ledger.add(id);
    pending.delete(id);
  }
  return true;
}

/**
 * Record `ids` as used: the orphan sweep never removes them. Cheap when they
 * already are. Never throws; an id it cannot write yet blocks every sweep
 * until it can.
 */
export function markUploadsReferenced(ids: readonly string[]): void {
  let added = false;
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const id = raw.toLowerCase();
    if (!UPLOAD_ID.test(id) || ledger?.has(id) || pending.has(id)) continue;
    pending.add(id);
    added = true;
  }
  if (!added) return;
  if (!loadLedger()) {
    bumpMtimes(pending);
    return;
  }
  flushPending();
}

/** Whether `id` is recorded as used, or waiting to be. */
export function isUploadReferenced(id: string): boolean {
  const key = id.toLowerCase();
  return pending.has(key) || (loadLedger() && ledger!.has(key));
}

/** Tests only: forget the in-memory ledger and pending ids, and restore the real filesystem steps. */
export function resetUploadLedgerForTests(): void {
  ledger = null;
  pending.clear();
  ledgerProblem = "";
  Object.assign(retentionIo, defaultIo);
}

// ── Where an unsent upload can be referenced ───────────────────────────

/** Every upload id named anywhere in `texts`, lowercased: one pass over each. */
export function extractUploadIds(texts: Iterable<string>, into = new Set<string>()): Set<string> {
  for (const text of texts) {
    for (const match of text.matchAll(UPLOAD_ID_IN_TEXT)) into.add(match[0].toLowerCase());
  }
  return into;
}

/** Each `*.json` in `dir`, as text. A missing directory is empty; any other listing or read failure throws. */
function readJsonFiles(dir: string): string[] {
  let names: string[];
  try {
    names = retentionIo.readDir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`cannot list ${dir}: ${errText(err)}`);
  }
  const out: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      out.push(retentionIo.readFile(join(dir, name)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // removed since the listing: names nothing now
      throw new Error(`cannot read ${join(dir, name)}: ${errText(err)}`);
    }
  }
  return out;
}

/**
 * Every stored text that can name an upload before it is sent: every chat
 * record (uploads to a chat), drafts (`queue/`) and held messages (`held/`).
 * Searched as text, so a schema change cannot hide a reference. Throws unless
 * every one of them was read.
 */
async function defaultReferenceTexts(): Promise<string[]> {
  const { chatFileService } = await import("./chat-file-service.js");
  const { chats, complete } = chatFileService.getAllChatsChecked();
  if (!complete) throw new Error("not every chat record could be read");
  const texts: string[] = [];
  for (const chat of chats) texts.push(JSON.stringify(chat));
  texts.push(...readJsonFiles(join(DATA_DIR, "queue")));
  texts.push(...readJsonFiles(join(DATA_DIR, "held")));
  return texts;
}

// ── The sweep ──────────────────────────────────────────────────────────

export interface OrphanSweepOptions {
  now?: number;
  graceMs?: number;
  /** Where references are searched for; the default reads chats, drafts and held messages, and throws unless it read them all. */
  referenceTexts?: () => string[] | Promise<string[]>;
}

export interface OrphanSweepResult {
  removed: string[];
  /** Candidates found referenced, now recorded in the ledger. */
  referenced: string[];
  bytesFreed: number;
  /** Set when the sweep stopped without removing anything (or anything more): why. */
  aborted?: string;
}

/** Remove uploads never used and older than the grace period. See the module comment. */
export async function sweepOrphanUploads(opts: OrphanSweepOptions = {}): Promise<OrphanSweepResult> {
  const result: OrphanSweepResult = { removed: [], referenced: [], bytesFreed: 0 };
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? diskQuotas.uploadOrphanGraceMs;
  const abort = (why: string): OrphanSweepResult => {
    log.warn(`Orphan upload sweep stopped, nothing more removed: ${why}`);
    return { ...result, aborted: why };
  };

  if (!loadLedger()) return abort(`the ledger is not usable (${ledgerProblem})`);
  if (!flushPending()) return abort("uses of some uploads are not recorded yet");
  recountUploadStore();

  const isOld = (name: string): boolean | "gone" => {
    try {
      return now - lstatSync(join(IMAGES_DIR, name)).mtimeMs >= graceMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "gone";
      throw err;
    }
  };

  // 1. Candidates: unrecorded, old, at most MAX_CANDIDATES.
  let entries: import("node:fs").Dirent[];
  try {
    entries = retentionIo.listImages();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return result;
    return abort(`cannot list the upload store: ${errText(err)}`);
  }
  const candidates = new Map<string, string>();
  try {
    let seen = 0;
    for (const entry of entries) {
      if (++seen % YIELD_EVERY === 0) await yieldToLoop();
      if (!entry.isFile()) continue;
      const id = uploadIdOf(entry.name);
      if (!id || isUploadReferenced(id)) continue;
      if (isOld(entry.name) !== true) continue;
      candidates.set(entry.name, id);
      if (candidates.size >= MAX_CANDIDATES) break;
    }
  } catch (err) {
    return abort(`cannot check an upload's age: ${errText(err)}`);
  }
  if (candidates.size === 0) return result;

  // 2. References, read completely or not at all.
  let referenced: Set<string>;
  try {
    referenced = extractUploadIds(await (opts.referenceTexts ?? defaultReferenceTexts)());
  } catch (err) {
    return abort(`cannot read every place an upload may be referenced: ${errText(err)}`);
  }
  const found = [...new Set(candidates.values())].filter((id) => referenced.has(id));
  if (found.length) {
    markUploadsReferenced(found);
    result.referenced = found;
    if (!flushPending()) return abort("cannot record the uploads found referenced");
  }

  // 3. Remove the rest: each re-checked and unlinked in one tick.
  let handled = 0;
  for (const [name, id] of candidates) {
    if (++handled % YIELD_EVERY === 0) await yieldToLoop();
    if (!loadLedger() || pending.size > 0) return abort("the ledger changed state during the sweep");
    if (isUploadReferenced(id) || referenced.has(id)) continue;
    let size: number;
    try {
      const st = lstatSync(join(IMAGES_DIR, name));
      if (!st.isFile() || now - st.mtimeMs < graceMs) continue;
      size = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return abort(`cannot check ${name}: ${errText(err)}`);
    }
    let outcome;
    try {
      outcome = unlinkKnownFile(DATA_DIR, [IMAGES_DIR_NAME], name);
    } catch (err) {
      return abort(`cannot remove ${name}: ${errText(err)}`);
    }
    if (outcome === "removed") {
      noteUploadRemoved(size);
      result.removed.push(name);
      result.bytesFreed += size;
    }
  }
  return result;
}

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_SWEEP_DELAY_MS = 60 * 1000;

async function runSweeps(): Promise<void> {
  try {
    const temps = sweepUploadTemp();
    if (temps > 0) log.info(`Removed ${temps} leftover temporary upload(s)`);
  } catch (err) {
    log.warn(`Temporary upload sweep failed: ${errText(err)}`);
  }
  try {
    const swept = await sweepOrphanUploads();
    if (swept.removed.length > 0) log.info(`Removed ${swept.removed.length} upload(s) never used in a chat (${Math.round(swept.bytesFreed / 1024)} KB)`);
  } catch (err) {
    log.warn(`Orphan upload sweep failed: ${errText(err)}`);
  }
}

let timer: NodeJS.Timeout | undefined;

/**
 * At startup: clear temporary uploads a previous process left (nothing is
 * receiving yet), then sweep orphans a minute later and every six hours.
 */
export function startUploadRetention(): void {
  try {
    const temps = sweepUploadTemp();
    if (temps > 0) log.info(`Removed ${temps} temporary upload(s) left by the previous process`);
  } catch (err) {
    log.warn(`Temporary upload sweep failed: ${errText(err)}`);
  }
  if (timer) return;
  setTimeout(() => void runSweeps(), FIRST_SWEEP_DELAY_MS).unref();
  timer = setInterval(() => void runSweeps(), SWEEP_INTERVAL_MS);
  timer.unref();
}
