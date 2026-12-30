import { withNativeCodexChats, readNativeLifecycle, createLifecycleBudget, type LifecycleBudget } from "./codex-native-agents.js";
import { chatFileService, type Chat } from "./chat-file-service.js";
import { sessionRegistry } from "./session-registry.js";
import { hasPendingRequest } from "./claude.js";
import { isHeldForParent } from "./pending-requests.js";
import type { AsideQuote, ChatTreeAncestor, ChatTreeNode, ChatTreeResponse } from "shared/types/index.js";
import { ASIDE_ROLE, parseAsideQuotes } from "shared/types/index.js";
import { createLogger } from "../utils/logger.js";
import { parseChatMetadataRecord } from "../utils/chat-metadata.js";
import { spaceStampOf } from "./space-membership.js";
import { normalizeSpaceId, spaceForFolder } from "./space-store.js";

const log = createLogger("chat-lineage");

/**
 * Chat parentage tree — read-only lineage assembly.
 *
 * Parentage is stamped ONLY at chat creation (sendMessage initialMetadata,
 * fork endpoint), never retroactively, so:
 *   - `rootChatId` is stable while its root exists (deletion can stale it)
 *   - creation-time links cannot form cycles (a child is always created
 *     after its parent)
 * Tree walks still carry visited-sets so hand-edited/corrupt chat files
 * can never loop the server.
 *
 * The parent pointer is `metadata.parentChatId`, aliased to the legacy
 * `metadata.forkedFrom` written by the fork endpoint before this feature.
 */

/** Hard cap on ancestor-walk depth (defense against corrupt data). */
const MAX_LINEAGE_DEPTH = 50;

interface LineageMeta {
  parentChatId?: string;
  rootChatId?: string;
  chatRole?: string;
}

type ChatMeta = Record<string, unknown>;

function parseMeta(chat: Chat): ChatMeta {
  return parseChatMetadataRecord(chat.metadata);
}

/** Parent pointer for a chat's metadata, aliasing legacy `forkedFrom`. */
export function getParentChatId(meta: ChatMeta | null | undefined): string | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const parent = meta.parentChatId ?? meta.forkedFrom;
  return typeof parent === "string" && parent.length > 0 ? parent : undefined;
}

/**
 * Resolve the lineage fields to stamp on a NEW chat spawned by
 * `parentChatId`. Returns null when the parent chat has no file-storage
 * record (e.g. the caller is itself brand-new and still on a temp
 * tracking id) — callers should skip linking in that case.
 */
export function resolveParentage(parentChatId: string): LineageMeta | null {
  const parent = chatFileService.getChat(parentChatId);
  if (!parent) {
    log.debug(`resolveParentage: parent chat ${parentChatId} not found — skipping lineage stamp`);
    return null;
  }
  // A root stamp is creation-time-only, but its target can still be deleted.
  // walkToRootId validates it and promotes the highest surviving ancestor
  // when it dangles, so newly spawned descendants never inherit a dead root.
  const rootChatId = walkToRootId(parent.id);
  return {
    parentChatId: parent.id,
    rootChatId,
  };
}

/**
 * Walk parent pointers upward from `chatId` (inclusive) and return the
 * highest EXISTING ancestor's chat id. Dangling parent pointers (deleted
 * chats) degrade to "current node is the root".
 *
 * The terminal node's stamped `metadata.rootChatId` wins over its own id —
 * but only when that root still exists — which is what ties a job-step chat
 * (no parent pointer, stamped with its run's root) to the root's tree,
 * mirroring buildLineageIndex's rootKeyOf. A stale stamp naming a deleted
 * root degrades to the terminal node, matching the deleted-parent rule.
 *
 * Exported because card identity is lineage-root identity: the MCP card
 * setters, `spawn_job`, and the reopen-on-message rule all need to answer
 * "which root chat's metadata.card is this chat's card?" from a single chat
 * id. Reads through chatFileService per step — fine for one-off calls, not
 * for hot paths, which use buildLineageIndex over a snapshot instead.
 */
