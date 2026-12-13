import { Router } from "express";
import type { Request, Response } from "express";
import { randomBytes, randomUUID } from "crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import AdmZip from "adm-zip";
import multer from "multer";
import { MULTIPART_FIELD_LIMITS, withUploadErrors } from "../utils/multipart-limits.js";
import type { AgentConfig, CronJob, Trigger } from "shared";
import {
  getAgent,
  agentExists,
  isValidAlias,
  getAgentWorkspacePath,
  ensureAgentWorkspaceDir,
  getAgentDataDir,
  createAgent,
} from "../services/agent-file-service.js";
import { ensureDefaultCronJobs, listCronJobs } from "../services/agent-cron-jobs.js";
import { cancelAllJobsForAgent, scheduleJob } from "../services/cron-scheduler.js";
import {
  MAX_AUTOMATION_FILE_BYTES,
  isValidTimezone,
  normalizeImportedCronJob,
  normalizeImportedTrigger,
  serializeAutomationFile,
  validateImportedCronJobs,
  validateImportedTriggers,
} from "../services/automation-schema.js";
import { createLogger } from "../utils/logger.js";
import { cronTimezone } from "../services/cron-schedule.js";
import { assertStoredReasoningEffort } from "../services/reasoning-capabilities.js";
import { stripCallerBinding } from "../services/agent-settings.js";
import { removeCallerGrants } from "../services/caller-grants.js";
import { effortCheckSettings } from "../services/api-profile-choice.js";

const log = createLogger("agent-export-import");

/**
 * Every other writer of a cron/trigger action validates its reasoning effort
 * fail-closed at save time, and the executor relies on that. An archive was
 * exported on some other machine whose catalog may differ, so an imported
 * action gets the stored-value check instead: an effort the local catalog
 * positively rules out is dropped (the action still runs, on the default),
 * one it cannot verify is kept. Mutates the parsed file in place.
 */
export async function dropUnsupportedActionEfforts(alias: string, fileName: string, parsed: unknown): Promise<void> {
  if (!Array.isArray(parsed)) return;
  const cwd = getAgentWorkspacePath(alias);
  for (const entry of parsed) {
    const action = entry && typeof entry === "object" ? (entry as { action?: Record<string, unknown> }).action : undefined;
    if (!action || typeof action !== "object" || action.effort === undefined || action.effort === "") continue;
    // Only the fields the check reads, each narrowed: a spread of the parsed
    // archive would carry anything (a `codexRoute`, say) into the probe.
    const provider = typeof action.provider === "string" ? action.provider : undefined;
    // Judged under the action's own API profile. One this install doesn't
    // have (the archive came from elsewhere) skips the check and keeps the
    // effort: the session start refuses the unknown profile anyway.
    const settings = effortCheckSettings(provider, action.apiProfile);
    if (!settings) continue;
    try {
      await assertStoredReasoningEffort({
        provider,
        model: typeof action.model === "string" ? action.model : undefined,
        effort: action.effort,
        cwd,
        settings,
      });
    } catch (error) {
      const label = typeof (entry as { name?: unknown }).name === "string" ? (entry as { name: string }).name : ((entry as { id?: string }).id ?? "?");
      log.warn(`Import: ${fileName} for ${alias}: dropping reasoning effort "${String(action.effort)}" on "${label}": ${(error as Error).message}`);
      delete action.effort;
    }
  }
}

export const agentExportImportRouter = Router();

// ── Multer config for zip upload ──────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB
    files: 1,
    ...MULTIPART_FIELD_LIMITS,
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/zip" || file.mimetype === "application/x-zip-compressed" || file.originalname.endsWith(".zip")) {
      cb(null, true);
    } else {
      cb(new Error("Only .zip files are accepted"));
    }
  },
});

// ── Whitelist for import validation ──────────────────────────────
const ALLOWED_ROOT_FILES = new Set(["agent.json", "cron-jobs.json", "triggers.json"]);

function isAllowedEntry(entryName: string): boolean {
  // Root-level config files
  if (ALLOWED_ROOT_FILES.has(entryName)) return true;

  // workspace/*.md files
  if (entryName.startsWith("workspace/") && entryName.endsWith(".md")) {
    const parts = entryName.split("/");
    // workspace/FILE.md (2 parts) or workspace/memory/FILE.md (3 parts)
    if (parts.length === 2) return true;
    if (parts.length === 3 && parts[1] === "memory") return true;
  }

  return false;
}

