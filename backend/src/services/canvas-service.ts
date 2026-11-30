import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, statSync, openSync, closeSync, fstatSync, readSync, writeSync, lstatSync, readdirSync } from "fs";
import path from "path";
import { join, extname } from "path";
import { DATA_DIR } from "../utils/paths.js";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
import { diskBytes, isPlainName, removeEmptyDir, unlinkKnownFile } from "../utils/safe-unlink.js";
import { diskQuotas, DISK_QUOTA_ENV, formatQuotaBytes } from "../utils/disk-quotas.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("canvas");

// ── Constants ────────────────────────────────────────────────────────

const CANVAS_DIR = join(DATA_DIR, "canvas");
mkdirSync(CANVAS_DIR, { recursive: true });

const CANVAS_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const MAX_STRING_CONTENT = 5 * 1024 * 1024; // 5MB
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

const CONTENT_TYPE_EXT: Record<string, string> = {
  html: ".html",
  svg: ".svg",
  image: ".png", // default for image; overridden by file_path extension
};

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

// ── Types ────────────────────────────────────────────────────────────

interface VersionEntry {
  version: number;
  created: string;
  description?: string;
  ext: string; // file extension including dot, e.g. ".html"
  /** The snapshot's size in bytes (absent on versions written before sizes were recorded). */
  size?: number;
}

interface CanvasMeta {
  id: string;
  name: string;
  contentType: "html" | "svg" | "image";
  currentVersion: number;
  created: string;
  updated: string;
  /**
   * The versions still kept, oldest first. At most
   * `diskQuotas.canvasMaxVersions` once the canvas has been written since the
   * cap existed: each write prunes the oldest beyond it.
   */
  versions: VersionEntry[];
  /** The chat record that created it (absent on canvases from before ownership was recorded). */
  ownerChatId?: string;
}

export interface CreateCanvasArgs {
  name: string;
  content?: string;
  file_path?: string;
  content_type: "html" | "svg" | "image";
  /** The creating chat's record id, when it has one yet. */
  ownerChatId?: string;
}

export interface UpdateCanvasArgs {
  canvas_id: string;
  content?: string;
  file_path?: string;
  description?: string;
}

export interface CanvasResult {
  canvas_id: string;
  version: number;
  name: string;
  content_type: string;
  description?: string;
}

export interface CanvasContent {
  canvas_id: string;
  version: number;
  name: string;
  content_type: string;
  content?: string;
  file_size?: number;
}

// ── Helpers ──────────────────────────────────────────────────────────

function generateCanvasId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

function canvasDir(id: string): string {
  return join(CANVAS_DIR, id);
}

function snapshotsDir(id: string): string {
  return join(canvasDir(id), "snapshots");
}

function metaPath(id: string): string {
  return join(canvasDir(id), "meta.json");
}

function snapshotName(version: number, ext: string): string {
  return `${version}${ext}`;
}

function readMeta(id: string): CanvasMeta {
  return JSON.parse(readFileSync(metaPath(id), "utf-8"));
}

function writeMeta(id: string, meta: CanvasMeta): void {
  // Compact: the file is rewritten on every version, so its size is the
  // per-write cost; the version cap keeps it bounded.
  atomicWriteFileSync(metaPath(id), JSON.stringify(meta), { fsync: false });
  if (usage) setCanvasUsage(id, computeCanvasUsage(id));
}

function validateCanvasId(id: string): string | null {
  if (!id || !CANVAS_ID_REGEX.test(id)) return "Invalid canvas_id";
  if (!existsSync(canvasDir(id))) return `Canvas not found: ${id}`;
  return null;
}

// ── Disk accounting ──────────────────────────────────────────────────
//
// Every canvas's footprint (its snapshots and meta.json, each counted in
// 4 KiB blocks), built by one walk of the canvas directory on first need and
// kept current by every write, prune and delete here. The service is
// synchronous, so a check and the write it admits cannot interleave with
// another write: the reservation is the check itself.