export function walkToRootId(chatId: string, read: (id: string) => Chat | null = (id) => chatFileService.getChat(id)): string {
  let currentId = chatId;
  const visited = new Set<string>([chatId]);
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
    const chat = read(currentId);
    if (!chat) return currentId;
    const meta = parseMeta(chat);
    const parentId = getParentChatId(meta);
    // A root (or cycle/dead-end): the stamped rootChatId names the lineage
    // this node was born into — present on job-step chats that never had a
    // parent pointer, absent on true roots.
    const stampedRoot = typeof meta.rootChatId === "string" && meta.rootChatId ? meta.rootChatId : undefined;
    const stampedExists = stampedRoot !== undefined && read(stampedRoot) !== null;
    if (!parentId || visited.has(parentId)) return stampedExists ? stampedRoot! : chat.id;
    const parent = read(parentId);
    if (!parent) return stampedExists ? stampedRoot! : chat.id;
    visited.add(parentId);
    currentId = parent.id;
  }
  return currentId;
}

/**
 * Every ancestor of `chatId`, nearest first, by the same walk as
 * {@link walkToRootId} — parent pointers, then the terminal node's stamped
 * `rootChatId` when that root still exists. Excludes `chatId` itself; empty
 * for a root, or for an id with no chat record (a tracking id not yet
 * migrated).
 *
 * For `/sessions/poll`'s `awaitingBelow`: the sidebar turns every ancestor of
 * a chat waiting on the user yellow, including ancestors of a chat the list
 * never shows (a triggered job/agent chat), which only the server can name.
 */
export function ancestorChatIds(chatId: string, read: (id: string) => Chat | null = (id) => chatFileService.getChat(id)): string[] {
  const out: string[] = [];
  const visited = new Set<string>([chatId]);
  let current = read(chatId);
  for (let depth = 0; current && depth < MAX_LINEAGE_DEPTH; depth++) {
    visited.add(current.id);
    const meta = parseMeta(current);
    const parentId = getParentChatId(meta);
    const parent = parentId && !visited.has(parentId) ? read(parentId) : null;
    if (parent) {
      out.push(parent.id);
      current = parent;
      continue;
    }
    const stampedRoot = typeof meta.rootChatId === "string" && meta.rootChatId ? meta.rootChatId : undefined;
    if (stampedRoot && !visited.has(stampedRoot) && read(stampedRoot)) out.push(stampedRoot);
    break;
  }
  return out;
}

function chatStatus(chat: Chat): "ongoing" | "waiting" | "stopped" {
  // The session registry keys by chat id (tracking id migrates to the real
  // chat UUID), while some legacy paths key by session id — check both.
  //
  // A pending request outranks "ongoing", as in the card rollup (card-rollup.ts):
  // a run blocked on a permission prompt or question is still registered, and
  // blocked-on-you is the state the tree must surface. Open (non-blocking)
  // approvals count too — the human still has something to answer. A child's
  // question held for its parent does not (parent-questions.ts): the human
  // is not being asked yet, so the chat reads as running.
  const waiting = (id: string) => hasPendingRequest(id) && !isHeldForParent(id);
  if (waiting(chat.id) || waiting(chat.session_id)) return "waiting";
  if (sessionRegistry.has(chat.id) || sessionRegistry.has(chat.session_id)) return "ongoing";
  return "stopped";
}

/**
 * An aside's stored quotes, as `{ asideQuotes }` — or nothing. Read only on an
 * aside, and re-checked so a hand-edited record cannot put junk on the wire.
 */
function asideQuotesOf(meta: ChatMeta): { asideQuotes?: AsideQuote[] } {
  if (meta.chatRole !== ASIDE_ROLE || !Array.isArray(meta.asideQuotes)) return {};
  const parsed = parseAsideQuotes(meta.asideQuotes);
  return parsed.ok ? { asideQuotes: parsed.quotes } : {};
}