// ── Hostile-archive guards ───────────────────────────────────────
// Import never calls adm-zip's extractAllTo/extractEntryTo, so the extraction
// advisories (destination symlinks, SUID/SGID bits) don't reach the library —
// but the same classes of bug apply to this route's own reads and writes.

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const ZIP_STORED = 0;
const ZIP_DEFLATED = 8;

/** Why an archive entry is refused before anything is read, or null if it is acceptable. */
export function rejectEntryReason(entry: AdmZip.IZipEntry): string | null {
  // Unix mode lives in the high 16 bits of the external attributes.
  if (((entry.attr >>> 16) & S_IFMT) === S_IFLNK) return "symbolic links are not allowed";
  if (entry.header.flags & 0x1) return "encrypted entries are not supported";
  if (entry.header.method !== ZIP_STORED && entry.header.method !== ZIP_DEFLATED) return "unsupported compression method";
  return null;
}

/**
 * Read one entry's bytes without the adm-zip ≤0.6.0 decompression-bomb bypass
 * (GHSA-rcw4-f5rp-g42v): when the declared uncompressed size is 0, adm-zip
 * inflates with no output cap. A declared-empty entry is therefore treated as
 * empty instead of being inflated. Any other declared size caps both the
 * allocation and the inflate, and the caller has already bounded it by the
 * ratio and total-size checks. Throws on CRC or format errors.
 */
/**
 * What may be said about an error from adm-zip, to a client or in a log: its
 * code (zlib and fs errors have one) or its name, never its message. adm-zip
 * 0.6.1 builds templated messages ("Duplicate entry name {0}", "CRC32
 * checksum failed {0}") by overwriting the template in a closure, so after
 * the first one in a process every later one names the first entry ever seen,
 * which may be from another user's upload.
 */
export function zipErrorLabel(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && code !== "") return code;
  return error instanceof Error ? error.name : "unknown error";
}

/** The fixed 400 for an archive with two entries of one name (no name: see {@link zipErrorLabel}). */
export const DUPLICATE_ENTRY_ERROR = "Zip contains duplicate entry names";

/**
 * Open errors that mean "not a file to export", which the export skips: a
 * symlink (ELOOP, from O_NOFOLLOW), a path that is gone (ENOENT) or whose
 * parent isn't a directory (ENOTDIR), and a socket (ENXIO). Anything else
 * (EACCES, EMFILE, EIO, …) is a real failure: an export is a backup, so it
 * fails rather than silently leaving the file out.
 */
const SKIPPED_OPEN_ERRORS = new Set(["ELOOP", "ENOENT", "ENOTDIR", "ENXIO"]);

function skippedOpenError(error: unknown): boolean {
  return SKIPPED_OPEN_ERRORS.has((error as NodeJS.ErrnoException)?.code ?? "");
}

/**
 * The bytes of the regular file at `path`, or null when it is absent, a
 * symlink (O_NOFOLLOW), or anything but a regular file (checked on the open
 * fd, so it is the file that was read; O_NONBLOCK so a FIFO can't hang the
 * open). Any other error is thrown.
 */
