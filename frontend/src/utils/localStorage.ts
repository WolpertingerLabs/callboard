import { normalizePermissions } from "shared/types/permissions.js";
import type { DefaultPermissions, EffortLevel, UiAgentProviderKind } from "shared/types/index.js";
import { ARTIFACT_ID_PATTERN, isValidStorageKey, UI_AGENT_PROVIDER_KINDS } from "shared/types/index.js";
import { READ_ALOUD_SPEEDS } from "shared/types/readAloud.js";

export type { EffortLevel };
export type AgentProviderKind = UiAgentProviderKind;

const STORAGE_KEYS = {
  SETTINGS: "claude-code-settings",
} as const;

interface RecentDirectory {
  path: string;
  lastUsed: string;
}

export type ThemeMode = "light" | "dark" | "system";

/**
 * The sidebar's sections, as `sectionChatRows` keys them: Pinned, Recent, and
 * one `folder:<name>` per sidebar folder on screen.
 *
 * The keys are persisted, so treat them the way the wire rules treat a field
 * name: relabel the headers freely, never rename these. The record they live
 * in is shared with a pre-#440 bundle's `active`/`inactive` keys for the
 * Open/Archived split this replaced — see {@link LocalStorageData.chatSectionsExpanded}.
 * The `folder:` prefix keeps a folder named "pinned" or "recent" from
 * colliding with those sections' own keys.
 *
 * A folder's entry outlives the folder: once no chat names it the key is
 * simply never read again, and a folder recreated under the same name comes
 * back folded the way the user left it.
 */
export type ChatSectionKey = "pinned" | "recent" | `folder:${string}`;

