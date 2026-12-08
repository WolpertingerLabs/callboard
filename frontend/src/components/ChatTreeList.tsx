import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, ListTree, Loader2, Unlink } from "lucide-react";
import { getChatTree, type Chat, type ChatTreeNode, type ChatTreeResponse } from "../api";
import { chatMeta } from "../utils/chatMeta";
import ChatListItem, { type ChatCardMenu } from "./ChatListItem";
import ChatSectionHeader from "./ChatSectionHeader";
import ProviderBadge from "./ProviderBadge";
import ChatRoleBadge, { AsideAttentionDot, AsideCount } from "./ChatRoleBadge";
import MenuRow from "./MenuRow";
import { useLongPress } from "../hooks/useLongPress";
import PopupMenu, { placePopupMenu, type PopupMenuPosition } from "./PopupMenu";
import { canSplitOff, SPLIT_OFF_LABEL, SPLIT_OFF_PENDING_LABEL, SPLIT_OFF_TITLE } from "../utils/splitOffChat";
import { isChatPinned, sectionChatRows, type ChatSection } from "../utils/chatSections";
import type { ChatSectionKey } from "../utils/localStorage";
import { useChatSectionExpansion } from "../hooks/useChatSectionExpansion";
import type { SpaceListItem } from "shared/types/space.js";
import { isSidebarFolderEligible, readSidebarFolder } from "shared/types/sidebarFolder.js";
import { useIsMobile } from "../hooks/useIsMobile";
import { closeChatTreeCard, useChatTreeCardExpansion, useChatTreeCollapse, type ChatTreeCollapse } from "../hooks/useChatTreeCollapse";
import { treeContains, withNodeChildArchived } from "../utils/childArchive";
import { ASIDE_ROLE } from "../utils/chatRewrite";
import {
  attentionBelow,
  countRowsBelow,
  foldedAsideChildren,
  nodeIsRunning,
  nodeIsWaiting,
  subtreeWaiting,
  visibleChildren,
  type TreeVisibility,
} from "../utils/chatTreeNodes";
import RunningDot, { RunningCount, WAITING_LABEL } from "./RunningDot";
import { attentionSuffix, chatSignals, NO_ATTENTION, nodeSignals, sumAttention } from "../utils/asideAttention";

/**
 * The sidebar chat list.
 *
 * Chats are grouped by their parentage-tree root (metadata `rootChatId`,
 * aliasing legacy `parentChatId`/`forkedFrom` pointers). A chat without any
 * lineage — the common case — renders as a plain `ChatListItem` row, with no
 * chevron and nothing to expand, so a list of unrelated chats looks exactly
 * like an ungrouped one. Groups render their lineage ROOT **where that chat is
 * loaded** — then it is also the chat that appears at depth 0 when the group is
 * expanded — as the header row with a chevron, and fall back to the most
 * recently updated member when it is not (see `buildRows`, which owns both the
 * rule and the fallback; in the fallback the header is a child and the tree's
 * depth-0 node is some chat this list does not hold). A group's card starts
 * CLOSED — only the cards the user opens are remembered (see
 * `useChatTreeCardExpansion`) — and an open card fetches the authoritative
 * full tree from GET /api/chats/:id/tree (which includes members outside the
 * currently loaded page) and renders it depth-indented.
 *
 * The header row is the root and not the group's most recently updated member
 * because the row is a link as much as a label: clicking it opens the chat it
 * names. Fronting the busiest member meant a thread's row dropped you into
 * whichever subagent happened to have run last, several levels down a tree the
 * user had not asked to enter. One chat fronts the row, and it labels the row
 * and answers its click alike — a row whose title says one chat and whose click
 * opens another is lying about where it goes.
 *
 * A fetched tree is a snapshot: a chat spawned into an already-expanded group
 * (and every status change inside it) lands in the refreshed `chats` prop but
 * not in the fetched tree. `refreshToken` — bumped by the parent on every
 * chat-list refresh — is the signal to refetch the expanded groups so the
 * sidebar doesn't need a page reload to show them — though only the trees
 * that could have changed are refetched (see `wanted` in the component).
 */

interface Props {
  chats: Chat[];
  /** Bumped whenever the parent replaces the chat list; invalidates fetched trees. */
  refreshToken: number;
  activeChatId?: string;
  onChatClick: (chat: Chat) => void;
  onDelete: (chat: Chat) => void;
  onToggleBookmark: (chat: Chat, bookmarked: boolean) => void;
  /**
   * Pin or unpin, which moves a row between this list's two sections.
   *
   * Takes a LIST of chats because a row is not always one chat. Pinning a
   * group pins the chat that fronts it; unpinning one has to clear the pin
   * wherever in the group it was set, or the menu entry cannot undo the state
   * the row is displaying. For a lone chat both are the single-element case.
   *
   * The verdict itself is NOT a prop: unlike the dim, which needs the
   * separately fetched card rollup, the pin is on the chats' own metadata, so
   * there is no loading window in which reading it early would file the list
   * wrongly and then move every row when a second request lands.
   */
  onTogglePin: (chats: Chat[], pinned: boolean) => void;
  /** Ask the list to open its title editor for this chat. */
  onEditTitle?: (chat: Chat) => void;
  /** Card (ticket) actions for a row's kebab menu. */
  cardMenuFor: (chat: Chat) => ChatCardMenu;
  sessionStatusFor: (chatId: string) => { active: boolean; type: string } | undefined;
  /**
   * Whether a chat is blocked on the user (the poll's `awaitingInput`). Its
   * row's dot turns yellow, and so does every row and tree node above it.
   * Absent, only the fetched trees' own `waiting` status says so.
   */
  isAwaiting?: (chatId: string) => boolean;
  /**
   * Whether a chat has one waiting on the user somewhere below it (the poll's
   * `awaitingBelow`, walked on the server). This is what reaches a waiting
   * chat the list never loads — a triggered job or agent chat — so its
   * ancestors' rows and nodes turn yellow even when the card is collapsed and
   * no tree has been fetched.
   */
  isAwaitingBelow?: (chatId: string) => boolean;
  /** Whether this row's card is archived — closed or hidden. A row on no card
   * is not archived; see `utils/chatDimming`. */
  isDimmed?: (chat: Chat) => boolean;
  /**
   * Multi-select props for one row, or undefined for a list that offers no
   * selection at all — in which case every row renders exactly as it did
   * before multi-select existed.
   *
   * A function of the chat rather than a set of ids: the list owns the
   * selection, its scope and its anchor, and the row needs none of that. See
   * `selectionProps` in ChatList.
   */
  selectionFor?: (chat: Chat) => RowSelection;
  /** The space chip a row carries, when the list shows rows outside their space ("All"). */
  spaceChipFor?: (chat: Chat) => SpaceListItem | undefined;
  /** "Move to space…" for a row; absent hides the menu entry. */
  onMoveToSpace?: (chat: Chat) => void;
  /**
   * "Move to folder…" for a row, given the chat that fronts it and the folder
   * the row is filed in now. Offered only on rows fronted by a lineage root —
   * see `Row.canFile` — and absent hides the menu entry everywhere.
   */
  onMoveToFolder?: (chat: Chat, currentFolder: string | undefined, pinned: boolean) => void;
  /**
   * Split a child chat off its parent, given its id and a name for errors.
   * Offered from the right-click / long-press menu on an expanded tree's child
   * nodes, and from the kebab of a group row fronted by a child (its root not
   * loaded). Absent hides both.
   */
  onDetach?: (chatId: string, chatName: string) => void;
  /** Chats whose split-off is in flight; their entries show as pending and disabled. */
  detachingIds?: ReadonlySet<string>;
  /**
   * Archive or unarchive ONE child chat of an expanded tree, offered from the
   * same context menu as split-off. Resolves true once the server has it; the
   * node is flipped optimistically here and flipped back on false. Absent hides
   * the entry.
   */
  onSetChildArchived?: (chatId: string, archived: boolean, chatName: string) => Promise<boolean>;
  /**
   * Whether archived children are shown — the list's "Show archived" verdict
   * (widened by a search, as `cardLifecycleFor` is). Off, an archived child and
   * its whole subtree are left out of the expanded tree; on, it renders faded
   * and marked, and its menu offers Unarchive.
   */
  showArchivedChildren?: boolean;
  /**
   * Fold asides into their parent's row (the default). Off while a search is
   * showing hits: an aside that matched is a hit, and must be a row of its own
   * to be seen — folded, it would vanish into its parent's count.
   */
  foldAsides?: boolean;
  /**
   * Chats with live work — a session running (`sessionStatusFor`) or blocked
   * on the user (`isAwaiting`). A live aside is not folded: it is a member of
   * its parent's thread, so the row's running dot and working count include
   * it and the expanded tree shows it as a node, until it stops. Pass the set
   * ChatList's own `buildRows` calls read, so the rows it selects over are the
   * rows rendered here. Absent, every aside folds as before, in the rows and
   * in expanded trees alike.
   */
  liveChatIds?: ReadonlySet<string>;
}

/** What one row is told about the selection it is part of. */
export interface RowSelection {
  selectionMode: boolean;
  selected: boolean;
  selectable: boolean;
  onToggleSelect: (e: React.MouseEvent) => void;
  onLongPress?: () => void;
}

interface LineageInfo {
  rootKey: string;
  hasLineage: boolean;
}

/**
 * The live-work signals a row reports, rolled up over the group it stands for.
 *
 * IDENTITY is one chat's — the row's title, preview, click target and the
 * kebab's delete/bookmark/rename targets all answer to `Row.chat`. ACTIVITY is
 * the tree's. (The PIN is neither: it is a group-wide verdict that predates
 * this type — a group is pinned if ANY member is, and Unpin clears every
 * member holding one. See `Row.pinnedMembers`.) That split is the
 * whole point of this type: a group row fronted by its root reports the root's
 * signals, and in Callboard's spawn model the root is *typically* the idle
 * parent. Every signal here is one that *usually* fires on a member other than
 * the root — a subagent calling `summon_user`, a job step waiting on an
 * approval, a child that has written output you have not read — so a
 * per-front-chat reading suppresses exactly the rows that need you, on exactly
 * the rows where a tree is doing work.
 *
 * That is a tendency, not a guarantee, and nothing below relies on it being
 * one: the root is itself a member and the roll-up reads it like any other.
 * A root accumulates unread output like any chat, `set_chat_status` and
 * `summon_user` are available to any session including a root's, and a run's
 * representative row can be the root. The roll-up is "the loudest member
 * wins" — which resolves to the root whenever the root is the loudest.
 *
 * Rolled up over the LOADED members, the same qualifier `pinnedMembers`
 * carries and for the same reason: this is a verdict over the chats the list
 * holds, not over the group as the server knows it.
 */
