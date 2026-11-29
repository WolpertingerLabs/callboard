/**
 * The live reader of a session's permission policy — the getter every
 * decision in the session goes through: the engine's per-call gate (Claude
 * Code `canUseTool`, pi `tool_call`), the Codex option builders, the Callboard
 * tool guards and the permission ceiling (`permission-ceiling.ts`).
 *
 * Once a chat has a stored record, every read is of that record, on every
 * call — so a change made mid-run (allow → ask) applies to the next tool call.
 * Only a brand-new chat whose record has not been written yet — nothing could
 * have changed it — uses its creation permissions.
 *
 * Fails closed. When the record should exist but cannot be read — the file is
 * unreadable or does not parse, it is missing, its `metadata` does not parse,
 * or its `defaultPermissions` is not an object — the session decides with
 * {@link failClosedPermissions}: ask on every axis, or deny for an unattended
 * run. Never the creation-time or session-start value, which may be allow-all.
 * The error is logged once per failure (and once on recovery), and
 * {@link LivePermissionsReader.failure} says why, for the deny message the
 * chat shows.
 */
import type { Chat, DefaultPermissions } from "shared/types/index.js";
import { effectivePermissions, failClosedPermissions } from "shared/types/index.js";
import { chatFileService } from "./chat-file-service.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("live-permissions");

export interface LivePermissionsReader {
  (): DefaultPermissions | null;
  /** Why the last read failed closed, or `undefined` when it read the policy. */
  failure(): string | undefined;
}

export interface LivePermissionsContext {
  isNewChat: boolean;
  getTrackingId: () => string;
  /**
   * For a new chat: whether its record has been written yet. Until then it
   * decides with `creationPermissions`; after, with the record, under
   * `getTrackingId()` (its session id). Absent: inferred from a `new-` tracking id.
   */
  hasRecord?: () => boolean;
  /** An existing chat's id (the one the session was started with). */
  chatId?: string;
  /** A new chat's creation permissions — used only while it has no record. */
  creationPermissions?: unknown;
  /** An automated run with nobody to ask: a failed read denies instead of asking. */
  unattended: boolean;
  store?: Pick<typeof chatFileService, "getChatChecked">;
}

type Read = { ok: true; permissions: DefaultPermissions | null } | { ok: false; reason: string };

/**
 * The permissions a stored record holds, read strictly: metadata that does
 * not parse, or a `defaultPermissions` that is not an object, is a failure
 * rather than "none". Absent `defaultPermissions` is a real policy (a chat
 * created with none: ask on every axis).
 */
export function permissionsOfRecord(record: Pick<Chat, "metadata">, chatId: string): Read {
  let meta: unknown;
  try {
    meta = JSON.parse(record.metadata || "{}");
  } catch (err) {
    return { ok: false, reason: `the metadata of chat ${chatId} does not parse (${err instanceof Error ? err.message : String(err)})` };
  }
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return { ok: false, reason: `the metadata of chat ${chatId} is not an object` };
  const stored = (meta as Record<string, unknown>).defaultPermissions;
  if (stored === undefined || stored === null) return { ok: true, permissions: null };
  if (typeof stored !== "object" || Array.isArray(stored)) return { ok: false, reason: `the defaultPermissions of chat ${chatId} is not an object` };
  return { ok: true, permissions: effectivePermissions(stored) };
}

function readStored(store: NonNullable<LivePermissionsContext["store"]>, liveId: string): Read {
  let record;
  try {
    // By id for both: a new chat's record is filed under its first session id
    // and keeps that as its `id` when a later resume renames the file.
    record = store.getChatChecked(liveId);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!record) return { ok: false, reason: `the record of chat ${liveId} is missing` };
  return permissionsOfRecord(record, liveId);
}

export function livePermissionsReader(ctx: LivePermissionsContext): LivePermissionsReader {
  const store = ctx.store ?? chatFileService;
  let lastFailure: string | undefined;
  const read = (() => {
    const trackingId = ctx.getTrackingId();
    const recorded = ctx.hasRecord ? ctx.hasRecord() : !trackingId.startsWith("new-");
    const liveId = ctx.isNewChat ? (recorded ? trackingId : null) : ctx.chatId;
    if (!liveId) {
      // An existing chat always has its id; a new one without a record yet
      // has only what it was created with.
      if (!ctx.isNewChat) return fail("the session has no chat id to read its permissions by");
      lastFailure = undefined;
      return effectivePermissions(ctx.creationPermissions);
    }
    const result = readStored(store, liveId);
    if (!result.ok) return fail(result.reason);
    if (lastFailure !== undefined) log.warn(`[PERM-DIAG] Permissions of chat ${liveId} are readable again; deciding with the stored policy`);
    lastFailure = undefined;
    return result.permissions;
  }) as LivePermissionsReader;

  function fail(reason: string): DefaultPermissions {
    // Once per distinct failure, not once per tool call.
    if (reason !== lastFailure) {
      log.error(`[PERM-DIAG] Could not read this chat's permissions (${reason}); failing closed to ${ctx.unattended ? "deny" : "ask"} on every axis`);
    }
    lastFailure = reason;
    return failClosedPermissions(ctx.unattended);
  }

  read.failure = () => lastFailure;
  return read;
}

/** The note a fail-closed decision carries to the chat: why the policy is not the stored one. */
export function failClosedNote(reason: string, unattended: boolean): string {
  return (
    `This chat's stored permissions could not be read (${reason}), so every tool is ${unattended ? "denied" : "asked about"} until they can be. ` +
    "Check the chat record, or set this chat's permissions again."
  );
}