let usage: Map<string, number> | null = null;
let usageTotal = 0;

function setCanvasUsage(id: string, bytes: number): void {
  const map = usage!;
  usageTotal += bytes - (map.get(id) ?? 0);
  if (bytes > 0) map.set(id, bytes);
  else map.delete(id);
}

/** Bytes a snapshot takes, from the meta when recorded, else from disk (0 when missing). */
function versionSize(id: string, entry: VersionEntry): number {
  if (typeof entry.size === "number") return entry.size;
  try {
    const st = lstatSync(join(snapshotsDir(id), snapshotName(entry.version, entry.ext)));
    entry.size = st.isFile() ? st.size : 0;
  } catch {
    entry.size = 0;
  }
  return entry.size;
}

function fileDiskBytes(file: string): number {
  try {
    const st = lstatSync(file);
    return st.isFile() ? diskBytes(st.size) : 0;
  } catch {
    return 0;
  }
}

/**
 * A canvas's footprint from disk: every regular file in its snapshots
 * directory (kept versions and anything a crash left) plus meta.json.
 */
function computeCanvasUsage(id: string): number {
  let total = fileDiskBytes(metaPath(id));
  try {
    for (const entry of readdirSync(snapshotsDir(id), { withFileTypes: true })) {
      if (entry.isFile()) total += fileDiskBytes(join(snapshotsDir(id), entry.name));
    }
  } catch {
    /* no snapshots directory */
  }
  return total;
}

function ensureUsage(): void {
  if (usage) return;
  usage = new Map();
  usageTotal = 0;
  let entries: import("fs").Dirent[] = [];
  try {
    entries = readdirSync(CANVAS_DIR, { withFileTypes: true });
  } catch {
    /* empty store */
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !CANVAS_ID_REGEX.test(entry.name)) continue;
    setCanvasUsage(entry.name, computeCanvasUsage(entry.name));
  }
}

/** Bytes every canvas takes together (4 KiB blocks), and the quota. */
export function canvasStoreUsage(): { used: number; quota: number } {
  ensureUsage();
  return { used: usageTotal, quota: diskQuotas.canvasTotalBytes };
}

/** Tests only: forget the accounting so the next call walks the directory again. */
export function resetCanvasUsageForTests(): void {
  usage = null;
  usageTotal = 0;
}

function storeFullMessage(needed: number): string {
  return (
    `Canvas storage is full: canvases use ${formatQuotaBytes(usageTotal)} of the ${formatQuotaBytes(diskQuotas.canvasTotalBytes)} allowed, ` +
    `and this version needs ${formatQuotaBytes(needed)}. Nothing was written. Ask the user to delete canvases they no longer need ` +
    `(DELETE /api/canvas/<id>) or to raise ${DISK_QUOTA_ENV.canvasTotalBytes}.`
  );
}

function tooLargeForCanvasMessage(size: number): string {
  return `This version (${formatQuotaBytes(size)}) is larger than one canvas may hold (${formatQuotaBytes(diskQuotas.canvasMaxBytes)}). Nothing was written.`;
}

/**
 * Which kept versions to prune so that, with one more version of `newBytes`
 * (disk bytes), the canvas stays within the version cap and its byte quota.
 * Oldest go first; the new version alone always fits (checked by the caller).
 */
function planPrune(id: string, versions: VersionEntry[], newBytes: number): { keep: VersionEntry[]; pruned: VersionEntry[] } {
  const keep = [...versions];
  const pruned: VersionEntry[] = [];
  let kept = keep.reduce((sum, v) => sum + diskBytes(versionSize(id, v)), 0);
  while (keep.length > 0 && (keep.length + 1 > diskQuotas.canvasMaxVersions || kept + newBytes > diskQuotas.canvasMaxBytes)) {
    const oldest = keep.shift()!;
    kept -= diskBytes(versionSize(id, oldest));
    pruned.push(oldest);
  }
  return { keep, pruned };
}