export interface RowActivity {
  /** The latest `updated_at` in the group — what the row's timestamp shows. */
  updatedAt: string;
  /** Any member with output past its OWN read mark; see `buildRows`. */
  hasUnread: boolean;
  summon?: { message: string; urgency: string; createdAt: string };
  /**
   * The member carrying `summon`. Dismissing writes to that chat, which on a
   * group row is not the chat the row is labelled with.
   */
  summonChatId?: string;
  jobAwaitingApproval: boolean;
  /**
   * Run and step of the member the row's job badge names — so the "needs you"
   * pill can name the step that is actually waiting, and a tree whose child
   * merely CARRIES a run still shows the ordinary job pill.
   *
   * "Carries a run", not "is running one": `metadata.jobRunId` is written once
   * at chat creation and never cleared (`backend/src/services/job-store.ts` —
   * "belongs to this run" is a set that only ever grows), so this badge says a
   * member belongs to a run, not that a step is in flight. A group row can
   * therefore surface a pill for a run that finished long ago, carried by a
   * member that is not the front chat. That is not new — a lone row badges its
   * own finished run the same way, and before roots fronted anything this row
   * showed `members[0]`'s — and it is mostly out of reach in the default view,
   * since job-step chats are `triggered: true` and `includeLineage` re-applies
   * `excludeTriggered`.
   *
   * Independent of `jobAwaitingApproval` on purpose. A member awaiting an
   * approval outranks one merely carrying a run (that is the badge worth the
   * row's single slot), but a member with no approval pending still sets these
   * — rolling up only the approval case would make a group row go silent about
   * a job a lone row would have badged. Among equals the earlier member wins,
   * like every other field here.
   *
   * Replaceable, like `summon` and `chatStatus`: with two members awaiting
   * approval the pill can name a run other than the front chat's own waiting
   * step. Only one pill fits, so that is a choice of which, not a loss.
   */
  jobRunId?: string;
  jobStepId?: string;
  chatStatus?: string;
  chatStatusEmoji?: string;
}

/**
 * One visible entry: a lone chat, or a lineage group fronted by `chat`. One
 * row is one thread, and counts as one in its section header — child chats
 * are never counted (see `ChatSection.count`).
 */
export interface Row {
  chat: Chat;
  rootKey: string;
  isGroup: boolean;
  /**
   * Every chat from the `chats` prop filed under this row, in the order the
   * prop had them — mostly recency, most recently updated first, but not
   * reliably so: `backend/src/routes/chats.ts` appends `_lineage_appended`
   * relatives in DFS order and pinned stragglers after that, both AFTER the
   * recency-ordered window, and an appended chat with no session log falls
   * back to its bare file record. A freshly spawned child — precisely this
   * feature's subject — can therefore arrive late in the array and still be
   * the group's newest. Nothing here may treat position as a clock; see
   * `rollUpActivity`, which compares timestamps.
   *
   * `chat` is always one of them (see the fronting expression in `buildRows`),
   * which is what lets the row read the group's activity and its own "you are
   * here" from one array.
   */
  members: Chat[];
  /** What the row reports about live work anywhere in `members`. */
  activity: RowActivity;
  /**
   * The loaded chats in this row's group that carry the pin — `[chat]` or `[]`
   * for a lone row, and for a group row every pinned member, not just the one
   * fronting it.
   *
   * **A group is pinned if ANY member is.** The alternative — only the header
   * row's own pin counts — silently breaks the feature under either fronting
   * rule. Pin a subagent's chat, the one you actually want to keep an eye on:
   * its group is fronted by the parent thread it was spawned from, so under a
   * header-only rule the pin has no effect at all — no row displays it and no
   * menu entry can clear it.
   *
   * Fronting by the root changes the SHAPE of that failure rather than its
   * size. The two rules break on different sets, and neither contains the
   * other: the old one (busiest member fronts) breaks whenever the pinned
   * member is not the most recently updated, so pinning a tree's quiet root
   * broke it and pinning its busiest child happened to work; the new one
   * breaks whenever the pinned member is not the root, which is the reverse
   * pair. What the root does buy is that it does not move around the way "most
   * recently updated member" did, so the failure would be stable rather than
   * intermittent — and (when the root is loaded, which is when it fronts at
   * all) a pin set on a non-root member is never the header's own. Pinning a
   * child therefore floats its whole group, which is the honest reading of a
   * list that renders one row per tree: that row IS the tree, and there is no
   * other row to move.
   *
   * "Loaded" is the real qualifier: this is a verdict over the rows the list
   * currently HOLDS, not over the group as the server knows it. Mostly that is
   * the same set — the list always requests `includeLineage`, so every member
   * of a group whose row is on the page comes back with it, and `includePinned`
   * brings back pinned chats from outside the page window on top of that.
   *
   * The exception, left unfixed on purpose because reaching it means having
   * pinned a triggered chat: `includeLineage`'s append re-applies
   * `excludeTriggered` and the bookmark filter, so a pinned member those hide
   * is not loaded and does not count here. The group then reads unpinned, Pin
   * adds a second pin to the header row, and a later Unpin clears only what it
   * can see. Turning "Show triggered chats" on makes the hidden pin visible
   * and clearable again.
   */
  pinnedMembers: Chat[];
  /**
   * Whether `chat` is a lineage root, and so whether this row can be filed
   * into a sidebar folder at all. False for a group whose root is not loaded
   * and is fronted by a member instead — filing that member would set a
   * folder nothing reads.
   */
  canFile: boolean;
  /**
   * The sidebar folder this row is filed in: the ROOT's `metadata.sidebarFolder`
   * and nothing else. Unlike the pin, a folder is not a group-wide "any
   * member" verdict — a child's folder is ignored, so a tree is never split
   * across sections and never dragged into one by a subagent. Undefined when
   * `canFile` is false.
   */
  sidebarFolder?: string;
  /**
   * Folded asides of `chat`, which are not rows of their own: an aside is a side
   * question about this chat and opens in its side panel, so the row says how
   * many there are instead. They are not in `members` either — they make no
   * row a group, and pin, select and file nothing — though the server still
   * lists them in the chat's tree (`get_chat_tree`), card counts and archive.
   * A live aside (`Props.liveChatIds`) is not folded and not counted here: it
   * is a member while it runs, and returns to this count when it stops.
   */
  asideCount: number;
  /** Their ids, for the running dot on the count (see `sessionStatusFor`). */
  asideIds: readonly string[];
  /**
   * Every folded aside in this row's group (the front chat's and any
   * member's). Not members, but their attention signals are the row's:
   * `activity` is rolled up over `members` and these, so an aside's unread
   * output, summon or waiting job reaches the parent's row, and the row's
   * timestamp agrees with the position the aside's recency gave it.
   */
  foldedAsides: readonly Chat[];
}

/**
 * An aside folded into its parent's row: role `aside`, with its parent in the
 * same list, not the chat open, not live, and with no loaded chats of its
 * own. One whose parent is not loaded (filtered out, or the chat was split off
 * and the role stayed) is listed like any chat — hiding it would leave no row
 * to reach it from.
 */
function isFoldedAside(chat: Chat, byId: Map<string, Chat>, parents: ReadonlySet<string>, activeChatId?: string, liveChatIds?: ReadonlySet<string>): boolean {
  // The chat being read keeps a place in the list: it is reached by its own
  // URL here (/chat/<aside>), not through its parent's panel.
  if (chat.id === activeChatId) return false;
  // A live aside (running, or waiting on the user) is a running chat like any
  // other: a member of its parent's thread, counted in the row's dot and
  // working count and shown as a node of the expanded tree. It folds back
  // into the count once it stops.
  if (liveChatIds?.has(chat.id)) return false;
  // Nor one with chats of its own hanging off it (a fork of the aside): the
  // tree shows it, so the row's count must not claim it — the same rule
  // TreeNodeRow folds by.
  if (parents.has(chat.id)) return false;
  const meta = chatMeta(chat);
  if (meta.chatRole !== ASIDE_ROLE) return false;
  const parentId = meta.parentChatId || meta.forkedFrom;
  return !!parentId && parentId !== chat.id && byId.has(parentId);
}

const NO_ASIDES: readonly string[] = [];
const NO_FOLDED: readonly Chat[] = [];

/** Shared empty bucket, so an unpinned row allocates nothing per render. */
const NO_PINNED_MEMBERS: Chat[] = [];

/** Defense cap against corrupt parent-pointer chains (mirrors the server). */
const MAX_LINEAGE_DEPTH = 50;

/**
 * Resolve a chat's lineage group key by walking parent pointers through the
 * loaded chats (the API loads a tree's full membership via includeLineage),
 * so multi-level chains — including legacy forkedFrom-only links without a
 * stamped rootChatId — converge on one key. When an ancestor isn't loaded,
 * falls back to the stamped rootChatId or the dangling parent id, which is
 * consistent for every loaded member reaching that same ancestor.
 */
function lineageOf(chat: Chat, byId: Map<string, Chat>): LineageInfo {
  const meta = chatMeta(chat);
  const hasLineage = !!(meta.rootChatId || meta.parentChatId || meta.forkedFrom);
  let current = chat;
  const visited = new Set<string>([chat.id]);
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
    const m = current === chat ? meta : chatMeta(current);
    const parentId = m.parentChatId || m.forkedFrom;
    if (!parentId || visited.has(parentId)) {
      return { rootKey: m.rootChatId || current.id, hasLineage };
    }
    const parent = byId.get(parentId);
    if (!parent) {
      return { rootKey: m.rootChatId || parentId, hasLineage };
    }
    visited.add(parentId);
    current = parent;
  }
  return { rootKey: current.id, hasLineage };
}

