import { filterChatRows } from "shared/types/chat-filters.js";
import { publishChatView, stopChatViewPublisher } from "../utils/chat-view.js";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, FileText, Layers, Trash2 } from "lucide-react";
import {
  listChats,
  deleteChat,
  bulkDeleteChats,
  bulkArchiveChats,
  toggleBookmark,
  togglePin,
  setChatSidebarFolder,
  detachChat,
  setChildArchived,
  getDrafts,
  deleteDraft,
  listCards,
  updateCard,
  type Chat,
  type QueueItem,
  type CardSummary,
  type BulkArchiveUpdate,
} from "../api";
import { useSessionContext } from "../contexts/SessionContext";
import SidebarHeader from "../components/SidebarHeader";
import InterruptedRunsBanner from "../components/InterruptedRunsBanner";
import SidebarControls from "../components/SidebarControls";
import SpaceSwitcher, { SpaceNotice } from "../components/SpaceSwitcher";
import MoveToSpaceModal from "../components/MoveToSpaceModal";
import MoveToFolderModal from "../components/MoveToFolderModal";
import { isSidebarFolderEligible, readSidebarFolder } from "shared/types/sidebarFolder.js";
import { useSpaces } from "../contexts/SpaceContext";
import { ALL_SPACES } from "shared/types/space.js";
import { type ChatCardMenu } from "../components/ChatListItem";
import ChatTreeList, { buildRows, rowsInRenderOrder } from "../components/ChatTreeList";
import { useChatSectionExpansion } from "../hooks/useChatSectionExpansion";
import SelectionBar, { type SelectionAction } from "../components/SelectionBar";
import { useIsMobile } from "../hooks/useIsMobile";
import { usePolling } from "../hooks/usePolling";
import DraftListItem from "../components/DraftListItem";
import ChatFilterBar from "../components/ChatFilterBar";
import ActiveSearchBar from "../components/ActiveSearchBar";
import NewChatPanel from "../components/NewChatPanel";
import ConfirmModal from "../components/ConfirmModal";
import EditTitleModal from "../components/EditTitleModal";
import { useChatSearch } from "../hooks/useChatSearch";
import { chatCardId, isChatDimmed } from "../utils/chatDimming";
import { isChildArchived, withoutArchivedChildren } from "../utils/childArchive";
import {
  DEFAULT_CHAT_FILTERS,
  DEFAULT_CHAT_VIEW_OPTIONS,
  cardLifecycleFor,
  hasActiveFilters,
  type ChatFilters,
  type ChatViewOptions,
} from "../types/chatFilters";
import {
  initializeSuggestedDirectories,
  getShowTriggeredChats,
  saveShowTriggeredChats,
  getChatsShowArchived,
  saveChatsShowArchived,
} from "../utils/localStorage";
import { errorMessage } from "../utils/errorMessage";
import { useFavorites } from "../utils/favorites";
import { chatMeta, withChatMeta } from "../utils/chatMeta";
import type { ChatRouteState } from "../types/chatRouteState";

/**
 * Side padding of the space switcher, filter row and the notices under them —
 * trimmed from SidebarHeader's 20 to fit the mobile space picker, and used on
 * desktop too so the two layouts match.
 */
const FILTER_INSET = 12;

interface ChatListProps {
  activeChatId?: string;
  onRefresh: (refreshFn: () => void) => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  claudeLoggedIn?: boolean;
  onShowClaudeModal?: () => void;
}

/**
 * Authoritative chat→card lookup from the server rollup. Root stamps were
 * added after forkedFrom, so deriving from one chat's metadata alone cannot
 * resolve every multi-level legacy tree. Indexing memberChats handles both
 * those records and descendants promoted after a deleted ancestor.
 *
 * Takes the card list rather than reading one, because the sidebar keeps two:
 * listed cards for the row menu and every card for the dim. See `listedCards`.
 */
function indexByChat(list: CardSummary[]): Map<string, CardSummary> {
  const byChat = new Map<string, CardSummary>();
  for (const card of list) {
    byChat.set(card.id, card);
    for (const member of card.memberChats) byChat.set(member.chatId, card);
  }
  return byChat;
}

/**
 * Which archive scope a row belongs to: whether its lineage tree is archived.
 *
 * About archived-ness, not card-ness. Every row can be archived — a card root
 * by its card's lifecycle, a card-less root (a triggered chat, a job step, a
 * session nothing recorded, a hidden card) by the chat-level
 * flag the server reports as `Chat.archived` — so every row is in exactly one
 * of these two, by the same verdict the dim uses. A selection is scoped to ONE
 * of them, which is what lets the bar offer a single verb, Archive or
 * Unarchive, whatever mix of card and card-less rows it holds.
 */
type ChatScope = "open" | "archived";

/**
 * Bottom padding the list falls back to while the bar is up and has not
 * reported its height — see `SelectionBar`'s `onMeasure`, which is the real
 * source and the reason this is a fallback rather than the answer.
 *
 * 76 used to be the answer, and it was wrong everywhere the bar wraps: measured
 * in Chromium with the app's own font stack, the bar is 84px at the 350px
 * minimum sidebar width (desktop is `flexWrap: nowrap`, so the labels wrap
 * INSIDE the buttons), 98px at 390px mobile and 111px at 320px. 120 clears the
 * worst of those with room for one longer label; `scripts/test-selection-bar-clearance.mjs`
 * is what keeps that claim true, since jsdom measures nothing.
 */
const SELECTION_BAR_FALLBACK_CLEARANCE = 120;

/** Bottom breathing room for the scrolled chat list on mobile, on top of the device's safe-area inset. */
const MOBILE_LIST_BOTTOM_GAP = "calc(24px + var(--safe-bottom))";

/** A pending metadata write on one chat, per field, each stamped with its own epoch. See `pinOverridesRef`. */
interface OverrideFields {
  pinned?: { value: boolean; epoch: number };
  sidebarFolder?: { value: string | null; epoch: number };
}
const OVERRIDE_FIELDS = ["pinned", "sidebarFolder"] as const;

/**
 * Whether deleting a row's chat leaves chats behind that regroup: it fronts a
 * group, or has asides folded into it (they become rows of their own once
 * their parent is gone).
 */
function frontsGroup(row: { isGroup: boolean; asideCount: number }): boolean {
  return row.isGroup || row.asideCount > 0;
}