/** An open summon, as `{ summon }` (urgency and when) — or nothing. The message stays on the record. */
function summonOf(meta: ChatMeta): { summon?: { urgency: string; createdAt: string } } {
  const summon = meta.summon as { urgency?: unknown; createdAt?: unknown } | undefined;
  if (!summon || typeof summon !== "object" || typeof summon.createdAt !== "string") return {};
  return { summon: { urgency: summon.urgency === "urgent" ? "urgent" : "normal", createdAt: summon.createdAt } };
}

function toNode(chat: Chat, meta: ChatMeta, budget?: LifecycleBudget): ChatTreeNode {
  const native = meta.nativeAgent as ChatTreeNode["nativeAgent"];
  const nativeAgent = native
    ? { ...native, lifecycle: chat.session_log_path ? readNativeLifecycle(chat.session_log_path, Date.now(), budget) : ("unknown" as const) }
    : undefined;
  const rawTitle = (typeof meta.title === "string" && meta.title) || (typeof meta.preview === "string" && meta.preview) || null;
  const title = typeof rawTitle === "string" ? rawTitle.replace(/\s+/g, " ").trim().slice(0, 120) : null;
  return {
    chatId: chat.id,
    title: title || null,
    ...(typeof meta.chatRole === "string" && meta.chatRole && { role: meta.chatRole }),
    ...(typeof meta.forkedAt === "string" && meta.forkedAt && { forkedAt: meta.forkedAt }),
    ...asideQuotesOf(meta),
    provider: typeof meta.provider === "string" && meta.provider ? meta.provider : "claude-code",
    status: nativeAgent?.lifecycle === "active" ? "ongoing" : chatStatus(chat),
    ...(nativeAgent ? { nativeAgent } : {}),
    ...(typeof meta.chatStatus === "string" && meta.chatStatus && { chatStatus: meta.chatStatus }),
    ...(typeof meta.chatStatusEmoji === "string" && meta.chatStatusEmoji && { chatStatusEmoji: meta.chatStatusEmoji }),
    // Only on a chat that has a parent: a root is archived through its card,
    // and a stray flag on one (hand edit, pre-detach record) means nothing.
    ...(meta.childArchived === true && getParentChatId(meta) && { childArchived: true }),
    ...(typeof meta.lastReadAt === "string" && meta.lastReadAt && { lastReadAt: meta.lastReadAt }),
    ...summonOf(meta),
    ...(chat.interruptedByRestartAt && { interruptedByRestartAt: chat.interruptedByRestartAt }),
    folder: chat.folder,
    createdAt: chat.created_at,
    updatedAt: chat.updated_at,
    children: [],
  };
}

/** Lineage fields extracted once per chat by buildLineageIndex. */
interface LineageRecord {
  parentId?: string;
  rootChatId?: string;
}

export interface LineageIndex<T> {
  /** Every chat in the snapshot, by id. */
  byId: Map<string, T>;
  /** Children grouped by parent chat id (self-parent pointers ignored). */
  childrenByParent: Map<string, T[]>;
  /** Parent pointer for a snapshot chat (aliases legacy forkedFrom). */
  parentIdOf: (chatId: string) => string | undefined;
  /** Memoized row/group key — see buildLineageIndex. */
  rootKeyOf: (chatId: string) => string;
  /** Highest existing ancestor, mirroring {@link walkToRootId}. */
  existingRootIdOf: (chatId: string) => string;
}

/**
 * Build a lineage index over a snapshot of chat records, parsing each
 * chat's metadata exactly once (unlike walkToRootId, which re-reads
 * through chatFileService per step — too slow to run per listed chat).
 *
 * `rootKeyOf` resolves the pagination/grouping key for a chat and MUST
 * mirror the sidebar's client-side grouping (ChatTreeList's lineageOf),
 * or server-counted rows diverge from rendered rows: walk parent pointers
 * through chats present in the snapshot; at a dangling or cyclic boundary
 * fall back to the stamped rootChatId (or the dangling parent id itself)
 * so orphaned siblings resolve to the SAME key the client folds them
 * under. Results are memoized with path compression, so resolving every
 * chat in the snapshot is O(n) overall.
 */
