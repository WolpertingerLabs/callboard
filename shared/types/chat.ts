import type { SlashCommand } from "./slashCommand.js";
import type { Plugin } from "./plugins.js";
import type { AsideQuote } from "./aside.js";

export interface Chat {
  id: string;
  /** The actual working directory (may be a worktree). Logs are stored under this path. */
  folder: string;
  /** Resolved main repo path for display/grouping (equals folder when not a worktree). */
  displayFolder?: string;
  /**
   * The {@link Workspace} this chat runs in, when one was recorded.
   *
   * OPAQUE — never parse it back into a path. `folder`/`displayFolder` above
   * stay the truth for log paths, and most chats (everything predating the
   * entity, and every non-worktree chat) have no workspaceId at all, so
   * nothing may depend on its presence. Where a read could consult either,
   * the workspace wins when present and the path fields are the fallback.
   */
  workspaceId?: string;
  /**
   * When a human last pressed Stop on this chat's run (ISO time). Set only by
   * the Stop route (`POST /api/chats/:id/stop`) when it cancelled a live run —
   * never by a run superseded by a newer message, a held message's "Send
   * now", a job or teardown stop, or a permission denial — and cleared as the
   * next run for the chat starts. It is what the transcript's Continue button
   * keys on, since no harness reliably records Callboard's own Stop in its
   * session log. Absent ⇒ the last run was not stopped by a human (or ended
   * before this field existed).
   */
  stoppedByUserAt?: string;
  /**
   * When this chat's current web run registered (ISO time). Set as the run
   * registers and removed as it unregisters, however it ends, so a value left
   * on disk at boot means the previous daemon died with the run going.
   * Daemon bookkeeping (`services/run-markers.ts`): clients shouldn't key UI
   * on it.
   */
  runStartedAt?: string;
  /**
   * Estimated time a Callboard restart, crash or power loss cut this chat's
   * run off (ISO time; accurate to about a minute). Set at boot for a run the
   * previous process left registered (`services/interrupted-runs.ts`), and
   * cleared when the chat's next run registers or the user dismisses it.
   * Absent ⇒ the last run was not cut off by a restart (or nobody is left to
   * decide). Never set together with {@link stoppedByUserAt} for the same run.
   */
  interruptedByRestartAt?: string;
  /**
   * How many times the daemon has auto-continued the current run after a
   * restart. Written before each automatic start and removed when the run
   * ends, so a run cut off again by a crash loop is not auto-resumed twice.
   */
  restartAutoContinues?: number;
  /**
   * The provider subprocess (Claude Code / Codex CLI) the current run spawned,
   * fingerprinted: pid, kernel start time, machine boot id and the random
   * marker it was spawned with. Set and cleared with {@link runStartedAt}.
   * Lets the next boot stop a CLI that outlived a crashed daemon before the
   * chat is resumed. Daemon bookkeeping; Linux only.
   */
  runProcess?: { pid: number; startTime: string; bootId?: string; marker: string };
  session_id: string;
  session_log_path: string | null;
  metadata: string;
  created_at: string;
  updated_at: string;
  // Augmented fields (added at API response time)
  is_git_repo?: boolean;
  git_branch?: string;
  slash_commands?: SlashCommand[];
  plugins?: Plugin[];
  /**
   * True when the chat was returned beyond the pagination window because it
   * belongs to a parentage tree touched by the page (includeLineage=true).
   * Such chats don't count toward pagination offsets.
   */
  _lineage_appended?: boolean;
  /**
   * True when the chat was returned beyond the pagination window because it is
   * pinned (includePinned=true). Doesn't count toward pagination offsets.
   */
  _pinned_appended?: boolean;
  /**
   * True when the chat was returned beyond the pagination window because it is
   * a root chat filed into a sidebar folder (includeFoldered=true). Its tree's
   * other members, appended by the lineage pass, carry `_lineage_appended`
   * instead. Doesn't count toward pagination offsets.
   */
  _folder_appended?: boolean;
  /**
   * True when the chat's lineage root is archived — a closed or hidden card,
   * or, for a tree whose root is not a card (triggered, job step), the root's
   * `metadata.treeArchived` flag. Computed per `GET /api/chats` response, never
   * stored on this record, and only on requests that also ask for
   * `includeLineage` or a `cardLifecycle` scope (the sidebar always does).
   * Absent means not archived — or not computed.
   */
  archived?: boolean;
  /**
   * The {@link import("./space.js").Space} this chat's tree resolves to: the
   * lineage root's `metadata.spaceId`, else folder rules for a discovered
   * session with no record, else `"default"`. Computed per `GET /api/chats`
   * response, never stored on this record (the stored stamp lives in
   * `metadata.spaceId` and the root's wins). Absent from older daemons.
   */
  spaceId?: string;
}

