import { ASIDE_ROLE, asideForkPoint, handshakeHeaders, type AsideQuote, type OpenRouterListInfo } from "shared/types/index.js";
import type { ApiProfile, ApiProfileProvider, ApiProfilesListing } from "shared/types/index.js";
import type {
  PermissionReviewSettings,
  ReasoningCapability,
  SandboxAgentProfileSummary,
  SandboxDesktopBuild,
  SandboxDesktopSettings,
  SandboxDesktopStatus,
  SandboxProfileBuildReview,
} from "shared/types/index.js";
import type { ContinueInterruptedResponse, DismissInterruptedResponse, InterruptedRunsResponse } from "shared/types/interruptedRuns.js";
import type { QuestionRouting } from "shared/types/permissions.js";
import type { QuestionRoute } from "./utils/questionRouting";
import { DEFAULT_VOICE_MODEL, type TranscribeResponse, type VoiceModelsResponse } from "shared/types/voice.js";
import {
  DEFAULT_READ_ALOUD_MODEL,
  DEFAULT_READ_ALOUD_VOICE,
  READ_ALOUD_HEADERS,
  type ReadAloudCacheStatus,
  type ReadAloudModelsResponse,
} from "shared/types/readAloud.js";
import { normalizePermissions } from "shared/types/permissions.js";
import type { SpaceListItem, SpacePatch } from "shared/types/space.js";
import type {
  UiAgentProviderKind,
  UserContactAvailability,
  ChatActivityResponse,
  HeldMessage,
  BackgroundTailResponse,
  SlashCommand,
  Plugin,
  Chat,
  ParsedMessage,
  ChatListResponse,
  ChatTreeResponse,
  DefaultPermissions,
  ImageUploadResult,
  QueueItem,
  QueueItemImage,
  BrowseResult,
  ValidateResult,
  FolderSuggestion,
  GitDiffResponse,
  GitOverviewResponse,
  ChatPrsResponse,
  AppPluginsData,
  ScanResult,
  AgentConfig,
  SystemMessagePreview,
  CronJob,
  ActivityEntry,
  Trigger,
  TriggerFilter,
  AgentSettings,
  AgentSettingsResponse,
  ApiProfileContentPolicy,
  ApiProfileRef,
  KeyAliasInfo,
  EnrolledCaller,
  CustomTheme,
  ThemeListItem,
  CustomSkill,
  CustomSkillListItem,
  Keyword,
  McpToolsResponse,
  OpenRouterModelInfo,
  OpenRouterModelAliasInfo,
  CodexModelInfo,
  JobDefinition,
  JobStep,
  JobRun,
  JobRunListItem,
  JobRunStatus,
  CardLifecycle,
  CardPatch,
  CardListResponse,
  CardResponse,
  EngineStatus,
  EngineStatusResponse,
  EngineRefreshResponse,
  EngineRetention,
  EngineRetentionResponse,
  EngineBinaryCheckResponse,
  EngineInstallStartResponse,
  EngineInstallEvent,
  SlashCommandContent,
  StoredEvent,
  ConnectionTestResult,
  ApiKeyInfo,
} from "shared/types/index.js";

export type {
  BackgroundTailChunk,
  BackgroundTailResponse,
  BackgroundTailStream,
  NotifiableChannel,
  ContactChannelAvailability,
  UserContactAvailability,
  ActivityKind,
  ActivityCondition,
  ChatActivity,
  ConditionWatch,
  ChatActivityResponse,
  SlashCommand,
  PluginCommand,
  PluginManifest,
  Plugin,
  Chat,
  ParsedMessage,
  ChatListResponse,
  ChatTreeAncestor,
  ChatTreeNode,
  ChatTreeResponse,
  PermissionLevel,
  DefaultPermissions,
  StoredImage,
  ImageUploadResult,
  QueueItem,
  QueueItemImage,
  BranchConfig,
  FolderItem,
  BrowseResult,
  ValidateResult,
  FolderSuggestion,
  GitDiffResponse,
  GitOverviewResponse,
  ChatPr,
  ChatPrsResponse,
  FolderPrs,
  FolderPrStatus,
  BranchRepo,
  BranchRow,
  BranchPr,
  BranchPrState,
  AppPlugin,
  McpServerConfig,
  PluginScanRoot,
  AppPluginsData,
  ScanResult,
  AgentConfig,
  SystemPromptSection,
  SystemMessagePreview,
  CronJob,
  ActivityEntry,
  Trigger,
  TriggerFilter,
  FilterCondition,
  QuietHours,
  AgentSettings,
  ApiProfile,
  ApiProfileProvider,
  ApiProfilesListing,
  AgentSettingsResponse,
  ApiProfileContentPolicy,
  ApiProfileRef,
  KeyAliasInfo,
  EnrolledCaller,
  CustomTheme,
  ThemeListItem,
  ThemeContrastReport,
  ThemeContrastFailure,
  CustomSkill,
  CustomSkillListItem,
  Keyword,
  McpToolDefinition,
  McpToolParameter,
  McpToolServerInfo,
  McpToolsResponse,
  OpenRouterModelInfo,
  OpenRouterModelAliasInfo,
  CodexModelInfo,
  JobDefinition,
  JobStep,
  JobRun,
  JobRunListItem,
  JobRunStatus,
  JobRunHistoryEntry,
  Card,
  CardPatch,
  CardSummary,
  CardRollupState,
  CardPendingKind,
  CardMemberChat,
  CardMemberRun,
  CardListResponse,
  CardResponse,
  EngineStatus,
  EngineStatusResponse,
  EngineRefreshResponse,
  EngineRetention,
  EngineRetentionResponse,
  EngineBinaryCheckResponse,
  EngineBinaryOverride,
  EngineOverrideState,
  EngineVersionDrift,
  EngineInstallGuidance,
  EngineInstallRecipe,
  EngineOneClickOffer,
  EngineInstallStartResponse,
  EngineInstallEvent,
  EngineInstallExitEvent,
  EngineInstallVerifiedEvent,
  SlashCommandContent,
  StoredEvent,
  ConnectionTestResult,
  ApiKeyInfo,
} from "shared/types/index.js";

export { CARD_CATEGORY_MAX, WORKSPACE_NAME_MAX } from "shared/types/index.js";

import type {
  StorageItem,
  StorageKeySummary,
  StorageKeyDetail,
  PutStorageItemJsonBody,
  Artifact,
  ArtifactSummary,
  CreateArtifactInput,
  UpdateArtifactInput,
} from "shared/types/index.js";

/**
 * Capability handshake headers (`X-Callboard-Protocol` / `X-Callboard-Caps`).
 * Re-exported here so callers that hand-roll a `fetch` — the SSE streams in
 * Chat.tsx, which need the raw response body — can spread them in without
 * reaching into `shared/` directly. Omitting them is always safe: the server
 * treats a headerless client as protocol 1 with no capabilities.
 */
export { handshakeHeaders } from "shared/types/index.js";

const BASE = "/api";

/**
 * The sentence to show for a failed response body: `message` first (the 409s
 * that carry a machine code in `error` put the prose there), then `error`, then
 * a validation `errors[]` list, then `fallback`.
 */
function errorBodyMessage(body: unknown, fallback: string): string {
  const b = (body && typeof body === "object" ? body : {}) as { message?: unknown; error?: unknown; errors?: unknown };
  if (typeof b.message === "string" && b.message) return b.message;
  if (typeof b.error === "string" && b.error) return b.error;
  if (Array.isArray(b.errors) && b.errors.length > 0) return b.errors.join("; ");
  return fallback;
}

/** Shared error handler: throws with the server's error message or a fallback. */
async function assertOk(res: Response, fallback: string): Promise<void> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // `status` for the few callers that react to one (the model lists' 409: the API profile is gone).
    throw Object.assign(new Error(errorBodyMessage(body, fallback)), { status: res.status });
  }
}

/**
 * A refusal whose body names a `code` (and, for `api_profile_changed`, the
 * chat's `currentApiProfile`), so a caller can react to the specific case
 * rather than show a generic failure.
 */
export class ApiCodedError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly currentApiProfile?: string,
  ) {
    super(message);
    this.name = "ApiCodedError";
  }
  static async from(res: Response, fallback: string): Promise<ApiCodedError> {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return new ApiCodedError(
      errorBodyMessage(body, fallback),
      res.status,
      typeof body?.code === "string" ? body.code : undefined,
      typeof body?.currentApiProfile === "string" ? body.currentApiProfile : undefined,
    );
  }
}

/**
 * The API profile refusals a send can meet, by `code`:
 * - `api_profile_changed`: the chat was switched (elsewhere) away from the
 *   profile this tab showed — sent as `expectedApiProfile` — so nothing ran;
 * - `api_profile_contained`: the chat's profile keeps its content on it, and
 *   the target is not one it allows;
 * - `api_profile_missing`: the profile no longer exists.
 */
export const API_PROFILE_CHANGED = "api_profile_changed";
export const API_PROFILE_CONTAINED = "api_profile_contained";

/**
 * The guard every send to an existing chat carries once the daemon has
 * profiles: `expectedApiProfile`, the profile this tab shows as the chat's
 * current one (`"default"` when unstamped). The daemon refuses with 409
 * `api_profile_changed` when the chat's stored profile differs, before
 * anything runs, so a tab that missed a switch made elsewhere can never send
 * on — or switch the chat back to — a profile the user isn't looking at.
 * `apiProfile` itself is sent only for a switch the user staged.
 */
/** Fired on `window` when the daemon says a chat's profile changed under this tab (`detail.chatId`), so the page re-reads it. */
export const API_PROFILE_CHANGED_EVENT = "callboard:api-profile-changed";
export function notifyApiProfileChanged(chatId: string | undefined): void {
  if (chatId && typeof window !== "undefined") window.dispatchEvent(new CustomEvent(API_PROFILE_CHANGED_EVENT, { detail: { chatId } }));
}
export const VOICE_PROFILE_CHANGED_MESSAGE =
  "This chat was switched to another API profile elsewhere, so the recording wasn't transcribed. Check the profile, then record again.";
export const READ_ALOUD_PROFILE_CHANGED_MESSAGE =
  "This chat was switched to another API profile elsewhere, so it wasn't read aloud. Check the profile, then try again.";

export function apiProfileGuard(expected: string | null | undefined): { expectedApiProfile?: string } {
  return expected ? { expectedApiProfile: expected } : {};
}

/** One path segment, encoded — ids are opaque and never meant to add a `/`. */
const seg = (value: string | number): string => encodeURIComponent(String(value));

/** `?a=b…`, or nothing for an empty set — so a parameterless request keeps its bare URL. */
const query = (params: URLSearchParams): string => {
  const qs = params.toString();
  return qs ? `?${qs}` : "";
};

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface RequestOptions {
  method?: HttpMethod;
  /** Sent as the JSON body, with a JSON Content-Type. Omit for no body. */
  json?: unknown;
  /** A non-JSON body (multipart `FormData`); the browser sets its Content-Type. */
  body?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** The error when the server's response names none. */
  error: string;
}

/**
 * The one fetch every JSON wrapper below goes through: `${BASE}${path}`, the
 * one credentials policy, a Content-Type only when there is a JSON body, and
 * {@link assertOk}.
 *
 * `credentials: "include"` everywhere. Every request here is a relative `/api`
 * URL — same-origin in production and through the Vite dev proxy alike — and
 * for a same-origin request `include` and the default `same-origin` send the
 * same cookie, so this is one spelling rather than a behaviour change.
 */