export function buildLineageIndex<T extends { id: string; metadata?: string | null }>(chats: T[]): LineageIndex<T> {
  const byId = new Map<string, T>();
  const lineageById = new Map<string, LineageRecord>();
  const childrenByParent = new Map<string, T[]>();

  for (const chat of chats) {
    byId.set(chat.id, chat);
    const meta = parseChatMetadataRecord(chat.metadata);
    const rawParentId = getParentChatId(meta);
    const parentId = rawParentId !== chat.id ? rawParentId : undefined;
    const rootChatId = typeof meta.rootChatId === "string" && meta.rootChatId ? meta.rootChatId : undefined;
    lineageById.set(chat.id, { parentId, rootChatId });
    if (!parentId) continue;
    const group = childrenByParent.get(parentId) || [];
    group.push(chat);
    childrenByParent.set(parentId, group);
  }

  const rootKeyById = new Map<string, string>();
  const rootKeyOf = (chatId: string): string => {
    const memoized = rootKeyById.get(chatId);
    if (memoized !== undefined) return memoized;
    const path: string[] = [];
    const visited = new Set<string>();
    let currentId = chatId;
    let key = chatId;
    for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth++) {
      const memo = rootKeyById.get(currentId);
      if (memo !== undefined) {
        key = memo;
        break;
      }
      const lineage = lineageById.get(currentId);
      if (!lineage) {
        // Not in the snapshot (e.g. a filesystem-only session): own root.
        key = currentId;
        break;
      }
      path.push(currentId);
      visited.add(currentId);
      key = lineage.rootChatId || currentId;
      if (!lineage.parentId || visited.has(lineage.parentId)) break; // root reached, or cycle
      if (!lineageById.has(lineage.parentId)) {
        // Deleted parent: key on the stamped root / dangling id — the
        // client's fallback — so orphaned siblings still share one row.
        key = lineage.rootChatId || lineage.parentId;
        break;
      }
      currentId = lineage.parentId;
    }
    for (const id of path) rootKeyById.set(id, key);
    return key;
  };

  // Card identity cannot use rootKeyOf's deliberately synthetic dangling
  // keys: a card id must name a chat record that can actually hold
  // metadata.card. This mirrors walkToRootId over the already-parsed snapshot.
  // In particular, deleting a root promotes its highest surviving descendants
  // to roots rather than making their whole trees disappear from the sidebar.
  const existingRootById = new Map<string, string>();
  const existingRootIdOf = (chatId: string): string => {
    const memoized = existingRootById.get(chatId);
    if (memoized !== undefined) return memoized;
    const path: string[] = [];
    const visited = new Set<string>();
    let currentId = chatId;
    let rootId = chatId;
    let resolved = false;

    for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
      const memo = existingRootById.get(currentId);
      if (memo !== undefined) {
        rootId = memo;
        resolved = true;
        break;
      }
      const lineage = lineageById.get(currentId);
      if (!lineage) {
        rootId = currentId;
        resolved = true;
        break;
      }
      path.push(currentId);
      visited.add(currentId);

      const stampedExists = lineage.rootChatId !== undefined && lineageById.has(lineage.rootChatId);
      if (!lineage.parentId || visited.has(lineage.parentId)) {
        rootId = stampedExists ? lineage.rootChatId! : currentId;
        resolved = true;
        break;
      }
      if (!lineageById.has(lineage.parentId)) {
        rootId = stampedExists ? lineage.rootChatId! : currentId;
        resolved = true;
        break;
      }
      currentId = lineage.parentId;
    }
    // Match walkToRootId's defensive depth cap: a corrupt/deep chain falls
    // back to the highest node reached within the bounded walk.
    if (!resolved) rootId = currentId;

    for (const id of path) existingRootById.set(id, rootId);
    return rootId;
  };

  return {
    byId,
    childrenByParent,
    parentIdOf: (chatId) => lineageById.get(chatId)?.parentId,
    rootKeyOf,
    existingRootIdOf,
  };
}