export interface ChatListResponse {
  chats: Chat[];
  hasMore: boolean;
  total: number;
  /**
   * Pagination units consumed by this page: raw chats normally, sidebar
   * tree rows when includeLineage folds parentage groups. Advance paging
   * offsets by this rather than counting the returned chats.
   */
  windowRows: number;
  stale?: boolean;
  /**
   * Set (true) when transcript discovery could not cover the whole corpus —
   * a walk stopped at its entry or time budget, a directory was unreadable, a
   * provider failed. The page is still valid, but it may be missing chats.
   * Absent when discovery was complete, and from older daemons.
   */
  partial?: boolean;
  /** Why the listing is partial, one line per cause (capped). Present only with `partial`. */
  warnings?: string[];
}

// ── Chat parentage tree ─────────────────────────────────────────────
// Chats spawned by other chats (start_chat_session, forks, engine
// switches) carry `parentChatId` / `rootChatId` / `chatRole` in their
// metadata, forming cross-engine trees. These types describe the
// assembled tree served by GET /api/chats/:id/tree and the
// get_chat_tree MCP tool.

export interface ChatTreeAncestor {
  chatId: string;
  title: string | null;
  /** Free-form role label (e.g. "subagent", "monitor", "router", "fork"). */
  role?: string;
}

export interface NativeCodexAgent {
  parentThreadId: string;
  /** Chat id of the parent as inferred from the rollout, when the parent has a stored chat and no explicit parentage overrides it. */
  inferredParentChatId?: string;
  nickname?: string;
  agentPath?: string;
  role?: string;
  depth?: number;
  lifecycle: "active" | "complete" | "unknown" | "error" | "interrupted";
  management: "read-only";
  controlNote: string;
  evidence?: string;
}

export interface ChatTreeNode {
  /** Additive: old clients retain the existing coarse status field. */
  nativeAgent?: NativeCodexAgent;
  chatId: string;
  title: string | null;
  /** Free-form role label (e.g. "subagent", "monitor", "router", "fork"). */
  role?: string;
  /**
   * For a `"fork"` / `"engine-switch"` child: the timestamp of the parent
   * message it branched off. Absent on forks made before it was recorded.
   */
  forkedAt?: string;
  /**
   * For an `"aside"` child: the passages of the parent it was asked about
   * (`metadata.asideQuotes`). Additive — absent on every other role, from
   * older daemons, and on an aside asked without quotes (`forkAtLatest`),
   * which `forkedAt` alone places.
   */
  asideQuotes?: AsideQuote[];
  /** "claude-code" | "codex" | "pi" — or a retired kind ("openrouter", "cline", "acp") on old records */
  provider: string;
  /**
   * `waiting`: the human is being asked something in this chat — a permission
   * prompt, a question, a plan review or an open approval — whether or not a
   * run is still registered behind it (it outranks `ongoing`). `ongoing`: a
   * live session with nothing pending. `stopped`: neither.
   */
  status: "ongoing" | "waiting" | "stopped";
  chatStatus?: string;
  chatStatusEmoji?: string;
  /**
   * True when this CHILD chat was archived on its own (`metadata.childArchived`,
   * PATCH /api/chats/:id/child-archive). Never set on the root, whose archive
   * is its card's. Distinct from `Chat.archived`, which is the whole tree's.
   * The sidebar hides the node and its subtree unless archived chats are
   * shown. Absent means not archived — or an older daemon.
   */
  childArchived?: boolean;
  /**
   * The chat's read mark (`metadata.lastReadAt`): output after it is unread.
   * Additive — lets a page holding only the tree (the chat page's aside list)
   * say an aside has a reply waiting. Absent from older daemons.
   */
  lastReadAt?: string;
  /** An open summon on the chat (`metadata.summon`). Additive; absent from older daemons. */
  summon?: { urgency: string; createdAt: string };
  /**
   * Set when a Callboard restart cut this chat's run off and nobody has
   * continued or dismissed it yet — see `Chat.interruptedByRestartAt`.
   * Additive; absent from older daemons.
   */
  interruptedByRestartAt?: string;
  folder: string;
  createdAt: string;
  updatedAt: string;
  children: ChatTreeNode[];
}

export interface ChatTreeResponse {
  /** The chat the tree was requested for. */
  targetChatId: string;
  /** Highest existing ancestor of the target chat. */
  rootChatId: string;
  /** Ancestors of the target, ordered root-first (empty when target is the root). */
  ancestors: ChatTreeAncestor[];
  /** Full tree rooted at rootChatId. */
  tree: ChatTreeNode;
  /** The space the whole tree belongs to (its root's). Absent from older daemons. */
  spaceId?: string;
}