/**
 * The visible rows of a chat list, in the order they render.
 *
 * Chats are grouped by lineage root, and each group appears at the position of
 * its most recently updated member — so this is the server's recency order
 * with the members of a tree folded into the row that fronts it.
 *
 * A group's POSITION and its IDENTITY answer to different members, and the
 * split is deliberate:
 *
 * - **Position** is the most recently updated member's, unchanged. A tree the
 *   user is working in stays near the top of the sidebar however deep in it
 *   the work is happening. Ordering by root recency instead would sink an
 *   actively worked thread to wherever its opening message left it.
 * - **Identity** — `row.chat`, which supplies the row's title, preview, kebab
 *   and click target — is the lineage ROOT, the same chat that renders at
 *   depth 0 when the group is expanded. A thread's row opens the thread.
 * - **Activity** — the timestamp and every live-work signal on the row — is
 *   the whole group's, rolled up in `row.activity`. Identity had to move to
 *   the root for the row to stop lying about where it goes; activity had to
 *   stay with the tree, because the root is usually the one member NOT doing
 *   the work, so moving identity alone would have taken the row's live-work
 *   signals with it. See {@link RowActivity}.
 *
 * The fallback exists because `rootKey` is not always a chat this list holds:
 * `lineageOf` keys a group by a dangling parent id or a stamped `rootChatId`
 * whenever the ancestor chain leaves the loaded page (see there). Those keys
 * group members correctly but name no loaded chat, and a row has to be some
 * chat the list actually has — so when the root is not loaded, the most
 * recently updated member fronts the row, which is what every group did before
 * roots fronted anything.
 *
 * Exported because ChatList needs the same order for its shift+click ranges,
 * and "the same order" has to mean the same *function* over the same array,
 * not a second derivation that agrees today. A range read off a parallel
 * ordering eventually selects rows the user never saw, and that drift stays
 * invisible until someone changes how groups are folded. The one call in this
 * module is memoised on `chats`, and so is the one in ChatList — both from the
 * same `filteredChats` array.
 */
export function buildRows(chats: Chat[], activeChatId?: string, foldAsides = true, liveChatIds?: ReadonlySet<string>): Row[] {
  const byId = new Map<string, Chat>(chats.map((c) => [c.id, c]));
  // Chats some loaded chat names as its parent.
  const parents = new Set<string>();
  for (const c of chats) {
    const m = chatMeta(c);
    const parentId = m.parentChatId || m.forkedFrom;
    if (parentId && parentId !== c.id) parents.add(parentId);
  }
  const infoById = new Map<string, LineageInfo>();
  // The group's membership, in the prop's order.
  const groupMembers = new Map<string, Chat[]>();
  const groupLineage = new Map<string, boolean>();
  // Collected per group, not per chat: a pin set on any member files the
  // whole group — see Row.pinnedMembers for why the header row's own flag
  // is not enough.
  const groupPinned = new Map<string, Chat[]>();
  // Folded asides, counted per parent chat; see `Row.asideCount`.
  const folded = new Set<string>();
  // Asides that would fold but are members only because they are open or
  // live. They never front a row: the row stays the one it would be with them
  // folded, so an aside starting or stopping does not change its title, click
  // target, aside count or actions.
  const lifted = new Set<string>();
  const asidesOfParent = new Map<string, string[]>();
  const groupAsides = new Map<string, Chat[]>();
  for (const chat of chats) {
    const info = lineageOf(chat, byId);
    infoById.set(chat.id, info);
    if (foldAsides && isFoldedAside(chat, byId, parents, activeChatId, liveChatIds)) {
      folded.add(chat.id);
      const meta = chatMeta(chat);
      const parentId = (meta.parentChatId || meta.forkedFrom)!;
      const list = asidesOfParent.get(parentId);
      if (list) list.push(chat.id);
      else asidesOfParent.set(parentId, [chat.id]);
      const inGroup = groupAsides.get(info.rootKey);
      if (inGroup) inGroup.push(chat);
      else groupAsides.set(info.rootKey, [chat]);
      continue;
    }
    if (foldAsides && isFoldedAside(chat, byId, parents)) lifted.add(chat.id);
    const members = groupMembers.get(info.rootKey);
    if (members) members.push(chat);
    else groupMembers.set(info.rootKey, [chat]);
    if (info.hasLineage) groupLineage.set(info.rootKey, true);
    if (isChatPinned(chat)) {
      const pinned = groupPinned.get(info.rootKey);
      if (pinned) pinned.push(chat);
      else groupPinned.set(info.rootKey, [chat]);
    }
  }
  const seen = new Set<string>();
  const result: Row[] = [];
  for (const chat of chats) {
    const { rootKey, hasLineage: ownLineage } = infoById.get(chat.id)!;
    if (seen.has(rootKey)) continue;
    // A folded aside still places its group where its own recency puts it —
    // it is often the newest thing in the tree — but it is not the group:
    // the row is built from the members, which hold its parent.
    const isAside = folded.has(chat.id);
    const members = groupMembers.get(rootKey);
    if (!members) continue; // unreachable: a folded aside's parent shares its root key
    seen.add(rootKey);
    const hasLineage = isAside ? false : ownLineage;
    const isGroup = members.length > 1 || hasLineage || groupLineage.get(rootKey) === true;
    // `chat` — the first member seen, i.e. the most recently updated one — has
    // already fixed this row's position by being the iteration that created it.
    // Which chat FRONTS it is a separate question, answered by the root when
    // the root is loaded and by `chat` when it is not.
    //
    // The lineage check is not redundant with the id lookup: a chat whose id
    // happens to equal a group key can be filed in a different group than the
    // one it keys (a parent-pointer cycle resolves that way), and fronting a
    // row with a chat that is not one of its members would double-count it
    // against the row ChatList's selection expects to find it in.
    const root = byId.get(rootKey);
    //
    // Without the root, the most recently updated member that is not a lifted
    // aside — `members` is in the prop's order, so this is `chat` whenever
    // `chat` is neither folded nor lifted. A lifted aside is usually the newest
    // thing in its tree, and fronting by it would hand the row's identity to
    // the side question while it runs.
    const front =
      isGroup && root && infoById.get(root.id)!.rootKey === rootKey && !folded.has(root.id) && !lifted.has(root.id)
        ? root
        : (members.find((m) => !lifted.has(m.id)) ?? members[0]!);
    const frontMeta = chatMeta(front);
    const canFile = isSidebarFolderEligible(frontMeta, front.id);
    result.push({
      chat: front,
      rootKey,
      isGroup,
      members,
      activity: rollUpActivity(groupAsides.has(rootKey) ? [...members, ...groupAsides.get(rootKey)!] : members),
      pinnedMembers: groupPinned.get(rootKey) ?? NO_PINNED_MEMBERS,
      canFile,
      sidebarFolder: canFile ? readSidebarFolder(frontMeta) : undefined,
      asideCount: asidesOfParent.get(front.id)?.length ?? 0,
      asideIds: asidesOfParent.get(front.id) ?? NO_ASIDES,
      foldedAsides: groupAsides.get(rootKey) ?? NO_FOLDED,
    });
  }
  return result;
}

/**
 * The sidebar's sections over `rows`: Pinned, folders, Recent — or `null` for
 * the flat, headerless list. Each row is filed once: pinned if any member is,
 * otherwise by its root's folder. Each row counts once in its header.
 *
 * Exported for the same reason {@link buildRows} is: ChatList's shift+click
 * ranges must walk the order this component RENDERS, and the only way to keep
 * the two from drifting is to make them one function.
 */
export function sectionRows(rows: Row[]): ChatSection<Row>[] | null {
  return sectionChatRows(rows, {
    isPinned: (row) => row.pinnedMembers.length > 0,
    folderOf: (row) => row.sidebarFolder,
  });
}

/**
 * The rows in the order they render, section by section — every row, folded
 * sections included. With `isExpanded`, rows under a collapsed section header
 * are left out: what is actually on screen, which is the only order a
 * shift+click range may sweep (a range must never select a row the user cannot
 * see).
 */
export function rowsInRenderOrder(rows: Row[], isExpanded?: (key: ChatSectionKey) => boolean): Row[] {
  const sections = sectionRows(rows);
  if (!sections) return rows;
  return sections.flatMap((section) => (!isExpanded || isExpanded(section.key) ? section.items : []));
}

/**
 * The group's live work, as one row's worth of signals.
 *
 * Every rule here is "the loudest member wins", never "the front chat's", and
 * for a one-member row each reduces to exactly the reading `ChatListItem` does
 * from a chat's own metadata — which is what lets a lone row and a group row
 * share one code path in the component. See {@link RowActivity}.
 *
 * Ties go to the earlier member. That is a stable arbitrary choice, not a
 * semantic one: `members` is *mostly* the server's recency order, but appended
 * lineage relatives break it (see {@link Row.members}), so "earlier" does not
 * mean "more recently updated". What it does mean is that two renders of the
 * same array pick the same member, which is all a tie-break owes — and ties
 * are ordinary rather than a corner case, since a parent and the child it just
 * spawned are routinely written in the same second.
 */