/** Where a new snapshot's bytes come from: a string, or an open file of a known size. */
type Source = { kind: "content"; data: Buffer } | { kind: "file"; fd: number; size: number };

/** Open `filePath` for a snapshot: validated, then sized from the open descriptor, so the size is the one copied. */
function openFileSource(filePath: string): { error?: string; source?: Source } {
  const fileErr = validateFilePath(filePath);
  if (fileErr) return { error: fileErr };
  let fd: number;
  try {
    fd = openSync(path.resolve(filePath), "r");
  } catch (err) {
    return { error: `Cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    return { error: "Path is not a regular file" };
  }
  if (st.size > MAX_FILE_SIZE) {
    closeSync(fd);
    return { error: `File too large (${(st.size / 1024 / 1024).toFixed(1)}MB, max 100MB)` };
  }
  return { source: { kind: "file", fd, size: st.size } };
}

function sourceSize(source: Source): number {
  return source.kind === "content" ? source.data.length : source.size;
}

function closeSource(source: Source | undefined): void {
  if (source?.kind === "file") {
    try {
      closeSync(source.fd);
    } catch {
      /* already closed */
    }
  }
}

/**
 * Write `source` to `dest`, never more than its admitted size: a file that
 * grows after it was sized is refused, not copied past its reservation.
 * Returns the bytes written. A failure leaves the partial file for the caller
 * to remove.
 */
function writeSnapshot(source: Source, dest: string): number {
  const out = openSync(dest, "w");
  try {
    if (source.kind === "content") {
      let off = 0;
      while (off < source.data.length) off += writeSync(out, source.data, off, source.data.length - off);
      return source.data.length;
    }
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let copied = 0;
    for (;;) {
      const n = readSync(source.fd, buf, 0, buf.length, null);
      if (n === 0) break;
      copied += n;
      if (copied > source.size) throw new Error("the file grew while it was being copied");
      let off = 0;
      while (off < n) off += writeSync(out, buf, off, n - off);
    }
    return copied;
  } finally {
    closeSync(out);
  }
}

/** Unlink kept-version snapshot files by exact name. Failures are logged, never thrown. */
function unlinkSnapshots(id: string, entries: VersionEntry[]): void {
  for (const entry of entries) {
    const name = snapshotName(entry.version, entry.ext);
    try {
      const outcome = unlinkKnownFile(DATA_DIR, ["canvas", id, "snapshots"], name);
      if (outcome === "refused") log.warn(`Canvas ${id}: left ${name} in place (not a regular file in the expected directory)`);
    } catch (err) {
      log.warn(`Canvas ${id}: could not remove ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Write version `version` of canvas `id` from `source`, pruning old versions
 * as the cap and per-canvas quota require. Every check runs before anything
 * is written; a refused or failed write leaves the canvas as it was.
 */
function commitVersion(
  id: string,
  meta: CanvasMeta,
  version: number,
  ext: string,
  source: Source,
  description: string | undefined,
  isNew: boolean,
): { error?: string } {
  ensureUsage();
  const name = snapshotName(version, ext);
  if (!isPlainName(name)) return { error: "Invalid file extension" };
  const size = sourceSize(source);
  const newBytes = diskBytes(size);
  if (newBytes > diskQuotas.canvasMaxBytes) return { error: tooLargeForCanvasMessage(size) };

  const { keep, pruned } = planPrune(id, meta.versions, newBytes);
  const freed = pruned.reduce((sum, v) => sum + diskBytes(versionSize(id, v)), 0);
  // A new canvas also needs its meta.json; an existing one already counts its own.
  const needed = newBytes + (isNew ? diskBytes(0) : 0);
  if (usageTotal - freed + needed > diskQuotas.canvasTotalBytes) return { error: storeFullMessage(needed) };

  if (isNew) mkdirSync(snapshotsDir(id), { recursive: true });
  const dest = join(snapshotsDir(id), name);
  let written: number;
  try {
    written = writeSnapshot(source, dest);
  } catch (err) {
    try {
      unlinkKnownFile(DATA_DIR, ["canvas", id, "snapshots"], name);
    } catch {
      /* best effort */
    }
    if (isNew) {
      removeEmptyDir(DATA_DIR, ["canvas", id], "snapshots");
      removeEmptyDir(DATA_DIR, ["canvas"], id);
    }
    return { error: `Failed to write the canvas snapshot: ${err instanceof Error ? err.message : String(err)}` };
  }

  const now = new Date().toISOString();
  meta.currentVersion = version;
  meta.updated = now;
  meta.versions = [...keep, { version, created: now, ...(description !== undefined && { description }), ext, size: written }];
  writeMeta(id, meta);
  if (pruned.length > 0) {
    unlinkSnapshots(id, pruned);
    setCanvasUsage(id, computeCanvasUsage(id));
  }
  return {};
}

// ── Public API ───────────────────────────────────────────────────────

/** The chat record that created canvas `id`, or `undefined` (unknown canvas, or created before ownership was recorded). */
export function canvasOwnerChatId(id: string): string | undefined {
  if (validateCanvasId(id)) return undefined;
  try {
    return readMeta(id).ownerChatId;
  } catch {
    return undefined;
  }
}

/** Record `owner` as canvas `id`'s creating chat. */
export function setCanvasOwnerChatId(id: string, owner: string): void {
  if (validateCanvasId(id)) return;
  try {
    writeMeta(id, { ...readMeta(id), ownerChatId: owner });
  } catch {
    /* best effort: an unreadable canvas stays unowned, the strict side */
  }
}

export function createCanvas(args: CreateCanvasArgs): { error?: string; result?: CanvasResult } {
  const { name, content, file_path, content_type } = args;

  // Validate exactly one source
  if (!content && !file_path) return { error: "Provide either content or file_path" };
  if (content && file_path) return { error: "Provide either content or file_path, not both" };

  // Validate image requires file_path
  if (content_type === "image" && !file_path) {
    return { error: "content_type 'image' requires file_path, not content" };
  }

  // Determine extension and source
  let ext: string;
  let source: Source | undefined;
  if (file_path) {
    ext = extname(file_path).toLowerCase() || CONTENT_TYPE_EXT[content_type];
    const opened = openFileSource(file_path);
    if (opened.error) return { error: opened.error };
    source = opened.source;
  } else {
    ext = CONTENT_TYPE_EXT[content_type];
    if (content!.length > MAX_STRING_CONTENT) {
      return { error: `Content too large (${(content!.length / 1024 / 1024).toFixed(1)}MB, max 5MB)` };
    }
    source = { kind: "content", data: Buffer.from(content!, "utf-8") };
  }

  try {
    const id = generateCanvasId();
    const now = new Date().toISOString();
    const meta: CanvasMeta = {
      id,
      name,
      contentType: content_type,
      currentVersion: 0,
      created: now,
      updated: now,
      versions: [],
      ...(args.ownerChatId && { ownerChatId: args.ownerChatId }),
    };
    const written = commitVersion(id, meta, 1, ext, source!, undefined, true);
    if (written.error) return { error: written.error };
    return { result: { canvas_id: id, version: 1, name, content_type } };
  } finally {
    closeSource(source);
  }
}

export function updateCanvas(args: UpdateCanvasArgs): { error?: string; result?: CanvasResult } {
  const { canvas_id, content, file_path, description } = args;

  // Validate canvas exists
  const idErr = validateCanvasId(canvas_id);
  if (idErr) return { error: idErr };

  // Validate exactly one source
  if (!content && !file_path) return { error: "Provide either content or file_path" };
  if (content && file_path) return { error: "Provide either content or file_path, not both" };

  const meta = readMeta(canvas_id);

  // Determine extension and source
  let ext: string;
  let source: Source | undefined;
  if (file_path) {
    ext = extname(file_path).toLowerCase() || CONTENT_TYPE_EXT[meta.contentType];
    const opened = openFileSource(file_path);
    if (opened.error) return { error: opened.error };
    source = opened.source;
  } else {
    ext = CONTENT_TYPE_EXT[meta.contentType];
    if (content!.length > MAX_STRING_CONTENT) {
      return { error: `Content too large (${(content!.length / 1024 / 1024).toFixed(1)}MB, max 5MB)` };
    }
    source = { kind: "content", data: Buffer.from(content!, "utf-8") };
  }

  try {
    const newVersion = meta.currentVersion + 1;
    const written = commitVersion(canvas_id, meta, newVersion, ext, source!, description, false);
    if (written.error) return { error: written.error };
    return {
      result: {
        canvas_id,
        version: newVersion,
        name: meta.name,
        content_type: meta.contentType,
        description,
      },
    };
  } finally {
    closeSource(source);
  }
}

export interface DeletedCanvas {
  canvas_id: string;
  /** Snapshot files removed. */
  removedVersions: number;
  /** Names left in place because they were not files this service wrote (the canvas directory is then kept too). */
  leftovers: string[];
}

/** A snapshot file name this service could have written: `<version><ext>`, with a short alphanumeric extension. */
const STRAY_SNAPSHOT = /^[1-9]\d*(\.[A-Za-z0-9]{1,16})?$/;

/**
 * Delete canvas `id`: its snapshots (by exact name: the kept versions, and
 * any `<n>.<ext>` a crash left), its meta.json, then its two directories.
 * Never recursive and never through a symlink; anything else found is left,
 * with the directories that hold it, and reported.
 */
export function deleteCanvas(id: string): { error?: string; result?: DeletedCanvas } {
  const idErr = validateCanvasId(id);
  if (idErr) return { error: idErr };
  ensureUsage();

  let meta: CanvasMeta | undefined;
  try {
    meta = readMeta(id);
  } catch {
    /* unreadable: the snapshot pattern below still finds what we wrote */
  }
  const names = new Set<string>((meta?.versions ?? []).map((v) => snapshotName(v.version, v.ext)).filter(isPlainName));
  const leftovers: string[] = [];
  let present: import("fs").Dirent[] = [];
  try {
    const dir = lstatSync(snapshotsDir(id));
    if (dir.isDirectory()) present = readdirSync(snapshotsDir(id), { withFileTypes: true });
    else leftovers.push("snapshots");
  } catch {
    /* no snapshots directory */
  }
  for (const entry of present) {
    if (!entry.isFile() || !(names.has(entry.name) || STRAY_SNAPSHOT.test(entry.name))) leftovers.push(`snapshots/${entry.name}`);
  }
  let removed = 0;
  for (const entry of present) {
    if (!entry.isFile() || !(names.has(entry.name) || STRAY_SNAPSHOT.test(entry.name))) continue;
    const outcome = guarded(() => unlinkKnownFile(DATA_DIR, ["canvas", id, "snapshots"], entry.name));
    if (outcome === "removed") removed++;
    else if (outcome !== "absent") leftovers.push(`snapshots/${entry.name}`);
  }

  // Each step only once the one before it left nothing behind: the canvas is
  // gone only when every file in it was one this service wrote.
  const snapshotsGone = guarded(() => removeEmptyDir(DATA_DIR, ["canvas", id], "snapshots"));
  if (snapshotsGone === "removed" || snapshotsGone === "absent") {
    const metaGone = guarded(() => unlinkKnownFile(DATA_DIR, ["canvas", id], "meta.json"));
    if (metaGone !== "removed" && metaGone !== "absent") leftovers.push("meta.json");
    for (const entry of safeList(canvasDir(id))) leftovers.push(entry);
    const dirGone = guarded(() => removeEmptyDir(DATA_DIR, ["canvas"], id));
    if (dirGone !== "removed" && dirGone !== "absent") leftovers.push(".");
  } else {
    leftovers.push("snapshots");
  }
  setCanvasUsage(id, existsSync(canvasDir(id)) ? computeCanvasUsage(id) : 0);
  if (leftovers.length > 0) log.warn(`Canvas ${id} deleted with ${leftovers.length} unexpected entr${leftovers.length === 1 ? "y" : "ies"} left in place`);
  return { result: { canvas_id: id, removedVersions: removed, leftovers: [...new Set(leftovers)] } };
}

/** A removal step whose throw (EACCES, EBUSY, …) is reported as `"failed"` rather than raised. */
function guarded<T extends string>(step: () => T): T | "failed" {
  try {
    return step();
  } catch (err) {
    log.warn(`Canvas removal step failed: ${err instanceof Error ? err.message : String(err)}`);
    return "failed";
  }
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function versionNotKept(version: number): string {
  return `Version ${version} not found: a canvas keeps its last ${diskQuotas.canvasMaxVersions} versions`;
}

export function readCanvas(canvasId: string, version?: number): { error?: string; result?: CanvasContent } {
  const idErr = validateCanvasId(canvasId);
  if (idErr) return { error: idErr };

  const meta = readMeta(canvasId);
  const targetVersion = version ?? meta.currentVersion;

  const versionEntry = meta.versions.find((v) => v.version === targetVersion);
  if (!versionEntry) {
    return { error: targetVersion >= 1 && targetVersion < meta.currentVersion ? versionNotKept(targetVersion) : `Version ${targetVersion} not found` };
  }

  const snapshotFile = join(snapshotsDir(canvasId), snapshotName(targetVersion, versionEntry.ext));
  if (!existsSync(snapshotFile)) return { error: `Snapshot file missing for version ${targetVersion}` };

  const stat = statSync(snapshotFile);

  // For text-based content, return the content string
  if (meta.contentType === "html" || meta.contentType === "svg") {
    return {
      result: {
        canvas_id: canvasId,
        version: targetVersion,
        name: meta.name,
        content_type: meta.contentType,
        content: readFileSync(snapshotFile, "utf-8"),
      },
    };
  }

  // For binary content (images), return metadata only
  return {
    result: {
      canvas_id: canvasId,
      version: targetVersion,
      name: meta.name,
      content_type: meta.contentType,
      file_size: stat.size,
    },
  };
}

/**
 * Resolve the snapshot file path and MIME type for serving.
 */
export function resolveSnapshot(canvasId: string, version: number): { error?: string; filePath?: string; mimeType?: string } {
  const idErr = validateCanvasId(canvasId);
  if (idErr) return { error: idErr };

  const meta = readMeta(canvasId);
  const versionEntry = meta.versions.find((v) => v.version === version);
  if (!versionEntry) return { error: version >= 1 && version < meta.currentVersion ? versionNotKept(version) : `Version ${version} not found` };

  const snapshotFile = join(snapshotsDir(canvasId), snapshotName(version, versionEntry.ext));
  if (!existsSync(snapshotFile)) return { error: `Snapshot file missing` };

  // Determine MIME type
  let mimeType: string;
  if (meta.contentType === "html") {
    mimeType = "text/html; charset=utf-8";
  } else if (meta.contentType === "svg") {
    mimeType = "image/svg+xml";
  } else {
    mimeType = IMAGE_MIME[versionEntry.ext] || "application/octet-stream";
  }

  return { filePath: snapshotFile, mimeType };
}

// ── Internal Helpers ─────────────────────────────────────────────────

function validateFilePath(filePath: string): string | null {
  if (!path.isAbsolute(filePath)) return "file_path must be an absolute path";
  if (filePath.includes("\0")) return "Invalid file path";

  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) return `File not found: ${resolved}`;

  const stat = statSync(resolved);
  if (!stat.isFile()) return "Path is not a regular file";
  if (stat.size > MAX_FILE_SIZE) {
    return `File too large (${(stat.size / 1024 / 1024).toFixed(1)}MB, max 100MB)`;
  }

  return null;
}
