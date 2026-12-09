/**
 * Which nodes of a fetched chat tree the sidebar actually renders.
 *
 * `TreeNodeRow` used to decide this inline while recursing. It lives here so
 * the three things that depend on it agree: what is drawn, whether a node gets
 * a collapse toggle (it has something to hide), and what a collapsed node's
 * working count covers (what the collapse hid).
 */

import type { ChatTreeNode } from "../api";
import { treeContains } from "./childArchive";
import { ASIDE_ROLE } from "./chatRewrite";
import { nodeSignals, sumAttention, type AsideAttention, type AsideSignals } from "./asideAttention";

export interface TreeVisibility {
  /** Whether archived children render at all (`Props.showArchivedChildren`). */
  showArchived: boolean;
  activeChatId?: string;
  /** Asides fold into their parent's count (`Props.foldAsides`; off while searching). */
  foldAsides: boolean;
  /**
   * Chats with live work — a session running, or blocked on the user: the
   * same set the list's rows fold by (`Props.liveChatIds`). A live aside is
   * not folded; it is a node of its own, with its own dot, until it finishes
   * (see `isFoldedAside`). Absent, every aside folds, as the rows do then.
   */
  isLive?: (chatId: string) => boolean;
}

/**
 * An archived child the list is not showing. It takes its whole subtree with
 * it — except when it holds the open chat: archiving the chat you are reading
 * must not take its node out from under you.
 */
export function isHiddenArchivedChild(child: ChatTreeNode, opts: TreeVisibility): boolean {
  return child.childArchived === true && !opts.showArchived && !treeContains(child, opts.activeChatId);
}

/**
 * An aside folded into its parent's row (see `Row.asideCount`), unless it has
 * children of its own to hang off it, is the chat open, or is live
 * (`opts.isLive`). A live aside is a running chat like any other, so it gets
 * a node and a dot of its own in its thread, and folds back once it stops.
 * "Of its own" means visible: an archived child the list is not showing does
 * not count.
 *
 * Liveness is `isLive` ALONE, never the fetched snapshot's `status`: the
 * row's aside count is folded by the same live set, and the snapshot lags it
 * by a refetch. Reading both would, for that round trip after an aside stops,
 * count it on the row's badge and show it as a node at once. An aside is
 * always a chat with a session in the registry — unlike a native sub-agent,
 * which is why {@link nodeIsRunning} still falls back to the snapshot.
 */
export function isFoldedAside(child: ChatTreeNode, opts: TreeVisibility): boolean {
  return (
    opts.foldAsides &&
    child.role === ASIDE_ROLE &&
    !child.children.some((c) => opts.showArchived || !c.childArchived) &&
    child.chatId !== opts.activeChatId &&
    !opts.isLive?.(child.chatId)
  );
}

/** The asides folded into `node`'s row — what its `AsideCount` counts. */
export function foldedAsideChildren(node: ChatTreeNode, opts: TreeVisibility): ChatTreeNode[] {
  return node.children.filter((child) => isFoldedAside(child, opts) && (opts.showArchived || !child.childArchived));
}

/**
 * The children `node` renders as rows of their own.
 *
 * `underArchived` is whether `node` itself is, or sits under, an archived
 * child. Then only a child holding the open chat survives (unless archived
 * children are shown) — its node is shown for the same reason as above, and
 * its siblings stay hidden as they would be anyway.
 */
export function visibleChildren(node: ChatTreeNode, underArchived: boolean, opts: TreeVisibility): ChatTreeNode[] {
  return node.children.filter(
    (child) =>
      (opts.showArchived || !underArchived || treeContains(child, opts.activeChatId)) && !isFoldedAside(child, opts) && !isHiddenArchivedChild(child, opts),
  );
}

/**
 * Whether a node's chat is working: the live session registry says so (it
 * moves the moment a session starts, without waiting for the tree to be
 * refetched), OR the fetched snapshot does. Either, not one over the other: a
 * native sub-agent's node is never in the live registry, so the snapshot's
 * `ongoing` is the only word on it.
 */