async function send(path: string, opts: RequestOptions): Promise<Response> {
  const init: RequestInit = { credentials: "include" };
  if (opts.method) init.method = opts.method;
  if (opts.json !== undefined) {
    init.headers = { ...opts.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(opts.json);
  } else {
    if (opts.headers) init.headers = opts.headers;
    if (opts.body !== undefined) init.body = opts.body;
  }
  if (opts.signal) init.signal = opts.signal;
  const res = await fetch(`${BASE}${path}`, init);
  await assertOk(res, opts.error);
  return res;
}

/** {@link send}, parsing the JSON response. */
async function request<T>(path: string, opts: RequestOptions): Promise<T> {
  const res = await send(path, opts);
  return res.json() as Promise<T>;
}

/** {@link request} for the `{ [field]: value }` envelope most list/detail routes answer with. */
async function requestField<T>(path: string, field: string, opts: RequestOptions): Promise<T> {
  const data = await request<Record<string, T>>(path, opts);
  return data[field];
}

/** {@link send} for calls whose response body nobody reads. */
async function requestVoid(path: string, opts: RequestOptions): Promise<void> {
  await send(path, opts);
}

// ── Session poll ─────────────────────────────────────────────────────

export type SessionType = "web" | "cli";

export interface ActiveSessionInfo {
  type: SessionType;
  startedAt?: number;
}

export interface SummonInfo {
  message: string;
  urgency: "normal" | "urgent";
  createdAt: string;
}

/**
 * `GET /sessions/poll`. The counters always come back; each payload only when
 * it differs from what the client echoed in `v` / `mv` / `b` — see the route.
 */
export interface SessionPollResponse {
  version: number;
  metadataVersion: number;
  build?: string;
  sessions?: Record<string, ActiveSessionInfo>;
  /**
   * Chats blocked on the human (a prompt, question or open approval), sent
   * with `sessions`. Absent from older daemons — read as "nobody waiting".
   */
  awaitingInput?: string[];
  /**
   * Every ancestor of those chats, walked on the server — so a row turns
   * yellow for a waiting descendant the list never loads (a triggered job or
   * agent chat). Sent with `sessions`; absent from older daemons.
   */
  awaitingBelow?: string[];
  /**
   * How many chats a Callboard restart cut off that are still waiting for the
   * user to Continue or Dismiss them. Sent with `sessions`; absent from older
   * daemons — read as "no information", not as 0.
   */
  interruptedCount?: number;
  activeSummons?: Record<string, SummonInfo>;
}

export async function pollSessions(params: URLSearchParams): Promise<SessionPollResponse> {
  return request(`/sessions/poll?${params}`, { error: "Failed to poll sessions" });
}

export async function listChats(
  limit?: number,
  offset?: number,
  bookmarked?: boolean,
  excludeTriggered?: boolean,
  cached?: boolean,
  includeLineage?: boolean,
  /**
   * @deprecated Alias of `cardLifecycle: "active"`. Still sent by nothing in
   * this bundle; the parameter stays so an older caller keeps compiling.
   */
  cardsOnly?: boolean,
  /**
   * Scope by the lifecycle of each chat's card. "unarchived" is what the
   * sidebar sends: everything except the trees of closed or hidden cards, so a
   * chat on no card at all (triggered, job-step, or simply never recorded) is
   * IN. "active" is the narrower open-card trees (what `cardsOnly` meant),
   * "inactive" their complement, "all" no scoping. Omitted when "all", so the
   * default request is byte-identical to what it was.
   *
   * "active"/"inactive" have no caller left in this bundle and are kept because
   * an older one still sends them — relabel these values, never rename them.
   */
  cardLifecycle?: "all" | "active" | "inactive" | "unarchived",
  /**
   * Append pinned chats that fall outside the pagination window, so the
   * sidebar's Pinned section survives the chat ageing out of the page. Purely
   * additive: every other argument here still applies to them, so a pinned
   * chat the `cardLifecycle` scope excludes stays excluded, and a pinned chat
   * already in the window is not returned twice.
   *
   * Trailing and optional, so a caller that does not want them — anything
   * paginating for its own purposes rather than rendering the sidebar — reads
   * exactly as it did.
   */
  includePinned?: boolean,
  /**
   * Scope the list to one space (an id) or every space ("all"). Omitted =
   * unscoped, the request older daemons understand. Rows carry `spaceId`
   * whenever this is sent.
   */
  space?: string,
  /**
   * Append root chats filed into a sidebar folder from outside the pagination
   * window, with their trees when `includeLineage` is on — `includePinned`'s
   * twin, so a folder section shows its whole membership. Same additivity:
   * every other argument still applies to them.
   */
  includeFoldered?: boolean,
): Promise<ChatListResponse> {
  const params = new URLSearchParams();
  if (limit !== undefined) params.append("limit", limit.toString());
  if (offset !== undefined) params.append("offset", offset.toString());
  if (bookmarked) params.append("bookmarked", "true");
  if (excludeTriggered) params.append("excludeTriggered", "true");
  if (cached === false) params.append("cached", "false");
  if (includeLineage) params.append("includeLineage", "true");
  if (cardsOnly) params.append("cardsOnly", "true");
  if (cardLifecycle && cardLifecycle !== "all") params.append("cardLifecycle", cardLifecycle);
  if (includePinned) params.append("includePinned", "true");
  if (space) params.append("space", space);
  if (includeFoldered) params.append("includeFoldered", "true");

  return request(`/chats${query(params)}`, { error: "Failed to list chats" });
}

/** `space` (an id, not "all") makes a tree from another space 404 rather than leak into this one. */
export async function getChatTree(id: string, space?: string, signal?: AbortSignal): Promise<ChatTreeResponse> {
  const params = new URLSearchParams();
  if (space && space !== "all") params.set("space", space);
  return request(`/chats/${seg(id)}/tree${query(params)}`, { error: "Failed to get chat tree", signal });
}

/**
 * Split a child chat off its parent: it becomes a standalone root with its own
 * sidebar row and card, taking its own descendants with it. The server refuses
 * a chat with no parent (400) and a native Codex subagent (409), and the
 * thrown error carries its message.
 */
export async function detachChat(id: string): Promise<Chat> {
  return request(`/chats/${seg(id)}/detach`, { method: "POST", error: "Failed to split off chat" });
}

/**
 * Archive or unarchive ONE child chat (never its tree — that is
 * `bulkArchiveChats`). The server refuses a root and a native Codex subagent.
 */
export async function setChildArchived(id: string, archived: boolean): Promise<Chat> {
  return request(`/chats/${seg(id)}/child-archive`, {
    method: "PATCH",
    json: { archived },
    error: archived ? "Failed to archive chat" : "Failed to unarchive chat",
  });
}

export async function searchChatContents(query: string): Promise<{ chatIds: string[] }> {
  const params = new URLSearchParams({ q: query });
  return request(`/chats/search?${params}`, { error: "Failed to search chats" });
}

export async function toggleBookmark(id: string, bookmarked: boolean): Promise<Chat> {
  return request(`/chats/${seg(id)}/bookmark`, { method: "PATCH", json: { bookmarked }, error: "Failed to toggle bookmark" });
}

/**
 * Pin or unpin a chat — the sidebar files pinned chats into their own section
 * at the top of the list.
 *
 * A separate flag from the bookmark, not a second reading of it: a bookmark is
 * a filter you go looking through, a pin is a position you put something in.
 */
export async function togglePin(id: string, pinned: boolean): Promise<Chat> {
  return request(`/chats/${seg(id)}/pin`, { method: "PATCH", json: { pinned }, error: "Failed to toggle pin" });
}

/**
 * Star or unstar one message (by its key from utils/starredMessages.ts). A delta
 * rather than a list write, so a second tab's stars survive this one's; the
 * response is the full list after the change, and its revision.
 */
export async function setMessageStarred(id: string, messageKey: string, starred: boolean): Promise<{ starredMessages: string[]; starredMessagesRev: number }> {
  return request(`/chats/${seg(id)}/star`, { method: "PATCH", json: { messageKey, starred }, error: "Failed to update starred messages" });
}

/**
 * File a root chat (and its tree) into a sidebar folder, move it to another,
 * or — with `null` or an empty name — take it out. Stored as
 * `metadata.sidebarFolder`; `chat.folder` is the working directory and is
 * untouched. The daemon trims and validates the name (see
 * shared/types/sidebarFolder.ts) and refuses to file a child chat.
 */
export async function setChatSidebarFolder(id: string, sidebarFolder: string | null): Promise<Chat> {
  return request(`/chats/${seg(id)}/sidebar-folder`, { method: "PATCH", json: { sidebarFolder }, error: "Failed to set folder" });
}

/**
 * Store a hand-written title for the chat. Pass an empty string to clear it and
 * fall back to the auto-derived preview; the response carries what was stored,
 * which is `null` in that case.
 */
export async function setChatTitle(id: string, title: string): Promise<{ title: string | null }> {
  return request(`/chats/${seg(id)}/title`, { method: "PATCH", json: { title }, error: "Failed to save chat title" });
}

/**
 * Re-derive the chat's title from its current contents and persist it. Slow by
 * nature — it runs a model call server-side — so callers are expected to hold
 * a lock while it is in flight rather than let it be fired twice.
 */
export async function regenerateChatTitle(id: string): Promise<{ title: string }> {
  return request(`/chats/${seg(id)}/regenerate-title`, { method: "POST", error: "Failed to regenerate chat title" });
}

export async function updateChatPermissions(
  id: string,
  permissions: DefaultPermissions,
  review?: Partial<PermissionReviewSettings> & { questionRouting?: QuestionRouting },
): Promise<Chat> {
  return request(`/chats/${seg(id)}/permissions`, {
    method: "PATCH",
    json: { defaultPermissions: normalizePermissions(permissions), ...review },
    error: "Failed to update chat permissions",
  });
}

/**
 * `GET /chats/:id/permissions`: the chat's effective permissions, the ones its
 * live session decides with (`null` = none, ask on every axis). Throws on
 * anything but that answer, so a caller never reads a malformed body as a policy.
 */
export async function getChatPermissions(id: string): Promise<DefaultPermissions | null> {
  const value = await requestField<unknown>(`/chats/${seg(id)}/permissions`, "defaultPermissions", { error: "Failed to get chat permissions" });
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Malformed chat permissions response");
  return normalizePermissions(value);
}

export async function markAsRead(id: string): Promise<Chat> {
  return request(`/chats/${seg(id)}/read`, { method: "PATCH", error: "Failed to mark chat as read" });
}

export async function dismissSummon(id: string): Promise<Chat> {
  return request(`/chats/${seg(id)}/summon`, { method: "PATCH", json: { dismiss: true }, error: "Failed to dismiss summon" });
}

// ── Cards (conversation trees) ──────────────────────────────────────

/**
 * `includeHidden` is off by default: a hidden card has opted out of the
 * default cards listing, and counts as archived. The Git page leaves it off,
 * since only open cards become its chips.
 *
 * The sidebar passes it, and not as a nicety: `utils/chatDimming` fades a chat
 * whose card is closed *or hidden*, which it can only do for cards it was
 * given. Omit them there and a hidden card's chats look card-less, so the dim
 * says "not archived" while `cardLifecycle=unarchived` withholds them for being
 * archived — the two halves out of step in the one way #440 set out to prevent.
 */
export async function listCards(
  includeHidden?: boolean,
  /**
   * `space` scopes the listing (an id, or "all"; omitted = every space).
   * `lifecycle` keeps only open or only closed cards (omitted = both). A daemon
   * older than the parameter ignores it and returns both, so a caller that
   * asks for one lifecycle must not rely on getting only that one.
   */
  scope: { space?: string; lifecycle?: CardLifecycle } = {},
): Promise<CardListResponse> {
  const params = new URLSearchParams();
  if (includeHidden) params.set("includeHidden", "true");
  if (scope.space) params.set("space", scope.space);
  if (scope.lifecycle) params.set("lifecycle", scope.lifecycle);
  const query = params.toString();
  return request(`/cards${query ? `?${query}` : ""}`, { error: "Failed to list cards" });
}

export async function updateCard(id: string, patch: CardPatch): Promise<CardResponse> {
  return request(`/cards/${seg(id)}`, { method: "PATCH", json: patch, error: "Failed to update card" });
}

// ── Spaces ──────────────────────────────────────────────────────────

/** `includeCounts` costs a pass over every chat — settings only, never on a poll. */
export async function listSpaces(opts: { includeArchived?: boolean; includeCounts?: boolean } = {}): Promise<SpaceListItem[]> {
  const params = new URLSearchParams();
  if (opts.includeArchived) params.set("includeArchived", "true");
  if (opts.includeCounts) params.set("includeCounts", "true");
  return requestField(`/spaces${query(params)}`, "spaces", { error: "Failed to list spaces" });
}

export async function createSpace(body: SpacePatch & { name: string }): Promise<SpaceListItem> {
  return requestField("/spaces", "space", { method: "POST", json: body, error: "Failed to create space" });
}

/** Rewrite the switcher order in one request (listed ids first, in this order). */
export async function reorderSpaces(ids: string[]): Promise<void> {
  await requestVoid("/spaces/order", { method: "POST", json: { ids }, error: "Failed to reorder spaces" });
}

/** A delta: only the keys present change, `null` clears. */
export async function updateSpace(id: string, patch: SpacePatch): Promise<SpaceListItem> {
  return requestField(`/spaces/${seg(id)}`, "space", { method: "PATCH", json: patch, error: "Failed to update space" });
}

/** A DELETE refused because the space still holds chats or jobs; carries the server's counts. */
export class SpaceNotEmptyError extends Error {
  constructor(
    message: string,
    readonly chatCount: number,
    readonly jobCount: number,
  ) {
    super(message);
  }
}

/** Refused with {@link SpaceNotEmptyError} unless `moveTo` names where its chats and jobs go. */
export async function deleteSpace(id: string, moveTo?: string): Promise<{ movedChats: number; movedJobs: number }> {
  const params = new URLSearchParams();
  if (moveTo) params.set("moveTo", moveTo);
  const res = await fetch(`${BASE}/spaces/${seg(id)}${query(params)}`, { method: "DELETE", credentials: "include" });
  if (res.status === 409) {
    const body = await res.json().catch(() => ({}));
    throw new SpaceNotEmptyError(errorBodyMessage(body, "This space is not empty"), Number(body.chatCount) || 0, Number(body.jobCount) || 0);
  }
  await assertOk(res, "Failed to delete space");
  return res.json();
}

export interface SpaceMoveResult {
  movedRoots: string[];
  chatCount: number;
  failed: { id: string; error: string }[];
}

/** Move whole trees into a space — by any member chat id, or every tree rooted in a folder. */
export async function moveToSpace(spaceId: string, target: { chatIds?: string[]; folder?: string; fromSpace?: string }): Promise<SpaceMoveResult> {
  return request(`/spaces/${seg(spaceId)}/move`, { method: "POST", json: target, error: "Failed to move to space" });
}

/** The space a chat's tree lives in; `archived` when that space is archived. */
export async function getChatSpace(chatId: string): Promise<{ spaceId: string; archived?: boolean }> {
  return request(`/spaces/of/${seg(chatId)}`, { error: "Failed to resolve the chat's space" });
}

export interface SpaceFolderGroup {
  displayFolder: string;
  rootCount: number;
  chatCount: number;
  lastActivityAt: string;
}

export async function getSpaceFolderGroups(from = "default"): Promise<SpaceFolderGroup[]> {
  return requestField(`/spaces/folder-groups?from=${encodeURIComponent(from)}`, "groups", { error: "Failed to group chats" });
}

// No createCard / deleteCard / assignChatToCard: a card IS a lineage root
// chat. It is created by starting a top-level chat, deleted by deleting that
// chat, and joined by being spawned from the tree. Edit card fields with
// updateCard (id = root chat id).

export interface NewChatInfo {
  folder: string;
  displayFolder?: string;
  is_git_repo: boolean;
  is_worktree?: boolean;
  git_branch?: string;
  /**
   * Present, and only ever `true`, when this checkout is on no branch — a
   * detached HEAD, or the vanishing case of a HEAD symref outside
   * `refs/heads`. `git_branch` keeps reporting its long-standing `"main"`
   * fallback in that state, which is why this exists beside it rather than
   * inside it; see `GitInfo.isDetached` in `backend/src/utils/git.ts`.
   *
   * Absent from a daemon older than this bundle, and absent when git could not
   * answer. Treat absence as "no reason to think so".
   */
  isDetached?: boolean;
  slash_commands: SlashCommand[];
  plugins: Plugin[];
  appPlugins?: AppPluginsData;
}

/** `space` is the space the chat is going into: its agent scope filters `slash_commands`. */
export async function getNewChatInfo(folder: string, space?: string): Promise<NewChatInfo> {
  const params = new URLSearchParams({ folder });
  if (space) params.set("space", space);
  return request(`/chats/new/info?${params}`, { error: "Failed to get chat info" });
}

/**
 * The harnesses a conversation can be forked or handed off into.
 *
 * Every UI harness kind. (The retired ACP harness was the one exception while
 * it shipped: its session state lived inside the agent's process, where no
 * client could seed it.)
 *
 * `pi` (and the since-retired `cline`) were missing until Phase 5 of the pi
 * landing. Both session providers implemented `forkSession` and `seedSession`,
 * and both round-tripped a real handoff — Callboard had built the capability
 * into two harnesses and offered it into neither.
 */
export type ForkProvider = UiAgentProviderKind;

/**
 * Fork a chat at a message: creates a new chat whose history is a copy of
 * this one up to and including the message at `timestamp`. The forked chat
 * is not auto-started — the user sends the next message themselves.
 *
 * Passing `provider` hands the conversation to a different harness: the
 * history is translated into that harness's native session format, with tool
 * calls flattened to text summaries. Omitting it forks within the chat's own
 * harness, which preserves the session log verbatim.
 */
export async function forkChat(
  id: string,
  timestamp: string,
  opts?: { provider?: ForkProvider; model?: string; effort?: string; apiProfile?: string; expectedApiProfile?: string },
): Promise<Chat> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/fork`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      timestamp,
      ...(opts?.provider && { provider: opts.provider }),
      ...(opts?.model && { model: opts.model }),
      ...(opts?.effort && { effort: opts.effort }),
      // A fork onto another engine names its profile there; same-engine forks keep the chat's.
      ...(opts?.provider && opts.apiProfile && { apiProfile: opts.apiProfile }),
      ...(opts?.expectedApiProfile && { expectedApiProfile: opts.expectedApiProfile }),
    }),
  });
  if (!res.ok) throw await ApiCodedError.from(res, "Failed to fork chat");
  return res.json() as Promise<Chat>;
}

export interface CreateAsideOptions {
  /**
   * The passages asked about. The fork point is the latest of their
   * timestamps. Empty or omitted: an aside about the conversation so far,
   * forked by the daemon at its newest message (`forkAtLatest`) — which then
   * needs a `prompt` or `imageIds`.
   */
  quotes?: AsideQuote[];
  /** The question. When given (or with `imageIds`), the aside's first turn starts immediately. */
  prompt?: string;
  /** Uploads (`uploadImagesOnly`) attached to the first turn. All or nothing on the daemon: 409 if any is gone. */
  imageIds?: string[];
  /** Full or partial; capped server-side so nothing is looser than the parent. Omit to inherit. */
  permissions?: Partial<DefaultPermissions>;
  /**
   * Read only, decided by the daemon: fileWrite and codeExecution at most
   * "ask", browserControl, computerControl and sandboxControl "deny", and no inherited model reviewer — so every
   * write or run is the user's to approve.
   */
  readOnly?: boolean;
  /** A different harness: the handoff fork path (tool calls flattened to text). */
  provider?: ForkProvider;
  model?: string;
  effort?: string;
  /** With `provider` (another engine): the API profile the aside runs on there. */
  apiProfile?: string;
  /** The profile this tab shows as the chat's current one; see {@link apiProfileGuard}. */
  expectedApiProfile?: string;
  /** The originating browser chat view (`originatingChatView()`), as sent with a message. */
  chatView?: unknown;
  /** Active per-directory plugin ids for the first turn, as sent with a message. Only with `prompt` or `imageIds`. */
  activePlugins?: string[];
}

/**
 * The chat an aside created: the fork's record, plus how its first turn went
 * when a prompt was sent — `started`, or `runError` with the `promptText` that
 * could not be sent (the aside exists either way). `attachedImages` is the
 * daemon's count of the attachments it took.
 *
 * `attachmentsDropped` is set here, not by the daemon: attachments were sent
 * and the answer has no `attachedImages`, so the daemon predates them and
 * ignored them — the aside exists and its question went out without them.
 */
export type CreateAsideResponse = Chat & { started?: boolean; runError?: string; promptText?: string; attachedImages?: number; attachmentsDropped?: boolean };

/** Shown when the daemon is too old for an aside without quotes or with attachments. */
export const ASIDE_DAEMON_TOO_OLD_UNQUOTED =
  "The Callboard daemon is too old to ask an aside without quoting something. Update and restart the daemon, or quote a passage first.";
/**
 * What to say when {@link CreateAsideResponse.attachmentsDropped}: the older
 * daemon left the attachments out. `started` says whether anything went —
 * without a question it does not start an aside at all, so nothing was asked.
 */
export function asideDroppedAttachmentsMessage(started: boolean): string {
  return started
    ? "The aside was asked, but the Callboard daemon is too old for attachments and left them out. Update and restart the daemon to send attachments with an aside."
    : "The aside was created, but nothing was sent in it: the Callboard daemon is too old for attachments and does not start an aside on attachments alone. Update and restart the daemon, or type a question in the aside.";
}

/** `metadata.chatRole` of a chat record, or undefined when absent or unreadable. */
function chatRoleOf(chat: Chat): string | undefined {
  try {
    const role = (JSON.parse(chat.metadata || "{}") as { chatRole?: unknown }).chatRole;
    return typeof role === "string" ? role : undefined;
  } catch {
    return undefined;
  }
}

/** `metadata.title` of a chat record, or undefined. */
function chatTitleOf(chat: Chat): string | undefined {
  try {
    const title = (JSON.parse(chat.metadata || "{}") as { title?: unknown }).title;
    return typeof title === "string" && title.trim() ? title.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Thrown by {@link createAside} when the daemon made a plain fork: it predates
 * asides. That fork exists (not started) and is on {@link chat}; it is named
 * in the message so the user can delete it, and never deleted for them.
 */
export class AsidesUnsupportedError extends Error {
  constructor(readonly chat: Chat) {
    const title = chatTitleOf(chat);
    super(
      `The Callboard daemon is too old for asides. It created an ordinary fork instead (not started)${title ? `, “${title}”` : ""}, ` +
        "which you can delete from the chat list. Update and restart the daemon to use asides.",
    );
    this.name = "AsidesUnsupportedError";
  }
}

/**
 * A refused {@link createAside}: the daemon's message, status and `code`.
 * `targetRefused` is true when the refusal was about the chosen harness or
 * its model/effort (`code: "fork_target_invalid"`), and only then.
 */
export class AsideRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** With `code: "api_profile_changed"`: the profile the chat is on now. */
    readonly currentApiProfile?: string,
  ) {
    super(message);
    this.name = "AsideRequestError";
  }
  get targetRefused(): boolean {
    return this.status === 400 && this.code === "fork_target_invalid";
  }
}

/**
 * Ask a side question about quoted passages of a chat: a child chat forked at
 * the latest quoted message, with chatRole "aside" (POST /chats/:id/fork,
 * kind "aside"). With no quotes it is about the conversation so far, forked at
 * its newest message as the daemon reads it (`forkAtLatest`, no timestamp).
 * `imageIds` go with the first turn.
 *
 * When `started` is set, attach to `GET /chats/:newId/stream` — and then
 * re-fetch the chat's messages: events emitted between the start and the
 * attach are not replayed, so the stream alone can miss the opening of the
 * reply.
 *
 * A daemon from before asides ignores `kind` and makes an ordinary fork; that
 * is detected from the returned record and thrown as
 * {@link AsidesUnsupportedError} (the fork it made is on the error). A
 * refusal throws {@link AsideRequestError}.
 */
export async function createAside(id: string, opts: CreateAsideOptions): Promise<CreateAsideResponse> {
  const quotes = opts.quotes ?? [];
  const timestamp = asideForkPoint(quotes);
  const imageIds = opts.imageIds ?? [];
  const startsTurn = !!opts.prompt || imageIds.length > 0;
  if (!timestamp && !startsTurn) throw new Error("An aside needs a question");
  const res = await fetch(`${BASE}/chats/${seg(id)}/fork`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "aside",
      ...(timestamp ? { timestamp, quotes } : { forkAtLatest: true }),
      ...(opts.prompt && { prompt: opts.prompt }),
      ...(imageIds.length > 0 && { imageIds }),
      ...(opts.permissions && { permissions: opts.permissions }),
      ...(opts.readOnly && { readOnly: true }),
      ...(opts.provider && { provider: opts.provider }),
      ...(opts.model && { model: opts.model }),
      ...(opts.effort && { effort: opts.effort }),
      ...(opts.provider && opts.apiProfile && { apiProfile: opts.apiProfile }),
      ...(opts.expectedApiProfile && { expectedApiProfile: opts.expectedApiProfile }),
      ...(opts.chatView !== undefined && { chatView: opts.chatView }),
      ...(startsTurn && opts.activePlugins?.length && { activePlugins: opts.activePlugins }),
      // So the quotes' origin lines show the asker's clock, not the daemon's.
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = errorBodyMessage(body, "Failed to create aside");
    // A daemon from before forkAtLatest asks for the timestamp it was not sent.
    const tooOld = !timestamp && res.status === 400 && message === "timestamp is required";
    throw new AsideRequestError(
      tooOld ? ASIDE_DAEMON_TOO_OLD_UNQUOTED : message,
      res.status,
      typeof body?.code === "string" ? body.code : undefined,
      typeof body?.currentApiProfile === "string" ? body.currentApiProfile : undefined,
    );
  }
  const created = (await res.json()) as CreateAsideResponse;
  if (chatRoleOf(created) !== ASIDE_ROLE) throw new AsidesUnsupportedError(created);
  if (imageIds.length > 0 && typeof created.attachedImages !== "number") return { ...created, attachmentsDropped: true };
  return created;
}

/**
 * The result of continue-from / compress: a NEW chat that took the original's
 * place in the tree, and the original as rewritten (now the new chat's child).
 */
export interface SupersedeResponse {
  chat: Chat;
  original: Chat | null;
}

/** Which side of the picked message a compression summarises. */
export type CompressDirection = "before" | "after";

/**
 * The tree position the client saw: the chat's parent, or null for a root.
 * Sent as a precondition so a second tab cannot nest a second continuation
 * under the first — the server answers 409 when it no longer matches.
 */
export interface SupersedePrecondition {
  expectedParentChatId: string | null;
}

/**
 * Continue a chat from a message, in its place: a new chat whose history is
 * this one up to and including `timestamp` takes over the original's row and
 * card, and the original is kept as its child.
 */
export async function continueChatFrom(id: string, timestamp: string, precondition?: SupersedePrecondition): Promise<SupersedeResponse> {
  return request(`/chats/${seg(id)}/continue-from`, { method: "POST", json: { timestamp, ...precondition }, error: "Failed to continue chat" });
}

/** The result of a rerun: the supersede, plus the prompt rerun and a run that could not start. */
export interface RerunResponse extends SupersedeResponse {
  /** Timestamp of the user prompt that was sent again (for an assistant pick, the prompt it answers). */
  prompt?: string;
  /** Set when the new chat is in place but its run could not be started. */
  runError?: string;
  /** With `runError`: the prompt's text, to put back in the new chat's composer. */
  promptText?: string;
}

/**
 * A refused or failed rerun. `chatId` is set when a chat was started anyway —
 * a rerun of the opening prompt whose original changed while it was starting
 * runs on as a chat of its own, and the client should take the user there.
 */
export class RerunError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly chatId?: string,
  ) {
    super(message);
  }
}

/**
 * Rerun a prompt, in the chat's place: a new chat with the history strictly
 * before the prompt at `timestamp` — or, for an assistant message, the prompt
 * it answers — takes over the original's row and card, and the prompt is sent
 * to it again. The original is kept as its child. Throws {@link RerunError}.
 */
export async function rerunChatFrom(id: string, timestamp: string, role: ParsedMessage["role"], precondition?: SupersedePrecondition): Promise<RerunResponse> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/rerun`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timestamp, ...(role !== "system" && { role }), ...precondition }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new RerunError(errorBodyMessage(body, "Failed to rerun"), res.status, typeof body?.chatId === "string" ? body.chatId : undefined);
  }
  return res.json();
}

