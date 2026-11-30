/**
 * Retention for uploads nothing ever used.
 *
 * `POST /api/images/upload` stores files before any chat exists, so a client
 * can fill the store with uploads it never sends. This removes them, and
 * nothing else:
 *
 * - **The referenced ledger** (`<data dir>/uploads-referenced.txt`, one id per
 *   line) records every upload that was ever used: loaded to be sent
 *   (`loadImageBuffers`, the one path every send, rerun, queued and held
 *   message goes through), recovered from a transcript, uploaded to a chat,
 *   or found referenced by a sweep. An id in it is never swept. The first time
 *   the ledger is needed it does not exist, and it is seeded with every upload
 *   already stored, so nothing from before this existed is ever touched.
 * - **The sweep** considers only regular files in `images/` whose name starts
 *   with an upload id that is not in the ledger, and whose last write is older
 *   than the grace period (`CALLBOARD_UPLOAD_ORPHAN_HOURS`, default a week:
 *   time to compose a message around an attachment). Before deleting any, it
 *   searches every chat's metadata, every draft and every held message for
 *   the candidates' ids; any it finds join the ledger and are kept.
 * - Deletion is one exact name in `images/`, never a symlink, never a
 *   directory (utils/safe-unlink.ts).
 *
 * Everything here is synchronous, so a sweep cannot interleave with a send
 * marking the same upload.
 */
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../utils/paths.js";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
import { diskQuotas } from "../utils/disk-quotas.js";
import { createLogger } from "../utils/logger.js";
import { IMAGES_DIR, IMAGES_DIR_NAME, noteUploadRemoved, sweepUploadTemp } from "./upload-quota.js";
import { unlinkKnownFile } from "../utils/safe-unlink.js";

const log = createLogger("upload-retention");

export const REFERENCED_LEDGER = join(DATA_DIR, "uploads-referenced.txt");
const LEDGER_HEADER = "# Callboard: uploads that were used. Ids here are never removed by the orphan sweep.";

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_LENGTH = 36;

/** The upload id a stored file name begins with, or null when it does not name an upload. */
function uploadIdOf(name: string): string | null {
  const id = name.slice(0, UUID_LENGTH);
  if (!UPLOAD_ID.test(id)) return null;
  // `<id><ext>` (an image) or `<id>_<name>` (any other file), or the bare id.
  const rest = name.slice(UUID_LENGTH);
  return rest === "" || rest[0] === "." || rest[0] === "_" ? id.toLowerCase() : null;
}

let ledger: Set<string> | null = null;

function storedIds(): string[] {
  try {
    return readdirSync(IMAGES_DIR).flatMap((name) => {
      const id = uploadIdOf(name);
      return id ? [id] : [];
    });
  } catch {
    return [];
  }
}

function loadLedger(): Set<string> {
  if (ledger) return ledger;
  if (!existsSync(REFERENCED_LEDGER)) {
    // First use: everything already stored predates the sweep and is kept.
    const seeded = new Set(storedIds());
    atomicWriteFileSync(REFERENCED_LEDGER, [LEDGER_HEADER, ...seeded, ""].join("\n"), { mode: 0o600, fsync: false });
    ledger = seeded;
    return ledger;
  }
  const set = new Set<string>();
  for (const line of readFileSync(REFERENCED_LEDGER, "utf-8").split("\n")) {
    const id = line.trim().toLowerCase();
    if (UPLOAD_ID.test(id)) set.add(id);
  }
  ledger = set;
  return ledger;
}

/** Record `ids` as used: the orphan sweep never removes them. Cheap when they already are. */
export function markUploadsReferenced(ids: readonly string[]): void {
  if (ids.length === 0) return;
  let set: Set<string>;
  try {
    set = loadLedger();
  } catch (err) {
    log.warn(`Could not read the upload ledger: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const fresh = [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) => UPLOAD_ID.test(id) && !set.has(id));
  if (fresh.length === 0) return;
  for (const id of fresh) set.add(id);
  try {
    appendFileSync(REFERENCED_LEDGER, fresh.map((id) => `${id}\n`).join(""), { mode: 0o600 });
  } catch (err) {
    // Kept in memory for this process; the sweep's reference search still protects them after a restart.
    log.warn(`Could not record ${fresh.length} referenced upload(s): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Whether `id` is recorded as used. */
export function isUploadReferenced(id: string): boolean {
  return loadLedger().has(id.toLowerCase());
}

/** Tests only: forget the in-memory ledger (the file is read again on next use). */
export function resetUploadLedgerForTests(): void {
  ledger = null;
}

// ── Where an unsent upload can be referenced ───────────────────────────

function readJsonFiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      out.push(readFileSync(join(dir, name), "utf-8"));
    } catch {
      /* unreadable: nothing to find in it */
    }
  }
  return out;
}

