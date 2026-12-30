import { DEFAULT_SPACE_ID } from "shared";
import { sweepDeletedDeliverables } from "./sandbox-desktop.js";
import { chatFileService } from "./chat-file-service.js";
import { buildLineageIndex, getParentChatId, walkToRootId } from "./chat-lineage.js";
import { isNativeRecord } from "./card-membership.js";
import { withdrawParentOffer } from "./pending-requests.js";
import { detachChildQuestions } from "./parent-questions.js";
import { removeCallbacksForChild } from "./session-callbacks.js";
import { sessionRegistry } from "./session-registry.js";
import { spaceOfChat } from "./space-service.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { createLogger } from "../utils/logger.js";
import { stampLegacyIdentity } from "./session-caller.js";

const log = createLogger("chat-detach");

/**
 * Split a child chat off its parentage tree so it becomes a root of its own —
 * its own sidebar row and its own card.
 *
 * Parentage is otherwise stamped only at creation (see chat-lineage.ts), so
 * this is the one place that rewrites it, and it only ever REMOVES links: it
 * cannot form a cycle any more than creation can.
 *
 * What is cleared on the detached chat:
 *   - `parentChatId` and its legacy alias `forkedFrom` — the parent pointer.
 *   - `rootChatId` — a stamp naming the old root would otherwise tie the chat
 *     straight back into that tree (walkToRootId honours a terminal stamp).
 *   - `chatRole` and `forkedAt` — both describe the relationship to the
 *     parent ("subagent", "fork", the message it branched off), which no
 *     longer exists. Clearing `forkedAt` is also what takes the inline fork
 *     marker out of the parent's thread.
 *   - `card` — card face fields (title, emoji, lifecycle) a member can carry
 *     from before it was a member, or from a write that was meant for its root
 *     (see `clearCardFieldsOn`). Nothing read them while the chat was a
 *     member, so they are stale by construction; left in place, an old title
 *     or a `closed` lifecycle would become the new card's face and could file
 *     the chat straight into the sidebar's archive. Absent means "all
 *     defaults": an open card titled after the chat.
 *
 * What is written:
 *   - `spaceId` — the space the tree lived in. A child has no stamp of its own
 *     that anything reads (the root's wins), so without it the new root would
 *     fall to the default space and vanish from the space the user was in.
 *     The default space is written as an absent key, as space-service's
 *     `stamp()` does.
 *   - `detachedFrom` — the old parent's id and when. Read only to make a
 *     repeated call a no-op rather than a 400 (a double click, a retry after a
 *     dropped response); otherwise a breadcrumb.
 *
 * Live linkage the chat had as a child is cut too, or a split-off chat would
 * still behave like one while it is running:
 *   - phone-home callbacks waiting on it (session-callbacks.ts) are removed,
 *     so its completion no longer resumes the old parent;
 *   - an open prompt offered to the old parent (`offeredToParent`) is taken
 *     back, so only the user can answer it. Prompts raised later read the
 *     parent live from metadata, which no longer has one.
 *
 * Descendants of the detached chat follow it: their stamped `rootChatId`
 * named the old root, and while their parent pointers already resolve to the
 * new root, a stale stamp is what the fallback paths (deleted intermediate
 * parent, client-side grouping of a partial page) key on. Every chat reached
 * through PARENT POINTERS is re-stamped to the detached chat, including ones
 * that never carried a stamp at all.
 *
 * What does NOT follow, and cannot be made to precisely: chats tied to the
 * tree by a `rootChatId` stamp alone, with no parent pointer — job-step chats
 * a run spawned from inside the subtree are the common case. The stamp names
 * the old root and nothing records which member of the tree started the run,
 * so they stay with the old tree. The UI's wording says "chats under it", not
 * "everything it started", for that reason.
 *
 * Every write is quiet (`touch: false`) — reorganising the sidebar is not
 * activity, and must not resurface the chat as unread.
 */

export type DetachResult =
  | {
      ok: true;
      chatId: string;
      /** False when the chat had already been split off and nothing was written. */
      changed: boolean;
      previousParentChatId?: string;
      /** The old tree's root as it resolved before the split — the card that lost a member. */
      previousRootChatId?: string;
      restampedDescendants: number;
    }
  | { ok: false; status: 400 | 409 | 500; error: string };

/**
 * Detach `chat` — a read-model record as `findChat` returns it, so a native
 * Codex child's inferred parent (never stored) is visible to the checks.
 */