/**
 * Generate (without applying) the summary a compression would use. Runs on the
 * chat's own model; can take minutes. `fingerprint` identifies the span it
 * summarised and must be passed back to {@link compressChat}.
 */
export async function previewChatCompression(
  id: string,
  timestamp: string,
  direction: CompressDirection,
  signal?: AbortSignal,
): Promise<{ summary: string; chunks: number; fingerprint: string; provider: string; model?: string }> {
  return request(`/chats/${seg(id)}/compress/preview`, { method: "POST", json: { timestamp, direction }, signal, error: "Failed to generate a summary" });
}

/** A compression refused because the conversation changed since its summary was generated. */
export class StaleSummaryError extends Error {}

/**
 * Compress the messages before/after `timestamp` into `summary`, in the chat's
 * place. Throws {@link StaleSummaryError} when the summarised span changed
 * since the preview that produced `fingerprint`.
 */
export async function compressChat(
  id: string,
  timestamp: string,
  direction: CompressDirection,
  summary: string,
  fingerprint: string,
  precondition?: SupersedePrecondition,
): Promise<SupersedeResponse> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/compress`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timestamp, direction, summary, fingerprint, ...precondition }),
  });
  if (res.status === 409) {
    const body = await res.json().catch(() => ({}));
    const message = errorBodyMessage(body, "Failed to compress chat");
    throw body?.code === "summary_stale" ? new StaleSummaryError(message) : new Error(message);
  }
  await assertOk(res, "Failed to compress chat");
  return res.json();
}

export async function deleteChat(id: string): Promise<void> {
  // The 409 for a native Codex child carries a code in `error` and the
  // explanation in `message`; the sidebar shows this, and `assertOk` prefers the words.
  await requestVoid(`/chats/${seg(id)}`, { method: "DELETE", error: "Failed to delete chat" });
}

/**
 * Per-id outcome of a bulk delete: the id that failed and why. The endpoint is
 * deliberately partial rather than all-or-nothing, so one chat failing must not
 * strand the other six, and the caller retries exactly the ids named here.
 */
export interface BulkDeleteFailure {
  id: string;
  error: string;
}

export interface BulkDeleteResponse {
  /** The ids actually deleted — the caller can drop exactly these from its list. */
  deleted: string[];
  failed: BulkDeleteFailure[];
}

/**
 * Delete many chats at once; see BulkDeleteResponse on partial failure.
 *
 * Per id this is exactly `DELETE /api/chats/:id`, children included — which is
 * to say NOT included: deleting a chat has never cascaded to the chats forked
 * from it, and the bulk path deliberately does not invent a different rule.
 */
export async function bulkDeleteChats(ids: string[]): Promise<BulkDeleteResponse> {
  return request("/chats/bulk-delete", { method: "POST", json: { ids }, error: "Failed to delete chats" });
}

/** One requested id that was archived or unarchived, and the root that moved. */
export interface BulkArchiveUpdate {
  /** The id as requested — what the caller's selection is keyed by. */
  id: string;
  /** The lineage root the id resolved to; the whole tree under it moved. */
  rootChatId: string;
  archived: boolean;
  /** Whether that root is a card (archived by its lifecycle) or card-less (by a chat-level flag). */
  isCard: boolean;
}

export interface BulkArchiveResponse {
  updated: BulkArchiveUpdate[];
  failed: BulkDeleteFailure[];
}

/**
 * Archive or unarchive the lineage trees behind many chats — card and
 * card-less alike. Send the selected chat ids as they are: the server resolves
 * each to its root and picks the representation, and two ids on one tree flip
 * it once. Partial success, same shape as {@link BulkDeleteResponse}.
 */
export async function bulkArchiveChats(ids: string[], archived: boolean): Promise<BulkArchiveResponse> {
  return request("/chats/bulk-archive", {
    method: "POST",
    json: { ids, archived },
    error: archived ? "Failed to archive chats" : "Failed to unarchive chats",
  });
}

// ── Chats a Callboard restart cut off ────────────────────────────────

/** `GET /chats/interrupted`: the Review list, grouped by lineage root. */
export async function getInterruptedChats(): Promise<InterruptedRunsResponse> {
  return request("/chats/interrupted", { error: "Failed to load the chats a restart cut off" });
}

/**
 * Continue cut-off chats. The daemon validates now (202) and starts the
 * accepted ones in the background, leaves first; a start it refuses comes
 * back later as the item's `continueError`.
 */
export async function continueInterruptedChats(chatIds: string[]): Promise<ContinueInterruptedResponse> {
  return request("/chats/interrupted/continue", { method: "POST", json: { chatIds }, error: "Failed to continue chats" });
}

/** Clear the cut-off flag without resuming; callbacks waiting on these chats are delivered as cut off. */
export async function dismissInterruptedChats(chatIds: string[]): Promise<DismissInterruptedResponse> {
  return request("/chats/interrupted/dismiss", { method: "POST", json: { chatIds }, error: "Failed to dismiss chats" });
}

/** `GET /chats/:id`: the record, plus the install's app-wide plugins for the composer's command list. */
export type ChatWithAppPlugins = Chat & { appPlugins?: AppPluginsData };

export async function getChat(id: string): Promise<ChatWithAppPlugins> {
  return request(`/chats/${seg(id)}`, { error: "Failed to get chat" });
}

export async function getMessages(id: string): Promise<ParsedMessage[]> {
  return request(`/chats/${seg(id)}/messages`, { error: "Failed to get messages" });
}

/**
 * The prompt a chat is blocked on — a permission request, a question, or a plan
 * to review — as `GET /chats/:id/pending` replays it and `FeedbackPanel` renders it.
 */
export interface PendingAction {
  type: "permission_request" | "user_question" | "plan_review";
  requestId?: string;
  humanOnly?: boolean;
  controlRequest?: boolean;
  /** An open computer-control approval: nothing is suspended on it, so it never makes the chat "running" and never hides the composer. */
  nonBlocking?: boolean;
  toolName?: string;
  input?: Record<string, unknown>;
  questions?: any[];
  suggestions?: any[];
  content?: string;
  /** The model reviewer's (or safety pre-check's) reasoning, when one ran and passed the prompt on. */
  reviewerNotes?: string;
  /** "kill" = a reviewer hard stop: suspected prompt injection or a self-destructive act. */
  reviewerVerdict?: "escalate" | "kill";
  /** Parent chat this prompt was also offered to; first answer wins. */
  offeredToParent?: string;
  /**
   * A child chat's question routed to (or through) its parent chat. Absent from
   * daemons that predate parent question routing; read with `readQuestionRoute`.
   */
  questionRoute?: QuestionRoute;
  /** True when reconstructed from message history (no live backend session) */
  stale?: boolean;
}

export async function getPending(id: string): Promise<PendingAction | null> {
  return requestField(`/chats/${seg(id)}/pending`, "pending", { headers: handshakeHeaders(), error: "Failed to get pending action" });
}

/**
 * What the chat is currently blocked on: long-running tool calls, any open
 * condition watch, and how many spawned children it is awaiting.
 *
 * Polled on mount and on reconnect rather than pushed, because a countdown is
 * client-side arithmetic — the client needs the deadline, not a tick stream.
 * See the route handler for why this isn't an SSE frame.
 */
export async function getActivity(id: string): Promise<ChatActivityResponse> {
  return request(`/chats/${seg(id)}/activity`, { error: "Failed to get chat activity" });
}

/**
 * End an interruptible activity (a `wait`) early, so the agent resumes now.
 *
 * Throws on refusal — a 404 here means the wait already elapsed on its own, or
 * the activity represents delegated work that cannot be cut short.
 */
export async function releaseActivity(id: string, activityId: string): Promise<{ ok: boolean; kind: string }> {
  return request(`/chats/${seg(id)}/activity/${seg(activityId)}/release`, { method: "POST", error: "Failed to end the wait" });
}

// ── Held messages ("Enqueue Send") ──────────────────────────────────

/**
 * Thrown by {@link holdMessage} when the daemon has no held-message routes —
 * it predates "Enqueue Send". Nothing was held; the composer should keep
 * the message.
 */
export class HeldUnsupportedError extends Error {
  constructor() {
    super("The Callboard daemon is too old for “Enqueue Send”. Restart the daemon to use it.");
    this.name = "HeldUnsupportedError";
  }
}

/**
 * A refused held-message request: the daemon's message, status and `code`
 * (`not_found` — already sent or removed; `delivering` — being sent right now).
 */
export class HeldRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** With `code: "api_profile_changed"`: the profile the chat is on now. */
    readonly currentApiProfile?: string,
  ) {
    super(message);
    this.name = "HeldRequestError";
  }
}

async function heldRequestError(res: Response, fallback: string): Promise<HeldRequestError> {
  const body = await res.json().catch(() => ({}));
  return new HeldRequestError(
    errorBodyMessage(body, fallback),
    res.status,
    typeof body?.code === "string" ? body.code : undefined,
    typeof body?.currentApiProfile === "string" ? body.currentApiProfile : undefined,
  );
}

export interface HoldMessageBody {
  text: string;
  images?: QueueItemImage[];
  activePlugins?: string[];
  model?: string;
  effort?: string;
  maxTurns?: number;
  /** The profile this tab shows as the chat's current one; see {@link apiProfileGuard}. */
  expectedApiProfile?: string;
}

/**
 * The outcome of {@link holdMessage}. `not_running` means the chat went idle
 * before the hold arrived: nothing was stored, and the caller should send the
 * message normally (which keeps branch-drift and similar dialogs on the
 * client path).
 */
export type HoldMessageResult = { held: true; heldMessage: HeldMessage; heldMessages: HeldMessage[] } | { held: false; reason: "not_running" };

/**
 * Hold a message until the chat's current turn ends (POST /chats/:id/held).
 * The daemon sends it itself, whether or not any tab is open.
 *
 * Throws {@link HeldUnsupportedError} for a daemon without the route, and
 * {@link HeldRequestError} for any other refusal.
 */
export async function holdMessage(id: string, body: HoldMessageBody): Promise<HoldMessageResult> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/held`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) {
    const data = (await res.json()) as { heldMessage: HeldMessage; heldMessages: HeldMessage[] };
    return { held: true, heldMessage: data.heldMessage, heldMessages: data.heldMessages };
  }
  const payload = await res.json().catch(() => null);
  if (res.status === 409 && payload?.code === "not_running") return { held: false, reason: "not_running" };
  // An old daemon has no such route: Express's own 404, which is not our JSON.
  // A new daemon's 404 is JSON with an `error` ("Chat not found").
  if (res.status === 404 && !(payload && typeof payload.error === "string")) throw new HeldUnsupportedError();
  throw new HeldRequestError(
    errorBodyMessage(payload, "Failed to hold the message"),
    res.status,
    typeof payload?.code === "string" ? payload.code : undefined,
    typeof payload?.currentApiProfile === "string" ? payload.currentApiProfile : undefined,
  );
}

/**
 * Take a held message back (to edit it, or to send it now). Atomic with
 * delivery: throws {@link HeldRequestError} with `code` `delivering` (409)
 * while it is being sent, or `not_found` (404) once it has been.
 */
export async function takeHeldMessage(id: string, heldId: string): Promise<HeldMessage> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/held/${seg(heldId)}/take`, { method: "POST", credentials: "include" });
  if (!res.ok) throw await heldRequestError(res, "Failed to take the held message");
  return ((await res.json()) as { heldMessage: HeldMessage }).heldMessage;
}

/** Remove a held message without sending it. Same refusals as {@link takeHeldMessage}. */
export async function deleteHeldMessage(id: string, heldId: string): Promise<HeldMessage[]> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/held/${seg(heldId)}`, { method: "DELETE", credentials: "include" });
  if (!res.ok) throw await heldRequestError(res, "Failed to remove the held message");
  return ((await res.json()) as { heldMessages: HeldMessage[] }).heldMessages;
}

/**
 * Re-queue paused and failed held messages; if the chat is idle the first is
 * sent now (`started`).
 */
export interface ResumeHeldResult {
  resumed: number;
  /**
   * Items held on another API profile than the chat is on now: a plain resume
   * leaves them failed (`blockedReason: "api_profile_changed"`). Absent from
   * daemons that predate it — read as 0.
   */
  blocked: number;
  started: boolean;
  heldMessages: HeldMessage[];
}

/**
 * Re-queue the paused and failed held messages. `acceptApiProfile` — the
 * chat's current profile, as this tab shows it — also resends the ones held
 * back for a profile change, on that profile (every item is re-stamped to it);
 * a stale one is refused ({@link HeldRequestError} `api_profile_changed`, 409),
 * a malformed one 400 `INVALID_EXPECTED_API_PROFILE`.
 */
export async function resumeHeldMessages(id: string, opts: { acceptApiProfile?: string } = {}): Promise<ResumeHeldResult> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/held/resume`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opts.acceptApiProfile ? { acceptApiProfile: opts.acceptApiProfile } : {}),
  });
  if (!res.ok) throw await heldRequestError(res, "Failed to resume held messages");
  const data = (await res.json()) as Partial<ResumeHeldResult>;
  return {
    resumed: typeof data.resumed === "number" ? data.resumed : 0,
    blocked: typeof data.blocked === "number" ? data.blocked : 0,
    started: !!data.started,
    heldMessages: Array.isArray(data.heldMessages) ? data.heldMessages : [],
  };
}

/**
 * Cancel the run behind a chat. The server aborts the session AND terminates
 * the underlying provider request; the run's own SSE stream then delivers a
 * final `message_complete` with reason "aborted" as it unwinds.
 *
 * `id` may be a chat id or, for a chat still being created, the
 * clientTrackingId sent with the first message.
 *
 * Returns `stopped: false` when the server had nothing to cancel (the run
 * already ended, or it's a CLI session the server doesn't control).
 * `phase: "creation"` marks a stop that cancelled a chat still being created —
 * its branch or worktree being prepared — so no chat exists. Throws on
 * transport/HTTP failure so callers can surface "it may still be running"
 * rather than silently pretending the stop landed.
 */
export async function stopChat(id: string): Promise<{ stopped: boolean; phase?: "creation" }> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/stop`, { method: "POST", credentials: "include" });
  await assertOk(res, `Stop failed (${res.status})`);
  return res.json();
}

export async function respondToChat(
  id: string,
  allow: boolean,
  updatedInput?: Record<string, unknown>,
  updatedPermissions?: unknown[],
  requestId?: string,
): Promise<{ ok: boolean; toolName?: string; error?: string; status?: number; code?: string }> {
  const res = await fetch(`${BASE}/chats/${seg(id)}/respond`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ allow, updatedInput, updatedPermissions, requestId }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // `status`/`code` let the caller tell "already resolved" (409, code
    // "resolved") from a refusal that left the prompt open (401/403/5xx).
    return {
      ok: false,
      error: body.error || "Could not answer this prompt. Retry or refresh the pending request.",
      status: res.status,
      ...(typeof body.code === "string" && { code: body.code }),
    };
  }
  return res.json();
}