export function readRegularFileNoFollow(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (skippedOpenError(error)) return null;
    throw error;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * `*.md` files directly in `dir`, by name, or none when `dir` isn't a real
 * directory. A `memory` symlink would otherwise export whatever it points at.
 * The directory is opened O_NOFOLLOW|O_DIRECTORY and its identity (device and
 * inode) taken from that fd; each file is read O_NOFOLLOW; and if `dir` is no
 * longer that directory once the files are read, nothing is returned. Node has
 * no openat(), so a swap and swap-back between the two checks isn't seen; the
 * import writer has the same limit (applyWorkspacePlan). An error other than
 * "not a directory here" (EACCES, EIO, …) is thrown, so the export fails.
 */
export function readMemoryMarkdown(dir: string): Array<[string, Buffer]> {
  let identity: Stats;
  try {
    const fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try {
      identity = fstatSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (skippedOpenError(error)) return [];
    throw error;
  }
  const files: Array<[string, Buffer]> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const data = readRegularFileNoFollow(join(dir, entry.name));
    if (data) files.push([entry.name, data]);
  }
  const after = lstatOrNull(dir);
  if (!after?.isDirectory() || after.dev !== identity.dev || after.ino !== identity.ino) return [];
  return files;
}

export function readEntryData(entry: AdmZip.IZipEntry): Buffer {
  if (entry.header.size === 0) return Buffer.alloc(0);
  return entry.getData();
}

/**
 * Every path-based fs call the workspace writer makes goes through here, so a
 * test can inject a failure at any single step or give the writer a
 * case-insensitive view of the disk.
 */
export const workspaceFs = { lstatSync, realpathSync, mkdirSync, rmdirSync, rmSync, openSync, renameSync, linkSync, unlinkSync };

function lstatOrNull(path: string): Stats | null {
  try {
    return workspaceFs.lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface PlannedWrite {
  target: string;
  data: Buffer;
  existing: boolean;
  /** A replaced file's permission bits minus setuid/setgid/sticky; unset for a new file, which gets 0o666 & ~umask like writeFileSync. */
  mode?: number;
}

export interface WorkspacePlan {
  root: string;
  rootExists: boolean;
  /** Directories to create, parents before children. */
  dirs: string[];
  writes: PlannedWrite[];
}

/**
 * Validate every workspace write before any of them happens — no filesystem
 * changes. ensureAgentWorkspaceDir adopts whatever directory already exists,
 * and every agent has a shell in a sibling of it under the same workspaces
 * root, so an import can meet a planted `<alias>/memory -> ~/.ssh`. Every path
 * component under the root must be a real directory or absent, and every
 * target a regular file or absent; a symlink anywhere refuses the whole import.
 */
export function planWorkspaceWrites(root: string, files: [relativePath: string, data: Buffer][]): WorkspacePlan {
  const rootStat = lstatOrNull(root);
  if (rootStat?.isSymbolicLink()) throw new Error("workspace directory is a symbolic link");
  if (rootStat && !rootStat.isDirectory()) throw new Error("workspace path exists and is not a directory");

  const dirs = new Set<string>();
  const targets = new Set<string>();
  const writes: PlannedWrite[] = [];
  for (const [relativePath, data] of files) {
    const target = resolve(root, relativePath);
    const rel = relative(root, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path escapes the workspace: ${relativePath}`);
    if (targets.has(target)) throw new Error(`duplicate target: ${relativePath}`);
    targets.add(target);

    let dir = root;
    for (const part of rel.split(sep).slice(0, -1)) {
      dir = join(dir, part);
      const st = lstatOrNull(dir);
      if (!st) dirs.add(dir);
      else if (st.isSymbolicLink()) throw new Error(`path escapes the workspace through a symbolic link: ${relativePath}`);
      else if (!st.isDirectory()) throw new Error(`${relative(root, dir)} exists and is not a directory`);
    }
    const st = lstatOrNull(target);
    if (st?.isSymbolicLink()) throw new Error(`${relativePath} is a symbolic link`);
    if (st && !st.isFile()) throw new Error(`${relativePath} exists and is not a regular file`);
    writes.push({ target, data, existing: st !== null, mode: st ? st.mode & 0o777 : undefined });
  }
  return { root, rootExists: rootStat !== null, dirs: [...dirs], writes };
}

/** A not-yet-existing sibling of `target`. Neither suffix ends in `.md`, so a leftover is never exported. */
function sideName(target: string, kind: "tmp" | "backup"): string {
  return join(dirname(target), `.${basename(target)}.import-${kind}-${randomBytes(6).toString("hex")}`);
}

/** Write `data` to a fresh temp sibling of `target` (O_EXCL|O_NOFOLLOW) and return its path. */
const CREATE_EXCLUSIVE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;

/** Filesystems without hard links (vfat, some FUSE/SMB mounts) refuse link() with one of these. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Write `data` to a fresh temp sibling of `target` (O_EXCL|O_NOFOLLOW) and
 * return its path. Created 0o666 so the umask applies, as with writeFileSync;
 * `mode`, when given, is a replaced file's bits and is set exactly.
 */
function writeTemp(target: string, data: Buffer, mode: number | undefined): string {
  const temp = sideName(target, "tmp");
  const fd = workspaceFs.openSync(temp, CREATE_EXCLUSIVE, 0o666);
  try {
    if (mode !== undefined) fchmodSync(fd, mode);
    writeFileSync(fd, data);
  } catch (error) {
    closeSync(fd);
    workspaceFs.unlinkSync(temp);
    throw error;
  }
  closeSync(fd);
  return temp;
}

type WorkspaceChange = { kind: "dir"; path: string } | { kind: "created"; path: string } | { kind: "replaced"; path: string; backup: string };

/** A change rollback could not undo. `backup`, when set, is where the original still is. Paths are workspace-relative. */
export interface RollbackFailure {
  path: string;
  backup?: string;
  error: string;
}

export class WorkspaceWriteError extends Error {
  constructor(
    readonly cause: Error,
    readonly rollbackFailures: RollbackFailure[],
  ) {
    super(cause.message);
  }
}

export interface AppliedWorkspace {
  /** Keep the writes: delete the backups. */
  commit(): void;
  /** Undo the writes, newest first. Returns what could not be undone; those backups stay on disk. */
  rollback(): RollbackFailure[];
}

/**
 * Carry out a validated plan without ever truncating a file in place, so that
 * a crash at any point leaves each original either at its own path or at an
 * on-disk backup beside it:
 *
 *  - the new bytes go to a temp sibling first (O_EXCL|O_NOFOLLOW);
 *  - an existing file is renamed aside to a unique backup, then the temp is
 *    renamed over the target. A rename replaces the directory entry, so a
 *    planted hard link to a file outside the workspace is never written
 *    through, and the archive's permission bits never apply;
 *  - a new file is published with link(temp, target), which fails instead of
 *    clobbering something that appeared since the plan; where the filesystem
 *    has no hard links, it is created directly with O_EXCL instead.
 *
 * Each change is recorded only once it has happened. On failure the changes
 * are undone newest-first and a WorkspaceWriteError says what, if anything,
 * could not be. On success the caller decides: commit() deletes the backups,
 * rollback() undoes everything (e.g. when createAgent then fails). A crash
 * can leave `.<name>.import-tmp-*` / `.import-backup-*` siblings behind.
 *
 * Accepted TOCTOU: between planWorkspaceWrites' lstat walk (and the realpath
 * check below) and the open/rename calls, a parent directory could be swapped
 * for a symlink — O_NOFOLLOW covers only the last component, and Node has no
 * openat() to pin the parent. Racing it needs a same-user shell, which can
 * already write anywhere the daemon can; the window is microseconds; and the
 * only reachable names are `*.md` at most two levels deep.
 */
export function applyWorkspacePlan(plan: WorkspacePlan): AppliedWorkspace {
  const changes: WorkspaceChange[] = [];
  const rel = (path: string) => relative(plan.root, path) || ".";

  const rollback = (): RollbackFailure[] => {
    const failures: RollbackFailure[] = [];
    for (const change of changes.splice(0).reverse()) {
      try {
        if (change.kind === "replaced") workspaceFs.renameSync(change.backup, change.path);
        else if (change.kind === "created") workspaceFs.unlinkSync(change.path);
        else workspaceFs.rmdirSync(change.path);
      } catch (error) {
        const failure: RollbackFailure = { path: rel(change.path), error: (error as Error).message };
        if (change.kind === "replaced") failure.backup = rel(change.backup);
        log.error(
          `Import rollback: could not undo ${change.kind} ${failure.path}: ${failure.error}${failure.backup ? `; original kept at ${failure.backup}` : ""}`,
        );
        failures.push(failure);
      }
    }
    return failures;
  };

  try {
    if (!plan.rootExists) {
      workspaceFs.mkdirSync(dirname(plan.root), { recursive: true });
      workspaceFs.mkdirSync(plan.root);
      changes.push({ kind: "dir", path: plan.root });
    }
    for (const dir of plan.dirs) {
      workspaceFs.mkdirSync(dir); // not recursive: EEXIST if something appeared since the plan
      changes.push({ kind: "dir", path: dir });
    }
    const realRoot = workspaceFs.realpathSync(plan.root);
    for (const { target, data, existing, mode } of plan.writes) {
      const realParent = workspaceFs.realpathSync(dirname(target));
      if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
        throw new Error(`path escapes the workspace through a symbolic link: ${rel(target)}`);
      }
      const temp = writeTemp(target, data, mode);
      try {
        if (existing) {
          const backup = sideName(target, "backup");
          workspaceFs.renameSync(target, backup);
          changes.push({ kind: "replaced", path: target, backup });
          workspaceFs.renameSync(temp, target);
        } else {
          try {
            workspaceFs.linkSync(temp, target);
            changes.push({ kind: "created", path: target });
          } catch (error) {
            if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
            // No hard links here: create the target itself, still exclusively, so
            // nothing that appeared since the plan is clobbered. There is no
            // original to lose; only the atomic publish is given up.
            const fd = workspaceFs.openSync(target, CREATE_EXCLUSIVE, 0o666);
            changes.push({ kind: "created", path: target });
            try {
              writeFileSync(fd, data);
            } finally {
              closeSync(fd);
            }
          }
        }
      } finally {
        // Gone already when it was renamed into place.
        try {
          workspaceFs.unlinkSync(temp);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`Import: could not remove ${rel(temp)}: ${(error as Error).message}`);
        }
      }
    }
  } catch (error) {
    throw new WorkspaceWriteError(error as Error, rollback());
  }

  return {
    commit() {
      for (const change of changes.splice(0)) {
        if (change.kind !== "replaced") continue;
        try {
          workspaceFs.unlinkSync(change.backup);
        } catch (error) {
          log.warn(`Import: could not remove backup ${rel(change.backup)}: ${(error as Error).message}`);
        }
      }
    },
    rollback,
  };
}

/** The 500 body for a failed workspace write: "nothing was changed" only when that is true. */
function workspaceFailureBody(error: WorkspaceWriteError): { error: string; rollbackFailures?: RollbackFailure[] } {
  if (error.rollbackFailures.length === 0) {
    return { error: `Could not write workspace files (${error.cause.message}); nothing was changed` };
  }
  const where = error.rollbackFailures.map((f) => (f.backup ? `${f.path} (original kept at ${f.backup})` : `${f.path} (${f.error})`)).join("; ");
  return {
    error: `Could not write workspace files (${error.cause.message}), and the rollback was incomplete: ${where}`,
    rollbackFailures: error.rollbackFailures,
  };
}

// ── Export: GET /api/agents/:alias/export ──────────────────────────
agentExportImportRouter.get("/:alias/export", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const agent = getAgent(alias);

  if (!agent) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  const dataDir = getAgentDataDir(alias);
  const workspacePath = getAgentWorkspacePath(alias);

  // Built in memory: an export is agent.json plus a few small JSON and
  // markdown files, and import caps an archive at 50MB anyway.
  const zip = new AdmZip();
  // Every workspace file is opened O_NOFOLLOW and checked to be a regular file
  // on the open fd, so one swapped for a symlink after the listing isn't followed.
  const addFile = (path: string, name: string) => {
    const data = readRegularFileNoFollow(path);
    if (data) zip.addFile(name, data);
  };

  try {
    // Always include agent.json — without the caller binding, which names a
    // caller enrolled on this host and is operator-only (import drops it too).
    zip.addFile("agent.json", Buffer.from(JSON.stringify(stripCallerBinding(agent), null, 2)));

    // Include cron-jobs.json and triggers.json if they exist and have content
    for (const name of ["cron-jobs.json", "triggers.json"]) {
      const path = join(dataDir, name);
      if (!existsSync(path)) continue;
      let items: unknown;
      try {
        items = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue; // Skip if invalid JSON
      }
      if (Array.isArray(items) && items.length > 0) zip.addFile(name, readFileSync(path));
    }

    // Include workspace .md files, and workspace/memory/*.md
    if (existsSync(workspacePath)) {
      for (const entry of readdirSync(workspacePath, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".md")) addFile(join(workspacePath, entry.name), `workspace/${entry.name}`);
      }

      for (const [name, data] of readMemoryMarkdown(join(workspacePath, "memory"))) zip.addFile(`workspace/memory/${name}`, data);
    }

    const body = zip.toBuffer();
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${alias}-export.zip"`);
    res.send(body);
  } catch (error) {
    log.error(`Export archive error for ${alias}: ${zipErrorLabel(error)}`);
    res.status(500).json({ error: "Failed to create export archive" });
  }
});

// ── Import: POST /api/agents/import ──────────────────────────────
agentExportImportRouter.post(
  "/import",
  withUploadErrors(upload.single("file"), { tooLarge: "Zip too large; the limit is 50MB" }),
  async (req: Request, res: Response): Promise<void> => {
    if (!req.file) {
      res.status(400).json({ error: "No file uploaded. Please upload a .zip file." });
      return;
    }

    // adm-zip parses the central directory lazily, so getEntries() throws on
    // a malformed archive too. Since 0.6.1 it also refuses duplicate names
    // (GHSA-p634-w6r4-rjp2); the check below is kept as a second guard.
    let entries: AdmZip.IZipEntry[];
    try {
      entries = new AdmZip(req.file.buffer).getEntries();
    } catch (error) {
      // Matched on adm-zip's fixed prefix only; the name after it can be stale (zipErrorLabel).
      const duplicate = (error as Error)?.message?.startsWith("ADM-ZIP: Duplicate entry name");
      res.status(400).json({ error: duplicate ? DUPLICATE_ENTRY_ERROR : "Invalid zip file" });
      return;
    }

    // ── Zip bomb protection ────────────────────────────────────────
    const MAX_DECOMPRESSED_SIZE = 100 * 1024 * 1024; // 100MB
    const MAX_COMPRESSION_RATIO = 100; // 100:1
    const MAX_ENTRY_COUNT = 1000;

    const fileEntries = entries.filter((e: AdmZip.IZipEntry) => !e.isDirectory);

    if (fileEntries.length > MAX_ENTRY_COUNT) {
      res.status(400).json({ error: `Zip contains too many entries (${fileEntries.length}, max ${MAX_ENTRY_COUNT})` });
      return;
    }

    let totalDecompressedSize = 0;
    for (const entry of fileEntries) {
      const uncompressedSize = entry.header.size;
      const compressedSize = entry.header.compressedSize;
      totalDecompressedSize += uncompressedSize;

      if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO) {
        log.warn(`Import rejected — suspicious compression ratio for ${entry.entryName}: ${uncompressedSize}/${compressedSize}`);
        res.status(400).json({ error: "Zip file rejected: suspicious compression ratio detected" });
        return;
      }
    }

    if (totalDecompressedSize > MAX_DECOMPRESSED_SIZE) {
      log.warn(`Import rejected — total decompressed size ${totalDecompressedSize} exceeds limit ${MAX_DECOMPRESSED_SIZE}`);
      res.status(400).json({ error: `Zip decompressed size exceeds the ${MAX_DECOMPRESSED_SIZE / (1024 * 1024)}MB limit` });
      return;
    }

    const entryNames = fileEntries.map((e: AdmZip.IZipEntry) => e.entryName);

    // getEntry() resolves a duplicate name to a different entry than iteration
    // does (GHSA-p634-w6r4-rjp2), so one archive could carry two agent.json.
    const duplicate = entryNames.find((name, i) => entryNames.indexOf(name) !== i);
    if (duplicate) {
      res.status(400).json({ error: DUPLICATE_ENTRY_ERROR });
      return;
    }

    for (const entry of entries) {
      const reason = rejectEntryReason(entry);
      if (reason) {
        log.warn(`Import rejected — ${entry.entryName}: ${reason}`);
        res.status(400).json({ error: `Zip entry ${entry.entryName} rejected: ${reason}` });
        return;
      }
    }

    // 1. Must contain agent.json at root
    if (!entryNames.includes("agent.json")) {
      res.status(400).json({ error: "Zip must contain agent.json at the root level" });
      return;
    }

    // 2. Check all entries are in the whitelist
    const disallowed = entryNames.filter((name: string) => !isAllowedEntry(name));
    if (disallowed.length > 0) {
      log.warn(`Import rejected — unexpected files in zip: ${disallowed.join(", ")}`);
      res.status(400).json({
        error: `Zip contains files outside the allowed whitelist: ${disallowed.join(", ")}`,
      });
      return;
    }

    // 3. Read every entry before anything is written, so a corrupt archive
    // can't leave a half-imported agent behind.
    const contents = new Map<string, Buffer>();
    for (const entry of fileEntries) {
      try {
        contents.set(entry.entryName, readEntryData(entry));
      } catch (error) {
        log.warn(`Import rejected — could not read ${entry.entryName}: ${zipErrorLabel(error)}`);
        res.status(400).json({ error: `Could not read ${entry.entryName} from zip` });
        return;
      }
    }

    // 4. Parse and validate agent.json
    let agentConfig: AgentConfig;
    try {
      agentConfig = JSON.parse(contents.get("agent.json")!.toString("utf8")) as AgentConfig;
    } catch {
      res.status(400).json({ error: "agent.json is not valid JSON" });
      return;
    }

    if (!agentConfig.name || !agentConfig.alias || !agentConfig.description) {
      res.status(400).json({ error: "agent.json must contain name, alias, and description fields" });
      return;
    }

    // 5. Validate alias format
    if (!isValidAlias(agentConfig.alias)) {
      res.status(400).json({
        error: "Alias must be 2-64 characters: lowercase letters, numbers, hyphens, underscores. Must start with a letter or number.",
      });
      return;
    }

    const alias = agentConfig.alias;

    // 6. Cron schedules run in the agent's time zone; an unknown one would
    // only surface when scheduling, after the agent had been created.
    if (agentConfig.userTimezone !== undefined && agentConfig.userTimezone !== null && !isValidTimezone(agentConfig.userTimezone)) {
      res.status(400).json({ error: "Import refused: agent.json userTimezone is not a valid IANA time zone" });
      return;
    }

    // 7. Parse and validate cron-jobs.json / triggers.json in full before
    // anything is written. A malformed file refuses the whole import rather
    // than being stored for the scheduler or dispatcher to trip over later.
    let cronText: string | undefined;
    let triggersText: string | undefined;
    {
      const problems: string[] = [];
      const parse = (name: string): unknown => {
        const bytes = contents.get(name);
        if (!bytes) return undefined;
        if (bytes.length > MAX_AUTOMATION_FILE_BYTES) {
          problems.push(`${name} is ${bytes.length} bytes; the limit is ${MAX_AUTOMATION_FILE_BYTES}`);
          return undefined;
        }
        try {
          return JSON.parse(bytes.toString("utf8"));
        } catch {
          problems.push(`${name} is not valid JSON`);
          return undefined;
        }
      };
      const cronData = parse("cron-jobs.json");
      const triggersData = parse("triggers.json");
      if (cronData !== undefined) problems.push(...validateImportedCronJobs(cronData, cronTimezone(agentConfig)));
      if (triggersData !== undefined) problems.push(...validateImportedTriggers(triggersData));
      if (problems.length > 0) {
        log.warn(`Import rejected — ${alias}: ${problems.length} automation problem(s): ${problems.slice(0, 5).join("; ")}`);
        res.status(400).json({ error: `Import refused: ${problems.slice(0, 5).join("; ")}`, problems: problems.slice(0, 50) });
        return;
      }
      // Job and trigger ids are only unique within one agent, and the
      // scheduler and dispatcher run them per agent: every imported entry
      // gets a new id, so a clone never shares one with its source.
      const importedJobs: CronJob[] | undefined = Array.isArray(cronData) ? cronData.map((job) => normalizeImportedCronJob(job, randomUUID())) : undefined;
      const importedTriggers: Trigger[] | undefined = Array.isArray(triggersData)
        ? triggersData.map((trigger) => normalizeImportedTrigger(trigger, randomUUID()))
        : undefined;
      // The only awaits in the handler, so they come before the existence
      // check and the lock below: from there to the response nothing yields.
      if (importedJobs) await dropUnsupportedActionEfforts(alias, "cron-jobs.json", importedJobs);
      if (importedTriggers) await dropUnsupportedActionEfforts(alias, "triggers.json", importedTriggers);
      try {
        if (importedJobs) cronText = serializeAutomationFile(importedJobs, "");
        if (importedTriggers) triggersText = serializeAutomationFile(importedTriggers, "");
      } catch (error) {
        res.status(400).json({ error: `Import refused: automation ${(error as Error).message}` });
        return;
      }
    }

    // 8. One import per alias at a time, held from the existence check until
    // the agent exists in full or has been rolled back, so two concurrent
    // imports of one alias can never both pass the check.
    if (importsInProgress.has(alias)) {
      res.status(409).json({ error: `An import of "${alias}" is already in progress` });
      return;
    }
    importsInProgress.add(alias);
    try {
      importAgentLocked(res, alias, agentConfig, contents, cronText, triggersText);
    } finally {
      importsInProgress.delete(alias);
    }
  },
);

/** Aliases with an import between its existence check and its response. */
const importsInProgress = new Set<string>();

/** The three files an import writes into the agent's data dir. */
const AGENT_DATA_FILES = ["agent.json", "cron-jobs.json", "triggers.json"] as const;
const NO_FOLLOW_WRITE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW;

/** Write `data` to `path`, refusing (ELOOP) rather than following a symlink there. */
function writeNoFollow(path: string, data: string | Buffer): void {
  const fd = openSync(path, NO_FOLLOW_WRITE, 0o666);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** The bytes at `path`, null if absent, read without following a symlink. */
function readNoFollow(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Everything from the existence check to the response. Synchronous on
 * purpose: the caller holds the per-alias lock around it.
 */
function importAgentLocked(
  res: Response,
  alias: string,
  agentConfig: AgentConfig,
  contents: Map<string, Buffer>,
  cronText: string | undefined,
  triggersText: string | undefined,
): void {
  if (agentExists(alias)) {
    res.status(409).json({ error: `An agent with alias "${alias}" already exists` });
    return;
  }

  // A data dir left behind without agent.json is adopted, as before, but
  // only if each file the import writes there is a regular file or absent.
  const dataDir = getAgentDataDir(alias);
  const agentDirExisted = existsSync(dataDir);
  const priorData = new Map<string, Buffer | null>();
  if (agentDirExisted) {
    try {
      for (const name of AGENT_DATA_FILES) {
        const path = join(dataDir, name);
        const st = lstatOrNull(path);
        if (st && !st.isFile()) throw new Error(`${name} in the existing agent data directory is not a regular file`);
        priorData.set(path, readNoFollow(path));
      }
    } catch (error) {
      log.warn(`Import rejected — ${alias}: ${(error as Error).message}`);
      res.status(400).json({ error: `Import refused: ${(error as Error).message}` });
      return;
    }
  }

  // ── Write workspace files ─────────────────────────────────
  // All or nothing: every target is validated before the first write, and a
  // write that still fails — or anything after it — is rolled back. Backups
  // are only deleted once the agent exists in full.
  const workspaceFiles = [...contents]
    .filter(([name]) => name.startsWith("workspace/"))
    .map(([name, data]): [string, Buffer] => [name.slice("workspace/".length), data]);

  let plan: WorkspacePlan;
  try {
    plan = planWorkspaceWrites(getAgentWorkspacePath(alias), workspaceFiles);
  } catch (error) {
    log.warn(`Import rejected — ${alias}: ${(error as Error).message}`);
    res.status(400).json({ error: `Import refused: ${(error as Error).message}` });
    return;
  }
  let applied: AppliedWorkspace;
  try {
    applied = applyWorkspacePlan(plan);
  } catch (error) {
    const failure = error instanceof WorkspaceWriteError ? error : new WorkspaceWriteError(error as Error, []);
    log.error(`Import failed — ${alias}: ${failure.message}`);
    res.status(500).json(workspaceFailureBody(failure));
    return;
  }

  // ── Write agent data ──────────────────────────────────────
  // The caller binding is operator-only: an imported agent always arrives
  // unbound and is assigned a caller on its Overview page.
  agentConfig = stripCallerBinding(agentConfig);

  // Set createdAt to now
  agentConfig.createdAt = Date.now();

  // From here to the response, all or nothing: the agent's config, its cron
  // jobs and triggers, its default jobs and their scheduling either all
  // happen or are all undone, along with the workspace writes above.
  let workspacePath: string;
  try {
    createAgent(agentConfig);
    // An import never inherits a grant left by an agent it replaces.
    removeCallerGrants(alias);
    if (cronText !== undefined) writeNoFollow(join(dataDir, "cron-jobs.json"), cronText);
    if (triggersText !== undefined) writeNoFollow(join(dataDir, "triggers.json"), triggersText);
    workspacePath = ensureAgentWorkspaceDir(alias);

    // Ensure default cron jobs exist (heartbeat, consolidation)
    ensureDefaultCronJobs(alias);

    // Schedule active cron jobs (both imported and defaults), unless the
    // archive arrives disabled.
    if (agentConfig.enabled !== false) {
      for (const job of listCronJobs(alias)) {
        if (job.status === "active" && !scheduleJob(alias, job)) {
          throw new Error(`could not schedule cron job "${job.name}"`);
        }
      }
    }
  } catch (error) {
    cancelAllJobsForAgent(alias);
    // Workspace first: a failure removing the agent dir must not skip it.
    let failures: RollbackFailure[];
    try {
      failures = applied.rollback();
    } catch (rollbackError) {
      failures = [{ path: ".", error: (rollbackError as Error).message }];
    }
    rollbackAgentData(alias, dataDir, agentDirExisted, priorData);
    const failure = new WorkspaceWriteError(error as Error, failures);
    log.error(`Import failed creating ${alias}: ${failure.message}`);
    res.status(500).json(workspaceFailureBody(failure));
    return;
  }
  applied.commit();

  log.info(`Imported agent "${alias}" successfully`);

  res.status(201).json({
    agent: {
      ...agentConfig,
      workspacePath,
    },
  });
}

/**
 * Undo the import's writes to the agent data dir, by exact name and without
 * following symlinks. A dir the import created loses the files it wrote and
 * is then removed with rmdir (never recursively); anything unexpected in it is
 * left and logged. A dir that already existed gets each file put back as it
 * was, or removed if it was absent.
 */
function rollbackAgentData(alias: string, dataDir: string, existed: boolean, prior: Map<string, Buffer | null>): void {
  for (const name of AGENT_DATA_FILES) {
    const path = join(dataDir, name);
    try {
      const before = prior.get(path);
      if (existed && before) writeNoFollow(path, before);
      else workspaceFs.unlinkSync(path); // unlink never follows a symlink
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        log.error(`Import rollback for ${alias}: could not restore ${name}: ${(error as Error).message}`);
      }
    }
  }
  if (existed) return;
  try {
    workspaceFs.rmdirSync(dataDir);
  } catch (error) {
    log.error(`Import rollback for ${alias}: could not remove the agent data dir: ${(error as Error).message}`);
  }
}