export function detachChatFromParent(chat: { id: string; session_id?: string; metadata?: string | null; _from_filesystem?: boolean }): DetachResult {
  // A native Codex subagent's parent comes from its rollout on every read;
  // clearing a stored pointer would be re-inferred on the next one.
  if (isNativeRecord(chat)) {
    return {
      ok: false,
      status: 409,
      error: "This is a native Codex subagent — its parent is read from the Codex session itself, so it cannot be split off",
    };
  }
  const meta = parseChatMetadata(chat.metadata);
  const parentId = getParentChatId(meta);
  if (!parentId) {
    // Already split off: answer as the first call did, so a retry is safe.
    if (meta.detachedFrom && typeof meta.detachedFrom === "object") return { ok: true, chatId: chat.id, changed: false, restampedDescendants: 0 };
    return { ok: false, status: 400, error: "This chat has no parent — it is already a standalone chat" };
  }
  // Only native children carry a parent without a stored record, and those
  // were refused above; anything else here has nothing to rewrite.
  if (chat._from_filesystem) return { ok: false, status: 400, error: "This chat has no stored record to update" };

  // A legacy chat's caller comes from its lineage: fix it on the record
  // before the lineage goes, so splitting a chat off never changes who it
  // runs as (session-caller.ts).
  stampLegacyIdentity(chat.id, meta as Record<string, unknown>, "before it was split off");

  // Resolved BEFORE the write, while the chat still resolves to its old root.
  const previousRootChatId = walkToRootId(chat.id);
  const spaceId = spaceOfChat(chat.id);

  const ok = chatFileService.updateChatMetadata(
    chat.id,
    {
      // Undefined values drop out of the JSON the store writes.
      parentChatId: undefined,
      forkedFrom: undefined,
      rootChatId: undefined,
      chatRole: undefined,
      forkedAt: undefined,
      // An aside's quotes point into the parent it no longer has.
      asideQuotes: undefined,
      card: undefined,
      // A root is archived through its card; a per-child flag left behind
      // would be read by nothing and come back if the chat were re-parented.
      childArchived: undefined,
      childArchivedAt: undefined,
      spaceId: spaceId === DEFAULT_SPACE_ID ? undefined : spaceId,
      detachedFrom: { parentChatId: parentId, at: new Date().toISOString() },
    },
    { touch: false },
  );
  if (!ok) return { ok: false, status: 500, error: "Could not update this chat's record, so it is still a child of its parent" };
  // It no longer reads through to its parent's Sandbox desktop deliverables:
  // if that parent was deleted and this was its last reader, they go now.
  void sweepDeletedDeliverables().catch(() => {});

  // Both ids the chat may be keyed under — its chat id and its session id.
  const keys = [chat.id, ...(chat.session_id && chat.session_id !== chat.id ? [chat.session_id] : [])];
  const callbacks = removeCallbacksForChild(keys);
  const withdrawnFrom = withdrawParentOffer(keys);
  // Its questions too: one held for the old parent goes to the user now.
  detachChildQuestions(keys);

  let restampedDescendants = 0;
  const snapshot = chatFileService.getAllChats();
  const index = buildLineageIndex(snapshot);
  const stack = [...(index.childrenByParent.get(chat.id) ?? [])];
  const visited = new Set<string>([chat.id]);
  while (stack.length) {
    const child = stack.pop()!;
    if (visited.has(child.id)) continue;
    visited.add(child.id);
    stack.push(...(index.childrenByParent.get(child.id) ?? []));
    const stamped = parseChatMetadata(child.metadata).rootChatId;
    if (stamped === chat.id) continue;
    if (chatFileService.updateChatMetadataForRecord(child, { rootChatId: chat.id }, { touch: false })) restampedDescendants++;
    else log.warn(`detach ${chat.id}: could not re-stamp rootChatId on descendant ${child.id}`);
  }
  // The poll's `awaitingBelow` (ancestors of waiting chats) is cached per
  // session version. Lineage just changed, so bump it: otherwise the old
  // parent and root stay yellow until some unrelated prompt or session change.
  sessionRegistry.bumpVersion();

  log.info(
    `Detached chat ${chat.id} from parent ${parentId} (${restampedDescendants} descendant(s) re-stamped, ${callbacks.length} callback(s) removed` +
      `${withdrawnFrom ? `, open prompt withdrawn from ${withdrawnFrom}` : ""})`,
  );
  return { ok: true, chatId: chat.id, changed: true, previousParentChatId: parentId, previousRootChatId, restampedDescendants };
}