export async function uploadImages(chatId: string, images: File[]): Promise<ImageUploadResult> {
  const formData = new FormData();
  images.forEach((image) => {
    formData.append("images", image);
  });

  return request(`/chats/${seg(chatId)}/images`, { method: "POST", body: formData, error: "Failed to upload images" });
}

/** Upload images without a chat ID (for new chat creation). */
export async function uploadImagesOnly(images: File[]): Promise<ImageUploadResult> {
  const formData = new FormData();
  images.forEach((image) => {
    formData.append("images", image);
  });

  return request("/images/upload", { method: "POST", body: formData, error: "Failed to upload images" });
}

// Draft API functions
export async function getDrafts(chatId?: string): Promise<QueueItem[]> {
  const params = new URLSearchParams();
  if (chatId) params.append("chat_id", chatId);

  return request(`/queue?${params}`, { error: "Failed to load drafts" });
}

export async function createDraft(
  chatId: string | null,
  message: string,
  folder?: string,
  defaultPermissions?: DefaultPermissions,
  images?: QueueItemImage[],
): Promise<QueueItem> {
  return request("/queue", {
    method: "POST",
    json: {
      chat_id: chatId,
      user_message: message,
      ...(folder && { folder }),
      ...(defaultPermissions && { defaultPermissions: normalizePermissions(defaultPermissions) }),
      ...(images?.length && { images }),
    },
    error: "Failed to save draft",
  });
}

/** `images` replaces the draft's images, `[]` included; omit it to leave them alone. */
export async function updateDraft(id: string, message: string, images?: QueueItemImage[]): Promise<QueueItem> {
  return request(`/queue/${seg(id)}`, { method: "PUT", json: { user_message: message, ...(images && { images }) }, error: "Failed to update draft" });
}

/** Upload a draft's attachments through the regular upload route. */
export async function uploadDraftImages(images: File[]): Promise<QueueItemImage[]> {
  if (images.length === 0) return [];
  const result = await uploadImagesOnly(images);
  const stored = result.images ?? [];
  if (stored.length !== images.length) throw new Error(result.errors?.join("; ") || "Failed to upload images");
  return stored.map((image) => ({ id: image.id, originalName: image.originalName }));
}

/**
 * A draft's stored images, back as Files the composer can attach and send.
 * Settled per image, in order: one that fails to load must not take the rest
 * down with it. Aborting `signal` rejects every image still in flight, the
 * same as a failed load.
 */
export async function fetchDraftImages(images: QueueItemImage[], signal?: AbortSignal): Promise<PromiseSettledResult<File>[]> {
  return Promise.allSettled(
    images.map(async (image) => {
      const res = await send(`/images/${seg(image.id)}`, { signal, error: "Failed to load draft image" });
      const blob = await res.blob();
      return new File([blob], image.originalName, { type: blob.type });
    }),
  );
}

export async function deleteDraft(id: string): Promise<void> {
  await requestVoid(`/queue/${seg(id)}`, { method: "DELETE", error: "Failed to delete draft" });
}

export async function getSlashCommandsAndPlugins(chatId: string): Promise<{ slashCommands: string[]; plugins: Plugin[]; appPlugins?: AppPluginsData }> {
  const data = await request<{ slashCommands?: string[]; plugins?: Plugin[]; appPlugins?: AppPluginsData }>(`/chats/${seg(chatId)}/slash-commands`, {
    error: "Failed to get slash commands",
  });
  return {
    slashCommands: data.slashCommands || [],
    plugins: data.plugins || [],
    appPlugins: data.appPlugins,
  };
}

/**
 * Where to resolve a command name. A chat supplies its own folder server-side;
 * a composer on `/chat/new` has no chat yet and supplies the folder directly.
 */
export interface SlashCommandScope {
  chatId?: string;
  folder?: string;
  /** Per-directory plugin ids the user has switched on. */
  activePlugins?: string[];
  /** For a new chat (folder only): the space it is going into, whose agent scope applies. */
  space?: string;
}

/**
 * Bodies are immutable for the life of a tab.
 *
 * A command chip fetches its body the first time its popover is opened, and a
 * user who opens the same popover twice — or re-picks the same command later in
 * the session — should not pay for it twice. The cost of that is a body edited
 * on disk mid-session showing stale until reload, which is the right trade for
 * content that is essentially static.
 *
 * The active-plugin set is part of the key, not just the request: toggling a
 * plugin on changes what resolves, and a cached "no body" from before the
 * toggle would outlive the reason it was true. Nothing negative is cached on
 * *failure* — `assertOk` throws before the write.
 */
const slashCommandContentCache = new Map<string, SlashCommandContent>();

export async function getSlashCommandContent(name: string, scope: SlashCommandScope): Promise<SlashCommandContent> {
  const { chatId, folder, activePlugins = [], space } = scope;
  if (!chatId && !folder) throw new Error("Cannot resolve a command without a chat or a folder");

  // The space is in the key for both doors: a space's agent scope decides
  // whether a body is shown at all, and a chat can move between spaces.
  const key = `${chatId ?? `folder:${folder}`}|space:${space ?? ""}|${activePlugins.join(",")}|${name}`;
  const cached = slashCommandContentCache.get(key);
  if (cached) return cached;

  const params = new URLSearchParams({ name });
  for (const id of activePlugins) params.append("activePlugins", id);
  let path: string;
  if (chatId) {
    path = `/chats/${seg(chatId)}/slash-commands/content`;
  } else {
    path = "/chats/new/slash-commands/content";
    params.set("folder", folder!);
    if (space) params.set("space", space);
  }

  const data = await request<SlashCommandContent>(`${path}?${params.toString()}`, { error: "Failed to get command content" });
  slashCommandContentCache.set(key, data);
  return data;
}

// Branch / worktree configuration

/** A branch that a worktree is sitting on, and the directory it sits in. */
export interface CheckedOutBranch {
  branch: string;
  path: string;
  isMainWorktree: boolean;
}

/**
 * `checkedOut` is optional because a daemon older than this bundle does not send
 * it. `BranchSelector` renders absence and emptiness identically — as "nothing
 * is checked out elsewhere" — and that is deliberate rather than a gap left to
 * close: what the field buys is one extra sentence about a redirect, so losing
 * it costs the enhancement, not correctness. The fallback sentence is the one
 * the box showed before this field existed, and the request it describes is
 * unchanged either way. A third "we cannot tell" state would spend the user's
 * attention on the daemon's version rather than on their own choice.
 *
 * `branches` arrives ordered for a picker: the current branch first, then the
 * rest most recently committed first. A daemon older than that sends them
 * alphabetically after the current one; either is shown as it comes.
 *
 * Rejects when git gave the daemon no answer (a 503): empty arrays in a
 * resolved answer mean git answered, and are safe to show as "no branches".
 * A daemon older than that distinction answers a timeout with empty arrays.
 */
export async function getGitBranches(folder: string, signal?: AbortSignal): Promise<{ branches: string[]; checkedOut?: CheckedOutBranch[] }> {
  return request(`/git/branches?folder=${encodeURIComponent(folder)}`, { error: "Failed to list branches", signal });
}

/**
 * The PR of `folder`'s branch and, with a `chatId`, those of the chat's card's
 * other directories — the PRs half of a chat's git view. `refresh` asks the
 * daemon to refetch PR data its cache would otherwise serve.
 */
export async function getChatPrs(folder: string, chatId?: string, refresh = false, signal?: AbortSignal): Promise<ChatPrsResponse> {
  const params = new URLSearchParams({ folder });
  if (chatId) params.set("chatId", chatId);
  if (refresh) params.set("refresh", "true");
  return request(`/git/prs?${params}`, { error: "Failed to load PRs", signal });
}

/**
 * Worktrees, branches and PRs of every repo an unarchived card works in — the
 * Git page. `refresh` asks the daemon to refetch PR data its
 * cache would otherwise serve.
 */
export async function getGitOverview(refresh = false, signal?: AbortSignal): Promise<GitOverviewResponse> {
  return request(`/git/overview${refresh ? "?refresh=true" : ""}`, { error: "Failed to load branches", signal });
}

export async function getGitDiff(folder: string): Promise<GitDiffResponse> {
  return request(`/git/diff?folder=${encodeURIComponent(folder)}`, { error: "Failed to get diff" });
}

export async function getGitFileDiff(folder: string, filename: string): Promise<{ diff: string; additions: number; deletions: number }> {
  const params = new URLSearchParams({ folder, filename });
  return request(`/git/diff/file?${params}`, { error: "Failed to get file diff" });
}

export function getGitFileRawUrl(folder: string, filename: string): string {
  const params = new URLSearchParams({ folder, filename });
  return `${BASE}/git/diff/file/raw?${params}`;
}

// Folder browsing API functions

export interface SuggestionsResponse {
  suggestions: FolderSuggestion[];
}

export async function browseDirectory(path: string, showHidden: boolean = false, limit: number = 500): Promise<BrowseResult> {
  const params = new URLSearchParams({
    path,
    showHidden: showHidden.toString(),
    limit: limit.toString(),
  });

  return request(`/folders/browse?${params}`, { error: "Failed to browse directory" });
}

export async function validatePath(path: string): Promise<ValidateResult> {
  const params = new URLSearchParams({ path });

  return request(`/folders/validate?${params}`, { error: "Failed to validate path" });
}

export async function getFolderSuggestions(): Promise<SuggestionsResponse> {
  return request("/folders/suggestions", { error: "Failed to get folder suggestions" });
}

export async function clearFolderCache(): Promise<void> {
  await requestVoid("/folders/clear-cache", { method: "POST", error: "Failed to clear folder cache" });
}

// ── Repository Claude config trust (H-02; backend services/repo-config-trust.ts) ──

export type RepoConfigReason = "trusted" | "always" | "code-execution-not-allowed" | "untrusted-folder" | "setting-never";

export interface RepoConfigStatus {
  folder: string;
  trusted: boolean;
  trustRoot?: string;
  mode: "trusted" | "always" | "never";
  /** What executable config the folder defines (never run by this query). */
  defines: {
    hookEvents: string[];
    statusLine: boolean;
    helpers: string[];
    mcpJsonServers: string[];
    /** Each `.mcp.json` the servers come from; `inParent` when it isn't in the folder itself. Absent from older daemons. */
    mcpJsonSources?: { path: string; servers: string[]; inParent: boolean }[];
    /** `.mcp.json` files present but not readable: the session then starts no MCP servers from config files. Absent from older daemons. */
    mcpJsonUnreadable?: string[];
    /** Variables the folder's settings `env` sets, which a locked-down session ignores. Absent from older daemons. */
    envKeys?: string[];
    /** When a repo settings file couldn't be parsed: the fixed variables pinned instead. Absent from older daemons. */
    envFallbackKeys?: string[];
  };
  /** The operator's own `~/.claude` hooks and status line, off too whenever the decision is "not run". Absent from older daemons. */
  userDefines?: {
    hookEvents: string[];
    statusLine: boolean;
    /** The user config dir the CLI reads, `~`-abbreviated. Absent from older daemons. */ configDir?: string;
  };
  /** Present when a codeExecution level was asked about. */
  decision?: { run: boolean; reason: RepoConfigReason; trustRoot?: string };
}

export interface TrustedFolder {
  path: string;
  addedAt: string;
}

export async function getRepoConfigStatus(folder: string, codeExecution?: "allow" | "ask" | "deny", signal?: AbortSignal): Promise<RepoConfigStatus> {
  const params = new URLSearchParams({ folder });
  if (codeExecution) params.set("codeExecution", codeExecution);
  return request(`/folders/repo-config?${params}`, { error: "Failed to read the folder's Claude config", signal });
}

export async function listTrustedFolders(): Promise<TrustedFolder[]> {
  return requestField("/folders/trusted", "folders", { error: "Failed to list trusted folders" });
}

export async function trustFolder(folder: string): Promise<TrustedFolder> {
  return requestField("/folders/trust", "folder", { method: "POST", json: { folder }, error: "Failed to trust folder" });
}

export async function untrustFolder(folder: string): Promise<void> {
  await requestVoid("/folders/trust", { method: "DELETE", json: { folder }, error: "Failed to stop trusting folder" });
}

// App-wide Plugins & MCP Servers API functions

export async function getAppPlugins(): Promise<AppPluginsData> {
  return request("/app-plugins", { error: "Failed to get app plugins" });
}

export async function scanForPlugins(directory: string): Promise<ScanResult> {
  return request("/app-plugins/scan", { method: "POST", json: { directory }, error: "Failed to scan for plugins" });
}

export async function rescanPlugins(directory?: string): Promise<AppPluginsData> {
  return request("/app-plugins/rescan", { method: "POST", json: { directory }, error: "Failed to rescan plugins" });
}

export async function removeScanRoot(directory: string): Promise<void> {
  await requestVoid("/app-plugins/scan-root", { method: "DELETE", json: { directory }, error: "Failed to remove scan root" });
}

export async function toggleAppPlugin(pluginId: string, enabled: boolean): Promise<void> {
  await requestVoid(`/app-plugins/plugins/${seg(pluginId)}`, { method: "PATCH", json: { enabled }, error: "Failed to toggle plugin" });
}

export async function toggleMcpServer(serverId: string, enabled: boolean): Promise<void> {
  await requestVoid(`/app-plugins/mcp-servers/${seg(serverId)}`, { method: "PATCH", json: { enabled }, error: "Failed to toggle MCP server" });
}

export async function updateMcpServerEnv(serverId: string, env: Record<string, string>): Promise<void> {
  await requestVoid(`/app-plugins/mcp-servers/${seg(serverId)}/env`, { method: "PATCH", json: { env }, error: "Failed to update MCP server env" });
}

// Agent API functions

export async function listAgents(): Promise<AgentConfig[]> {
  return requestField("/agents", "agents", { error: "Failed to list agents" });
}

export async function getAgent(alias: string): Promise<AgentConfig> {
  return requestField(`/agents/${seg(alias)}`, "agent", { error: "Failed to get agent" });
}

export async function createAgent(agent: {
  name: string;
  alias: string;
  description: string;
  systemPrompt?: string;
  emoji?: string;
  personality?: string;
  role?: string;
  tone?: string;
}): Promise<AgentConfig> {
  return requestField("/agents", "agent", { method: "POST", json: agent, error: "Failed to create agent" });
}

export async function updateAgent(alias: string, updates: Partial<AgentConfig>): Promise<AgentConfig> {
  return requestField(`/agents/${seg(alias)}`, "agent", { method: "PUT", json: updates, error: "Failed to update agent" });
}

export async function toggleAgent(alias: string, enabled: boolean): Promise<AgentConfig> {
  return requestField(`/agents/${seg(alias)}/toggle`, "agent", { method: "PATCH", json: { enabled }, error: "Failed to toggle agent" });
}

export async function deleteAgent(alias: string): Promise<void> {
  await requestVoid(`/agents/${seg(alias)}`, { method: "DELETE", error: "Failed to delete agent" });
}

export async function getAgentIdentityPrompt(alias: string): Promise<string> {
  return requestField(`/agents/${seg(alias)}/identity-prompt`, "prompt", { error: "Failed to get agent identity prompt" });
}

export async function getAgentSystemMessagePreview(alias: string): Promise<SystemMessagePreview> {
  return request(`/agents/${seg(alias)}/system-message-preview`, { error: "Failed to get system message preview" });
}

// Agent export/import API functions

export function getAgentExportUrl(alias: string): string {
  return `${BASE}/agents/${seg(alias)}/export`;
}

export async function importAgent(file: File): Promise<AgentConfig> {
  const formData = new FormData();
  formData.append("file", file);

  return requestField("/agents/import", "agent", { method: "POST", body: formData, error: "Failed to import agent" });
}

// Agent workspace file API functions

export async function getWorkspaceFiles(alias: string): Promise<string[]> {
  return requestField(`/agents/${seg(alias)}/workspace`, "files", { error: "Failed to list workspace files" });
}

export async function getWorkspaceFile(alias: string, filename: string): Promise<string> {
  return requestField(`/agents/${seg(alias)}/workspace/${seg(filename)}`, "content", { error: "Failed to read workspace file" });
}

export async function updateWorkspaceFile(alias: string, filename: string, content: string): Promise<void> {
  await requestVoid(`/agents/${seg(alias)}/workspace/${seg(filename)}`, { method: "PUT", json: { content }, error: "Failed to update workspace file" });
}

// Agent memory API functions

export async function getAgentMemory(alias: string): Promise<{ curatedMemory: string; dailyFiles: string[] }> {
  return request(`/agents/${seg(alias)}/memory`, { error: "Failed to get agent memory" });
}

export async function getAgentDailyMemory(alias: string, date: string): Promise<string> {
  return requestField(`/agents/${seg(alias)}/memory/${seg(date)}`, "content", { error: "Failed to get daily memory" });
}

// Agent cron jobs API functions

export async function getAgentCronJobs(alias: string): Promise<CronJob[]> {
  return requestField(`/agents/${seg(alias)}/cron-jobs`, "jobs", { error: "Failed to list cron jobs" });
}

export async function createAgentCronJob(alias: string, job: Omit<CronJob, "id">): Promise<CronJob> {
  return requestField(`/agents/${seg(alias)}/cron-jobs`, "job", { method: "POST", json: job, error: "Failed to create cron job" });
}

export async function updateAgentCronJob(alias: string, jobId: string, updates: Partial<CronJob>): Promise<CronJob> {
  return requestField(`/agents/${seg(alias)}/cron-jobs/${seg(jobId)}`, "job", { method: "PUT", json: updates, error: "Failed to update cron job" });
}

export async function deleteAgentCronJob(alias: string, jobId: string): Promise<void> {
  await requestVoid(`/agents/${seg(alias)}/cron-jobs/${seg(jobId)}`, { method: "DELETE", error: "Failed to delete cron job" });
}

export async function runAgentCronJob(alias: string, jobId: string): Promise<CronJob> {
  return requestField(`/agents/${seg(alias)}/cron-jobs/${seg(jobId)}/run`, "job", { method: "POST", error: "Failed to run cron job" });
}

// Agent trigger API functions

export interface BacktestResult {
  totalScanned: number;
  matchCount: number;
  matches: StoredEvent[];
  /** The regex time budget ran out partway; later events were counted as not matching. */
  budgetExhausted?: boolean;
}

export async function getAgentTriggers(alias: string): Promise<Trigger[]> {
  return requestField(`/agents/${seg(alias)}/triggers`, "triggers", { error: "Failed to list triggers" });
}