function rollUpActivity(members: Chat[]): RowActivity {
  const at = (iso: string) => new Date(iso).getTime();
  let updatedAt = members[0].updated_at;
  let hasUnread = false;
  let summon: RowActivity["summon"];
  let summonChatId: string | undefined;
  let summonUrgent = false;
  let summonAt = -Infinity;
  let jobAwaitingApproval = false;
  let jobRunId: string | undefined;
  let jobStepId: string | undefined;
  let chatStatus: string | undefined;
  let chatStatusEmoji: string | undefined;
  let chatStatusAt = -Infinity;

  for (const member of members) {
    const meta = chatMeta(member);
    const memberAt = at(member.updated_at);
    if (memberAt > at(updatedAt)) updatedAt = member.updated_at;
    // Each member against its OWN read mark: one member you have read does not
    // clear the dot for a sibling you have not, and a member with no mark at
    // all is not unread — the same rule the row applies to a lone chat.
    if (meta.lastReadAt && memberAt > at(meta.lastReadAt)) hasUnread = true;
    if (meta.summon) {
      // Urgent outranks recent — the urgent one is the one that pulses — and
      // urgency is binary here, exactly as the badge reads it.
      const urgent = meta.summon.urgency === "urgent";
      const createdAt = at(meta.summon.createdAt);
      if (!summon || (urgent && !summonUrgent) || (urgent === summonUrgent && createdAt > summonAt)) {
        summon = meta.summon;
        summonChatId = member.id;
        summonUrgent = urgent;
        summonAt = createdAt;
      }
    }
    // ANY member, and not noisy: `jobRunNeedsYou` is set on the run's
    // representative row only (see ChatListItem), so at most one member of a
    // group carries it per run.
    //
    // The badge and the flag are rolled up together but kept separate. An
    // awaiting member outranks one that merely carries a run for the row's
    // single pill; a carrier still claims the pill when nothing is waiting,
    // because rolling up only the approval case leaves a group row silent
    // about a job a lone row would have badged. `jobAwaitingApproval` stays
    // false through that second branch — it drives the pulsing "needs you"
    // treatment and the `faded` exemption, neither of which a run that is not
    // waiting on you has earned.
    //
    // `meta.jobRunId` is membership, not liveness — written at creation and
    // never cleared. See RowActivity.jobRunId.
    if (meta.jobRunId) {
      const needsYou = meta.jobRunNeedsYou === true;
      if (!jobAwaitingApproval && (needsYou || !jobRunId)) {
        jobAwaitingApproval = needsYou;
        jobRunId = meta.jobRunId;
        jobStepId = meta.jobStepId || undefined;
      }
    }
    // `chatStatus === undefined` and not `memberAt > -Infinity`: an
    // unparseable `updated_at` makes `memberAt` NaN, and every comparison
    // against NaN is false, so the timestamp gate alone would drop the status
    // entirely — the one case where the roll-up SILENCES a signal a lone row
    // shows. Reachable on a one-member row, which is where the equivalence
    // with `ChatListItem`'s own reading has to hold exactly. The rest of the
    // roll-up is already NaN-safe by falling out this way (`updatedAt` keeps
    // `members[0]`, `hasUnread` stays false).
    if (meta.chatStatus && (chatStatus === undefined || memberAt > chatStatusAt)) {
      chatStatus = meta.chatStatus;
      chatStatusEmoji = meta.chatStatusEmoji || undefined;
      chatStatusAt = memberAt;
    }
  }

  return { updatedAt, hasUnread, summon, summonChatId, jobAwaitingApproval, jobRunId, jobStepId, chatStatus, chatStatusEmoji };
}

/**
 * Whether a fetched tree shows work the chat list cannot see changing: a node
 * the server reports ongoing or waiting, whose next state arrives only with
 * the next fetch. That covers a native sub-agent at work (reported ongoing),
 * which is never in the list; a finished one is not live, or a tree holding
 * one would be refetched on every poll forever.
 */
function treeShowsLiveWork(node: ChatTreeNode): boolean {
  return node.status !== "stopped" || node.children.some(treeShowsLiveWork);
}

/** Most tree requests in flight at once; the rest queue, top of the list first. */
export const TREE_FETCH_CONCURRENCY = 4;
/**
 * How long a tree request may hold its slot. A hung request would otherwise
 * keep one of the {@link TREE_FETCH_CONCURRENCY} slots forever; timing out
 * counts as a failure (the card shows folded, a click retries).
 */
export const TREE_FETCH_TIMEOUT_MS = 20_000;

export const STATUS_DOT: Record<ChatTreeNode["status"], string> = {
  ongoing: "var(--status-active)",
  waiting: "var(--warning)",
  stopped: "var(--text-muted)",
};

/**
 * What a tree node needs to offer "split off" — one object, so the recursion
 * passes it down whole.
 */
interface TreeSplitOff {
  onDetach: (chatId: string, chatName: string) => void;
  /** A split-off of this chat is in flight. */
  isDetaching: (chatId: string) => boolean;
  /**
   * A multi-select is live in the list. The menu acts on one chat, so it is
   * not offered (and an open one closes) while a gesture aimed at several is
   * under way — the same rule ChatListItem's kebab follows.
   */
  selectionActive: boolean;
}

/**
 * What a tree node needs to offer per-child archive. Shaped like
 * {@link TreeSplitOff}, and for the same reason.
 */
interface TreeChildArchive {
  onSetArchived: (chatId: string, archived: boolean, chatName: string) => void;
  /** Whether archived children render at all; see `Props.showArchivedChildren`. */
  showArchived: boolean;
  /** As for split-off: no single-chat menu while a multi-select is live. */
  selectionActive: boolean;
}

/** One MenuRow plus padding — the tree menu's height per entry it holds. */
const TREE_MENU_ESTIMATED_HEIGHT = 60;
const TREE_MENU_ROW_HEIGHT = 44;
const TREE_MENU_WIDTH = 240;

/** A tree row's left border — the open chat's highlight bar, transparent otherwise. */
const TREE_ROW_BORDER = 3;
/**
 * Where the depth-0 chevron starts, from the row's outer edge: the group
 * card's chevron column (its button's left padding), so the card's fold and
 * the root row's fold line up.
 */
const TREE_CHEVRON_LEFT = 8;
/** The chevron's box, which the leaf connector is centred in. */
const TREE_CHEVRON_BOX = 12;
/** Indent per depth. */
const TREE_INDENT = 14;
/** The gap between a tree row's slot and its link — which a toggle reaches across, too. */
const TREE_ROW_GAP = 6;
/**
 * The root row's toggle on touch, from the row's inner edge: across the
 * status-dot column as well, up to the provider badge. On a flat tree it is
 * the one fold there is, so it gets the widest target the row has.
 */
const TREE_ROOT_TOUCH_TARGET = 36;
/** Where the tree's trunk runs: under the centre of the root row's chevron, from the row's inner edge. */
const TREE_TRUNK_X = TREE_CHEVRON_LEFT - TREE_ROW_BORDER + TREE_CHEVRON_BOX / 2;

