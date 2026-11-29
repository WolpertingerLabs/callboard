import { readFileSync, readdirSync, statSync, unlinkSync, existsSync, mkdirSync, type BigIntStats } from "fs";
import { join } from "path";
import { randomUUID } from "node:crypto";
import type { Chat } from "shared/types/index.js";
import { DATA_DIR } from "../utils/paths.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { createLogger } from "../utils/logger.js";
import { isMtimeSettled } from "../utils/mtime-freshness.js";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
// A cycle (session-caller reads records through chatFileService), used only at call time.
import { CALLER_STAMP_KEY, creationIdentityFields, isCallerStamped } from "./session-caller.js";

const log = createLogger("chat-file");

/** Parsed metadata when it is a JSON object, else null. */
function metadataObject(metadata: string | null | undefined): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(metadata || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A new record's metadata with its drawlatch identity stamped
 * (session-caller.ts `creationIdentityFields`): every record written from now
 * on says, when it is created, whether it is an agent chat, a pinned chat or
 * an operator chat, so its identity never depends on its lineage later.
 * Malformed metadata is written as given.
 */
function withCreationIdentity(metadata: string | undefined, id: string): string {
  const meta = metadataObject(metadata);
  if (!meta) return metadata || "{}";
  const fields = creationIdentityFields(meta, id);
  // Stamp first, so the record's own fields keep their order.
  return Object.keys(fields).length > 0 ? JSON.stringify({ ...fields, ...meta }) : metadata || "{}";
}

/**
 * When a write replaces a stamped record's whole metadata with a blob that
 * lacks the stamp, carry the stamp (and the pin it vouches for) over, so a
 * stamped chat can't silently turn legacy.
 */
function keepIdentityStamp(previous: string | null | undefined, next: string | undefined): string | undefined {
  if (next === undefined) return next;
  const prev = metadataObject(previous);
  if (!prev || !isCallerStamped(prev)) return next;
  const meta = metadataObject(next);
  if (!meta || CALLER_STAMP_KEY in meta) return next;
  return JSON.stringify({
    [CALLER_STAMP_KEY]: true,
    ...(!("proxyCaller" in meta) && typeof prev.proxyCaller === "string" && { proxyCaller: prev.proxyCaller }),
    ...meta,
  });
}

export type { Chat };

/** The `Chat` fields {@link ChatFileService.setRunState} writes. */
export type RunStateField = "runStartedAt" | "interruptedByRestartAt" | "restartAutoContinues" | "runProcess";

const chatsDir = join(DATA_DIR, "chats");

// Ensure chats directory exists
if (!existsSync(chatsDir)) {
  mkdirSync(chatsDir, { recursive: true });
}

/**
 * Parsed records, keyed by filename, with the stat they were parsed at.
 *
 * {@link ChatFileService.getAllChats} is called on the chat-list path and on
 * ~9 others, and it used to read and `JSON.parse` every record on every call —
 * 8,167 files, ~41 ms, per request. The records are almost entirely unchanged
 * between calls, so this keeps them and re-reads only what `stat` says moved.
 *
 * The cost is resident memory: this holds every record for the life of the
 * process, where the old code allocated the same objects per call and dropped
 * them. It is the same data either way — ~5 MB of JSON across 8k records on the
 * profiled dir — so this trades GC churn for a flat footprint that grows only
 * with the number of chats, not with request rate.
 *
 * Freshness is the `(mtimeNs, size)` rule `chats-snapshot.ts` states in full,
 * including why an entry inside its own mtime tick is not cacheable — see
 * {@link isMtimeSettled}. Nanoseconds rather than `mtimeMs`, because on a
 * whole-second filesystem a millisecond field cannot distinguish two writes the
 * clock never separated, and these records are the equal-length-rewrite shape
 * that makes `size` no help either.
 */
const recordCache = new Map<string, { mtimeNs: bigint; size: bigint; chat: Chat }>();

/**
 * The last scan's records, sorted newest-first, or null when the next scan must
 * re-sort. Kept because the sort is not the cheap half: the comparator it
 * replaced built two `Date` objects per comparison, ~220k of them across 8k
 * records, for 45–49 ms on top of the read. See {@link sortByUpdatedAt}.
 *
 * Only reused when a scan re-read nothing and the file set was unchanged, so it
 * can never outlive the records it was built from.
 */
let sortedCache: Chat[] | null = null;

/**
 * Sort records by `updated_at`, newest first.
 *
 * The timestamp is parsed once per record rather than once per comparison.
 * `Array.prototype.sort` does ~n·log n comparisons — 110k across 8k records —
 * and the old `new Date(b.updated_at).getTime() - new Date(a.updated_at)…`
 * built two `Date` objects in each of them. Precomputing the key is the same
 * ordering for 49 ms less; it was checked against the old comparator over a
 * real 8,167-record directory and the two agree exactly.
 *
 * A malformed timestamp keys as 0 and sorts last. The old comparator returned
 * `NaN` for it, which makes the comparison inconsistent and the resulting
 * order unspecified — so this is a previously-undefined case being pinned
 * down, not a defined one being changed.
 */
function sortByUpdatedAt(chats: Chat[]): Chat[] {
  const keys = new Map<Chat, number>();
  for (const chat of chats) keys.set(chat, Date.parse(chat.updated_at) || 0);
  return chats.sort((a, b) => keys.get(b)! - keys.get(a)!);
}

/**
 * Forget one record, and the sorted view built over it.
 *
 * Called by this service's own writers, and belt-and-braces alongside the
 * mtime-tick rule rather than a substitute for it: the tick rule is what makes
 * a write by *anyone* visible (another process, a hand edit), and it covers
 * these writes too. This makes ours exact without depending on any reasoning
 * about clock granularity, which is the part most likely to be wrong on a
 * filesystem nobody tested on.
 */
function invalidateRecord(sessionId: string): void {
  recordCache.delete(`${sessionId}.json`);
  sortedCache = null;
}

/**
 * The record in `file`, from {@link recordCache} when its `(mtimeNs, size)`
 * still match `stats`, otherwise read from disk — and remembered only once its
 * mtime tick has closed (see {@link isMtimeSettled}). `read` reports a disk
 * read, which invalidates the memoised order: the record that moved may have
 * moved in `updated_at`. `chat` is null when the file is unreadable or corrupt;
 * that is not cached either way, so a transient failure is retried next call.
 *
 * Returns the cached object itself — callers that hand it out must copy.
 */
function loadRecord(file: string, stats: BigIntStats): { chat: Chat | null; read: boolean } {
  const cached = recordCache.get(file);
  if (cached && cached.mtimeNs === stats.mtimeNs && cached.size === stats.size) return { chat: cached.chat, read: false };

  // Computed before the read so a slow read cannot talk us into trusting a
  // timestamp that was fresh when we opened it.
  const cacheable = isMtimeSettled(stats.mtimeNs);
  sortedCache = null;
  try {
    const chat: Chat = JSON.parse(readFileSync(join(chatsDir, file), "utf8"));
    // A record still inside its tick is returned but not remembered, so the
    // next call re-reads it rather than latching a value a same-tick rewrite
    // could have superseded.
    if (cacheable) recordCache.set(file, { mtimeNs: stats.mtimeNs, size: stats.size, chat });
    else recordCache.delete(file);
    return { chat, read: true };
  } catch (error) {
    log.error(`Error reading chat file ${file}: ${error}`);
    recordCache.delete(file);
    return { chat: null, read: true };
  }
}

/** A chat record exists (or may exist) but could not be read or parsed. */
export class ChatRecordUnreadableError extends Error {
  constructor(
    readonly chatId: string,
    readonly detail: string,
  ) {
    super(`The record of chat ${chatId} could not be read (${detail})`);
    this.name = "ChatRecordUnreadableError";
  }
}

class ChatFileService {
  /**
   * Every record (unordered), and whether the listing is complete: `complete`
   * is false when the directory could not be listed or any record in it could
   * not be read or parsed. For a caller that must not act on a partial view —
   * deciding a session log is no other chat's before removing it. `except`
   * names a record file (`<session_id>.json`) to leave out of both answers.
   */
  getAllChatsChecked(except?: string): { chats: Chat[]; complete: boolean } {
    let files: string[];
    try {
      files = readdirSync(chatsDir).filter((file) => file.endsWith(".json") && file !== except);
    } catch (error) {
      log.error(`Error listing chat records: ${error}`);
      return { chats: [], complete: false };
    }
    const chats: Chat[] = [];
    let complete = true;
    for (const file of files) {
      let stats;
      try {
        stats = statSync(join(chatsDir, file), { bigint: true });
      } catch {
        continue; // deleted since the readdir: nothing left to claim anything
      }
      const { chat } = loadRecord(file, stats);
      if (chat) chats.push({ ...chat });
      else complete = false;
    }
    return { chats, complete };
  }

  /**
   * Every record, newest first, optionally paginated.
   *
   * Revalidates against the directory on each call — one `readdir` plus one
   * `stat` per file, ~22 ms against the ~91 ms a full re-read and re-sort cost
   * — so a record changed by anything at all, including something outside this
   * process, is picked up.
   *
   * The scan assembles the result itself and consults {@link recordCache} only
   * to avoid a read. That distinction is load-bearing: a record inside its own
   * mtime tick is deliberately not cached, and deriving the result from the
   * cache instead would drop every just-written chat out of the sidebar for as
   * long as its tick stayed open.
   *
   * Returned records are shallow copies. `Chat` is flat, so that is total
   * isolation, and it means a caller that mutates what it gets back — several
   * do — cannot corrupt what the next caller reads.
   */
  getAllChats(limit?: number, offset?: number): Chat[] {
    try {
      const files = readdirSync(chatsDir).filter((file) => file.endsWith(".json"));
      const records: Chat[] = [];
      const present = new Set<string>();
      // Any read at all invalidates the memoised order: the record that moved
      // may have moved in `updated_at`. Only a scan that read nothing, over an
      // unchanged file set, can reuse it.
      let reread = false;

      for (const file of files) {
        const filepath = join(chatsDir, file);
        let stats;
        try {
          stats = statSync(filepath, { bigint: true });
        } catch {
          // Deleted between the readdir and here — nothing to return for it,
          // and the entry goes with it.
          recordCache.delete(file);
          reread = true;
          continue;
        }
        present.add(file);

        const { chat, read } = loadRecord(file, stats);
        if (read) reread = true;
        if (chat) records.push(chat);
      }

      for (const file of recordCache.keys()) {
        if (!present.has(file)) {
          recordCache.delete(file);
          reread = true;
        }
      }

      // The size check is not redundant with `reread`. A record inside its own
      // mtime tick is returned but not cached, so when its file disappears
      // out-of-band — a second daemon on the same data dir, a manual `rm` —
      // neither the stat-catch nor the prune loop above sees it: it is absent
      // from `readdir` and was never in `recordCache`. Every *addition* forces
      // a read and so raises `reread`, which leaves a shrunk set as the one way
      // the assembled records can differ from the memoised order while nothing
      // was read. Without this, the deleted chat keeps being served until some
      // unrelated record happens to change.
      if (reread || !sortedCache || sortedCache.length !== records.length) sortedCache = sortByUpdatedAt(records);

      const start = offset || 0;
      const end = limit ? start + limit : undefined;
      return sortedCache.slice(start, end).map((chat) => ({ ...chat }));
    } catch (error) {
      log.error(`Error reading chats directory: ${error}`);
      return [];
    }
  }

  // Get a chat by session id — the direct filename read, and nothing else.
  //
  // Records are filed as `<session_id>.json` (see saveChat), so this is a
  // single stat + read. Use it wherever the caller's id is provably a session
  // id, because getChat's miss path is a readdir + stat of every record in
  // the directory (plus a read of any not in recordCache) — ~16 ms across 8k
  // warm records, paid per lookup.
  //
  // `chat.id` and `session_id` are NOT separate namespaces: the dominant
  // creation path is `upsertChat(sessionId, folder, sessionId)`
  // (claude.ts:2056), which makes them equal, and all 8,039 records on the
  // profiled data dir have `id === session_id === filename`. createChat's
  // randomUUID is reached only from the two chats.ts routes. So for a session
  // id the fallback scan almost always just re-derives what the direct read
  // already answered — and when there is no record it is guaranteed to find
  // nothing.
  //
  // The one shape it can still resolve, and this method deliberately will not:
  // a record whose session id changed after creation (claude.ts:2151 resumes
  // with a new session id, so upsertChat refiles it and leaves `chat.id` as
  // the *superseded* session id). Looking that superseded id up here returns
  // null where getChat would have found the record by scanning. Accepted
  // rather than guarded — see the call site in utils/chat-search.ts for the
  // reasoning and the bound on what it costs.
  //
  // Callers with an ambiguous id, or ones that genuinely want the by-`chat.id`
  // lookup, still want getChat.
  getChatBySessionId(sessionId: string): Chat | null {
    const filepath = join(chatsDir, `${sessionId}.json`);
    if (!existsSync(filepath)) return null;

    try {
      return JSON.parse(readFileSync(filepath, "utf8"));
    } catch (error) {
      log.error(`Error reading chat file for session ${sessionId}: ${error}`);
      return null;
    }
  }

  /**
   * {@link getChatBySessionId}, except that a record file which exists but
   * cannot be read or parsed throws {@link ChatRecordUnreadableError} instead
   * of reading as "no such chat". For decisions that must not treat a corrupt
   * record as absent: replacing it, or deciding with what it no longer says.
   */
  getChatBySessionIdChecked(sessionId: string): Chat | null {
    const filepath = join(chatsDir, `${sessionId}.json`);
    if (!existsSync(filepath)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filepath, "utf8"));
    } catch (error) {
      throw new ChatRecordUnreadableError(sessionId, error instanceof Error ? error.message : String(error));
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new ChatRecordUnreadableError(sessionId, "not a chat record object");
    return parsed as Chat;
  }

  /**
   * {@link getChat}, failing closed: throws {@link ChatRecordUnreadableError}
   * when the answer cannot be trusted — the record file named `id` exists but
   * cannot be read, or no record matched while some record in the directory
   * (which might have been it) could not be read, or the directory itself
   * could not be listed. `null` only when every record was read and none is it.
   */
  getChatChecked(id: string): Chat | null {
    const bySession = this.getChatBySessionIdChecked(id);
    if (bySession) return bySession;
    const { chats, complete } = this.getAllChatsChecked();
    const match = chats.find((chat) => chat.id === id);
    if (match) return match;
    if (!complete) throw new ChatRecordUnreadableError(id, "a chat record that could be this chat's could not be read");
    return null;
  }

  // Get a specific chat by ID
  getChat(id: string): Chat | null {
    // Try to find by session_id first (filename)
    const bySession = this.getChatBySessionId(id);
    if (bySession) return bySession;

    // If not found by session_id, search all files for matching chat id.
    // Stat-only for every record recordCache already holds at its current
    // (mtimeNs, size) — the same freshness rule getAllChats uses — so a miss
    // costs a readdir + stat per file rather than a read + parse per file.
    try {
      const files = readdirSync(chatsDir).filter((file) => file.endsWith(".json"));
      for (const file of files) {
        let stats;
        try {
          stats = statSync(join(chatsDir, file), { bigint: true });
        } catch (error) {
          log.error(`Error reading chat file ${file}: ${error}`);
          continue;
        }
        const { chat } = loadRecord(file, stats);
        // A copy, as getAllChats hands out: callers mutate what they get back.
        if (chat?.id === id) return { ...chat };
      }
    } catch (error) {
      log.error(`Error searching for chat: ${error}`);
    }

    return null;
  }

  // Create a new chat (requires session_id)
  //
  // `workspaceId` links the chat to the Workspace it runs in. Pass it whenever
  // the new chat inherits a folder that already belongs to one (a fork), so it
  // lands in the same set Phase 2's archive cascade acts on — see
  // plans/workspace-object.md.
  createChat(folder: string, sessionId: string, metadata: string = "{}", workspaceId?: string): Chat {
    log.debug(`createChat — folder=${folder}, sessionId=${sessionId}`);
    const id = randomUUID();
    const now = new Date().toISOString();

    const chat: Chat = {
      id,
      folder,
      session_id: sessionId,
      session_log_path: null,
      metadata: withCreationIdentity(metadata, id),
      ...(workspaceId && { workspaceId }),
      created_at: now,
      updated_at: now,
    };

    // A fresh id: nothing can claim it, but the file may already be taken.
    this.assertCreatable(id, sessionId, { freshId: true });
    this.saveChat(chat);
    return chat;
  }

  // Update an existing chat (returns false if chat not found)
  updateChat(id: string, updates: Partial<Chat>): boolean {
    log.debug(`updateChat — id=${id}`);
    const chat = this.getChat(id);
    if (!chat) {
      return false;
    }

    const oldSessionId = chat.session_id;
    const updatedChat = {
      ...chat,
      ...updates,
      ...("metadata" in updates && { metadata: keepIdentityStamp(chat.metadata, updates.metadata) }),
      updated_at: new Date().toISOString(),
    };

    // If session_id changed, the file is renamed — written under the new name
    // first, then the old one removed, as in upsertChat.
    this.saveChat(updatedChat);
    if (updates.session_id && updates.session_id !== oldSessionId) {
      this.deleteChat(oldSessionId);
    }
    return true;
  }

  /**
   * Record that a human stopped this chat's run — see `Chat.stoppedByUserAt`.
   * False when there is no record (a chat still being created, a CLI session
   * never used from the UI).
   */
  markStoppedByUser(id: string): boolean {
    return this.updateChat(id, { stoppedByUserAt: new Date().toISOString() });
  }

  /** Forget a human stop as the chat's next run starts. A no-op (no write) when none is recorded. */
  clearStoppedByUser(id: string): void {
    const chat = this.getChat(id);
    if (!chat?.stoppedByUserAt) return;
    const { stoppedByUserAt: _cleared, ...rest } = chat;
    this.saveChat({ ...rest, updated_at: new Date().toISOString() });
  }

  /**
   * Set and clear the run-state fields (`runStartedAt`, `interruptedByRestartAt`,
   * `restartAutoContinues` — see `Chat`) on a fresh read of the record.
   *
   * Never touches `updated_at`: these change at every run start and stop, and
   * moving the timestamp would reorder the sidebar and mark chats unread for
   * bookkeeping nobody sees. No write at all when nothing would change, so a
   * stop on a chat with nothing recorded costs a read. Returns the record as
   * it now stands (`id` may differ from the id passed — a session id resolves
   * too), or null when there is no record.
   *
   * `sessionIdHint` is the record's filename when the caller knows it (the
   * run marker's stop path resolved it at start): a direct read, instead of
   * `getChat`'s scan of every record for a chat whose id is not its session
   * id. A hint that no longer names this chat (refiled mid-run) falls back.
   */
  setRunState(id: string, patch: { set?: Partial<Pick<Chat, RunStateField>>; clear?: RunStateField[] }, sessionIdHint?: string): Chat | null {
    const hinted = sessionIdHint ? this.getChatBySessionId(sessionIdHint) : null;
    const chat = hinted && (hinted.id === id || hinted.session_id === id) ? hinted : this.getChat(id);
    if (!chat) return null;
    const next: Chat = { ...chat };
    let changed = false;
    for (const key of patch.clear ?? []) {
      if (key in next) {
        delete next[key];
        changed = true;
      }
    }
    for (const [key, value] of Object.entries(patch.set ?? {}) as [RunStateField, unknown][]) {
      if (value === undefined || JSON.stringify(next[key]) === JSON.stringify(value)) continue;
      (next as unknown as Record<string, unknown>)[key] = value;
      changed = true;
    }
    if (changed) this.saveChat(next);
    return next;
  }

  // Create or update a chat - useful when chat might only exist in filesystem
  //
  // CAUTION: `updates.metadata` replaces the ENTIRE metadata blob (last write
  // wins). Never pass a metadata string parsed before an await or event
  // boundary — concurrent field writes (cardId, title, lastReadAt, ...) would
  // be silently dropped. For field-level changes use updateChatMetadata,
  // which read-merge-writes atomically; only pass metadata here when it was
  // derived from a fresh synchronous read (or the record is known not to exist).
  //
  // Creates only when no record for `id` exists or might: see assertCreatable,
  // which throws otherwise. `freshId` is for an id minted just now (a new
  // chat's first session id), which no record can already hold.
  upsertChat(id: string, folder: string, sessionId: string, updates: Partial<Chat>, opts?: { freshId?: boolean }): Chat {
    log.debug(`upsertChat — id=${id}, folder=${folder}, sessionId=${sessionId}`);
    const existingChat = this.getChat(id);

    if (existingChat) {
      // Update existing.
      //
      // Workspace linkage is write-once here: an existing chat keeps whatever
      // its record already has. Re-pointing a live chat at a different
      // workspace would silently move it out of the set Phase 2's archive
      // cascade interrupts, while its session keeps running in the old
      // directory. Backfill/relink is updateChat's job, not upsert's.
      const safeUpdates = { ...updates };
      delete safeUpdates.workspaceId;
      if ("metadata" in safeUpdates) safeUpdates.metadata = keepIdentityStamp(existingChat.metadata, safeUpdates.metadata);
      const oldSessionId = existingChat.session_id;
      const updatedChat = {
        ...existingChat,
        ...safeUpdates,
        session_id: sessionId || existingChat.session_id,
        updated_at: new Date().toISOString(),
      };

      // If session_id changed, the file is renamed: written under the new
      // name first, then the old one removed, so the record is never missing
      // in between — a live session's permission read (live-permissions.ts)
      // would fail closed on a missing record.
      this.saveChat(updatedChat);
      if (sessionId && sessionId !== oldSessionId) {
        this.deleteChat(oldSessionId);
      }
      return updatedChat;
    } else {
      // Create new. Honor caller-supplied timestamps when present so a
      // view-only write (e.g. carding a filesystem-only chat) can preserve
      // the session's real updated_at instead of resurfacing it as fresh.
      const now = new Date().toISOString();
      const newChat: Chat = {
        id,
        folder,
        session_id: sessionId,
        session_log_path: null,
        metadata: withCreationIdentity(updates.metadata, id),
        // Optional workspace linkage. `folder` above is unaffected and stays
        // the truth for log paths — see plans/workspace-object.md.
        ...(updates.workspaceId && { workspaceId: updates.workspaceId }),
        created_at: updates.created_at || now,
        updated_at: updates.updated_at || now,
      };

      this.assertCreatable(id, sessionId, { freshId: opts?.freshId === true });
      this.saveChat(newChat);
      return newChat;
    }
  }

  // Write a record the caller believes does not exist yet — it has just checked
  // a snapshot of the store — without upsertChat's lookup. That lookup is
  // getChat, whose miss path lists and stats every record in the directory,
  // and a miss is exactly the expected case here, so upsertChat would pay that
  // full scan to learn what the caller already knew. Timestamps are the
  // caller's, so a view-only materialisation keeps the session's real
  // updated_at.
  //
  // "Believes", because a snapshot can be wrong: it skips a record it could
  // not parse, and a session id two records claim resolves to neither. So
  // unless `knownAbsent` — the caller's snapshot read every record and none
  // has this id — the id is looked up across every record file (the scan the
  // method otherwise exists to avoid), and a file already at the target path
  // is never overwritten. A readable record for this id (or at its target
  // path) is returned untouched with `created: false`, so the caller can tell
  // its assumption was wrong and decide again from the real record; an
  // unreadable one — or one that might be it — throws, because writing would
  // duplicate or destroy whatever it still holds.
  insertChat(
    chat: Pick<Chat, "id" | "folder" | "session_id" | "metadata" | "created_at" | "updated_at">,
    opts?: { knownAbsent?: boolean },
  ): { chat: Chat; created: boolean } {
    const byId = opts?.knownAbsent ? null : this.getChatChecked(chat.id);
    if (byId) return { chat: byId, created: false };
    const atPath = this.getChatBySessionIdChecked(chat.session_id);
    if (atPath) return { chat: atPath, created: false };
    const newChat: Chat = { ...chat, metadata: withCreationIdentity(chat.metadata, chat.id), session_log_path: null };
    this.saveChat(newChat);
    return { chat: newChat, created: true };
  }

  /**
   * Throws unless a new record for `id` may be written at `<sessionId>.json`.
   * Never a second record for an id that has one, readable or not, and never
   * a write over an existing file:
   *
   * - a record for `id` under any filename (a chat refiled under a later
   *   session id keeps its original id) → refused;
   * - an unreadable record file that might be it (its id cannot be read) →
   *   refused, conservatively ({@link getChatChecked});
   * - a file already at `<sessionId>.json` → refused.
   *
   * `freshId` skips the by-id search: an id minted just now (a random id, a
   * new chat's first session id) cannot already be held by a record, and
   * searching would let one unreadable file block every new chat. Its target
   * file is still checked.
   */
  private assertCreatable(id: string, sessionId: string, opts: { freshId: boolean }): void {
    if (!opts.freshId && this.getChatChecked(id)) throw new Error(`A chat record for "${id}" already exists; refusing to create another`);
    if (this.getChatBySessionIdChecked(sessionId)) throw new Error(`A chat record is already stored as "${sessionId}"; refusing to overwrite it`);
  }

  // Update specific metadata fields on a chat (read-merge-write).
  // normalizeLegacy opts into treating malformed/non-object legacy JSON as {}.
  // `touch: false` preserves updated_at — for view-only writes (board card
  // membership) that must not resurface a chat as unread or reorder it in
  // the sidebar.
  updateChatMetadata(id: string, fields: Record<string, unknown>, opts?: { touch?: boolean; normalizeLegacy?: boolean }): boolean {
    const chat = this.getChat(id);
    if (!chat) return false;

    try {
      const meta = opts?.normalizeLegacy ? parseChatMetadata(chat.metadata) : JSON.parse(chat.metadata || "{}");
      const merged = { ...meta, ...fields };
      chat.metadata = JSON.stringify(merged);
      if (opts?.touch !== false) chat.updated_at = new Date().toISOString();
      this.saveChat(chat);
      return true;
    } catch (error) {
      log.error(`Error updating chat metadata for ${id}: ${error}`);
      return false;
    }
  }

  /**
   * {@link updateChatMetadata} for a caller that already holds the record —
   * typically from a snapshot. Re-reads it by session id (the filename, so
   * one stat + read) and merges into that fresh copy, instead of `getChat`'s
   * by-chat-id lookup, whose miss path is a readdir + stat of every record:
   * ~10–27 ms each, which a loop over hundreds of chats turns into seconds of
   * blocked event loop. Falls back to the by-id path only when the record has
   * been refiled under a different session id since the snapshot was taken.
   */
  updateChatMetadataForRecord(record: Pick<Chat, "id" | "session_id">, fields: Record<string, unknown>, opts?: { touch?: boolean }): boolean {
    const fresh = this.getChatBySessionId(record.session_id);
    if (!fresh || fresh.id !== record.id) return this.updateChatMetadata(record.id, fields, opts);
    try {
      fresh.metadata = JSON.stringify({ ...JSON.parse(fresh.metadata || "{}"), ...fields });
      if (opts?.touch !== false) fresh.updated_at = new Date().toISOString();
      this.saveChat(fresh);
      return true;
    } catch (error) {
      log.error(`Error updating chat metadata for ${record.id}: ${error}`);
      return false;
    }
  }

  // The chat's current per-chat model override, if any — a live read of
  // metadata.model, the field the model switcher rewrites mid-chat (and the
  // session-starting tools read to default a child onto the calling chat's
  // model). Blank or unreadable metadata is simply "no override": the chat
  // is running on the provider's configured default.
  getModelOverride(id: string): string | undefined {
    const chat = this.getChat(id);
    if (!chat) return undefined;
    try {
      const meta = JSON.parse(chat.metadata || "{}");
      const model = meta?.model;
      return typeof model === "string" && model.trim() ? model.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  // Delete a chat
  deleteChat(sessionId: string): boolean {
    log.debug(`deleteChat — sessionId=${sessionId}`);
    const filepath = join(chatsDir, `${sessionId}.json`);

    if (!existsSync(filepath)) {
      return false;
    }

    try {
      unlinkSync(filepath);
      invalidateRecord(sessionId);
      return true;
    } catch (error) {
      log.error(`Error deleting chat file ${sessionId}: ${error}`);
      return false;
    }
  }

  // Save chat to file (uses session_id as filename)
  private saveChat(chat: Chat): void {
    // Identity and lineage (including inferred pointers and their provenance)
    // are durable: stored-only board/MCP consumers need them without discovery.
    // Observed lifecycle/control presentation remains transient.
    try {
      const metadata = JSON.parse(chat.metadata || "{}");
      if (metadata.provider === "codex" && metadata.nativeAgent && typeof metadata.nativeAgent === "object") {
        const native = { ...metadata.nativeAgent };
        for (const key of ["lifecycle", "evidence", "management", "controlNote"]) delete native[key];
        chat.metadata = JSON.stringify({ ...metadata, nativeAgent: native });
      }
    } catch {
      /* Preserve legacy malformed metadata unchanged. */
    }
    const filepath = join(chatsDir, `${chat.session_id}.json`);
    // tmp + rename so a crash mid-write cannot leave a truncated record (which
    // every metadata reader would then see as `{}`). No fsync: this runs on
    // every upsert, and the old in-place write was not durable across a power
    // loss either. The rename gives the file a fresh mtime, so the
    // (mtimeNs, size) record caches see it exactly as they saw in-place writes;
    // the tmp name ends in `.tmp`, so the `.json` directory scans skip it.
    atomicWriteFileSync(filepath, JSON.stringify(chat, null, 2), { fsync: false });
    invalidateRecord(chat.session_id);
  }
}

// Export singleton instance
export const chatFileService = new ChatFileService();