export async function createAgentTrigger(alias: string, trigger: Omit<Trigger, "id">): Promise<Trigger> {
  return requestField(`/agents/${seg(alias)}/triggers`, "trigger", { method: "POST", json: trigger, error: "Failed to create trigger" });
}

export async function updateAgentTrigger(alias: string, triggerId: string, updates: Partial<Trigger>): Promise<Trigger> {
  return requestField(`/agents/${seg(alias)}/triggers/${seg(triggerId)}`, "trigger", { method: "PUT", json: updates, error: "Failed to update trigger" });
}

export async function deleteAgentTrigger(alias: string, triggerId: string): Promise<void> {
  await requestVoid(`/agents/${seg(alias)}/triggers/${seg(triggerId)}`, { method: "DELETE", error: "Failed to delete trigger" });
}

export async function backtestTriggerFilter(alias: string, filter: TriggerFilter, limit?: number): Promise<BacktestResult> {
  return request(`/agents/${seg(alias)}/triggers/backtest`, { method: "POST", json: { filter, limit }, error: "Failed to backtest filter" });
}

// Proxy API functions (read-only)

export interface ProxyRoute {
  index: number;
  name?: string;
  description?: string;
  docsUrl?: string;
  openApiUrl?: string;
  allowedEndpoints: string[];
  secretNames: string[];
  autoHeaders: string[];
}

export interface IngestorStatus {
  connection: string;
  instanceId?: string;
  type: "websocket" | "webhook" | "poll";
  state: string;
  bufferedEvents: number;
  totalEventsReceived: number;
  lastEventAt: string | null;
  error?: string;
}

export async function getProxyRoutes(alias?: string): Promise<{ routes: ProxyRoute[]; configured: boolean }> {
  const params = alias ? `?alias=${encodeURIComponent(alias)}` : "";
  return request(`/proxy/routes${params}`, { error: "Failed to get proxy routes" });
}

export async function getProxyIngestors(alias?: string): Promise<{ ingestors: IngestorStatus[]; configured: boolean }> {
  const params = alias ? `?alias=${encodeURIComponent(alias)}` : "";
  return request(`/proxy/ingestors${params}`, { error: "Failed to get ingestor status" });
}

export async function getProxyEvents(caller: string, limit?: number, offset?: number): Promise<{ events: StoredEvent[]; sources: string[] }> {
  const params = new URLSearchParams();
  params.append("caller", caller);
  if (limit !== undefined) params.append("limit", limit.toString());
  if (offset !== undefined) params.append("offset", offset.toString());

  return request(`/proxy/events?${params}`, { error: "Failed to get proxy events" });
}

// Sandbox desktop (Settings → Sandbox desktop)

export async function getSandboxDesktopStatus(): Promise<SandboxDesktopStatus> {
  return request("/sandbox-desktop", { error: "Failed to read the sandbox desktop status" });
}

/** Partial: an omitted field is unchanged, `null` puts it back to its default (`mode: null` → automatic). */
export async function updateSandboxDesktopSettings(patch: {
  [K in keyof SandboxDesktopSettings]?: SandboxDesktopSettings[K] | null;
}): Promise<SandboxDesktopStatus> {
  return request("/sandbox-desktop", { method: "PUT", json: patch, error: "Failed to save the sandbox desktop settings" });
}

/**
 * Queue the explicit image build (the base, or one profile's, by name and scope);
 * poll {@link getSandboxDesktopStatus} (or {@link getSandboxBuild}) for its progress.
 * A profile that is not built in needs `digest`: the one its review
 * ({@link getSandboxProfileReview}) showed. The build is pinned to it.
 */
export async function buildSandboxDesktopImage(profile?: string, scope?: string, digest?: string): Promise<SandboxDesktopBuild> {
  return requestField("/sandbox-desktop/build", "build", {
    method: "POST",
    json: profile ? { profile, ...(scope && scope !== "global" ? { scope } : {}), ...(digest ? { digest } : {}) } : {},
    error: profile ? `Failed to start building profile ${profile}` : "Failed to start the sandbox image build",
  });
}

/** What to read before building a profile that is not built in: its recipe, the risky parts, its digest and its (unverified) stored provenance. */
export async function getSandboxProfileReview(name: string, scope = "global"): Promise<SandboxProfileBuildReview> {
  return requestField(`/sandbox-desktop/profiles/${encodeURIComponent(name)}/review?scope=${encodeURIComponent(scope)}`, "review", {
    error: `Failed to read profile ${name}'s recipe`,
  });
}

/** One build by id, with the tail of its log. */
export async function getSandboxBuild(id: string): Promise<SandboxDesktopBuild> {
  return requestField(`/sandbox-desktop/builds/${encodeURIComponent(id)}`, "build", { error: "Failed to read the build" });
}

/** Cancel a queued or running build (a signed-in session only). */
export async function cancelSandboxBuild(id: string): Promise<SandboxDesktopBuild> {
  return requestField(`/sandbox-desktop/builds/${encodeURIComponent(id)}/cancel`, "build", { method: "POST", json: {}, error: "Failed to cancel the build" });
}

/** Remove a sandbox profile's image. Refused while it is being built or a container uses it. */
export async function removeSandboxProfile(name: string, scope = "global"): Promise<{ removed: boolean; status: SandboxDesktopStatus }> {
  const query = scope === "global" ? "" : `?scope=${encodeURIComponent(scope)}`;
  return request(`/sandbox-desktop/profiles/${encodeURIComponent(name)}${query}`, { method: "DELETE", error: `Failed to remove profile ${name}` });
}

const agentProfilePath = (name: string, scope: string, suffix = "") =>
  `/sandbox-desktop/agent-profiles/${encodeURIComponent(name)}${suffix}?scope=${encodeURIComponent(scope)}`;

/** One agent-built profile with every kept version's recipe (its history). */
export async function getAgentSandboxProfile(name: string, scope: string): Promise<SandboxAgentProfileSummary> {
  return requestField(agentProfilePath(name, scope), "profile", { error: `Failed to read the history of profile ${name}` });
}

/** Make an agent-built profile global (a signed-in session only): the exact image tested in its scope is relabelled, not rebuilt. */
export async function promoteAgentSandboxProfile(
  name: string,
  scope: string,
): Promise<{ profile: SandboxAgentProfileSummary; image: string; status: SandboxDesktopStatus }> {
  return request(agentProfilePath(name, scope, "/promote"), { method: "POST", json: {}, error: `Failed to promote profile ${name}` });
}

/** Forget an agent-built profile: every version and its image. Refused while it is being built or a container uses it. */
export async function removeAgentSandboxProfile(name: string, scope: string): Promise<{ removedImage: boolean; status: SandboxDesktopStatus }> {
  return request(agentProfilePath(name, scope), { method: "DELETE", error: `Failed to remove profile ${name}` });
}

// Agent settings API functions

/**
 * Which chat a voice request is for. A chat that exists is named by id; a chat
 * not created yet (the new-chat composer) by the engine and API profile it
 * will run on. Omitted ⇒ the active profiles.
 */
export interface VoiceScope {
  chatId?: string;
  provider?: string;
  apiProfile?: string;
  /**
   * With `chatId`: the profile this tab shows as the chat's current one. The
   * daemon refuses (409 `api_profile_changed`) when the chat was switched
   * elsewhere, so a recording or a read-aloud never goes to a credential the
   * user isn't looking at. See {@link apiProfileGuard}.
   */
  expectedApiProfile?: string;
}

/** The fields a voice request names its chat by: `chatId` (with the guard), or `provider` and `apiProfile`. */
export function voiceScopeFields(scope: VoiceScope | undefined): Record<string, string> {
  if (scope?.chatId) return { chatId: scope.chatId, ...(scope.expectedApiProfile && { expectedApiProfile: scope.expectedApiProfile }) };
  return { ...(scope?.provider && { provider: scope.provider }), ...(scope?.apiProfile && { apiProfile: scope.apiProfile }) };
}

// ── API configuration profiles ──────────────────────────────────────

/** Every provider's profiles (Default first) and the active one — names and ids only, never a key. */
export async function getApiProfiles(): Promise<ApiProfilesListing> {
  const data = await request<unknown>("/agent-settings/profiles", { error: "Failed to load API profiles" });
  // A daemon from before profiles (or anything else) answers some other shape:
  // treat it as "no profiles", never read into it.
  if (!isApiProfilesListing(data)) throw new Error("This Callboard does not list API profiles");
  return data;
}

const LISTED_PROVIDERS = ["claude-code", "codex", "pi", "openrouter"] as const;

/** Whether `data` is a profile listing with a list and an active id for every provider. */
export function isApiProfilesListing(data: unknown): data is ApiProfilesListing {
  if (!data || typeof data !== "object") return false;
  const { profiles, active } = data as { profiles?: unknown; active?: unknown };
  if (!profiles || typeof profiles !== "object" || !active || typeof active !== "object") return false;
  return LISTED_PROVIDERS.every(
    (p) =>
      Array.isArray((profiles as Record<string, unknown>)[p]) &&
      ((profiles as Record<string, unknown[]>)[p] as unknown[]).every((x) => !!x && typeof (x as { id?: unknown }).id === "string") &&
      typeof (active as Record<string, unknown>)[p] === "string",
  );
}

/** How long {@link fetchApiProfiles} waits before it calls the listing failed. */
export const API_PROFILES_TIMEOUT_MS = 10_000;

/**
 * Thrown by {@link fetchApiProfiles} when the listing could not be had from a
 * daemon that has profiles (or might): an error status, a network failure or a
 * timeout. Not an older daemon — that is the `unsupported` answer.
 */
export class ApiProfilesUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiProfilesUnavailableError";
  }
}

/**
 * The profile listing, told apart from its absence:
 * - `{ listing }`: the daemon has profiles;
 * - `"unsupported"`: a daemon from before profiles — the route is unknown (404)
 *   or answers something that is not a listing — so no profile UI and no
 *   `apiProfile` on requests. Only once `/system-info` confirms a daemon is
 *   answering (JSON), and doesn't report profile support: a proxy or tunnel
 *   answering 404 or an HTML page is a failure, not an older daemon;
 * - throws {@link ApiProfilesUnavailableError}: any other failure, or no answer
 *   within {@link API_PROFILES_TIMEOUT_MS}. Never read as "no profiles": a new
 *   chat must not start on the active profile while the UI can't say which.
 */
