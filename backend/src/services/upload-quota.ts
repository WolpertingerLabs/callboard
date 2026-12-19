/**
 * Disk-backed, bounded attachment uploads.
 *
 * Uploads used to be buffered whole in memory (multer's memory storage, ten
 * files of up to 25 MB per request) and then written to `images/` for good,
 * with nothing bounding the store. Now:
 *
 * - {@link admitUpload} runs before multer reads a byte: at most
 *   `uploadConcurrency` upload requests at once (429 otherwise), a declared
 *   length over the per-request total is a 413, and a full store is a 507.
 * - {@link uploadStorage} streams each file to its own temporary file in
 *   `<data dir>/upload-tmp/` while hashing it, counting every chunk against
 *   the request's total (`uploadRequestBytes`) and reserving it against the
 *   store quota (`uploadsTotalBytes`), so concurrent requests cannot together
 *   overrun it. Only a temporary file's handle and one chunk are in memory.
 * - {@link commitUpload} moves a finished temporary file into `images/`.
 * - Whatever a request leaves behind (an error, a client abort, the body
 *   deadline's 408, a refused file) is unlinked and its reservation released
 *   when the response closes. {@link sweepUploadTemp} clears what a crash left.
 *
 * Every removal is of a file this module named, by exact name, in the
 * expected directory, through utils/safe-unlink.ts.
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, createWriteStream, lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { finished, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, RequestHandler, Response } from "express";
import type multer from "multer";
import { DATA_DIR } from "../utils/paths.js";
import { diskBytes, unlinkKnownFile } from "../utils/safe-unlink.js";
import { diskQuotas, DISK_QUOTA_ENV, formatQuotaBytes } from "../utils/disk-quotas.js";
import { createLogger } from "../utils/logger.js";
import { ensureSecretDirSync, SECRET_FILE_MODE } from "../utils/secret-file.js";

const log = createLogger("upload-quota");

export const IMAGES_DIR_NAME = "images";
export const UPLOAD_TMP_DIR_NAME = "upload-tmp";
export const IMAGES_DIR = join(DATA_DIR, IMAGES_DIR_NAME);
export const UPLOAD_TMP_DIR = join(DATA_DIR, UPLOAD_TMP_DIR_NAME);

/** Temporary upload names: `<uuid>.part`, and nothing else is ever removed from the temp directory. */
const TEMP_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;

/** Slack over the per-request total for the multipart framing and field parts in a declared length. */
const FRAMING_SLACK = 256 * 1024;

/** An upload refused for a limit: answered with `status`, `{ error: message, code }`. */
export class UploadRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UploadRefusal";
  }
}

/**
 * The errno code of a system error (`ENOSPC`), or undefined. What a client is
 * told about a failed write: never the error's message, which for Node's fs
 * errors carries absolute paths in the data directory.
 */
export function fsErrorCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : undefined;
}

/** For a log line (server-side only): the error's full message, paths included. */
export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Store accounting ────────────────────────────────────────────────

/** Disk bytes (4 KiB blocks) of the regular files in `images/`; built by one listing on first need. */
let used: number | null = null;
/** Bytes reserved by uploads in progress, not yet in `images/`. */
let reserved = 0;

/** Disk bytes of the regular files in `images/`, from a listing; throws when it cannot be listed (other than not existing yet). */
function countStore(): number {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(IMAGES_DIR, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  let total = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      total += diskBytes(lstatSync(join(IMAGES_DIR, entry.name)).size);
    } catch {
      /* gone meanwhile */
    }
  }
  return total;
}

function ensureUsed(): number {
  if (used !== null) return used;
  try {
    used = countStore();
  } catch (err) {
    // Not cached: the next use lists again. Meanwhile nothing is admitted
    // that the store might not have room for.
    log.warn(`Could not list the upload store: ${err instanceof Error ? err.message : String(err)}`);
    return Number.MAX_SAFE_INTEGER;
  }
  return used;
}

/**
 * Count `images/` again, so writes the accounting never saw (an agent's, a
 * file removed by hand) are picked up. A listing that fails keeps the old
 * count. Run by every orphan sweep.
 */