interface LocalStorageData {
  defaultPermissions?: DefaultPermissions;
  /** Model safety review for new chats (shared/types/permissions.ts). Absent = off. */
  defaultModelReview?: boolean;
  recentDirectories?: RecentDirectory[];
  maxTurns?: number;
  /**
   * The two halves of the old `Auto-create` + `Worktree` checkbox pair.
   *
   * @deprecated Superseded by {@link worktreeByDefault}. Unread — kept as
   * fields only so a bundle predating the change, open in another tab, still
   * parses the store it shares with this one.
   *
   * Deliberately *not* migrated into `worktreeByDefault`: under the old gated
   * semantics `useWorktree: true` meant "checked while a branch change was
   * pending", and it did nothing at all on a chat with no branch change.
   * Reading it as the new preference would start minting worktrees for chats
   * the user never asked to isolate.
   */
  useWorktree?: boolean;
  /** @deprecated See {@link useWorktree}. */
  autoCreateBranch?: boolean;
  /** BranchSelector's "New worktree" toggle, restored on the next new chat. */
  worktreeByDefault?: boolean;
  /**
   * The space this browser last had open (a space id, or "all"). Only the
   * fallback for a tab that opens with no `?space=` and no per-tab choice of
   * its own — the URL and the tab's sessionStorage win, so two tabs can sit
   * in different spaces.
   */
  lastSpace?: string;
  showTriggeredChats?: boolean;
  /**
   * Whether the sidebar includes chats on an archived card — closed or hidden.
   * A chat on NO card is not archived and is in the list either way.
   * Absent means "never chosen" — see {@link getChatsShowArchived}, which seeds
   * it from the two keys below rather than defaulting blindly.
   */
  chatsShowArchived?: boolean;
  /**
   * Sidebar scoped to chats on an open card (and their descendants).
   *
   * @deprecated Superseded by {@link chatsShowArchived}. Read once, to seed it;
   * never written again. Still declared because an older bundle open in another
   * tab both reads and writes it.
   */
  chatsCardsOnly?: boolean;
  /**
   * The old three-way card-lifecycle scope: "all" | "active" | "inactive".
   *
   * @deprecated See {@link chatsCardsOnly}. Typed loosely because it is now
   * only ever compared against, never sent anywhere.
   */
  chatsCardLifecycle?: string;
  /**
   * The old "Dim inactive chats" switch.
   *
   * @deprecated The dim is unconditional now, so nothing reads or writes this.
   * Left declared to document that an older bundle still writes it and still
   * reads it back, so it must not be stripped. The declaration is not what
   * preserves it: `getStorageData` casts the whole parsed blob and
   * `setStorageData` re-serialises it, so every key round-trips whether this
   * interface names it or not. Anything that starts picking fields out of the
   * parsed object would break that, and this is the note saying why not to.
   */
  chatsDimCardless?: boolean;
  /**
   * Which sidebar sections are expanded. An absent key — and an absent record
   * — means expanded: the sections only exist when something is pinned, so a
   * first-run default of collapsed would hide chats the user never chose to
   * hide, including the ones they just pinned.
   *
   * `Partial<Record<string, boolean>>` rather than being keyed on
   * {@link ChatSectionKey}, because this record is shared across bundles and
   * two generations of section have written into it. A bundle predating #440
   * stores `active`/`inactive` here for the Open/Archived split that the
   * "Show archived" toggle replaced; this one stores `pinned`/`recent`. The
   * keys do not collide, {@link saveChatSectionExpanded} merges rather than
   * replaces, and neither bundle can read the other's — so the older tab keeps
   * its collapsed sections and this one keeps the entry that would otherwise
   * be deleted out from under it.
   */
  chatSectionsExpanded?: Partial<Record<string, boolean>>;
  /**
   * The daemon build id whose reload prompt the user waved off. Keyed by the
   * id, not a boolean, so the *next* upgrade is announced again — see
   * `utils/buildIdentity.ts`.
   *
   * Shared across tabs on this origin, which is the intent: one "not now"
   * quiets the fleet, not just the tab it was clicked in. Note that the store
   * alone does not achieve that — an already-open tab reads this once at mount
   * and would never see a later write. `StaleBundleBanner` carries a `storage`
   * listener for that, and an upgrade is precisely the case where every tab
   * already has the banner up.
   */
  dismissedStaleBuildId?: string;
  /** What the interrupted-runs banner showed when its ✕ was clicked; see {@link getDismissedInterruptedRuns}. */
  dismissedInterruptedRuns?: DismissedInterruptedRuns;
  themeMode?: ThemeMode;
  customThemeName?: string | null;
  sidebarCollapsed?: boolean;
  /** Desktop sidebar width in pixels when expanded. Clamped to >= SIDEBAR_MIN_WIDTH on read. */
  sidebarWidth?: number;
  // Retired keys, deliberately left out: `sidebarViewMode` (the removed
  // Folders/Jobs sidebar views), `folderMaxAgeDays` and `folderShowSizes`.
  // Stores written by older bundles still carry them; nothing reads them, so a
  // persisted `sidebarViewMode: "folders"` simply lands on the chat list.
  // Likewise `boardClosedExpanded`, `boardViewMode`, `boardShowPaths` and
  // `boardRowsExpanded`, from the removed Board's Cards and List views.
  /** Which half of a chat's git view shows. Global, not per chat. Absent = changes. */
  chatGitTab?: "changes" | "prs";
  /** User's last-selected provider in the New Chat panel — persisted so the
   * toggle remembers their choice across page reloads. */
  defaultProvider?: AgentProviderKind;
  defaultPiModel?: string;
  /** User's last-selected reasoning effort in the New Chat panel. Shared by
   * every reasoning-capable provider. Stored even when the provider is Claude
   * Code so toggling back restores the prior selection. The key keeps its
   * OpenRouter-era name so existing stored preferences survive. */
  defaultOpenRouterEffort?: EffortLevel;
  /** User's last-selected Anthropic model (alias or full ID) for Claude Code
   * chats in the New Chat panel. Stored separately from the other providers'
   * models so toggling providers restores each one's prior selection.
   * Empty/absent means "use the global default from Settings → API". */
  defaultClaudeModel?: string;
  /** User's last-selected Codex model (e.g. "gpt-6.2-sol") for Codex chats in the
   * New Chat panel. Stored separately from the Claude model so toggling
   * providers restores each one's prior selection. Empty/absent means "use the
   * global default from Settings → API". */
  defaultCodexModel?: string;
  /** Last-picked API profile id per provider, for the New Chat panel. */
  defaultApiProfiles?: Record<string, string>;
  /** Whether tool call inputs/results render JSON pretty-printed (true) or
   * as the raw string (false). Superseded by {@link jsonViewMode}; kept so
   * existing stored preferences migrate ("false" → "raw"). */
  jsonPrettyPrint?: boolean;
  /** How tool call inputs/results render JSON: collapsible key-value tree,
   * pretty-printed JSON text, or the raw string. Toggled inline from any
   * tool view. */
  jsonViewMode?: JsonViewMode;
  /**
   * "Allow saving" for one artifact on one storage key, keyed
   * `<artifactId>/<storageKey>` (neither pattern admits a `/`). The value is
   * the artifact's server-issued `created` timestamp at the time of the tick,
   * so a grant names one artifact, not just an id: delete + recreate under the
   * same id gives a new `created`, and the old entry stops counting. Unticking
   * deletes the entry. This is a request, never a grant: the renderer takes
   * the lesser of it and the artifact's *current* declared access — see
   * {@link getArtifactWriteGrant}.
   */
  artifactWriteGrants?: Partial<Record<string, string>>;
  /** The aside options row's Read only toggle, as last left. Absent = off. */
  asideReadOnly?: boolean;
  /** The composer's "Enter interrupts · ⌥Enter enqueues" hint was dismissed. Absent = shown. */
  busyHintDismissed?: boolean;
  /**
   * The last explicit harness/model an aside was asked on — offered as a
   * one-click recent choice, never pre-selected (the default stays "Same as
   * chat": a stored model may belong to another harness than the chat's).
   */
  asideRecentTarget?: AsideTarget;
  /** The desktop aside panel's dragged width, px. */
  asidePanelWidth?: number;
  /**
   * The read-aloud player's last playback speed, one of `READ_ALOUD_SPEEDS`.
   * Client-only (`HTMLMediaElement.playbackRate`), never sent to the server.
   * Absent or unknown = 1×.
   */
  readAloudRate?: number;
  /**
   * Whether runs of agent actions (tool calls, thinking) between messages
   * start folded into a summary row or open. Absent or unknown = collapsed.
   * A chat's own toggles (see {@link getActionGroupStates}) beat this.
   */
  agentActionsDisplay?: AgentActionsDisplay;
}

export type AgentActionsDisplay = "collapsed" | "expanded";
const AGENT_ACTIONS_DISPLAYS: readonly AgentActionsDisplay[] = ["collapsed", "expanded"];