export async function fetchApiProfiles(opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ listing: ApiProfilesListing } | "unsupported"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? API_PROFILES_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onAbort);
  try {
    let res: Response;
    try {
      res = await fetch(`${BASE}/agent-settings/profiles`, { credentials: "include", signal: controller.signal });
    } catch {
      throw new ApiProfilesUnavailableError(controller.signal.aborted ? "The daemon did not answer in time." : "The daemon could not be reached.");
    }
    if (res.status !== 404 && !res.ok) throw new ApiProfilesUnavailableError(`The daemon answered ${res.status}.`);
    if (res.status !== 404) {
      let data: unknown = undefined;
      try {
        data = await res.json();
      } catch {
        // An older daemon's catch-all (the app shell) is not JSON at all: checked below.
      }
      if (isApiProfilesListing(data)) return { listing: data };
    }
    return await confirmOlderDaemon(controller.signal);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * The listing route answered 404 or not a listing: an older daemon, or
 * something in front of the daemon (a reverse proxy, a tunnel's error page)?
 * Only a daemon answering `/system-info` with JSON — and not reporting
 * `apiProfiles: true`, a capability a daemon with profiles may advertise —
 * counts as older. Anything else is a failure.
 */
async function confirmOlderDaemon(signal: AbortSignal): Promise<"unsupported"> {
  let info: unknown;
  try {
    const res = await fetch(`${BASE}/system-info`, { credentials: "include", signal });
    if (!res.ok) throw new Error(String(res.status));
    info = await res.json();
  } catch {
    throw new ApiProfilesUnavailableError(
      signal.aborted ? "The daemon did not answer in time." : "The profile listing was not found, and the daemon could not be identified.",
    );
  }
  if (!info || typeof info !== "object") throw new ApiProfilesUnavailableError("The profile listing was not found, and the daemon could not be identified.");
  if ((info as { apiProfiles?: unknown }).apiProfiles === true) {
    throw new ApiProfilesUnavailableError("The daemon has API profiles, but its profile listing was not found (a proxy in the way?).");
  }
  return "unsupported";
}

/** {@link getApiProfiles}, or `null` when the listing cannot be had — for UI that just hides itself then. */
export function loadApiProfiles(): Promise<ApiProfilesListing | null> {
  return Promise.resolve()
    .then(() => getApiProfiles())
    .catch(() => null);
}

/** Create a profile; `copyFrom` ("default" or a profile id) duplicates one, keys included, on the server. */
export async function createApiProfile(provider: ApiProfileProvider, input: { name: string; copyFrom?: string }): Promise<ApiProfile> {
  const created = await request<ApiProfile>(`/agent-settings/profiles/${provider}`, { method: "POST", json: input, error: "Failed to create the profile" });
  markSystemInfoStale();
  return created;
}

/**
 * Edit a profile. `fields` replaces each key present ("" clears it); a key sent
 * back as the exact mask this profile's GET returned keeps the stored value.
 */
export async function updateApiProfile(
  provider: ApiProfileProvider,
  id: string,
  patch: {
    name?: string;
    fields?: Partial<AgentSettings>;
    openRouterProfileId?: string;
    contentPolicy?: ApiProfileContentPolicy;
    allowedHandoffProfiles?: ApiProfileRef[];
  },
): Promise<ApiProfile> {
  const updated = await request<ApiProfile>(`/agent-settings/profiles/${provider}/${encodeURIComponent(id)}`, {
    method: "PUT",
    json: patch,
    error: "Failed to save the profile",
  });
  markSystemInfoStale();
  return updated;
}

export async function setActiveApiProfile(provider: ApiProfileProvider, id: string): Promise<ApiProfilesListing> {
  const listing = await request<ApiProfilesListing>(`/agent-settings/profiles/${provider}/active`, {
    method: "PUT",
    json: { id },
    error: "Failed to change the active profile",
  });
  markSystemInfoStale();
  return listing;
}

/** Rename a provider's Default profile; blank restores "Default". */
export async function setDefaultApiProfileLabel(provider: ApiProfileProvider, label: string): Promise<ApiProfilesListing> {
  return request(`/agent-settings/profiles/${provider}/default-label`, { method: "PUT", json: { label }, error: "Failed to rename the Default profile" });
}

/** How many chats run on a profile, and (OpenRouter) how many profiles link it. */
export async function getApiProfileUsage(provider: ApiProfileProvider, id: string): Promise<{ chats: number; linkedProfiles: number }> {
  return request(`/agent-settings/profiles/${provider}/${encodeURIComponent(id)}/usage`, { error: "Failed to check what uses the profile" });
}

export async function deleteApiProfile(provider: ApiProfileProvider, id: string): Promise<ApiProfilesListing & { wasActive: boolean }> {
  const result = await request<ApiProfilesListing & { wasActive: boolean }>(`/agent-settings/profiles/${provider}/${encodeURIComponent(id)}`, {
    method: "DELETE",
    error: "Failed to delete the profile",
  });
  markSystemInfoStale();
  return result;
}

export async function getAgentSettings(): Promise<AgentSettingsResponse> {
  return request("/agent-settings", { error: "Failed to get agent settings" });
}

export async function updateAgentSettings(settings: Partial<AgentSettings>): Promise<AgentSettings> {
  const updated = await request<AgentSettings>("/agent-settings", { method: "PUT", json: settings, error: "Failed to update agent settings" });
  // Settings feed system-info (an OpenRouter key is `voiceInputAvailable`), so
  // the cached payload no longer describes the daemon.
  markSystemInfoStale();
  return updated;
}

/**
 * The favorites pair — the only part of agent settings the New Chat launchpad
 * needs. Deliberately NOT fetched via `getAgentSettings`: that response is
 * every setting in the install (credentials masked), and the launchpad asks for
 * this on every new-chat open from whatever remote device is connected. See the
 * route's doc-comment in `backend/src/routes/agent-settings.ts`.
 */
export interface FavoriteLists {
  favoriteSkills: string[];
  favoriteJobs: string[];
  /** Folders starred in "Move to folder". Absent from a daemon that predates them. */
  starredSidebarFolders?: string[];
}

export async function getFavorites(): Promise<FavoriteLists> {
  return request("/agent-settings/favorites", { error: "Failed to get favorites" });
}

/**
 * Replace one or both lists. The response is the authoritative post-write pair —
 * callers adopt it rather than keeping their optimistic copy.
 *
 * NOT what a star click sends: the body has to be computed from a snapshot,
 * and a stale snapshot deletes favorites the writer never saw. See
 * {@link patchFavorites}.
 */
export async function updateFavorites(lists: Partial<FavoriteLists>): Promise<FavoriteLists> {
  return request("/agent-settings/favorites", { method: "PUT", json: lists, error: "Failed to update favorites" });
}

/** Ids to add to / remove from one favorites list. */
export interface IdDelta {
  add?: string[];
  remove?: string[];
}

/** What changed, per side. An absent side is not touched. */
export interface FavoritesDelta {
  skills?: IdDelta;
  jobs?: IdDelta;
  /** Sidebar folder names, matched case-insensitively by the daemon. */
  folders?: IdDelta;
}

/**
 * Change the favorites by naming only what changed.
 *
 * This is what a star click sends. The daemon applies the delta to the list as
 * *it* has it, so a tab holding a list from five minutes ago can no longer
 * delete an entry another tab added in the meantime — the worst it can do is
 * re-add something, which is visible and one click to undo. The response is
 * the authoritative post-write pair.
 */
export async function patchFavorites(delta: FavoritesDelta): Promise<FavoriteLists> {
  return request("/agent-settings/favorites", { method: "PATCH", json: delta, error: "Failed to update favorites" });
}

/**
 * The address the IP allowlist judges for this browser — the proxied client's
 * address behind a loopback reverse proxy, else the socket's. Used by the
 * allowlist UI's "Add my IP" shortcut.
 */
export async function getCallerIp(): Promise<string> {
  return requestField("/agent-settings/caller-ip", "callerIp", { error: "Failed to get caller IP" });
}

export async function getKeyAliases(proxyMode?: "local" | "remote"): Promise<KeyAliasInfo[]> {
  const params = proxyMode ? `?proxyMode=${proxyMode}` : "";
  return requestField(`/agent-settings/key-aliases${params}`, "aliases", { error: "Failed to get key aliases" });
}

export async function testProxyConnection(url: string, alias?: string): Promise<ConnectionTestResult> {
  return request("/agent-settings/test-connection", { method: "POST", json: { url, alias }, error: "Failed to test connection" });
}

// Drawlatch daemon status

export interface DaemonStatus {
  mode: "local" | "remote";
  url: string | null;
  managed: boolean;
  reachable: boolean;
  health: {
    status: string;
    activeSessions?: number;
    uptime?: number;
    tunnelUrl?: string;
  } | null;
  pid?: number;
  dashboardUrl: string | null;
  enrolledAliases: string[];
}

export async function getDaemonStatus(): Promise<DaemonStatus> {
  return request("/agent-settings/daemon-status", { error: "Failed to get daemon status" });
}

// Enrolled caller management (Proxy Settings panel)

export async function getEnrolledCallers(proxyMode?: "local" | "remote"): Promise<EnrolledCaller[]> {
  const params = proxyMode ? `?proxyMode=${proxyMode}` : "";
  return requestField(`/agent-settings/callers${params}`, "callers", { error: "Failed to list enrolled callers" });
}

/**
 * Set (or clear) the default enrolled caller for regular (non-agent) sessions.
 * Pass a caller alias to make it the default, or `null` to clear it so regular
 * sessions have no MCP-proxy access. Mode defaults to the active proxy mode.
 */
export async function setDefaultCaller(alias: string | null, proxyMode?: "local" | "remote"): Promise<void> {
  const params = proxyMode ? `?proxyMode=${proxyMode}` : "";
  await requestVoid(`/agent-settings/default-caller${params}`, { method: "PUT", json: { alias }, error: "Failed to set default caller" });
}

/**
 * Delete an enrolled caller. Rejects with the server's message when the caller
 * is still bound to agents (HTTP 409) — deletion requires zero associated agents.
 */
export async function deleteEnrolledCaller(alias: string, proxyMode?: "local" | "remote"): Promise<void> {
  const params = proxyMode ? `?proxyMode=${proxyMode}` : "";
  await requestVoid(`/agent-settings/callers/${seg(alias)}${params}`, { method: "DELETE", error: "Failed to delete enrolled caller" });
}

// Caller credential bundle import (remote mode)

/**
 * Parsed view of a `{alias}.drawlatch-caller.json` bundle — only the plaintext,
 * user-facing fields the import UI needs to show for confirmation. The private
 * keys (possibly passphrase-wrapped) are passed through to the backend verbatim
 * inside `raw` and never inspected client-side.
 */
export interface ParsedCallerBundle {
  version: number;
  callerAlias: string;
  fingerprint: string;
  endpointUrl: string;
  serverKeyFingerprint: string;
  /** Non-null when the private keys are passphrase-wrapped. */
  encryption: unknown;
  /** The original parsed JSON, forwarded to the backend on confirm. */
  raw: unknown;
}

export interface ImportBundleResult {
  alias: string;
  fingerprint: string;
  serverKeyFingerprint: string;
  endpointUrl: string;
  aliases: KeyAliasInfo[];
}

export async function importCallerBundle(bundle: unknown, passphrase?: string): Promise<ImportBundleResult> {
  const result = await request<ImportBundleResult>("/agent-settings/import-bundle", {
    method: "POST",
    json: { bundle, ...(passphrase ? { passphrase } : {}) },
    error: "Failed to import caller bundle",
  });
  // A bundle can carry an OpenRouter key, which system-info reports.
  markSystemInfoStale();
  return result;
}

// Agent activity API functions

export async function getAgentActivity(alias: string, type?: string, limit?: number, offset?: number): Promise<ActivityEntry[]> {
  const params = new URLSearchParams();
  if (type) params.append("type", type);
  if (limit !== undefined) params.append("limit", limit.toString());
  if (offset !== undefined) params.append("offset", offset.toString());

  return requestField(`/agents/${seg(alias)}/activity${query(params)}`, "entries", { error: "Failed to get agent activity" });
}

// Password change API

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await requestVoid("/auth/change-password", { method: "POST", json: { currentPassword, newPassword }, error: "Failed to change password" });
}

// API keys (bearer tokens for external integrations)

export async function listApiKeys(): Promise<ApiKeyInfo[]> {
  return requestField("/api-keys", "keys", { error: "Failed to load API keys" });
}

export async function createApiKey(name: string, description: string, expiresAt: number | null): Promise<{ key: ApiKeyInfo; token: string }> {
  return request("/api-keys", { method: "POST", json: { name, description, expiresAt }, error: "Failed to create API key" });
}

export async function deleteApiKey(id: string): Promise<void> {
  await requestVoid(`/api-keys/${seg(id)}`, { method: "DELETE", error: "Failed to revoke API key" });
}

// Claude Code auth status API

/**
 * Whether Claude Code can authenticate on the server — **not** whether the CLI
 * is logged in.
 *
 * `loggedIn` keeps its name for older bundles, but the backend now answers it
 * from every credential a chat could use: an API key or auth token configured
 * in Settings, OpenRouter routing, a third-party provider, or a
 * `claude auth login`. It used to shell out to `claude auth status` alone,
 * which knows nothing about Callboard's settings, so an API-key user was shown
 * the login modal on every page load forever.
 */
export interface ClaudeAuthStatus {
  /** False means no credential of any kind was found — the only state that needs the modal. */
  loggedIn: boolean;
  email?: string;
  /** Where the credential came from, e.g. "API key (ANTHROPIC_API_KEY)", "claude.ai", "openrouter". */
  authMethod?: string;
  subscriptionType?: string;
  /** Extra context for the source, when there is any. */
  note?: string;
  /**
   * The native `claude` the server resolved, when it has one.
   *
   * Absent means `claude auth login` is not a command this machine can run, so
   * the modal must not tell anyone to run it.
   */
  cliPath?: string;
  error?: string;
}

export async function checkClaudeStatus(): Promise<ClaudeAuthStatus> {
  return request("/auth/claude-status", { error: "Failed to check Claude status" });
}

// System info API

export interface SystemInfoAccount {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
}

export interface SystemInfoModel {
  value: string;
  displayName: string;
  description: string;
}

export interface SystemInfo {
  version: string;
  latestVersion?: string;
  nodeVersion: string;
  platform: string;
  sdkVersion: string;
  claudeCliVersion: string;
  proxyMode?: string;
  environment: string;
  account?: SystemInfoAccount;
  models?: SystemInfoModel[];
  /** When `models` was last fetched successfully (ms). Absent on older daemons, or before a success. */
  modelsFetchedAt?: number;
  /** The last attempt to fetch `models` failed; the list shown is the previous one, or empty. */
  modelsRefreshFailed?: boolean;
  /** True when the native Claude Code harness is routed through OpenRouter (toggle on + key set). */
  claudeCodeUseOpenRouter?: boolean;
  /** True when the native Codex harness is routed through OpenRouter (toggle on + key set). */
  codexUseOpenRouter?: boolean;
  /** True when the ambient env already points Claude Code at OpenRouter (ANTHROPIC_BASE_URL). Defaults the toggle on. */
  claudeCodeOpenRouterDetected?: boolean;
  /** True when the ambient env already points Codex at OpenRouter (OPENAI base / config.toml). Defaults the toggle on. */
  codexOpenRouterDetected?: boolean;
  /** True when the daemon's own environment sets DISABLE_PROMPT_CACHING to a truthy value. */
  promptCachingDisabledByEnv?: boolean;
  /**
   * True when the Codex provider has usable credentials — an `OPENAI_API_KEY`
   * in Settings → API (api-key mode), a parseable `$CODEX_HOME/auth.json` from
   * `codex login` (subscription mode), or a `$CODEX_HOME/config.toml`
   * declaring a `model_provider` (manual setup).
   */
  codexConfigured?: boolean;
  /**
   * Which **native** credential source backs Codex ("auth.json", "config.toml",
   * api key, or `null` for none).
   *
   * Narrower than `codexConfigured`, deliberately: OpenRouter routing forces
   * that flag true so the New Chat gate lets Codex through on an OpenRouter key
   * alone, and this field is what says whether there is also a ChatGPT login to
   * switch back to. `null` alongside `codexConfigured: true` means routing is
   * carrying it — see `codexAuthNote`.
   */
  codexAuthSource?: "api-key" | "auth.json" | "config.toml" | null;
  /**
   * What is authenticating Codex while OpenRouter routing is in effect.
   *
   * Present whenever routing is on, *including* alongside a real
   * `codexAuthSource`: those answer different questions — what is running now
   * against what switching back would land on — and a routed user who also has
   * a ChatGPT login is entitled to see both. Only its pairing with
   * `codexAuthSource: null` is the "why is `codexConfigured` true, then?" case.
   *
   * Absent when nothing is routed, and on servers older than the Credentials
   * control.
   */
  codexAuthNote?: string;
  /**
   * Whether composer voice input can run: true when the account-wide OpenRouter
   * key (Settings → API → OpenRouter) is set. Absent on servers older than
   * voice input — treat as false.
   */
  voiceInputAvailable?: boolean;
  /**
   * Whether message read-aloud can run: true when the account-wide OpenRouter
   * key is set. Absent on servers older than read aloud — treat as false.
   */
  readAloudAvailable?: boolean;
  /**
   * True when the server supports per-chat API profiles (`GET
   * /api/agent-settings/profiles` and `apiProfile` on sends). Absent on older
   * servers: a 404 from the profile listing then means "no profiles here", not
   * a proxy fault.
   */
  apiProfiles?: boolean;
}

/**
 * Per-engine runtime / version / credential status.
 *
 * A separate call from {@link getSystemInfo} on purpose: system-info is polled
 * by several pages and its `codexConfigured` / `codexAuthSource`
 * fields are read by older bundles, so engine status — which hits the npm
 * registry — got its own route rather than growing that payload.
 *
 * Best-effort by contract: an offline daemon answers 200 with `latestVersion`
 * omitted, so a failure here means the request itself failed.
 */
export async function getEngines(refresh = false): Promise<EngineStatus[]> {
  const data = await request<EngineStatusResponse>(`/engines${refresh ? "?refresh=1" : ""}`, { error: "Failed to get engine status" });
  return Array.isArray(data.engines) ? data.engines : [];
}

/**
 * "Would Callboard accept this path as a binary override?", for the two
 * override fields in Settings → API.
 *
 * Asks the daemon rather than guessing in the browser, for the obvious reason
 * and a less obvious one: the path is on the *daemon's* filesystem, which a
 * remote tab cannot see at all, and the check that matters is the one the
 * resolver applies at chat time — existence, file-ness, and an execute bit for
 * the daemon's own user. A browser could not evaluate any of the three.
 *
 * Runs nothing on the far side; see the route's doc-comment. Callers debounce.
 */
export async function checkEngineBinary(path: string, engineId: string, signal?: AbortSignal): Promise<EngineBinaryCheckResponse> {
  const query = new URLSearchParams({ path, engineId });
  const data = await request<EngineBinaryCheckResponse>(`/engines/binary-check?${query.toString()}`, { signal, error: "Failed to check the binary path" });
  return { path: String(data.path ?? ""), state: data.state ?? null, detail: String(data.detail ?? "") };
}

/**
 * Re-probe every engine after installing something — the "Recheck" button.
 *
 * Distinct from `getEngines(true)`, which only bypasses the npm-registry cache.
 * The daemon memoizes where each binary resolved for its whole lifetime, so a
 * user who has just installed `codex` and re-fetches is told again that it is
 * missing. This drops those caches server-side first, which is why it is a POST.
 *
 * Answers `probed: false` when the call was coalesced with a concurrent one or
 * fell inside the server's minimum interval — the endpoint spawns processes
 * synchronously, so it is rate-limited. Callers must not report a `probed:
 * false` result as a fresh check.
 */
export async function refreshEngines(): Promise<EngineRefreshResponse> {
  const data = await request<EngineRefreshResponse>("/engines/refresh", { method: "POST", error: "Failed to re-check engine status" });
  return { engines: Array.isArray(data.engines) ? data.engines : [], probed: data.probed !== false, retryAfterMs: data.retryAfterMs };
}

/** One of Callboard's protected folders, and whether it is still where it was recorded. */
export interface ProtectedRootStatus {
  path: string;
  state: "in-place" | "absent" | "deleted" | "moved";
  detail?: string;
}

/** Whether Callboard's protected folders are where they were recorded. */
export async function getProtectedRoots(): Promise<ProtectedRootStatus[]> {
  const data = await request<{ roots?: ProtectedRootStatus[] }>("/engines/protected-roots", { error: "Failed to read protected folders" });
  return Array.isArray(data.roots) ? data.roots : [];
}

/** Re-record the protected folders as they are now (operator only: a logged-in session). */
export async function rebaselineProtectedRoots(): Promise<ProtectedRootStatus[]> {
  const data = await request<{ roots?: ProtectedRootStatus[] }>("/engines/protected-roots/rebaseline", {
    method: "POST",
    error: "Failed to re-record protected folders",
  });
  return Array.isArray(data.roots) ? data.roots : [];
}

/**
 * Each engine's native chat-retention policy — only Claude expires chats on its
 * own (`cleanupPeriodDays`); Codex and pi keep sessions until deleted.
 */
export async function getEngineRetention(): Promise<EngineRetention[]> {
  const data = await request<EngineRetentionResponse>("/engines/retention", { error: "Failed to read chat retention" });
  return Array.isArray(data.engines) ? data.engines : [];
}

/** Set Claude's `cleanupPeriodDays` in `~/.claude/settings.json`; `null` restores the default. */
export async function setClaudeRetention(cleanupPeriodDays: number | null): Promise<Extract<EngineRetention, { engine: "claude-code" }>> {
  return request("/engines/claude-code/retention", { method: "PUT", json: { cleanupPeriodDays }, error: "Failed to save chat retention" });
}

/**
 * Ask the daemon to run an engine's install recipe on its own machine.
 *
 * The only call in this file that makes Callboard execute a command. The engine
 * id **selects** a recipe from a closed registry server-side; nothing sent from
 * here reaches a command line, and there is no argv parameter to supply.
 *
 * A refusal is a normal outcome, not an exception in spirit — every gate that
 * can decline (a client outside the LAN, the capability switched off, Windows, a
 * non-writable npm prefix, another install already running) answers with a
 * one-line `refusal` written for the card, which keeps rendering the
 * copy-and-paste command either way. It still *throws*, because `assertOk`'s
 * contract is that a non-2xx is an error; the message is that sentence.
 */
export async function startEngineInstall(engineId: string): Promise<EngineInstallStartResponse> {
  return request(`/engines/${seg(engineId)}/install`, { method: "POST", error: "Failed to start the install" });
}

/**
 * Follow one install's output to its verdict.
 *
 * Reads the SSE stream with `fetch` rather than `EventSource` for the reason
 * `Chat.tsx` does: an abortable request that shares the app's `credentials:
 * "include"` handling, instead of a second connection type with its own
 * reconnection behaviour. The server replays the whole transcript on connect, so
 * a late subscriber loses nothing and a reconnect is not a special case.
 *
 * Resolves when the server closes the stream — which it does on the terminal
 * event, so the caller does not have to decide what "finished" means. It never
 * throws for an unhappy install: a non-zero exit is an `install_exit` event with
 * `ok: false`, and an install that npm completed but the daemon cannot see is an
 * `install_verified` with `visible: false`. Both are data, not errors.
 */
export async function readEngineInstallStream(installId: string, onEvent: (event: EngineInstallEvent) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`${BASE}/engines/installs/${seg(installId)}/stream`, { credentials: "include", signal });
  if (res.status === 404) {
    // Tagged, because the caller has to tell "this install no longer exists"
    // (forget it) from "the connection broke" (it may still be running, keep
    // the pointer so a reload can reattach). Collapsing the two is how a
    // reconnect deletes the thing it exists to reconnect to.
    throw Object.assign(new Error("That install is no longer available."), { installGone: true });
  }
  await assertOk(res, "Failed to follow the install");
  if (!res.body) throw new Error("The install stream returned no body");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue; // heartbeats are `:` comments
        try {
          onEvent(JSON.parse(line.slice(6)) as EngineInstallEvent);
        } catch {
          // A frame this bundle cannot parse is skipped rather than fatal — the
          // transcript is prose, and losing one line of it must not lose the
          // verdict that comes after.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** One model the configured pi provider will route to. */
export interface PiModelInfo {
  value: string;
  displayName: string;
  description: string;
}

/**
 * Provider ids the embedded pi runtime ships a model catalog for.
 *
 * Answered offline from a catalog bundled inside the package, so this is
 * populated before any key is entered.
 */
export async function getPiProviders(): Promise<{ providers: string[] }> {
  return request("/pi/providers", { error: "Failed to get pi providers" });
}

/**
 * Models for one pi provider.
 *
 * Large: OpenRouter alone answers with ~300 entries, which is why
 * {@link PiModelSelector} filters rather than listing. An empty list means the
 * catalog could not be read, not that the provider has no models — every model
 * field accepts free text, so the picker degrades to an input rather than
 * blocking.
 *
 * `apiProfile` (openrouter only): list what that pi profile's key can use; `""` is the active one.
 */
export async function getPiModels(providerId: string, apiProfile?: string): Promise<{ providerId: string; models: PiModelInfo[] } & ModelCatalogStatus> {
  const params = new URLSearchParams({ providerId, ...(apiProfile !== undefined && { apiProfile }) });
  const data = await request<{ providerId: string; models: PiModelInfo[] } & ModelCatalogStatus>(`/pi/models?${params}`, {
    error: "Failed to get pi models",
  });
  return { providerId: data.providerId, models: Array.isArray(data.models) ? data.models : [], ...catalogStatusOf(data) };
}

/**
 * The last `/api/system-info` payload this tab saw, or `null` before the first.
 *
 * Module-level rather than per-caller because the point is to share it across
 * *mounts*: `NewChatPanel` is conditionally rendered, so it remounts on every
 * popup open and would otherwise start from an empty payload every single
 * time. `ClaudeModelSelector` had already reached for a private
 * `cachedModels` of its own for the same reason; this is that idea moved to
 * where every caller can use it.
 */
let systemInfoCache: SystemInfo | null = null;

/** One in-flight request, so N callers in one frame share a round trip rather than racing N. */
let systemInfoInFlight: Promise<SystemInfo> | null = null;
/** The ticket {@link systemInfoInFlight} was issued under (see `systemInfoRequestSeq`). */
let systemInfoInFlightSeq = 0;

/**
 * Requests numbered at or below this were issued before the last settings
 * save, so neither their cached answer nor their in-flight promise may be
 * handed to a default caller. 0: nothing is stale.
 */
let systemInfoStaleThrough = 0;

/**
 * The daemon's settings just changed under the cache — a successful
 * agent-settings save. The next default {@link getSystemInfo} fetches (or
 * joins a request issued after this) instead of serving the old payload.
 *
 * Settings → API already re-reads with `refresh` 800 ms after a save, which
 * keeps the cache right for whoever comes later; this covers whoever comes
 * *sooner* — the chat page, which remounts the moment the user leaves
 * Settings and would otherwise be pinned to the pre-save answer (the composer
 * mic staying disabled after an OpenRouter key was added).
 *
 * {@link cachedSystemInfo} still returns the old payload: it seeds a first
 * frame, and a frame of old data beats a frame of none.
 */
function markSystemInfoStale(): void {
  systemInfoStaleThrough = systemInfoRequestSeq;
  if (settingsWriteBatches > 0) staleDuringBatch = true;
  else for (const listener of systemInfoStaleListeners) listener();
}

let settingsWriteBatches = 0;
let staleDuringBatch = false;

/**
 * Run several settings writes that make up one save, telling
 * {@link onSystemInfoStale}'s listeners once at the end (also when a write
 * fails after an earlier one went through) rather than after each: every
 * notice makes the open model pickers fetch their lists again.
 */
export async function asOneSettingsSave<T>(writes: () => Promise<T>): Promise<T> {
  settingsWriteBatches++;
  try {
    return await writes();
  } finally {
    if (--settingsWriteBatches === 0 && staleDuringBatch) {
      staleDuringBatch = false;
      markSystemInfoStale();
    }
  }
}

const systemInfoStaleListeners = new Set<() => void>();

/**
 * Run `listener` after every settings or API-profile save (whenever
 * system-info is marked stale). The model pickers' catalog store uses it: the
 * daemon drops the previous configuration's model lists on such a save, and
 * the tab must not keep showing them as current. Returns an unsubscribe.
 */
export function onSystemInfoStale(listener: () => void): () => void {
  systemInfoStaleListeners.add(listener);
  return () => systemInfoStaleListeners.delete(listener);
}

/**
 * The cached payload **synchronously**, without touching the network.
 *
 * This is the accessor that actually kills the pop-in, and it exists because a
 * promise cannot: `useEffect` runs *after* the browser has painted, so even a
 * cache hit that resolves in a microtask is one frame too late — the row would
 * still render without whatever the payload gates and then reflow. A component
 * seeds its initial state from this instead, and paints it on frame one.
 *
 * `null` means "this tab has never had an answer", which is not the same as
 * "the server reported nothing" — callers must keep their existing empty-state
 * behaviour for it rather than treating it as data.
 */
export function cachedSystemInfo(): SystemInfo | null {
  return systemInfoCache;
}

export interface SystemInfoOptions {
  /**
   * Skip the cache and resolve with a fresh response.
   *
   * For the callers that have just *changed* something the payload reports —
   * Settings → API after a save, after a Recheck, after an install. Handing
   * those the previous answer would show the user the state they just left, and
   * the stale-while-revalidate default would do exactly that: it resolves with
   * the old value and updates the cache for whoever comes next, which is the
   * wrong trade when the point of the call is to observe a mutation.
   */
  refresh?: boolean;
}

/**
 * System info, served stale-while-revalidate.
 *
 * A cache hit resolves immediately and kicks off a background refresh whose
 * result lands in the cache for the next caller. That is the right default here
 * because every field is a property of the *daemon* — versions, credentials,
 * which CLIs are installed — none of which changes as a result of anything the
 * page does, except on the pages that pass `refresh`.
 *
 * The revalidation is deliberately not surfaced to the caller: a call resolves
 * once, with one payload. A caller handed a stale value and then a fresh one
 * would have to survive its own state changing underneath it a few hundred
 * milliseconds after mount, and `NewChatPanel` reacts to this payload by
 * *downgrading the selected provider* — a decision that must be made once,
 * against one list, or it can overrule a choice the user made in between.
 *
 * The consequence, and it is the trap: **a caller that needs a fresh answer must
 * ask for one.** Serving stale is not "fresh, slightly late" — the revalidation
 * lands in the cache, not in the caller, so a component that takes the default
 * is pinned to whatever this tab last saw for its entire lifetime. That is right
 * for a display of daemon facts and wrong for anything that *gates* on them, so
 * {@link cachedSystemInfo} is what makes a first frame instant and `refresh` is
 * what makes an answer current. They are separate tools and most seeding callers
 * want both.
 */
export async function getSystemInfo(opts: SystemInfoOptions = {}): Promise<SystemInfo> {
  if (systemInfoCache && !opts.refresh) {
    if (systemInfoLatestWritten > systemInfoStaleThrough) {
      // Fire-and-forget: the caller has its answer, and a revalidation that fails
      // must not become an unhandled rejection or evict a good cached value.
      void revalidateSystemInfo().catch(() => {});
      return systemInfoCache;
    }
    // Stale after a settings save: wait for a fresh answer, but if there is
    // none to be had, the previous payload beats an error — the caller would
    // otherwise read "the daemon is unreachable" off one failed request.
    const previous = systemInfoCache;
    return revalidateSystemInfo().catch(() => systemInfoCache ?? previous);
  }
  // A `refresh` deliberately does **not** join an in-flight request. That
  // request may have been issued before the save/install this call exists to
  // observe, and a response is only as fresh as the moment it left — joining one
  // would hand back pre-mutation data through the very parameter that asked not
  // to get any.
  return opts.refresh ? fetchSystemInfo() : revalidateSystemInfo();
}

function revalidateSystemInfo(): Promise<SystemInfo> {
  // A request that left before the last settings save answers for the old settings.
  return systemInfoInFlight && systemInfoInFlightSeq > systemInfoStaleThrough ? systemInfoInFlight : fetchSystemInfo();
}

/** Ticket dispenser: every request takes the next number, in start order. */
let systemInfoRequestSeq = 0;

/**
 * The highest-numbered request whose response actually reached the cache.
 *
 * Because a `refresh` runs alongside an in-flight revalidation, two responses
 * can be outstanding, and the network does not promise they land in order — so a
 * response writes only if no *later*-started one has already written. Without
 * that, a slow revalidation settling after a fast post-save refresh would put
 * the pre-save payload back and hand it to every later caller.
 *
 * Gating on "did anyone newer already write" rather than on "am I the newest
 * request that started" is the difference between dropping a stale answer and
 * dropping a *good* one. Under the latter, a newer request that **failed** still
 * held the gate shut: press Recheck twice, let the second 500 and the first
 * succeed, and the fresh payload was discarded while the page itself displayed
 * it — leaving the module cache holding the pre-install answer, so the next New
 * Chat popup contradicted the engine card the user was looking at. A request
 * that produced nothing must not out-rank one that produced an answer, and here
 * it cannot: failing never advances this.
 */
let systemInfoLatestWritten = 0;

function fetchSystemInfo(): Promise<SystemInfo> {
  const seq = ++systemInfoRequestSeq;
  const inFlight = (async () => {
    const info = await request<SystemInfo>("/system-info", { error: "Failed to get system info" });
    if (seq > systemInfoLatestWritten) {
      systemInfoLatestWritten = seq;
      systemInfoCache = info;
    }
    return info;
  })().finally(() => {
    if (systemInfoInFlight === inFlight) systemInfoInFlight = null;
  });
  systemInfoInFlight = inFlight;
  systemInfoInFlightSeq = seq;
  return inFlight;
}

/**
 * Test seam: forget the cached payload and any in-flight request.
 *
 * Deliberately does **not** reset the two counters. They are monotonic and only
 * ever compared to each other, so leaving them alone costs nothing — while
 * zeroing them would recreate the exact leak they exist to prevent: a request
 * issued before the reset would find itself newer than the fresh watermark and
 * write its pre-reset payload into the cache that just replaced it.
 */
export function resetSystemInfoCache(): void {
  systemInfoCache = null;
  systemInfoInFlight = null;
}

export async function getCodexModels(): Promise<CodexModelInfo[]> {
  return (await getCodexModelCatalog()).models;
}

/**
 * Status fields the model-list endpoints may add beside the list. Both are
 * optional: an older daemon sends neither, and the picker's footer then just
 * offers "Refresh list" without an age. `list`/`listReason` say whether an
 * OpenRouter list is what the key can use or the public one, and why.
 */
export interface ModelCatalogStatus extends OpenRouterListInfo {
  /** When the list was last fetched successfully (ms since epoch). */
  fetchedAt?: number;
  /** The most recent fetch failed; the list is the previous one, or a fallback. */
  refreshFailed?: boolean;
}

/** The Codex catalog with its {@link ModelCatalogStatus}. */
export async function getCodexModelCatalog(): Promise<{ models: CodexModelInfo[] } & ModelCatalogStatus> {
  const data = await request<{ models?: CodexModelInfo[] } & ModelCatalogStatus>("/codex/models", { error: "Failed to get Codex models" });
  return { models: Array.isArray(data.models) ? data.models : [], ...catalogStatusOf(data) };
}

function catalogStatusOf(data: ModelCatalogStatus): ModelCatalogStatus {
  return {
    ...(typeof data.fetchedAt === "number" && { fetchedAt: data.fetchedAt }),
    ...(data.refreshFailed === true && { refreshFailed: true }),
    ...listInfoOf(data),
  };
}

function listInfoOf(data: OpenRouterListInfo): OpenRouterListInfo {
  return {
    ...((data.list === "key" || data.list === "public") && { list: data.list }),
    ...(typeof data.listReason === "string" && { listReason: data.listReason }),
  };
}

export type ModelCatalogProvider = "claude-code" | "codex" | "openrouter" | "pi";

/** The daemon has no `POST /api/models/refresh` (it predates it). */
export class ModelRefreshUnsupportedError extends Error {
  constructor() {
    super("This server cannot refresh model lists");
    this.name = "ModelRefreshUnsupportedError";
  }
}

/** What `POST /api/models/refresh` answers. */
export interface ModelCatalogRefreshResult {
  provider: ModelCatalogProvider;
  /** False when the call joined a running refresh or fell inside the server's minimum interval. */
  refreshed: boolean;
  /** False when the fetch failed; the previous list was kept. */
  ok: boolean;
  fetchedAt?: number;
  retryAfterMs?: number;
}

/**
 * Ask the daemon to re-fetch one provider's model catalog now. Re-read the
 * provider's list afterwards. Throttled server-side: `refreshed: false` means
 * the answer is a moment old, not that nothing happened. `surface` and
 * `apiProfile` name whose OpenRouter list to re-fetch.
 */
export async function refreshModelCatalog(
  provider: ModelCatalogProvider,
  target: { piProviderId?: string; surface?: OpenRouterListScope["surface"]; apiProfile?: string } = {},
): Promise<ModelCatalogRefreshResult> {
  const res = await fetch(`${BASE}/models/refresh`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, ...target }),
  });
  // A daemon older than the endpoint: the SPA fallback or the router answers
  // 404/405. Distinct, so the caller can fall back to a plain re-read.
  if (res.status === 404 || res.status === 405) throw new ModelRefreshUnsupportedError();
  await assertOk(res, "Failed to refresh the model list");
  const data = (await res.json()) as Partial<ModelCatalogRefreshResult>;
  return {
    provider,
    refreshed: data.refreshed === true,
    ok: data.ok !== false,
    ...(typeof data.fetchedAt === "number" && { fetchedAt: data.fetchedAt }),
    ...(typeof data.retryAfterMs === "number" && { retryAfterMs: data.retryAfterMs }),
  };
}