export function recountUploadStore(): boolean {
  try {
    used = countStore();
    return true;
  } catch (err) {
    log.warn(`Could not recount the upload store: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** The upload store's disk use, reservations in progress and quota. */
export function uploadStoreUsage(): { used: number; reserved: number; quota: number } {
  return { used: ensureUsed(), reserved, quota: diskQuotas.uploadsTotalBytes };
}

/** Whether `bytes` more fit in the store now, reservations included. */
export function uploadStoreHasRoom(bytes: number): boolean {
  return ensureUsed() + reserved + bytes <= diskQuotas.uploadsTotalBytes;
}

function tryReserve(bytes: number): boolean {
  if (!uploadStoreHasRoom(bytes)) return false;
  reserved += bytes;
  return true;
}

function releaseReservation(bytes: number): void {
  reserved = Math.max(0, reserved - bytes);
}

/** A file of `size` bytes was added to `images/` (an upload, or an image recovered from a transcript). */
export function noteUploadStored(size: number): void {
  if (used !== null) used += diskBytes(size);
}

/** A file of `size` bytes was removed from `images/`. */
export function noteUploadRemoved(size: number): void {
  if (used !== null) used = Math.max(0, used - diskBytes(size));
}

/** Tests only: forget the accounting (the next use lists `images/` again) and every reservation. */
export function resetUploadAccountingForTests(): void {
  used = null;
  reserved = 0;
}

export function storeFullMessage(): string {
  return (
    `Attachment storage is full (${formatQuotaBytes(ensureUsed() + reserved)} of ${formatQuotaBytes(diskQuotas.uploadsTotalBytes)} used). ` +
    `Delete attachments you no longer need, or raise ${DISK_QUOTA_ENV.uploadsTotalBytes}.`
  );
}

function requestTooLargeMessage(): string {
  return `Upload too large: one upload may carry at most ${formatQuotaBytes(diskQuotas.uploadRequestBytes)} in total. Send fewer or smaller files at a time.`;
}

// ── Per-request state ───────────────────────────────────────────────

interface UploadBudget {
  /** File bytes received so far in this request. */
  received: number;
  /** Bytes this request holds reserved against the store. */
  reserved: number;
  /** Temporary files this request created and has not committed or removed. */
  temps: Set<string>;
  closed: boolean;
}

const budgets = new WeakMap<Request, UploadBudget>();
/** Temp names belonging to requests still open: the periodic sweep leaves these alone. */
const liveTemps = new Set<string>();
let active = 0;

/** Upload requests being received right now. */
export function activeUploadRequests(): number {
  return active;
}

function removeTemp(budget: UploadBudget | undefined, name: string): void {
  budget?.temps.delete(name);
  liveTemps.delete(name);
  // A temp that cannot be removed is only logged: it is out of `liveTemps`
  // now, so the periodic sweep tries again. Nothing relies on it being gone
  // (commitUpload refuses a closed request's files whether or not they are).
  try {
    if (unlinkKnownFile(DATA_DIR, [UPLOAD_TMP_DIR_NAME], name) === "refused") {
      log.warn(`Refused to remove temporary upload ${name}: not a regular file in ${UPLOAD_TMP_DIR_NAME}/, or that directory is not where it should be`);
    }
  } catch (err) {
    log.warn(`Could not remove temporary upload ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Remove what a failed copy into `images/` left as `storedAs`: that exact name, a regular file only. */
function removePartialCopy(storedAs: string): void {
  try {
    const outcome = unlinkKnownFile(DATA_DIR, [IMAGES_DIR_NAME], storedAs);
    if (outcome === "refused") {
      log.warn(
        `Did not remove the partial upload ${storedAs}: refused (${IMAGES_DIR_NAME}/ is a symlink or not under the data directory, or the entry is not a regular file)`,
      );
    }
  } catch (err) {
    log.warn(`Could not remove the partial upload ${storedAs}: ${describeError(err)}`);
  }
}

function settle(budget: UploadBudget): void {
  if (budget.closed) return;
  budget.closed = true;
  active = Math.max(0, active - 1);
  for (const name of [...budget.temps]) removeTemp(budget, name);
  releaseReservation(budget.reserved);
  budget.reserved = 0;
}

function declaredLength(req: Request): number | undefined {
  const cl = req.headers["content-length"];
  return typeof cl === "string" && /^\d+$/.test(cl) ? Number(cl) : undefined;
}

function refuse(res: Response, refusal: UploadRefusal): void {
  res.status(refusal.status).json({ error: refusal.message, code: refusal.code });
}

/**
 * Admit an upload request before its body is read: the concurrency limit, the
 * declared length against the per-request total, and a store that is already
 * full. A refusal here is answered at once; `closeUnreadBodies` then closes
 * the connection instead of reading the body. An admitted request's temporary
 * files and reservation are released when its response closes, however it
 * ends.
 */
export const admitUpload: RequestHandler = (req, res, next) => {
  const length = declaredLength(req);
  if (length !== undefined && length > diskQuotas.uploadRequestBytes + FRAMING_SLACK) {
    return refuse(res, new UploadRefusal(413, "upload_request_too_large", requestTooLargeMessage()));
  }
  if (active >= diskQuotas.uploadConcurrency) {
    res.setHeader("Retry-After", "5");
    return refuse(res, new UploadRefusal(429, "upload_busy", "Too many uploads in progress; try again in a moment."));
  }
  if (!uploadStoreHasRoom(Math.min(length ?? 1, diskQuotas.uploadRequestBytes))) {
    return refuse(res, new UploadRefusal(507, "upload_store_full", storeFullMessage()));
  }
  const budget: UploadBudget = { received: 0, reserved: 0, temps: new Set(), closed: false };
  budgets.set(req, budget);
  active++;
  res.once("close", () => settle(budget));
  next();
};

// ── Storage engine ──────────────────────────────────────────────────

/** What the engine adds to each `Express.Multer.File`. */
export interface TempUpload {
  /** Full path of the temporary file. */
  path: string;
  size: number;
  sha256: string;
  /** Its name in the temp directory. */
  tempName: string;
}

export type UploadedFile = Express.Multer.File & TempUpload;

/**
 * A system error while receiving a file (the temp directory, the temporary
 * file's write), as a refusal the client may see: its errno code and a fixed
 * sentence. The full error, paths included, is logged. Anything else (a
 * refusal of ours, a stream ending early) is passed on as it is.
 */
function receiveFailure(err: unknown, originalName: string): unknown {
  if (err instanceof UploadRefusal) return err;
  const code = fsErrorCode(err);
  if (code === undefined || typeof (err as NodeJS.ErrnoException).syscall !== "string") return err;
  log.error(`Could not receive upload ${JSON.stringify(originalName)}: ${describeError(err)}`);
  return new UploadRefusal(500, "upload_receive_failed", `Could not receive ${originalName} (${code}).`);
}

class BoundedDiskStorage implements multer.StorageEngine {
  _handleFile(req: Request, file: Express.Multer.File, cb: (error?: unknown, info?: Partial<Express.Multer.File>) => void): void {
    const budget = budgets.get(req);
    if (!budget) {
      file.stream.resume();
      return cb(new Error("upload was not admitted"));
    }
    if (budget.closed) {
      file.stream.resume();
      return cb(new UploadRefusal(400, "upload_closed", "The upload was closed before this file arrived."));
    }
    try {
      ensureSecretDirSync(UPLOAD_TMP_DIR);
    } catch (err) {
      file.stream.resume();
      return cb(receiveFailure(err, file.originalname));
    }
    const tempName = `${randomUUID()}.part`;
    const tempPath = join(UPLOAD_TMP_DIR, tempName);
    budget.temps.add(tempName);
    liveTemps.add(tempName);
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        if (budget.closed) return done(new UploadRefusal(400, "upload_closed", "The upload was closed."));
        if (budget.received + chunk.length > diskQuotas.uploadRequestBytes) {
          return done(new UploadRefusal(413, "upload_request_too_large", requestTooLargeMessage()));
        }
        if (!tryReserve(chunk.length)) return done(new UploadRefusal(507, "upload_store_full", storeFullMessage()));
        budget.received += chunk.length;
        budget.reserved += chunk.length;
        size += chunk.length;
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const out = createWriteStream(tempPath, { flags: "wx", mode: SECRET_FILE_MODE });
    // The file stream is piped in, not part of the pipeline: a pipeline
    // destroys every stream in it with the failure, and multer answers an
    // error on the file stream as it is, and may do so before `cb` runs. A
    // failure on our side (a refusal, the temporary file's write, whose
    // message names its path) must reach multer only through `cb`, made
    // client-safe. The file stream ending any other way than normally (an
    // error, the client aborting, a close before its end) still tears the
    // write down, closing the temporary file and settling `cb` once, as the
    // pipeline did; a normal end just ends the meter through the pipe.
    finished(file.stream, (err) => {
      if (err) meter.destroy(err);
    });
    file.stream.pipe(meter);
    pipeline(meter, out).then(
      () => cb(null, { path: tempPath, size, sha256: hash.digest("hex"), tempName } as Partial<Express.Multer.File>),
      (err: unknown) => {
        file.stream.unpipe(meter);
        file.stream.resume(); // drain the rest of this file, as the refusals above do
        removeTemp(budget, tempName);
        cb(receiveFailure(err, file.originalname));
      },
    );
  }

  _removeFile(req: Request, file: Express.Multer.File, cb: (error: Error | null) => void): void {
    const name = (file as Partial<TempUpload>).tempName;
    if (name && TEMP_NAME.test(name)) removeTemp(budgets.get(req), name);
    cb(null);
  }
}

/** multer storage for attachment uploads: bounded temporary files, see the module comment. */
export const uploadStorage: multer.StorageEngine = new BoundedDiskStorage();

/**
 * Move an uploaded temporary file into `images/` as `storedAs`, turning its
 * reservation into stored bytes. Throws if it cannot, leaving nothing in
 * `images/`: the temporary file and its reservation stay the request's, and go
 * when its response closes.
 *
 * A request whose response has already closed is refused: `settle` has
 * released its reservation, so committing would store bytes nobody holds
 * reserved (and releasing them again would eat another request's). Its
 * temporary file is removed (again: settle's unlink may have failed). The
 * response can close first: multer calls `next()` only once the last file's
 * write has finished, and a client that drops the connection after sending
 * the whole body closes the response before that.
 */
export function commitUpload(req: Request, file: UploadedFile, storedAs: string): string {
  const budget = budgets.get(req);
  // A request admitUpload never saw holds no reservation for this file, so
  // releasing `file.size` would eat another request's. The storage engine
  // already refuses such files; this does not rely on the routes using it.
  if (!budget) {
    removeTemp(undefined, file.tempName);
    throw new UploadRefusal(400, "upload_not_admitted", "The upload was not admitted.");
  }
  if (budget.closed) {
    removeTemp(budget, file.tempName);
    throw new UploadRefusal(400, "upload_closed", "The upload was closed before it was stored.");
  }
  const dest = join(IMAGES_DIR, storedAs);
  mkdirSync(IMAGES_DIR, { recursive: true });
  try {
    renameSync(file.path, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    try {
      copyFileSync(file.path, dest);
    } catch (copyErr) {
      // A copy that failed partway (ENOSPC) may have left part of the file,
      // which the accounting never counted: remove it, by the name just given.
      removePartialCopy(storedAs);
      throw copyErr;
    }
    // Copied: a temporary file that cannot be removed now is logged, and the
    // sweep takes it (it is no longer live).
    removeTemp(budget, file.tempName);
  }
  budget.temps.delete(file.tempName);
  budget.reserved = Math.max(0, budget.reserved - file.size);
  liveTemps.delete(file.tempName);
  releaseReservation(file.size);
  noteUploadStored(file.size);
  return dest;
}

/**
 * Remove temporary uploads no open request owns: everything a crashed or
 * killed daemon left, at startup, and anything leaked since, periodically.
 * Only `<uuid>.part` regular files; anything else is left.
 */
export function sweepUploadTemp(): number {
  let removed = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(UPLOAD_TMP_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !TEMP_NAME.test(entry.name) || liveTemps.has(entry.name)) continue;
    if (unlinkKnownFile(DATA_DIR, [UPLOAD_TMP_DIR_NAME], entry.name) === "removed") removed++;
  }
  return removed;
}