function TreeNodeRow({
  node,
  depth,
  activeChatId,
  onNavigate,
  splitOff,
  childArchive,
  underArchived = false,
  trunk,
  isRunning,
  isAwaiting,
  isAwaitingBelow,
  foldAsides = true,
  liveChatIds,
  treeCollapse,
  isMobile = false,
}: {
  node: ChatTreeNode;
  depth: number;
  activeChatId?: string;
  onNavigate: (chatId: string) => void;
  splitOff?: TreeSplitOff;
  childArchive?: TreeChildArchive;
  /** An ancestor of this node is an archived child: it goes (or fades) with it. */
  underArchived?: boolean;
  /** Whether a chat has a live session — the folded asides' running dot. Falls back to the tree's own status. */
  isRunning?: (chatId: string) => boolean;
  /** See `Props.isAwaiting`. */
  isAwaiting?: (chatId: string) => boolean;
  /** See `Props.isAwaitingBelow`. */
  isAwaitingBelow?: (chatId: string) => boolean;
  /** See `Props.foldAsides`: off while a search is up. */
  foldAsides?: boolean;
  /** See `Props.liveChatIds`: the live asides, which are nodes rather than counts. */
  liveChatIds?: ReadonlySet<string>;
  /** Which nodes are folded; absent, nothing is collapsible. */
  treeCollapse?: ChatTreeCollapse;
  /** `useIsMobile()`, read once by the list: the root row's toggle is wider on touch. */
  isMobile?: boolean;
  /**
   * Where this row meets the trunk: "through" for a row the trunk passes (a
   * top-level child before the last, and every row under one), "end" for the
   * last top-level child, where it stops; absent below that child and at the root.
   */
  trunk?: "through" | "end";
}) {
  const [menu, setMenu] = useState<{ position: PopupMenuPosition; openedByTouch: boolean } | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  /** Where a right-click put the pointer; a long press and the keyboard fall back to the row. */
  const pointerAt = useRef<{ x: number; y: number } | null>(null);
  /** The kind of the last pointer pressed on the row — a touch-opened menu gets a grace period. */
  const lastPointerType = useRef<string>("mouse");
  const isActive = node.chatId === activeChatId;
  const time = new Date(node.updatedAt).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const folderName = node.folder?.split("/").pop() || node.folder;
  const label = node.title || folderName;
  // A node at depth > 0 is attached by its parent pointer (see buildChatTree),
  // so it has one; a native Codex subagent's is inferred and cannot be cleared.
  const splittable = !!splitOff && depth > 0 && !node.nativeAgent && !splitOff.selectionActive;
  const detaching = !!splitOff?.isDetaching(node.chatId);
  // Children only — a root's archive is its card's, offered on the group row.
  // Not a native Codex subagent: read-only here, and the server refuses it.
  const archivedChild = depth > 0 && node.childArchived === true;
  const archivable = !!childArchive && depth > 0 && !node.nativeAgent && !childArchive.selectionActive;
  const hasMenu = splittable || archivable;

  // A selection starting closes an open menu — adjusted during render rather
  // than in an effect, so the stale menu never paints.
  if (menu && !hasMenu) setMenu(null);

  const openMenu = (at: { x: number; y: number } | null) => {
    const rect = rowRef.current?.getBoundingClientRect();
    const point = at ?? { x: (rect?.left ?? 0) + 24, y: rect?.bottom ?? 0 };
    setMenu({
      position: placePopupMenu({
        x: point.x,
        below: point.y,
        align: "left",
        estimatedHeight: TREE_MENU_ESTIMATED_HEIGHT + (splittable && archivable ? TREE_MENU_ROW_HEIGHT : 0),
        width: TREE_MENU_WIDTH,
      }),
      openedByTouch: lastPointerType.current !== "mouse",
    });
  };
  const { handlers: pressHandlers, consumeClickSuppression } = useLongPress({
    onLongPress: () => {
      const at = pointerAt.current;
      pointerAt.current = null;
      openMenu(at);
    },
  });
  const menuProps = hasMenu
    ? {
        ...pressHandlers,
        onPointerDownCapture: (e: React.PointerEvent) => {
          lastPointerType.current = e.pointerType || "mouse";
          pressHandlers.onPointerDownCapture(e);
        },
        onContextMenu: (e: React.MouseEvent) => {
          // A keyboard-raised contextmenu reports (0, 0): open at the row.
          pointerAt.current = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null;
          pressHandlers.onContextMenu(e);
        },
        onKeyDown: (e: React.KeyboardEvent) => {
          // The row's own keys only: the menu is portaled, but its events
          // still bubble through the React tree to here.
          if (e.target !== e.currentTarget) return;
          if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
            e.preventDefault();
            lastPointerType.current = "mouse";
            openMenu(null);
          }
        },
      }
    : {};

  const visibility: TreeVisibility = {
    showArchived: !!childArchive?.showArchived,
    activeChatId,
    foldAsides,
    // The very set the rows fold by, so the row's aside count and the tree's
    // nodes never both claim one aside (see `isFoldedAside`). Absent, every
    // aside folds here as it does in the rows.
    isLive: liveChatIds && ((chatId) => liveChatIds.has(chatId)),
  };
  // Hidden archived children (and their whole subtrees) never reach here:
  // the parent renders only `visibleChildren`, which drops them — except the
  // one holding the open chat (the dim makes the same exemption).
  // What its children inherit: they are under an archived child too.
  const childrenUnderArchived = underArchived || archivedChild;
  // Faded with an archived ancestor as well as for its own flag, so a shown
  // archived subtree reads as one archived thing.
  const faded = (archivedChild || underArchived) && !isActive;
  // Asides are folded into this row (see `Row.asideCount`) — `foldedAsideChildren`.
  const asideNodes = foldedAsideChildren(node, visibility);
  const asideAttention = sumAttention(asideNodes.map((child) => nodeSignals(child, nodeIsRunning(child, isRunning), isAwaiting?.(child.chatId))));
  const children = visibleChildren(node, childrenUnderArchived, visibility);
  // Any node with rows to hide gets a toggle — the root's own row included.
  // The group card above folds the WHOLE tree, root row and all; the root's
  // toggle keeps the root row on screen and folds what hangs off it, which in
  // a flat tree (root plus direct children, the usual shape) is the only fold
  // there is. They are different folds, stored apart: see
  // `CHAT_TREE_CARDS_EXPANDED_KEY`.
  const collapsible = !!treeCollapse && children.length > 0;
  // A fold never hides the open chat: a node above it renders expanded while
  // it is open, without touching the stored fold — the same exemption the
  // archived-child filter makes. Its toggle is disabled meanwhile, since a
  // click could not visibly do anything.
  const holdsOpen = collapsible && node.chatId !== activeChatId && treeContains(node, activeChatId);
  const storedCollapsed = collapsible && treeCollapse.isCollapsed(node.chatId);
  const collapsed = storedCollapsed && !holdsOpen;
  const running = nodeIsRunning(node, isRunning);
  // Yellow if this chat, or anything at any depth below it (hidden, archived
  // and folded-aside children included), is blocked on the user: a question
  // deep in a tree shows on every ancestor up to the root. Outranks working.
  const waitingHere = nodeIsWaiting(node, isAwaiting);
  const waitingBelow = !waitingHere && (!!isAwaitingBelow?.(node.chatId) || subtreeWaiting(node, isAwaiting));
  const waiting = waitingHere || waitingBelow;
  // Only while collapsed: expanded, the children's own dots are on screen,
  // and a summary beside them would say the same thing twice.
  const hidden = collapsed ? attentionBelow(node, childrenUnderArchived, visibility, isRunning, isAwaiting) : NO_ATTENTION;
  // The running count shows as a number; the rest (summoned, waiting, unread)
  // as the one most pressing dot, as on an aside count.
  const hiddenAttention = { ...hidden, running: 0 };
  const hiddenAttentionText = attentionSuffix(hiddenAttention).slice(2);
  // How many rows the fold hides: shown on a folded node even when nothing
  // under it is working, so a fold never reads as a leaf. The root's toggle
  // names it expanded too ("Hide the 10 chats under …").
  const rowsBelow = collapsible && (collapsed || depth === 0) ? countRowsBelow(node, childrenUnderArchived, visibility) : 0;
  const hiddenRows = collapsed ? rowsBelow : 0;
  const nodeName = `${node.role ? `${label} (${node.role})` : label}${archivedChild ? " — archived" : ""}${waitingHere ? " — waiting for your answer" : running ? " — working" : ""}${waitingBelow ? " — a chat below is waiting for your answer" : ""}${
    hiddenRows > 0 ? `, ${hiddenRows} hidden` : ""
  }${hidden.running > 0 ? `, ${hidden.running} working below` : ""}${hiddenAttentionText ? `, ${hiddenAttentionText} below` : ""}`;
  // The root's toggle says what it does to the rows below, so it does not
  // announce the same "Collapse <title>" as the card toggle right above it,
  // which folds the whole tree.
  const chats = `${rowsBelow} chat${rowsBelow === 1 ? "" : "s"}`;
  const toggleName = depth === 0 ? `${collapsed ? "Show" : "Hide"} the ${chats} under "${label}"` : `${collapsed ? "Expand" : "Collapse"} "${label}"`;

  // The toggle's slot. Every node gets one, so sibling titles line up whether
  // or not they have children: a node with rows to hide shows its chevron
  // there, a leaf below the root the tree's "—" connector, both in the 12px
  // box at the slot's right edge so they share a column per depth. That box
  // sits at `TREE_CHEVRON_LEFT + depth * TREE_INDENT` from the row's edge —
  // at depth 0 that is the group card's own chevron column.
  //
  // The slot IS the row's indent: it starts at the row's left edge and spans
  // its full height, and a toggle reaches across the gap after it too (its
  // negative margin cancels the extra width, so nothing moves). The target is
  // the whole strip left of the status dot — as wide as the row allows without
  // making it any taller.
  const slotWidth = TREE_CHEVRON_LEFT - TREE_ROW_BORDER + depth * TREE_INDENT + TREE_CHEVRON_BOX;
  // How far the toggle reaches past its slot: the gap, or on touch at the
  // root, across the status dot too. Given back in negative margin, so
  // nothing moves; drawn above the link so that strip taps the toggle.
  // Not while disabled (it holds the open chat): a dead button over the
  // status-dot strip would swallow taps meant for the row.
  const toggleReach = depth === 0 && isMobile && !holdsOpen ? TREE_ROOT_TOUCH_TARGET - slotWidth : TREE_ROW_GAP;
  // Faded like an archived row in the list, unless it is the open chat — the
  // same exemption ChatListItem makes for the open row. On the link and the
  // slot beside it, not their wrapper, which also paints the active highlight.
  const dimClass = faded ? "chatlist-item-dimmed" : undefined;

  return (
    <>
      <div
        style={{
          display: "flex",
          alignItems: "stretch",
          gap: TREE_ROW_GAP,
          paddingRight: 14,
          background: isActive ? "var(--chatlist-item-active-bg)" : "transparent",
          borderLeft: `${TREE_ROW_BORDER}px solid ${isActive ? "var(--chatlist-item-active-border)" : "transparent"}`,
          borderBottom: "1px solid var(--chatlist-item-border)",
          minWidth: 0,
          position: "relative",
        }}
      >
        {/* The tree's trunk, from under the root's chevron down to the root's
            last child, meeting each top-level child's connector — so the root
            row reads as the first line of one list rather than as a second
            header under the card. It passes the rows under earlier children
            and ends at the last one's connector. */}
        {trunk && (
          <span
            aria-hidden
            data-testid="tree-trunk"
            style={{
              position: "absolute",
              left: TREE_TRUNK_X,
              top: 0,
              bottom: trunk === "end" ? "50%" : -1,
              width: 1,
              background: "var(--chatlist-tree-line)",
              pointerEvents: "none",
            }}
          />
        )}
        {/* A top-level child with its own chevron gets the same short
            connector from the trunk as a leaf, up to the chevron. */}
        {depth === 1 && collapsible && (
          <span
            aria-hidden
            data-testid="tree-trunk-branch"
            style={{
              position: "absolute",
              left: TREE_TRUNK_X,
              top: "50%",
              width: slotWidth - TREE_CHEVRON_BOX - TREE_TRUNK_X,
              height: 1,
              background: "var(--chatlist-tree-line)",
              pointerEvents: "none",
            }}
          />
        )}
        {collapsible ? (
          // A sibling of the link, not inside it: a button nested in a
          // `role="link"` is an interactive element inside another, and its
          // press would start the row's long-press timer.
          <button
            type="button"
            data-testid="tree-node-toggle"
            className={dimClass}
            aria-expanded={!collapsed}
            aria-label={`${toggleName}${holdsOpen ? " (holds the open chat)" : ""}`}
            title={holdsOpen ? `"${label}" holds the open chat` : toggleName}
            disabled={holdsOpen}
            onClick={(e) => {
              e.stopPropagation();
              treeCollapse.toggle(node.chatId);
            }}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              boxSizing: "border-box",
              width: slotWidth + toggleReach,
              marginRight: -toggleReach,
              flexShrink: 0,
              padding: `0 ${toggleReach}px 0 0`,
              position: "relative",
              zIndex: holdsOpen ? undefined : 1,
              // Still a disabled button to assistive tech; taps pass through.
              pointerEvents: holdsOpen ? "none" : undefined,
              background: "none",
              border: "none",
              color: "var(--chatlist-icon)",
              cursor: holdsOpen ? "default" : "pointer",
              opacity: holdsOpen ? 0.5 : undefined,
            }}
          >
            {collapsed ? <ChevronRight size={TREE_CHEVRON_BOX} aria-hidden /> : <ChevronDown size={TREE_CHEVRON_BOX} aria-hidden />}
          </button>
        ) : (
          <span
            aria-hidden
            className={dimClass}
            data-testid="tree-node-slot"
            style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", width: slotWidth, flexShrink: 0 }}
          >
            {/* Centred in the chevron's 12px box, so the two share a column.
                The root has no parent to connect to: an empty slot. */}
            {/* A top-level child's reaches back to the trunk. */}
            {depth > 0 && (
              <span
                style={{
                  // Its right end stays at the chevron column (1px margin).
                  width: depth === 1 ? slotWidth - 1 - TREE_TRUNK_X : 10,
                  height: 1,
                  margin: "0 1px",
                  background: "var(--chatlist-tree-line)",
                }}
              />
            )}
          </span>
        )}
        <div
          ref={rowRef}
          data-testid="chat-tree-node"
          data-chat-id={node.chatId}
          data-child-archived={archivedChild || undefined}
          className={dimClass}
          onClick={() => {
            // The click a long press or right-click leaves behind opens the
            // menu, not the chat.
            if (hasMenu && consumeClickSuppression()) return;
            onNavigate(node.chatId);
          }}
          {...menuProps}
          // Focusable so the keyboard can reach the context menu, and so Enter
          // opens the chat the way a click does. A link, not a treeitem: what
          // the row does is navigate, and nothing around it is tree markup (the
          // group header and these rows are plain divs), so a lone treeitem
          // would announce a structure that is not there. Named by its title —
          // the badges and timestamp inside would make a noisy computed name.
          role="link"
          tabIndex={0}
          aria-label={nodeName}
          onKeyUp={(e) => {
            // Not a keyup bubbling out of the (portaled) menu — Enter on its item.
            if (e.key === "Enter" && e.target === e.currentTarget) onNavigate(node.chatId);
          }}
          aria-haspopup={hasMenu ? "menu" : undefined}
          title={label}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flex: 1,
            padding: "6px 0",
            cursor: "pointer",
            minWidth: 0,
            // A long press opens our menu; without these iOS selects the title
            // and raises its own callout over it. Not `touch-action: none` —
            // see useLongPress.
            userSelect: hasMenu ? "none" : undefined,
            WebkitTouchCallout: hasMenu ? "none" : undefined,
          }}
        >
          {waiting ? (
            // Yellow: this chat, or one under it, has a question for the user.
            <span
              data-testid="tree-node-waiting"
              title={waitingHere ? `Status: ${WAITING_LABEL.toLowerCase()}` : "Status: a chat below is waiting for your answer"}
              style={{ display: "flex", flexShrink: 0 }}
            >
              <RunningDot tone="waiting" />
            </span>
          ) : running ? (
            // The live, glowing dot every other sidebar row uses for a working
            // chat — so a working child reads as working, not as the plain
            // status dot's snapshot of it.
            <span title="Status: working" style={{ display: "flex", flexShrink: 0 }}>
              <RunningDot />
            </span>
          ) : (
            <span
              title={`Status: ${node.nativeAgent?.lifecycle ?? node.status}`}
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                flexShrink: 0,
                background: STATUS_DOT[node.status] || "var(--text-muted)",
              }}
            />
          )}
          <ProviderBadge provider={node.provider === "claude-code" ? undefined : node.provider} compact />
          {node.role && <ChatRoleBadge role={node.role} />}
          <AsideCount count={asideNodes.length} attention={asideAttention} />
          <span
            style={{
              fontSize: 13,
              fontWeight: 500,
              color: "var(--chatlist-item-title-text)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
              flex: 1,
            }}
          >
            {node.title || folderName}
            {node.nativeAgent && <small title={node.nativeAgent.controlNote}> · {node.nativeAgent.lifecycle} · read-only</small>}
          </span>
          {/* What the fold hides — after the title, so collapsing does not
              push the title right, and where the group card puts its count. */}
          {hiddenRows > 0 && (
            <span
              data-testid="subtree-hidden-count"
              title={`${hiddenRows} hidden`}
              style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", flexShrink: 0, whiteSpace: "nowrap" }}
            >
              +{hiddenRows}
            </span>
          )}
          {hiddenAttentionText && (
            <span data-testid="subtree-attention" title={`${hiddenAttentionText} below`} style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
              <AsideAttentionDot attention={hiddenAttention} />
            </span>
          )}
          {hidden.running > 0 && (
            <RunningCount count={hidden.running} label={`${hidden.running} working below`} testId="subtree-running" style={{ fontSize: 11, fontWeight: 600 }} />
          )}
          {/* A glyph as well as the fade — opacity alone is not a state. */}
          {archivedChild && (
            <span title="Archived" style={{ display: "flex", flexShrink: 0, color: "var(--chatlist-icon)" }}>
              <Archive size={11} aria-hidden />
            </span>
          )}
          <span style={{ fontSize: 10, color: "var(--chatlist-item-time-text)", flexShrink: 0, whiteSpace: "nowrap" }}>{time}</span>
        </div>
      </div>
      {/* The context menu: right-click on desktop, long press on touch,
          Shift+F10 / the Menu key from the keyboard. Its entries are "split
          off" and per-child archive, so it is wired only on nodes that offer
          at least one. */}
      {menu && hasMenu && (
        <PopupMenu
          position={menu.position}
          onClose={() => setMenu(null)}
          label={`Actions for ${label}`}
          minWidth={TREE_MENU_WIDTH}
          openedByTouch={menu.openedByTouch}
          triggerRef={rowRef}
        >
          {archivable && (
            <MenuRow
              icon={archivedChild ? <ArchiveRestore size={16} /> : <Archive size={16} />}
              label={archivedChild ? "Unarchive" : "Archive"}
              title={
                archivedChild
                  ? `Unarchive "${label}" — it returns to this tree`
                  : node.children.length > 0
                    ? `Archive "${label}" and the chats under it — they leave this tree until archived chats are shown`
                    : `Archive "${label}" — it leaves this tree until archived chats are shown`
              }
              onClick={() => {
                setMenu(null);
                childArchive!.onSetArchived(node.chatId, !archivedChild, label);
              }}
            />
          )}
          {splittable && (
            <MenuRow
              icon={<Unlink size={16} />}
              label={detaching ? SPLIT_OFF_PENDING_LABEL : SPLIT_OFF_LABEL}
              title={SPLIT_OFF_TITLE}
              disabled={detaching}
              onClick={() => {
                setMenu(null);
                splitOff!.onDetach(node.chatId, label);
              }}
            />
          )}
        </PopupMenu>
      )}
      {!collapsed &&
        children.map((child, i) => (
          <TreeNodeRow
            key={child.chatId}
            node={child}
            depth={depth + 1}
            trunk={depth === 0 ? (i === children.length - 1 ? "end" : "through") : trunk === "through" ? "through" : undefined}
            activeChatId={activeChatId}
            onNavigate={onNavigate}
            splitOff={splitOff}
            childArchive={childArchive}
            underArchived={childrenUnderArchived}
            isRunning={isRunning}
            isAwaiting={isAwaiting}
            isAwaitingBelow={isAwaitingBelow}
            foldAsides={foldAsides}
            liveChatIds={liveChatIds}
            treeCollapse={treeCollapse}
            isMobile={isMobile}
          />
        ))}
    </>
  );
}