/**
 * Whose OpenRouter models to list: the engine (or the account-wide credential)
 * and one of its API profiles, `""` being whichever is active. The daemon looks
 * up the key; the client never sends one.
 */
export interface OpenRouterListScope {
  surface: "claude-code" | "codex" | "openrouter";
  apiProfile: string;
}

export interface OpenRouterCatalog {
  models: OpenRouterModelInfo[];
  aliases: OpenRouterModelAliasInfo[];
  /** Claude Code only: what the daemon sets for each blank role model. A role left out stays unset. */
  roleDefaults?: { opus?: string; sonnet?: string; haiku?: string };
}

/**
 * The OpenRouter models `scope`'s key can use. `aliases` is always empty: the route stopped
 * serving the deprecated OpenRouter-only aliases (#465), whose `openrouter`
 * target resolves nowhere. It is read here only so the type stays honest.
 */
export async function getOpenRouterCatalog(scope: OpenRouterListScope): Promise<OpenRouterCatalog & ModelCatalogStatus> {
  const params = new URLSearchParams({ provider: scope.surface, apiProfile: scope.apiProfile });
  const data = await request<Partial<OpenRouterCatalog> & ModelCatalogStatus>(`/openrouter/models?${params}`, {
    error: "Failed to get OpenRouter models",
  });
  return {
    models: Array.isArray(data.models) ? data.models : [],
    aliases: Array.isArray(data.aliases) ? data.aliases : [],
    ...(data.roleDefaults && { roleDefaults: data.roleDefaults }),
    ...catalogStatusOf(data),
  };
}

// Voice input API

/** Models the Settings → API voice picker offers for an OpenRouter profile's key, plus the server's default. */
export async function getVoiceModels(apiProfile: string): Promise<VoiceModelsResponse> {
  const data = await request<Partial<VoiceModelsResponse>>(`/voice/models?${new URLSearchParams({ apiProfile })}`, { error: "Failed to get voice models" });
  return {
    models: Array.isArray(data.models) ? data.models : [],
    defaultModel: typeof data.defaultModel === "string" && data.defaultModel ? data.defaultModel : DEFAULT_VOICE_MODEL,
    ...listInfoOf(data),
  };
}

/**
 * Transcribe one 16-bit PCM WAV recording. Resolves with the transcript only —
 * the caller decides where it goes; nothing is sent. Throws with the server's
 * message (no key, too large, upstream failure, timeout).
 */
export async function transcribeAudio(wav: Blob, signal?: AbortSignal, scope?: VoiceScope): Promise<TranscribeResponse> {
  const form = new FormData();
  form.append("audio", wav, "dictation.wav");
  // The recording is the chat's content, so it goes to the chat's OpenRouter
  // credential (its API profile's) — or, for a chat not created yet, to the one
  // the chat will have.
  for (const [key, value] of Object.entries(voiceScopeFields(scope))) form.append(key, value);
  const res = await fetch(`${BASE}/voice/transcribe`, { method: "POST", credentials: "include", body: form, ...(signal && { signal }) });
  if (!res.ok) {
    const refusal = await ApiCodedError.from(res, "Transcription failed");
    if (refusal.code === API_PROFILE_CHANGED) {
      notifyApiProfileChanged(scope?.chatId);
      throw new ApiCodedError(VOICE_PROFILE_CHANGED_MESSAGE, refusal.status, refusal.code, refusal.currentApiProfile);
    }
    throw refusal;
  }
  return res.json() as Promise<TranscribeResponse>;
}

// Read aloud API

/** Models (and their voices) the Settings → API read-aloud picker offers for an OpenRouter profile's key, plus the server's defaults. */
export async function getReadAloudModels(apiProfile: string): Promise<ReadAloudModelsResponse> {
  const data = await request<Partial<ReadAloudModelsResponse>>(`/voice/speech/models?${new URLSearchParams({ apiProfile })}`, {
    error: "Failed to get read-aloud models",
  });
  return {
    models: Array.isArray(data.models) ? data.models : [],
    defaultModel: typeof data.defaultModel === "string" && data.defaultModel ? data.defaultModel : DEFAULT_READ_ALOUD_MODEL,
    // "" is an answer: no voice is sent with the default model.
    defaultVoice: typeof data.defaultVoice === "string" ? data.defaultVoice : DEFAULT_READ_ALOUD_VOICE,
    ...listInfoOf(data),
  };
}

export interface SynthesizedSpeech {
  /** The mp3, fully downloaded — so seeking works on an object URL of it. */
  blob: Blob;
  model: string;
  /** The voice the server sent; `null` when it sent none. */
  voice: string | null;
  /** Exact duration, when the server could compute it. */
  durationMs?: number;
  /** Whether the server read only the start of a very long text. */
  truncated: boolean;
  chunks?: number;
  cache?: ReadAloudCacheStatus;
}

/**
 * A percent-encoded `X-Read-Aloud-*` id (the server escapes `%` and anything
 * outside printable ASCII), decoded. A malformed escape is kept as sent rather
 * than failing a playback that has already been paid for.
 */
function decodeHeader(value: string | null): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * A refused `POST /api/voice/speech`: the server's message, the HTTP status and
 * its `code` (`VOICE_ERROR_CODES`), so the player can tell a refusal a retry
 * would meet again (400, 413) from one worth retrying (409 once a key is added,
 * 429, 5xx).
 */
export class ReadAloudRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ReadAloudRequestError";
  }
}

/**
 * Read `text` (speakable plain text, not markdown) aloud. Resolves with the
 * whole mp3 and what the server reported about it. Throws a
 * {@link ReadAloudRequestError} with the server's message (no key, too long,
 * unsupported model, upstream failure, timeout).
 */
