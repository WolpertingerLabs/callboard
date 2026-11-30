/**
 * Disk ceilings for the stores agents and clients can fill: canvas snapshots
 * and uploaded attachments. Each is read once, from the daemon's own
 * environment, while modules load (these keys are in OPERATOR_ONLY_ENV_KEYS,
 * so a `.env` assignment, which an agent with file write could make, is
 * ignored). An unset, empty or invalid value takes the default; an invalid one
 * is logged.
 */
import { createLogger } from "./logger.js";

const log = createLogger("disk-quotas");

const MB = 1024 * 1024;

export interface DiskQuotas {
  /** Versions a canvas keeps; older ones are pruned as new ones are written. */
  canvasMaxVersions: number;
  /** Bytes one canvas's kept versions may take; the oldest are pruned to make room for a new one. */
  canvasMaxBytes: number;
  /** Bytes every canvas together may take. A write that would pass it is refused. */
  canvasTotalBytes: number;
  /** Bytes the upload store (`images/`) may take, uploads in progress included. */
  uploadsTotalBytes: number;
  /** Bytes one upload request may carry, all its files together. */
  uploadRequestBytes: number;
  /** Upload requests the daemon receives at once; more are answered 429. */
  uploadConcurrency: number;
  /** How long an upload no chat, draft or held message refers to is kept. */
  uploadOrphanGraceMs: number;
}

export const DISK_QUOTA_DEFAULTS: Readonly<DiskQuotas> = Object.freeze({
  canvasMaxVersions: 50,
  canvasMaxBytes: 256 * MB,
  canvasTotalBytes: 2048 * MB,
  uploadsTotalBytes: 10240 * MB,
  uploadRequestBytes: 100 * MB,
  uploadConcurrency: 4,
  uploadOrphanGraceMs: 7 * 24 * 60 * 60 * 1000,
});

/** The environment keys, all process environment only. Keep in step with the README and OPERATOR_ONLY_ENV_KEYS. */
export const DISK_QUOTA_ENV = {
  canvasMaxVersions: "CALLBOARD_CANVAS_MAX_VERSIONS",
  canvasMaxBytes: "CALLBOARD_CANVAS_MAX_MB",
  canvasTotalBytes: "CALLBOARD_CANVAS_TOTAL_MB",
  uploadsTotalBytes: "CALLBOARD_UPLOADS_TOTAL_MB",
  uploadOrphanGraceMs: "CALLBOARD_UPLOAD_ORPHAN_HOURS",
} as const;

function positiveInt(key: string, raw: string | undefined, fallback: number, scale: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n * scale > Number.MAX_SAFE_INTEGER) {
    log.warn(`${key}=${JSON.stringify(raw)} is not a positive whole number; using the default`);
    return fallback;
  }
  return n * scale;
}

/** The quotas `env` asks for. */
export function readDiskQuotas(env: Record<string, string | undefined> = process.env): DiskQuotas {
  const d = DISK_QUOTA_DEFAULTS;
  return {
    ...d,
    canvasMaxVersions: positiveInt(DISK_QUOTA_ENV.canvasMaxVersions, env[DISK_QUOTA_ENV.canvasMaxVersions], d.canvasMaxVersions, 1),
    canvasMaxBytes: positiveInt(DISK_QUOTA_ENV.canvasMaxBytes, env[DISK_QUOTA_ENV.canvasMaxBytes], d.canvasMaxBytes, MB),
    canvasTotalBytes: positiveInt(DISK_QUOTA_ENV.canvasTotalBytes, env[DISK_QUOTA_ENV.canvasTotalBytes], d.canvasTotalBytes, MB),
    uploadsTotalBytes: positiveInt(DISK_QUOTA_ENV.uploadsTotalBytes, env[DISK_QUOTA_ENV.uploadsTotalBytes], d.uploadsTotalBytes, MB),
    uploadOrphanGraceMs: positiveInt(DISK_QUOTA_ENV.uploadOrphanGraceMs, env[DISK_QUOTA_ENV.uploadOrphanGraceMs], d.uploadOrphanGraceMs, 60 * 60 * 1000),
  };
}

/** The live quotas. Read at module load, from the daemon's environment. */
export const diskQuotas: DiskQuotas = readDiskQuotas();

/** Tests only: override some quotas (or, with no argument, restore what the environment said). */
export function setDiskQuotasForTests(overrides?: Partial<DiskQuotas>): void {
  Object.assign(diskQuotas, overrides ?? readDiskQuotas());
}

/** `1.5 MB`, `120 KB`, `2 GB`: for quota messages. */
export function formatQuotaBytes(n: number): string {
  if (n >= 1024 * MB) return `${+(n / (1024 * MB)).toFixed(1)} GB`;
  if (n >= MB) return `${+(n / MB).toFixed(1)} MB`;
  return `${Math.ceil(n / 1024)} KB`;
}