export default function ChatList({ activeChatId, onRefresh, sidebarCollapsed, onToggleSidebar, claudeLoggedIn, onShowClaudeModal }: ChatListProps) {
  const { activeSessions, awaitingChatIds, awaitingBelowChatIds, metadataVersion } = useSessionContext();
  const { enabled: spacesEnabled, activeSpaceId, spaces, archivedSpaces, spaceById } = useSpaces();
  /** Search across every space, not just the active one. Session-only. */
  const [searchAllSpaces, setSearchAllSpaces] = useState(false);
  /** Chats whose tree the "Move to space…" dialog is moving, or null when closed. */
  const [moveTarget, setMoveTarget] = useState<{ chatIds: string[]; subject: string; currentSpaceId?: string } | null>(null);
  /** The row whose "Move to folder" dialog is open: its root chat, and the folder it is in now. */
  const [folderTarget, setFolderTarget] = useState<{ chatId: string; subject: string; currentFolder?: string; pinned: boolean } | null>(null);
  // Starred folders for the dialog — fetched only while it is open, since
  // nothing else on this page draws them.
  const starredFolders = useFavorites("folders", folderTarget !== null);
  const isMobile = useIsMobile();
  const [chats, setChats] = useState<Chat[]>([]);
  const [hasMore, setHasMore] = useState(false);
  // Tree rows currently shown (grows via "load more"): a parentage group folds
  // into one row, and the server paginates by rows so a page is always a full
  // page of visible entries. Refreshes refetch this many so an expanded list
  // isn't cut back to the first page.
  const loadedCountRef = useRef(20);
  // Which invocation currently owns `chats`. Bumped when a full refresh STARTS
  // and again when one COMMITS, and read by both request paths:
  //
  //   - `loadMore` drops a page whose offset was computed before a refresh
  //     re-baselined loadedCountRef;
  //   - `load` drops its own response once a NEWER `load` has claimed the
  //     list, which is what stops two refreshes in flight from resolving in
  //     the wrong order and leaving the list disagreeing with the filter state
  //     that asked for it.
  //
  // One counter serves both because both only ever test inequality: "something
  // newer than me has happened, so I am not the writer any more".
  const loadGenRef = useRef(0);
  /**
   * Pin changes made while a request was on the wire, re-applied to that
   * request's response instead of throwing the response away.
   *
   * The distinction that matters, and the reason this is not `loadGenRef`:
   * `loadGenRef` means "the response you are holding answers a question nobody
   * is asking any more", and a pin does not make a response that. It sets one
   * boolean on specific ids. `loadedCountRef` is untouched, so a "Load next
   * page" still lines up; a scope refetch is still the scope the user asked
   * for. Rejecting those responses loses a page (recoverable — `hasMore` is
   * untouched, click again) or, worse, loses a FILTER CHANGE: the list keeps
   * rendering the old scope while the filter bar reads the new state, and
   * nothing retries, because the 15s poll only runs while a session is active.
   * A user-initiated action silently not taking is far worse than the flicker
   * this exists to stop.
   *
   * So: re-apply, don't reject. The in-flight response is valid, it is just
   * missing one field on a handful of known rows.
   *
   * Entries are stamped with {@link pinEpochRef} and retired by the first
   * response whose request went out AFTER the stamp — such a response was
   * built by the server after the PATCH cleared its list caches, so it already
   * carries the change. That bounds the map and, more importantly, stops it
   * fighting a pin some other tab removed later: a stale override is never
   * re-applied, because it is dropped rather than kept.
   */
  // Folder moves ride the same map and the same epoch counter: they are the
  // same kind of write (one quiet metadata key on known ids, decided after the
  // server took it), racing the same in-flight loads. Each FIELD carries its
  // own epoch, so a pin and a folder move on one chat are retired
  // independently — a shared per-id epoch would let a newer folder move
  // carry an older pin past the response that already reflects it, and
  // re-apply a pin some other tab has since removed.
  const pinOverridesRef = useRef(new Map<string, OverrideFields>());
  /** Bumped once per committed pin or folder move; see {@link pinOverridesRef}. */
  const pinEpochRef = useRef(0);
  // Same signal as loadGenRef, but as state so the tree view can react to it:
  // fetched subtrees are snapshots and go stale when the list refreshes.
  const [listVersion, setListVersion] = useState(0);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  // Scope, all edited together in the filters modal. All but one are
  // remembered across reloads; `bookmarked` stays session-only, the way it has
  // always behaved.
  const [viewOptions, setViewOptions] = useState<ChatViewOptions>(() => ({
    ...DEFAULT_CHAT_VIEW_OPTIONS,
    showTriggered: getShowTriggeredChats(),
    showArchived: getChatsShowArchived(),
  }));
  const [filters, setFilters] = useState<ChatFilters>(DEFAULT_CHAT_FILTERS);
  const [searchQuery, setSearchQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  /** The filter bar's search box — Clear search hands focus back to it. */
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [chatViewError, setChatViewError] = useState<string>();
  useEffect(() => {
    publishChatView(filters, viewOptions, submittedQuery, setChatViewError);
  }, [filters, viewOptions, submittedQuery]);
  useEffect(() => () => stopChatViewPublisher(), []);
  const [showNew, setShowNew] = useState(false);
  const [deleteConfirmModal, setDeleteConfirmModal] = useState<{ isOpen: boolean; chatId: string; chatName: string }>({
    isOpen: false,
    chatId: "",
    chatName: "",
  });
  /**
   * The chat whose title is being edited, or null for "the dialog is closed".
   * Null rather than an `isOpen` flag because the dialog seeds its field from
   * the title captured here and is unmounted in between, so each open starts
   * from what the row currently says rather than from the last edit.
   */
  const [editTitleFor, setEditTitleFor] = useState<{ chatId: string; currentTitle: string; fallbackName: string } | null>(null);
  // Card-picker modal state for the per-chat "Add to card…" action.
  // Every card, kept loaded rather than fetched when the picker opens: the row
  // menu needs each filed chat's card lifecycle to label Archive vs Unarchive, and
  // the sidebar is the one place all card actions live now.
  const [cards, setCards] = useState<CardSummary[]>([]);
  // Whether the first listCards has come back. Only the dim reads it, and only
  // because an empty `cards` is indistinguishable from "none of these chats has
  // a card" — see utils/chatDimming. Stays false if the fetch fails, which is
  // the right way round: nothing dims rather than everything.
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  // Multi-select. Deliberately NOT
  // persisted and not keyed on anything: a stale selection restored across a
  // reload is a way to act on the wrong chats, and transient UI state belongs
  // to neither side of the cwd/workspaceId line — it is not stored at all.
  const [rawSelectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  // Non-null IS "in selection mode", and it scopes the selection to one
  // archive scope. That scoping is what lets the action bar offer exactly one
  // archive verb — "Archive 5 chats" — instead of "Archive 3 / Unarchive 2",
  // which is a small puzzle every time.
  const [selectionScope, setSelectionScope] = useState<ChatScope | null>(null);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);
  /** The bar's measured height, or null until it has reported one. */
  const [barHeight, setBarHeight] = useState<number | null>(null);
  /**
   * The list column, for two jobs that both need "inside this list" to be a
   * real boundary: the selection bar is positioned against it, and the
   * selection's keyboard shortcuts are bound to it rather than to the document
   * — see the keydown effect.
   */
  const listRootRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [drafts, setDrafts] = useState<QueueItem[]>([]);
  const [stagingCollapsed, setStagingCollapsed] = useState(false);

  const loadCards = useCallback(async () => {
    try {
      // includeHidden: the dim counts a hidden card as archived, exactly as
      // `cardLifecycle=unarchived` does, and it cannot do that for a card the
      // default cards listing leaves out. See api.listCards.
      const res = await listCards(true);
      setCards(res.cards);
      setCardsLoaded(true);
    } catch {
      // Non-critical: the row menu simply omits the lifecycle entry (it never
      // guesses a label) until a later refresh lands.
    }
  }, []);

  const loadDrafts = useCallback(async () => {
    try {
      const items = await getDrafts();
      setDrafts(items);
    } catch {
      // silently ignore — drafts are non-critical
    }
  }, []);

  const handleDeleteDraft = useCallback(
    async (id: string) => {
      try {
        await deleteDraft(id);
        await loadDrafts();
      } catch {}
    },
    [loadDrafts],
  );

  const handleDraftClick = useCallback(
    (draft: QueueItem) => {
      if (draft.chat_id) {
        navigate(`/chat/${draft.chat_id}`, {
          state: { draft: { id: draft.id, user_message: draft.user_message, images: draft.images } } satisfies ChatRouteState,
        });
      } else if (draft.folder) {
        navigate(`/chat/new?folder=${encodeURIComponent(draft.folder)}`, {
          state: {
            defaultPermissions: draft.defaultPermissions,
            draft: { id: draft.id, user_message: draft.user_message, images: draft.images },
          } satisfies ChatRouteState,
        });
      }
    },
    [navigate],
  );

  // Content search hook – only fires when user explicitly submits
  const { matchingChatIds, isSearching } = useChatSearch(submittedQuery);

  const handleSearchSubmit = () => {
    setSubmittedQuery(searchQuery);
  };
  /** Ends the search outright: the draft goes too, or Enter would bring it straight back. */
  const handleClearSearch = (fromKeyboard: boolean) => {
    setSearchQuery("");
    setSubmittedQuery("");
    // `searchAllSpaces` stays: it is a remembered preference, not part of the query.
    // The button unmounts, so a keyboard user would land on <body>; a tap
    // must not refocus, or the on-screen keyboard pops up.
    if (fromKeyboard) searchInputRef.current?.focus();
  };

  /**
   * A content search is on the wire, which widens the request scope — see
   * {@link cardLifecycleFor}.
   *
   * Keyed on the submitted query rather than on `matchingChatIds`, so the
   * widening starts when the query is sent instead of when its hits land.
   * Otherwise the first render of a result set intersects it against a list
   * still scoped to `unarchived`, and the user watches most of their results
   * appear a moment later. Trimmed to match `useChatSearch`, which decides a
   * search is running by the same rule.
   */
  const searching = submittedQuery.trim() !== "";
  // Offered while a search is typed or in force, and only when there is
  // another space for it to reach.
  const showSearchAllSpaces = spacesEnabled && spaces.length > 1 && activeSpaceId !== ALL_SPACES && (searchQuery.trim() !== "" || searching);

  /**
   * Whether anything narrows the list client-side (advanced filters or a
   * content search), which makes `load` fetch every chat instead of a page.
   *
   * Keyed on `searching`, not `matchingChatIds`, for the same reason as the
   * scope widening above: the full list then loads in parallel with the
   * search instead of starting only once its hits land, and the hits are never
   * intersected with — or counted against — just the first page.
   */
  const anyFilterActive = hasActiveFilters(filters) || searching;
  /** Whether the "Load next page" footer is rendered at the end of the list. */
  const showLoadMore = hasMore && !anyFilterActive;

  /**
   * The space the list requests: the active one, or every space while a
   * search has "All spaces" ticked. Undefined without a space provider, which
   * sends the unscoped request older daemons understand.
   */
  const listSpace = spacesEnabled ? (searching && searchAllSpaces ? ALL_SPACES : activeSpaceId) : undefined;
  // Archived spaces count: their chats still turn up in the All view, and a
  // row there without a chip would read as General's.
  const showSpaceChips = listSpace === ALL_SPACES && spaces.length + archivedSpaces.length > 1;
  /** The space the loaded page count belongs to; a new space starts from one page. */
  const pagedSpaceRef = useRef(listSpace);
  /**
   * Everything that decides what `load` requests — its dependency list, as a
   * value. `committedScopeKey` is the key of the last load that committed, so
   * the two differ exactly while the list on screen was fetched for some
   * other scope: e.g. it is still the first page when a search has just asked
   * for every chat.
   */
  const scopeKey = JSON.stringify([viewOptions, anyFilterActive, searching, listSpace ?? null]);
  const [committedScopeKey, setCommittedScopeKey] = useState<string | null>(null);

  /**
   * Fold pending pin changes into a response, and retire the ones it already
   * reflects.
   *
   * `epochAtRequest` is {@link pinEpochRef} as it stood when the request went
   * out. An override stamped at or below it was already committed server-side
   * before the request was built, so the response carries it: retire the
   * override rather than re-apply it, which is what keeps a value the user has
   * since changed elsewhere from being written back over a fresher one. An
   * override stamped ABOVE it landed while this request was in flight — the
   * race — so the response predates it and it is re-applied.
   *
   * Called outside the `setChats` updater, deliberately: it mutates the ref,
   * and React may invoke an updater more than once.
   */
  const applyPinOverrides = (incoming: Chat[], epochAtRequest: number): Chat[] => {
    const overrides = pinOverridesRef.current;
    if (overrides.size === 0) return incoming;
    const fresh = new Map<string, Record<string, unknown>>();
    for (const [id, override] of overrides) {
      const live: Record<string, unknown> = {};
      for (const field of OVERRIDE_FIELDS) {
        const entry = override[field];
        if (!entry) continue;
        if (entry.epoch > epochAtRequest) live[field] = entry.value;
        else delete override[field];
      }
      if (Object.keys(live).length > 0) fresh.set(id, live);
      if (OVERRIDE_FIELDS.every((field) => !override[field])) overrides.delete(id);
    }
    if (fresh.size === 0) return incoming;
    return incoming.map((chat) => {
      const fields = fresh.get(chat.id);
      if (!fields) return chat;
      return withChatMeta(chat, (meta) => {
        Object.assign(meta, fields);
      });
    });
  };

  const load = useCallback(async () => {
    const { bookmarked, showTriggered, showArchived } = viewOptions;
    // The whole of "Show archived", on the request side: off asks the server to
    // withhold the trees of archived cards, so while the user is browsing, the
    // rows the dim would fade never arrive. A search overrides it — see
    // cardLifecycleFor.
    const cardLifecycle = cardLifecycleFor({ showArchived, searching });
    // When advanced filters or content search are active, fetch all chats
    // to avoid missing matches due to pagination
    const shouldFetchAll = anyFilterActive || bookmarked;
    // Rows loaded with "Load next page" belong to the space they were loaded
    // in: 200 rows deep in one space is no reason to fetch 200 of the next.
    if (pagedSpaceRef.current !== listSpace) {
      pagedSpaceRef.current = listSpace;
      loadedCountRef.current = 20;
    }
    const limit = shouldFetchAll ? 9999 : Math.max(20, loadedCountRef.current);
    // When triggered chats are hidden, tell the API to exclude them so we
    // always get LIMIT real chats back (not LIMIT minus triggered ones)
    const excludeTriggered = !showTriggered;

    /**
     * Claim the list for this invocation before going to the wire, and stand
     * down after each await if a newer `load` has claimed it since.
     *
     * Without this the last response to LAND wins rather than the last one
     * REQUESTED, and the two are not the same: a double-click on the filter
     * bar's "Archived" toggle puts a `cardLifecycle=all` request and an
     * `active` one in flight together, and `all` resolves strictly more card
     * trees server-side, so it is the likelier one to land late. The list
     * would end up holding archived rows while the toggle that fetched them
     * reads off, until an unrelated refetch happened to correct it.
     */
    let gen = (loadGenRef.current += 1);
    const superseded = () => gen !== loadGenRef.current;

    // Taken per REQUEST, not per invocation: the stale refetch below is a
    // second request, and a pin that lands between the two is in flight for
    // it too. See applyPinOverrides.
    let pinEpoch = pinEpochRef.current;

    // includeLineage is always on: the list needs every member of a parentage
    // tree the page touches, even those outside the pagination window.
    // includePinned is on for the same reason and always for the same reason:
    // a pinned chat nobody has touched in a week is outside that window too,
    // and a Pinned section that empties itself as its chats age is not a
    // feature. Both are appended beyond the page and neither moves `hasMore`.
    // includeFoldered likewise, for folder sections — sent from here (offset 0,
    // which every refresh and poll goes through) but not from `loadMore`.
    const response = await listChats(
      limit,
      0,
      bookmarked || undefined,
      excludeTriggered || undefined,
      undefined,
      true,
      undefined,
      cardLifecycle,
      true,
      listSpace,
      // includeFoldered: includePinned's twin, for the folder sections.
      true,
    );
    if (superseded()) return;
    // Bump on commit as well as on claim — that is the edge an in-flight
    // `loadMore` watches for. Re-taken into `gen` so `superseded()` keeps
    // meaning "someone ELSE moved it" across the stale refetch below.
    gen = loadGenRef.current += 1;
    setListVersion((v) => v + 1);
    setChats(applyPinOverrides(response.chats, pinEpoch));
    setCommittedScopeKey(scopeKey);
    setHasMore(shouldFetchAll ? false : response.hasMore);
    if (!shouldFetchAll) loadedCountRef.current = response.windowRows;

    // If the response was stale (cached), immediately fetch fresh data
    if (response.stale) {
      pinEpoch = pinEpochRef.current;
      const freshResponse = await listChats(
        limit,
        0,
        bookmarked || undefined,
        excludeTriggered || undefined,
        false,
        true,
        undefined,
        cardLifecycle,
        true,
        listSpace,
        // includeFoldered: includePinned's twin, for the folder sections.
        true,
      );
      if (superseded()) return;
      gen = loadGenRef.current += 1;
      setListVersion((v) => v + 1);
      setChats(applyPinOverrides(freshResponse.chats, pinEpoch));
      setHasMore(shouldFetchAll ? false : freshResponse.hasMore);
      if (!shouldFetchAll) loadedCountRef.current = freshResponse.windowRows;
    }

    setIsInitialLoading(false);

    // Initialize suggested directories from first three chat directories if none exist
    if (!bookmarked) {
      const chatDirectories = response.chats.map((chat) => chat.displayFolder || chat.folder);
      initializeSuggestedDirectories(chatDirectories);
    }
    // `searching` is a dependency, not just a read: submitting or clearing a
    // query changes the scope, and the effect below refetches only because
    // this callback is recreated.
    // `listSpace` too: switching space is a scope change like any other.
    // `scopeKey` is derived from exactly these, so it adds no refetches.
  }, [viewOptions, anyFilterActive, searching, listSpace, scopeKey]);

  const loadMore = async () => {
    if (isLoadingMore || !hasMore) return;

    setIsLoadingMore(true);
    try {
      const gen = loadGenRef.current;
      const pinEpoch = pinEpochRef.current;
      const excludeTriggered = !viewOptions.showTriggered;
      // Offset advances by the server-reported window size (tree rows) —
      // lineage-appended relatives sit outside the pagination window
      const response = await listChats(
        20,
        loadedCountRef.current,
        viewOptions.bookmarked || undefined,
        excludeTriggered || undefined,
        undefined,
        true,
        undefined,
        // The button is hidden while a search is submitted (`anyFilterActive`
        // keys on `searching`), but the search state is passed anyway, through
        // the same function `load` uses, so the two request paths cannot come
        // to disagree about scope.
        cardLifecycleFor({ showArchived: viewOptions.showArchived, searching }),
        // includePinned stays on for later pages and includeFoldered goes off,
        // and the difference is payload, not caching: `offset` is part of the
        // server's cache key, so every page is its own entry whichever flags
        // it carries. Both appends are already in the list from the first
        // page (and every refresh re-requests from offset 0 via `load`), so
        // whatever a later page re-appends, the dedupe below throws away. For
        // pins that is a handful of single rows — cheap enough to keep the
        // request shape this path has always had. For folders it is every
        // filed root plus its whole tree, re-shipped on every page, so it is
        // left off here.
        true,
        listSpace,
        false,
      );
      // A refresh (filter toggle, SSE event, poll) replaced the list while
      // this page was in flight — its offset no longer lines up, so drop the
      // stale page.
      if (gen !== loadGenRef.current) return;
      // A pin landing mid-page does NOT invalidate this page — see
      // pinOverridesRef. Applied before the append so a row pinned while the
      // page was out arrives already carrying it.
      const incoming = applyPinOverrides(response.chats, pinEpoch);
      // Later pages can re-include chats already appended as lineage relatives
      setChats((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        return [...prev, ...incoming.filter((c) => !seen.has(c.id))];
      });
      setHasMore(response.hasMore);
      loadedCountRef.current += response.windowRows;
    } finally {
      setIsLoadingMore(false);
    }
  };

  useEffect(() => {
    load();
    loadDrafts();
    loadCards();
    onRefresh(() => {
      load();
      loadDrafts();
      loadCards();
    });
  }, [onRefresh, load, loadDrafts, loadCards]);

  // Refetch chat list when sessions start or stop (debounced to avoid rapid-fire
  // during new-chat migration: temp ID stop → real ID start).
  const prevSessionCountRef = useRef(activeSessions.size);
  useEffect(() => {
    // Skip the initial render — the load() above already fetched
    if (prevSessionCountRef.current === activeSessions.size && activeSessions.size === 0) return;
    prevSessionCountRef.current = activeSessions.size;

    const timer = setTimeout(() => load(), 500);
    return () => clearTimeout(timer);
  }, [activeSessions, load]);

  // Refetch when chat metadata changes (status, summon, title) via SSE. Card
  // events ride the same signal, so the row menu's lifecycle labels follow an
  // archive/unarchive done elsewhere (another tab, an agent, the API).
  useEffect(() => {
    if (metadataVersion === 0) return; // skip initial
    const timer = setTimeout(() => {
      load();
      loadCards();
    }, 300);
    return () => clearTimeout(timer);
  }, [metadataVersion, load, loadCards]);

  // While any session is active, periodically refetch the chat list to pick up
  // title changes, timestamp updates, and reordering.
  // No visibility catch-up: SessionContext's resume already triggers loads.
  usePolling(load, 15_000, { enabled: activeSessions.size > 0, catchUp: false });

  const handleDelete = (chat: Chat) => {
    const chatPreview = chatMeta(chat).preview;

    const displayName = chatPreview
      ? chatPreview.length > 60
        ? chatPreview.slice(0, 60) + "..."
        : chatPreview
      : (chat.displayFolder || chat.folder)?.split("/").pop() || chat.displayFolder || chat.folder || "Chat";
    setDeleteConfirmModal({ isOpen: true, chatId: chat.id, chatName: displayName });
  };

  const confirmDeleteChat = async () => {
    const { chatId, chatName } = deleteConfirmModal;
    setDeleteConfirmModal({ isOpen: false, chatId: "", chatName: "" });
    try {
      await deleteChat(chatId);
      // Deliberately does NOT clear the banner on success: a "2 of 5 could
      // not be deleted" message is still true after an unrelated row goes,
      // and the banner has its own dismiss control now.
    } catch (err: any) {
      // Said out loud, like a bulk failure: the confirm dialog has already
      // closed, so a silent rejection here reads as "the row just stayed" —
      // which is exactly how a refused native Codex child looked before.
      setBulkError(`"${chatName}" could not be deleted: ${(err as Error).message}`);
    }
    load();
  };

  /**
   * Split a child chat off its parent so it becomes its own root row (and its
   * own card). Not optimistic: the regrouping is the server's to decide — the
   * chat's descendants move with it — so the list and the card index are
   * simply refetched once it has been written. `load` bumps `listVersion`,
   * which is what refetches the expanded trees the chat just left.
   *
   * One request per chat at a time: the ref is the synchronous guard against
   * a double click, the state is what disables the menu entry meanwhile.
   */
  const detachingRef = useRef(new Set<string>());
  const [detachingIds, setDetachingIds] = useState<ReadonlySet<string>>(() => new Set());
  const handleDetach = async (chatId: string, chatName: string) => {
    if (detachingRef.current.has(chatId)) return;
    detachingRef.current.add(chatId);
    setDetachingIds(new Set(detachingRef.current));
    try {
      await detachChat(chatId);
    } catch (err) {
      setBulkError(`"${chatName}" could not be split off: ${(err as Error).message}`);
      return;
    } finally {
      detachingRef.current.delete(chatId);
      setDetachingIds(new Set(detachingRef.current));
    }
    load();
    loadCards();
  };

  /**
   * Pending per-child archive writes, by chat id → the state being moved to.
   * Laid over `chats` in `filteredChats`, so the loaded rows change in the
   * same render as the tree's optimistic node flip, and a poll that lands
   * while the write is still in flight (carrying the old flag) cannot bring
   * the row back for a beat. Dropped on failure — the revert — and once the
   * refetch after a successful write has landed with the server's own answer.
   */
  const [childArchiveOverrides, setChildArchiveOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const setChildArchiveOverride = (chatId: string, archived: boolean) => setChildArchiveOverrides((prev) => new Map(prev).set(chatId, archived));
  /**
   * Drop this call's override — only if it is still this call's. A quick
   * Archive → Unarchive puts a second write in flight; the first one settling
   * must not clear the override the second one is holding.
   */
  const clearChildArchiveOverride = (chatId: string, archived: boolean) =>
    setChildArchiveOverrides((prev) => {
      if (prev.get(chatId) !== archived) return prev;
      const next = new Map(prev);
      next.delete(chatId);
      return next;
    });

  /**
   * Archive or unarchive one child chat from an expanded tree's context menu.
   * The tree flips its node optimistically and the rows follow through
   * {@link childArchiveOverrides}; both flip back when the server refuses,
   * which this reports and resolves false for.
   */
  const handleSetChildArchived = async (chatId: string, archived: boolean, chatName: string): Promise<boolean> => {
    setChildArchiveOverride(chatId, archived);
    try {
      await setChildArchived(chatId, archived);
    } catch (err) {
      clearChildArchiveOverride(chatId, archived);
      setBulkError(`"${chatName}" could not be ${archived ? "archived" : "unarchived"}: ${(err as Error).message}`);
      return false;
    }
    setChats((prev) =>
      prev.map((c) =>
        c.id !== chatId
          ? c
          : withChatMeta(c, (meta) => {
              if (archived) {
                meta.childArchived = true;
                meta.childArchivedAt = new Date().toISOString();
              } else {
                delete meta.childArchived;
                delete meta.childArchivedAt;
              }
            }),
      ),
    );
    void load().finally(() => clearChildArchiveOverride(chatId, archived));
    return true;
  };

  /** Open the editor. Nothing is written until the dialog asks for it. */
  const handleEditTitle = (chat: Chat) => {
    const meta = chatMeta(chat);
    const currentTitle = typeof meta.title === "string" ? meta.title : "";
    const preview = meta.preview;
    // What the row would say with no stored title, by the same rule
    // ChatListItem labels it — the dialog shows it as the field's placeholder,
    // so an emptied field previews what clearing the title actually gets you.
    let fallbackName = (chat.displayFolder || chat.folder)?.split("/").pop() || "Chat";
    if (preview) fallbackName = preview.length > 60 ? preview.slice(0, 60) + "..." : preview;
    setEditTitleFor({ chatId: chat.id, currentTitle, fallbackName });
  };

  /**
   * Reflect a title the dialog has already persisted, rather than waiting for
   * the next refetch — the row is what the user is looking at. `null` is the
   * cleared case: the key is removed rather than set to null, leaving the row's
   * metadata shaped like that of a chat that never had a title at all.
   */
  const applyTitle = (chatId: string, title: string | null) => {
    setChats((prev) =>
      prev.map((c) => {
        if (c.id !== chatId) return c;
        return withChatMeta(c, (meta) => {
          if (title === null) delete meta.title;
          else meta.title = title;
        });
      }),
    );
  };

  const handleChatClick = (chat: Chat) => {
    // Optimistically mark as read so the unread dot disappears immediately
    setChats((prev) =>
      prev.map((c) => {
        if (c.id !== chat.id) return c;
        return withChatMeta(c, (meta) => {
          meta.lastReadAt = new Date().toISOString();
        });
      }),
    );
    navigate(`/chat/${chat.id}`);
  };

  const handleToggleBookmark = async (chat: Chat, bookmarked: boolean) => {
    try {
      await toggleBookmark(chat.id, bookmarked);
      if (viewOptions.bookmarked && !bookmarked) {
        // When filter is active and unbookmarking, remove from list
        setChats((prev) => prev.filter((c) => c.id !== chat.id));
      } else {
        // Optimistically update local state
        setChats((prev) =>
          prev.map((c) => {
            if (c.id !== chat.id) return c;
            return withChatMeta(c, (meta) => {
              meta.bookmarked = bookmarked;
            });
          }),
        );
      }
    } catch (err) {
      console.error("Failed to toggle bookmark:", err);
    }
  };

  /**
   * Pin or unpin, then patch the affected rows in place.
   *
   * Takes a list because a sidebar row is not always one chat: unpinning a
   * lineage group has to clear the pin wherever in the group it was set, or
   * the row goes on displaying a pin the menu just offered to remove. See
   * `ChatTreeList`'s `Row.pinnedMembers`.
   *
   * Written to `chats` only AFTER the server has taken it — NOT an optimistic
   * update, deliberately. A failed PATCH leaves the sidebar exactly as it was
   * rather than showing a pin that does not exist and will vanish at the next
   * poll; the request is one small write and the wait is imperceptible. What
   * the write buys is the beat after it: the partition reads `metadata.pinned`
   * off the loaded chats, so patching them re-files the row on the next render
   * instead of at the next refetch.
   *
   * A `load` already on the wire is NOT rejected for this. It is holding a
   * pre-pin list, but it is still answering the question that was asked, so
   * the pin is recorded in {@link pinOverridesRef} and re-applied to whatever
   * that request brings back. Bumping `loadGenRef` here instead — which this
   * did briefly — throws the response away, and that silently loses a page or,
   * worse, a filter change the user just made.
   *
   * `allSettled`, not `all`: unpinning a group fires one PATCH per pinned
   * member, and `all` rejects on the first failure without writing ANY of
   * them, including the ones the server took. The sidebar would then show a
   * group as fully pinned while the server had half-unpinned it. Each id that
   * succeeded is written; each that failed is logged and left alone, which is
   * what the next refetch will agree with.
   *
   * Unlike the bookmark's, this can never need to REMOVE a row: pinning is not
   * a filter, so no view exists that a chat drops out of by being unpinned. It
   * moves down into Recent, and if that was the last pin the headers go with
   * it.
   */
  /**
   * Record a committed write as a pending override, stamping only the fields it
   * wrote. Other fields pending on the same chat keep their own epochs; see
   * {@link pinOverridesRef}.
   */
  const recordOverride = (id: string, fields: { pinned?: boolean; sidebarFolder?: string | null }, epoch: number) => {
    const override: OverrideFields = { ...pinOverridesRef.current.get(id) };
    if (fields.pinned !== undefined) override.pinned = { value: fields.pinned, epoch };
    if ("sidebarFolder" in fields) override.sidebarFolder = { value: fields.sidebarFolder ?? null, epoch };
    pinOverridesRef.current.set(id, override);
  };

  /**
   * File a root chat into a sidebar folder, move it, or (`null`) take it out —
   * then patch the row in place, exactly as {@link handleTogglePin} does and
   * for the same reasons: written only after the server has taken it, and
   * recorded as an override so an in-flight `load` does not paint the old
   * folder back. One chat, never a group: the folder is the root's alone.
   *
   * Throws on failure so the dialog can show the server's message (a bad name
   * or a child chat) and stay open.
   */
  const handleSetFolder = async (chatId: string, folder: string | null) => {
    const updated = await setChatSidebarFolder(chatId, folder);
    // The server trims; take its spelling rather than echoing ours.
    const stored = readSidebarFolder(chatMeta(updated)) ?? null;
    const epoch = (pinEpochRef.current += 1);
    recordOverride(chatId, { sidebarFolder: stored }, epoch);
    setChats((prev) =>
      prev.map((c) =>
        c.id !== chatId
          ? c
          : withChatMeta(c, (meta) => {
              meta.sidebarFolder = stored;
            }),
      ),
    );
  };

  /**
   * The folder names the dialog offers: every folder a loaded root chat names.
   * There is no registry — a folder exists because a chat names it — so this
   * is the whole list, and an emptied folder drops out of it by itself.
   */
  const existingSidebarFolders = useMemo(() => {
    const names = new Set<string>();
    for (const chat of chats) {
      const meta = chatMeta(chat);
      const folder = readSidebarFolder(meta);
      if (folder !== undefined && isSidebarFolderEligible(meta, chat.id)) names.add(folder);
    }
    return [...names];
  }, [chats]);

  const handleTogglePin = async (targets: Chat[], pinned: boolean) => {
    if (targets.length === 0) return;
    const results = await Promise.allSettled(targets.map((target) => togglePin(target.id, pinned)));
    const written = new Set<string>();
    results.forEach((result, i) => {
      if (result.status === "fulfilled") written.add(targets[i].id);
      else console.error(`Failed to toggle pin on ${targets[i].id}:`, result.reason);
    });
    if (written.size === 0) return;

    const epoch = (pinEpochRef.current += 1);
    for (const id of written) recordOverride(id, { pinned }, epoch);

    setChats((prev) =>
      prev.map((c) => {
        if (!written.has(c.id)) return c;
        return withChatMeta(c, (meta) => {
          meta.pinned = pinned;
        });
      }),
    );
  };

  /**
   * `cards` holds hidden cards too — `loadCards` asks for them, because the dim
   * has to fade a hidden card's tree to stay the exact complement of
   * `cardLifecycle=unarchived`. Only the dim wants that set.
   *
   * Everything else here means LISTED (non-hidden) cards, and always did:
   * before hidden cards were fetched at all, `cardOf` simply never saw one.
   * Restore that by splitting the index rather than by giving each consumer a
   * `hidden` check to remember. The consumer this protects is the row menu,
   * whose only entry is a lifecycle toggle: flipping a hidden card's lifecycle
   * would not even clear the dim the user is looking at — `hidden` stays set, and nothing in the sidebar can
   * unset it. An action that cannot reach the state it appears to control is
   * not worth offering AS A CARD ACTION, so `cardOf` returns undefined and
   * the row falls through to the card-less archive entry, which goes through
   * `/api/chats/bulk-archive` — and that, on unarchive, clears `hidden` too.
   */
  const listedCards = useMemo(() => cards.filter((card) => !card.hidden), [cards]);
  const cardsById = useMemo(() => new Map(listedCards.map((c) => [c.id, c])), [listedCards]);
  const cardsByChatId = useMemo(() => indexByChat(listedCards), [listedCards]);
  /** The same index over EVERY card, hidden included. Read by the dim alone. */
  const dimCardsByChatId = useMemo(() => indexByChat(cards), [cards]);

  /**
   * The listed card a chat's lineage root is, when it is one and we've loaded
   * it. A hidden card answers undefined — see {@link listedCards}.
   */
  const cardOf = useCallback(
    (chat: Chat): CardSummary | undefined => {
      const direct = cardsByChatId.get(chat.id);
      if (direct) return direct;
      const id = chatCardId(chat);
      return id ? cardsById.get(id) : undefined;
    },
    [cardsByChatId, cardsById],
  );

  /**
   * Fade rows whose tree is archived — a card closed or hidden, or a card-less
   * root archived by the chat-level flag (`Chat.archived`). A card-less row
   * nobody archived is not faded. Unconditional — purely a
   * render decision over cards already on the page, so there is no request to
   * change and nothing for the user to switch off. "Show archived" is the
   * other half of the same idea and not an exception to it: it decides whether
   * these rows are fetched, so while the user is browsing with it off this has
   * almost nothing left to fade. Browsing — a search widens the scope past the
   * toggle, and then this fades in bulk, on purpose. `isChatDimmed` lists that
   * and the two rarer causes, one of which is local to this file: `cards` and
   * `chats` are separately timed requests here (the 15s poll refetches one,
   * the kebab menu patches the other).
   *
   * The one reader of `dimCardsByChatId` — hidden cards included, which is what
   * makes this the complement of the server's scope rather than a near-miss.
   */
  const isDimmed = (chat: Chat): boolean => isChatDimmed(chat, dimCardsByChatId, { cardsLoaded });

  /**
   * Fold a bulk-archive response into local state, so the affected rows fade
   * (or un-fade) on this render instead of the next fetch. The caller still
   * refetches — whether a row should now LEAVE the list is the server's call.
   *
   * Two writes, and the second is for EVERY update, card or not. The card
   * index is what the dim reads first for a card row, so card roots are
   * patched there. But `isCard` is the server's verdict, and the client may
   * have no card for that root at all — a record-less session the server just
   * materialised into one, or a card created since the last `listCards` — and
   * a row with no card in the index is dimmed by its own `archived` field. So
   * that field is set on every row of every updated tree too; on a row that
   * does have a card it is simply not the one read.
   */
  const applyArchiveUpdates = (updated: BulkArchiveUpdate[]) => {
    const cardRoots = new Map(updated.filter((u) => u.isCard).map((u) => [u.rootChatId, u.archived]));
    const roots = new Map(updated.map((u) => [u.rootChatId, u.archived]));
    const requested = new Map(updated.map((u) => [u.id, u.archived]));
    if (cardRoots.size > 0) {
      setCards((prev) =>
        prev.map((c) => {
          const archived = cardRoots.get(c.id);
          if (archived === undefined) return c;
          // Unarchive clears `hidden` server-side as well; mirror it.
          return archived ? { ...c, lifecycle: "closed" as const } : { ...c, lifecycle: "open" as const, hidden: undefined };
        }),
      );
    }
    if (roots.size > 0) {
      setChats((prev) =>
        prev.map((c) => {
          const root = chatCardId(c) ?? c.id;
          const archived = requested.get(c.id) ?? roots.get(root);
          return archived === undefined ? c : { ...c, archived: archived || undefined };
        }),
      );
    }
  };

  /**
   * The row menu's archive toggle. A listed card keeps its card PATCH — the
   * response is the card summary the index wants. Anything else goes through
   * the chat-level bulk route with one id, which resolves the root and picks
   * the representation server-side.
   */
  const handleToggleArchive = async (chat: Chat) => {
    const card = cardOf(chat);
    try {
      if (card) {
        const res = await updateCard(card.id, { lifecycle: card.lifecycle === "open" ? "closed" : "open" });
        setCards((prev) => prev.map((c) => (c.id === res.card.id ? res.card : c)));
        return;
      }
      const res = await bulkArchiveChats([chat.id], !isDimmed(chat));
      if (res.failed.length > 0) throw new Error(res.failed[0].error);
      applyArchiveUpdates(res.updated);
      load();
    } catch (err) {
      console.error("Failed to change archive state:", err);
      setBulkError(`Could not ${isDimmed(chat) ? "unarchive" : "archive"} this chat: ${(err as Error).message}`);
    }
  };

  /**
   * How many chats the list holds on each tree, by root id — one pass per list
   * change rather than one per row per render, since `chatCardId` parses
   * metadata. The list is lineage-complete (the server appends a windowed
   * tree's members), so this is the tree's size for any row it shows.
   */
  const treeSizes = useMemo(() => {
    const sizes = new Map<string, number>();
    for (const c of chats) {
      const root = chatCardId(c) ?? c.id;
      sizes.set(root, (sizes.get(root) ?? 0) + 1);
    }
    return sizes;
  }, [chats]);
  const treeSizeOf = (chat: Chat): number => Math.max(1, treeSizes.get(chatCardId(chat) ?? chat.id) ?? 0);

  /** Every card action for one row's kebab menu. The only one left is the
   * archive toggle — membership is lineage now, so there is nothing to
   * create, join, or leave: a top-level chat is a card the moment it exists.
   * Offered on every row once the cards have loaded, since every tree can be
   * archived; before that, a row cannot tell "no card" from "not loaded". */
  const cardMenuFor = (chat: Chat): ChatCardMenu => {
    const card = cardOf(chat);
    return {
      ...(card && { card: { title: card.title, lifecycle: card.lifecycle, chatCount: card.chatCount } }),
      ...(!card && cardsLoaded && { tree: { archived: isDimmed(chat), chatCount: treeSizeOf(chat), isRoot: (chatCardId(chat) ?? chat.id) === chat.id } }),
      onToggleLifecycle: () => handleToggleArchive(chat),
    };
  };

  /**
   * Commit both halves of the sidebar's filter state. Called by the filters
   * modal on Apply, and by all three of the filter bar's scope toggles straight
   * from the click — one commit path, so persistence and the refetch cannot
   * differ between them.
   *
   * Two of the three scopes are persisted here and `bookmarked` is not, which
   * is deliberate rather than an omission: it is the one scope that can empty
   * the sidebar on its own, so remembering it would greet the user with a blank
   * list they have no memory of asking for. Pinned in
   * ChatList.showArchived.test.tsx.
   *
   * No explicit reload: `load` closes over `viewOptions`, so changing it
   * recreates the callback and the effect that depends on it refetches.
   */
  const handleApplyFilters = (nextFilters: ChatFilters, nextView: ChatViewOptions) => {
    setFilters(nextFilters);
    setViewOptions(nextView);
    saveShowTriggeredChats(nextView.showTriggered);
    saveChatsShowArchived(nextView.showArchived);
  };

  // Client-side filtering for advanced filters and content search
  // Note: triggered chat filtering is now handled server-side via excludeTriggered param
  /**
   * Whether archived children are shown — the same verdict `cardLifecycleFor`
   * gives the tree archive: "Show archived", widened by a running search.
   */
  const showArchivedChildren = viewOptions.showArchived || searching;
  /** `chats` with any in-flight per-child archive write applied. */
  const chatsWithOverrides = useMemo(() => {
    if (childArchiveOverrides.size === 0) return chats;
    return chats.map((c) => {
      const archived = childArchiveOverrides.get(c.id);
      if (archived === undefined || isChildArchived(c) === archived) return c;
      return withChatMeta(c, (meta) => {
        if (archived) meta.childArchived = true;
        else delete meta.childArchived;
      });
    });
  }, [chats, childArchiveOverrides]);
  const filteredChats = useMemo(() => {
    // Children archived on their own, with everything under them. Client-side
    // because it is a row filter over a page the server has already shaped by
    // tree: the root stays, so pagination's tree rows are unaffected.
    //
    // FIRST, before the directory/date filters: the walk from a chat to its
    // archived ancestor goes through the loaded parent pointers, and a filter
    // that removed the archived chat would cut that chain and let its
    // descendants through as rows the tree does not show. The open chat (and
    // its ancestors) are kept — see `withoutArchivedChildren`.
    let result = showArchivedChildren ? chatsWithOverrides : withoutArchivedChildren(chatsWithOverrides, activeChatId);
    result = filterChatRows(result, filters).rows;

    // Content search
    if (matchingChatIds !== null) {
      result = result.filter((c) => matchingChatIds.has(c.id));
    }

    return result;
  }, [chatsWithOverrides, filters, matchingChatIds, showArchivedChildren, activeChatId]);

  // ---------------------------------------------------------------------------
  // Multi-select.
  //
  // The shape, deliberately: the range order comes from the very array
  // that renders, the selected set is DERIVED and reconciled on every render
  // rather than repaired in an effect, and a selection is scoped so the bar
  // can offer one unambiguous verb. The gesture contract itself is shared code
  // — `useSelectionActivation`, via ChatListItem — not a second copy of it.
  // ---------------------------------------------------------------------------

  /**
   * The rows, built by the same function `ChatTreeList` maps over, given the
   * same array. See `buildRows` there for why it is a shared function rather
   * than a second derivation.
   *
   * One entry per VISIBLE row, so a lineage group is one entry and not one per
   * member — a folded member has no row of its own to check, and a shift+click
   * range that stepped through the members would sweep up chats the user never
   * saw. The rows inside an expanded group's fetched tree are not in `chats` at
   * all and are likewise not selectable.
   */
  // A search's hits are rows of their own, asides included (see ChatTreeList's `foldAsides`).
  const foldAsides = matchingChatIds === null;
  // Chats with live work — running, or blocked on the user. A live aside is
  // not folded into its parent's count: it is a running chat in its parent's
  // thread until it stops. Every `buildRows` call here and in ChatTreeList
  // reads this one set, so they agree on which rows exist.
  // Keyed on its sorted contents: the poll replaces both inputs whenever the
  // session version moves, often with the same ids, and a new set each time
  // would rebuild every row for nothing.
  const liveKey = useMemo(() => [...new Set([...activeSessions.keys(), ...awaitingChatIds])].sort().join("\n"), [activeSessions, awaitingChatIds]);
  const liveChatIds = useMemo<ReadonlySet<string>>(() => new Set(liveKey ? liveKey.split("\n") : []), [liveKey]);
  const rows = useMemo(() => buildRows(filteredChats, activeChatId, foldAsides, liveChatIds), [filteredChats, activeChatId, foldAsides, liveChatIds]);
  const rowChats = useMemo(() => new Map(rows.map((row) => [row.chat.id, row.chat])), [rows]);
  /**
   * Row ids in the order they RENDER — sectioned (Pinned, folders, Recent) by
   * `rowsInRenderOrder`, the same helper ChatTreeList renders through, so the
   * two cannot drift. Recency order is not render order once anything is
   * pinned or filed: a range from one row in a folder to another would
   * otherwise sweep up the Recent rows that sit between them by date.
   *
   * Rows under a collapsed section header are left out, and that is the
   * selection's one rule about folds: **a collapsed section's rows are not in
   * the selection.** However a row comes to be folded away, the fold reaper
   * drops it (see `foldedSelectedKey`), the derived `selectedIds` below only ever
   * holds visible rows, and ranges and select-all walk only visible rows. So a
   * bulk action never reaches a chat the user cannot see, and "N selected",
   * the bar's verbs and "all selected" always describe the same set of
   * checked rows on screen.
   */
  const sectionExpansion = useChatSectionExpansion();
  const visibleRows = useMemo(() => rowsInRenderOrder(rows, sectionExpansion.isExpanded), [rows, sectionExpansion.isExpanded]);
  const visibleOrderedIds = useMemo(() => visibleRows.map((row) => row.chat.id), [visibleRows]);

  /**
   * A row's archive scope — see {@link ChatScope}. The dim's verdict exactly,
   * so a selection never mixes faded and unfaded rows.
   *
   * Gated on `cardsLoaded` through `isChatDimmed`, and for the same reason:
   * before the first `listCards` returns, "no card in the index" and "no card"
   * are indistinguishable, and `/api/cards` is the expensive uncached request
   * while `/api/chats` is a paginated window — the gap between them is two
   * round trips, not a paint. Answering `"open"` there is not a guess dressed
   * up as an answer, because nothing can be selected until it closes: the list
   * withholds selection entirely while `!cardsLoaded` (see the `selectionFor`
   * prop), so no selection can be scoped from an index that has not arrived.
   */
  const scopeOf = useCallback(
    (chat: Chat): ChatScope => (isChatDimmed(chat, dimCardsByChatId, { cardsLoaded }) ? "archived" : "open"),
    [dimCardsByChatId, cardsLoaded],
  );

  /**
   * The selection, reconciled against the rows that actually exist — derived
   * on every render rather than repaired in an effect after each fetch.
   *
   * The sidebar refetches on a 15s poll, on every SSE metadata bump and on
   * every filter change, and a selected chat can go three different ways
   * underneath that: deleted by another client, filtered out, or folded into a
   * lineage group that a different member now fronts. It can also LEAVE THE
   * SCOPE without going anywhere, when someone archives its card elsewhere.
   * Deriving the set means there is no second copy to fall out of step — the
   * dead id is gone the moment the response lands, and it can never reach a
   * bulk call.
   */
  // Checked against the VISIBLE rows, not every row — see `visibleRows`. A
  // selected row that is loaded but folded away is hidden from this set in
  // the same render it disappears, and then dropped from the raw set for good
  // by the fold reaper below.
  const visibleRowChats = new Map(visibleRows.map((row) => [row.chat.id, row.chat]));
  const selectedIds = new Set(
    [...rawSelectedIds].filter((id) => {
      const chat = visibleRowChats.get(id);
      return chat !== undefined && scopeOf(chat) === selectionScope;
    }),
  );
  // Losing every selected chat to that reconciliation also leaves selection
  // mode — an action bar over an empty selection has nothing to act on. The
  // raw set behind it is cleared by the reaper below; the derivation alone
  // only HIDES the bar, and a hidden selection is one that can come back.
  const selectionMode = selectionScope !== null && selectedIds.size > 0;
  /** Every visible in-scope row is checked — the same set select-all would select. */
  const visibleInScope = visibleRows.filter((row) => scopeOf(row.chat) === selectionScope);
  const allSelected = visibleInScope.length > 0 && visibleInScope.every((row) => selectedIds.has(row.chat.id));

  /**
   * The fold reaper: a selected row that is still LOADED but no longer
   * VISIBLE is dropped from the raw set for good, so it does not come back
   * checked when its section reopens.
   *
   * One rule for every way a row can end up under a collapsed header —
   * clicking the header, a refresh that files the row into a collapsed folder
   * or pins it under a collapsed Pinned, sectioning appearing (first pin or
   * folder) over a stored collapse, a mount with a stored collapse. Keyed on
   * the folded ids themselves, so it only sets state when something was
   * actually folded away, and it cannot loop: after it runs, no folded id
   * remains to key on.
   *
   * Precisely, an id is reaped when it is (1) a row in the filtered view,
   * (2) not visible there, and (3) not visible in the UNFILTERED view either —
   * every loaded chat, sectioned and folded the same way. (3) is what keeps a
   * search or a client-side filter from reaping anything: `buildRows` reads
   * `pinnedMembers` off the members that survive filtering, so a filter that
   * hides a group's only pinned member moves the group from Pinned into
   * Recent — a still-listed row re-sectioned by the filter, not by the user.
   * If Recent is collapsed the row is folded only while the filter is up; the
   * derivation above hides it meanwhile, and clearing the filter brings it
   * back, still checked.
   *
   * Ids ABSENT from the filtered rows are left alone for the same reason: a
   * search or filter narrowing the list, which the derivation hides and the
   * reaper below forgets only once nothing at all is left.
   *
   * What remains is narrowing done SERVER-side, which changes `chats` itself
   * rather than filtering it — switching space or toggling "Show archived" can
   * load a different set of a group's members and so re-section a row that
   * stays listed. A selected row folded that way is reaped. That needs a
   * selection held across a scope switch, over a group whose pin or folder
   * the switch changes, with the destination section collapsed; it is left.
   */
  // Every loaded chat's rows, unfiltered, visible-under-the-folds. Equal
  // lengths mean no chat was filtered out (filteredChats ⊆ chats), so the
  // filtered view's own set is the answer and nothing is rebuilt — the
  // ordinary, unfiltered render pays nothing for this.
  const unfilteredVisibleIds = useMemo(() => {
    if (filteredChats.length === chats.length) return null;
    return new Set(rowsInRenderOrder(buildRows(chats, activeChatId, true, liveChatIds), sectionExpansion.isExpanded).map((row) => row.chat.id));
  }, [chats, filteredChats.length, sectionExpansion.isExpanded, activeChatId, liveChatIds]);
  const foldedSelectedKey = [...rawSelectedIds]
    .filter((id) => rowChats.has(id) && !visibleRowChats.has(id) && !(unfilteredVisibleIds?.has(id) ?? false))
    .sort()
    .join("\n");
  useEffect(() => {
    if (!foldedSelectedKey) return;
    const folded = new Set(foldedSelectedKey.split("\n"));
    setSelectedIds((prev) => new Set([...prev].filter((id) => !folded.has(id))));
    // A dropped anchor would make the next shift+click range from a row the
    // user can no longer see.
    setAnchorId((prev) => (prev !== null && folded.has(prev) ? null : prev));
  }, [foldedSelectedKey]);

  /** Forget the selection itself, leaving any message about it standing. */
  const resetSelection = useCallback(() => {
    setSelectedIds(new Set());
    setSelectionScope(null);
    setAnchorId(null);
  }, []);

  const exitSelection = useCallback(() => {
    resetSelection();
    // The message goes with the selection it was about — "2 of 5 could not be
    // updated" over a list with nothing selected describes a gesture the user
    // has already abandoned.
    setBulkError(null);
  }, [resetSelection]);

  /**
   * The reaper: a selection whose every row has been reconciled away is
   * forgotten, not merely hidden.
   *
   * Derivation is the wrong tool on its own, because the RAW set survives it.
   * Select two rows, search until neither matches — the bar goes, which reads
   * as "selection gone" — then clear the search: without this, `rawSelectedIds`
   * is still holding both ids, they match the rows again, and the bar comes
   * back saying "2 chats" over rows the user stopped thinking about
   * minutes ago. The next button press acts on them.
   *
   * `bulkError` is deliberately left alone: a "2 of 5 could not be deleted"
   * message is still true when the rows it named have since gone.
   */
  useEffect(() => {
    if (selectionScope !== null && selectedIds.size === 0) resetSelection();
  }, [selectionScope, selectedIds.size, resetSelection]);

  /**
   * Long press or context menu. Idempotent — both triggers can fire for one
   * gesture.
   *
   * Neither this nor `toggleSelect` re-checks the scope. That rule is enforced
   * in exactly one place, `selectionProps` below, which both marks an
   * out-of-scope row unselectable and withholds its gesture handler. A second
   * copy of the check here would be unreachable, and unreachable guards are the
   * kind that quietly stop matching the one that actually runs.
   */
  const enterSelection = (chat: Chat) => {
    setSelectionScope(scopeOf(chat));
    // Built from the reconciled set, never from the raw one, so ids left over
    // from a selection that has already lapsed cannot rejoin this gesture.
    // The pressed row starts selected, so the count is never 0 on entry.
    setSelectedIds(new Set(selectedIds).add(chat.id));
    setAnchorId(chat.id);
  };

  const toggleSelect = (chat: Chat, e: React.MouseEvent) => {
    const anchorIndex = anchorId ? visibleOrderedIds.indexOf(anchorId) : -1;
    const targetIndex = visibleOrderedIds.indexOf(chat.id);
    if (e.shiftKey && anchorIndex !== -1 && targetIndex !== -1) {
      const [lo, hi] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
      // The slice IS filtered by scope. This list is ordered by recency
      // within each section and mixes the scopes freely, so a range from one
      // open row to another can step straight over an archived one. Both ENDS are
      // still guaranteed in scope by the inert row: an out-of-scope row never
      // receives the click.
      const inRange = visibleOrderedIds.slice(lo, hi + 1).filter((id) => {
        const row = rowChats.get(id);
        return row !== undefined && scopeOf(row) === scopeOf(chat);
      });
      setSelectedIds(new Set([...selectedIds, ...inRange]));
      setSelectionScope(scopeOf(chat));
      // The anchor stays put across successive shift+clicks, as in Finder.
      return;
    }

    const next = new Set(selectedIds);
    if (next.has(chat.id)) next.delete(chat.id);
    else next.add(chat.id);
    setSelectedIds(next);
    setSelectionScope(scopeOf(chat));
    // Deselecting the last chat leaves selection mode by derivation, since
    // selectionMode requires a non-empty selection. The anchor has to go with
    // it explicitly though: left behind, the next shift+click would extend a
    // range from a chat the user has already deselected.
    setAnchorId(next.size === 0 ? null : chat.id);
  };

  const selectionProps = (chat: Chat) => {
    const inScope = !selectionMode || selectionScope === scopeOf(chat);
    return {
      selectionMode,
      selected: selectedIds.has(chat.id),
      selectable: inScope,
      onToggleSelect: (e: React.MouseEvent) => toggleSelect(chat, e),
      onLongPress: inScope ? () => enterSelection(chat) : undefined,
    };
  };

  const selectAllInScope = useCallback(() => {
    if (selectionScope === null) return;
    // Visible rows only — a collapsed section's rows are not in the selection.
    setSelectedIds(new Set(visibleRows.filter((row) => scopeOf(row.chat) === selectionScope).map((row) => row.chat.id)));
  }, [visibleRows, scopeOf, selectionScope]);

  /**
   * The selection's keyboard shortcuts, bound to the LIST — not to the
   * document, which only a page that is the whole viewport is entitled to.
   *
   * The sidebar is one docked column with a transcript open beside it. A
   * document-level handler there turns any Cmd+A in the window into "select
   * every chat in the sidebar", `preventDefault` included, so a user reaching
   * for the messages they were reading gets their sidebar selected instead.
   * Bound to the root, the shortcuts only fire while the focus is inside the
   * list — which is why entering selection mode focuses it (below). The
   * INPUT/TEXTAREA exemption still matters, because the search box is inside
   * this root and Cmd+A there means the text.
   */
  useEffect(() => {
    const root = listRootRef.current;
    if (!selectionMode || !root) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.key === "Escape") {
        exitSelection();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        selectAllInScope();
      }
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [selectionMode, exitSelection, selectAllInScope]);

  /**
   * Give the list the focus when a selection starts, so its shortcuts have
   * somewhere to arrive.
   *
   * `tabIndex={-1}` on the root: programmatic focus, no new tab stop. Nothing
   * in a row is focusable, so clicking one leaves the focus on `body` and a
   * root-scoped handler would never fire — this is what makes scoping them
   * possible at all. Only on the transition into selection mode, so it cannot
   * pull the focus back out of whatever the user moved on to.
   */
  const hadSelectionRef = useRef(false);
  useEffect(() => {
    if (selectionMode && !hadSelectionRef.current) listRootRef.current?.focus({ preventScroll: true });
    hadSelectionRef.current = selectionMode;
  }, [selectionMode]);

  /** Selected chat ids, in rendered order, so a bulk request is deterministic. */
  const selectedInOrder = visibleOrderedIds.filter((id) => selectedIds.has(id));

  /**
   * No confirmation and no undo, deliberately: archiving
   * is reversible, its inverse is one gesture away, and the "Archived" toggle
   * that brings the rows back is in view. A modal on a reversible bulk action
   * only trains people to dismiss modals.
   *
   * Sends the selected CHAT ids, not card ids. Archive acts on a lineage tree —
   * the row menu's entry always has — and the server resolves each id to its
   * root, picks the representation (card lifecycle or the chat-level flag),
   * and flips two ids on one tree once. A mixed selection of card and
   * card-less rows is therefore one request with no client-side branching.
   */
  const runBulkArchive = async () => {
    if (selectionScope === null) return;
    const ids = selectedInOrder;
    if (ids.length === 0) return;
    const archived = selectionScope === "open";
    setBulkBusy(true);
    try {
      const res = await bulkArchiveChats(ids, archived);
      applyArchiveUpdates(res.updated);
      const failed = res.failed ?? [];
      if (failed.length > 0) {
        // Failures come back per requested id, which is per selected chat —
        // leave exactly those selected, since retrying them is the next move.
        setSelectedIds(new Set(failed.map((f) => f.id)));
        setAnchorId(null);
        setBulkError(`${failed.length} of ${ids.length} chats could not be updated`);
      } else {
        setBulkError(null);
        exitSelection();
      }
      // Whether the rows should now LEAVE the list is the server's call, not
      // this component's: with "Archived" off the scope withholds an archived
      // tree, with it on the rows stay and read as faded. So refetch rather
      // than filter locally — the merge above has already paid for the
      // instant feedback. The card index is not refetched from here because it
      // does not need to be: the merge set the two fields the dim and the
      // scope read, and the route's own metadata notification bumps
      // `metadataVersion`, whose effect reloads both the list and the cards
      // with the server's full summaries shortly after.
      load();
    } catch (err) {
      setBulkError(errorMessage(err, "Failed to update chats"));
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkDelete = async () => {
    const ids = selectedInOrder;
    if (ids.length === 0) return;
    setBulkDeleteConfirm(false);
    setBulkBusy(true);
    try {
      const res = await bulkDeleteChats(ids);
      // Dropped from the list here rather than by the refetch below, so the
      // rows go the moment the response lands.
      const deleted = new Set(res.deleted);
      if (deleted.size > 0) setChats((prev) => prev.filter((c) => !deleted.has(c.id)));
      const failed = res.failed ?? [];
      if (failed.length > 0) {
        setSelectedIds(new Set(failed.map((f) => f.id)));
        setAnchorId(null);
        setBulkError(`${failed.length} of ${ids.length} chats could not be deleted`);
      } else {
        setBulkError(null);
        exitSelection();
      }
      // The cards, but deliberately NOT the list: deleting a lineage root
      // removes a card and deleting any member changes its rollup, so the
      // card index has to be refetched or the dim and the scope would still
      // be reading a card whose chats are gone. The chat list needs no such
      // round trip — the filter above already removed exactly the rows the
      // server confirmed, and refetching would only re-baseline the
      // pagination window, at the price of the rows flickering back if the
      // response beat the cache invalidation.
      loadCards();
    } catch (err) {
      setBulkError(errorMessage(err, "Failed to delete chats"));
    } finally {
      setBulkBusy(false);
    }
  };

  /**
   * The bar's actions, and the one wording decision worth reading twice.
   *
   * Both verbs count CHATS — "Archive 5 chats", "Delete 5 chats" — the rows
   * the user selected. Archive used to count cards ("Archive 2 cards"), which
   * was honest while only card rows could be archived. A selection can now mix
   * card rows with card-less ones (triggered chats, job steps), and a card
   * count would leave the card-less rows out of the number while the request
   * archives them anyway. The selected-row count is the one number that is
   * true of every mix.
   *
   * It is not the blast radius, and neither was the card count: archive acts
   * on each selected row's whole lineage tree, so five rows can fade forty
   * chats. The row menu's tooltip is where that gets spelled out per tree.
   *
   * Delete counts chats because it acts on chats — one per selected ROW, and
   * that is the limitation the confirmation has to spell out; see
   * `bulkDeleteMessage`.
   */
  const bulkActions: SelectionAction[] = [
    ...(selectionScope !== null
      ? [
          {
            key: "lifecycle",
            label: `${selectionScope === "open" ? "Archive" : "Unarchive"} ${selectedIds.size} ${selectedIds.size === 1 ? "chat" : "chats"}`,
            onRun: runBulkArchive,
            icon: selectionScope === "open" ? <Archive size={16} /> : <ArchiveRestore size={16} />,
          },
        ]
      : []),
    ...(spacesEnabled && spaces.length > 1
      ? [
          {
            key: "space",
            label: "Move to space…",
            onRun: () => setMoveTarget({ chatIds: [...selectedIds], subject: `${selectedIds.size} ${selectedIds.size === 1 ? "chat" : "chats"}` }),
            icon: <Layers size={16} />,
          },
        ]
      : []),
    {
      key: "delete",
      label: `Delete ${selectedIds.size} ${selectedIds.size === 1 ? "chat" : "chats"}`,
      onRun: () => setBulkDeleteConfirm(true),
      danger: true,
      icon: <Trash2 size={16} />,
    },
  ];

  /**
   * What the delete confirmation says, and why it says more than the count.
   *
   * A selected row can be a lineage GROUP — `buildRows` folds a tree into one
   * row fronted by its root, and only that front chat is selectable. Delete
   * has no cascade (that is what `DELETE /api/chats/:id` has always done, and
   * the bulk route deliberately did not invent a different rule), so the other
   * members survive and the group comes straight back, now fronted by its most
   * recently updated member since the root it named is gone. "Select all" then
   * "Delete 40 chats"
   * reads as "clear the list"; what actually happens is that it half-empties
   * and refills with different titles.
   *
   * Not a regression — the single-row delete always behaved this way — but
   * doing forty at once is what makes it visible, so the dialog says it. Only
   * when a selected row actually fronts a group, because on a selection of
   * lone chats there is nothing to warn about and the sentence would be noise.
   */
  // Group-ness from the UNFILTERED chats: a root whose only children are
  // hidden (archived children, a directory/date filter) renders as a lone row,
  // but deleting it still leaves those children behind to regroup.
  // A chat with folded asides counts too: they stay behind, as rows of their own.
  const groupFrontIds = useMemo(
    () =>
      new Set(
        buildRows(chats, activeChatId, true, liveChatIds)
          .filter(frontsGroup)
          .map((row) => row.chat.id),
      ),
    [chats, activeChatId, liveChatIds],
  );
  const selectionFrontsAGroup = rows.some((row) => (frontsGroup(row) || groupFrontIds.has(row.chat.id)) && selectedIds.has(row.chat.id));
  const bulkDeleteMessage = [
    `Are you sure you want to delete ${selectedIds.size === 1 ? "this chat" : `these ${selectedIds.size} chats`}?`,
    selectionFrontsAGroup ? "This deletes the selected chats, not the chats forked from them — those stay, and their group will reappear." : "",
    "This action cannot be undone.",
  ]
    .filter(Boolean)
    .join(" ");

  // Count triggered chats currently in the response (visible when "Show triggered chats" is ON).
  // Native Codex children count too: the server hides them under the same
  // toggle, so they are what this banner is explaining the presence of.
  const triggeredCount = useMemo(() => {
    if (!viewOptions.showTriggered) return 0;
    return chats.filter((c) => {
      const meta = chatMeta(c);
      return meta.triggered || !!meta.nativeAgent;
    }).length;
  }, [chats, viewOptions.showTriggered]);

  // Determine the empty state message. Of the three view options only
  // `bookmarked` is named here, and the criterion it is named by is "can this
  // option have EMPTIED the list?":
  //
  //   - `bookmarked` can, on its own, and routinely does — a user with
  //     thousands of chats and no bookmarks gets nothing back;
  //   - `showTriggered` and `showArchived` cannot EMPTY a non-empty list.
  //     Both only widen what the server is asked for, and the widened request
  //     still comes back with up to `limit` rows, so a list that had rows keeps
  //     rows. (Not the stronger "they only ever add rows": under fixed-limit
  //     pagination — `limit = Math.max(20, loadedCountRef.current)` — widening
  //     the scope can push rows that were visible out of the window. That
  //     reshuffles the page; it cannot empty it.) An empty list is therefore
  //     never their doing, and "No chats match the current filters" would be a
  //     lie.
  //
  // All three now have their own toggle button in the filter bar, so all three
  // are exempt from the filter button's badge — which is why that exemption is
  // NOT what this reads. The badge asks "is there an edit inside the modal?";
  // this asks whether anything could have taken rows away. The two questions
  // were once close enough to be confused, and the answers have now separated
  // completely: the badge counts none of the view options and this one counts
  // one of them.
  const isFiltered = viewOptions.bookmarked || hasActiveFilters(filters) || matchingChatIds !== null;

  /**
   * The other direction gets said out loud: OFF is the default, and it is now
   * the likeliest reason for an empty sidebar — a folder whose cards are all
   * archived shows nothing at all, where before it showed a list of faded
   * rows. The message names the "Archived" button in the filter bar directly,
   * which is the whole benefit of it being there: the fix is one click away,
   * in view, rather than two clicks deep in a modal.
   *
   * What it must NOT say any more is "no chats on an open card", nor talk
   * about cards at all. The scope withholds archived trees and nothing else,
   * and a tree can be archived with or without a card — a triggered chat or a
   * job step is archived by its own flag — so "chats on archived cards" would
   * undercount what the toggle brings back. "No unarchived chats" is the
   * narrower claim and the true one; it also stays true when there are simply
   * no chats, which "every chat here is archived" would not.
   *
   * `searching` cancels that, because it cancels the scope: a search runs
   * against everything, so blaming an empty result on hidden archived chats
   * would send the user to a button that would not have changed the answer.
   */
  const archivedHidden = !viewOptions.showArchived && !searching;
  const emptyMessage = isFiltered
    ? archivedHidden
      ? "No chats match the current filters. Archived chats are hidden."
      : "No chats match the current filters"
    : archivedHidden
      ? "No unarchived chats. Turn on “Archived” above to include archived chats."
      : "No chats yet. Create one to get started.";

  // Collapsed sidebar view — icon rail with logo + vertical buttons
  if (sidebarCollapsed) {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          paddingTop: 16,
          gap: 8,
        }}
      >
        <div
          style={{
            fontSize: 20,
            fontWeight: 700,
            color: "var(--chatlist-icon-active)",
            marginBottom: 8,
            userSelect: "none",
          }}
        >
          C
        </div>
        <SidebarControls
          orientation="vertical"
          onNewChat={() => {
            onToggleSidebar?.();
            setShowNew(true);
          }}
          claudeLoggedIn={claudeLoggedIn}
          onShowClaudeModal={onShowClaudeModal}
          onToggleSidebar={onToggleSidebar}
        />
      </div>
    );
  }

  return (
    // `position: relative` is what confines the selection bar to this column.
    // The sidebar owns one column of the viewport, and a viewport-spanning bar
    // here would lie across the chat pane beside it. On mobile this column IS
    // the screen, so the same absolute bar reads as a bottom action bar there
    // with no second branch — see SelectionBar's `position` prop.
    <div
      ref={listRootRef}
      data-chat-list-root=""
      // Focusable programmatically only — it takes no tab stop, and it is what
      // gives the selection's shortcuts a scope. See the keydown effect.
      tabIndex={-1}
      style={{ position: "relative", height: "100%", display: "flex", flexDirection: "column", outline: "none" }}
    >
      <SidebarHeader
        onToggleNew={() => setShowNew(!showNew)}
        claudeLoggedIn={claudeLoggedIn}
        onShowClaudeModal={onShowClaudeModal}
        onToggleSidebar={onToggleSidebar}
      />
      {/* Chats a Callboard restart cut off: in flow, above the space switcher
          and filters, so it moves the list down rather than covering a row.
          Not in the collapsed rail — there is no room to say it there. */}
      <InterruptedRunsBanner />
      {/* Desktop: the switcher is its own full-width row. Mobile: a one-line
          trigger at the start of the filter row (see ChatFilterBar's leading
          slot), with the notice moved below the row where it has room. */}
      {spacesEnabled && !isMobile && <SpaceSwitcher cards={cards} inset={FILTER_INSET} />}

      {chatViewError && (
        <p role="alert" style={{ color: "var(--danger)" }}>
          {chatViewError}
        </p>
      )}
      <ChatFilterBar
        filters={filters}
        viewOptions={viewOptions}
        onApply={handleApplyFilters}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onSearchSubmit={handleSearchSubmit}
        isSearching={isSearching}
        searchInputRef={searchInputRef}
        inset={FILTER_INSET}
        {...(spacesEnabled && isMobile && { leading: <SpaceSwitcher cards={cards} compact inset={FILTER_INSET} /> })}
      />
      {spacesEnabled && isMobile && <SpaceNotice style={{ margin: `6px ${FILTER_INSET}px 0` }} />}
      {/* One strip for the search's state, between the filter bar and the
          list: the active-search line and the all-spaces toggle share its
          divider, rather than each stacking a border of its own. */}
      {(searching || showSearchAllSpaces) && (
        <div style={{ display: "flex", flexDirection: "column", gap: 2, padding: "4px 0", borderBottom: "1px solid var(--border-light)" }}>
          {searching && (
            <ActiveSearchBar
              query={submittedQuery.trim()}
              resultCount={filteredChats.length}
              // Until the full list for this search has committed too, the count
              // would be taken over the first page only and read as final.
              isSearching={isSearching || committedScopeKey !== scopeKey}
              onClear={handleClearSearch}
              inset={FILTER_INSET}
            />
          )}
          {showSearchAllSpaces && (
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                // Taller on mobile: a finger-sized row, like the 32px clear button above.
                padding: `${isMobile ? 8 : 4}px ${FILTER_INSET}px`,
                fontSize: 12,
                color: "var(--text-muted)",
                cursor: "pointer",
              }}
            >
              <input type="checkbox" checked={searchAllSpaces} onChange={(e) => setSearchAllSpaces(e.target.checked)} style={{ margin: 0 }} />
              Search all spaces
            </label>
          )}
        </div>
      )}

      {showNew && <NewChatPanel onClose={() => setShowNew(false)} />}

      {/* Failures of an explicit request over rows the user chose — a bulk
          action, or a single delete the server refused. Everything else in
          this file that can fail is non-critical and stays silent (see
          `loadCards`, `loadDrafts`); "2 of 5 could not be updated" has to be
          said out loud. */}
      {bulkError && (
        <div
          role="alert"
          style={{
            margin: "8px 20px 0",
            padding: "8px 12px",
            borderRadius: 6,
            background: "var(--danger-bg)",
            color: "var(--danger)",
            fontSize: 12,
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
          }}
        >
          <span style={{ flex: 1 }}>{bulkError}</span>
          {/* A single-delete failure has no selection to exit, so without this
              the banner would outlive the page it was about. */}
          <button
            type="button"
            onClick={() => setBulkError(null)}
            aria-label="Dismiss"
            title="Dismiss"
            style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", padding: 0, lineHeight: 1, fontSize: 14 }}
          >
            ×
          </button>
        </div>
      )}

      <div
        style={{
          flex: 1,
          overflow: "auto",
          // Room for the bar while it is up, paid at the scroll container —
          // from the bar's
          // MEASURED height, not a constant. The bar's labels are this page's
          // words and its row wraps at narrow widths, so its height is a
          // function of the sidebar's width and of what is selected; a
          // constant was 76 and the bar is 84px at the 350px minimum. The
          // fallback only applies before the first measurement (or in an
          // environment with no layout at all).
          //
          // On mobile, outside selection mode, a small gap plus the safe-area
          // inset keeps the last chat clear of the home indicator / native
          // browser chrome. The padding is always there but can only be seen
          // once the content overflows, so a short list looks unchanged.
          // Skipped while "Load next page" is shown — a deliberate choice: the
          // button's own 16px wrapper is room enough, even though it does not
          // add the safe-area inset itself. Keyed on the same `showLoadMore`
          // that renders the button, so the two cannot disagree.
          paddingBottom: selectionMode ? (barHeight ?? SELECTION_BAR_FALLBACK_CLEARANCE) : isMobile && !showLoadMore ? MOBILE_LIST_BOTTOM_GAP : undefined,
        }}
      >
        {drafts.length > 0 && (
          <div style={{ borderBottom: "1px solid var(--chatlist-header-border)" }}>
            <button
              onClick={() => setStagingCollapsed(!stagingCollapsed)}
              style={{
                width: "100%",
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "8px 20px",
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                textTransform: "uppercase",
                letterSpacing: 0.5,
              }}
            >
              {stagingCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              <FileText size={13} />
              Staging ({drafts.length})
            </button>
            {!stagingCollapsed &&
              drafts.map((draft) => <DraftListItem key={draft.id} draft={draft} onClick={() => handleDraftClick(draft)} onDelete={handleDeleteDraft} />)}
          </div>
        )}

        {filteredChats.length === 0 && isInitialLoading && (
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", padding: 40 }}>
            <div
              style={{
                width: 24,
                height: 24,
                border: "3px solid var(--border)",
                borderTopColor: "var(--accent)",
                borderRadius: "50%",
                animation: "spin 0.8s linear infinite",
              }}
            />
            <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
          </div>
        )}
        {/* `!isSearching`: a submitted query has already widened the scope but
            its hits have not landed, so `isFiltered` is still false and the
            message below would tell a user with thousands of chats that they
            have none. Nothing at all is the honest thing to render for the one
            beat it takes — the search box is showing its own spinner. */}
        {filteredChats.length === 0 && !isInitialLoading && !isSearching && (
          <p style={{ padding: 20, color: "var(--chatlist-empty-text)", textAlign: "center" }}>{emptyMessage}</p>
        )}
        <ChatTreeList
          chats={filteredChats}
          refreshToken={listVersion}
          activeChatId={activeChatId}
          onChatClick={handleChatClick}
          onDelete={handleDelete}
          onToggleBookmark={handleToggleBookmark}
          onTogglePin={handleTogglePin}
          onEditTitle={handleEditTitle}
          onDetach={handleDetach}
          detachingIds={detachingIds}
          onSetChildArchived={handleSetChildArchived}
          showArchivedChildren={showArchivedChildren}
          foldAsides={foldAsides}
          liveChatIds={liveChatIds}
          cardMenuFor={cardMenuFor}
          sessionStatusFor={(chatId) => (activeSessions.has(chatId) ? { active: true, type: activeSessions.get(chatId)!.type } : undefined)}
          isAwaiting={(chatId) => awaitingChatIds.has(chatId)}
          isAwaitingBelow={(chatId) => awaitingBelowChatIds.has(chatId)}
          isDimmed={isDimmed}
          // Withheld until the cards are in: a row's selection scope reads its
          // card's state when it has one, and there is no honest scope to put a row in
          // before the card index exists. See `scopeOf`. (If `listCards` keeps
          // failing, `cardsLoaded` stays false and the list offers no bulk
          // selection at all — the row kebab's own actions are unaffected,
          // which is the same way the dim degrades.)
          selectionFor={cardsLoaded ? selectionProps : undefined}
          spaceChipFor={showSpaceChips ? (chat) => spaceById(chat.spaceId) : undefined}
          onMoveToFolder={(chat, currentFolder, pinned) =>
            setFolderTarget({
              chatId: chat.id,
              subject: `“${chatMeta(chat).title || chatMeta(chat).preview || "This chat"}”`.slice(0, 80),
              currentFolder,
              pinned,
            })
          }
          onMoveToSpace={
            spacesEnabled && spaces.length > 1
              ? (chat) =>
                  setMoveTarget({
                    chatIds: [chat.id],
                    subject: `“${chatMeta(chat).title || chatMeta(chat).preview || "This chat"}”`.slice(0, 80),
                    // The row says where it is even in the All view.
                    currentSpaceId: chat.spaceId,
                  })
              : undefined
          }
        />

        {viewOptions.showTriggered && triggeredCount > 0 && (
          <div
            style={{
              padding: "8px 20px",
              textAlign: "center",
              fontSize: 12,
              color: "var(--chatlist-empty-text)",
            }}
          >
            Showing {triggeredCount} triggered {triggeredCount === 1 ? "chat" : "chats"}
          </div>
        )}

        {showLoadMore && (
          <div style={{ padding: "16px 20px", borderTop: "1px solid var(--chatlist-item-border)" }}>
            <button
              onClick={loadMore}
              disabled={isLoadingMore}
              style={{
                width: "100%",
                background: "var(--chatlist-load-more-bg)",
                color: "var(--chatlist-load-more-text)",
                padding: "12px 16px",
                borderRadius: 8,
                fontSize: 14,
                border: "1px solid var(--chatlist-load-more-border)",
                cursor: isLoadingMore ? "default" : "pointer",
                opacity: isLoadingMore ? 0.6 : 1,
              }}
            >
              {isLoadingMore ? "Loading..." : "Load next page"}
            </button>
          </div>
        )}
      </div>

      {selectionMode && (
        <SelectionBar
          position="absolute"
          count={selectedIds.size}
          // The count names its unit, like the action labels — see
          // `bulkActions`. No "selected": the checked rows already say so,
          // and the sidebar has no width to spare for it.
          noun={selectedIds.size === 1 ? "chat" : "chats"}
          compact
          onMeasure={setBarHeight}
          // Mobile has no Ctrl/Cmd+A, so the button is the only way to reach
          // "all of them" there.
          onSelectAll={isMobile ? selectAllInScope : undefined}
          allSelected={allSelected}
          actions={bulkActions}
          onCancel={exitSelection}
          busy={bulkBusy}
        />
      )}

      {/* Delete is irreversible, so it asks — the one bulk action here that
          does. The wording follows the single-chat confirmation below it, and
          names what a bulk delete does NOT reach; see `bulkDeleteMessage`. */}
      <ConfirmModal
        isOpen={bulkDeleteConfirm}
        onClose={() => setBulkDeleteConfirm(false)}
        onConfirm={runBulkDelete}
        title={selectedIds.size === 1 ? "Delete Chat" : "Delete Chats"}
        message={bulkDeleteMessage}
        confirmText="Delete"
        confirmStyle="danger"
      />

      <ConfirmModal
        isOpen={deleteConfirmModal.isOpen}
        onClose={() => setDeleteConfirmModal({ isOpen: false, chatId: "", chatName: "" })}
        onConfirm={confirmDeleteChat}
        title="Delete Chat"
        message={`Are you sure you want to delete the chat "${deleteConfirmModal.chatName}"? This action cannot be undone.`}
        confirmText="Delete"
        confirmStyle="danger"
      />

      {/*
       * Mounted HERE, at the page, and not inside the row whose title it edits
       * — the dialog holds in-flight request state (a regeneration is a model
       * call several seconds long), and a row is remounted by any refresh that
       * changes its shape: the 15s poll folding it into a lineage group, an SSE
       * metadata bump, a filter change moving it between sections. State held
       * down there is dropped mid-request. This is the surviving half of the
       * reasoning that used to justify hoisting `regeneratingTitleIds` to the
       * page; the set itself is gone because nothing in a row fires a request
       * any more, but the constraint that made it necessary has not moved.
       */}
      {moveTarget && (
        <MoveToSpaceModal
          chatIds={moveTarget.chatIds}
          subject={moveTarget.subject}
          currentSpaceId={moveTarget.currentSpaceId ?? (listSpace === ALL_SPACES ? undefined : listSpace)}
          onClose={() => setMoveTarget(null)}
          onMoved={() => {
            exitSelection();
            void load();
            void loadCards();
          }}
        />
      )}

      {folderTarget && (
        <MoveToFolderModal
          subject={folderTarget.subject}
          currentFolder={folderTarget.currentFolder}
          pinned={folderTarget.pinned}
          existingFolders={existingSidebarFolders}
          starredFolders={starredFolders.favorites}
          onToggleStar={starredFolders.toggle}
          starDisabled={!starredFolders.ready}
          starError={starredFolders.ready ? starredFolders.writeError : starredFolders.error}
          onSubmit={(folder) => handleSetFolder(folderTarget.chatId, folder)}
          onClose={() => setFolderTarget(null)}
        />
      )}

      {editTitleFor && (
        <EditTitleModal
          chatId={editTitleFor.chatId}
          currentTitle={editTitleFor.currentTitle}
          fallbackName={editTitleFor.fallbackName}
          onClose={() => setEditTitleFor(null)}
          onSaved={(title) => applyTitle(editTitleFor.chatId, title)}
        />
      )}
    </div>
  );
}