/**
 * Group a recency-ordered chat list into sidebar tree rows and slice the
 * requested page of ROWS. Items sharing a `rowKeyOf` key (their parentage
 * tree root) fold into a single row positioned at the group's first — i.e.
 * most recent — member, mirroring how the sidebar tree view renders one
 * header row per lineage group. Paginating by rows rather than raw chats
 * keeps every page worth `limit` visible entries no matter how many chats
 * fold together.
 *
 * Returns the page's items (every member of a windowed row, original order
 * preserved), the total row count, and `windowRows` — the number of rows in
 * this window, which is what paging offsets should advance by.
 */
export function paginateTreeRows<T>(
  items: T[],
  rowKeyOf: (item: T) => string,
  limit: number,
  offset: number,
): { page: T[]; total: number; windowRows: number } {
  const keys = items.map(rowKeyOf);
  const rowOrder: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    rowOrder.push(key);
  }
  const windowKeys = new Set(rowOrder.slice(offset, offset + limit));
  const page = items.filter((_, i) => windowKeys.has(keys[i]));
  return { page, total: rowOrder.length, windowRows: windowKeys.size };
}

/**
 * Assemble the full tree containing `chatId`: resolve its root (highest
 * existing ancestor), then attach every stored chat whose parent pointer
 * reaches into the tree. Returns null when the chat has no file-storage
 * record at all.
 *
 * Cost: one full scan of ~/.callboard/chats — same order as an uncached
 * GET /api/chats.
 */
export function buildChatTree(chatId: string): ChatTreeResponse | null {
  const storedChats = chatFileService.getAllChats();
  const storedIds = new Set(storedChats.map((chat) => chat.id));
  const allChats = withNativeCodexChats(storedChats);
  const target = allChats.find((chat) => chat.id === chatId || chat.session_id === chatId);
  if (!target) return null;
  const byId = new Map<string, Chat>();
  for (const chat of allChats) byId.set(chat.id, chat);

  // Index children by parent chat id.
  const childrenByParent = new Map<string, Chat[]>();
  for (const chat of allChats) {
    const parentId = getParentChatId(parseMeta(chat));
    if (!parentId || parentId === chat.id) continue;
    const group = childrenByParent.get(parentId) || [];
    group.push(chat);
    childrenByParent.set(parentId, group);
  }

  const index = buildLineageIndex(allChats);
  const rootId = index.existingRootIdOf(target.id);
  const root = byId.get(rootId) ?? target;

  const budget = createLifecycleBudget();
  const visited = new Set<string>();
  const build = (chat: Chat, depth: number): ChatTreeNode => {
    visited.add(chat.id);
    const node = toNode(chat, parseMeta(chat), budget);
    if (depth >= MAX_LINEAGE_DEPTH) return node;
    const children = (childrenByParent.get(chat.id) || [])
      .filter((c) => !visited.has(c.id))
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    node.children = children.map((c) => build(c, depth + 1));
    return node;
  };

  // The tree's space is its root's — see space-membership.ts. A root with no
  // stored record (a native Codex parent discovery inferred) has no stamp to
  // read, so it resolves through the folder rules like any discovered session.
  const spaceId = storedIds.has(root.id) ? normalizeSpaceId(spaceStampOf(parseMeta(root))) : spaceForFolder(root.folder);

  return {
    spaceId,
    targetChatId: target.id,
    rootChatId: root.id,
    ancestors: (() => {
      const ancestors: ChatTreeAncestor[] = [];
      const seen = new Set([target.id]);
      let parent = index.parentIdOf(target.id);
      while (parent && !seen.has(parent) && ancestors.length < MAX_LINEAGE_DEPTH) {
        seen.add(parent);
        const chat = byId.get(parent);
        if (!chat) break;
        const node = toNode(chat, parseMeta(chat), budget);
        ancestors.unshift({ chatId: chat.id, title: node.title, role: node.role });
        parent = index.parentIdOf(parent);
      }
      return ancestors;
    })(),
    tree: build(root, 0),
  };
}