export function nodeIsRunning(node: ChatTreeNode, isRunning?: (chatId: string) => boolean): boolean {
  return !!isRunning?.(node.chatId) || node.status === "ongoing";
}

/**
 * The signals of everything collapsing `node` hides: every rendered
 * descendant at any depth, plus the asides folded into those descendants'
 * rows. Not `node` itself, and not `node`'s own folded asides — its
 * `AsideCount` stays on screen when it is collapsed and already carries them.
 * Archived subtrees the list is not showing are not counted, as they are not
 * drawn.
 */
export function hiddenBelow(
  node: ChatTreeNode,
  underArchived: boolean,
  opts: TreeVisibility,
  isRunning?: (chatId: string) => boolean,
  isAwaiting?: (chatId: string) => boolean,
): AsideSignals[] {
  const out: AsideSignals[] = [];
  const walk = (parent: ChatTreeNode, parentUnderArchived: boolean) => {
    for (const child of visibleChildren(parent, parentUnderArchived, opts)) {
      out.push(nodeSignals(child, nodeIsRunning(child, isRunning), isAwaiting?.(child.chatId)));
      for (const aside of foldedAsideChildren(child, opts)) out.push(nodeSignals(aside, nodeIsRunning(aside, isRunning), isAwaiting?.(aside.chatId)));
      walk(child, parentUnderArchived || child.childArchived === true);
    }
  };
  walk(node, underArchived);
  return out;
}

/** What a collapsed `node` hides that needs the user — see {@link hiddenBelow}. */
export function attentionBelow(
  node: ChatTreeNode,
  underArchived: boolean,
  opts: TreeVisibility,
  isRunning?: (chatId: string) => boolean,
  isAwaiting?: (chatId: string) => boolean,
): AsideAttention {
  return sumAttention(hiddenBelow(node, underArchived, opts, isRunning, isAwaiting));
}

/** Working chats among what collapsing `node` hides. */
export function countRunningBelow(node: ChatTreeNode, underArchived: boolean, opts: TreeVisibility, isRunning?: (chatId: string) => boolean): number {
  return attentionBelow(node, underArchived, opts, isRunning).running;
}

/**
 * How many rows collapsing `node` hides: its rendered descendants at every
 * depth (the walk {@link hiddenBelow} makes, without the folded asides, which
 * are counts on those rows rather than rows of their own).
 */
export function countRowsBelow(node: ChatTreeNode, underArchived: boolean, opts: TreeVisibility): number {
  let n = 0;
  for (const child of visibleChildren(node, underArchived, opts)) n += 1 + countRowsBelow(child, underArchived || child.childArchived === true, opts);
  return n;
}

/**
 * Whether `node`'s own chat is blocked on the user: the fetched snapshot says
 * `waiting`, or the live poll (`awaitingInput`) does — either, as with
 * {@link nodeIsRunning}, since the poll moves before the tree is refetched.
 */
export function nodeIsWaiting(node: ChatTreeNode, isAwaiting?: (chatId: string) => boolean): boolean {
  return !!isAwaiting?.(node.chatId) || node.status === "waiting";
}

/**
 * Whether anything BELOW `node`, at any depth, is blocked on the user — what
 * turns an ancestor's dot yellow, so a question deep in a tree shows all the
 * way up to its root. Every descendant counts: folded asides, and archived
 * children the list is not showing too — a hidden question is still a
 * question, and its ancestor is the only place left to say so.
 */
export function subtreeWaiting(node: ChatTreeNode, isAwaiting?: (chatId: string) => boolean): boolean {
  const seen = new Set<string>([node.chatId]);
  const walk = (parent: ChatTreeNode): boolean => {
    for (const child of parent.children) {
      if (seen.has(child.chatId)) continue;
      seen.add(child.chatId);
      if (nodeIsWaiting(child, isAwaiting) || walk(child)) return true;
    }
    return false;
  };
  return walk(node);
}