/**
 * Every stored text that can name an upload before it is sent: chat metadata
 * (uploads to a chat), drafts (`queue/`) and held messages (`held/`). Searched
 * as text, so a schema change cannot hide a reference.
 */
async function defaultReferenceTexts(): Promise<string[]> {
  const { chatFileService } = await import("./chat-file-service.js");
  const texts: string[] = [];
  for (const chat of chatFileService.getAllChats()) {
    if (chat.metadata) texts.push(chat.metadata);
  }
  texts.push(...readJsonFiles(join(DATA_DIR, "queue")));
  texts.push(...readJsonFiles(join(DATA_DIR, "held")));
  return texts;
}

export interface OrphanSweepOptions {
  now?: number;
  graceMs?: number;
  /** Where references are searched for; the default reads chats, drafts and held messages. */
  referenceTexts?: () => string[] | Promise<string[]>;
}

export interface OrphanSweepResult {
  removed: string[];
  /** Candidates found referenced, now recorded in the ledger. */
  referenced: string[];
  bytesFreed: number;
}

/** Remove uploads never used and older than the grace period. See the module comment. */
export async function sweepOrphanUploads(opts: OrphanSweepOptions = {}): Promise<OrphanSweepResult> {
  const result: OrphanSweepResult = { removed: [], referenced: [], bytesFreed: 0 };
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? diskQuotas.uploadOrphanGraceMs;
  loadLedger();

  const candidatesNow = (): Map<string, string> => {
    const out = new Map<string, string>();
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(IMAGES_DIR, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const id = uploadIdOf(entry.name);
      if (!id || ledger!.has(id)) continue;
      try {
        if (now - lstatSync(join(IMAGES_DIR, entry.name)).mtimeMs < graceMs) continue;
      } catch {
        continue;
      }
      out.set(entry.name, id);
    }
    return out;
  };

  if (candidatesNow().size === 0) return result;
  const texts = await (opts.referenceTexts ?? defaultReferenceTexts)();

  // Synchronous from here: no send can mark an upload between this check and the unlink.
  const candidates = candidatesNow();
  const found: string[] = [];
  for (const id of new Set(candidates.values())) {
    if (texts.some((text) => text.toLowerCase().includes(id))) found.push(id);
  }
  if (found.length) {
    markUploadsReferenced(found);
    result.referenced = found;
  }
  for (const [name, id] of candidates) {
    if (ledger!.has(id)) continue;
    let size = 0;
    try {
      size = lstatSync(join(IMAGES_DIR, name)).size;
    } catch {
      continue;
    }
    if (unlinkKnownFile(DATA_DIR, [IMAGES_DIR_NAME], name) === "removed") {
      noteUploadRemoved(size);
      result.removed.push(name);
      result.bytesFreed += size;
    }
  }
  if (result.removed.length) compactLedger();
  return result;
}

/** Rewrite the ledger with only the ids still stored, so it never outgrows the store. */
function compactLedger(): void {
  if (!ledger) return;
  const stored = new Set(storedIds());
  const kept = [...ledger].filter((id) => stored.has(id));
  if (kept.length === ledger.size) return;
  try {
    atomicWriteFileSync(REFERENCED_LEDGER, [LEDGER_HEADER, ...kept, ""].join("\n"), { mode: 0o600, fsync: false });
    ledger = new Set(kept);
  } catch (err) {
    log.warn(`Could not compact the upload ledger: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_SWEEP_DELAY_MS = 60 * 1000;

async function runSweeps(): Promise<void> {
  try {
    const temps = sweepUploadTemp();
    if (temps > 0) log.info(`Removed ${temps} leftover temporary upload(s)`);
  } catch (err) {
    log.warn(`Temporary upload sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const swept = await sweepOrphanUploads();
    if (swept.removed.length > 0) log.info(`Removed ${swept.removed.length} upload(s) never used in a chat (${Math.round(swept.bytesFreed / 1024)} KB)`);
  } catch (err) {
    log.warn(`Orphan upload sweep failed: ${err instanceof Error ? err.message : String(err)}`);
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
    log.warn(`Temporary upload sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (timer) return;
  setTimeout(() => void runSweeps(), FIRST_SWEEP_DELAY_MS).unref();
  timer = setInterval(() => void runSweeps(), SWEEP_INTERVAL_MS);
  timer.unref();
}