export default function ChatTreeList({
  chats,
  refreshToken,
  activeChatId,
  onChatClick,
  onDelete,
  onToggleBookmark,
  onTogglePin,
  onEditTitle,
  cardMenuFor,
  sessionStatusFor,
  isAwaiting,
  isAwaitingBelow,
  isDimmed,
  selectionFor,
  spaceChipFor,
  onMoveToSpace,
  onMoveToFolder,
  onDetach,
  detachingIds,
  onSetChildArchived,
  showArchivedChildren = false,
  foldAsides = true,
  liveChatIds,
}: Props) {
  const navigate = useNavigate();
  const [trees, setTrees] = useState<Record<string, ChatTreeResponse>>({});
  /** Groups with a fetch in flight and no tree to show meanwhile — their chevron spins. */
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set());
  /** Groups whose last fetch failed with no tree in hand; they render folded until clicked. */
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());

  // Group loaded chats by lineage root, preserving the server's recency order:
  // each group appears at the position of its most recently updated member,
  // fronted by its root where that chat is loaded. See `buildRows`.
  const rows = useMemo(() => buildRows(chats, activeChatId, foldAsides, liveChatIds), [chats, activeChatId, foldAsides, liveChatIds]);
  // Each group is filed as one row — see `sectionRows`.
  const sections = useMemo(() => sectionRows(rows), [rows]);

  /** Collapse state for those headers, persisted via localStorage. */
  const sectionExpansion = useChatSectionExpansion();
  /** Collapse state for the nodes inside expanded trees, persisted likewise. */
  const treeCollapse = useChatTreeCollapse();
  /** Which top-level tree cards are open. Cards start closed. */
  const cardExpansion = useChatTreeCardExpansion();
  const isMobile = useIsMobile();

  /**
   * The trees this render wants fetched: every group row actually on screen
   * (not under a folded section header) whose card is not folded, with the
   * signature its fetched tree must match.
   *
   * A tree not yet in hand is fetched at once. One in hand is refetched only
   * at a refresh (`refreshToken`, bumped on every chat-list load) — never in
   * between, so an optimistic edit to the tree (child archive) is not
   * clobbered by a snapshot taken before the server had it — and then only if
   * it could have changed. That second condition keeps open cards cheap: the
   * refresh fires every 15 seconds while any session is active, and
   * refetching every open tree each time would be one request per card per
   * tick. A refresh refetches:
   *
   * - an idle tree when its signature moved: one of its LOADED members joined
   *   or left, or changed `updated_at`/metadata (title, status, read mark,
   *   archive flag), or a live session started or stopped on one. The list
   *   carries the members of an on-screen group (`includeLineage`) — except
   *   those its filters leave out, triggered children above all, since the
   *   append re-applies `excludeTriggered`. Those never reach the signature;
   *   a change on one is caught by the rule below while it is working, and
   *   otherwise when it moves its parent (a spawn or a result written back
   *   updates the parent, which is loaded).
   * - a tree whose snapshot shows live work the list cannot see (a node the
   *   server reports ongoing or waiting — a native sub-agent at work among
   *   them, which is never in the list) every time, as every expanded tree
   *   used to be.
   *
   * At most {@link TREE_FETCH_CONCURRENCY} tree requests are in flight; the
   * rest queue and start top of the list first, so a long list (a bookmarked
   * or filtered view loads every match) does not stall other requests.
   */
  const wanted: { rootKey: string; chatId: string; sig: string; live: boolean }[] = [];
  for (const section of sections ?? [{ key: null, items: rows }]) {
    if (section.key !== null && !sectionExpansion.isExpanded(section.key)) continue;
    for (const row of section.items) {
      if (!row.isGroup || !cardExpansion.isExpanded(row.rootKey)) continue;
      const tree = trees[row.rootKey];
      const sig = [...row.members, ...row.foldedAsides]
        .map(
          (c) =>
            `${c.id}\u0001${c.updated_at}\u0001${c.metadata ?? ""}\u0001${sessionStatusFor(c.id)?.active ? 1 : 0}\u0001${isAwaiting?.(c.id) ? 1 : 0}${isAwaitingBelow?.(c.id) ? 1 : 0}`,
        )
        .sort()
        .join("\u0002");
      wanted.push({ rootKey: row.rootKey, chatId: row.chat.id, sig, live: !!tree && treeShowsLiveWork(tree.tree) });
    }
  }
  // Which groups are wanted, not their signatures: a moved signature is acted
  // on at the next refresh, not the moment it moves.
  const wantedKey = wanted.map((w) => `${w.rootKey}\u0003${w.chatId}`).join("\u0004");
  const wantedRef = useRef(wanted);
  /** The signature of the tree in hand, in flight or queued, per group. */
  const fetchedSig = useRef(new Map<string, string>());
  /**
   * Groups with a tree in hand, kept in step with `trees` synchronously (a
   * ref of the state would lag a commit behind a response landing).
   */
  const inHand = useRef(new Set<string>());
  /**
   * Groups whose current fetch is a retry the user clicked for, after a
   * failure. If that fails too, the card is closed and forgotten (see the
   * `.catch` below).
   */
  const retrying = useRef(new Set<string>());
  /** Per-group request counter, so only the latest response for a group lands. */
  const fetchSeq = useRef(new Map<string, number>());
  /** Fetches waiting for a slot, by group; started in list order. */
  const queue = useRef(new Map<string, { chatId: string; order: number }>());
  /** The request in flight per group, so a fold, a newer request or an unmount can abort it. */
  const controllers = useRef(new Map<string, AbortController>());
  const active = useRef(0);
  /** The refresh the fetch effect last ran for — tells a refresh pass from any other. */
  const lastPassToken = useRef(refreshToken);
  const mounted = useRef(true);
  // Declared before the fetch effect so the ref is current when it runs.
  useEffect(() => {
    wantedRef.current = wanted;
  });
  useEffect(() => {
    mounted.current = true;
    const fetched = fetchedSig.current;
    const held = inHand.current;
    const waiting = queue.current;
    const inFlight = controllers.current;
    const seqs = fetchSeq.current;
    const retries = retrying.current;
    return () => {
      mounted.current = false;
      // A remount's fetch is not one the user clicked to retry.
      retries.clear();
      // Abort what is in flight and forget what was never answered, so a
      // remount (StrictMode's included) fetches it again instead of waiting
      // on a request that is gone.
      //
      // StrictMode remounts the SAME instance, so these refs survive: bump
      // each aborted request's sequence too, or its rejection — landing after
      // the remount, before the fresh request (still queued behind it for a
      // slot) has taken a new sequence — would pass as current and mark the
      // card failed. The orphan still releases its slot once, in its own
      // `finally`, which then starts the queued replacement.
      for (const [rootKey, controller] of inFlight) {
        controller.abort();
        seqs.set(rootKey, (seqs.get(rootKey) ?? 0) + 1);
        if (!held.has(rootKey)) fetched.delete(rootKey);
      }
      inFlight.clear();
      for (const rootKey of waiting.keys()) if (!held.has(rootKey)) fetched.delete(rootKey);
      waiting.clear();
    };
  }, []);

  const settle = useCallback((set: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>, rootKey: string, on: boolean) => {
    set((prev) => {
      if (prev.has(rootKey) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(rootKey);
      else next.delete(rootKey);
      return next;
    });
  }, []);

  /** Start queued fetches, top of the list first, while slots are free. */
  const pump = useCallback(() => {
    const run = () => {
      while (active.current < TREE_FETCH_CONCURRENCY && queue.current.size > 0) {
        let next: [string, { chatId: string; order: number }] | undefined;
        for (const entry of queue.current) if (!next || entry[1].order < next[1].order) next = entry;
        const [rootKey, { chatId }] = next!;
        queue.current.delete(rootKey);
        const seq = (fetchSeq.current.get(rootKey) ?? 0) + 1;
        fetchSeq.current.set(rootKey, seq);
        active.current++;
        const current = () => mounted.current && fetchSeq.current.get(rootKey) === seq;
        // A newer request for the group supersedes this one's predecessor.
        controllers.current.get(rootKey)?.abort();
        const controller = new AbortController();
        controllers.current.set(rootKey, controller);
        // Our own timer rather than `AbortSignal.timeout`: it releases the
        // slot even if the request ignores the signal, and fake timers drive it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Timed out loading the chat tree"));
            controller.abort();
          }, TREE_FETCH_TIMEOUT_MS);
        });
        // Any member id resolves to the same tree — the server walks to the root.
        Promise.race([getChatTree(chatId, undefined, controller.signal), timedOut])
          .then((tree) => {
            if (!current() || !fetchedSig.current.has(rootKey)) return;
            inHand.current.add(rootKey);
            setTrees((prev) => ({ ...prev, [rootKey]: tree }));
            settle(setFailed, rootKey, false);
            retrying.current.delete(rootKey);
          })
          .catch(() => {
            // The chat may have no stored record, or the request failed. Keep any
            // tree already shown — checked NOW, not when the fetch started: an
            // earlier fetch may have been superseded before it landed. With none,
            // the card renders folded (without touching the stored fold) and a
            // click retries. Not retried on its own until the group changes, so a
            // chat with no record is not re-requested on every poll.
            //
            // The first failure keeps the card saved as open: it may be
            // transient, and should not forget the user's choice. A retry the
            // user clicked for that fails again closes the card and drops it
            // from the saved set, so a card that cannot load rests closed
            // instead of costing a request on every page load.
            if (!current() || !fetchedSig.current.has(rootKey) || inHand.current.has(rootKey)) return;
            if (retrying.current.delete(rootKey)) {
              closeChatTreeCard(rootKey);
              return;
            }
            settle(setFailed, rootKey, true);
          })
          .finally(() => {
            clearTimeout(timer);
            if (controllers.current.get(rootKey) === controller) controllers.current.delete(rootKey);
            active.current--;
            if (mounted.current && fetchSeq.current.get(rootKey) === seq) settle(setLoading, rootKey, false);
            if (mounted.current) run();
          });
      }
    };
    run();
  }, [settle]);

  const fetchTree = useCallback(
    (rootKey: string, chatId: string, sig: string, order: number) => {
      fetchedSig.current.set(rootKey, sig);
      // No spinner over a tree already on screen — it stays put and swaps content.
      if (!inHand.current.has(rootKey)) settle(setLoading, rootKey, true);
      queue.current.set(rootKey, { chatId, order });
      pump();
    },
    [settle, pump],
  );

  // Fetch what is wanted and missing, and at a refresh what is stale; forget
  // what is no longer wanted (folded, under a folded section, or out of the
  // loaded window) so showing it again refetches instead of flashing a
  // snapshot from minutes ago.
  //
  // Only a refresh pass refetches a tree in hand. This effect also runs when
  // the set of wanted groups changes (another card or section folded, more
  // chats loaded), and a signature that moved by then may be an optimistic
  // edit the server has not answered yet.
  useEffect(() => {
    const isRefresh = refreshToken !== lastPassToken.current;
    lastPassToken.current = refreshToken;
    const want = new Map(wantedRef.current.map((w, order) => [w.rootKey, { ...w, order }]));
    const gone = [...fetchedSig.current.keys()].filter((rootKey) => !want.has(rootKey));
    if (gone.length > 0) {
      for (const rootKey of gone) {
        // `fetchSeq` is kept: it must only grow, or a response still in
        // flight from before the fold could pass for a later request's.
        fetchedSig.current.delete(rootKey);
        inHand.current.delete(rootKey);
        retrying.current.delete(rootKey);
        queue.current.delete(rootKey);
        controllers.current.get(rootKey)?.abort();
        controllers.current.delete(rootKey);
      }
      setTrees((prev) => {
        if (!gone.some((rootKey) => rootKey in prev)) return prev;
        const next = { ...prev };
        for (const rootKey of gone) delete next[rootKey];
        return next;
      });
      const drop = (prev: ReadonlySet<string>) => (gone.some((k) => prev.has(k)) ? new Set([...prev].filter((k) => !gone.includes(k))) : prev);
      setFailed(drop);
      setLoading(drop);
    }
    for (const { rootKey, chatId, sig, live, order } of want.values()) {
      // A fetch still waiting for a slot takes the group's current place: the
      // list may have reordered since it queued.
      const queued = queue.current.get(rootKey);
      // A click's retry (order -1) keeps its place at the front.
      if (queued && queued.order !== -1) queued.order = order;
      const held = fetchedSig.current.get(rootKey);
      if (held !== undefined && !(isRefresh && (held !== sig || live))) continue;
      fetchTree(rootKey, chatId, sig, order);
    }
  }, [wantedKey, refreshToken, fetchTree]);

  const toggleExpand = useCallback(
    (rootKey: string, representativeChatId: string, shownExpanded: boolean) => {
      if (cardExpansion.isExpanded(rootKey) && !shownExpanded) {
        // Shown folded only because its fetch failed: retry, leaving the
        // card in the saved open set — unless the retry fails too.
        const w = wantedRef.current.find((x) => x.rootKey === rootKey);
        retrying.current.add(rootKey);
        setFailed((prev) => {
          const next = new Set(prev);
          next.delete(rootKey);
          return next;
        });
        fetchTree(rootKey, representativeChatId, w?.sig ?? "", -1);
        return;
      }
      cardExpansion.toggle(rootKey);
    },
    [cardExpansion, fetchTree],
  );
  const handleNavigate = useCallback((chatId: string) => navigate(`/chat/${chatId}`), [navigate]);
  const isRunning = (chatId: string) => !!sessionStatusFor(chatId)?.active;
  const awaiting = (chatId: string) => !!isAwaiting?.(chatId);
  const awaitingBelow = (chatId: string) => !!isAwaitingBelow?.(chatId);

  // Selection mode is list-wide, so any row's props answer it.
  const selectionActive = rows.length > 0 && !!selectionFor?.(rows[0].chat).selectionMode;
  const splitOff: TreeSplitOff | undefined = onDetach ? { onDetach, isDetaching: (chatId) => !!detachingIds?.has(chatId), selectionActive } : undefined;

  /**
   * Flip the node in every fetched tree that holds it, then ask the list to
   * write it. Optimistic because the alternative is the node sitting there
   * until the refetch `load` triggers lands; flipped back if the write fails.
   */
  const setNodeArchived = useCallback((chatId: string, archived: boolean) => {
    setTrees((prev) => {
      let changed = false;
      const next: Record<string, ChatTreeResponse> = {};
      for (const [key, tree] of Object.entries(prev)) {
        const node = withNodeChildArchived(tree.tree, chatId, archived);
        if (node !== tree.tree) changed = true;
        next[key] = node === tree.tree ? tree : { ...tree, tree: node };
      }
      return changed ? next : prev;
    });
  }, []);
  const childArchive: TreeChildArchive | undefined = onSetChildArchived
    ? {
        onSetArchived: (chatId, archived, chatName) => {
          setNodeArchived(chatId, archived);
          void onSetChildArchived(chatId, archived, chatName).then((ok) => {
            if (!ok) setNodeArchived(chatId, !archived);
          });
        },
        showArchived: showArchivedChildren,
        selectionActive,
      }
    : undefined;

  /**
   * Running CHATS in a section, every LOADED member of every group — not rows,
   * as `section.count` is. Loaded, the same qualifier as `Row.pinnedMembers`
   * and `groupSessionStatus`: a member not in the `chats` prop has no row
   * and is not counted. A group row's badge says only "active somewhere in
   * here" (`groupSessionStatus` below); the header is where a tree with three
   * agents working reads as three. Folded asides count: they are agents
   * working too, just not rows.
   */
  const runningIn = (section: ChatSection<Row>) =>
    section.items.reduce((n, row) => n + [...row.members, ...row.foldedAsides].filter((member) => sessionStatusFor(member.id)?.active).length, 0);

  /**
   * Whether a row's dot is yellow: any chat the row stands for is blocked on
   * the user. One rule for the row and for the section header above it, so a
   * header is yellow exactly when a row in its section is.
   *
   * Reads every chat the list holds for the row, folded asides included, plus
   * the server's `awaitingBelow` for a waiting chat the list never loads (a
   * triggered job/agent chat) — the only signal while a card is folded. A
   * group's fetched tree is read too, when there is one, for members the list
   * has not loaded and for its snapshot `waiting` status.
   */
  const rowWaiting = ({ rootKey, isGroup, members, foldedAsides }: Row): boolean => {
    if ([...members, ...foldedAsides].some((member) => awaiting(member.id) || awaitingBelow(member.id))) return true;
    const tree = isGroup ? trees[rootKey] : undefined;
    return !!tree && (nodeIsWaiting(tree.tree, awaiting) || subtreeWaiting(tree.tree, awaiting));
  };

  const renderRow = (row: Row) => {
    const { chat, rootKey, isGroup, members, activity, pinnedMembers, canFile, sidebarFolder, asideCount, asideIds, foldedAsides } = row;
    // What the front chat's asides need shows on their count; the row's own
    // status stays the parent's.
    const asideAttention = sumAttention(foldedAsides.filter((a) => asideIds.includes(a.id)).map((a) => chatSignals(a, isRunning(a.id), awaiting(a.id))));
    /**
     * Pin the chat this row is labelled with; unpin every member holding a pin.
     *
     * Deliberately identical in both branches below. A lone row is the
     * single-element case of the same rule — `pinnedMembers` is `[chat]` when
     * it is pinned — so there is no second semantic to keep in step, which is
     * exactly how the group branch came to be missing this handler entirely.
     */
    const pinProps = {
      pinned: pinnedMembers.length > 0,
      onTogglePin: (next: boolean) => onTogglePin(next ? [chat] : pinnedMembers, next),
    };
    /** Same in both branches, for the same reason. Root-fronted rows only. */
    const folderProps = {
      sidebarFolder,
      onMoveToFolder: onMoveToFolder && canFile ? () => onMoveToFolder(chat, sidebarFolder, pinnedMembers.length > 0) : undefined,
    };

    if (!isGroup) {
      // No `activity`: a lone row stands for one chat, so the roll-up would be
      // that chat's own metadata read back to it. The component's own reading
      // is the definition the roll-up matches, not a second one to keep in
      // step — see `rollUpActivity`. Unless asides are folded into it: then
      // their unread output, summons and waiting jobs are the row's too.
      //
      // The same element tree as a group row below, keyed the same (a lone
      // row's `rootKey` is its chat's id), with holes where the chevron and the
      // expanded tree go. A row turns lone <-> group whenever an aside of it
      // starts or stops (see `Props.liveChatIds`); matching shapes let React
      // keep the `ChatListItem` — its open menu, hover and keyboard focus —
      // across that, instead of remounting it.
      return (
        <div key={rootKey}>
          <div style={{ display: "flex", alignItems: "stretch", minWidth: 0 }}>
            {null}
            <div style={{ flex: 1, minWidth: 0 }}>
              <ChatListItem
                chat={chat}
                isActive={chat.id === activeChatId}
                onClick={() => onChatClick(chat)}
                onDelete={() => onDelete(chat)}
                onToggleBookmark={(bookmarked) => onToggleBookmark(chat, bookmarked)}
                {...pinProps}
                {...folderProps}
                onEditTitle={onEditTitle && (() => onEditTitle(chat))}
                cardMenu={cardMenuFor(chat)}
                spaceChip={spaceChipFor?.(chat)}
                onMoveToSpace={onMoveToSpace && (() => onMoveToSpace(chat))}
                sessionStatus={sessionStatusFor(chat.id)}
                waiting={rowWaiting(row)}
                dimmed={isDimmed?.(chat)}
                activity={foldedAsides.length > 0 ? activity : undefined}
                asideCount={asideCount}
                asideAttention={asideAttention}
                {...selectionFor?.(chat)}
              />
            </div>
          </div>
          {null}
        </div>
      );
    }

    const isExpanded = cardExpansion.isExpanded(rootKey) && !failed.has(rootKey);
    /** Every chat the list holds for this group: what its working signals read. */
    const groupLive = [...members, ...foldedAsides];
    const isLoading = loading.has(rootKey);
    const tree = trees[rootKey];
    /**
     * Active if a session is live ANYWHERE in the group, reported as the first
     * such member's — the badge says web-or-cli, and one row cannot say two
     * things. The root is the member least likely to be running, so reading
     * only the front chat would leave a tree with three agents working in it
     * looking idle.
     *
     * No fallback for the no-active-member case, and none is possible to want:
     * `ChatListItem` reads this prop only as `sessionStatus?.active && …` and
     * `.type` inside that guard, so a status with `active` falsy and no status
     * at all are indistinguishable at the point of use.
     */
    const groupSessionStatus = groupLive.map((member) => sessionStatusFor(member.id)).find((status) => status?.active);
    /**
     * How many of those chats are working — the number beside that dot,
     * expanded or not, as the card-level summary. Chats LOADED in the list
     * only, members plus their folded asides: the same set the section
     * header's `runningIn` counts (so a tree reads the same number in both
     * places) and the same set `groupSessionStatus` reads (so the dot shows
     * exactly when this is at least 1). Live-registry sessions only: a native
     * sub-agent is never in the list or the registry, so one shown working
     * (from the tree snapshot) inside an expanded tree is not in this count.
     */
    const groupRunningCount = groupLive.filter((member) => sessionStatusFor(member.id)?.active).length;

    return (
      <div key={rootKey} style={{ background: isExpanded ? "var(--chatlist-tree-group-bg)" : undefined }}>
        <div style={{ display: "flex", alignItems: "stretch", minWidth: 0 }}>
          <button
            onClick={() => toggleExpand(rootKey, chat.id, isExpanded)}
            title={isExpanded ? "Collapse chat tree" : "Expand chat tree"}
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "Collapse" : "Expand"} "${chatMeta(chat).title || chatMeta(chat).preview || "This chat"}"`}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 2,
              padding: `0 2px 0 ${TREE_CHEVRON_LEFT}px`,
              background: "none",
              border: "none",
              borderBottom: "1px solid var(--chatlist-item-border)",
              color: "var(--chatlist-icon)",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            {isLoading ? (
              <Loader2 size={13} style={{ animation: "spin 1s linear infinite" }} />
            ) : isExpanded ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )}
            <ListTree size={12} />
          </button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <ChatListItem
              chat={chat}
              // The chat being read is somewhere in this tree, and this row is
              // the only row the tree has — highlighting only when the ROOT is
              // open would leave the sidebar with nothing marked at all for
              // every chat one level down. (`faded` keys off this too, so a
              // group on an archived card stops fading the moment you open any
              // member of it.)
              //
              // On an EXPANDED group this deliberately double-highlights: the
              // header lights up and so does `TreeNodeRow`'s node for that same
              // chat. Leave it. They answer different questions — the header
              // says "you are somewhere in this tree", the node says "you are
              // in this exact chat" — and the double is not new here, only more
              // common: the front chat's own node highlighted alongside its
              // header before roots fronted anything.
              isActive={members.some((member) => member.id === activeChatId)}
              onClick={() => onChatClick(chat)}
              onDelete={() => onDelete(chat)}
              onToggleBookmark={(bookmarked) => onToggleBookmark(chat, bookmarked)}
              {...pinProps}
              {...folderProps}
              onEditTitle={onEditTitle && (() => onEditTitle(chat))}
              cardMenu={cardMenuFor(chat)}
              spaceChip={spaceChipFor?.(chat)}
              onMoveToSpace={onMoveToSpace && (() => onMoveToSpace(chat))}
              // Only when the root is not loaded is a group fronted by a child;
              // that child is then the one row the user can reach it from.
              onDetach={
                onDetach && canSplitOff(chatMeta(chat)) ? () => onDetach(chat.id, chatMeta(chat).title || chatMeta(chat).preview || "This chat") : undefined
              }
              detaching={!!detachingIds?.has(chat.id)}
              sessionStatus={groupSessionStatus}
              runningCount={groupRunningCount}
              waiting={rowWaiting(row)}
              // Identity above is the root's; the live-work signals are the
              // whole group's. See `RowActivity`.
              activity={activity}
              dimmed={isDimmed?.(chat)}
              asideCount={asideCount}
              asideAttention={asideAttention}
              {...selectionFor?.(chat)}
            />
          </div>
        </div>
        {isExpanded && tree && (
          <div style={{ borderBottom: "1px solid var(--chatlist-item-border)" }}>
            <TreeNodeRow
              node={tree.tree}
              depth={0}
              activeChatId={activeChatId}
              onNavigate={handleNavigate}
              splitOff={splitOff}
              childArchive={childArchive}
              isRunning={isRunning}
              isAwaiting={awaiting}
              isAwaitingBelow={awaitingBelow}
              foldAsides={foldAsides}
              liveChatIds={liveChatIds}
              treeCollapse={treeCollapse}
              isMobile={isMobile}
            />
          </div>
        )}
      </div>
    );
  };

  // `null` is the ordinary case — nothing pinned, nothing filed — and renders
  // the flat list with no headers at all, byte for byte what this component
  // rendered before pinning existed.
  if (sections) {
    return (
      <>
        {sections.map((section) => (
          <Fragment key={section.key}>
            <ChatSectionHeader
              label={section.label}
              count={section.count}
              expanded={sectionExpansion.isExpanded(section.key)}
              onToggle={() => sectionExpansion.toggle(section.key)}
              isFolder={section.key.startsWith("folder:")}
              runningCount={runningIn(section)}
              waiting={section.items.some(rowWaiting)}
            />
            {sectionExpansion.isExpanded(section.key) && section.items.map(renderRow)}
          </Fragment>
        ))}
      </>
    );
  }

  return <>{rows.map(renderRow)}</>;
}