export async function synthesizeSpeech(text: string, signal?: AbortSignal, scope?: VoiceScope): Promise<SynthesizedSpeech> {
  const res = await fetch(`${BASE}/voice/speech`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    // A message is read with its chat's OpenRouter credential (its API
    // profile's) — or, while a switch is staged, the one the chat switches to.
    body: JSON.stringify({ text, ...voiceScopeFields(scope) }),
    ...(signal && { signal }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const code = typeof body?.code === "string" ? body.code : undefined;
    if (code === API_PROFILE_CHANGED) {
      notifyApiProfileChanged(scope?.chatId);
      throw new ReadAloudRequestError(READ_ALOUD_PROFILE_CHANGED_MESSAGE, res.status, code);
    }
    throw new ReadAloudRequestError(errorBodyMessage(body, "Read aloud failed"), res.status, code);
  }
  const blob = await res.blob();
  const header = (name: string) => res.headers.get(name);
  const duration = Number(header(READ_ALOUD_HEADERS.durationMs) ?? NaN);
  const chunks = Number(header(READ_ALOUD_HEADERS.chunks) ?? NaN);
  const cache = header(READ_ALOUD_HEADERS.cache);
  return {
    blob,
    model: decodeHeader(header(READ_ALOUD_HEADERS.model)),
    voice: decodeHeader(header(READ_ALOUD_HEADERS.voice)) || null,
    ...(Number.isFinite(duration) && duration > 0 ? { durationMs: duration } : {}),
    truncated: header(READ_ALOUD_HEADERS.truncated) === "1",
    ...(Number.isInteger(chunks) && chunks > 0 ? { chunks } : {}),
    ...(cache === "hit" || cache === "partial" || cache === "miss" ? { cache } : {}),
  };
}

// Instance name API

export async function fetchInstanceName(): Promise<string> {
  return requestField("/instance-name", "name", { error: "Failed to fetch instance name" });
}

export async function updateInstanceName(name: string): Promise<string> {
  return requestField("/instance-name", "name", { method: "PUT", json: { name }, error: "Failed to update instance name" });
}

export async function randomizeInstanceName(): Promise<string> {
  return requestField("/instance-name/randomize", "name", { method: "POST", error: "Failed to randomize instance name" });
}

// Ignored project directories API

export interface IgnoredProjectDirsResponse {
  prefixes: string[];
  defaults: string[];
}

export async function fetchIgnoredProjectDirs(): Promise<IgnoredProjectDirsResponse> {
  return request("/ignored-project-dirs", { error: "Failed to fetch ignored project directories" });
}

export async function updateIgnoredProjectDirs(prefixes: string[]): Promise<IgnoredProjectDirsResponse> {
  return request("/ignored-project-dirs", { method: "PUT", json: { prefixes }, error: "Failed to update ignored project directories" });
}

// User contact info API

export interface ContactChannel {
  value: string;
  enabled: boolean;
}

export interface UserContactInfo {
  discord: ContactChannel;
  telegram: ContactChannel;
  phone: ContactChannel;
  email: ContactChannel;
}

export async function fetchUserContact(): Promise<UserContactInfo> {
  return request("/user-contact", { error: "Failed to fetch contact info" });
}

/**
 * Read contact-channel availability. `refresh` bypasses the backend's cached
 * route listing (a live daemon call) — for an explicit user gesture only.
 */
export async function fetchUserContactAvailability(opts?: { refresh?: boolean }): Promise<UserContactAvailability> {
  return request(`/user-contact/availability${opts?.refresh ? "?refresh=1" : ""}`, { error: "Failed to fetch contact channel availability" });
}

export async function updateUserContact(info: UserContactInfo): Promise<UserContactInfo> {
  return request("/user-contact", { method: "PUT", json: info, error: "Failed to update contact info" });
}

// ── Themes ──────────────────────────────────────────────────────────

export async function listThemes(): Promise<ThemeListItem[]> {
  return requestField("/themes", "themes", { error: "Failed to list themes" });
}

export async function getTheme(name: string): Promise<CustomTheme> {
  return requestField(`/themes/${seg(name)}`, "theme", { error: "Failed to get theme" });
}

export async function generateTheme(name: string, description: string): Promise<CustomTheme> {
  return requestField("/themes/generate", "theme", { method: "POST", json: { name, description }, error: "Failed to generate theme" });
}

export async function deleteTheme(name: string): Promise<void> {
  await requestVoid(`/themes/${seg(name)}`, { method: "DELETE", error: "Failed to delete theme" });
}

// ── Custom Skills ───────────────────────────────────────────────────

export async function listCustomSkills(): Promise<CustomSkillListItem[]> {
  return requestField("/custom-skills", "skills", { error: "Failed to list skills" });
}

export async function getCustomSkill(name: string): Promise<CustomSkill> {
  return requestField(`/custom-skills/${seg(name)}`, "skill", { error: "Failed to get skill" });
}

export async function createCustomSkill(skill: { name: string; description: string; content: string }): Promise<CustomSkill> {
  return requestField("/custom-skills", "skill", { method: "POST", json: skill, error: "Failed to create skill" });
}

export async function updateCustomSkill(originalName: string, updates: { name?: string; description?: string; content?: string }): Promise<CustomSkill> {
  return requestField(`/custom-skills/${seg(originalName)}`, "skill", { method: "PUT", json: updates, error: "Failed to update skill" });
}

export async function deleteCustomSkill(name: string): Promise<void> {
  await requestVoid(`/custom-skills/${seg(name)}`, { method: "DELETE", error: "Failed to delete skill" });
}

// ── Keywords ─────────────────────────────────────────────────────────

export async function listKeywords(): Promise<Keyword[]> {
  return requestField("/keywords", "keywords", { error: "Failed to list keywords" });
}

export async function createKeyword(keyword: { name: string; description?: string; body: string }): Promise<Keyword> {
  return requestField("/keywords", "keyword", { method: "POST", json: keyword, error: "Failed to create keyword" });
}

export async function updateKeyword(originalName: string, updates: { name?: string; description?: string; body?: string }): Promise<Keyword> {
  return requestField(`/keywords/${seg(originalName)}`, "keyword", { method: "PUT", json: updates, error: "Failed to update keyword" });
}

export async function deleteKeyword(name: string): Promise<void> {
  await requestVoid(`/keywords/${seg(name)}`, { method: "DELETE", error: "Failed to delete keyword" });
}

// ── MCP Tools ────────────────────────────────────────────────────────

export async function getMcpTools(context?: "chat" | "agent"): Promise<McpToolsResponse> {
  const params = context ? `?context=${context}` : "";
  return request(`/mcp-tools${params}`, { error: "Failed to get MCP tools" });
}

// ── Jobs ─────────────────────────────────────────────────────────────

export async function listJobs(): Promise<JobDefinition[]> {
  return requestField("/jobs", "jobs", { error: "Failed to list jobs" });
}

export interface JobDefinitionPayload {
  id?: string;
  name: string;
  description?: string;
  inputs?: JobDefinition["inputs"];
  defaults?: JobDefinition["defaults"];
  limits?: JobDefinition["limits"];
  steps: JobStep[];
}

export async function createJob(payload: JobDefinitionPayload): Promise<JobDefinition> {
  return requestField("/jobs", "job", { method: "POST", json: payload, error: "Failed to create job" });
}

export async function updateJob(id: string, payload: JobDefinitionPayload): Promise<JobDefinition> {
  return requestField(`/jobs/${seg(id)}`, "job", { method: "PUT", json: payload, error: "Failed to update job" });
}

export async function deleteJob(id: string): Promise<void> {
  await requestVoid(`/jobs/${seg(id)}`, { method: "DELETE", error: "Failed to delete job" });
}

// Job export/import API functions

export function getJobExportUrl(id: string): string {
  return `${BASE}/jobs/${seg(id)}/export`;
}

/**
 * Import a job definition. `payload` may be either the full export envelope or a
 * bare job definition object — the backend accepts both.
 *
 * Resolves to `{ job }` on success (201). On a 409 conflict (id already exists
 * and no `mode` was given) it resolves to `{ conflict: { id } }` instead of
 * throwing, so the UI can prompt the user and re-call with a `mode`. Any other
 * non-OK response (validation/parse error) throws with the backend message.
 */
export async function importJob(payload: unknown, mode?: "copy" | "overwrite"): Promise<{ job?: JobDefinition; conflict?: { id: string } }> {
  const body =
    payload && typeof payload === "object" && !Array.isArray(payload) ? { ...(payload as Record<string, unknown>), ...(mode ? { mode } : {}) } : payload;
  const res = await fetch(`${BASE}/jobs/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    const data = await res.json().catch(() => ({}));
    return { conflict: { id: data.conflict?.id } };
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const message =
      Array.isArray(data.errors) && data.errors.length > 0
        ? `${data.error || "Invalid job definition"}: ${data.errors.join("; ")}`
        : data.error || "Failed to import job";
    throw new Error(message);
  }
  const data = await res.json();
  return { job: data.job };
}

export async function spawnJob(id: string, inputs: Record<string, string>): Promise<JobRun> {
  return requestField(`/jobs/${seg(id)}/spawn`, "run", { method: "POST", json: { inputs }, error: "Failed to spawn job" });
}

export async function listJobRuns(filter?: { jobId?: string; status?: JobRunStatus; limit?: number }): Promise<JobRunListItem[]> {
  const params = new URLSearchParams();
  if (filter?.jobId) params.set("jobId", filter.jobId);
  if (filter?.status) params.set("status", filter.status);
  if (filter?.limit) params.set("limit", String(filter.limit));
  return requestField(`/jobs/runs${query(params)}`, "runs", { error: "Failed to list job runs" });
}

export async function getJobRun(runId: string): Promise<JobRun> {
  return requestField(`/jobs/runs/${seg(runId)}`, "run", { error: "Failed to get job run" });
}

async function postJobRunAction(runId: string, action: string, body?: unknown): Promise<JobRun> {
  return requestField(`/jobs/runs/${seg(runId)}/${action}`, "run", { method: "POST", json: body, error: `Failed to ${action} job run` });
}

/**
 * Decide an approval gate. `approvalToken` is the one on the run this browser
 * session fetched — it binds the decision to the gate instance shown.
 */
export function respondJobApproval(runId: string, decision: "approve" | "reject", approvalToken: string | undefined, comment?: string): Promise<JobRun> {
  return postJobRunAction(runId, "approval", { decision, ...(approvalToken && { approvalToken }), ...(comment && { comment }) });
}

export function cancelJobRun(runId: string): Promise<JobRun> {
  return postJobRunAction(runId, "cancel");
}

export function pauseJobRun(runId: string): Promise<JobRun> {
  return postJobRunAction(runId, "pause");
}

export function resumeJobRun(runId: string): Promise<JobRun> {
  return postJobRunAction(runId, "resume");
}

export function retryJobStep(runId: string): Promise<JobRun> {
  return postJobRunAction(runId, "retry-step");
}

/** Resolved by the same backend routing/model defaults used for execution, on `apiProfile` (blank: the active one). */
export async function getReasoningCapability(provider: string, model: string, cwd?: string, apiProfile?: string): Promise<ReasoningCapability> {
  const params = new URLSearchParams({ provider, model });
  if (cwd) params.set("cwd", cwd);
  if (apiProfile) params.set("apiProfile", apiProfile);
  const data = await request<ReasoningCapability | null>(`/codex/reasoning?${params}`, { error: "Failed to get reasoning capabilities" });
  if (
    !data ||
    !Array.isArray(data.efforts) ||
    !data.efforts.every((effort: unknown) => typeof effort === "string") ||
    (data.status !== "known" && data.status !== "unknown")
  ) {
    throw new Error("Invalid reasoning capability response");
  }
  return data;
}

// ── Storage ─────────────────────────────────────────────────────────
//
// Key-catalogued named buckets of flat items (plan §2).

export type {
  StorageItem,
  StorageKeySummary,
  StorageKeyDetail,
  ArtifactStorageAccess,
  Artifact,
  ArtifactSummary,
  ArtifactVersion,
  ArtifactContentType,
  RenderArtifactToolResult,
  ArtifactBridgeHello,
  ArtifactBridgeInit,
  ArtifactBridgeOp,
  ArtifactBridgeRequest,
  ArtifactBridgeReply,
  ArtifactBridgeReady,
} from "shared/types/index.js";

export {
  ARTIFACT_BRIDGE_LIMITS,
  ARTIFACT_BRIDGE_READ_RECHECK_MS,
  ARTIFACT_BRIDGE_WRITE_RECHECK_MS,
  ARTIFACT_BRIDGE_TOKEN_PATTERN,
  ARTIFACT_RENDER_SHA256_PATTERN,
  ARTIFACT_ID_PATTERN,
  STORAGE_ITEM_MIME_HEADER,
  STORAGE_MAX_ITEM_BYTES,
  isValidStorageItemName,
  isValidStorageKey,
  minArtifactStorageAccess,
  artifactPolicyCeiling,
} from "shared/types/index.js";

/** Same-origin URL of one stored item's raw bytes (inline only for raster images and text/plain). */
export function storageItemUrl(key: string, name: string): string {
  return `${BASE}${storageItemPath(key, name)}`;
}

function storageItemPath(key: string, name: string): string {
  return `/storage/${seg(key)}/items/${seg(name)}`;
}

export async function listStorageKeys(): Promise<StorageKeySummary[]> {
  return requestField("/storage", "keys", { error: "Failed to list storage keys" });
}

export async function createStorageKey(key: string, description?: string): Promise<StorageKeyDetail> {
  return requestField("/storage", "key", { method: "POST", json: { key, description }, error: "Failed to create storage key" });
}

export async function getStorageKey(key: string): Promise<StorageKeyDetail> {
  return requestField(`/storage/${seg(key)}`, "key", { error: "Failed to get storage key" });
}

export async function updateStorageKey(key: string, description: string): Promise<StorageKeyDetail> {
  return requestField(`/storage/${seg(key)}`, "key", { method: "PATCH", json: { description }, error: "Failed to update storage key" });
}

export async function deleteStorageKey(key: string): Promise<void> {
  await requestVoid(`/storage/${seg(key)}`, { method: "DELETE", error: "Failed to delete storage key" });
}

/** The raw response for one item; callers pick `.text()` or `.blob()`. */
export async function fetchStorageItem(key: string, name: string): Promise<Response> {
  return send(storageItemPath(key, name), { error: "Failed to read storage item" });
}

/**
 * Create or overwrite one item. Exactly one of `content` (utf-8) or
 * `content_base64` travels as JSON; a `File`/`Blob` goes up as multipart `file`.
 * Resolves to the saved item's meta (`{ item }`).
 */
export async function putStorageItem(key: string, name: string, body: PutStorageItemJsonBody | { file: Blob }): Promise<StorageItem> {
  let payload: Pick<RequestOptions, "json" | "body">;
  if ("file" in body) {
    const form = new FormData();
    form.append("file", body.file, name);
    payload = { body: form };
  } else {
    payload = { json: body };
  }
  return requestField(storageItemPath(key, name), "item", { method: "PUT", ...payload, error: "Failed to save storage item" });
}

export async function deleteStorageItem(key: string, name: string): Promise<void> {
  await requestVoid(storageItemPath(key, name), { method: "DELETE", error: "Failed to delete storage item" });
}

// ── Artifacts ───────────────────────────────────────────────────────
//
// Named, versioned single-file apps rendered in a sandboxed iframe (plan §3).

/**
 * The served document for one version — the only thing an artifact iframe may
 * load. `bridgeToken` (HTML only) is the mount's bridge token; the server
 * injects it into the shim of that one response.
 */
/**
 * The served document of one artifact version. A framed HTML render passes its
 * bridge token AND the sha256 it checked: the route refuses to serve bytes that
 * no longer hash to it (and requires it alongside a token).
 */
export function artifactRenderUrl(id: string, version: number, pin?: { bridgeToken?: string; sha256: string }): string {
  const url = `${BASE}/artifacts/${seg(id)}/versions/${seg(version)}/render`;
  if (!pin) return url;
  const bridge = pin.bridgeToken === undefined ? "" : `bridge=${encodeURIComponent(pin.bridgeToken)}&`;
  return `${url}?${bridge}sha256=${encodeURIComponent(pin.sha256)}`;
}

/** Summaries only — no version list; `getArtifact` for that. */
export async function listArtifacts(): Promise<ArtifactSummary[]> {
  return requestField("/artifacts", "artifacts", { error: "Failed to list artifacts" });
}

export async function getArtifact(id: string): Promise<Artifact> {
  return requestField(`/artifacts/${seg(id)}`, "artifact", { error: "Failed to get artifact" });
}

export async function createArtifact(input: CreateArtifactInput): Promise<Artifact> {
  return requestField("/artifacts", "artifact", { method: "POST", json: input, error: "Failed to create artifact" });
}

export async function updateArtifact(id: string, updates: UpdateArtifactInput): Promise<Artifact> {
  return requestField(`/artifacts/${seg(id)}`, "artifact", { method: "PATCH", json: updates, error: "Failed to update artifact" });
}

export async function deleteArtifact(id: string): Promise<void> {
  await requestVoid(`/artifacts/${seg(id)}`, { method: "DELETE", error: "Failed to delete artifact" });
}

export async function saveArtifactVersion(id: string, content: string, note?: string): Promise<Artifact> {
  return requestField(`/artifacts/${seg(id)}/versions`, "artifact", { method: "POST", json: { content, note }, error: "Failed to save artifact version" });
}

/** One version's source as text — never executed, only shown or fed to MarkdownRenderer. */
/** `sha256` pins the bytes: the server answers 409 if the version no longer hashes to it. */
export async function getArtifactVersionSource(id: string, version: number, sha256?: string): Promise<string> {
  const pin = sha256 === undefined ? "" : `?sha256=${encodeURIComponent(sha256)}`;
  const res = await send(`/artifacts/${seg(id)}/versions/${seg(version)}${pin}`, { error: "Failed to read artifact version" });
  return res.text();
}

// ── Background Bash output ──────────────────────────────────────────

/** A refused tail request, with its status — 404 means the call has no tail and polling should stop. */
export class BackgroundTailError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BackgroundTailError";
  }
}

export interface BackgroundTailQuery {
  /** `"output"` or `"r0"`…; omitted, the server picks the most recently written stream. */
  stream?: string;
  lines?: number;
  /** `<size>-<mtimeMs>` of the last chunk seen for `stream`. */
  since?: string;
  signal?: AbortSignal;
}

/**
 * The end of a background Bash call's output (`GET /chats/:id/background-tasks/:toolUseId/tail`):
 * the engine's output file and any files the command redirects to. Throws
 * {@link BackgroundTailError} for any non-2xx answer.
 */
export async function getBackgroundTail(
  chatId: string,
  toolUseId: string,
  { stream, lines, since, signal }: BackgroundTailQuery = {},
): Promise<BackgroundTailResponse> {
  const params = new URLSearchParams();
  if (stream) params.set("stream", stream);
  if (lines !== undefined) params.set("lines", String(lines));
  if (since) params.set("since", since);
  const res = await fetch(`${BASE}/chats/${seg(chatId)}/background-tasks/${seg(toolUseId)}/tail${query(params)}`, {
    credentials: "include",
    ...(signal && { signal }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new BackgroundTailError(errorBodyMessage(body, "Failed to load background output"), res.status);
  }
  return res.json() as Promise<BackgroundTailResponse>;
}