/** A harness, and optionally a model on it, for an aside. */
export interface AsideTarget {
  provider: UiAgentProviderKind;
  model?: string;
}

export type JsonViewMode = "tree" | "pretty" | "raw";

/** Check if a path is inside the Callboard agent-workspaces directory (excluded from recommended folders). */
function isCallboardWorkspacePath(path: string): boolean {
  return path.includes("/.callboard/agent-workspaces/") || path.endsWith("/.callboard/agent-workspaces");
}

function getStorageData(): LocalStorageData {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.SETTINGS);
    const parsed: unknown = stored ? JSON.parse(stored) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as LocalStorageData) : {};
  } catch {
    return {};
  }
}

function setStorageData(data: LocalStorageData): void {
  try {
    localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(data));
  } catch {
    // Ignore localStorage errors (e.g., quota exceeded)
  }
}

/**
 * Read-modify-write of the settings blob: a patch of fields to set, or a
 * mutator for anything that deletes or merges. Every other key round-trips
 * untouched — see {@link LocalStorageData.chatsDimCardless} for why that matters.
 */
function updateStorage(update: Partial<LocalStorageData> | ((data: LocalStorageData) => void)): void {
  const data = getStorageData();
  if (typeof update === "function") update(data);
  else Object.assign(data, update);
  setStorageData(data);
}

/**
 * A stored value checked against the values this bundle knows, else `fallback`.
 * The store is JSON shared with bundles this one has never met, so an unknown
 * value is a fallback, never a cast.
 */
function readEnum<T extends string, F>(value: unknown, allowed: readonly T[], fallback: F): T | F {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/**
 * `localStorage.getItem` for the few preferences kept under their own key rather
 * than in the settings blob — `null` where storage is unavailable (disabled,
 * sandboxed, or full), instead of a throw.
 */
export function readStorageItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** `localStorage.setItem`, ignoring an unavailable or full store like every save here does. */
export function writeStorageItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore localStorage errors (e.g., quota exceeded)
  }
}

/** `localStorage.removeItem`, ignoring an unavailable store. */
function removeStorageItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore localStorage errors
  }
}

/**
 * Unsent composer text, per chat — see {@link getComposerDraft}.
 *
 * Its own key rather than a field of the settings blob: it is written on
 * (debounced) keystrokes, and every write to the blob re-serialises every
 * preference in it.
 */
const COMPOSER_DRAFTS_KEY = "callboard-composer-drafts";
/** Most drafts kept; past it the least recently edited go first. */
export const COMPOSER_DRAFTS_MAX = 50;
/** The new-chat composer's draft key. Not a possible chat id: `/chat/new` is that route. */
export const NEW_CHAT_DRAFT_KEY = "new";
/** A draft untouched this long is dropped on the next write — usually a chat since deleted. */
export const COMPOSER_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface ComposerDraftEntry {
  text: string;
  /** Epoch ms of the last write; what eviction orders by. */
  at: number;
}

function readComposerDrafts(): Record<string, ComposerDraftEntry> {
  try {
    const parsed: unknown = JSON.parse(readStorageItem(COMPOSER_DRAFTS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // Shared with other bundles and hand edits: keep only well-formed entries.
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (e): e is [string, ComposerDraftEntry] => typeof e[1]?.text === "string" && e[1].text !== "" && typeof e[1]?.at === "number",
      ),
    );
  } catch {
    return {};
  }
}

/**
 * The text left unsent in a chat's composer, or "" for none.
 *
 * `key` is the chat id, or a fixed key for the new-chat composer. Drafts are
 * per chat, not per `cwd`: two chats on one folder each keep their own.
 */
export function getComposerDraft(key: string): string {
  return readComposerDrafts()[key]?.text ?? "";
}

/**
 * Store (or, for "", forget) a chat's unsent composer text.
 *
 * Read-modify-write of the whole record, so another tab's drafts for other
 * chats survive. Bounded on every write: entries older than
 * {@link COMPOSER_DRAFT_MAX_AGE_MS} go, then the least recently written past
 * {@link COMPOSER_DRAFTS_MAX}. A deleted chat's draft is never read again, and
 * this is how it eventually leaves.
 */
export function saveComposerDraft(key: string, text: string, now = Date.now()): void {
  const drafts = readComposerDrafts();
  if (text) drafts[key] = { text, at: now };
  else if (key in drafts) delete drafts[key];
  else return;
  const kept = Object.entries(drafts)
    .filter(([, d]) => now - d.at <= COMPOSER_DRAFT_MAX_AGE_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, COMPOSER_DRAFTS_MAX);
  if (kept.length === 0) removeStorageItem(COMPOSER_DRAFTS_KEY);
  else writeStorageItem(COMPOSER_DRAFTS_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/**
 * Nodes the user has collapsed inside an expanded sidebar chat tree — see
 * {@link getChatTreeCollapsedIds}.
 *
 * Only the COLLAPSED ids are stored, so every node defaults to expanded and an
 * empty store means "nothing folded". Keyed by chat id: the fold is about one
 * chat's node, not about its directory (`cwd`) or workspace. Its own key, like
 * the composer drafts, so a click does not re-serialise the settings blob.
 */
export const CHAT_TREE_COLLAPSED_KEY = "callboard-chat-tree-collapsed";
/**
 * Most collapsed nodes remembered; past it the least recently collapsed go
 * first. A count cap and no age limit: a fold the user made should not quietly
 * reopen because they were away for a while.
 */
export const CHAT_TREE_COLLAPSED_MAX = 200;

/**
 * Top-level tree CARDS (the sidebar's group rows) the user has OPENED. Cards
 * start closed; only the opened ones are stored, bounded like
 * {@link CHAT_TREE_COLLAPSED_KEY} and by the same cap.
 *
 * A key of its own rather than a namespace inside that store: a card is keyed
 * by its group's `rootKey`, which is usually the ROOT's chat id — the very id
 * the root's own node is folded under there. The two are different states
 * (one shows the tree under the card at all, the other keeps the root row and
 * hides its children), so sharing ids in one record would make either toggle
 * flip the other.
 */
export const CHAT_TREE_CARDS_EXPANDED_KEY = "callboard-chat-tree-cards-expanded";
/**
 * Where #564 stored the cards the user folded, when cards started open. Read
 * by nothing now; cleared on read so it does not linger.
 */
const LEGACY_CHAT_TREE_CARDS_COLLAPSED_KEY = "callboard-chat-tree-cards-collapsed";

/** id → epoch ms it was stored at (what eviction orders by). */
function readIdRecord(key: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readStorageItem(key) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // Shared with other bundles and hand edits: keep only well-formed entries.
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
  } catch {
    return {};
  }
}

/**
 * Read-modify-write of the whole record, so another tab's folds survive.
 * Bounded on every write to the {@link CHAT_TREE_COLLAPSED_MAX} most recently
 * collapsed; a deleted chat's fold is never read again, and this is how it
 * eventually leaves.
 */
function saveIdRecord(key: string, id: string, present: boolean, now: number): void {
  const entries = readIdRecord(key);
  if (present) entries[id] = now;
  else if (id in entries) delete entries[id];
  else return;
  const kept = Object.entries(entries)
    .sort(([, a], [, b]) => b - a)
    .slice(0, CHAT_TREE_COLLAPSED_MAX);
  if (kept.length === 0) removeStorageItem(key);
  else writeStorageItem(key, JSON.stringify(Object.fromEntries(kept)));
}

/** The chat ids whose nodes are collapsed in the sidebar's expanded trees. */
export function getChatTreeCollapsedIds(): Set<string> {
  return new Set(Object.keys(readIdRecord(CHAT_TREE_COLLAPSED_KEY)));
}

/** Remember (or forget) that a tree node is collapsed. */
export function saveChatTreeNodeCollapsed(chatId: string, collapsed: boolean, now = Date.now()): void {
  saveIdRecord(CHAT_TREE_COLLAPSED_KEY, chatId, collapsed, now);
}

/**
 * The group `rootKey`s whose top-level tree cards the user has opened. Also
 * drops the legacy folded-cards record — a no-op once it is gone.
 */
export function getChatTreeCardExpandedKeys(): Set<string> {
  removeStorageItem(LEGACY_CHAT_TREE_CARDS_COLLAPSED_KEY);
  return new Set(Object.keys(readIdRecord(CHAT_TREE_CARDS_EXPANDED_KEY)));
}

/** Remember (or forget) that a top-level tree card is open. */
export function saveChatTreeCardExpanded(rootKey: string, expanded: boolean, now = Date.now()): void {
  saveIdRecord(CHAT_TREE_CARDS_EXPANDED_KEY, rootKey, expanded, now);
}

/**
 * The action groups (folded runs of tool calls and thinking, see
 * `utils/actionGrouping.ts`) the user has explicitly opened or closed, per
 * chat. Only explicit toggles are stored, as `true`/`false`: an unstored group
 * follows the current default, so changing the default re-flows every group the
 * user never touched and leaves the ones they did alone.
 *
 * Keyed by chat id: expansion is owned view state, never keyed on `cwd`. Its own
 * key, like the composer drafts, so a click does not re-serialise the settings
 * blob.
 */
export const ACTION_GROUPS_KEY = "callboard-action-groups";
/**
 * Most chats remembered; past it the least recently toggled go first. With
 * {@link ACTION_GROUPS_MAX_KEYS} this keeps the record under ~200KB even with
 * long keys, well clear of the origin quota the drafts and settings share
 * (writes past it fail silently).
 */
export const ACTION_GROUPS_MAX_CHATS = 40;
/** Most groups remembered per chat; past it the oldest toggles go first. */
export const ACTION_GROUPS_MAX_KEYS = 80;

interface ActionGroupsEntry {
  /** Epoch ms of the chat's last toggle; what chat eviction orders by. */
  at: number;
  /** Group key → open. Insertion order is toggle order (re-toggling moves a key to the end). */
  open: Record<string, boolean>;
}

function readActionGroups(): Record<string, ActionGroupsEntry> {
  try {
    const parsed: unknown = JSON.parse(readStorageItem(ACTION_GROUPS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // Shared with other bundles and hand edits: keep only well-formed entries.
    const out: Record<string, ActionGroupsEntry> = {};
    for (const [chatId, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { at, open } = entry as { at?: unknown; open?: unknown };
      if (typeof at !== "number" || !Number.isFinite(at) || !open || typeof open !== "object" || Array.isArray(open)) continue;
      out[chatId] = { at, open: Object.fromEntries(Object.entries(open).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) };
    }
    return out;
  } catch {
    return {};
  }
}

/** The groups in one chat the user has explicitly opened (`true`) or closed (`false`). */
export function getActionGroupStates(chatId: string): Record<string, boolean> {
  return readActionGroups()[chatId]?.open ?? {};
}

/**
 * Remember an explicit open/close of one group in one chat. Read-modify-write
 * of the whole record, so another tab's chats survive; bounded on every write.
 */
export function saveActionGroupState(chatId: string, groupKey: string, open: boolean, now = Date.now()): void {
  const all = readActionGroups();
  const states = { ...all[chatId]?.open };
  delete states[groupKey];
  states[groupKey] = open;
  const keys = Object.keys(states);
  for (const stale of keys.slice(0, Math.max(0, keys.length - ACTION_GROUPS_MAX_KEYS))) delete states[stale];
  all[chatId] = { at: now, open: states };
  const kept = Object.entries(all)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, ACTION_GROUPS_MAX_CHATS);
  writeStorageItem(ACTION_GROUPS_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** Whether runs of agent actions start collapsed into a summary (the default) or expanded. */
export function getAgentActionsDisplay(): AgentActionsDisplay {
  return readEnum(getStorageData().agentActionsDisplay, AGENT_ACTIONS_DISPLAYS, "collapsed");
}

export function saveAgentActionsDisplay(mode: AgentActionsDisplay): void {
  updateStorage({ agentActionsDisplay: mode });
  window.dispatchEvent(new Event(AGENT_ACTIONS_DISPLAY_CHANGE_EVENT));
}

/** Same-tab notification that {@link saveAgentActionsDisplay} ran; the `storage` event covers other tabs. */
export const AGENT_ACTIONS_DISPLAY_CHANGE_EVENT = "agent-actions-display-change";

export function getDefaultPermissions(): DefaultPermissions {
  const data = getStorageData();
  return normalizePermissions(data.defaultPermissions);
}

export function saveDefaultPermissions(permissions: DefaultPermissions): void {
  updateStorage({ defaultPermissions: normalizePermissions(permissions) });
}

export function getDefaultModelReview(): boolean {
  return getStorageData().defaultModelReview === true;
}

export function saveDefaultModelReview(on: boolean): void {
  updateStorage({ defaultModelReview: on });
}

const KNOWN_PROVIDERS: ReadonlySet<AgentProviderKind> = new Set(UI_AGENT_PROVIDER_KINDS);

export function getDefaultProvider(): AgentProviderKind {
  // Validate against the known set on read — protects against stale or
  // forward-compat values (e.g. an experimental "codex" written by a
  // future build then opened in an older one). Unknown → claude-code.
  // This is also what retires a saved `"openrouter"`, `"cline"` or `"acp"` default: the harness is
  // gone from the set, so the stored preference lapses to claude-code on the
  // next read rather than needing a migration.
  return readEnum(getStorageData().defaultProvider, UI_AGENT_PROVIDER_KINDS, "claude-code");
}

export function saveDefaultProvider(provider: AgentProviderKind): void {
  if (!KNOWN_PROVIDERS.has(provider)) return;
  updateStorage({ defaultProvider: provider });
}

/**
 * Last per-chat pi model, remembered across New Chat panels. Empty means "use the default from Settings → API".
 */
export function getDefaultPiModel(): string {
  const data = getStorageData();
  return typeof data.defaultPiModel === "string" ? data.defaultPiModel : "";
}

export function saveDefaultPiModel(model: string): void {
  updateStorage({ defaultPiModel: model });
}

/** Preserve stored strings, including stale/future levels, so the picker can
 * explain unsupported overrides rather than silently downgrading to default. */
export function getDefaultOpenRouterEffort(): EffortLevel | undefined {
  const data = getStorageData();
  const stored = data.defaultOpenRouterEffort;
  return typeof stored === "string" && stored.length > 0 ? stored : undefined;
}

export function saveDefaultOpenRouterEffort(effort: EffortLevel | undefined): void {
  updateStorage((data) => {
    if (effort === undefined) {
      delete data.defaultOpenRouterEffort;
    } else {
      data.defaultOpenRouterEffort = effort;
    }
  });
}

/**
 * Last-selected Anthropic model for Claude Code chats. Returns `""` when
 * nothing has been stored — the New Chat selector treats empty as "use the
 * global default configured in Settings → API".
 */
export function getDefaultClaudeModel(): string {
  const data = getStorageData();
  return typeof data.defaultClaudeModel === "string" ? data.defaultClaudeModel : "";
}

export function saveDefaultClaudeModel(model: string): void {
  const trimmed = model.trim();
  updateStorage((data) => {
    if (trimmed.length === 0) {
      delete data.defaultClaudeModel;
    } else {
      data.defaultClaudeModel = trimmed;
    }
  });
}

/**
 * Last-selected Codex model for Codex chats. Returns `""` when nothing has
 * been stored — the New Chat selector treats empty as "use the global default
 * configured in Settings → API".
 */
export function getDefaultCodexModel(): string {
  const data = getStorageData();
  return typeof data.defaultCodexModel === "string" ? data.defaultCodexModel : "";
}

export function saveDefaultCodexModel(model: string): void {
  const trimmed = model.trim();
  updateStorage((data) => {
    if (trimmed.length === 0) {
      delete data.defaultCodexModel;
    } else {
      data.defaultCodexModel = trimmed;
    }
  });
}

/**
 * The API profile last picked on the New Chat panel for each provider — the
 * same "remember the last choice" as the model and effort above. Ids only;
 * whether one still exists is decided against the live list
 * (utils/apiProfileChoice.ts), never here.
 */
export function getDefaultApiProfiles(): Record<string, string> {
  const stored = getStorageData().defaultApiProfiles;
  if (!stored || typeof stored !== "object") return {};
  return Object.fromEntries(Object.entries(stored).filter(([, id]) => typeof id === "string" && id.length > 0 && id.length <= 128));
}

export function saveDefaultApiProfile(provider: string, id: string): void {
  updateStorage((data) => {
    data.defaultApiProfiles = { ...(data.defaultApiProfiles ?? {}), [provider]: id };
  });
}

const DEFAULT_MAX_TURNS = 200;

export function getMaxTurns(): number {
  const data = getStorageData();
  return data.maxTurns ?? DEFAULT_MAX_TURNS;
}

export function saveMaxTurns(value: number): void {
  updateStorage({ maxTurns: value });
}

export function getRecentDirectories(): RecentDirectory[] {
  const data = getStorageData();
  return (data.recentDirectories || []).filter((dir) => !isCallboardWorkspacePath(dir.path));
}

export function addRecentDirectory(path: string): void {
  updateStorage((data) => {
    const existing = data.recentDirectories || [];

    // Remove existing entry for this path
    const filtered = existing.filter((dir) => dir.path !== path);

    // Add to front with current timestamp
    data.recentDirectories = [{ path, lastUsed: new Date().toISOString() }, ...filtered].slice(0, 5); // Keep only top 5
  });
}

export function removeRecentDirectory(path: string): void {
  updateStorage((data) => {
    data.recentDirectories = (data.recentDirectories || []).filter((dir) => dir.path !== path);
  });
}

export function getWorktreeByDefault(): boolean {
  const data = getStorageData();
  // Coerced on read, like `getDefaultProvider` validates on read: the store is
  // JSON someone else's build wrote, and `?? false` passes a stored `"yes"`
  // straight through to a checkbox's `checked=`, where a string is not a
  // boolean and React has to guess.
  return data.worktreeByDefault === true;
}

export function saveWorktreeByDefault(value: boolean): void {
  updateStorage({ worktreeByDefault: value });
}

export function getShowTriggeredChats(): boolean {
  const data = getStorageData();
  return data.showTriggeredChats ?? false;
}

export function saveShowTriggeredChats(value: boolean): void {
  updateStorage({ showTriggeredChats: value });
}

/**
 * Whether the sidebar includes chats on an archived card — closed or hidden.
 * A chat on no card at all is not archived and is in the list either way, so
 * this decides strictly fewer rows than its name once implied.
 *
 * Migrates the three-way scope this replaced, once, on first read: a stored
 * scope of "all" or "inactive" was showing the user archived rows, so it seeds
 * ON; "active" — or the older `cardsOnly` boolean it aliased — was hiding them,
 * so it seeds OFF. A store with neither seeds OFF, the new default, rather than
 * inheriting the old "all": hiding archived chats IS the change.
 *
 * The legacy pair is resolved the way the bundle that wrote it did (explicit
 * scope wins; else `cardsOnly: true` meant "active") rather than by reading
 * `chatsCardLifecycle` alone. That is deliberate and it changes no answer
 * today: every branch `cardsOnly` can reach returns `false`, which is also
 * where an unrecognised store lands. It is here to state which preference is
 * being migrated, so that flipping the default later cannot quietly turn "this
 * user asked for open cards only" into "this user never chose".
 *
 * `typeof === "boolean"` on the new key rather than `??` because this is JSON
 * another bundle version or a hand edit could have written anything into, and
 * the answer decides which scope goes out as a query param.
 *
 * The legacy keys are read, never written back — {@link saveChatsShowArchived}
 * touches only the new one, so they stop tracking the user's choice from the
 * first save. They are not deleted either: the store round-trips every key it
 * holds, and an older bundle in another tab still reads them.
 */
export function getChatsShowArchived(): boolean {
  const data = getStorageData();
  if (typeof data.chatsShowArchived === "boolean") return data.chatsShowArchived;
  const legacyScope = data.chatsCardLifecycle ?? (data.chatsCardsOnly === true ? "active" : undefined);
  return legacyScope === "all" || legacyScope === "inactive";
}

export function saveChatsShowArchived(value: boolean): void {
  updateStorage({ chatsShowArchived: value });
}

/**
 * Expanded unless explicitly collapsed — see the field's note.
 *
 * `!== false` rather than `?? true` so the return is always a real boolean:
 * this value is parsed out of JSON, so a hand-edited or cross-version store
 * can hold anything, and the callers render `isExpanded(key) && rows`. A
 * stored `0` reaching that would put a literal "0" in the sidebar where the
 * rows belong.
 */
export function getChatSectionExpanded(key: ChatSectionKey): boolean {
  const data = getStorageData();
  return data.chatSectionsExpanded?.[key] !== false;
}

/**
 * Merge, never replace: the record also holds an older bundle's `active` and
 * `inactive` keys, and a write that dropped them would reset that tab's
 * sidebar on the first click in this one.
 */
export function saveChatSectionExpanded(key: ChatSectionKey, expanded: boolean): void {
  updateStorage((data) => {
    data.chatSectionsExpanded = { ...data.chatSectionsExpanded, [key]: expanded };
  });
}

/**
 * The build id whose reload prompt was dismissed, or `null`.
 *
 * Type-checked on the way out rather than trusted: this is JSON on disk, and a
 * non-string here is compared against a real build id by `shouldPromptReload`.
 * A stored `0` would never match one, so the failure mode is silent — the
 * prompt reappears — but "silently ignore the store" is the behaviour to pick
 * deliberately, not to arrive at by accident.
 */
export function getDismissedStaleBuildId(): string | null {
  const data = getStorageData();
  return typeof data.dismissedStaleBuildId === "string" ? data.dismissedStaleBuildId : null;
}

export function saveDismissedStaleBuildId(buildId: string): void {
  updateStorage({ dismissedStaleBuildId: buildId });
}

/**
 * The cut-off chats the interrupted-runs banner was dismissed for: how many,
 * and the newest cut-off time among them. The banner stays hidden until a
 * chat is flagged after that time (a later restart), or — when the list
 * could not be read — until the count grows past it.
 */
export interface DismissedInterruptedRuns {
  count: number;
  /** ISO time, or null when the list could not be read at dismissal. */
  newestAt: string | null;
}

export function getDismissedInterruptedRuns(): DismissedInterruptedRuns | null {
  const value = getStorageData().dismissedInterruptedRuns;
  if (!value || typeof value !== "object" || typeof value.count !== "number") return null;
  return { count: value.count, newestAt: typeof value.newestAt === "string" ? value.newestAt : null };
}

export function saveDismissedInterruptedRuns(value: DismissedInterruptedRuns): void {
  updateStorage({ dismissedInterruptedRuns: value });
}

const JSON_VIEW_MODES: readonly JsonViewMode[] = ["tree", "pretty", "raw"];

export function getJsonViewMode(): JsonViewMode {
  const data = getStorageData();
  // Migrate the pre-tree boolean preference: an explicit "raw" choice is
  // preserved; pretty-printing (or no preference) upgrades to the tree view.
  return readEnum(data.jsonViewMode, JSON_VIEW_MODES, data.jsonPrettyPrint === false ? "raw" : "tree");
}

export function saveJsonViewMode(mode: JsonViewMode): void {
  updateStorage({ jsonViewMode: mode });
}

/** The read-aloud speed last chosen — {@link readEnum}'s check, for a number. */
export function getReadAloudRate(): number {
  const value = getStorageData().readAloudRate;
  return typeof value === "number" && (READ_ALOUD_SPEEDS as readonly number[]).includes(value) ? value : 1;
}

export function saveReadAloudRate(rate: number): void {
  updateStorage({ readAloudRate: rate });
}

function artifactWriteGrantKey(artifactId: string, storageKey: string): string | null {
  return ARTIFACT_ID_PATTERN.test(artifactId) && isValidStorageKey(storageKey) ? `${artifactId}/${storageKey}` : null;
}

/**
 * Whether the user ticked "allow saving" for this artifact — the one created at
 * `created`, not merely one with this id — on this key, in this browser.
 * Shared by the standalone page and the Settings preview. Compared as a string
 * because this is JSON another bundle or a hand edit could have written
 * anything into, and the answer decides whether a frame may write.
 */
export function getArtifactWriteGrant(artifactId: string, created: string, storageKey: string): boolean {
  const k = artifactWriteGrantKey(artifactId, storageKey);
  const v = k === null ? undefined : getStorageData().artifactWriteGrants?.[k];
  return typeof v === "string" && v !== "" && v === created;
}

/** Merge, never replace: other (artifact, key) pairs — possibly written by another tab — are left alone. */
export function saveArtifactWriteGrant(artifactId: string, created: string, storageKey: string, allowed: boolean): void {
  const k = artifactWriteGrantKey(artifactId, storageKey);
  if (k === null || (allowed && !created)) return;
  updateStorage((data) => {
    const grants = { ...data.artifactWriteGrants };
    if (allowed) grants[k] = created;
    else delete grants[k];
    data.artifactWriteGrants = grants;
  });
  window.dispatchEvent(new Event(ARTIFACT_WRITE_GRANT_CHANGE_EVENT));
}

/**
 * Forgets remembered write opt-ins for one artifact id: all of them, or with
 * `keepCreated`, only those given to a different artifact under that id (one
 * since deleted and recreated). Used on delete, on lowering to storage access
 * none, and to drop stale entries once the current `created` is known.
 */
export function clearArtifactWriteGrants(artifactId: string, keepCreated?: string): void {
  const data = getStorageData();
  if (!data.artifactWriteGrants) return;
  const prefix = `${artifactId}/`;
  const entries = Object.entries(data.artifactWriteGrants);
  const kept = entries.filter(([k, v]) => !k.startsWith(prefix) || (keepCreated !== undefined && v === keepCreated));
  if (kept.length === entries.length) return;
  data.artifactWriteGrants = Object.fromEntries(kept);
  setStorageData(data);
  window.dispatchEvent(new Event(ARTIFACT_WRITE_GRANT_CHANGE_EVENT));
}

/** Same-tab notification of a write-grant change; the `storage` event covers other tabs only. */
export const ARTIFACT_WRITE_GRANT_CHANGE_EVENT = "artifact-write-grant-change";

/** The localStorage entry the settings (and so the write grants) live in — for `storage`-event listeners. */
export const SETTINGS_STORAGE_KEY = STORAGE_KEYS.SETTINGS;

export function getThemeMode(): ThemeMode {
  const data = getStorageData();
  return data.themeMode ?? "system";
}

export function saveThemeMode(mode: ThemeMode): void {
  updateStorage({ themeMode: mode });
}

export function getCustomThemeName(): string | null {
  const data = getStorageData();
  return data.customThemeName ?? null;
}

export function saveCustomThemeName(name: string | null): void {
  updateStorage({ customThemeName: name });
}

export function getSidebarCollapsed(): boolean {
  const data = getStorageData();
  return data.sidebarCollapsed ?? false;
}

export function saveSidebarCollapsed(value: boolean): void {
  updateStorage({ sidebarCollapsed: value });
}

/** Minimum width (px) of the expanded desktop sidebar — enforced on drag and on read. */
export const SIDEBAR_MIN_WIDTH = 350;
const DEFAULT_SIDEBAR_WIDTH = 360;

export function getSidebarWidth(): number {
  const data = getStorageData();
  const stored = typeof data.sidebarWidth === "number" && Number.isFinite(data.sidebarWidth) ? data.sidebarWidth : DEFAULT_SIDEBAR_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, stored);
}

export function saveSidebarWidth(value: number): void {
  updateStorage({ sidebarWidth: Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)) });
}

/** The two halves of a chat's git view: the working-tree diff, and the PRs. */
export type ChatGitTab = "changes" | "prs";

const CHAT_GIT_TABS: readonly ChatGitTab[] = ["changes", "prs"];

export function getChatGitTab(): ChatGitTab {
  return readEnum(getStorageData().chatGitTab, CHAT_GIT_TABS, "changes");
}

export function saveChatGitTab(tab: ChatGitTab): void {
  updateStorage({ chatGitTab: tab });
}

export function getLastSpace(): string | null {
  const value = getStorageData().lastSpace;
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

export function saveLastSpace(spaceId: string): void {
  updateStorage({ lastSpace: spaceId });
}

export function initializeSuggestedDirectories(chatDirectories: string[]): void {
  const existing = getRecentDirectories();

  // Only initialize if there are no existing suggested directories
  if (existing.length === 0 && chatDirectories.length > 0) {
    // Take first three unique directories, excluding Callboard workspace paths
    const uniqueDirs = [...new Set(chatDirectories)].filter((dir) => !isCallboardWorkspacePath(dir));
    const suggestedDirs = uniqueDirs.slice(0, 3).map((path) => ({
      path,
      lastUsed: new Date().toISOString(),
    }));

    updateStorage({ recentDirectories: suggestedDirs });
  }
}

export function getAsideReadOnly(): boolean {
  return getStorageData().asideReadOnly === true;
}

export function saveAsideReadOnly(on: boolean): void {
  updateStorage({ asideReadOnly: on });
}

export function getBusyHintDismissed(): boolean {
  return getStorageData().busyHintDismissed === true;
}

export function saveBusyHintDismissed(dismissed: boolean): void {
  updateStorage({ busyHintDismissed: dismissed });
}

/** The last explicit aside target, validated on read (the store is JSON another build may have written). */
export function getAsideRecentTarget(): AsideTarget | null {
  const stored = getStorageData().asideRecentTarget as unknown;
  if (!stored || typeof stored !== "object") return null;
  const { provider, model } = stored as Record<string, unknown>;
  if (!(UI_AGENT_PROVIDER_KINDS as readonly unknown[]).includes(provider)) return null;
  return { provider: provider as UiAgentProviderKind, ...(typeof model === "string" && model.trim() && { model: model.trim() }) };
}

/** Forget the recent aside target — a request on it was refused. */
export function clearAsideRecentTarget(): void {
  updateStorage({ asideRecentTarget: undefined });
}

export function saveAsideRecentTarget(target: AsideTarget): void {
  updateStorage({ asideRecentTarget: { provider: target.provider, ...(target.model?.trim() && { model: target.model.trim() }) } });
}

/** Narrowest the desktop aside panel may be dragged. */
export const ASIDE_PANEL_MIN_WIDTH = 320;
const DEFAULT_ASIDE_PANEL_WIDTH = 440;

/** The desktop aside panel's width — one browser-wide preference, like the sidebar's. */
export function getAsidePanelWidth(): number {
  const stored = getStorageData().asidePanelWidth;
  return Math.max(ASIDE_PANEL_MIN_WIDTH, typeof stored === "number" && Number.isFinite(stored) ? stored : DEFAULT_ASIDE_PANEL_WIDTH);
}

export function saveAsidePanelWidth(value: number): void {
  updateStorage({ asidePanelWidth: Math.max(ASIDE_PANEL_MIN_WIDTH, Math.round(value)) });
}
