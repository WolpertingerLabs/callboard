import { originatingChatView } from "../utils/chat-view.js";
import { mostPermissiveLevel, normalizePermissions } from "shared/types/permissions.js";
import type { PermissionReviewSettings } from "shared/types/permissions.js";
import { normalizeQuestionRouting, type QuestionRouting } from "shared/types/permissions.js";
import ComputerUseHeader from "../components/ComputerUseHeader";
import { usePendingFeedback } from "../hooks/usePendingFeedback";
import { useComputerUseController } from "../hooks/useComputerUseController";
import ComputerUsePanel from "../components/ComputerUsePanel";
import { memo, useId, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useParams, useNavigate, useSearchParams, useLocation, useNavigationType } from "react-router";
import {
  RotateCw,
  CheckSquare,
  Square,
  Slash,
  Wrench,
  ArrowLeft,
  ArrowDown,
  MessageSquare,
  Monitor,
  GitBranch,
  GitFork,
  ChevronUp,
  ChevronDown,
  ArrowUpToLine,
  ArrowDownToLine,
  MoreHorizontal,
  Shield,
  Activity,
  SlidersHorizontal,
  Workflow,
  Loader2,
  MessageSquareQuote,
  Maximize2,
  X,
} from "lucide-react";
import { useDebouncedCallback } from "../hooks/useDebouncedCallback";
import { useIsMobile } from "../hooks/useIsMobile";
import { useSystemInfo } from "../hooks/useSystemInfo";
import {
  getChat,
  getMessages,
  getPending,
  getActivity,
  releaseActivity,
  respondToChat,
  uploadImages,
  uploadImagesOnly,
  getNewChatInfo,
  markAsRead,
  deleteDraft,
  fetchDraftImages,
  forkChat,
  apiProfileGuard,
  API_PROFILE_CHANGED,
  API_PROFILE_CONTAINED,
  API_PROFILE_CHANGED_EVENT,
  ApiCodedError,
  createAside,
  AsidesUnsupportedError,
  AsideRequestError,
  asideDroppedAttachmentsMessage,
  uploadDraftImages,
  holdMessage,
  takeHeldMessage,
  deleteHeldMessage,
  resumeHeldMessages,
  HeldRequestError,
  continueChatFrom,
  rerunChatFrom,
  RerunError,
  getChatTree,
  handshakeHeaders,
  stopChat,
  type ChatActivityResponse,
  type ChatTreeResponse,
  type Chat as ChatType,
  type ForkProvider,
  type ParsedMessage,
  type NewChatInfo,
  type DefaultPermissions,
  type QueueItemImage,
  type BranchConfig,
  type Keyword,
  type VoiceScope,
} from "../api";
import type { HeldMessage } from "shared/types/index.js";
import HeldMessageList, { heldProfileBlock } from "../components/HeldMessageList";
import { readChatRouteState, type ChatRouteState } from "../types/chatRouteState";
import { assignForkMarkers, forksByTimestamp } from "../utils/forkMarkers";
import { buildQuotedPrompt, quoteFromAsideReply, type MessageQuote } from "../utils/messageQuotes";
import { collapseLeadingSlashes } from "../utils/leadingSlashes";
import { addQuote, clearQuotes, getQuotes, removeQuote, restoreQuotes, useQuoteTray } from "../hooks/useQuoteTray";
import { asidesOf } from "../utils/asideHighlights";
import { asideAtPoint, useAsideHighlights } from "../hooks/useAsideHighlights";
import { AsideContext, type AsideActions } from "../contexts/AsideContext";
import { ASIDE_PARAM, useChatViewKey } from "../hooks/useChatViewKey";
import AsidePanel from "../components/AsidePanel";
import ErrorBoundary from "../components/ErrorBoundary";
import AsideListButton from "../components/AsideListButton";
import RenderListButton from "../components/RenderListButton";
import GalleryHeaderButton from "../components/GalleryHeaderButton";
import { collectChatRenders } from "../utils/chatRenders";
import { hasMarkerSlot } from "../utils/forkMarkers";
import MessageQuoteSelection from "../components/MessageQuoteSelection";
import QuoteTray from "../components/QuoteTray";
import AskAsideControls, { type AskAsideOptions, type AskAsideResult } from "../components/AskAsideControls";
import type { ComposerSnapshot, SendVariant, SendVariants } from "../components/PromptInput";
import { providerKindOf, useChatMeta, withApiProfileId } from "../hooks/useChatMeta";
import { isRetiredProviderId } from "../utils/retiredProviders";
import { useStopController } from "../hooks/useStopController";
import { ContinueButton, ContinuedDivider } from "../components/ContinueAfterInterrupt";
import { useRestartContinue } from "../hooks/useRestartContinue";
import { MAY_STILL_BE_RUNNING_TEXT, PREVIOUS_RUN_ALIVE_TEXT, PREVIOUS_RUN_STUCK_TEXT } from "../utils/interruptedRuns";
import {
  CONTINUE_PROMPT,
  INTERRUPTED_MESSAGE,
  INTERRUPTED_NOTICE,
  endsWithRestartCutoff,
  endsWithUserStop,
  isContinuePrompt,
  isRestartContinueMessage,
  summarizeRestartBriefing,
} from "../utils/continueAfterInterrupt";
import { flashMessage, registerMessageRevealer, useMessageNavigation } from "../hooks/useMessageNavigation";
import { useActionGroupExpansion, useAgentActionsDisplay } from "../hooks/useActionGroupExpansion";
import { useStableStarred, useStarredMessages, useStarredNavigation } from "../hooks/useStarredMessages";
import { resolveStarred, starKeysByIndex } from "../utils/starredMessages";
import StarredMessageNavigator from "../components/StarredMessageNavigator";
import { useChatCommands } from "../hooks/useChatCommands";
import ThinkingIndicator from "../components/ThinkingIndicator";
import RunningDot, { activeSessionLabel } from "../components/RunningDot";
import { visuallyHidden } from "../utils/visuallyHidden";
import { useIsSessionActive, useMetadataVersion } from "../contexts/SessionContext";
import { newChatTrackingId } from "../utils/ids";
import {
  endsWithInterruptMarker,
  nextInFlightKey,
  settleInFlight,
  userEntryCount,
  toInFlightHandoff,
  toInFlightList,
  visibleInFlight,
  type InFlightMessage,
} from "../utils/inFlightMessages";
import { isStreamErrorPersisted } from "../utils/providerErrors";
import MessageBubble, { TEAM_COLORS } from "../components/MessageBubble";
import InFlightBubbles from "../components/InFlightBubbles";
import ProviderBadge from "../components/ProviderBadge";
import ApiProfileChip from "../components/ApiProfileChip";
import ApiProfilePicker from "../components/ApiProfilePicker";
import { API_PROFILES_FAILED_REASON, useApiProfilesState } from "../hooks/useApiProfiles";
import { apiProfileProviderOf, chooseApiProfile, confirmLeavingContained, leavesContainedProfile } from "../utils/apiProfileChoice";
import { activeProfileRoutes, settledApiProfile } from "../utils/modelPickerSource";

const FORK_PROVIDER_LABELS: Record<ForkProvider, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "pi" };
import ToolCallBubble from "../components/ToolCallBubble";
import ActionGroupRow from "../components/ActionGroupRow";
import { ChatGalleryProvider } from "../components/gallery/ChatGallery";
import SandboxDeliveries from "../components/SandboxDeliveries";
import { ServeChatContext } from "../contexts/ServeChatContext";
import PromptInput, { parseLeadingCommand, type ComposerValueUpdate } from "../components/PromptInput";
import ReadAloudPlayer from "../components/ReadAloudPlayer";
import { ReadAloudChat, ReadAloudScope } from "../hooks/useReadAloud";
import { releaseScope } from "../utils/readAloudPlayer";
import FeedbackPanel, { type PendingAction } from "../components/FeedbackPanel";
import ConfirmModal from "../components/ConfirmModal";
import ActivityDock from "../components/ActivityDock";
import DraftModal from "../components/DraftModal";
import SlashCommandsModal from "../components/SlashCommandsModal";
import NewChatLaunchpad, { launchpadMode } from "../components/NewChatLaunchpad";
import SessionInfoNav from "../components/SessionInfoNav";
import { useResolvedFavorites } from "../hooks/useResolvedFavorites";
import ChatPermissionsModal from "../components/ChatPermissionsModal";
import ForkHandoffModal from "../components/ForkHandoffModal";
import CompressChatModal from "../components/CompressChatModal";
import type { ChatRewriteAction } from "../utils/chatRewrite";
import BranchSelector from "../components/BranchSelector";
import ChatGitView from "../components/git/ChatGitView";
import WorktreeCreationIndicator from "../components/WorktreeCreationIndicator";
import ChatDebugPanel from "../components/ChatDebugPanel";
import JobRunPanel from "../components/JobRunPanel";
import {
  addRecentDirectory,
  getMaxTurns,
  getDefaultPermissions as getLocalDefaultPermissions,
  NEW_CHAT_DRAFT_KEY,
  saveComposerDraft,
  getAsideReadOnly,
  getComposerDraft,
  getDefaultApiProfiles,
  type AgentProviderKind,
  type EffortLevel,
} from "../utils/localStorage";
import ProviderConfigPicker from "../components/ProviderConfigPicker";
import { groupToolMessages, type DisplayItem } from "../utils/toolGrouping";
import { groupAgentActions, groupKeysByIndex, liveGroupIndex, type ActionGroup } from "../utils/actionGrouping";
import { abandonedTaskMarker, backgroundTailChatId, pendingBackgroundTaskIds } from "../utils/backgroundTasks";
import { sameActivityPayload } from "../utils/activitySnapshot";
import { errorMessage } from "../utils/errorMessage";
import { useSpaces } from "../contexts/SpaceContext";
import { ALL_SPACES, DEFAULT_SPACE_ID } from "shared/types/space.js";
import { isImageAttachmentType } from "shared/types/attachment.js";
import { isRerunPrompt, rerunnableReplies } from "shared/types/rerun.js";
import { withoutRideAlongBlock } from "shared/types/rideAlong.js";
import { VOICE_NOT_CONFIGURED_MESSAGE } from "shared/types/voice.js";
import { READ_ALOUD_NOT_CONFIGURED_MESSAGE } from "shared/types/readAloud.js";
import ModalOverlay from "../components/ModalOverlay";
import { writesBrowserFallback } from "../utils/spaceDefaults";
import { onComputerControlSettled } from "../utils/computerControlEvents";

/**
 * How long an opened draft's images get to come back before the composer stops
 * waiting for them. Send and Save are held meanwhile, so this is the longest
 * that hold can last. 30 s covers the largest image the upload route accepts
 * (10 MB) over a ~3 Mbit/s mobile link, and is still far short of the minutes
 * Chromium will sit on a stalled GET. Whatever is still loading then counts as
 * not restored: the draft keeps it, and a send won't delete the draft.
 */
const DRAFT_RESTORE_TIMEOUT_MS = 30_000;

/**
 * Detect if the messages contain an unresolved ExitPlanMode tool_use
 * (no matching tool_result). This happens when the page is refreshed
 * after the backend session has ended but before the user approved/rejected.
 */
function detectStaleExitPlanMode(messages: ParsedMessage[]): PendingAction | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    // Stop at first user message — unresolved tool_use must be in latest assistant turn
    if (msg.role === "user") break;
    if (msg.type === "tool_use" && msg.toolName === "ExitPlanMode") {
      const hasResult = messages.some((m) => m.type === "tool_result" && m.toolUseId === msg.toolUseId);
      if (!hasResult) {
        return { type: "plan_review", content: msg.content, stale: true };
      }
      break;
    }
  }
  return null;
}

/**
 * The chat page embedded in the aside panel, beside its main chat. What
 * changes (see the audit in plans/highlight-asides.md, PR 3):
 *  - the chat comes from `chatId`, never the route; route state, the
 *    `folder` param and the new-chat path are ignored;
 *  - no page header or mobile action bar — a compact bar with `title`, the
 *    stop button and `actions` (the panel's open-in-full and close);
 *  - it publishes nothing to the module-level compose-screen slot, and its
 *    view key is its own chat id, so the panel opening or closing is no
 *    navigation for either instance;
 *  - a continue-from / compress / rerun that replaces the aside hands the new
 *    chat id to `onReplaced` instead of navigating the page;
 *  - no Ask as aside (no asides of asides), and no aside panel of its own;
 *  - replies offer "Insert into main chat", into `mainChatId`'s quote tray.
 */
export interface EmbeddedChatOptions {
  mainChatId: string;
  /** Offer "Insert into main chat" on replies — once the aside is known to be the main chat's. */
  insertIntoMain: boolean;
  title: ReactNode;
  actions: ReactNode;
  onReplaced: (newChatId: string) => void;
  /** This page started the aside's first turn: read its transcript once the stream attaches (/stream does not replay). */
  refetchOnAttach?: boolean;
}

interface ChatProps {
  onChatListRefresh?: () => void;
  /** With `embedded`: the chat to show, instead of the route's. */
  chatId?: string;
  embedded?: EmbeddedChatOptions;
}

/**
 * The history entry the Chat view is currently showing, plus a token for the
 * instance that published it. Read by the `chat_created` handler in `readSSE`:
 * a send stamps the entry it was fired from in `newChatOriginKeyRef`, and the
 * redirect only fires while the two still agree.
 *
 * Module scope, not a ref, because the question is "is that screen still in
 * front of the user" and a ref can only answer "is my own instance still
 * alive" — a different question the moment the layout swaps under a user who
 * has not moved. `useIsMobile` crossing 768px is exactly that: SplitLayout
 * returns a different root element on each side of the breakpoint, so every
 * phone rotation unmounts and remounts this component at the same entry, and
 * the redirect has to survive it.
 *
 * Not compose-specific: a /chat/:id view publishes here too. That is harmless
 * — its entry can never equal a stamped new-chat origin — and cheaper than a
 * second condition to get wrong.
 *
 * The token defends the one case where clearing on unmount would drop a claim
 * that is still good: two mounted Chats, the second publishing over the first,
 * the first then unmounting. Only the publisher may clear the slot.
 */
let activeChatViewEntry: { key: string; token: object } | null = null;

// How close (in px) to the bottom of the chat the user must scroll before
// auto-scroll re-latches and follows new messages again.
const AUTO_SCROLL_LATCH_PX = 100;

// Past-max scrollTop target for the auto-scroll pin loop; the browser clamps
// it to the actual bottom.
const PIN_SCROLL_MAX = 1e9;

// At most one `/activity` re-read per window per chat from a stream ending or
// failing to connect — see refreshActivityAfterStreamEnd. 60/min worst case,
// against the API limiter's 300/min.
const STREAM_END_REREAD_WINDOW_MS = 1_000;

// Backoff for the auto-connect loop. While the registry says a chat's session
// is active, every `/stream` that ends sends the page straight back to it; a
// stream that fails fast (refused, rejected, closed empty, `message_error`)
// would otherwise spin with no delay, and a `message_error` spin also spends a
// rate-limited `getMessages`. See reconnectBackoffRef.
//
// - First retry 500ms after the failed connect started: long enough to stop a
//   spin cold (2/s instead of hundreds), short enough that one blip, or the
//   ~1s the registry can lag a run that just ended, costs no visible wait.
// - Doubling to a 30s cap: the 7th consecutive failure reaches it, ~30s in. At
//   the cap a stuck chat costs 2 connects and at most 2 `getMessages` a minute
//   (<1% of the API limiter's 300/min), and a daemon restart is re-attached
//   within 30s of coming back.
// - Up to 25% jitter, downward only so the cap is a cap: tabs that lost the
//   same daemon don't come back in lockstep.
const RECONNECT_BACKOFF_BASE_MS = 500;
const RECONNECT_BACKOFF_CAP_MS = 30_000;
const RECONNECT_BACKOFF_JITTER = 0.25;
// A stream that stays open this long without a frame still counts as having
// worked (the server heartbeats every 15s, as comments the reader skips). A
// loop of these is ~6 unmetered connects a minute, nothing to back off from.
const STREAM_HEALTHY_AFTER_MS = 10_000;
// Consecutive `message_error`s, each the first frame on its connect, before the
// page stops reconnecting on its own. That shape is `/stream` refusing — no
// session it can follow (stream.ts: no session id, the provider can't be
// resolved, the log is missing) — not a run failing mid-way, which arrives
// after the run's frames. 4 attempts span ~3.5s, past the registry's 1s poll,
// so a run that just ended is noticed as ended (the safety net) rather than
// given up on.
const STREAM_REFUSALS_BEFORE_GIVING_UP = 4;

/** Why an attachment upload was refused, for the send error: the server's message (a quota, a size) when it gave one. */
function uploadErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return message ? `Attachments not sent: ${message}` : "Attachments could not be uploaded; the message was not sent.";
}

/**
 * A finished upload that did not store every file is a refusal too: sending
 * with only some of the attachments would ask something else.
 */
function assertAllUploaded(result: { success?: boolean; errors?: string[] }): void {
  if (result.success && !result.errors?.length) return;
  throw new Error(result.errors?.length ? result.errors.join("; ") : "the upload failed");
}

/** Delay before reconnect attempt `attempt + 1`, after `attempt` fast failures. */
function reconnectDelayMs(attempt: number): number {
  const ceiling = Math.min(RECONNECT_BACKOFF_CAP_MS, RECONNECT_BACKOFF_BASE_MS * 2 ** (attempt - 1));
  return Math.round(ceiling * (1 - RECONNECT_BACKOFF_JITTER * Math.random()));
}

/**
 * How long a click on highlighted text waits before opening its aside, so a
 * double click (which arrives as a detail-1 click, then a detail-2 one) can
 * cancel it. Around the common double-click interval; there is no API for the
 * user's own setting.
 */
const HIGHLIGHT_CLICK_DELAY_MS = 350;

const NO_HELD_MESSAGES: HeldMessage[] = [];

/** At most one parentage-tree refetch per this long while a chat is open — see the tree effect. */
const TREE_REFRESH_INTERVAL_MS = 10_000;
/** Even right after a quiet spell, wait this long so a burst of ticks costs one request. */
const TREE_REFRESH_MIN_DELAY_MS = 1_000;

/**
 * Whether a prompt is a slash command — which a quote must not be put in front
 * of. Judged against the known commands once they have loaded (an empty list
 * then really is "no commands"); before that, anything shaped like one
 * counts, so a command sent in that window still runs. "Shaped like one" ends
 * at whitespace, so a path such as `/tmp/x` is still prose.
 */
/** Why Ask as aside is unavailable while the composer leads with a slash command. */
const ASIDE_COMMAND_BLOCKED = "A slash command runs in this chat, not as an aside. Remove it to ask as an aside.";
/** Ask as aside with only passages inserted from an aside in the tray: none of them is a point in this chat to fork at. */
const ASIDE_INSERTED_ONLY = "Passages inserted from an aside can't start another aside. Quote this chat's own text to ask one.";

/**
 * One Ask as aside: `readOnly` and `target` as the tray's controls give them,
 * and where the question comes from. From the tray (`source` omitted or
 * "tray") the prompt and attachments are read from the composer's snapshot;
 * from the composer's own send (`source: "composer"`) they are handed over as
 * the composer would send them. Either way `handleAskAside` clears the
 * composer itself — see its contract.
 */
type AskAsideRequest = AskAsideOptions & ({ source?: "tray" } | { source: "composer"; prompt: string; files: File[] });

function leadsWithCommand(prompt: string, commands: string[], loaded: boolean): boolean {
  if (!loaded) return /^\s*\/[\w:-]+(?:\s|$)/.test(prompt);
  return parseLeadingCommand(prompt, commands).command !== null;
}

export default function Chat({ onChatListRefresh, chatId: chatIdOverride, embedded }: ChatProps = {}) {
  const params = useParams<{ id: string }>();
  const id = embedded ? chatIdOverride : params.id;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const isMobile = useIsMobile();
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;
  // For effect deps: whether this is the embedded chat, never the options
  // object itself — a new object would tear the effect down on every render.
  const isEmbedded = !!embedded;
  // The history entry this view belongs to — see useChatViewKey. The embedded
  // chat is its own view for as long as it is mounted (the panel remounts it
  // per aside).
  const navigationType = useNavigationType();
  /** The search the aside panel's own navigation is headed for (see useChatViewKey); cleared once it lands. */
  const panelNavTargetRef = useRef<string | null>(null);
  const routeViewKey = useChatViewKey(location, navigationType, panelNavTargetRef.current);
  const viewKey = embedded ? `embedded:${id}` : routeViewKey;

  // Mode detection: no id means we're on /chat/new (new chat mode)
  const folder = embedded ? "" : searchParams.get("folder") || "";
  const routeState = readChatRouteState(embedded ? undefined : location.state);
  const defaultPermissions = routeState.defaultPermissions;
  const agentSystemPrompt = routeState.systemPrompt;
  const agentAlias = routeState.agentAlias;
  // Provider kind for NEW chats, set by NewChatPanel. Existing chats route
  // by chat metadata server-side; this value is only honored on creation.
  const newChatProvider = routeState.provider;
  // Reasoning effort for NEW chats, set by NewChatPanel. Like the provider,
  // only honored on creation and persisted into chat metadata; the
  // existing-chat path recovers it from metadata server-side.
  const newChatEffort = routeState.effort;
  // Model for NEW chats, set by NewChatPanel — the harness's own model id. Like
  // the provider/effort, only honored on creation and persisted into metadata.
  const newChatModel = routeState.model;
  // API profile for NEW chats, set by NewChatPanel. Persisted by the server.
  const newChatApiProfile = routeState.apiProfile;
  // Explicit-completion requirement for NEW chats, set by NewChatPanel. Only
  // honored on creation — persisted into chat metadata, so follow-up messages
  // inherit it server-side without re-threading.
  const newChatRequireCompletion = routeState.requireExplicitCompletion;
  // Who besides the human may answer a permission ask, for NEW chats. Only
  // honored on creation; the chat's permissions modal edits it afterwards.
  const newChatModelReview = routeState.modelReview;
  const newChatParentAnswers = routeState.parentAnswers;
  const newChatQuestionRouting = routeState.questionRouting;
  // Parentage-tree linkage for new chats spawned from an existing chat or
  // card. Forwarded to the new-chat request so
  // the backend stamps parentChatId/rootChatId.
  const newChatParentId = routeState.parentChatId;
  // The space a new chat goes into: the panel's pick, else this tab's active
  // space ("all" picks none, and the server's folder rules decide).
  const { enabled: spacesEnabled, activeSpaceId, spaces } = useSpaces();
  const liveSpaceCount = spaces.length;
  const newChatSpaceId = routeState.spaceId ?? (spacesEnabled && activeSpaceId && activeSpaceId !== ALL_SPACES ? activeSpaceId : undefined);

  // When navigating from /chat/new → /chat/:id, the in-flight messages are
  // passed via router state so they survive the component remount.
  // Read once and store in a ref so they're consumed exactly once per mount and
  // don't become stale if the effect re-runs on id changes. A history entry
  // written before this was a list still holds a bare string.
  const transitionInFlightMessagesRef = useRef(toInFlightList(routeState.inFlightMessage));
  const transitionInFlightMessages = transitionInFlightMessagesRef.current;

  // Draft loaded from staging in chat list
  const routerDraftRef = useRef(routeState.draft);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(routerDraftRef.current?.id ?? null);
  /**
   * The opened draft's images on their way back into the composer. `restored`
   * maps each File handed to the composer to the stored image it came from, so
   * a re-save can keep those by id; `unrestored` are the ones that failed to
   * load, which a re-save carries forward rather than drops. `null` when the
   * open draft (if any) has no images.
   */
  const [draftRestore, setDraftRestore] = useState<{ settled: boolean; restored: Map<File, QueueItemImage>; unrestored: QueueItemImage[] } | null>(null);
  /**
   * The opened draft, for as long as it belongs to what's on screen. Chat is
   * not remounted on navigation, so without this a draft opened here — its id,
   * its pending restore, and the hold that restore puts on Send — follows the
   * user into the next chat. `key` is the history entry the draft belongs to:
   * `undefined` until the prefill's own state-stripping replace lands (which
   * rotates `location.key` without the user going anywhere), and from then on
   * any other key means they left. `abort` cancels the image restore.
   */
  const openDraftRef = useRef<{ key: string | undefined; abort: () => void } | null>(null);
  /**
   * Bumped whenever a draft restore is superseded. A restore applies its
   * result only if the generation it started under is still current, so an
   * image that loads after the user has left can never land in another
   * chat's composer — aborting alone can't promise that, since a response can
   * already be past the point where the signal is checked.
   */
  const draftRestoreGenerationRef = useRef(0);

  const [chat, setChat] = useState<ChatType | null>(null);
  // The chat's metadata, parsed once per change. Everything below that reads
  // the provider, model, effort, permissions or native-child state derives
  // from this.
  const chatMeta = useChatMeta(chat?.metadata);
  const [info, setInfo] = useState<NewChatInfo | null>(null);
  const [messages, setMessagesState] = useState<ParsedMessage[]>([]);
  // The chat the transcript on screen was loaded for. Switching chats does not
  // clear `messages` (the component is not keyed by id), so for a moment the
  // previous chat's transcript sits under the new id — and anything that acts
  // on the transcript (the Continue button) must not act on it there. Every
  // write is made under the page's `currentIdRef` staleness guard, so that is
  // whose transcript it is.
  // Track the current chat ID for staleness detection in closures.
  const currentIdRef = useRef<string | undefined>(id);
  const [messagesFor, setMessagesFor] = useState<string | undefined>(undefined);
  // The transcript and whose it is, for handlers that need them at call time
  // without re-creating on every message (handleSend's in-flight baseline).
  const messagesRef = useRef({ messages, for: messagesFor });
  useEffect(() => {
    messagesRef.current = { messages, for: messagesFor };
  }, [messages, messagesFor]);
  const setMessages = useCallback<Dispatch<SetStateAction<ParsedMessage[]>>>((value) => {
    setMessagesFor(currentIdRef.current);
    setMessagesState(value);
  }, []);
  const [streaming, setStreaming] = useState(transitionInFlightMessages.length > 0);
  const [responseError, setResponseError] = useState("");
  const [controlNotice, setControlNotice] = useState("");
  const {
    pendingAction,
    pendingKey,
    responding,
    approveLocked,
    setPendingAction,
    capturePending,
    isCurrentPending,
    isUnchangedPending,
    beginResponse,
    finishResponse,
  } = usePendingFeedback(id ?? `new:${viewKey}`);
  const pendingActionRef = useRef(pendingAction);
  useLayoutEffect(() => {
    pendingActionRef.current = pendingAction;
  }, [pendingAction]);
  // What this chat is blocked on right now — a wait countdown, a delegated
  // session, an open condition watch. Fetched rather than streamed: the
  // countdown is derived from `expiresAt` client-side, so the dock only needs
  // to learn when something starts or ends. See the route handler for why.
  const [activity, setActivity] = useState<ChatActivityResponse>({ activities: [], conditionWatch: null, awaitingChildren: 0 });
  /**
   * The messages held until this chat's turn ends ("Enqueue Send"), as the
   * daemon last listed them, and for which chat. Kept apart from `activity`
   * so a failed `/activity` read, which blanks the dock, leaves them shown.
   */
  const [heldState, setHeldState] = useState<{ chatId: string; items: HeldMessage[] } | null>(null);
  const storeHeld = useCallback((chatId: string, items: HeldMessage[]) => {
    setHeldState((prev) => (prev?.chatId === chatId && JSON.stringify(prev.items) === JSON.stringify(items) ? prev : { chatId, items }));
  }, []);
  const heldMessages = heldState && heldState.chatId === id ? heldState.items : NO_HELD_MESSAGES;
  const globalSessionActive = useIsSessionActive(id);
  const [networkError, setNetworkError] = useState<string | null>(null);
  /** Why a send's attachments were refused (a quota, too many uploads at once) — shown above the composer. */
  const [uploadError, setUploadError] = useState<{ chatId: string; message: string } | null>(null);
  const [showDraftModal, setShowDraftModal] = useState(false);
  const [draftMessage, setDraftMessage] = useState("");
  // Optimistically-rendered user messages, oldest first. A list rather than a
  // single slot: sending again while a run is going is supported (it
  // supersedes the running turn), and each message must stay on screen until
  // the refetched transcript accounts for it.
  const [inFlightMessages, setInFlightMessages] = useState<InFlightMessage[]>(transitionInFlightMessages);
  // Which MCP tool set this chat runs with: an agent's, or the ordinary one.
  // A new chat knows from the route; an existing one only once its own record
  // has loaded (null until then — see useChatCommands), or failed to load, which
  // falls back to the ordinary set. "Loaded" is tracked by the route id the
  // record was fetched for, not by `chat.id`: the backend resolves
  // `/chat/<sessionId>` too, and that record's `id` is not the route's. A
  // matching `chat.id` still counts, and outranks a failed load: that is a later
  // refetch (tab shown again, reconnect) succeeding where the first load didn't.
  const [chatLoadedFor, setChatLoadedFor] = useState<string | null>(null);
  const [chatLoadFailedFor, setChatLoadFailedFor] = useState<string | null>(null);
  const chatIsForRoute = !!chat && (chatLoadedFor === id || chat.id === id);
  const agentChat = !id ? !!agentAlias : chatIsForRoute ? !!chatMeta.agentAlias : chatLoadFailedFor === id ? false : null;
  const {
    slashCommands,
    setSlashCommands,
    plugins,
    setPlugins,
    activePluginIds,
    setActivePluginIds,
    appPluginsData,
    setAppPluginsData,
    loadSlashCommands,
    allSlashCommands,
    pluginCommandDescriptions,
    keywords,
    handleKeywordCreated,
    mcpTools,
    mcpToolsLoading,
  } = useChatCommands(id, agentChat);
  const [showSlashCommandsModal, setShowSlashCommandsModal] = useState(false);
  /**
   * The chat whose command list has arrived — the list state outlives a
   * switch of chat, so a bare "is it empty" cannot tell loaded-and-empty from
   * not-loaded-yet. Set where the list is installed (the getChat effect).
   */
  const [commandsLoadedFor, setCommandsLoadedFor] = useState<string | null>(null);
  const [slashCommandsModalTab, setSlashCommandsModalTab] = useState<"commands" | "tools" | "keywords">("commands");
  // Owned here rather than inside the launchpad because SessionInfoNav has to
  // know which shape the launchpad took: with nothing starred the launchpad
  // falls back to the commands grid, and the nav's Commands pill would then be
  // a second surface for the same list on the same screen. Gated on `!id` —
  // every other chat renders neither component, and should pay for neither
  // fetch.
  const resolvedFavorites = useResolvedFavorites(!id);
  const [promptInputSetValue, setPromptInputSetValue] = useState<((value: ComposerValueUpdate) => void) | null>(null);
  const [promptInputInsertAtCaret, setPromptInputInsertAtCaret] = useState<((text: string) => void) | null>(null);
  const [promptInputAddImages, setPromptInputAddImages] = useState<((files: File[]) => void) | null>(null);
  const [promptInputRemoveImages, setPromptInputRemoveImages] = useState<((files: File[]) => void) | null>(null);
  // `autoScroll` state drives rendering (the jump-to-bottom button, mounting
  // the pin loop). The two refs are the pin loop's and scroll listener's view
  // of the same latch, updated synchronously: a wheel-up on a long chat can
  // take React tens of ms to commit, and a pin loop reading state would drag
  // the view back to the bottom in the meantime — and that pin's scroll event
  // would then re-latch. Always change them through latchNow / latchFollow /
  // unlatch below so state and refs cannot disagree.
  const [autoScroll, setAutoScroll] = useState(true);
  const autoScrollRef = useRef(true);
  // While latched: null = pin to the bottom every frame; a number = the
  // distance above the bottom to keep, moving the view only when the content
  // height changes. Set when the latch came from the user scrolling down into
  // the bottom zone — they are reading, so the view must not move on its own,
  // and when content does arrive it must scroll by exactly that much rather
  // than snap to the bottom. Reaching the bottom converts to a pin.
  const followOffsetRef = useRef<number | null>(null);
  const latchNow = useCallback(() => {
    autoScrollRef.current = true;
    followOffsetRef.current = null;
    setAutoScroll(true);
  }, []);
  const latchFollow = useCallback((distanceFromBottom: number) => {
    autoScrollRef.current = true;
    followOffsetRef.current = distanceFromBottom <= 1 ? null : distanceFromBottom;
    setAutoScroll(true);
  }, []);
  const unlatch = useCallback(() => {
    autoScrollRef.current = false;
    followOffsetRef.current = null;
    setAutoScroll(false);
  }, []);
  const [compacting, setCompacting] = useState(false);
  // Cumulative USD spend in the most recently completed run, when the adapter
  // reports one. Reset every time we land on a new chat so cross-chat values
  // don't leak.
  const [_lastRunCostUsd, setLastRunCostUsd] = useState<number | null>(null);
  // `null` is the branch box reporting that its typed name is one git would
  // refuse. It is not "no branch config" — that is `{}` — it is "there is no
  // config to send", which is why the composer blocks on it below rather than
  // quietly posting without one.
  const [branchConfig, setBranchConfig] = useState<BranchConfig | null>({});
  // Card association is no longer a composer choice: the server gives every
  // top-level chat a card on its own (backend/src/routes/stream.ts). The one
  // thing the client still decides is JOINING an existing card, and that comes
  // from router state (`newChatCardId`), not from any UI here.
  const [branchChangeConfirm, setBranchChangeConfirm] = useState<{
    isOpen: boolean;
    prompt: string;
    images?: File[];
    message: string;
    /** The refused send's `onRefused`: Cancel hands back what it took, and the retry carries it on. */
    onRefused?: () => void;
    /** The refused send's `notFromComposer`, carried on to the retry so it can't retire an opened Staging draft it isn't. */
    notFromComposer?: boolean;
  }>({ isOpen: false, prompt: "", message: "" });
  const forceBranchChangeRef = useRef(false);
  const [branchDriftConfirm, setBranchDriftConfirm] = useState<{
    isOpen: boolean;
    prompt: string;
    images?: File[];
    message: string;
    /** The refused send's `onRefused`: Cancel hands back what it took, and the retry carries it on. */
    onRefused?: () => void;
    /** The refused send's `notFromComposer`, carried on to the retry so it can't retire an opened Staging draft it isn't. */
    notFromComposer?: boolean;
  }>({ isOpen: false, prompt: "", message: "" });
  const acknowledgeBranchDriftRef = useRef(false);
  const [viewMode, setViewMode] = useState<"chat" | "diff" | "debug" | "job" | "computer">("chat");
  const [showMobileActions, setShowMobileActions] = useState(false);
  const [showPermissionsModal, setShowPermissionsModal] = useState(false);
  const [chatPermissions, setChatPermissions] = useState<DefaultPermissions | null>(null);
  // Saved from the permissions modal; overrides the (possibly stale) chat record until navigation.
  const [chatReview, setChatReview] = useState<PermissionReviewSettings | null>(null);
  // Same, for who answers this chat's questions (absent = the chat record's, "user" when unset).
  const [chatQuestionRouting, setChatQuestionRouting] = useState<QuestionRouting | null>(null);
  // The override only bridges the gap until the chat record catches up: once
  // the stored value changes (this save landing, or another tab's), the record
  // wins again, so the modal never shows a choice that is no longer stored.
  const [questionRoutingSeen, setQuestionRoutingSeen] = useState(chatMeta.questionRouting);
  if (questionRoutingSeen !== chatMeta.questionRouting) {
    setQuestionRoutingSeen(chatMeta.questionRouting);
    setChatQuestionRouting(null);
  }
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const hasReceivedFirstResponseRef = useRef<boolean>(false);
  /**
   * Re-read `/pending` and show what the daemon is waiting on now. For the
   * moments a card goes without this tab answering it — taken down by
   * `controlRequestResult`/`promptResolved`, withdrawn by a Computer-view Stop or
   * Revoke, or refused at /respond because it was already resolved — and after
   * an answer, because open computer-control requests queue behind the one on
   * screen and are not pushed while it is. Snapshot-guarded: a prompt that
   * arrived over SSE meanwhile wins. `exceptRequestId` is never re-shown (the
   * daemon dropped it before saying so). `clearIfNone` lets an empty answer
   * clear the card; otherwise an empty answer changes nothing.
   */
  const rereadPending = useCallback(
    (chatId: string, opts: { exceptRequestId?: string; clearIfNone?: boolean } = {}) => {
      const snapshot = capturePending();
      void Promise.resolve()
        .then(() => getPending(chatId))
        .then((next) => {
          if (currentIdRef.current !== chatId || !isUnchangedPending(snapshot)) return;
          if (next && next.requestId !== opts.exceptRequestId) setPendingAction(next);
          else if (opts.clearIfNone) setPendingAction(null);
        })
        .catch(() => {});
    },
    [capturePending, isUnchangedPending, setPendingAction],
  );
  const rereadPendingRef = useRef(rereadPending);
  useLayoutEffect(() => {
    rereadPendingRef.current = rereadPending;
  }, [rereadPending]);
  /**
   * A run ended (`message_complete`, including a Stop's `aborted`, or
   * `message_error`): a prompt the agent was suspended on died with it — the
   * daemon drops it on teardown — so take it down here rather than leave an
   * Allow/Deny that answers nothing. Kept: a non-blocking computer-control
   * approval, which outlives runs, and a plan review rebuilt from the
   * transcript (`stale`), which never belonged to a run. Then re-read
   * `/pending`: it restores whatever the daemon still holds (an open approval,
   * or a newer run's prompt this frame raced), and clears a non-blocking card
   * the stop withdrew.
   */
  const clearRunEndedPrompt = useCallback(
    (chatId: string | undefined) => {
      let shown: PendingAction | null = null;
      setPendingAction((value) => {
        shown = value;
        return value && !value.nonBlocking && !value.stale ? null : value;
      });
      const was = shown as PendingAction | null;
      if (chatId && was && !was.stale) rereadPending(chatId, { clearIfNone: !!was.nonBlocking });
    },
    [setPendingAction, rereadPending],
  );
  const clearRunEndedPromptRef = useRef(clearRunEndedPrompt);
  useLayoutEffect(() => {
    clearRunEndedPromptRef.current = clearRunEndedPrompt;
  }, [clearRunEndedPrompt]);
  /**
   * Apply a refetched `/pending` (tab shown again, remount / dropped stream,
   * Reconnect). What the daemon holds wins. When it holds nothing, a prompt
   * that came from the daemon (it has a `requestId`) is stale — the run was
   * stopped or ended while this tab wasn't listening — and goes; with
   * `messages`, an unresolved ExitPlanMode is rebuilt from the transcript
   * instead. Callers check `isUnchangedPending` first.
   */
  const applyPendingSnapshot = useCallback(
    (pending: PendingAction | null, messages?: ParsedMessage[]) => {
      if (pending) {
        setPendingAction(pending);
        // An open computer-control approval waits with nothing running.
        if (!pending.nonBlocking) setStreaming(true);
        return;
      }
      // Detect stale ExitPlanMode: if the last assistant turn has an unresolved
      // ExitPlanMode tool_use, reconstruct the plan review panel from message
      // history. Don't set streaming — no active backend session.
      const stalePlan = messages ? detectStaleExitPlanMode(messages) : null;
      if (stalePlan) setPendingAction(stalePlan);
      else setPendingAction((value) => (value?.requestId ? null : value));
    },
    [setPendingAction],
  );
  /** A chat whose run another request started (an aside): read its transcript once when the stream attaches. */
  const refetchOnAttachRef = useRef<string | null>(embedded?.refetchOnAttach && id ? id : null);
  /** Bumped when a stream-driven refetch applies, so an older one-off read (on attach) knows to stand down. */
  const messagesAppliedSeqRef = useRef(0);
  // refreshActivity's request order: issued, and the newest one applied.
  const activityRequestSeqRef = useRef(0);
  const activityAppliedSeqRef = useRef(0);
  /** `/activity` reads issued and not yet answered — see supersedeActivityReads. */
  const activityInFlightRef = useRef(0);
  const streamEndReadRef = useRef<{ chatId: string | null; at: number; timer: ReturnType<typeof setTimeout> | null }>({ chatId: null, at: 0, timer: null });

  /**
   * Re-read what the chat is blocked on. Best-effort: a failure here must
   * never break the transcript, so it falls back to "nothing in flight"
   * rather than surfacing an error the user can do nothing about.
   *
   * Stores through an equality check because this is polled on a timer while a
   * run is live: every response is a freshly-parsed object, so an
   * unconditional `setActivity` would make every tick a new reference and
   * re-render the page on a schedule rather than on a change. Returning the
   * previous value from the updater is what makes React bail out — and doing
   * it in the updater rather than against a captured `activity` is what keeps
   * this callback dependency-free, so the interval that calls it is not torn
   * down and rebuilt on every render.
   */
  const refreshActivity = useCallback(
    (chatId: string) => {
      // Requests overlap (a slow poll tick and an end-of-run re-read), and a
      // late answer to an older one would put back a row the newer one took down.
      const seq = ++activityRequestSeqRef.current;
      const store = (next: ChatActivityResponse, ok: boolean) => {
        if (currentIdRef.current !== chatId || seq < activityAppliedSeqRef.current) return;
        activityAppliedSeqRef.current = seq;
        setActivity((prev) => (sameActivityPayload(prev, next) ? prev : next));
        // The held list is the daemon's record of messages the user wrote: a
        // failed read keeps the last one rather than making them vanish. A
        // daemon without held messages answers with no field — none held.
        if (ok) storeHeld(chatId, next.heldMessages ?? []);
      };
      activityInFlightRef.current++;
      getActivity(chatId)
        .then((next) => store(next, true))
        .catch(() => store({ activities: [], conditionWatch: null, awaitingChildren: 0 }, false))
        .finally(() => activityInFlightRef.current--);
    },
    [storeHeld],
  );

  /**
   * Mark every `/activity` read already out as stale: `store` drops a read
   * whose sequence is below the applied one, so the applied one moves past
   * the newest issued — the newest in-flight read included. For a held-list
   * change a request just made, which a late read would otherwise undo.
   *
   * A dropped read also carried the dock's rows, and with no run going (the
   * end-of-run re-read is the one dropped) no other read may follow it. So
   * when one was dropped, a fresh read goes out: issued after the change, it
   * is applied, and the daemon already reflects the change.
   */
  const supersedeActivityReads = useCallback(
    (chatId: string) => {
      activityAppliedSeqRef.current = ++activityRequestSeqRef.current;
      if (activityInFlightRef.current > 0) refreshActivity(chatId);
    },
    [refreshActivity],
  );

  /**
   * A list of held messages a request just returned (a hold, a removal, a
   * resume): newer than any `/activity` read already out, so those are
   * dropped rather than let a late one put back what this took away.
   */
  const applyHeld = useCallback(
    (chatId: string, items: HeldMessage[]) => {
      if (currentIdRef.current !== chatId) return;
      supersedeActivityReads(chatId);
      storeHeld(chatId, items);
    },
    [storeHeld, supersedeActivityReads],
  );

  /**
   * `refreshActivity` for a stream that just ended or failed to connect. These
   * ride the auto-connect loop, which keeps reconnecting (its first retry
   * within 500ms) for as long as the registry still says the session is
   * active, and `/activity` is rate-limited where `/stream` is not. So at
   * most one read per window per chat: the first goes out at once, later ones
   * collapse into a single trailing read, so the last stream end is still
   * always re-read.
   */
  const refreshActivityAfterStreamEnd = useCallback(
    (chatId: string) => {
      const gate = streamEndReadRef.current;
      if (gate.chatId !== chatId) {
        if (gate.timer) clearTimeout(gate.timer);
        streamEndReadRef.current = { chatId, at: 0, timer: null };
      }
      const current = streamEndReadRef.current;
      if (current.timer) return;
      const wait = current.at + STREAM_END_REREAD_WINDOW_MS - Date.now();
      const read = () => {
        current.timer = null;
        current.at = Date.now();
        refreshActivity(chatId);
      };
      if (wait <= 0) read();
      else current.timer = setTimeout(read, wait);
    },
    [refreshActivity],
  );
  // A trailing read queued for the chat being left would only spend a
  // rate-limited request on an answer refreshActivity then drops.
  useEffect(
    () => () => {
      const gate = streamEndReadRef.current;
      if (gate.timer) clearTimeout(gate.timer);
      gate.timer = null;
    },
    [id],
  );

  const handleReleaseActivity = useCallback(
    async (activityId: string) => {
      if (!id) return;
      try {
        await releaseActivity(id, activityId);
      } catch {
        // A 404 means the wait already elapsed on its own — the refresh below
        // reconciles either way, so there is nothing to tell the user.
      }
      refreshActivity(id);
    },
    [id, refreshActivity],
  );

  // Typed as handleSend itself, options included: a narrower type here once
  // hid this ref's canned send from a search for sends that aren't the
  // composer's.
  const handleSendRef = useRef<(prompt: string, images?: File[], options?: { notFromComposer?: boolean; onRefused?: () => void }) => void>(() => {});
  const planApprovedRef = useRef(false);
  const tempChatIdRef = useRef<string | null>(null);
  const streamingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightMessagesRef = useRef<InFlightMessage[]>(inFlightMessages);
  inFlightMessagesRef.current = inFlightMessages;
  /**
   * Drop every optimistic bubble and release its image previews. For resets
   * where nothing pending is worth keeping — switching chats, unmount, and the
   * error paths where the send never landed. Reads the current list through a
   * ref to keep a stable identity for the SSE callbacks.
   */
  const clearInFlightMessages = useCallback(() => {
    for (const m of inFlightMessagesRef.current) m.imageUrls.forEach((url) => URL.revokeObjectURL(url));
    setInFlightMessages([]);
  }, []);

  /**
   * Retire the optimistic bubbles a freshly-fetched transcript now accounts
   * for, keeping the rest.
   *
   * A blanket clear is wrong at the end of a run: one run's terminal event
   * routinely arrives *after* the user has sent the message that superseded
   * it, and dropping everything takes that newer message off screen until its
   * own turn is persisted. Keeping it means a sent message is always visible
   * somewhere — as a bubble until the server can render it from the
   * transcript.
   */
  const settleInFlightMessages = useCallback((fetched: ParsedMessage[]) => {
    setInFlightMessages((prev) => {
      const keep = settleInFlight(prev, fetched);
      if (keep === prev) return prev;
      for (const m of prev) if (!keep.includes(m)) m.imageUrls.forEach((url) => URL.revokeObjectURL(url));
      return keep;
    });
  }, []);
  // Track whether globalSessionActive was ever truthy for the current chat.
  // Used by the safety net to distinguish "session ended" from "session never started".
  const sessionWasActiveRef = useRef(false);
  // Track whether the stream already received message_complete for this session.
  // Prevents the auto-connect effect from creating a reconnection loop when the
  // CLI watcher hasn't yet detected that the session ended (up to 30s delay).
  const streamCompletedRef = useRef(false);
  // startedAt of the session the current/last SSE connection attached to.
  // A follow-up sendMessage stops the running session and registers a new one
  // (fresh startedAt), so the old stream's message_complete (reason: aborted)
  // must only block reconnection for the SAME session — a different startedAt
  // in the registry means the session was replaced and the tab should
  // reconnect to follow the new run.
  const connectedSessionStartedAtRef = useRef<number | undefined>(undefined);
  // Set while a stopped run is still being reported as active. The registry
  // poll lags the stop by up to a second, and reconnecting to a run we just
  // cancelled puts the UI straight back into "responding" — the stop looks
  // like it bounced. Cleared as soon as the registry reports the chat
  // inactive (or the user sends again), so real sessions still auto-connect.
  const suppressReconnectAfterStopRef = useRef(false);
  // The auto-connect loop's backoff, for the chat on screen only: the per-chat
  // reset starts it over on every switch. Each auto-connect is counted as a
  // failure when it starts and forgiven when the stream proves itself (a run
  // frame, or STREAM_HEALTHY_AFTER_MS open) or when the page aborts it, so no
  // ordering between a stream's teardown and the effect re-running can let a
  // failure through undelayed. Only a connect that ends on its own counts.
  //   attempts:  connects since the last stream that worked
  //   nextAt:    earliest Date.now() the effect may connect again
  //   refusals:  of those, how many /stream answered with only a message_error
  //   startedAt: the registry session these attempts were for
  //   gaveUp:    STREAM_REFUSALS_BEFORE_GIVING_UP reached; only the user, a new
  //              session or the session ending moves the page on from here
  //   wake:      timer that re-runs the effect when nextAt arrives
  const reconnectBackoffRef = useRef<{
    attempts: number;
    nextAt: number;
    refusals: number;
    startedAt: number | undefined;
    gaveUp: boolean;
    wake: ReturnType<typeof setTimeout> | null;
  }>({ attempts: 0, nextAt: 0, refusals: 0, startedAt: undefined, gaveUp: false, wake: null });
  // The error the transcript is showing from the last message_error frame, so
  // a refusal that follows can't paper over it. Cleared by any run frame, a
  // send and a chat switch.
  const shownStreamErrorRef = useRef<{ chatId: string; content: string | undefined } | null>(null);
  // Bumped by the backoff's wake timer to re-run the auto-connect effect.
  const [reconnectWake, setReconnectWake] = useState(0);
  // The `/stream` refusal the page gave up on, shown with a Reconnect button.
  const [streamUnavailable, setStreamUnavailable] = useState<string | null>(null);
  /**
   * Forget every failure so far. For a stream that worked, and for whatever
   * starts over: a chat switch, the session ending or being replaced, an
   * explicit Reconnect, a send.
   */
  const resetReconnectBackoff = useCallback(() => {
    const backoff = reconnectBackoffRef.current;
    if (backoff.wake) clearTimeout(backoff.wake);
    reconnectBackoffRef.current = { attempts: 0, nextAt: 0, refusals: 0, startedAt: backoff.startedAt, gaveUp: false, wake: null };
    setStreamUnavailable(null);
  }, []);
  /** Re-run the auto-connect effect once the backoff allows a connect. */
  const scheduleReconnectWake = useCallback(() => {
    const backoff = reconnectBackoffRef.current;
    if (backoff.wake) return;
    backoff.wake = setTimeout(
      () => {
        backoff.wake = null;
        setReconnectWake((n) => n + 1);
      },
      Math.max(0, backoff.nextAt - Date.now()),
    );
  }, []);
  // Debounce timer for coalescing rapid message_update refetches
  const messageRefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset chatPermissions when navigating to a different chat
  useEffect(() => {
    setChatPermissions(null);
    setChatReview(null);
    setChatQuestionRouting(null);
    // Reset per-run cost too. The next message_complete on this chat will
    // repopulate; without the reset, switching chats would show the prior
    // chat's spend until a new run completes.
    setLastRunCostUsd(null);
  }, [id]);

  // Resolve which agent provider runs this chat — drives the header badge.
  // New chats inherit `newChatProvider` from the NewChatPanel; existing chats
  // pull it off their stored metadata. Defaults to "claude-code" (no badge).
  // When this chat is a job-run step session, the run id from metadata —
  // enables the "Job" view-mode tab showing the run's progress.
  const chatJobRunId = id ? chatMeta.jobRunId : undefined;

  const metadataVersion = useMetadataVersion();

  // Every kind a chat can actually be on. `cline` (since retired) and `pi` were
  // missing until Phase 4 of the pi landing, which meant both fell through to `"claude-code"`
  // and their header rendered a "CC" badge — the one place in the UI that names
  // the harness, naming the wrong one.
  const chatProvider: AgentProviderKind = !id ? (newChatProvider ?? "claude-code") : providerKindOf(chatMeta.provider);

  // The raw `metadata.provider`, before `chatProvider` collapses anything it
  // does not recognize to "claude-code". Only the badge wants this: it is the
  // one control that names the harness rather than driving it, so it is the one
  // that must not round a retired harness off to a live one.
  const rawChatProvider = id ? chatMeta.provider : null;
  // The background-output tail reads Claude Code transcripts only; anything
  // else (Codex, a retired harness) would only ever get a 404, so no row.
  const tailChatId = backgroundTailChatId(id, chatMeta.provider);

  // Harnesses this build removed — see RETIRED_PROVIDER_KINDS on the backend.
  // Such a chat still opens (its record and transcript exist), but nothing can
  // resume it: POST /message answers 410. So the model/effort popover is hidden
  // rather than offering Anthropic models for a chat that never ran on one.
  const isRetiredHarness = isRetiredProviderId(rawChatProvider);
  const nativeAgent = chatMeta.nativeAgent;
  // Where "Open parent thread" goes. The parent's *chat* id is what the router
  // takes; the native thread id only happens to equal it for chats whose id is
  // their session id. Explicit Callboard parentage wins, then the parent the
  // daemon inferred from the rollout, then the raw thread id as a last resort.
  const nativeParentChatId = nativeAgent ? chatMeta.parentChatId || nativeAgent.inferredParentChatId || nativeAgent.parentThreadId : undefined;

  // Only a loaded, matching, non-native-child chat gets managed computer controls.
  // Status polls only while it can change: the agent is running, the chat has
  // used computer control, or the Computer view is open.
  const computerChatId = id && chat?.id === id && !nativeAgent ? id : undefined;
  const computerController = useComputerUseController(computerChatId, {
    agentRunning: streaming || !!globalSessionActive,
    viewOpen: viewMode === "computer",
  });

  // The cached default, not `refresh`: every field read off it here only
  // shapes what the composer displays.
  const { info: systemInfo } = useSystemInfo();
  const voiceInputAvailable = systemInfo?.voiceInputAvailable === true;
  const voiceInput = useMemo(
    () => (systemInfo ? { available: voiceInputAvailable, reason: voiceInputAvailable ? undefined : VOICE_NOT_CONFIGURED_MESSAGE } : undefined),
    [systemInfo, voiceInputAvailable],
  );
  // The bubbles' read-aloud speaker. One object for every bubble, keyed on the
  // two booleans rather than the system-info object, so a refetch that changes
  // nothing here does not re-render every memoized bubble.
  const systemInfoLoaded = !!systemInfo;
  const readAloudAvailable = systemInfo?.readAloudAvailable === true;
  const readAloud = useMemo(
    () => (systemInfoLoaded ? { available: readAloudAvailable, reason: readAloudAvailable ? undefined : READ_ALOUD_NOT_CONFIGURED_MESSAGE } : undefined),
    [systemInfoLoaded, readAloudAvailable],
  );
  // This chat view's read-aloud scope: its bubbles start playback under it,
  // and only its docked bar (above the composer) shows that playback — with
  // the aside panel open, the other chat view has its own scope and bar.
  const readAloudScope = useId();
  // Leaving a chat stops what it was reading. Bubbles are keyed by position,
  // so a chat switch can keep the playing bubble mounted under the new chat —
  // its own release would never run, and the bar would read on for a message
  // no longer on screen. Not from /chat/new, whose first send gains an id.
  useEffect(() => {
    if (!id) return;
    return () => releaseScope(readAloudScope);
  }, [id, readAloudScope]);

  // Null for a retired harness, because forking copies the source's session
  // log, and nothing left in the process can read one the removed engine wrote.
  // `POST /api/chats/:id/fork` refuses it by name with a 400; hiding the entry
  // is the same answer given before the user asks. Otherwise every kind is both
  // a valid fork source and a valid target (see `ForkProvider`).
  const forkSourceProvider: ForkProvider | null = isRetiredHarness ? null : chatProvider;

  // The harness whose model/effort controls the composer popover renders. Null
  // for a retired harness, which has no controls worth opening.
  const composerProvider: AgentProviderKind | null = isRetiredHarness ? null : chatProvider;

  // Human-readable harness name for status text ("Claude is thinking...").
  const providerDisplayName = chatProvider === "codex" ? "Codex" : chatProvider === "pi" ? "pi" : "Claude";

  // The chat's parentage tree, which feeds the inline fork-point markers. It
  // is fetched once per chat, never per render or message. A fork needs no
  // refetch: runFork navigates to the new chat, and coming back changes the id
  // again. Stored with the id it was fetched for, so a chat switch never shows
  // the previous chat's tree.
  //
  // It IS refetched on metadata events, because a tree can change under an
  // open chat — a child split off from the sidebar (POST /detach notifies the
  // old parent and root) must take its inline fork marker with it. But the
  // poll reports only a global version, not which chat changed, and it ticks
  // once a second while anything anywhere is busy, so the refetch is
  // THROTTLED rather than debounced: at most one tree request per
  // TREE_REFRESH_INTERVAL_MS. A debounce would either cost a request per tick
  // (short) or never fire while some other chat keeps ticking (long); the
  // throttle bounds the cost and still lands the change.
  /** `seq`: the request's sequence number — the aside panel trusts only a tree asked for after it opened. */
  const [chatTreeState, setChatTreeState] = useState<{ chatId: string; tree: ChatTreeResponse; seq: number } | null>(null);
  /** The latest tree request that failed or came back empty, by sequence number. */
  const [chatTreeFailure, setChatTreeFailure] = useState<{ chatId: string; seq: number } | null>(null);
  /** Bumped per request and on chat switch: only the latest response may land. */
  const treeRequestSeqRef = useRef(0);
  const treeLastFetchAtRef = useRef(0);
  const treeRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const treeSeenVersionRef = useRef(metadataVersion);
  const fetchChatTree = useCallback((chatId: string) => {
    const seq = ++treeRequestSeqRef.current;
    treeLastFetchAtRef.current = Date.now();
    // A failed or empty answer keeps the last good tree on screen (markers),
    // but is recorded: the aside panel must not wait on it forever.
    const failed = () => {
      if (seq === treeRequestSeqRef.current) setChatTreeFailure({ chatId, seq });
    };
    getChatTree(chatId)
      .then((tree) => {
        if (seq !== treeRequestSeqRef.current) return;
        if (tree?.tree) setChatTreeState({ chatId, tree, seq });
        else failed();
      })
      .catch(() => {
        // No stored record / no tree — no fork markers.
        failed();
      });
  }, []);
  // Opening a chat fetches at once; leaving it drops any refresh in flight.
  useEffect(() => {
    if (!id) return;
    fetchChatTree(id);
    // The ref OBJECTS, not their values: cleanup must act on what they hold
    // when it runs (a request issued or a refresh scheduled since).
    const seq = treeRequestSeqRef;
    const timer = treeRefreshTimerRef;
    return () => {
      seq.current++;
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [id, fetchChatTree]);
  // A metadata event schedules one refresh, no sooner than the interval after
  // the last fetch. Events while it is pending are already covered by it, so
  // this effect has no cleanup — a new tick must not reset the clock.
  useEffect(() => {
    if (!id || metadataVersion === treeSeenVersionRef.current) return;
    treeSeenVersionRef.current = metadataVersion;
    if (treeRefreshTimerRef.current) return;
    const wait = Math.max(TREE_REFRESH_MIN_DELAY_MS, treeLastFetchAtRef.current + TREE_REFRESH_INTERVAL_MS - Date.now());
    treeRefreshTimerRef.current = setTimeout(() => {
      treeRefreshTimerRef.current = undefined;
      fetchChatTree(id);
    }, wait);
  }, [id, metadataVersion, fetchChatTree]);
  const chatTree = chatTreeState && chatTreeState.chatId === id ? chatTreeState.tree : null;

  // Held messages change with no stream frame: another tab holds one, the
  // daemon sends one, the user stops the run. Every such write bumps the
  // global `metadataVersion` (`chat_metadata_updated`, `heldMessages: true`),
  // so re-read `/activity` on a bump — but only while this chat can have held
  // messages moving (a run is going, or some are listed), because the
  // version moves for every chat's metadata. Throttled per chat, as a
  // stream end's re-read is.
  const activitySeenVersionRef = useRef(metadataVersion);
  const heldCanChange = streaming || !!globalSessionActive || heldMessages.length > 0;
  useEffect(() => {
    if (!id || metadataVersion === activitySeenVersionRef.current) return;
    activitySeenVersionRef.current = metadataVersion;
    if (heldCanChange) refreshActivityAfterStreamEnd(id);
  }, [id, metadataVersion, heldCanChange, refreshActivityAfterStreamEnd]);

  // This chat's direct forks by fork point; the arrays are what the memoized
  // bubbles receive, so they only change with the tree.
  const forksAt = useMemo(() => forksByTimestamp(chatTree), [chatTree]);

  // Fork the conversation at a message: the backend copies session history
  // up to and including that message into a new chat, which we navigate to.
  // No agent run is started — the user sends the next message from there.
  const forkingRef = useRef(false);
  const runFork = useCallback(
    async (timestamp: string, opts?: { provider?: ForkProvider; model?: string; apiProfile?: string }) => {
      if (!id || forkingRef.current) return;
      // A hand-off from a named profile goes only to a profile the user picked.
      if (opts?.provider && !opts.apiProfile && sourceProfileNameRef.current) {
        window.alert(`This chat runs on the ${sourceProfileNameRef.current} API profile. Choose the profile the hand-off runs on.`);
        return;
      }
      forkingRef.current = true;
      try {
        const newChat = await forkChat(id, timestamp, { ...opts, ...apiProfileGuard(expectedProfileRef.current) });
        onChatListRefresh?.();
        navigate(`/chat/${newChat.id}`);
      } catch (err) {
        console.error("Failed to fork chat:", err);
        if (err instanceof ApiCodedError && (err.code === API_PROFILE_CHANGED || err.code === API_PROFILE_CONTAINED)) {
          // Switched elsewhere (or contained): nothing was forked. Show the chat as it is now.
          refreshChatMetaRef.current(id);
          window.alert(apiProfileRefusalTextRef.current(err));
        } else window.alert(errorMessage(err, "Failed to fork chat"));
      } finally {
        forkingRef.current = false;
      }
    },
    [id, navigate, onChatListRefresh],
  );

  // A harness switch needs a confirmation step: it can't inherit the source
  // chat's model (per-harness ids), so without one every handoff would
  // silently land on the target's global default. A same-harness fork has
  // nothing to ask about and runs straight away.
  const [pendingHandoff, setPendingHandoff] = useState<{ timestamp: string; provider: ForkProvider } | null>(null);
  const handleFork = useCallback(
    (timestamp: string, provider?: ForkProvider) => {
      if (provider) {
        setPendingHandoff({ timestamp, provider });
        return;
      }
      // A same-engine fork keeps the chat's profile; the staged switch would be lost on it.
      if (profileSwitchBlockedRef.current) {
        window.alert(profileSwitchBlockedRef.current);
        return;
      }
      void runFork(timestamp);
    },
    [runFork],
  );

  // The in-place actions (continue from here, compress earlier/later). Each
  // makes a NEW chat that takes this one's place — its row, card and slot in
  // the tree — and keeps this one as its child, then navigates there. Continue
  // asks for a plain confirmation; compress opens a dialog that fetches the
  // summary from this chat's own model and lets the user edit it.
  const [pendingRewrite, setPendingRewrite] = useState<{ timestamp: string; action: ChatRewriteAction } | null>(null);
  // Continue and compress make a chat on this one's profile (compress also sends its history to the model): not while a switch is staged.
  const handleRewrite = useCallback((timestamp: string, action: ChatRewriteAction) => {
    if (profileSwitchBlockedRef.current) {
      window.alert(profileSwitchBlockedRef.current);
      return;
    }
    setPendingRewrite({ timestamp, action });
  }, []);
  const finishRewrite = useCallback(
    (newChatId: string) => {
      setPendingRewrite(null);
      onChatListRefresh?.();
      // In the panel, the replacement takes the aside's place there.
      if (embeddedRef.current) embeddedRef.current.onReplaced(newChatId);
      else navigate(`/chat/${newChatId}`);
    },
    [navigate, onChatListRefresh],
  );
  const runContinueFrom = useCallback(
    async (timestamp: string) => {
      if (!id || forkingRef.current) return;
      forkingRef.current = true;
      try {
        const { chat } = await continueChatFrom(id, timestamp, { expectedParentChatId: chatMeta.treeParentChatId ?? null });
        finishRewrite(chat.id);
      } catch (err) {
        console.error("Failed to continue chat:", err);
        window.alert(errorMessage(err, "Failed to continue chat"));
      } finally {
        forkingRef.current = false;
      }
    },
    [id, finishRewrite, chatMeta.treeParentChatId],
  );

  // Rerun: the same in-place replacement, from just BEFORE the prompt (for an
  // assistant message, the prompt it answers), which the server then sends to
  // the new chat. Confirmed first like continue; the new chat is running when
  // it opens, so it connects to the stream on arrival. Rerunning the opening
  // prompt waits for a fresh session to start — seconds, sometimes more — so a
  // pending overlay holds the page until the server answers.
  const [pendingRerun, setPendingRerun] = useState<{ timestamp: string; role: ParsedMessage["role"] } | null>(null);
  const [rerunInFlight, setRerunInFlight] = useState(false);
  // A rerun sends the prompt again on this chat's profile: not while a switch is staged.
  const handleRerun = useCallback((timestamp: string, role: ParsedMessage["role"]) => {
    if (profileSwitchBlockedRef.current) {
      window.alert(profileSwitchBlockedRef.current);
      return;
    }
    setPendingRerun({ timestamp, role });
  }, []);
  const runRerun = useCallback(
    async (timestamp: string, role: ParsedMessage["role"]) => {
      if (!id || forkingRef.current) return;
      forkingRef.current = true;
      setRerunInFlight(true);
      try {
        const { chat, runError, promptText } = await rerunChatFrom(id, timestamp, role, { expectedParentChatId: chatMeta.treeParentChatId ?? null });
        // The new chat is in place either way. A prompt that could not be sent
        // goes back in its composer, so resending is one click.
        // Never a stale ride-along notice block: only what the human typed.
        if (runError && promptText) saveComposerDraft(chat.id, withoutRideAlongBlock(promptText));
        finishRewrite(chat.id);
        if (runError) window.alert(`The chat was replaced, but the prompt could not be sent: ${runError}`);
      } catch (err) {
        console.error("Failed to rerun:", err);
        window.alert(errorMessage(err, "Failed to rerun"));
        // A rerun of the opening prompt that started its chat before being
        // refused: that chat runs on by itself, so go to it.
        if (err instanceof RerunError && err.chatId) finishRewrite(err.chatId);
      } finally {
        forkingRef.current = false;
        setRerunInFlight(false);
      }
    },
    [id, finishRewrite, chatMeta.treeParentChatId],
  );

  // Current per-chat model (from metadata). Empty string = no override,
  // chat falls back to the global default in Settings → API. An OR
  // slug/alias for openrouter chats, an Anthropic model alias/ID for
  // claude-code chats.
  const currentModel = !id ? (newChatModel ?? "") : (chatMeta.model ?? "");

  // Current per-chat reasoning effort (from metadata). `undefined` = no
  // override; the chat falls back to each model's default. Only meaningful on a
  // reasoning-capable harness.
  const currentEffort: EffortLevel | undefined = !id ? newChatEffort : chatMeta.effort;

  // Pending model/effort selected in the composer toggle that haven't been
  // sent yet. `null` means "no pending change". A non-null value (including
  // "" for model / `undefined` for effort) is attached to the next existing-
  // chat send and persisted to metadata server-side, then cleared on success.
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  // A pending API profile switch (Settings → API profile id), sent with the
  // next message and persisted server-side; `null` = no change.
  const [pendingApiProfile, setPendingApiProfile] = useState<string | null>(null);
  const { listing: profileListing, settled: profilesSettled, status: profilesStatus, retry: retryProfiles } = useApiProfilesState();
  const profileProvider = apiProfileProviderOf(chatProvider);
  // A new chat reached without the New Chat panel (a link, a reload) still
  // names its profile: this browser's last pick for the engine, else the active one.
  const newChatProfileChoice = useMemo(
    () =>
      !id && !newChatApiProfile && profileListing
        ? chooseApiProfile({ listing: profileListing, provider: chatProvider, remembered: getDefaultApiProfiles()[chatProvider] })
        : undefined,
    [id, newChatApiProfile, profileListing, chatProvider],
  );
  // The profile the chat runs on now: its stamp (none = Default), or for a new chat the panel's pick.
  const currentApiProfile = id ? (chatMeta.apiProfileId ?? "default") : (newChatApiProfile ?? newChatProfileChoice?.id ?? "default");
  const profileName = (profileId: string) =>
    profileListing?.profiles[profileProvider]?.find((p) => p.id === profileId)?.name ?? (profileId === "default" ? "Default" : "a deleted profile");
  /**
   * The named profile this chat's content belongs to — the one it is on, or a
   * staged switch to one. Content leaving it for another engine (a hand-off, an
   * aside) then goes only to a profile the user explicitly picks.
   */
  const sourceProfileId = [pendingApiProfile, currentApiProfile].find((p) => p !== null && p !== "default");
  const sourceProfileName = id && profileListing && sourceProfileId ? profileName(sourceProfileId) : undefined;
  const sourceProfileNameRef = useRef<string | undefined>(undefined);
  sourceProfileNameRef.current = sourceProfileName;
  const currentApiProfileDeleted =
    profileListing !== null && currentApiProfile !== "default" && !(profileListing.profiles[profileProvider] ?? []).some((p) => p.id === currentApiProfile);
  /**
   * The invariant: nothing is ever sent on a profile other than the one the UI
   * shows as next. A staged switch rides on a normal send (and on voice and
   * read aloud). The paths that cannot carry one yet — a held message, a
   * same-engine aside, rerun, continue, compress, a same-engine fork — are
   * refused while it is staged, with this reason. (Carrying it needs the
   * daemon to accept `apiProfile` on those routes.)
   */
  const profileSwitchBlockedReason =
    pendingApiProfile !== null
      ? `A switch to the ${profileName(pendingApiProfile)} API profile is staged for your next message. Send a message normally to apply it first, or cancel it in the Model menu.`
      : undefined;
  /**
   * A profile refusal the daemon gave this chat's last send or fork — switched
   * elsewhere (`api_profile_changed`), or contained (`api_profile_contained`)
   * — shown under the composer until the next accepted send.
   */
  const [profileNotice, setProfileNotice] = useState<{ chatId: string; message: string } | null>(null);
  const apiProfileRefusalText = (refusal: { code?: unknown; currentApiProfile?: unknown; error?: unknown; message?: unknown }): string => {
    if (refusal.code === API_PROFILE_CHANGED) {
      const now = typeof refusal.currentApiProfile === "string" ? profileName(refusal.currentApiProfile) : "another API profile";
      return `This chat was switched to the ${now} API profile elsewhere, so nothing was sent. Check the profile before sending again; your message is kept.`;
    }
    if (refusal.code === API_PROFILE_CONTAINED) {
      return "This chat's API profile keeps its content contained, and that target isn't one it allows, so nothing was sent. Allow it in Settings → API (the profile's content policy) to move this chat's content there.";
    }
    const text = typeof refusal.error === "string" ? refusal.error : typeof refusal.message === "string" ? refusal.message : "";
    return text || "The API profile refused this.";
  };
  /**
   * The contained profile a move of this chat's content to `target` would
   * leave, if any: its `contentOrigin` (where the content came from, when #699
   * records one) or the profile it runs on. Containment limits agents, not the
   * user — nothing is hidden for it — but a user's move out of one asks first.
   */
  const containedProfileLeftBy = (target: { provider: string; id: string }): string | null => {
    if (!id) return null;
    const origin = chatMeta.contentOrigin;
    return (
      (origin ? leavesContainedProfile(profileListing, { provider: origin.provider ?? chatProvider, id: origin.id }, target) : null) ??
      leavesContainedProfile(profileListing, { provider: chatProvider, id: currentApiProfile }, target)
    );
  };
  /** {@link containedProfileLeftBy}'s confirm for a move to `target`; `true` when there is nothing to ask or the user agreed. */
  /**
   * `upTo`: the timestamp of the message a fork carries the history up to (a
   * fork "from here", an aside's latest quote), so the count is what actually
   * moves; omitted, the whole chat.
   */
  const confirmLeavingContainedRef = useRef<(target: { provider: string; id: string }, upTo?: string) => boolean>(() => true);
  confirmLeavingContainedRef.current = (target, upTo) => {
    const contained = containedProfileLeftBy(target);
    if (!contained) return true;
    const profile =
      profileListing?.profiles[apiProfileProviderOf(target.provider)]?.find((p) => p.id === target.id)?.name ??
      (target.id === "default" ? "Default" : target.id);
    // Another engine: say which, "Codex · Default" — a bare "Default" is ambiguous.
    const targetName =
      apiProfileProviderOf(target.provider) === profileProvider
        ? profile
        : `${FORK_PROVIDER_LABELS[target.provider as ForkProvider] ?? target.provider} · ${profile}`;
    const count = upTo ? messages.filter((m) => !m.timestamp || m.timestamp <= upTo).length : messages.length;
    return confirmLeavingContained(contained, count, targetName);
  };
  /**
   * The confirm before resending held messages on the chat's current profile
   * (Resend all, or one message's Resend): the stronger wording when any was
   * held on a contained profile the current one isn't (nor one it allows),
   * else a plain one naming where they were held. `true` to go ahead.
   */
  const confirmResendHeldRef = useRef<(items: readonly HeldMessage[]) => boolean>(() => true);
  confirmResendHeldRef.current = (items) => {
    const target = currentApiProfile;
    const targetName = profileName(target);
    const heldOn = [...new Set(items.map((item) => item.apiProfileAtHold).filter((p): p is string => !!p))];
    const contained = heldOn
      .map((from) => leavesContainedProfile(profileListing, { provider: chatProvider, id: from }, { provider: chatProvider, id: target }))
      .find((name): name is string => !!name);
    const n = items.length;
    const what = `${n} held message${n === 1 ? "" : "s"}`;
    return window.confirm(
      contained
        ? `${contained} is a contained profile. Resending ${what} on ${targetName} sends ${n === 1 ? "it" : "them"}, with this chat's history, outside ${contained}. Continue?`
        : `Resend ${what} on the ${targetName} API profile?${heldOn.length > 0 ? ` ${n === 1 ? "It was" : "They were"} held on ${heldOn.map(profileName).join(", ")}.` : ""}`,
    );
  };
  /** What sends to this chat carry as `expectedApiProfile`: the profile shown as current (none for an older daemon). */
  const expectedProfileRef = useRef<string | null>(null);
  expectedProfileRef.current = id && profilesStatus !== "unsupported" ? currentApiProfile : null;
  const apiProfileRefusalTextRef = useRef(apiProfileRefusalText);
  apiProfileRefusalTextRef.current = apiProfileRefusalText;
  /** A chat whose profile was deleted refuses to run until it is switched: say so before a send is lost. */
  const deletedProfileBlockedReason =
    id && currentApiProfileDeleted && pendingApiProfile === null
      ? streaming || globalSessionActive
        ? // The Model item is hidden while a run is going.
          "This chat's API profile was deleted. Wait for the current run to finish (or stop it), then pick a profile in the Model menu (☰ → Model) to send."
        : "This chat's API profile was deleted. Pick a profile in the Model menu (☰ → Model) to send."
      : undefined;
  /**
   * Which chat a recording or a read-aloud request is for. A staged switch is
   * what the UI shows as next, so voice already uses it; a new chat names the
   * engine and profile it will have.
   */
  const voiceScope = useMemo<VoiceScope>(
    () =>
      pendingApiProfile !== null
        ? { provider: chatProvider, apiProfile: pendingApiProfile }
        : id
          ? { chatId: id, ...(profilesStatus !== "unsupported" && { expectedApiProfile: currentApiProfile }) }
          : { provider: chatProvider, ...(profileListing && { apiProfile: currentApiProfile }) },
    [pendingApiProfile, chatProvider, id, profileListing, currentApiProfile, profilesStatus],
  );
  // A staged switch is done once the chat's stored profile is the staged one —
  // our send carried it and the server saved it. Only then: never because a
  // stream ended, which may be another tab's run.
  useEffect(() => {
    if (id && pendingApiProfile !== null && (chatMeta.apiProfileId ?? "default") === pendingApiProfile) setPendingApiProfile(null);
  }, [id, chatMeta.apiProfileId, pendingApiProfile]);
  /**
   * Re-read the chat record (its metadata: the profile, model, effort) without
   * touching the transcript. After a send that carried a profile is accepted,
   * and whenever a run on this chat ends by any path — this tab's stream, a
   * Stop from elsewhere, another tab's run — so "current" is never stale.
   */
  const refreshChatMetaRef = useRef<(chatId: string) => void>(() => {});
  refreshChatMetaRef.current = (chatId: string) => {
    getChat(chatId)
      .then((data) => {
        if (currentIdRef.current === chatId) setChat(data);
      })
      .catch(() => {});
  };
  // Back online after a drop (a laptop waking, a flaky tunnel): the chat may
  // have been switched meanwhile, and no run ending here would tell us.
  useEffect(() => {
    if (!id) return;
    const onOnline = () => refreshChatMetaRef.current(id);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [id]);
  // A held message the daemon held back because the chat's profile changed:
  // show that profile, so "Resend" goes on what the header says.
  const heldBlockedCount = heldMessages.filter((item) => heldProfileBlock(item)).length;
  useEffect(() => {
    if (id && heldBlockedCount > 0) refreshChatMetaRef.current(id);
  }, [id, heldBlockedCount]);
  // A request below the page (voice, read aloud) was refused because the chat
  // was switched elsewhere: show its profile as it is now.
  useEffect(() => {
    if (!id) return;
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<{ chatId?: string }>).detail?.chatId === id) refreshChatMetaRef.current(id);
    };
    window.addEventListener(API_PROFILE_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(API_PROFILE_CHANGED_EVENT, onChanged);
  }, [id]);
  /**
   * Which run is going, as far as this tab can tell: the registry's session
   * (by its start time) when there is one, else this tab's own stream, else
   * none. A change of it — a run starting, ending, or one run replacing
   * another with no idle moment this tab saw (its own stopped run, then
   * another device's) — may follow a switch made elsewhere: another device
   * switches, then its run starts. "Current" is re-read on every change.
   */
  const runIdentity = !id ? "" : globalSessionActive ? `session:${globalSessionActive.startedAt ?? "?"}` : streaming ? "stream" : "";
  const lastRunIdentityRef = useRef<{ id: string | undefined; run: string }>({ id, run: runIdentity });
  useEffect(() => {
    const was = lastRunIdentityRef.current;
    lastRunIdentityRef.current = { id, run: runIdentity };
    if (id && was.id === id && was.run !== runIdentity) refreshChatMetaRef.current(id);
  }, [id, runIdentity]);
  const profileSwitchBlockedRef = useRef<string | undefined>(undefined);
  profileSwitchBlockedRef.current = profileSwitchBlockedReason ?? deletedProfileBlockedReason;
  // Whether the pinned native harness is routed through OpenRouter — flips the
  // composer's model picker to OpenRouter's catalog. Sourced from /system-info.
  const activeRoutes = activeProfileRoutes(systemInfo);
  // The profile whose models the pickers offer: unknown until, for an existing
  // chat, the chat (its stamp) has loaded, and then as settledApiProfile says.
  const chatStampKnown = !id || chat?.id === id;
  const settledChatProfile = chatStampKnown
    ? settledApiProfile(
        profilesStatus,
        id || profileListing ? currentApiProfile : (newChatApiProfile ?? getDefaultApiProfiles()[chatProvider] ?? ""),
        profileProvider,
        activeRoutes,
      )
    : null;
  // Another engine's active profile isn't where content of a named profile
  // goes: that one must be picked, once there is a listing to pick from.
  const otherEngineRoutes = profilesStatus === "loading" && (!chatStampKnown || sourceProfileId) ? {} : activeRoutes;
  // For effort we need a tri-state: `null` = no change pending,
  // `undefined` = user explicitly cleared (revert to model default),
  // an EffortLevel = user picked a new level.
  const [pendingEffort, setPendingEffort] = useState<EffortLevel | undefined | null>(null);
  // Whether the composer-side model/effort popover is open.
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);

  // Clear any pending change when navigating to a different chat — selection
  // is per-chat, not global. Keyed on location.key rather than id: /chat/new
  // and /chat/:id render this same Chat instance, so navigating between them
  // (or /chat/new → /chat/new via the New Chat panel) never remounts — a
  // location change is the only reliable "new chat context" signal.
  useEffect(() => {
    setPendingModel(null);
    setPendingEffort(null);
    setPendingApiProfile(null);
    setModelPopoverOpen(false);
  }, [viewKey]);

  // Resolve effective permissions for this chat
  const effectivePermissions = useMemo((): DefaultPermissions => {
    // If we've locally updated chatPermissions via the modal, use that
    if (chatPermissions) return normalizePermissions(chatPermissions);

    if (!id) {
      // New chat: use permissions from navigation state, or localStorage defaults
      return normalizePermissions(defaultPermissions || getLocalDefaultPermissions());
    }

    // Existing chat: from chat metadata
    if (chatMeta.defaultPermissions) return normalizePermissions(chatMeta.defaultPermissions);

    // Existing legacy chats must not inherit a browser grant from UI defaults.
    return normalizePermissions({ ...getLocalDefaultPermissions(), browserControl: "deny", computerControl: "deny", sandboxControl: "deny" });
  }, [id, defaultPermissions, chatMeta, chatPermissions]);

  // Compute team color map - assigns colors to teams in order of appearance
  const teamColorMap = useMemo(() => {
    const map = new Map<string, number>();
    let colorIndex = 0;
    for (const msg of messages) {
      if (msg.teamName && !map.has(msg.teamName)) {
        map.set(msg.teamName, colorIndex % TEAM_COLORS.length);
        colorIndex++;
      }
    }
    return map;
  }, [messages]);

  // Group tool_use + tool_result pairs into combined display items
  const displayItems: DisplayItem[] = useMemo(() => groupToolMessages(messages), [messages]);

  // Which bubble carries each fork-point marker (the last of a timestamp's).
  const forkMarkers = useMemo(() => assignForkMarkers(displayItems, forksAt), [displayItems, forksAt]);

  // Starred messages: the stored keys (only once this route's record is in, so
  // the previous chat's never apply here), each starrable message's key, and
  // the starred ones in transcript order for the navigator.
  const { starredKeys, toggleStar } = useStarredMessages(
    id,
    chatIsForRoute ? chatMeta.starredMessages : undefined,
    chatIsForRoute ? chatMeta.starredMessagesRev : undefined,
  );
  const starKeys = useMemo(() => starKeysByIndex(messages), [messages]);
  // Per message: whether a rerun picked on that reply finds a prompt — the
  // server's own walk-back rule (shared), so a reply to a slash command or a
  // compaction summary gets no Rerun to click and be refused.
  const replyRerunnable = useMemo(() => rerunnableReplies(messages), [messages]);
  const starredInTranscript = useStableStarred(useMemo(() => resolveStarred(starKeys, starredKeys), [starKeys, starredKeys]));

  // Background tasks launched but never reported on. A background shell belongs
  // to the session's subprocess and cannot outlive it, so an unreported task in
  // a chat that is not streaming is not still running — it was killed when the
  // session ended, and the transcript simply never got to say so. Gating on
  // `streaming` is what keeps that from rendering as a spinner forever.
  const pendingBackgroundIds = useMemo(() => (streaming ? pendingBackgroundTaskIds(messages) : null), [streaming, messages]);

  // Optimistic bubbles the fetched transcript hasn't accounted for yet.
  const visibleInFlightMessages = useMemo(() => visibleInFlight(inFlightMessages, messages), [inFlightMessages, messages]);

  // Keep navigate and onChatListRefresh in refs to avoid readSSE dependency churn
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const onChatListRefreshRef = useRef(onChatListRefresh);
  onChatListRefreshRef.current = onChatListRefresh;

  // Which history entry this view is showing, in a ref for the same reason
  // `navigate` is: the new-chat SSE reader outlives the render that started it,
  // and can outlive the mount entirely — nothing aborts the POST when the user
  // walks off, so the stream runs to completion either way.
  //
  // `location.key` rather than the path, for the reason already given above
  // `setPendingModel`: /chat/new → /chat/new via the New Chat panel is a new
  // compose context at an identical URL, and the key is the only thing that
  // tells them apart. Nothing rotates the key underneath a waiting user — the
  // two state-stripping `navigate(samePath, { replace: true })` calls are both
  // outside the window, one in an effect that returns early when there is no
  // `id`, the other consuming `routerDraftRef`, which is a mount-time ref, on
  // the first commit. That second one is only safe *because* the ref is
  // mount-scoped: re-reading `location.state.draft` from an effect would put a
  // key rotation inside the compose window.
  const locationKeyRef = useRef(viewKey);
  locationKeyRef.current = viewKey;

  // Publish this view as the compose screen on screen; see the module-level
  // declaration for why the slot is not a ref. Re-runs on every navigation, so
  // the slot names where the user is now rather than where they came in.
  useEffect(() => {
    // The embedded aside chat is never a compose screen, and is mounted beside
    // the one that holds the seat.
    if (embedded) return;
    // The seat is always empty by the time we take it: SplitLayout mounts Chat
    // in exactly one place, and both orderings that reach this line — a
    // same-instance navigation, and a remount — run the outgoing cleanup
    // first. A seat still taken here means one of those premises has broken (a
    // second Chat somewhere, or create-before-destroy), and the symptom would
    // otherwise be silent: a redirect skipped, someone's prompt vanishing off
    // a screen they never left. That is the failure mode this whole guard
    // exists to remove, so it says so out loud rather than degrading quietly.
    if (activeChatViewEntry) {
      console.error("Chat: a chat view was already published to the slot; a new-chat redirect may skip for one of them", activeChatViewEntry);
    }
    const token = {};
    activeChatViewEntry = { key: viewKey, token };
    return () => {
      if (activeChatViewEntry?.token === token) activeChatViewEntry = null;
    };
  }, [viewKey, isEmbedded]);

  // The compose screen a new-chat send was fired from. `chat_created` redirects
  // only while the user is still sitting on it — see the handler in readSSE.
  const newChatOriginKeyRef = useRef<string | null>(null);

  // Safety timeout: if streaming is true but no SSE events arrive for 5 minutes,
  // assume the stream is dead and reset the indicator.
  const STREAMING_INACTIVITY_TIMEOUT_MS = 300_000; // 5 minutes

  const clearStreamingTimeout = useCallback(() => {
    if (streamingTimeoutRef.current) {
      clearTimeout(streamingTimeoutRef.current);
      streamingTimeoutRef.current = null;
    }
  }, []);

  const resetStreamingTimeout = useCallback(() => {
    clearStreamingTimeout();
    streamingTimeoutRef.current = setTimeout(() => {
      setStreaming(false);
      clearInFlightMessages();
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      // An abort skips readSSE's own re-read, and with streaming off nothing
      // polls: this is the dock's last chance to drop a row the run left up.
      if (currentIdRef.current) refreshActivity(currentIdRef.current);
    }, STREAMING_INACTIVITY_TIMEOUT_MS);
  }, [clearStreamingTimeout, refreshActivity]);

  // Start/stop the safety timeout when streaming state changes
  useEffect(() => {
    if (streaming) {
      resetStreamingTimeout();
    } else {
      clearStreamingTimeout();
    }
    return () => clearStreamingTimeout();
  }, [streaming, resetStreamingTimeout, clearStreamingTimeout]);

  // Shared SSE reader that processes notifications and refetches chat data
  const readSSE = useCallback(
    async (body: ReadableStream<Uint8Array>, signal?: AbortSignal, onFrame?: (event: { type?: string }) => "refusal" | void) => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      // Capture the chat ID this stream was created for
      const streamChatId = id;
      // Set by the frames that end a run, which re-read the dock themselves.
      // A stream that stops without one (network drop, daemon restart) is
      // re-read in the finally instead: streaming=false stops the dock's poll,
      // and nothing else would ever take down a row the dead run left up. Not
      // when we aborted it: whoever aborts re-reads (or, on unmount, has no
      // dock left to update).
      let runEnded = false;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          // If the user navigated to a different chat, stop processing this stream
          if (currentIdRef.current !== streamChatId) {
            reader.cancel();
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const event = JSON.parse(line.slice(6));
              const refusal = onFrame?.(event) === "refusal";
              // A run frame means whatever error was on screen is history.
              if (event.type !== "server_info" && event.type !== "message_error") shownStreamErrorRef.current = null;

              // Reset the safety timeout on every SSE event received
              resetStreamingTimeout();

              // Handle chat_created - fires during new chat creation
              if (event.type === "chat_created" && event.chatId) {
                // Only pull the user into the new chat if the compose screen
                // they sent from is still the one in front of them. Sending a
                // prompt and then walking off used to yank them into the new
                // chat seconds later, on top of whatever they had moved on to.
                //
                // The reachable ways to have walked off:
                //   - Left the Chat pane entirely — the chat list on mobile,
                //     the Git page/settings/agents anywhere. SplitLayout swaps
                //     this component out, and the slot empties with it.
                //   - Opened a second compose screen (New Chat panel) for the
                //     same folder. Still mounted, still /chat/new, same URL —
                //     the history entry is the only thing that differs.
                // Moving to another /chat/:id is caught earlier and more
                // cheaply by the staleness check at the top of the read loop,
                // which cancels before this frame is ever parsed.
                //
                // What this must NOT read as walking off is a remount at the
                // same entry — a phone rotating across the 768px breakpoint —
                // which is why the slot outlives any one instance.
                //
                // Creation is server-side and unaffected: the chat-list refresh
                // is how the new chat surfaces when we stay put, and dropping
                // the stream costs nothing because the screen that would have
                // rendered it is gone. Reopening the chat re-attaches through
                // the usual globalSessionActive path.
                if (activeChatViewEntry?.key !== newChatOriginKeyRef.current) {
                  onChatListRefreshRef.current?.();
                  reader.cancel();
                  return;
                }
                tempChatIdRef.current = event.chatId;
                // Update currentIdRef so the finally blocks in readSSE and
                // handleSend skip their state resets (streaming/in-flight).
                // Without this, the finally guards pass and clear the state
                // before the navigated component can pick it up from router state.
                currentIdRef.current = event.chatId;
                // Detach the abort controller so handleSend's finally block
                // (which checks abortRef.current === controller) also skips cleanup.
                abortRef.current = null;
                // Navigate to the real chat URL, passing the in-flight messages
                // via router state so they survive the component remount. Also
                // forward the provider so the header badge doesn't blink off
                // between this navigate and the chat-metadata fetch on the
                // /chat/:id route. Image previews are dropped: their object
                // URLs belong to this document's blobs and the refetched
                // transcript carries the stored images instead.
                navigateRef.current(`/chat/${event.chatId}`, {
                  replace: true,
                  state: {
                    inFlightMessage: toInFlightHandoff(inFlightMessagesRef.current),
                    ...(newChatProvider && { provider: newChatProvider }),
                  } satisfies ChatRouteState,
                });
                // Refresh chat list to show the new chat
                onChatListRefreshRef.current?.();
                // Cancel this stream - Chat will re-render with id param
                // and auto-connect via the globalSessionActive useEffect
                reader.cancel();
                return;
              }

              if (event.controlRequestResult) {
                const result = event.controlRequestResult;
                setControlNotice(result.message);
                let cleared = false;
                if (result.requestId)
                  setPendingAction((value) => {
                    if (value?.requestId !== result.requestId) return value;
                    cleared = true;
                    return null;
                  });
                // Whatever was queued behind it is not pushed; read it.
                if (cleared && streamChatId) rereadPendingRef.current(streamChatId, { exceptRequestId: result.requestId });
              }

              // A parent chat answered the prompt this tab may be showing.
              if (event.promptResolved) {
                const resolved = event.promptResolved;
                setControlNotice(resolved.message);
                let cleared = false;
                setPendingAction((value) => {
                  if (value?.requestId !== resolved.requestId) return value;
                  cleared = true;
                  return null;
                });
                if (cleared && streamChatId) rereadPendingRef.current(streamChatId, { exceptRequestId: resolved.requestId });
              }

              if (event.type === "message_complete") {
                if (currentIdRef.current !== streamChatId) return;
                runEnded = true;
                setCompacting(false);
                // Before the plan-approval branch, which returns: by then the
                // plan review was answered, so there is nothing of it to keep.
                clearRunEndedPromptRef.current(streamChatId);
                // The server clears activities on teardown; re-read so the dock
                // empties with the run rather than on the next poll.
                refreshActivity(streamChatId!);
                // Mark that this stream session is complete so the auto-connect
                // effect doesn't reconnect while the CLI watcher catches up.
                streamCompletedRef.current = true;
                // Capture run cost. Adapters that don't track spend omit the
                // field, so the setter is guarded rather than assumed.
                if (typeof event.costUsd === "number") {
                  setLastRunCostUsd(event.costUsd);
                }

                // Check if the conversation ended right after a plan approval.
                // The SDK may end the conversation turn after ExitPlanMode is processed,
                // requiring a follow-up message to start the implementation phase.
                if (planApprovedRef.current) {
                  planApprovedRef.current = false;
                  // Refetch messages first, then auto-continue
                  getChat(streamChatId!).then((chatData) => {
                    if (currentIdRef.current !== streamChatId) return;
                    setChat(chatData);
                  });
                  getMessages(streamChatId!).then((msgs) => {
                    if (currentIdRef.current !== streamChatId) return;
                    setMessages(Array.isArray(msgs) ? msgs : []);
                  });
                  // Send a continuation message to start the implementation
                  // This mirrors how the CLI handles plan approval - it auto-continues
                  // Not the composer's contents, so an opened draft sitting
                  // in the composer stays open (see handleSend).
                  handleSendRef.current("Proceed with the plan.", undefined, { notFromComposer: true });
                  return;
                }

                // Build a system message if the session ended for a non-normal reason.
                // The max_budget branch reads the cap from the event payload so
                // the message quotes the user's CONFIGURED ceiling (or the
                // library default if unset) — and points them at Settings → API
                // for the most common follow-up question of "how do I raise it?"
                let reasonMsg: string | undefined;
                if (event.reason === "max_turns") {
                  reasonMsg = `Agent reached the maximum turn limit (${getMaxTurns()}). You can send another message to continue.`;
                } else if (event.reason === "max_budget") {
                  const cap = typeof event.maxBudgetUsd === "number" ? event.maxBudgetUsd : null;
                  const spent = typeof event.costUsd === "number" ? event.costUsd : null;
                  const capStr = cap !== null ? `$${cap.toFixed(2)}` : "the configured cap";
                  const spentStr = spent !== null ? ` (spent $${spent.toFixed(2)})` : "";
                  reasonMsg = `Agent reached the maximum budget limit of ${capStr}${spentStr}. Raise it in Settings → API.`;
                } else if (event.reason === "aborted") {
                  reasonMsg = INTERRUPTED_MESSAGE;
                }

                setStreaming(false);
                // Pending model/effort have now been persisted to metadata
                // (if any) — the refetched chat will reflect them via
                // currentModel/currentEffort, so drop the staged values.
                setPendingModel(null);
                setPendingEffort(null);
                // Not the staged profile switch: a run another tab started can
                // end here too, and dropping the switch then would silently
                // change what the next message is sent on. It clears when the
                // chat's stored profile shows it applied (effect below).
                // A new chat's run can end (stopped, or failed) before
                // chat_created ever arrived — there's no chat id to refetch,
                // and nothing persisted to show.
                if (!streamChatId) {
                  clearInFlightMessages();
                  return;
                }
                // Refetch complete chat data and messages — unless a send has
                // started a newer run by the time they land (sendGenerationRef).
                const completeGeneration = sendGenerationRef.current;
                const completeCurrent = () => currentIdRef.current === streamChatId && sendGenerationRef.current === completeGeneration;
                getChat(streamChatId!).then((chatData) => {
                  if (!completeCurrent()) return;
                  setChat(chatData);
                });
                getMessages(streamChatId!).then((msgs) => {
                  if (!completeCurrent()) return;
                  const msgArray = Array.isArray(msgs) ? msgs : [];
                  // The abort notice is redundant once the harness's own
                  // marker is in the transcript; other reasons have no
                  // persisted equivalent and are always appended.
                  const redundant = reasonMsg === INTERRUPTED_MESSAGE && endsWithInterruptMarker(msgArray);
                  // Tasks the run left running. Their shells died with the
                  // subprocess, and without this the spinner would simply stop
                  // — the same thing it does for a task that finished. First in
                  // the trailer, because the reason message (if any) explains
                  // the end of the run that killed them.
                  const trailing: ParsedMessage[] = [];
                  const killed = abandonedTaskMarker(Array.isArray(event.abandonedBackgroundTaskIds) ? event.abandonedBackgroundTaskIds : [], msgArray);
                  if (killed) trailing.push(killed);
                  if (reasonMsg && !redundant)
                    trailing.push(reasonMsg === INTERRUPTED_MESSAGE ? INTERRUPTED_NOTICE : { role: "system", type: "system", content: reasonMsg });
                  setMessages(trailing.length > 0 ? [...msgArray, ...trailing] : msgArray);
                  // Retire optimistic bubbles only once the transcript shows
                  // them — a message sent while this run was finishing has to
                  // stay on screen until its own turn is persisted.
                  settleInFlightMessages(msgArray);
                });
                // Refresh slash commands in case they were discovered during initialization
                loadSlashCommands();
                return;
              }

              if (event.type === "message_error") {
                if (currentIdRef.current !== streamChatId) return;
                runEnded = true;
                planApprovedRef.current = false;
                setCompacting(false);
                setStreaming(false);
                clearInFlightMessages();
                clearRunEndedPromptRef.current(streamChatId);
                // Same teardown as message_complete: the run is over. Throttled
                // because, unlike message_complete, this frame doesn't stop the
                // auto-connect loop from coming straight back here.
                refreshActivityAfterStreamEnd(streamChatId!);
                // Refetch messages to show any partial content, then add error.
                // pi and Codex transcripts carry the failure as a
                // `session_error` row and Claude Code's as a `<synthetic>` API
                // error line, so the refetch usually includes it already —
                // append only when this turn's rows don't (see
                // `isStreamErrorPersisted`), to avoid a double error bubble.
                // A refusal straight after a run's own error (the retry beat the
                // registry to the run ending) says less than that error did:
                // keep showing the run's error, not "No active session found".
                const shown = shownStreamErrorRef.current;
                const errorContent = refusal && shown && shown.chatId === streamChatId ? shown.content : event.content;
                shownStreamErrorRef.current = { chatId: streamChatId!, content: errorContent };
                const errorGeneration = sendGenerationRef.current;
                getMessages(streamChatId!).then((msgs) => {
                  if (currentIdRef.current !== streamChatId || sendGenerationRef.current !== errorGeneration) return;
                  const msgArray = Array.isArray(msgs) ? msgs : [];
                  const alreadyPersisted = isStreamErrorPersisted(msgArray, errorContent);
                  // Same trailer the clean ending builds, for the same reason —
                  // an error kills the subprocess and every shell it owned, and
                  // this path ends the run without a `message_complete`, so it
                  // is the only chance to say so. Before the marker.
                  const trailing: ParsedMessage[] = [];
                  const killed = abandonedTaskMarker(Array.isArray(event.abandonedBackgroundTaskIds) ? event.abandonedBackgroundTaskIds : [], msgArray);
                  if (killed) trailing.push(killed);
                  if (!alreadyPersisted) trailing.push({ role: "system", type: "system", subtype: "session_error", content: errorContent ?? "" });
                  setMessages(trailing.length > 0 ? [...msgArray, ...trailing] : msgArray);
                });
                return;
              }

              if (event.type === "compacting") {
                if (currentIdRef.current !== streamChatId) return;
                setCompacting(true);
                // Refetch messages to pick up the compact_boundary system message
                getMessages(streamChatId!).then((msgs) => {
                  if (currentIdRef.current !== streamChatId) return;
                  setMessages(Array.isArray(msgs) ? msgs : []);
                });
                continue;
              }

              if (event.type === "cleared") {
                if (currentIdRef.current !== streamChatId) return;
                // Refetch messages to pick up the clear_boundary system message
                getMessages(streamChatId!).then((msgs) => {
                  if (currentIdRef.current !== streamChatId) return;
                  setMessages(Array.isArray(msgs) ? msgs : []);
                });
                continue;
              }

              if (event.type === "budget") {
                if (currentIdRef.current !== streamChatId) return;
                // Mid-run spend beacon (per-turn cost). Updates the same state
                // message_complete populates, so spend tracking advances at the
                // first turn boundary instead of waiting for the run to finish.
                if (typeof event.costUsd === "number") {
                  setLastRunCostUsd(event.costUsd);
                }
                continue;
              }

              if (event.type === "message_update") {
                if (currentIdRef.current !== streamChatId) return;
                setCompacting(false);
                // If we get message_update events after plan approval, it means
                // the SDK continued on its own — clear the auto-continue flag
                if (planApprovedRef.current) {
                  planApprovedRef.current = false;
                }
                // New content is available - debounce refetch to coalesce rapid updates.
                // Without this, every message_update fires a getMessages() call, which
                // during heavy tool use can flood the server and cause out-of-order state.
                if (messageRefetchTimerRef.current) {
                  clearTimeout(messageRefetchTimerRef.current);
                }
                messageRefetchTimerRef.current = setTimeout(() => {
                  messageRefetchTimerRef.current = null;
                  getMessages(streamChatId!).then((msgs) => {
                    if (currentIdRef.current !== streamChatId) return;
                    const msgArray = Array.isArray(msgs) ? msgs : [];
                    messagesAppliedSeqRef.current += 1;
                    setMessages(msgArray);
                    settleInFlightMessages(msgArray);
                  });
                  // A tool starting or finishing collapses to a bare
                  // message_update, which is exactly the nudge the dock needs:
                  // it rides the same debounce rather than adding its own.
                  refreshActivity(streamChatId!);
                }, 250);

                // Check if this is the first response and we should refresh chat list
                if (!hasReceivedFirstResponseRef.current && onChatListRefresh) {
                  hasReceivedFirstResponseRef.current = true;
                  onChatListRefresh();
                }
                continue;
              }

              if (event.type === "permission_request" || event.type === "user_question" || event.type === "plan_review") {
                if (currentIdRef.current !== streamChatId) return;
                setPendingAction(
                  {
                    type: event.type,
                    toolName: event.toolName,
                    requestId: event.requestId,
                    humanOnly: event.humanOnly,
                    controlRequest: event.controlRequest,
                    nonBlocking: event.nonBlocking,
                    input: event.input,
                    questions: event.questions,
                    suggestions: event.suggestions,
                    content: event.content,
                    reviewerNotes: event.reviewerNotes,
                    reviewerVerdict: event.reviewerVerdict,
                    offeredToParent: event.offeredToParent,
                    questionRoute: event.questionRoute,
                  },
                  true,
                );
                continue;
              }
            } catch {}
          }
        }
      } finally {
        // Cancel any pending debounced message refetch
        if (messageRefetchTimerRef.current) {
          clearTimeout(messageRefetchTimerRef.current);
          messageRefetchTimerRef.current = null;
        }
        // Only update state if still on the same chat. Optimistic bubbles are
        // deliberately left alone: the stream ending says nothing about a
        // message sent moments ago, whose own run is just starting. The
        // refetch paths settle them, and the error paths clear them.
        if (currentIdRef.current === streamChatId) {
          setStreaming(false);
          if (!runEnded && !signal?.aborted && streamChatId) refreshActivityAfterStreamEnd(streamChatId);
        }
      }
    },
    [id, resetStreamingTimeout, refreshActivityAfterStreamEnd, setMessages],
  );

  // Connect to an existing SSE stream (e.g. after page refresh)
  const connectToStream = useCallback(async () => {
    // Avoid duplicate connections
    if (abortRef.current) {
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    // Once readSSE has the body, its finally re-reads the dock on a dropped
    // stream; before that, a failed connect has to do it here.
    let reading = false;
    // Presume this connect fails until it shows otherwise: the next one waits
    // out the backoff unless a run frame or a long-lived stream forgives it.
    const backoff = reconnectBackoffRef.current;
    const connectedAt = Date.now();
    const nextAtBefore = backoff.nextAt;
    backoff.attempts += 1;
    backoff.nextAt = connectedAt + reconnectDelayMs(backoff.attempts);
    const chatId = id;
    const ours = () => currentIdRef.current === chatId && reconnectBackoffRef.current === backoff;
    let worked = false;
    const forgive = () => {
      if (worked || !ours()) return;
      worked = true;
      resetReconnectBackoff();
      // Still never two auto-connects within the base delay of each other, so
      // a stream that sends one frame and closes can't spin either. A stream
      // that lived longer than that reconnects at once.
      reconnectBackoffRef.current.nextAt = connectedAt + RECONNECT_BACKOFF_BASE_MS;
    };
    const healthyTimer = setTimeout(() => {
      if (abortRef.current === controller) forgive();
    }, STREAM_HEALTHY_AFTER_MS);
    const onFrame = (event: { type?: string; content?: string }): "refusal" | void => {
      if (event.type === "server_info") return; // every connect gets one, refusals included
      if (event.type !== "message_error") {
        forgive();
        return;
      }
      // After the run's frames, a message_error is the run failing: this
      // stream already worked. With nothing before it, it is /stream refusing:
      // no session to follow, and retrying can't change that until the
      // registry does.
      if (worked) return;
      if (!ours()) return "refusal";
      backoff.refusals += 1;
      if (backoff.refusals >= STREAM_REFUSALS_BEFORE_GIVING_UP) {
        backoff.gaveUp = true;
        setStreamUnavailable(event.content || "No active session found");
      }
      return "refusal";
    };
    try {
      const res = await fetch(`/api/chats/${id}/stream`, {
        // Advertise what this bundle understands; the server answers with a
        // server_info frame. Both sides tolerate the other side not playing.
        headers: handshakeHeaders(),
        credentials: "include",
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        setStreaming(false);
        if (id) refreshActivityAfterStreamEnd(id);
        return;
      }
      reading = true;
      // A chat started by another request (an aside's first turn) may have
      // emitted before this attach, and /stream does not replay: read the
      // transcript once now so its opening is not missing until the next update.
      if (chatId && refetchOnAttachRef.current === chatId) {
        refetchOnAttachRef.current = null;
        // Superseded if a stream-driven refetch lands first: that one is newer.
        const appliedBefore = messagesAppliedSeqRef.current;
        getMessages(chatId)
          .then((msgs) => {
            if (currentIdRef.current !== chatId || messagesAppliedSeqRef.current !== appliedBefore) return;
            setMessages(Array.isArray(msgs) ? msgs : []);
          })
          .catch(() => {
            // The stream's own updates refetch anyway; this read was a head start.
          });
      }
      await readSSE(res.body, controller.signal, onFrame);
    } catch (err: any) {
      if (err.name !== "AbortError") {
        setNetworkError("network error");
        setStreaming(false);
        if (!reading && id) refreshActivityAfterStreamEnd(id);
      }
    } finally {
      clearTimeout(healthyTimer);
      // A connect the page aborted itself (tab return, stop, the safety net, a
      // switch) didn't fail: take back the attempt it was charged on starting.
      // Otherwise every tab return on a quiet run, one that sends no frames
      // for a while (a long tool call, a pending prompt), pushes the
      // re-attach further out.
      if (controller.signal.aborted && !worked && ours()) {
        backoff.attempts -= 1;
        backoff.nextAt = nextAtBefore;
      }
      // Come back when the backoff allows, rather than relying on `streaming`
      // flipping: a connect that fails before React renders its
      // setStreaming(true) batches to no change and would leave the effect idle.
      if (!controller.signal.aborted && currentIdRef.current === chatId) scheduleReconnectWake();
      // Only if it is still ours. An aborted connect unwinds asynchronously,
      // after a chat switch may already have attached the next chat's stream;
      // nulling that one lets the next registry tick open a second stream.
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [id, readSSE, refreshActivityAfterStreamEnd, resetReconnectBackoff, scheduleReconnectWake, setMessages]);

  // Reset run state when the chat changes. Must be declared before the
  // auto-connect effect below: effects run in declaration order, and switching
  // in-app to a chat that is already running hands that effect a live
  // `globalSessionActive` in this same commit. Reset after it, and the reset
  // undoes the connect it just made — streaming=false (no indicator, no dock
  // poll) and sessionWasActiveRef=false (no safety net) while the stream stays
  // attached, which then keeps the effect from ever running again for the run.
  useEffect(() => {
    if (!id) return;
    // A new-chat → existing-chat transition carries the run that was started
    // on the compose screen (in-flight messages via router state, or
    // tempChatIdRef for a same-component transition); keep it on screen.
    const isNewChatTransition = transitionInFlightMessages.length > 0 || tempChatIdRef.current === id;
    // Track the current chat ID for staleness detection in closures
    currentIdRef.current = id;
    if (!isNewChatTransition) {
      setStreaming(false);
      clearInFlightMessages();
    }
    hasReceivedFirstResponseRef.current = false;
    planApprovedRef.current = false;
    tempChatIdRef.current = null;
    sessionWasActiveRef.current = false;
    streamCompletedRef.current = false;
    suppressReconnectAfterStopRef.current = false;
    // Backoff is per chat: the one just left may have been failing for minutes.
    const backoff = reconnectBackoffRef.current;
    if (backoff.wake) clearTimeout(backoff.wake);
    reconnectBackoffRef.current = { attempts: 0, nextAt: 0, refusals: 0, startedAt: undefined, gaveUp: false, wake: null };
    shownStreamErrorRef.current = null;
    return () => {
      // Leaving (or unmounting): no reconnect may fire for this chat afterwards.
      const wake = reconnectBackoffRef.current.wake;
      if (wake) clearTimeout(wake);
      reconnectBackoffRef.current.wake = null;
    };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-connect to active sessions when the global session registry reports activity.
  // This replaces the old one-shot checkSessionStatus() call with a reactive approach:
  // whenever globalSessionActive becomes truthy, we connect to the SSE stream.
  useEffect(() => {
    if (!id || !globalSessionActive) return;
    sessionWasActiveRef.current = true;
    // Don't reattach to a run the user just stopped (see the ref's note).
    if (suppressReconnectAfterStopRef.current) return;
    // Use abortRef (not streaming state) to detect an active connection.
    // After new-chat navigation, streaming may be stale-true while there is
    // no actual SSE connection (abortRef is null), so checking streaming here
    // would incorrectly skip reconnection.
    if (abortRef.current) return; // Already connected
    if (streamCompletedRef.current) {
      // The stream completed for the session we were attached to. Only block
      // reconnection while the registry still reports that SAME session (the
      // CLI watcher can lag up to 30s after completion). A different
      // startedAt means the session was REPLACED — a follow-up sendMessage
      // aborted the old run and registered a new one — so the new run is
      // live and the tab must reconnect to keep streaming it.
      if (globalSessionActive.startedAt === connectedSessionStartedAtRef.current) return;
      streamCompletedRef.current = false;
      // Catch up on anything missed between the aborted stream and the
      // replacement run (e.g. the follow-up user message).
      getMessages(id).then((msgs) => {
        if (currentIdRef.current !== id) return;
        setMessages(Array.isArray(msgs) ? msgs : []);
      });
    }

    // Back off from a stream that keeps failing fast (see reconnectBackoffRef).
    // A different session is a different run: whatever failed before is moot.
    if (reconnectBackoffRef.current.startedAt !== globalSessionActive.startedAt) {
      resetReconnectBackoff();
      reconnectBackoffRef.current.startedAt = globalSessionActive.startedAt;
      // Nor is the last run's error this one's. (A first attach has none.)
      shownStreamErrorRef.current = null;
    }
    const backoff = reconnectBackoffRef.current;
    if (backoff.gaveUp) return;
    if (backoff.nextAt > Date.now()) {
      scheduleReconnectWake();
      return;
    }

    connectedSessionStartedAtRef.current = globalSessionActive.startedAt;
    setNetworkError(null);
    setStreaming(true);
    connectToStream();
  }, [id, globalSessionActive, streaming, connectToStream, reconnectWake, resetReconnectBackoff, scheduleReconnectWake, setMessages]);

  // Safety net: if the session registry reports the session *transitioned* from
  // active → inactive, always clean up streaming state.
  // Fires when sessionWasActiveRef is true (the session was previously active —
  // avoids false triggers on new chats or before the session is registered)
  // and globalSessionActive is now falsy (session ended).
  // Note: we intentionally do NOT require `streaming` to be true here. Due to
  // the auto-reconnect loop (streaming toggles rapidly while CLI watcher catches
  // up), streaming may be momentarily false when globalSessionActive changes.
  useEffect(() => {
    if (!globalSessionActive && sessionWasActiveRef.current) {
      setStreaming(false);
      // Pending bubbles survive on purpose: the registry reads inactive for a
      // beat between one run ending and the replacement registering, and
      // clearing here would take the message that caused the replacement off
      // screen. The refetch paths settle them against the real transcript.
      sessionWasActiveRef.current = false;
      streamCompletedRef.current = false;
      // The registry has caught up with the stop — stop suppressing
      // auto-connect, so the next session on this chat is followed normally.
      suppressReconnectAfterStopRef.current = false;
      // Nothing left to reconnect to, and nothing left to have given up on.
      resetReconnectBackoff();
      // Abort any hanging SSE connection — the session is over
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      // The run tore down its activities with it. With streaming off nothing
      // else polls, so a row left by a stream that never delivered the run's
      // end would otherwise outlive the session.
      if (id) refreshActivity(id);
    }
    // Keyed on the registry alone: `id` changing is the chat switch, which resets
    // and re-reads on its own.
  }, [globalSessionActive]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tab resume: clean up stale SSE connections and refresh data.
  // When a tab is backgrounded, browsers kill fetch streams silently — the
  // readSSE/connectToStream finally blocks never run, leaving abortRef stale.
  // On resume we abort the dead controller (which triggers the existing
  // cleanup chain: readSSE finally → connectToStream finally → abortRef=null,
  // streaming=false), reset streamCompletedRef, and refetch data. The auto-
  // reconnect useEffect above then handles reconnection on the next render
  // cycle based on the fresh globalSessionActive from SessionContext's
  // forced poll.
  useEffect(() => {
    const handleVisibilityResume = () => {
      if (document.visibilityState !== "visible" || !id) return;

      // Abort stale SSE connection — the cleanup chain handles the rest
      if (abortRef.current) {
        abortRef.current.abort();
        // Don't null abortRef here — connectToStream's finally block does
        // that after the abort chain completes asynchronously.
      }

      // Reset so auto-reconnect effect isn't blocked
      streamCompletedRef.current = false;

      // Refetch to catch up on anything missed while hidden
      getChat(id).then((chatData) => {
        if (currentIdRef.current !== id) return;
        setChat(chatData);
      });
      const pendingSnapshot = capturePending();
      Promise.all([getMessages(id), getPending(id)]).then(([msgs, pending]) => {
        if (currentIdRef.current !== id) return;
        const messageArray = Array.isArray(msgs) ? msgs : [];
        setMessages(messageArray);
        if (isUnchangedPending(pendingSnapshot)) applyPendingSnapshot(pending, messageArray);
      });
      refreshActivity(id);
    };

    document.addEventListener("visibilitychange", handleVisibilityResume);
    return () => document.removeEventListener("visibilitychange", handleVisibilityResume);
  }, [id, setMessages]);

  // Keep the dock honest while a run is live.
  //
  // Every other refresh hangs off a stream frame, which works for activities a
  // tool opens — the tool_use that opens one is itself a frame. A
  // background-task hold is opened at a *turn boundary*, which emits nothing,
  // and the whole point of the hold is that no frames follow it until the CLI
  // has something to report. Without a poll the row would appear only on the
  // next unrelated event, i.e. usually after the thing it was describing had
  // already ended. Cheap (an in-memory read), and it stops with the run.
  // Ticks are skipped while the tab is hidden; not usePolling, because the
  // tab-resume handler above already refreshes activity on return and its
  // catch-up would double that request.
  useEffect(() => {
    if (!streaming || !id) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") refreshActivity(id);
    }, 5000);
    return () => clearInterval(timer);
  }, [streaming, id, refreshActivity]);

  // Load folder info for new chat mode
  useEffect(() => {
    if (id || !folder) return; // Only run in new chat mode with a folder

    // Reset state from any previous existing chat — prevents stale streaming/error state
    // from carrying over when navigating from an active chat to a new chat
    setStreaming(false);
    clearInFlightMessages();
    setPendingAction(null);
    setActivity({ activities: [], conditionWatch: null, awaitingChildren: 0 });
    setNetworkError(null);
    setStreamUnavailable(null);
    setChat(null);
    setMessages([]);
    /**
     * `info` is a fact about `folder`, so it stops being true the instant
     * `folder` changes — and the round trip that makes it true again is not
     * short: `/new/info` runs `getGitInfo`, `buildWorkspaceIndex` and two
     * plugin scans, which is filesystem work measured in tens to hundreds of
     * milliseconds. For that whole window every consumer of `info` was
     * asserting the *previous* directory's answer about this one: the header
     * named its branch, the summary line named its worktree, and — the reason
     * this is a correctness fix rather than a cosmetic one — `branchBoxShown`
     * read its `is_git_repo`, so the box remounted on the new folder's key with
     * the old folder's `currentBranch`, emitted a config built from it, and a
     * send in that window posted it. A base branch from repository A against
     * repository B is `fatal: invalid reference` at best, and a worktree off
     * the wrong commit in silence if B happens to have a branch by that name.
     *
     * Nulling it, rather than teaching the box alone to check that `info`
     * matches `folder`: the box is one of five readers and every one of them is
     * wrong in the same window for the same reason, so the narrow fix leaves
     * four stale assertions on screen and adds a second piece of state whose
     * agreement with `folder` has to be maintained by hand. This way the
     * invariant is structural — `info` is null or it is about `folder` — and
     * the panel briefly saying nothing about the new directory is the honest
     * rendering of not knowing yet.
     */
    setInfo(null);
    // `branchConfig` is deliberately *not* reset here. It used to be, and that
    // reset is what made a folder change lose the user's isolation: the branch
    // box is keyed on `folder`, so it remounts and re-emits — and React flushes
    // a child's effects before its parent's, so this line ran last and put `{}`
    // back over the config the box had just handed up. Nothing re-emitted
    // afterwards, because nothing the propagate effect depends on had changed.
    //
    // Ownership instead of a race: the box emits for every folder it is shown
    // for, and `branchBoxShown` below is what stops a config outliving the box
    // that made it.
    setViewMode("chat");
    currentIdRef.current = undefined;
    tempChatIdRef.current = null;
    sessionWasActiveRef.current = false;
    streamCompletedRef.current = false;
    suppressReconnectAfterStopRef.current = false;

    // Abort any existing SSE stream from a previous chat
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }

    // The other half of the invariant above. Clearing `info` on the way out
    // only covers the window *before* an answer arrives; two folder changes in
    // flight at once land in the order the server answers, not the order they
    // were asked, and the loser would then install repository A's answer while
    // `folder` says B — the same stale-`info` bug, reached from the other side
    // and not fixed by the reset. `BranchSelector` guards its own listing fetch
    // the same way and for the same reason.
    let current = true;
    getNewChatInfo(folder, newChatSpaceId)
      .then((data) => {
        if (!current) return;
        setInfo(data);
        if (data.slash_commands) {
          setSlashCommands(data.slash_commands.map((cmd: any) => (typeof cmd === "string" ? cmd : cmd.name)));
        }
        if (data.plugins) {
          setPlugins(data.plugins);
        }
        if (data.appPlugins) {
          setAppPluginsData(data.appPlugins);
        }
      })
      .catch((err) => {
        if (!current) return;
        setNetworkError(err.message || "Failed to load folder info");
      });
    return () => {
      current = false;
    };
  }, [folder, id, newChatSpaceId, setMessages]);

  // Load existing chat data (only when id is available)
  useEffect(() => {
    if (!id) return;

    // Reset state for new chat — prevents old chat's error state from being
    // visible while new chat data loads. Run state (streaming, in-flight
    // messages, the session refs) is reset by the effect ahead of auto-connect.
    setPendingAction(null);
    // Cleared alongside pendingAction, not left to the refetch: the dock is
    // per-chat and its End-wait button is actionable, so carrying the previous
    // chat's countdown across a navigation is a live control pointed at the
    // wrong session.
    setActivity({ activities: [], conditionWatch: null, awaitingChildren: 0 });
    setNetworkError(null);
    setStreamUnavailable(null); // the backoff it reported was reset with the run state
    setInfo(null); // Clear new-chat info when transitioning to existing mode
    setViewMode("chat"); // Reset to chat view when switching chats
    latchNow(); // Opening a chat always starts latched to the latest messages

    // Clear only the inFlightMessage from router state so back/forward navigation
    // doesn't re-apply it. Preserve other state values (e.g. agentSystemPrompt, agentAlias).
    if (transitionInFlightMessages.length > 0) {
      transitionInFlightMessagesRef.current = []; // Consume once
      const { inFlightMessage: _, ...rest } = (location.state ?? {}) as Record<string, unknown>;
      navigate(collapseLeadingSlashes(location.pathname) + location.search, { replace: true, state: Object.keys(rest).length > 0 ? rest : undefined });
    }

    getChat(id!)
      .then((chatData) => {
        // Guard: only apply if still on this chat
        if (currentIdRef.current !== id) return;
        setChat(chatData);
        setChatLoadedFor(id!);
        // Use slash commands and plugins from chat data if available for faster display
        if (chatData?.slash_commands && chatData.slash_commands.length > 0) {
          setSlashCommands(chatData.slash_commands.map((cmd: any) => (typeof cmd === "string" ? cmd : cmd.name)));
          setCommandsLoadedFor(id!);
        }
        if (chatData?.plugins && chatData.plugins.length > 0) {
          setPlugins(chatData.plugins);
        }
        if (chatData?.appPlugins) {
          setAppPluginsData(chatData.appPlugins);
        }

        // Fetch fresh data if not available
        if (!chatData?.slash_commands?.length && !chatData?.plugins?.length) {
          loadSlashCommands().then((loaded) => {
            if (loaded && currentIdRef.current === id) setCommandsLoadedFor(id!);
          });
        }
      })
      .catch((err) => {
        console.warn("Failed to load chat:", err);
        // With no record there is no agentAlias to read: list the ordinary tools.
        if (currentIdRef.current === id) setChatLoadFailedFor(id);
      });
    // Mark chat as read (fire-and-forget — best-effort background update)
    markAsRead(id!).catch(() => {});
    refreshActivity(id!);
    const pendingSnapshot = capturePending();
    Promise.all([getMessages(id!), getPending(id!)]).then(([msgs, pending]) => {
      if (currentIdRef.current !== id) return;
      const messageArray = Array.isArray(msgs) ? msgs : [];
      setMessages(messageArray);

      // On chat refresh / SSE drop, if messages contain a user message,
      // refresh the chat list so the title/preview shows up in the sidebar
      if (messageArray.some((m) => m.role === "user")) {
        onChatListRefreshRef.current?.();
      }

      if (isUnchangedPending(pendingSnapshot)) applyPendingSnapshot(pending, messageArray);
    });

    // Auto-connect is now handled reactively by the globalSessionActive useEffect above

    // Cleanup: abort SSE stream when chat ID changes or component unmounts
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [id, loadSlashCommands, latchNow, setMessages]);

  // ── Smart auto-scroll ──
  //
  // While latched, hard-pin the view to the bottom every animation frame.
  // This follows incoming content regardless of message size or arrival
  // rate — smooth scrollIntoView lags and restarts under fast streaming,
  // and nothing re-fires on single-message growth (deps only see length).
  // Assigning an unchanged scrollTop is a no-op, so idle frames are cheap,
  // and rAF pauses entirely while the tab is hidden.
  //
  // Each frame consults the refs, not state: unlatch must stop the pin on
  // the very next frame, before React has committed (see the latch helpers).
  //
  // followOffsetRef distinguishes *how* the latch was set. Explicit requests
  // (opening a chat, sending, the jump-to-bottom button) want the view at the
  // bottom now. A re-latch from the user scrolling down into the bottom zone
  // does not: they are reading their way down, and pinning on that first
  // frame yanks the last AUTO_SCROLL_LATCH_PX of transcript out from under
  // them — and snapping to the bottom on the next streamed token is the same
  // yank a moment later. That re-latch instead keeps the reader's distance
  // above the bottom: idle content leaves the view alone, and growth scrolls
  // it by exactly the amount that arrived. Same threshold, no jump.
  useEffect(() => {
    if (!autoScroll || viewMode !== "chat") return;
    const container = chatContainerRef.current;
    if (!container) return;

    let raf = 0;
    let lastHeight = container.scrollHeight;
    const pin = () => {
      raf = requestAnimationFrame(pin);
      if (!autoScrollRef.current) return;
      const offset = followOffsetRef.current;
      if (offset === null) {
        // Assign past-max and let the browser clamp to the bottom — avoids an
        // explicit scrollHeight read (a potential forced-layout) every frame
        container.scrollTop = PIN_SCROLL_MAX;
        return;
      }
      const height = container.scrollHeight;
      if (height === lastHeight) return;
      lastHeight = height;
      container.scrollTop = height - container.clientHeight - offset;
    };
    pin();
    return () => cancelAnimationFrame(raf);
  }, [autoScroll, viewMode, id]);

  // Unlatch only on explicit user intent — wheel up, touch-drag up, or
  // scrollbar-drag up. Never infer intent from scroll positions alone:
  // large streaming messages shift/clamp scrollTop in ways that look like
  // scrolling, which would break the latch mid-stream. Re-latch when the
  // user scrolls back down to within AUTO_SCROLL_LATCH_PX of the bottom.
  //
  // suppressRelatchRef guards programmatic scrolls away from the bottom
  // (scroll-to-top, jump-to-message): their smooth animation starts at the
  // bottom, so without the guard the first scroll events would instantly
  // re-latch and yank the user back down.
  const suppressRelatchRef = useRef(false);
  useEffect(() => {
    const container = chatContainerRef.current;
    if (!container) return;

    // Message bubbles contain their own scrollable regions (tool-result
    // JSON, code blocks). A scroll gesture that an inner region can consume
    // itself scrolls that region, not the chat — it isn't chat-scroll
    // intent and must not touch the latch.
    const innerScrollableConsumes = (target: EventTarget | null, upward: boolean): boolean => {
      let el = target instanceof HTMLElement ? target : null;
      while (el && el !== container) {
        if (el.scrollHeight > el.clientHeight + 1) {
          const overflowY = window.getComputedStyle(el).overflowY;
          if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
            const canConsume = upward ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
            if (canConsume) return true;
          }
        }
        el = el.parentElement;
      }
      return false;
    };

    const handleWheel = (e: WheelEvent) => {
      // Ignore horizontal-dominant panning (e.g. inside wide code blocks)
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (innerScrollableConsumes(e.target, e.deltaY < 0)) return;
      if (e.deltaY < 0) {
        unlatch();
      } else {
        suppressRelatchRef.current = false; // wheeling down: user takes over
      }
    };

    // Keyboard scrolling targets the nearest scrollable ancestor of the
    // focused element (or the last-clicked scroller when focus is on the
    // body) — without this path, keyboard users pressing PageUp/Home would
    // be pinned straight back to the bottom.
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        // Typing/caret navigation in editable controls (the composer) is not scroll intent
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
        // Only when the browser would plausibly scroll the chat container.
        // Focus on the body is the main chat's: with the aside panel open, it
        // alone answers, so one PageUp does not unlatch both transcripts.
        // The panel itself (focused on open, when the composer did not take
        // focus) belongs to the embedded chat in the same way.
        const panelRoot = embedded ? container.closest("[data-aside-panel]") : null;
        const ours = target === document.body ? !embedded : container.contains(target) || target === panelRoot;
        if (!ours) return;
      }
      const upward = e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home" || (e.key === " " && e.shiftKey);
      const downward = e.key === "ArrowDown" || e.key === "PageDown" || e.key === "End" || (e.key === " " && !e.shiftKey);
      if (upward) {
        unlatch();
      } else if (downward) {
        suppressRelatchRef.current = false;
      }
    };

    let lastTouchX = 0;
    let lastTouchY = 0;
    const handleTouchStart = (e: TouchEvent) => {
      lastTouchX = e.touches[0]?.clientX ?? 0;
      lastTouchY = e.touches[0]?.clientY ?? 0;
    };
    const handleTouchMove = (e: TouchEvent) => {
      const x = e.touches[0]?.clientX ?? 0;
      const y = e.touches[0]?.clientY ?? 0;
      const dx = x - lastTouchX;
      const dy = y - lastTouchY;
      lastTouchX = x;
      lastTouchY = y;
      if (Math.abs(dy) <= Math.abs(dx)) return; // horizontal pan
      if (innerScrollableConsumes(e.target, dy > 0)) return;
      if (dy > 0) {
        unlatch(); // finger moving down = scrolling up
      } else {
        suppressRelatchRef.current = false;
      }
    };

    // Scrollbar presses land outside the client area (clientWidth excludes
    // the scrollbar), invisible to wheel/touch handlers — track the drag so
    // the scroll handler can attribute upward movement to the user.
    let scrollbarDrag = false;
    const handlePointerDown = (e: PointerEvent) => {
      if (e.offsetX >= container.clientWidth) {
        scrollbarDrag = true;
        suppressRelatchRef.current = false;
      }
    };
    const handlePointerUp = () => {
      scrollbarDrag = false;
    };

    let prevScrollTop = container.scrollTop;
    let suppressSettleTimer: number | undefined;
    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
      const scrolledUp = scrollTop < prevScrollTop;
      prevScrollTop = scrollTop;

      if (scrollbarDrag && scrolledUp && distanceFromBottom > AUTO_SCROLL_LATCH_PX) {
        unlatch();
        return;
      }

      // A programmatic scroll away from the bottom is animating: don't
      // re-latch while it passes through the bottom zone; clear the
      // suppression once the animation settles.
      if (suppressRelatchRef.current) {
        window.clearTimeout(suppressSettleTimer);
        suppressSettleTimer = window.setTimeout(() => {
          suppressRelatchRef.current = false;
        }, 150);
        return;
      }

      // Re-latch only on downward movement into the bottom zone — upward
      // movement inside the zone is the user starting to scroll away, and
      // re-latching would trap them there.
      // Latched in follow mode: the reader's scrolling inside the zone moves
      // the distance we keep, and touching the bottom converts to a pin.
      if (autoScrollRef.current && followOffsetRef.current !== null) {
        followOffsetRef.current = distanceFromBottom <= 1 ? null : distanceFromBottom;
        return;
      }

      if (!scrolledUp && distanceFromBottom <= AUTO_SCROLL_LATCH_PX) {
        // The user read their way here — latch, but don't move them. Only a
        // real transition chooses follow mode: while already latched the pin
        // loop must keep whatever mode it is in.
        if (!autoScrollRef.current) latchFollow(distanceFromBottom);
      }
    };

    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    container.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("keydown", handleKeyDown);
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("keydown", handleKeyDown);
      container.removeEventListener("scroll", handleScroll);
      window.clearTimeout(suppressSettleTimer);
    };
  }, [viewMode, id, latchFollow, unlatch, isEmbedded]);

  // ── Auto-mark chat as read when user has scrolled to the bottom ──
  // Uses IntersectionObserver on bottomRef (the sentinel div at the end of
  // the message list). When the sentinel is visible inside the scroll
  // container the user has seen the latest message, so we fire a debounced
  // markAsRead call. The 2-second debounce batches rapid triggers that
  // occur during auto-scroll / streaming.
  const debouncedMarkAsRead = useDebouncedCallback(
    useCallback(() => {
      if (id) markAsRead(id).catch(() => {});
    }, [id]),
    2000,
  );

  useEffect(() => {
    const bottom = bottomRef.current;
    const container = chatContainerRef.current;
    if (!id || !bottom || !container) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          debouncedMarkAsRead();
        }
      },
      { root: container, threshold: 1.0 },
    );

    observer.observe(bottom);

    return () => {
      observer.disconnect();
      debouncedMarkAsRead.cancel();
    };
  }, [id, debouncedMarkAsRead]);

  /**
   * Which shape the new-chat launchpad is taking. Asked once, here, because
   * two siblings need the same answer and neither can see the other — the
   * launchpad draws it, and the nav below decides whether to draw a Commands
   * pill against it. See `launchpadMode`.
   */
  const launchpadCardMode = launchpadMode(resolvedFavorites, allSlashCommands);

  // Pre-populate prompt input when navigating from a draft in staging
  useEffect(() => {
    const draft = routerDraftRef.current;
    const draftImages = draft?.images ?? [];
    if (draft && promptInputSetValue && (draftImages.length === 0 || promptInputAddImages)) {
      promptInputSetValue(draft.user_message);
      // Back as Files, so the send that follows is the ordinary one: the
      // composer uploads them exactly as it would freshly attached images.
      if (draftImages.length > 0) {
        const generation = ++draftRestoreGenerationRef.current;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DRAFT_RESTORE_TIMEOUT_MS);
        openDraftRef.current = {
          key: undefined,
          abort: () => {
            clearTimeout(timer);
            controller.abort();
          },
        };
        setDraftRestore({ settled: false, restored: new Map(), unrestored: draftImages });
        // Timed out or aborted images reject like failed ones, so they land
        // in `unrestored` and the keep-the-draft path takes over.
        void fetchDraftImages(draftImages, controller.signal).then((results) => {
          clearTimeout(timer);
          if (generation !== draftRestoreGenerationRef.current) return;
          const restored = new Map<File, QueueItemImage>();
          const unrestored: QueueItemImage[] = [];
          results.forEach((result, i) => (result.status === "fulfilled" ? restored.set(result.value, draftImages[i]) : unrestored.push(draftImages[i])));
          if (restored.size > 0) promptInputAddImages?.([...restored.keys()]);
          if (unrestored.length > 0) {
            setNetworkError(
              `Couldn't restore ${unrestored.length === draftImages.length ? "this draft's images" : `${unrestored.length} of this draft's ${draftImages.length} images`}. ` +
                "The draft keeps them, and sending won't delete it.",
            );
          }
          setDraftRestore({ settled: true, restored, unrestored });
        });
      } else {
        openDraftRef.current = { key: undefined, abort: () => {} };
      }
      routerDraftRef.current = undefined;
      // Clean draft from router state so back/forward doesn't re-apply
      const { draft: _, ...rest } = (location.state ?? {}) as Record<string, unknown>;
      navigate(collapseLeadingSlashes(location.pathname) + location.search, { replace: true, state: Object.keys(rest).length > 0 ? rest : undefined });
    }
  }, [promptInputSetValue, promptInputAddImages, navigate, location.state, location.pathname, location.search]);

  // Leaving the draft's view — another chat, another compose screen, or
  // /chat/new → /chat/new — lets go of the draft: its restore is cancelled and
  // superseded, the hold comes off, and nothing sent from the next view
  // deletes it. It is still in Staging.
  useEffect(() => {
    const open = openDraftRef.current;
    if (!open) return;
    if (open.key === undefined) {
      open.key = viewKey; // the prefill's own replace
      return;
    }
    if (open.key === viewKey) return;
    open.abort();
    openDraftRef.current = null;
    draftRestoreGenerationRef.current++;
    setDraftRestore(null);
    setActiveDraftId(null);
  }, [viewKey]);
  useEffect(
    () => () => {
      openDraftRef.current?.abort();
      draftRestoreGenerationRef.current++;
    },
    [],
  );

  /**
   * Is the branch box on screen? The one condition, read by everything that
   * depends on it — the render below, the block reason, and whether the config
   * it emitted is sent at all.
   *
   * `branchConfig` is the box's, and only the box's. It is not reset when the
   * folder changes (see the folder effect above): the box is keyed on `folder`,
   * so a folder change remounts it and its mount-time propagate effect emits
   * afresh. What the box cannot do is emit for a folder it is not shown for —
   * a plain directory renders no box at all — so a config from the last folder
   * would otherwise go on riding along, and arrive as a `useWorktree` on
   * somewhere git does not manage. Reading it through this gate is what makes
   * its lifetime the box's lifetime.
   *
   * Which puts the whole weight of "is this config about `folder`" on `info`
   * being about `folder`. It is, in both directions — the folder effect nulls
   * it on the way out and ignores an answer that arrives after a change — and
   * that is load-bearing here rather than incidental: while `info` described
   * the previous directory, this said `true` for a box mounted on the new one.
   */
  const branchBoxShown = !id && !!info?.is_git_repo && !pendingAction;

  /**
   * Why the composer must not send, when it must not.
   *
   * Only ever the branch box, and only while it is on screen: a box that has
   * been unmounted (the folder stopped being a repo, a pending action took
   * over) cannot leave the composer blocked by a name nobody can see to fix.
   */
  const sendBlockedReason =
    branchBoxShown && branchConfig === null
      ? "The branch name above is not one git will accept."
      : (deletedProfileBlockedReason ??
        (!id && profilesStatus === "failed" ? API_PROFILES_FAILED_REASON : !id && !profilesSettled ? "Loading API profiles…" : undefined));

  /**
   * The composer's own block: the page's, plus "this draft's images are still
   * on their way". Until the restore settles the composer holds none of them,
   * so a send would go out without them and a save would record the draft as
   * having none. Kept off `sendBlockedReason` itself, which `handleSend` also
   * applies to callers that aren't sending the composer's contents.
   */
  const draftRestoring = draftRestore !== null && !draftRestore.settled;
  const DRAFT_RESTORING = "Restoring this draft's images…";
  // Ask as aside requests, by the chat they were asked from. While one is out
  // the composer cannot send: its quotes and question are on their way to the
  // aside, and a send would put the same question to this chat as well.
  const [asideInFlightFor, setAsideInFlightFor] = useState<ReadonlySet<string>>(() => new Set());
  const asideInFlightForRef = useRef<ReadonlySet<string>>(asideInFlightFor);
  const asideInFlight = !!id && asideInFlightFor.has(id);
  const ASIDE_IN_FLIGHT = "Asking the aside… this chat can send again once it has started.";
  const composerBlockedReason = sendBlockedReason ?? (draftRestoring ? DRAFT_RESTORING : asideInFlight ? ASIDE_IN_FLIGHT : undefined);

  /**
   * A new chat's worktree being created: from the POST going out until the
   * route answers, which it does only once the checkout is done. Keyed on the
   * request's controller so a later send's bookkeeping never clears it.
   */
  const [worktreeCreation, setWorktreeCreation] = useState<{ startedAt: number; controller: AbortController; trackingId: string } | null>(null);
  /**
   * The send the indicator's Cancel aborted — told apart from every other
   * abort, which keeps nothing — and whether the daemon confirmed that it
   * cancelled a creation, which is the only answer that means no chat exists.
   */
  const cancelledSendRef = useRef<{ controller: AbortController; confirmed: Promise<boolean> } | null>(null);

  /**
   * Put a new chat's first message back in the composer after it failed to
   * become a chat — cancelled, refused, timed out. The composer emptied itself
   * on send, and the in-flight bubble that showed the text is dropped on
   * failure, so without this the prompt is simply gone.
   *
   * Through the "new" composer slot rather than only the setter: the send
   * paused that slot, and un-pausing reloads the composer from it, which would
   * otherwise land after the setter and empty it again. The setter is for the
   * hold that outlives the send (an opened Staging draft), where nothing
   * reloads. Images go straight back; the reload leaves them alone.
   */
  const restoreNewChatComposer = useCallback(
    (prompt: string, images?: File[]) => {
      saveComposerDraft(NEW_CHAT_DRAFT_KEY, prompt);
      promptInputSetValue?.(prompt);
      if (images?.length) promptInputAddImages?.(images);
    },
    [promptInputSetValue, promptInputAddImages],
  );

  const cancelWorktreeCreation = useCallback(() => {
    if (!worktreeCreation) return;
    const { controller, trackingId } = worktreeCreation;
    // The stop is what reaches the daemon: it kills git and removes the
    // half-made worktree. Aborting the request alone would not — the route
    // deliberately finishes a creation the client merely walked away from.
    const confirmed = stopChat(trackingId).then(
      ({ stopped, phase }) => {
        if (stopped && phase === "creation") return true;
        // Too late. Either the chat's run was stopped (it had started), or there
        // was nothing left to stop (it started and is running). Either way the
        // chat exists, and its prompt with it — putting it back here would
        // invite sending it twice.
        setNetworkError(
          stopped
            ? "The chat had already started, so its run was stopped instead — it is in the sidebar."
            : "The worktree finished before the cancel arrived, so the chat may have started anyway — check the sidebar.",
        );
        return false;
      },
      () => {
        setNetworkError("Could not cancel worktree creation — the chat may still start. Check the sidebar.");
        return false;
      },
    );
    cancelledSendRef.current = { controller, confirmed };
    controller.abort();
    setWorktreeCreation(null);
  }, [worktreeCreation]);

  /**
   * An opened Staging draft has just gone out (sent, or held by Enqueue
   * Send): retire it — deleted, unless it went without images it still
   * lists (a restore that couldn't fetch them), in which case it stays in
   * Staging rather than taking those references with it — and let go of it.
   */
  const retireOpenDraft = useCallback(() => {
    if (!activeDraftId) return;
    if (!draftRestore || (draftRestore.settled && draftRestore.unrestored.length === 0)) {
      deleteDraft(activeDraftId).catch(() => {});
    }
    openDraftRef.current = null;
    setActiveDraftId(null);
    setDraftRestore(null);
    onChatListRefreshRef.current?.();
  }, [activeDraftId, draftRestore]);

  // Bumped by every send. A run's terminal refetch (message_complete /
  // message_error) captures it when the event arrives and drops its answer if
  // a send has happened since: that answer is the finished run's transcript,
  // and written after a Continue it would put the "Session was interrupted."
  // notice back under the new run and take over the transcript it streams.
  const sendGenerationRef = useRef(0);
  // useStopController's cancelPendingStop, for handleSend, which is defined
  // before the hook is called.
  const cancelPendingStopRef = useRef<() => void>(() => {});

  const handleSend = useCallback(
    /**
     * `notFromComposer` marks a send that isn't the composer's contents — the
     * canned plan-review replies. Those don't carry an opened draft's text or
     * images, so they are neither held for its restore nor allowed to retire it.
     *
     * `onRefused` runs when the send failed outright — the route refused it or
     * the request never got an answer — so a caller that took something out of
     * the page for it (the quote tray) can put it back.
     */
    async (prompt: string, images?: File[], { notFromComposer = false, onRefused }: { notFromComposer?: boolean; onRefused?: () => void } = {}) => {
      // The composer greys Send out for this, so reaching here means some other
      // caller (a plan-review auto-reply, a retry) got in. Bail before the
      // in-flight bubble and the streaming flag, because there is no config to
      // send: the alternative is posting the last *valid* one, which is the
      // name the user abandoned on the way to this one.
      // Nothing was sent: a caller that took the message from somewhere (a
      // held message taken back for Send now) gets it handed back.
      if (sendBlockedReason) {
        onRefused?.();
        return;
      }
      // Sending a message re-latches auto-scroll so the user sees their
      // message and the response, even if they had scrolled up
      suppressRelatchRef.current = false;
      latchNow();
      // Show the user's message immediately, appended to any earlier ones the
      // transcript hasn't caught up with — sending again mid-run must not
      // erase the message that started the run.
      setInFlightMessages((prev) => [
        ...prev,
        {
          key: nextInFlightKey(),
          text: prompt,
          imageUrls: (images ?? []).filter((f) => isImageAttachmentType(f.type)).map((f) => URL.createObjectURL(f)),
          fileNames: (images ?? []).filter((f) => !isImageAttachmentType(f.type)).map((f) => f.name),
          // Only user entries after this many can be its persisted copy (see
          // visibleInFlight). Known only when the transcript on screen is this
          // chat's; a new chat has none yet.
          ...(!id ? { afterUserEntries: 0 } : messagesRef.current.for === id && { afterUserEntries: userEntryCount(messagesRef.current.messages) }),
        },
      ]);
      setNetworkError(null); // Clear any previous network errors
      streamCompletedRef.current = false; // Reset so new message can stream
      suppressReconnectAfterStopRef.current = false; // A new run supersedes any stop we're still settling
      cancelPendingStopRef.current(); // ...including its delayed resync, which would write the stopped run's transcript over this one
      sendGenerationRef.current++; // ...and the terminal refetch of the run it follows (see sendGenerationRef)
      // This send just cancelled the previous run's pending resyncs. If the
      // route then refuses it, nothing else will refetch: without this the
      // transcript would sit at the stopped run's partial streamed state (and
      // the chat record without its Stop) until a reload. Under the generation
      // current at the refusal, so a newer send still wins.
      const resyncAfterRefusal = () => {
        if (!id) return;
        const generation = sendGenerationRef.current;
        const current = () => currentIdRef.current === id && sendGenerationRef.current === generation;
        getChat(id)
          .then((chatData) => {
            if (current()) setChat(chatData);
          })
          .catch(() => {});
        getMessages(id)
          .then((msgs) => {
            if (current()) setMessages(Array.isArray(msgs) ? msgs : []);
          })
          .catch(() => {});
      };
      resetReconnectBackoff(); // ...and any failures to attach to the old one
      shownStreamErrorRef.current = null; // ...and the old run's error

      // If there's already a streaming connection, stop it first
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }

      setStreaming(true);
      const controller = new AbortController();
      abortRef.current = controller;
      // Whether the route has answered. Before it has, a new chat's failure
      // means no chat exists and the prompt has to go back; after, it is a
      // stream breaking under a chat that does, which keeps its own copy.
      let answered = false;

      try {
        let res: Response;

        if (!id) {
          // NEW CHAT MODE: POST to /api/chats/new/message
          // The browser's recent list belongs to General (the fallback); any
          // other space's list is recorded server-side on the chat's space.
          if (writesBrowserFallback({ enabled: spacesEnabled, spaceId: newChatSpaceId, liveSpaceCount })) addRecentDirectory(folder);

          // Stamp the compose screen this send came from before the first
          // await, so `chat_created` can tell "still waiting here" from "moved
          // on". Read after the image upload it would record wherever the user
          // had wandered to during a slow upload — i.e. it would compare the
          // destination against itself, exactly in the window the check exists
          // to cover.
          newChatOriginKeyRef.current = locationKeyRef.current;

          // Upload images before creating the chat (no chatId yet)
          let imageIds: string[] = [];
          if (images && images.length > 0) {
            try {
              const uploadResult = await uploadImagesOnly(images);
              assertAllUploaded(uploadResult);
              imageIds = (uploadResult.images ?? []).map((img) => img.id);
            } catch (error) {
              // A refused upload (a quota, too many at once) is not sent
              // without its attachments: the prompt goes back with the reason.
              console.error("Image upload error:", error);
              if (!notFromComposer) restoreNewChatComposer(prompt, images);
              onRefused?.();
              setNetworkError(uploadErrorMessage(error));
              resyncAfterRefusal();
              return;
            }
          }

          // Temp session key so the run is stoppable during the window before
          // chat_created arrives — until then there's no chat id to address,
          // and aborting this fetch alone would leave the run alive on the
          // server with no way to reach it. Generated without `crypto.randomUUID`,
          // which insecure origins (plain HTTP on a LAN IP or tunnel host) don't
          // expose at all.
          const clientTrackingId = newChatTrackingId();
          tempChatIdRef.current = clientTrackingId;

          const requestBody: any = {
            folder,
            prompt,
            defaultPermissions: normalizePermissions(chatPermissions || defaultPermissions || getLocalDefaultPermissions()),
            maxTurns: getMaxTurns(),
            clientTrackingId,
          };
          if (imageIds.length > 0) {
            requestBody.imageIds = imageIds;
          }
          if (activePluginIds.length > 0) {
            requestBody.activePlugins = activePluginIds;
          }
          if (
            branchBoxShown &&
            branchConfig &&
            (branchConfig.baseBranch || branchConfig.newBranch || branchConfig.useWorktree || branchConfig.autoCreateBranch)
          ) {
            requestBody.branchConfig = {
              ...branchConfig,
              ...(forceBranchChangeRef.current && { forceBranchChange: true }),
            };
          }
          if (agentSystemPrompt) {
            requestBody.systemPrompt = agentSystemPrompt;
          }
          if (agentAlias) {
            requestBody.agentAlias = agentAlias;
          }
          if (newChatProvider && newChatProvider !== "claude-code") {
            requestBody.provider = newChatProvider;
          }
          const newChatSelectedEffort = pendingEffort !== null ? pendingEffort : newChatEffort;
          if (newChatSelectedEffort && ["codex", "pi"].includes(newChatProvider ?? "")) {
            requestBody.effort = newChatSelectedEffort;
          }
          // Model applies to every provider — an Anthropic model alias/ID for
          // claude-code, that harness's own id otherwise. Prefer the composer's
          // staged pick (pendingModel) over the New Chat panel's forwarded
          // value, so a model chosen in the composer actually takes effect.
          // `pendingModel === ""` is a deliberate "use the global default";
          // `null` means "no composer edit" → fall back to the panel value.
          const newChatSelectedModel = pendingModel ?? newChatModel;
          if (newChatSelectedModel) {
            requestBody.model = newChatSelectedModel;
          }
          // Always explicit once the listing has loaded: the server's active
          // profile is never picked silently for a chat the UI shows on another.
          const newChatSelectedProfile = pendingApiProfile ?? newChatApiProfile ?? (profileListing ? currentApiProfile : undefined);
          if (newChatSelectedProfile) {
            requestBody.apiProfile = newChatSelectedProfile;
          }
          if (newChatRequireCompletion === true) {
            requestBody.requireExplicitCompletion = true;
          }
          if (newChatModelReview === true) {
            requestBody.modelReview = true;
          }
          if (newChatSpaceId) {
            requestBody.spaceId = newChatSpaceId;
          }
          if (newChatParentId) {
            requestBody.parentChatId = newChatParentId;
            if (newChatParentAnswers === true) {
              requestBody.parentAnswers = true;
            }
            // "user" is the default, so only a parent-routed choice is sent.
            if (newChatQuestionRouting && normalizeQuestionRouting(newChatQuestionRouting) !== "user") {
              requestBody.questionRouting = normalizeQuestionRouting(newChatQuestionRouting);
            }
          }
          // The route answers only once the worktree exists, so the wait for
          // the response *is* the checkout — long enough on a big repository
          // to need saying, and to need a way out.
          if (requestBody.branchConfig?.useWorktree) setWorktreeCreation({ startedAt: Date.now(), controller, trackingId: clientTrackingId });
          try {
            res = await fetch("/api/chats/new/message", {
              method: "POST",
              headers: { "Content-Type": "application/json", ...handshakeHeaders() },
              credentials: "include",
              body: JSON.stringify({ ...requestBody, chatView: originatingChatView() }),
              signal: controller.signal,
            });
          } finally {
            setWorktreeCreation((current) => (current?.controller === controller ? null : current));
          }
          answered = true;
        } else {
          // EXISTING CHAT MODE: POST to /api/chats/:id/message
          // Handle image upload first if images are provided
          let imageIds: string[] = [];
          setUploadError((current) => (current?.chatId === id ? null : current));
          if (images && images.length > 0) {
            try {
              const uploadResult = await uploadImages(id, images);
              assertAllUploaded(uploadResult);
              imageIds = (uploadResult.images ?? []).map((img) => img.id);
            } catch (error) {
              // Refused (a quota, too many at once): nothing is sent without
              // its attachments, and both go back into an empty composer.
              console.error("Image upload error:", error);
              if (!notFromComposer) {
                promptInputSetValue?.((current) => (current === "" ? prompt : current));
                if (images.length) promptInputAddImages?.(images);
              }
              onRefused?.();
              setUploadError({ chatId: id, message: uploadErrorMessage(error) });
              resyncAfterRefusal();
              return;
            }
          }

          if (chat?.folder) {
            addRecentDirectory(chat.displayFolder || chat.folder);
          }

          const body: any = { prompt, maxTurns: getMaxTurns() };
          if (imageIds.length > 0) {
            body.imageIds = imageIds;
          }
          if (activePluginIds.length > 0) {
            body.activePlugins = activePluginIds;
          }
          if (acknowledgeBranchDriftRef.current) {
            body.acknowledgeBranchDrift = true;
          }
          // Per-chat model override staged from the composer-side toggle.
          // Applies to both providers — an OR slug/alias or an Anthropic
          // model alias/ID for claude-code chats.
          // `pendingModel === ""` is a deliberate clear (revert to global
          // default); only `null` means "no change."
          if (pendingModel !== null) {
            body.model = pendingModel;
          }
          // The profile this tab shows as the chat's current one, as a guard
          // (expectedApiProfile): the daemon refuses, before anything runs,
          // if the chat was switched elsewhere since this tab read it. A
          // switch is sent (apiProfile) only when the user staged one. Only an
          // older daemon (no profiles at all) gets neither.
          const guardsProfile = profilesStatus !== "unsupported";
          Object.assign(body, apiProfileGuard(guardsProfile ? currentApiProfile : null));
          const sentApiProfile = pendingApiProfile;
          if (sentApiProfile !== null) {
            body.apiProfile = sentApiProfile;
          }
          // Per-chat reasoning effort. Same tri-state semantics as model:
          // `null` skips the field; `undefined` sends "" (clear override);
          // an EffortLevel sends the level.
          if (pendingEffort !== null && ["codex", "pi"].includes(chatProvider)) {
            body.effort = pendingEffort ?? "";
          }

          res = await fetch(`/api/chats/${id}/message`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...handshakeHeaders() },
            credentials: "include",
            body: JSON.stringify({ ...body, chatView: originatingChatView() }),
            signal: controller.signal,
          });
          answered = true;
          if (res.ok) setProfileNotice((current) => (current?.chatId === id ? null : current));
          // Accepted: the server has stored the profile the send carried. Show
          // it now (the staged switch is applied, so the chip and the hold
          // block clear for this very run), then confirm from the server.
          if (res.ok && sentApiProfile !== null) {
            const sentForId = id;
            setChat((current) => (current && current.id === sentForId ? withApiProfileId(current, sentApiProfile) : current));
            if (pendingApiProfile !== null) setPendingApiProfile((staged) => (staged === pendingApiProfile ? null : staged));
            refreshChatMetaRef.current(sentForId);
          }
        }

        // If this message came from a draft, retire the draft now that it's
        // been sent (see retireOpenDraft for when it is kept).
        if (res.ok && !notFromComposer) retireOpenDraft();

        if (!res.ok || !res.body) {
          const errorData = await res.json().catch(() => ({}));

          // Intercept 409: uncommitted changes block branch switch
          if (res.status === 409 && errorData.error === "uncommitted_changes") {
            setBranchChangeConfirm({
              isOpen: true,
              prompt,
              images,
              onRefused,
              notFromComposer,
              message: errorData.message || "There are uncommitted changes that would be affected by this branch switch.",
            });
            setStreaming(false);
            clearInFlightMessages();
            resyncAfterRefusal();
            return;
          }

          // The chat was switched to another profile elsewhere since this tab
          // read it (expectedApiProfile): nothing ran. Re-read the chat so the
          // header shows its profile, say so, and keep the message for a
          // deliberate fresh send.
          if (id && (errorData.code === API_PROFILE_CHANGED || errorData.code === API_PROFILE_CONTAINED)) {
            const refusedForId = id;
            if (!notFromComposer) promptInputSetValue?.((current) => (current === "" ? prompt : current));
            onRefused?.();
            setProfileNotice({ chatId: refusedForId, message: apiProfileRefusalText(errorData) });
            refreshChatMetaRef.current(refusedForId);
            setStreaming(false);
            clearInFlightMessages();
            resyncAfterRefusal();
            return;
          }

          // Intercept 409: branch changed externally since last message
          if (res.status === 409 && errorData.error === "branch_drift") {
            setBranchDriftConfirm({
              isOpen: true,
              prompt,
              images,
              onRefused,
              notFromComposer,
              message: errorData.message || "The branch has changed since your last message.",
            });
            setStreaming(false);
            clearInFlightMessages();
            resyncAfterRefusal();
            return;
          }

          // A new chat that was refused (a worktree that timed out, a branch
          // git would not make) never became one: its text goes back.
          if (!id && !notFromComposer) restoreNewChatComposer(prompt, images);
          onRefused?.();
          setNetworkError(errorData.error || "Failed to send message");
          setStreaming(false);
          clearInFlightMessages();
          resyncAfterRefusal();
          return;
        }

        await readSSE(res.body, controller.signal);
      } catch (err: any) {
        // Deliberately no `onRefused` on an AbortError: an abort (Stop, a newer
        // send, leaving the chat) can't tell whether the daemon got the message.
        if (err.name !== "AbortError") {
          if (!id && !answered && !notFromComposer) restoreNewChatComposer(prompt, images);
          if (!answered) onRefused?.();
          setNetworkError("network error");
          setStreaming(false);
          clearInFlightMessages(); // Drop optimistic bubbles on error
          resyncAfterRefusal();
        } else if (cancelledSendRef.current?.controller === controller && !answered) {
          // The indicator's Cancel, before the route answered. The prompt goes
          // back only once the daemon confirms it cancelled the creation — a
          // stop that landed too late means the chat exists. `finally` below
          // settles streaming and the bubble.
          const { confirmed } = cancelledSendRef.current;
          cancelledSendRef.current = null;
          // The wait for the stop is a round trip, so check again after it: put
          // back only into the screen this send came from (no navigation, no
          // newer send has taken `abortRef`), and only into an empty composer —
          // never over text written meanwhile, by another tab sharing the "new"
          // slot or anything else.
          const restorable = (await confirmed) && !notFromComposer && abortRef.current === controller && getComposerDraft(NEW_CHAT_DRAFT_KEY) === "";
          if (restorable) restoreNewChatComposer(prompt, images);
        }
      } finally {
        // Only stop streaming if this is still the current request
        if (abortRef.current === controller) {
          setStreaming(false);
          clearInFlightMessages(); // Drop optimistic bubbles when done
          abortRef.current = null;
        }
      }
    },
    [
      id,
      folder,
      defaultPermissions,
      chatPermissions,
      agentSystemPrompt,
      agentAlias,
      newChatProvider,
      newChatEffort,
      newChatModel,
      newChatApiProfile,
      newChatRequireCompletion,
      newChatModelReview,
      newChatParentAnswers,
      newChatSpaceId,
      liveSpaceCount,
      pendingModel,
      pendingEffort,
      pendingApiProfile,
      profilesStatus,
      currentApiProfile,
      chatProvider,
      readSSE,
      resetReconnectBackoff,
      activePluginIds,
      chat,
      branchConfig,
      branchBoxShown,
      sendBlockedReason,
      retireOpenDraft,
      restoreNewChatComposer,
      promptInputSetValue,
      promptInputAddImages,
      setMessages,
    ],
  );

  // Keep ref in sync so readSSE can call handleSend without stale closure
  handleSendRef.current = handleSend;

  // ── Select & quote ─────────────────────────────────────────────────────
  // Text selected inside one quotable bubble gets a floating Quote / Ask bar
  // (MessageQuoteSelection, rendered below); quotes wait in a per-chat tray
  // above the composer and go out, as blockquotes, ahead of the next message
  // typed there.
  const quoteTray = useQuoteTray(id);
  const [focusComposer, setFocusComposer] = useState<(() => void) | null>(null);

  // ── Aside panel ────────────────────────────────────────────────────────
  // `?aside=<chatId>` opens that aside beside this chat, in a second, embedded
  // Chat (see EmbeddedChatOptions). The URL is the state: reload keeps it,
  // a link to it opens it, and leaving the chat closes it. Opening pushes an
  // entry (marked in its state), so Back closes the panel; closing pops that
  // entry when it is ours, and otherwise just drops the param. Switching
  // between asides replaces. Never in the embedded chat itself.
  const asideId = !embedded && id ? searchParams.get(ASIDE_PARAM) : null;
  const locationRef = useRef(location);
  locationRef.current = location;
  // The panel's own navigation has landed: later entry changes are not its.
  useEffect(() => {
    panelNavTargetRef.current = null;
  }, [location.key]);
  /** Navigate for the panel, announcing it so the view (and its draft, staged model…) carries over. */
  const panelNavigate = useCallback((search: string, options: { replace?: boolean; state?: unknown }) => {
    const loc = locationRef.current;
    panelNavTargetRef.current = search;
    navigateRef.current({ pathname: collapseLeadingSlashes(loc.pathname), search }, options);
  }, []);
  /** An aside this page just started: its embedded chat reads the transcript once its stream attaches. */
  const [freshAsideId, setFreshAsideId] = useState<string | null>(null);
  /**
   * The open aside, and the tree request it has to be judged by: only a tree
   * asked for AFTER it opened can say it is not this chat's aside (an aside
   * just created is in no earlier one). Until then it is pending, not invalid.
   */
  const asideOpenRef = useRef<{ chatId: string; afterSeq: number } | null>(null);
  /** Where focus goes back to when the panel closes — the control that opened it, when that was a menu row about to vanish. */
  const asideReturnFocusRef = useRef<HTMLElement | null>(null);
  /** Set while a close is popping the history entry, so a second close (a double click, Escape and click) does not pop twice. */
  const asideClosingRef = useRef(false);
  const openAside = useCallback(
    (chatId: string, { fresh = false, returnFocus }: { fresh?: boolean; returnFocus?: HTMLElement | null } = {}) => {
      const loc = locationRef.current;
      const query = new URLSearchParams(loc.search);
      const switching = query.has(ASIDE_PARAM);
      if (query.get(ASIDE_PARAM) === chatId) return;
      if (fresh) setFreshAsideId(chatId);
      // The control that asked, whatever it was — read now, before the
      // panel's composer takes focus. A menu row passes its trigger instead.
      const active = document.activeElement;
      asideReturnFocusRef.current = returnFocus ?? (active instanceof HTMLElement && active !== document.body ? active : null);
      asideOpenRef.current = { chatId, afterSeq: treeRequestSeqRef.current };
      query.set(ASIDE_PARAM, chatId);
      const state = (loc.state ?? {}) as Record<string, unknown>;
      panelNavigate(`?${query}`, switching ? { replace: true, state: loc.state } : { state: { ...state, asidePanelPushed: true } });
    },
    [panelNavigate],
  );
  /** Drop the param in place — for an aside that turned out not to be one, where a pop could land anywhere. */
  const dropAsideParam = useCallback(() => {
    const loc = locationRef.current;
    const query = new URLSearchParams(loc.search);
    query.delete(ASIDE_PARAM);
    const search = query.toString();
    const { asidePanelPushed: _, ...state } = (loc.state ?? {}) as Record<string, unknown>;
    panelNavigate(search ? `?${search}` : "", { replace: true, state: Object.keys(state).length > 0 ? state : undefined });
  }, [panelNavigate]);
  const closeAside = useCallback(() => {
    if (asideClosingRef.current) return;
    const loc = locationRef.current;
    if (!new URLSearchParams(loc.search).has(ASIDE_PARAM)) return;
    if ((loc.state as { asidePanelPushed?: boolean } | null)?.asidePanelPushed) {
      asideClosingRef.current = true;
      navigateRef.current(-1);
      return;
    }
    dropAsideParam();
  }, [dropAsideParam]);
  // A close has landed (or the param changed some other way): closable again.
  // And with the panel closed, the open record goes: a Forward back to it is
  // judged again by a fresh tree, not waved through on the old one.
  useEffect(() => {
    asideClosingRef.current = false;
    if (!asideId) asideOpenRef.current = null;
  }, [asideId]);
  /** The open aside was replaced (continue-from, compress, rerun in the panel): show its replacement. */
  const replaceAside = useCallback(
    (newChatId: string) => {
      const loc = locationRef.current;
      const query = new URLSearchParams(loc.search);
      query.set(ASIDE_PARAM, newChatId);
      asideOpenRef.current = { chatId: newChatId, afterSeq: treeRequestSeqRef.current };
      panelNavigate(`?${query}`, { replace: true, state: loc.state });
      if (id) fetchChatTree(id);
    },
    [id, fetchChatTree, panelNavigate],
  );
  // An aside opened some other way (a link, a reload, Back/Forward): judge it
  // by the next tree, and ask for that tree now rather than on the next tick.
  useEffect(() => {
    if (!asideId || !id) return;
    if (asideOpenRef.current?.chatId === asideId) return;
    asideOpenRef.current = { chatId: asideId, afterSeq: treeRequestSeqRef.current };
    fetchChatTree(id);
  }, [asideId, id, fetchChatTree]);

  // This chat's asides, from the parentage tree (the embedded chat has none
  // to show: asides of asides are not offered).
  const asides = useMemo(() => (isEmbedded ? asidesOf(null) : asidesOf(chatTree)), [isEmbedded, chatTree]);
  const openAsideEntry = asideId ? asides.find((a) => a.chatId === asideId) : undefined;
  // `?aside=` names a chat; it is only shown as this chat's aside once a tree
  // asked for after it opened lists it as one — a direct, unarchived aside of
  // this chat. Not this chat itself, not an unrelated chat, not one archived
  // or split off while open: those close. Nor one whose tree, asked for after
  // it opened, failed or came back empty: no answer is not a yes. Only no
  // answer YET is pending: the panel stays.
  const openRecord = asideOpenRef.current?.chatId === asideId ? asideOpenRef.current : null;
  const treeAfterOpen = !!openRecord && !!chatTreeState && chatTreeState.chatId === id && chatTreeState.seq > openRecord.afterSeq ? chatTreeState : null;
  const failureAfterOpen =
    !!openRecord &&
    !!chatTreeFailure &&
    chatTreeFailure.chatId === id &&
    chatTreeFailure.seq > openRecord.afterSeq &&
    chatTreeFailure.seq > (treeAfterOpen?.seq ?? -1);
  const asideInvalid = !!asideId && (asideId === id || failureAfterOpen || (!!treeAfterOpen && !openAsideEntry));
  // Closed the way it came: a pushed entry is popped (no duplicate /chat/X
  // entry left behind), anything else drops the param in place.
  useEffect(() => {
    if (asideInvalid) closeAside();
  }, [asideInvalid, closeAside]);
  // The embedded chat's options, kept identity-stable: they are its props
  // (it is memoized), and a new object on every main-chat render — the main
  // chat re-renders on every streamed frame — would re-render the whole aside
  // and, through its effects, re-subscribe its scroll and key listeners.
  const asideTitle = openAsideEntry?.title;
  const asideConfirmed = !!openAsideEntry;
  const asideFresh = !!asideId && freshAsideId === asideId;
  const embeddedOptions = useMemo<EmbeddedChatOptions | null>(
    () =>
      id && !isEmbedded
        ? {
            mainChatId: id,
            // Not until a tree confirms it is this chat's aside: a reply
            // from any other chat is not an "Aside reply" of this one.
            insertIntoMain: asideConfirmed,
            refetchOnAttach: asideFresh,
            onReplaced: replaceAside,
            title: (
              <>
                <MessageSquareQuote size={16} aria-hidden style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                <span style={{ fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={asideTitle}>
                  {asideTitle ?? "Aside"}
                </span>
              </>
            ),
            actions: (
              <button
                type="button"
                onClick={closeAside}
                title="Close aside (Esc)"
                aria-label="Close aside"
                style={{
                  background: "var(--bg-secondary)",
                  color: "var(--text)",
                  padding: 8,
                  borderRadius: 6,
                  border: "1px solid var(--border)",
                  cursor: "pointer",
                  display: "flex",
                }}
              >
                <X size={14} />
              </button>
            ),
          }
        : null,
    [id, isEmbedded, asideConfirmed, asideFresh, replaceAside, asideTitle, closeAside],
  );

  // Emphasis: the asides whose chip or list row is hovered or focused, else
  // the one open in the panel.
  const [hoveredAsides, setHoveredAsides] = useState<readonly string[] | null>(null);
  // A hover left over from the chat just left is not about this one.
  useEffect(() => setHoveredAsides(null), [id]);
  const emphasizedAsides = useMemo(() => (hoveredAsides && hoveredAsides.length > 0 ? hoveredAsides : asideId ? [asideId] : []), [hoveredAsides, asideId]);
  const highlightRanges = useAsideHighlights({
    containerRef: chatContainerRef,
    messages,
    asides,
    activeIds: emphasizedAsides,
    enabled: !embedded && viewMode === "chat",
  });
  const asideActions = useMemo<AsideActions>(
    () => ({
      openAside: (chatId, opts) => openAside(chatId, { returnFocus: opts?.returnFocus }),
      openAsideId: asideId && !asideInvalid ? asideId : null,
      closeAside,
      emphasizeAsides: setHoveredAsides,
    }),
    [openAside, closeAside, asideId, asideInvalid],
  );
  // A plain click on highlighted text opens its aside. Not one that is part of
  // selecting text: the press that clears an existing selection (judged at
  // pointer-down — by the click the selection is already gone), a drag, or a
  // double/triple click selecting a word or line. Nor one on a control.
  //
  // Browsers report a double click as a click with detail 1 and then one with
  // detail 2, so the first cannot know yet: the open waits out the
  // double-click interval, and a second press inside it cancels it.
  // Subscribed on whether there are asides at all, not on the `asides` array:
  // the tree is refetched (a new array) on metadata ticks, and re-subscribing
  // would drop a recorded press or cancel an open waiting out the interval.
  // The painted ranges are read through their ref, the opener through this one.
  const openAsideRef = useRef(openAside);
  openAsideRef.current = openAside;
  const hasAsides = asides.length > 0;
  useEffect(() => {
    const container = chatContainerRef.current;
    if (isEmbedded || viewMode !== "chat" || !container || !hasAsides) return;
    let press: { x: number; y: number; hadSelection: boolean } | null = null;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const cancelPending = () => {
      if (pending) clearTimeout(pending);
      pending = null;
    };
    const onDown = (e: MouseEvent) => {
      // A second press while an open is waiting: it was a double click.
      cancelPending();
      const selection = window.getSelection();
      press = { x: e.clientX, y: e.clientY, hadSelection: !!selection && !selection.isCollapsed };
    };
    const onClick = (e: MouseEvent) => {
      const down = press;
      press = null;
      if (e.detail > 1) {
        cancelPending();
        return;
      }
      if (e.button !== 0 || e.defaultPrevented) return;
      if (!down || down.hadSelection || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      if (e.target instanceof Element && e.target.closest("button, a, input, textarea, select, [role='menu']")) return;
      const hit = asideAtPoint(highlightRanges.current, e.clientX, e.clientY);
      if (!hit) return;
      cancelPending();
      pending = setTimeout(() => {
        pending = null;
        // A selection made meanwhile (the double click's word) wins too.
        const now = window.getSelection();
        if (now && !now.isCollapsed) return;
        openAsideRef.current(hit);
      }, HIGHLIGHT_CLICK_DELAY_MS);
    };
    container.addEventListener("mousedown", onDown);
    container.addEventListener("click", onClick);
    return () => {
      cancelPending();
      container.removeEventListener("mousedown", onDown);
      container.removeEventListener("click", onClick);
    };
  }, [isEmbedded, viewMode, hasAsides, highlightRanges]);

  // The mobile sheet covers the main chat; nothing under it may take focus or
  // be read out (React 18 has no `inert` prop, so it is set directly).
  const pageLayoutRef = useRef<HTMLDivElement>(null);
  // Where the bar hands focus on close when the message's speaker is off screen (desktop only; see ReadAloudPlayer).
  const getReadAloudComposer = useCallback(() => pageLayoutRef.current?.querySelector<HTMLElement>("[data-composer] textarea:not([disabled])") ?? null, []);
  const sheetOpen = !embedded && isMobile && !!asideId && !asideInvalid;
  useEffect(() => {
    const el = pageLayoutRef.current;
    if (!el) return;
    if (sheetOpen) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }, [sheetOpen]);

  // ── Insert into main chat ──────────────────────────────────────────────
  // In the panel: an aside's reply, quoted into the main chat's tray. It
  // waits there like any quote, for the main composer's next send.
  const mainChatId = embedded?.mainChatId;
  const handleInsertIntoMain = useCallback(
    (message: ParsedMessage) => {
      if (!mainChatId || !id) return false;
      const quote = quoteFromAsideReply(message, id);
      return quote ? addQuote(mainChatId, quote) : false;
    },
    [mainChatId, id],
  );

  // ── Ask as aside ───────────────────────────────────────────────────────
  // The tray's quotes plus the composer's question (and attachments) become a
  // side question in a child chat (POST /chats/:id/fork, kind aside), started
  // at once; it then opens in the aside panel beside this chat, which stays as
  // it was. With quotes it forks at the latest quote; with none it forks at
  // this chat's newest message, as the daemon reads it (`forkAtLatest`).
  // Nothing leaves the tray or the composer until the aside exists, so a
  // refusal has nothing to restore: the quotes, the question and the
  // attachments are still where they were. In-flight state and errors are the
  // originating chat's (`asideInFlightFor`, `asideError`), never shown on
  // another.
  //
  // Only the tray's own quotes go: a passage inserted from an aside's reply
  // has no point in this transcript for an aside to fork at. It stays in the
  // tray for the next ordinary send.
  //
  // Two callers, one contract (on `handleAskAside` below): the tray's Ask as
  // aside and the composer's own send-as-aside differ only in where the
  // prompt and files come from.
  const composerSnapshotRef = useRef<(() => ComposerSnapshot) | null>(null);
  const registerComposerSnapshot = useCallback((get: (() => ComposerSnapshot) | null) => {
    composerSnapshotRef.current = get;
  }, []);
  const [asideError, setAsideError] = useState<{ chatId: string; message: string } | null>(null);
  /** Why an Enqueue Send, or an action on a held message, did not go through — shown above the composer. */
  const [heldError, setHeldError] = useState<{ chatId: string; message: string } | null>(null);
  // A slash command runs in this chat and has to lead the prompt to run at
  // all; it is not a question about the quotes. Ask as aside stays disabled
  // while one leads the composer, by the same rule the composer's send uses.
  const [composerLeadsWithCommand, setComposerLeadsWithCommand] = useState(false);
  const isCommandPrompt = useCallback(
    (prompt: string) => leadsWithCommand(prompt, allSlashCommands, commandsLoadedFor === id),
    [allSlashCommands, commandsLoadedFor, id],
  );
  /**
   * Take what a send variant sent out of the composer, once it has gone (an
   * aside, a held message): the text if it still equals `prompt` (trimmed —
   * it went trimmed, and the composer or the stored draft may still hold
   * trailing whitespace), or, if the user has left `chatId`, that chat's
   * saved draft under the same rule; and `files`, by identity, from whichever
   * chat the composer shows now — its attachments are not per chat and go
   * wherever it goes, so a user who moved on would otherwise send them again
   * there. Never anything typed or attached since.
   */
  const clearSentFromComposer = useCallback(
    (chatId: string, prompt: string, files: File[]) => {
      if (currentIdRef.current === chatId) promptInputSetValue?.((current) => (current.trim() === prompt.trim() ? "" : current));
      else if (getComposerDraft(chatId).trim() === prompt.trim()) saveComposerDraft(chatId, "");
      if (files.length > 0) promptInputRemoveImages?.(files);
    },
    [promptInputSetValue, promptInputRemoveImages],
  );

  /**
   * The prompt a composer send puts in this chat: the tray's quotes, if any,
   * as blockquotes ahead of the typed text — and which quotes those were, for
   * the caller to take out of the tray once the message is on its way. None
   * are folded into a slash command, which has to lead the prompt to run at
   * all and is not a question about the quoted text, nor when the send is
   * blocked anyway.
   */
  const foldTrayQuotes = useCallback(
    (chatId: string | undefined, prompt: string): { prompt: string; quotes: readonly MessageQuote[] } => {
      const quotes = chatId ? getQuotes(chatId) : [];
      if (!chatId || quotes.length === 0 || sendBlockedReason || leadsWithCommand(prompt, allSlashCommands, commandsLoadedFor === chatId)) {
        return { prompt, quotes: [] };
      }
      return { prompt: buildQuotedPrompt(quotes, prompt), quotes };
    },
    [sendBlockedReason, allSlashCommands, commandsLoadedFor],
  );

  /**
   * Ask an aside of this chat. The contract, the same for both sources:
   *
   * - **Input.** `readOnly` and `target` (null = same harness as the chat).
   *   `source: "tray"` (or omitted) reads the prompt and files from the
   *   composer's snapshot; `source: "composer"` is handed the prompt and files
   *   the composer would send. The prompt may be empty when there are files.
   * - **Quotes.** The tray's own quotes go, and set the fork point; with none
   *   the aside forks at this chat's latest message. Passages inserted from
   *   an aside never go and stay in the tray; holding only those is refused
   *   from the tray and ignored from the composer.
   * - **Clearing — done here, never by the caller.** Only once the aside
   *   exists, and only what it took: the composer's text if it still equals
   *   the prompt (trimmed), or, if the user has left this chat, its saved
   *   draft under the same rule; the files, by identity, from the composer
   *   wherever it is showing (unless the daemon dropped them, which is then
   *   said); and the quotes, from the tray. On any refusal or failure
   *   nothing is touched. A caller must not clear the composer on any result.
   * - **Result.** "started" or "created" (the aside exists; opened in the
   *   panel if the user is still here), "refused" (the chosen harness/model
   *   was refused), "failed", or "skipped" (nothing sent: no chat, one already
   *   out, a leading slash command, nothing to ask). Why, for "failed" and
   *   most "skipped", is in this chat's `asideError`.
   */
  const handleAskAside = useCallback(
    async (request: AskAsideRequest): Promise<AskAsideResult> => {
      const { readOnly, target } = request;
      if (!id || asideInFlightForRef.current.has(id)) return "skipped";
      const chatId = id;
      // A same-engine aside keeps the chat's profile: not while a switch is staged.
      if ((!target || target.provider === chatProvider) && profileSwitchBlockedRef.current) {
        setAsideError({ chatId, message: profileSwitchBlockedRef.current });
        return "skipped";
      }
      // Another engine, from a named profile: only to a profile the user picked.
      if (target && target.provider !== chatProvider && !target.apiProfile && sourceProfileNameRef.current) {
        setAsideError({ chatId, message: `This chat runs on the ${sourceProfileNameRef.current} API profile: choose the aside's API profile.` });
        return "skipped";
      }
      const fromComposer = request.source === "composer";
      const quotes = getQuotes(chatId).filter((quote) => !quote.fromChatId);
      // From the tray, quoting only inserted passages is a mistake to point
      // out. From the composer they are ignored rather than refused (the
      // aside forks at the latest message); the tray's own quotes, when there
      // are any, still go and set the fork point from either source.
      if (!fromComposer && quotes.length === 0 && getQuotes(chatId).length > 0) {
        setAsideError({ chatId, message: ASIDE_INSERTED_ONLY });
        return "skipped";
      }
      // Read-only: the caret, the command chip and autocomplete are left alone.
      const { prompt: question, files } = fromComposer ? request : (composerSnapshotRef.current?.() ?? { prompt: "", files: [] as File[] });
      if (leadsWithCommand(question, allSlashCommands, commandsLoadedFor === chatId)) {
        setAsideError({ chatId, message: ASIDE_COMMAND_BLOCKED });
        return "skipped";
      }
      if (!question.trim() && files.length === 0) {
        setAsideError({ chatId, message: "Type your question in the composer, then Ask as aside." });
        focusComposer?.();
        return "skipped";
      }
      // Out of a contained profile: asked first (once the aside is otherwise
      // ready to go); declining sends nothing.
      if (
        target &&
        target.provider !== chatProvider &&
        target.apiProfile &&
        !confirmLeavingContainedRef.current(
          { provider: target.provider, id: target.apiProfile },
          quotes.reduce<string | undefined>((latest, quote) => (!latest || quote.timestamp > latest ? quote.timestamp : latest), undefined),
        )
      ) {
        return "skipped";
      }
      const setInFlight = (on: boolean) => {
        const next = new Set(asideInFlightForRef.current);
        if (on) next.add(chatId);
        else next.delete(chatId);
        asideInFlightForRef.current = next;
        setAsideInFlightFor(next);
      };
      setInFlight(true);
      setAsideError(null);
      try {
        // Uploaded first: the aside's first turn carries them by id. If the
        // aside is then refused, these uploads are left unreferenced — the
        // same trade-off a draft's attachments make.
        const imageIds = files.length > 0 ? (await uploadDraftImages(files)).map((image) => image.id) : [];
        const created = await createAside(chatId, {
          quotes: quotes.map(({ timestamp, role, text, occurrence }) => ({ timestamp, role, text, ...(occurrence && { occurrence }) })),
          prompt: question.trim(),
          ...(imageIds.length > 0 && { imageIds }),
          ...(readOnly && { readOnly: true }),
          ...(target && {
            provider: target.provider,
            ...(target.model && { model: target.model }),
            // Another engine: the profile picked for it, shown in the tray.
            ...(target.provider !== chatProvider && target.apiProfile && { apiProfile: target.apiProfile }),
          }),
          ...apiProfileGuard(expectedProfileRef.current),
          chatView: originatingChatView(),
          activePlugins: activePluginIds,
        });
        // Created: the quotes and the question have gone into it. The files
        // too, unless the daemon dropped them — those stay.
        for (const quote of quotes) removeQuote(chatId, quote.id);
        const stillHere = currentIdRef.current === chatId;
        clearSentFromComposer(chatId, question, created.attachmentsDropped ? [] : files);
        if (created.attachmentsDropped) window.alert(asideDroppedAttachmentsMessage(!!created.started));
        if (created.runError) {
          // The aside exists but its question did not go out: put it in the
          // aside's composer so resending is one click.
          if (created.promptText) saveComposerDraft(created.id, created.promptText);
          window.alert(`The aside was created, but its question could not be sent: ${created.runError}`);
        }
        onChatListRefresh?.();
        // Only from the chat it was asked in: a user who has moved on is not
        // pulled back. The aside is in the chat list either way.
        if (stillHere) {
          // Opened first, so the tree asked for next is the one that judges it
          // (an aside is in no tree asked for before it existed) — and brings
          // its marker and highlights now rather than on the next tree tick.
          openAside(created.id, { fresh: !!created.started && !created.runError });
          fetchChatTree(chatId);
        }
        return created.started ? "started" : "created";
      } catch (err) {
        console.error("Failed to create aside:", err);
        const profileRefusal = err instanceof AsideRequestError && (err.code === API_PROFILE_CHANGED || err.code === API_PROFILE_CONTAINED);
        if (profileRefusal) refreshChatMetaRef.current(chatId);
        setAsideError({
          chatId,
          message: profileRefusal
            ? apiProfileRefusalTextRef.current(err)
            : err instanceof AsidesUnsupportedError
              ? err.message
              : errorMessage(err, "Failed to create the aside"),
        });
        // Only a refusal of the chosen harness/model counts against it.
        return err instanceof AsideRequestError && err.targetRefused ? "refused" : "failed";
      } finally {
        setInFlight(false);
      }
    },
    [id, clearSentFromComposer, focusComposer, activePluginIds, onChatListRefresh, fetchChatTree, openAside, allSlashCommands, commandsLoadedFor],
  );

  /**
   * The composer's send: the tray's quotes, if any, go first. They leave the
   * tray as the message goes out — a send then refused puts them back, and
   * the typed text too if the composer is still empty.
   *
   * A slash command goes out as typed and leaves the tray alone: it has to
   * lead the prompt to run at all, and a command is not a question about the
   * quoted text.
   */
  const handleComposerSend = useCallback(
    (prompt: string, images?: File[]) => {
      // Belt and braces: the composer is blocked while an aside is out, and
      // this is its only send path.
      if (id && asideInFlightForRef.current.has(id)) return;
      // A message sent here supersedes why the last aside failed — the line
      // above the composer would otherwise stay until dismissed.
      if (id) {
        setAsideError((current) => (current?.chatId === id ? null : current));
        setHeldError((current) => (current?.chatId === id ? null : current));
      }
      const { prompt: outgoing, quotes } = foldTrayQuotes(id, prompt);
      if (!id) return handleSend(prompt, images);
      if (quotes.length === 0) {
        // A refused message goes back into the empty composer, never over new typing.
        const sentFrom = id;
        return handleSend(prompt, images, {
          onRefused: () => {
            if (currentIdRef.current === sentFrom) promptInputSetValue?.((current) => (current === "" ? prompt : current));
          },
        });
      }
      const chatId = id;
      clearQuotes(chatId);
      const onRefused = () => {
        restoreQuotes(chatId, quotes);
        // Only into the same chat's empty composer — never over new typing.
        if (currentIdRef.current === chatId) promptInputSetValue?.((current) => (current === "" ? prompt : current));
      };
      return handleSend(outgoing, images, { onRefused });
    },
    [id, handleSend, foldTrayQuotes, promptInputSetValue],
  );

  // ── Enqueue Send ────────────────────────────────────────────────────────
  // While a web run is going, the composer can hold a message for the daemon
  // to send once the turn ends (POST /chats/:id/held), instead of
  // interrupting it. The held list comes back on `/activity` and is shown at
  // the end of the transcript (HeldMessageList), where each one can be sent
  // now, taken back to edit, or removed.
  /** Held messages with a take or a removal out, and whether a resume is: their buttons wait. */
  const [heldBusy, setHeldBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [heldResuming, setHeldResuming] = useState(false);
  const markHeldBusy = useCallback((heldId: string, on: boolean) => {
    setHeldBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(heldId);
      else next.delete(heldId);
      return next;
    });
  }, []);

  /**
   * Hold the composer's message until this chat's turn ends. The contract is
   * `handleAskAside`'s: the prompt and files are handed in, and this — never
   * the composer — clears what was taken, only once the daemon holds it (see
   * `clearSentFromComposer`). The tray's quotes are folded in as a normal
   * composer send folds them, and leave the tray once held.
   *
   * - The run already ended (`not_running`): sent normally instead, through
   *   the composer's own send path, with its dialogs (branch drift…). The
   *   composer is cleared first, as a plain Send clears it.
   * - An older daemon (`HeldUnsupportedError`) or any other refusal: nothing
   *   is touched, and the reason shows above the composer.
   */
  const handleEnqueueSend = useCallback(
    async (prompt: string, files: File[]): Promise<void> => {
      if (!id || sendBlockedReason) return;
      const chatId = id;
      // A held message carries no profile: it would go out on the chat's
      // current one while the UI says the next message switches.
      if (profileSwitchBlockedRef.current) {
        setHeldError({ chatId, message: profileSwitchBlockedRef.current });
        return;
      }
      setHeldError((current) => (current?.chatId === chatId ? null : current));
      const { prompt: outgoing, quotes } = foldTrayQuotes(chatId, prompt);
      try {
        // Uploaded first: the held message refers to them by id. If the hold
        // is then refused, or the run has ended and the message goes out
        // normally (which uploads again), these are left unreferenced — the
        // same trade-off a draft's attachments make.
        const images = await uploadDraftImages(files);
        const result = await holdMessage(chatId, {
          text: outgoing,
          ...(images.length > 0 && { images }),
          // The settings a send now would carry — see handleSend.
          ...(activePluginIds.length > 0 && { activePlugins: activePluginIds }),
          ...(pendingModel !== null && { model: pendingModel }),
          ...(pendingEffort !== null && ["codex", "pi"].includes(chatProvider) && { effort: pendingEffort ?? "" }),
          maxTurns: getMaxTurns(),
          // The profile this tab shows: the daemon refuses the hold if the
          // chat was switched elsewhere, and won't release it on another.
          ...apiProfileGuard(expectedProfileRef.current),
        });
        if (!result.held) {
          // Nothing to wait for: a plain send, if the user is still here to
          // see it go. Otherwise nothing was taken, so — by the clearing
          // contract — nothing is cleared: the text stays in that chat's
          // saved draft. The attachments, though, are not per chat and went
          // with the composer to the chat the user is in now, where a plain
          // Enter would send them; the note is shown there and says so.
          const here = currentIdRef.current;
          if (here !== chatId) {
            const attachments = files.length === 1 ? "its attachment is" : `its ${files.length} attachments are`;
            setHeldError(
              files.length > 0 && here
                ? {
                    chatId: here,
                    message: `The run had ended, so your message wasn't held. Its text is still in that chat's composer; ${attachments} in this one.`,
                  }
                : { chatId, message: "The run had ended, so nothing was held — your message is still in the composer." },
            );
            return;
          }
          clearSentFromComposer(chatId, prompt, files);
          handleComposerSend(prompt, files.length > 0 ? files : undefined);
          return;
        }
        for (const quote of quotes) removeQuote(chatId, quote.id);
        clearSentFromComposer(chatId, prompt, files);
        retireOpenDraft();
        applyHeld(chatId, result.heldMessages);
      } catch (err) {
        if (err instanceof HeldRequestError && (err.code === API_PROFILE_CHANGED || err.code === API_PROFILE_CONTAINED)) {
          // Nothing was held; the composer still has the message.
          refreshChatMetaRef.current(chatId);
          setHeldError({ chatId, message: apiProfileRefusalTextRef.current(err) });
          return;
        }
        setHeldError({ chatId, message: errorMessage(err, "Couldn't hold the message") });
      }
    },
    [
      id,
      sendBlockedReason,
      foldTrayQuotes,
      activePluginIds,
      pendingModel,
      pendingEffort,
      chatProvider,
      clearSentFromComposer,
      handleComposerSend,
      retireOpenDraft,
      applyHeld,
    ],
  );

  /**
   * Why taking a held message back (or removing it) failed, in words: it is
   * being sent, or it is gone — sent, or taken or removed from another tab;
   * a 404 can't tell which, so it doesn't claim either.
   */
  const heldTakeFailure = useCallback(
    (chatId: string, err: unknown) => {
      if (err instanceof HeldRequestError && (err.status === 404 || err.code === "not_found")) {
        setHeldError({ chatId, message: "It's no longer held (sent or removed elsewhere)." });
      } else if (err instanceof HeldRequestError && err.code === "delivering") {
        setHeldError({ chatId, message: "It's being sent right now." });
      } else {
        setHeldError({ chatId, message: errorMessage(err, "Couldn't take the held message back") });
      }
      // The list on screen is behind the daemon's: catch up.
      refreshActivity(chatId);
    },
    [refreshActivity],
  );

  /**
   * Take a held message back off the daemon. Atomic with delivery: a message
   * being sent, or already sent, is refused (and said so) rather than sent
   * twice. On success it is gone from the list.
   */
  const takeHeld = useCallback(
    async (chatId: string, item: HeldMessage): Promise<{ text: string; files: File[]; lost: number } | null> => {
      markHeldBusy(item.id, true);
      try {
        const taken = await takeHeldMessage(chatId, item.id);
        // Gone on the daemon: no read already out may put it back.
        supersedeActivityReads(chatId);
        setHeldState((prev) => (prev?.chatId === chatId ? { chatId, items: prev.items.filter((held) => held.id !== item.id) } : prev));
        const results = taken.images?.length ? await fetchDraftImages(taken.images) : [];
        const files = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
        return { text: taken.text, files, lost: results.length - files.length };
      } catch (err) {
        heldTakeFailure(chatId, err);
        return null;
      } finally {
        markHeldBusy(item.id, false);
      }
    },
    [markHeldBusy, heldTakeFailure, supersedeActivityReads],
  );

  /**
   * Put a taken-back message in the composer: below what is typed there
   * already, never over it. If the user has moved to another chat meanwhile,
   * the text goes to this chat's saved draft (the attachments cannot be kept
   * there, which is said).
   */
  const loadIntoComposer = useCallback(
    (chatId: string, text: string, files: File[], lost: number) => {
      const append = (current: string) => (current.trim() ? `${current.replace(/\s+$/, "")}\n\n${text}` : text);
      if (currentIdRef.current === chatId) {
        promptInputSetValue?.(append);
        if (files.length > 0) promptInputAddImages?.(files);
        focusComposer?.();
        if (lost > 0) setHeldError({ chatId, message: `${lost} attachment${lost === 1 ? "" : "s"} could not be loaded back.` });
      } else {
        saveComposerDraft(chatId, append(getComposerDraft(chatId)));
        const dropped = lost + files.length;
        if (dropped > 0) setHeldError({ chatId, message: `${dropped} attachment${dropped === 1 ? "" : "s"} could not be kept with the text.` });
      }
    },
    [promptInputSetValue, promptInputAddImages, focusComposer],
  );

  const handleHeldEdit = useCallback(
    async (item: HeldMessage) => {
      if (!id) return;
      const chatId = id;
      const taken = await takeHeld(chatId, item);
      if (taken) loadIntoComposer(chatId, taken.text, taken.files, taken.lost);
    },
    [id, takeHeld, loadIntoComposer],
  );

  /**
   * Send a held message now, interrupting the turn it waits on — the same
   * send as the composer's, with its dialogs (a `failed` one refused for
   * branch drift gets the drift dialog). Its quotes were folded in when it was
   * held. If an attachment could not be loaded back, or the user has moved on,
   * it goes to the composer instead, so nothing is sent short.
   *
   * The take has already removed it from the daemon, so a send that doesn't
   * go — refused, a network error before the route answered, a branch dialog
   * backed out of, or blocked outright — hands it back to the composer
   * (`onRefused`), with its attachments. Nothing is taken while the composer's
   * send is blocked anyway.
   */
  const handleHeldSendNow = useCallback(
    async (item: HeldMessage) => {
      if (!id) return;
      const chatId = id;
      if (sendBlockedReason) {
        setHeldError({ chatId, message: sendBlockedReason });
        return;
      }
      // Held back for a profile change and held on another named profile: the
      // same confirm as Resend all (count 1). Declining takes nothing back.
      const block = heldProfileBlock(item);
      const heldOn = item.apiProfileAtHold;
      if (block && heldOn && heldOn !== "default" && heldOn !== expectedProfileRef.current && !confirmResendHeldRef.current([item])) return;
      const taken = await takeHeld(chatId, item);
      if (!taken) return;
      if (taken.lost > 0 || currentIdRef.current !== chatId) {
        loadIntoComposer(chatId, taken.text, taken.files, taken.lost);
        return;
      }
      setHeldError((current) => (current?.chatId === chatId ? null : current));
      void handleSend(taken.text, taken.files.length > 0 ? taken.files : undefined, {
        notFromComposer: true,
        onRefused: () => loadIntoComposer(chatId, taken.text, taken.files, 0),
      });
    },
    [id, sendBlockedReason, takeHeld, loadIntoComposer, handleSend],
  );

  const handleHeldRemove = useCallback(
    async (item: HeldMessage) => {
      if (!id) return;
      const chatId = id;
      markHeldBusy(item.id, true);
      try {
        applyHeld(chatId, await deleteHeldMessage(chatId, item.id));
      } catch (err) {
        heldTakeFailure(chatId, err);
      } finally {
        markHeldBusy(item.id, false);
      }
    },
    [id, markHeldBusy, applyHeld, heldTakeFailure],
  );

  /** A resume refused for the chat's profile: re-read it, and say what happened. */
  const heldResumeRefusal = useCallback((chatId: string, err: unknown): string => {
    if (err instanceof HeldRequestError && err.code === API_PROFILE_CHANGED) {
      refreshChatMetaRef.current(chatId);
      return apiProfileRefusalTextRef.current(err).replace("so nothing was sent", "so nothing was resent");
    }
    if (err instanceof HeldRequestError && err.code === "INVALID_EXPECTED_API_PROFILE") {
      refreshChatMetaRef.current(chatId);
      return "This tab couldn't name the chat's API profile, so nothing was resent. Reload the chat and try again.";
    }
    return errorMessage(err, "Couldn't resume the held messages");
  }, []);
  /** "N messages stayed held — …": what a resume left behind for a profile change. */
  const blockedHeldNote = (blocked: number) =>
    `${blocked} message${blocked === 1 ? "" : "s"} stayed held — the chat's API profile changed since ${blocked === 1 ? "it was" : "they were"} held. Resend or discard ${blocked === 1 ? "it" : "them"} below.`;
  const handleHeldResume = useCallback(async () => {
    if (!id) return;
    const chatId = id;
    setHeldResuming(true);
    try {
      const result = await resumeHeldMessages(chatId);
      applyHeld(chatId, result.heldMessages);
      if (result.blocked > 0) {
        refreshChatMetaRef.current(chatId);
        setHeldError({ chatId, message: blockedHeldNote(result.blocked) });
      }
    } catch (err) {
      setHeldError({ chatId, message: heldResumeRefusal(chatId, err) });
    } finally {
      setHeldResuming(false);
    }
  }, [id, applyHeld, heldResumeRefusal]);

  /**
   * Resend every held message the daemon held back for a profile change, on
   * the chat's current profile (`acceptApiProfile`) — after a confirm naming
   * where they were held and where they go, the stronger one when that was a
   * contained profile. A stale view is refused by the daemon (409).
   */
  const handleHeldResendAll = useCallback(async () => {
    if (!id) return;
    const chatId = id;
    // Every item a resume with acceptApiProfile sends: the ones held back for
    // the profile change and those paused behind them.
    if (!heldMessages.some((item) => heldProfileBlock(item))) return;
    const blockedItems = heldMessages.filter((item) => item.state === "paused" || item.state === "failed");
    const target = currentApiProfile;
    if (!confirmResendHeldRef.current(blockedItems)) return;
    setHeldResuming(true);
    try {
      const result = await resumeHeldMessages(chatId, { acceptApiProfile: target });
      applyHeld(chatId, result.heldMessages);
      setHeldError((current) => (current?.chatId === chatId ? null : current));
      if (result.blocked > 0) setHeldError({ chatId, message: blockedHeldNote(result.blocked) });
    } catch (err) {
      setHeldError({ chatId, message: heldResumeRefusal(chatId, err) });
    } finally {
      setHeldResuming(false);
    }
  }, [id, heldMessages, currentApiProfile, applyHeld, heldResumeRefusal]);

  /**
   * The composer's send menu (and its shortcuts): the other ways to send what
   * the composer holds.
   *
   * - **Enqueue Send**, offered while this chat has a live web run the
   *   daemon can wait on — not a CLI-watched session, a native child, a
   *   retired harness, a job step (the job runner owns its turns) or the
   *   aside panel. Right after a send, before the registry has caught up,
   *   the page's own stream stands for the run.
   * - **Send as aside**, offered where the tray's Ask as aside would be (an
   *   existing chat with something to fork, not an aside panel, a native
   *   child or a retired harness), and greyed with the reason while a slash
   *   command leads the composer or an aside is out.
   */
  const enqueueOffered =
    !!id && !embedded && !nativeAgent && !isRetiredHarness && !chatJobRunId && (globalSessionActive ? globalSessionActive.type === "web" : streaming);
  const [trayAsideProvider, setTrayAsideProvider] = useState<ForkProvider | null>(null);
  const asideOffered = !!id && !embedded && !nativeAgent && !isRetiredHarness && messages.length > 0;
  const sendVariants = useMemo<SendVariants | undefined>(() => {
    const variants: SendVariants = {};
    const profileBlocked = profileSwitchBlockedReason ?? deletedProfileBlockedReason;
    // A profile block opens the menu with its reason rather than letting the
    // shortcut fall back to a plain (interrupting) send the user didn't ask for.
    if (enqueueOffered) variants.enqueue = profileBlocked ? { enabled: false, reason: profileBlocked, whenUnavailable: "menu" } : { enabled: true };
    if (asideOffered) {
      if (profileBlocked) variants.aside = { enabled: false, reason: profileBlocked, whenUnavailable: "menu" };
      else if (composerLeadsWithCommand) variants.aside = { enabled: false, reason: ASIDE_COMMAND_BLOCKED };
      else if (asideInFlight) variants.aside = { enabled: false, reason: ASIDE_IN_FLIGHT };
      // The shortcut asks on the chat's own engine; while the tray shows
      // another, it would ask somewhere other than what is on screen.
      else if (trayAsideProvider && trayAsideProvider !== chatProvider)
        variants.aside = {
          enabled: false,
          reason: `The aside tray is set to ${FORK_PROVIDER_LABELS[trayAsideProvider]}: ask with its Ask as aside button, or set it back to the chat's engine.`,
          whenUnavailable: "menu",
        };
      else variants.aside = { enabled: true };
    }
    return Object.keys(variants).length > 0 ? variants : undefined;
  }, [
    enqueueOffered,
    asideOffered,
    composerLeadsWithCommand,
    asideInFlight,
    ASIDE_IN_FLIGHT,
    profileSwitchBlockedReason,
    deletedProfileBlockedReason,
    trayAsideProvider,
    chatProvider,
  ]);
  const handleSendVariant = useCallback(
    async (variant: SendVariant, prompt: string, files: File[]): Promise<void> => {
      switch (variant) {
        case "enqueue":
          // handleEnqueueSend clears what the daemon took.
          await handleEnqueueSend(prompt, files);
          return;
        case "aside":
          // The tray's controls are where a harness or Read only is chosen;
          // from the composer it is the chat's own harness and the remembered
          // Read only. The tray's own quotes, if any, still go with it, and
          // handleAskAside clears what the aside took.
          await handleAskAside({ source: "composer", prompt, files, readOnly: getAsideReadOnly(), target: null });
          return;
      }
    },
    [handleEnqueueSend, handleAskAside],
  );

  // Retry the original message with forceBranchChange after user confirms the modal
  const handleConfirmBranchChange = useCallback(() => {
    const { prompt, images, onRefused, notFromComposer } = branchChangeConfirm;
    forceBranchChangeRef.current = true;
    setBranchChangeConfirm({ isOpen: false, prompt: "", message: "" });
    handleSend(prompt, images, { onRefused, notFromComposer });
    // Reset synchronously — handleSend reads the ref before its first await
    forceBranchChangeRef.current = false;
  }, [branchChangeConfirm, handleSend]);

  // Retry the original message with acknowledgeBranchDrift after user confirms the modal
  const handleConfirmBranchDrift = useCallback(() => {
    const { prompt, images, onRefused, notFromComposer } = branchDriftConfirm;
    acknowledgeBranchDriftRef.current = true;
    setBranchDriftConfirm({ isOpen: false, prompt: "", message: "" });
    handleSend(prompt, images, { onRefused, notFromComposer });
    // Reset synchronously — handleSend reads the ref before its first await
    acknowledgeBranchDriftRef.current = false;
  }, [branchDriftConfirm, handleSend]);

  useEffect(() => {
    setResponseError("");
    setControlNotice("");
  }, [id]);

  const handleRespond = useCallback(
    async (allow: boolean, updatedInput?: Record<string, unknown>) => {
      const wasReconnect = !abortRef.current; // no active SSE = page was refreshed
      const currentAction = pendingAction; // Capture before clearing
      const ticket = beginResponse();
      if (!ticket) return;
      setResponseError("");

      // Use id if available, fall back to tempChatIdRef for new chat mode
      const chatId = id || tempChatIdRef.current;
      if (!chatId) {
        finishResponse(ticket);
        return;
      }

      // Stale plan review: no live backend session to resolve, so start a new
      // conversation turn with an appropriate message instead
      if (currentAction?.stale && currentAction.type === "plan_review") {
        setPendingAction(null);
        finishResponse(ticket);
        if (allow) {
          handleSend("Proceed with the plan.", undefined, { notFromComposer: true });
        } else {
          handleSend("I rejected the plan. Please revise it.", undefined, { notFromComposer: true });
        }
        return;
      }

      let result;
      try {
        result = await respondToChat(chatId, allow, updatedInput, undefined, currentAction?.requestId);
        if (!isCurrentPending(ticket)) return;
        if (!result.ok) {
          // An open computer-control request can be resolved elsewhere at any
          // time — withdrawn, answered in another tab — and an idle chat has no
          // stream to say so. Show what is current instead of a generic error.
          if (currentAction?.nonBlocking) {
            // Resolved elsewhere or withdrawn: say why (the daemon names it)
            // and show what is current. Anything else — a 401, an origin 403,
            // a proxy 502 — left the request open: keep the error up, and
            // re-read without excluding it, so an open card stays on screen.
            // /pending already omits answered and withdrawn requests.
            if (result.code === "resolved") setControlNotice(result.error || "That request was already resolved or withdrawn.");
            else setResponseError(result.error || "Could not submit the answer. Retry.");
            rereadPending(chatId, { clearIfNone: true });
            return;
          }
          setResponseError(result.error || "This prompt changed or expired. Refresh the pending request before answering.");
          return;
        }
        setPendingAction(null);
      } catch (error) {
        if (!isCurrentPending(ticket)) return;
        setResponseError(errorMessage(error, "Could not submit the answer. Retry."));
        return;
      } finally {
        finishResponse(ticket);
      }

      // Open computer-control approvals wait beside the blocking prompt and
      // are not pushed while another prompt is on screen, so the next one is
      // read here. Only ever adds: a prompt that arrived over SSE meanwhile
      // wins (the snapshot), and an empty answer clears nothing.
      rereadPending(chatId, { exceptRequestId: currentAction?.requestId });

      // Answering an open approval resumes nothing in this tab: if it starts a
      // turn, the daemon starts it and the session watcher connects.
      if (currentAction?.nonBlocking) return;

      // Track if this was an ExitPlanMode approval - the SDK conversation may end
      // after plan approval, so we need to auto-send a continuation message
      if (result.toolName === "ExitPlanMode" && allow) {
        planApprovedRef.current = true;
      }

      // If we got here via page refresh (no active stream), reconnect to the SSE stream
      if (wasReconnect && id) {
        setStreaming(true);
        connectToStream();
      }
    },
    [id, connectToStream, pendingAction, handleSend, beginResponse, finishResponse, isCurrentPending, setPendingAction, rereadPending],
  );

  // A card the daemon withdraws on its own — its 1s watchdog after a
  // takeover, a permission change or the session ending, or another tab's
  // answer — has no stream frame on an idle chat. Every open approval opening
  // or closing bumps the global metadataVersion (`chat_metadata_updated`, no
  // new stream event), so re-read while a non-blocking card is up. The version
  // moves for every chat's metadata; this read is one in-memory lookup.
  const pendingSeenVersionRef = useRef(metadataVersion);
  const showingOpenRequest = !!pendingAction?.nonBlocking;
  useEffect(() => {
    if (!id || metadataVersion === pendingSeenVersionRef.current) return;
    pendingSeenVersionRef.current = metadataVersion;
    if (showingOpenRequest) rereadPending(id, { clearIfNone: true });
  }, [id, metadataVersion, showingOpenRequest, rereadPending]);

  // A Computer-view Stop or Revoke withdraws requests aimed at its sessions;
  // the daemon can only take the card down in a tab with a live stream.
  useEffect(() => {
    if (!id) return;
    return onComputerControlSettled((chatId) => {
      if (chatId === id) rereadPending(chatId, { clearIfNone: !!pendingActionRef.current?.nonBlocking });
    });
  }, [id, rereadPending]);

  // The stop button should be active whenever the frontend is streaming OR the
  // server reports an active web session for this chat.  This covers cases where
  // the SSE connection dropped, the page was refreshed, or the inactivity
  // timeout fired — the server-side session is still running and can be aborted
  // via the /stop API regardless of frontend connection state.
  // CLI sessions are excluded because the server doesn't control their execution.
  const { stopping, canStop, handleStop, cancelPendingStop } = useStopController({
    id,
    streaming,
    stoppable: !nativeAgent && (streaming || globalSessionActive?.type === "web"),
    abortRef,
    tempChatIdRef,
    currentIdRef,
    suppressReconnectAfterStopRef,
    setStreaming,
    setPendingAction,
    setNetworkError,
    setChat,
    setMessages,
    clearInFlightMessages,
    refreshActivity,
  });

  useEffect(() => {
    cancelPendingStopRef.current = cancelPendingStop;
  }, [cancelPendingStop]);

  // The Continue button: offered when the user stopped the last run and
  // nothing has happened since (see endsWithUserStop), and only where the
  // composer could send the prompt itself — no run live here or elsewhere,
  // nothing on its way or held for later, no block on sending, and a harness
  // that still takes messages, with no blocking request (plan review,
  // permission) in front of the composer. Both the chat record and the transcript must
  // be this route's: right after a switch they can still be the previous
  // chat's, and Continue would post that chat's resume to this one.
  const continueOffered =
    !!id &&
    chatIsForRoute &&
    messagesFor === id &&
    !streaming &&
    !stopping &&
    !globalSessionActive &&
    !nativeAgent &&
    !isRetiredHarness &&
    !composerBlockedReason &&
    // A blocking request (a restored plan review, a permission card) has the
    // composer's place; Continue would answer it by talking past it.
    (!pendingAction || pendingAction.nonBlocking) &&
    visibleInFlightMessages.length === 0 &&
    heldMessages.length === 0 &&
    (endsWithUserStop(messages, chat?.stoppedByUserAt) || endsWithRestartCutoff(chat));
  // The restart path whenever the record carries the restart flag, even with a
  // Stop on record too: the daemon's Continue is the one that knows about the
  // old process and picks the right prompt.
  const continueAfterRestart = continueOffered && endsWithRestartCutoff(chat);
  // After a restart the daemon starts the run, through the same endpoint as
  // the Review list (see useRestartContinue): it picks the prompt — the
  // restart briefing for a chat whose relatives were cut off too — and applies
  // every refusal the batch does. The page attaches to that run the way it
  // does to any run started elsewhere, through the session poll.
  const refreshChatRecord = useCallback(() => {
    if (!id) return;
    const forId = id;
    getChat(forId)
      .then((data) => {
        if (currentIdRef.current === forId) setChat(data);
      })
      .catch(() => {});
    // The transcript too: a run that started and finished while this page
    // wasn't attached left messages the page has never fetched.
    getMessages(forId)
      .then((msgs) => {
        if (currentIdRef.current === forId && Array.isArray(msgs)) setMessages(msgs);
      })
      .catch(() => {});
  }, [id, setMessages]);
  const restartContinue = useRestartContinue({
    chatId: id,
    flagged: chatIsForRoute && endsWithRestartCutoff(chat),
    sessionActive: !!globalSessionActive,
    refreshChat: refreshChatRecord,
  });
  // Not the composer's contents (see handleSend): an open draft stays put.
  // The button unmounts as the send starts, which would drop focus to
  // <body>; the composer is where the user's next move is.
  const handleContinue = useCallback(() => {
    focusComposer?.();
    if (continueAfterRestart) {
      void restartContinue.start();
      return;
    }
    void handleSend(CONTINUE_PROMPT, undefined, { notFromComposer: true });
  }, [handleSend, focusComposer, continueAfterRestart, restartContinue.start]);

  const handleReconnect = useCallback(async () => {
    setNetworkError(null);
    // The user asked: connect now, whatever the backoff was waiting out or had
    // given up on, and start counting failures over.
    resetReconnectBackoff();
    // Refetch chat data and messages to capture any missing content
    getChat(id!).then((data) => {
      if (currentIdRef.current === id) setChat(data);
    });
    refreshActivity(id!);
    const pendingSnapshot = capturePending();
    Promise.all([getMessages(id!), getPending(id!)]).then(([msgs, pending]) => {
      // Switched chats while the refetch was in flight — don't apply the old
      // chat's transcript to the new one.
      if (currentIdRef.current !== id) return;
      const messageArray = Array.isArray(msgs) ? msgs : [];
      setMessages(messageArray);
      if (isUnchangedPending(pendingSnapshot)) applyPendingSnapshot(pending, messageArray);
    });
    // Auto-connect is handled reactively by the globalSessionActive useEffect
    if (globalSessionActive && !streaming && !abortRef.current && !streamCompletedRef.current) {
      setStreaming(true);
      connectToStream();
    }
  }, [globalSessionActive, streaming, connectToStream, id, resetReconnectBackoff, setMessages]);

  const {
    userMessageIndices,
    userMsgNavIndex,
    navigatePrevUserMessage,
    navigateNextUserMessage,
    scrollToTop,
    scrollToBottom,
    hasTodoList,
    handleTodoListClick,
  } = useMessageNavigation(messages, chatContainerRef, { latchNow, unlatch, suppressRelatchRef });
  const starNav = useStarredNavigation(id, starredInTranscript, chatContainerRef, { unlatch, suppressRelatchRef });

  // The header's artifacts list: the renders among the loaded messages.
  const chatRenders = useMemo(() => collectChatRenders(displayItems), [displayItems]);
  // Scroll to a render and flash it — unlatched, like the to-do jump, so
  // auto-scroll doesn't pull the user back to the bottom.
  const handleRenderSelect = useCallback(
    (index: number) => {
      if (!flashMessage(chatContainerRef.current, index)) return;
      suppressRelatchRef.current = true;
      unlatch();
    },
    [unlatch],
  );

  // Runs of agent actions between messages, folded into summary rows (see
  // utils/actionGrouping.ts). Each chat remembers the groups the user opened or
  // closed; the rest follow the "Agent actions" setting.
  const timeline = useMemo(() => groupAgentActions(displayItems, pendingBackgroundIds), [displayItems, pendingBackgroundIds]);
  const agentActionsDisplay = useAgentActionsDisplay();
  const actionGroups = useActionGroupExpansion(id, agentActionsDisplay === "expanded");
  const liveGroupIndexValue = liveGroupIndex(timeline, streaming, visibleInFlightMessages.length);

  // A user toggle releases the bottom pin (otherwise the rows it adds or
  // removes go above the viewport and throw the header off screen) and keeps
  // the clicked spot where it was: the header for a header click; for the
  // "Hide" row at a group's end, the header lands where that row was.
  const { toggle: toggleActionGroup } = actionGroups;
  const toggleAnchorRef = useRef<{ key: string; top: number } | null>(null);
  const handleActionGroupToggle = useCallback(
    (group: ActionGroup, anchorTop: number) => {
      unlatch();
      suppressRelatchRef.current = true;
      toggleAnchorRef.current = { key: group.key, top: anchorTop };
      toggleActionGroup(group.key, group.inheritsFrom);
    },
    [toggleActionGroup, unlatch],
  );
  useLayoutEffect(() => {
    const anchor = toggleAnchorRef.current;
    const container = chatContainerRef.current;
    if (!anchor || !container) return;
    toggleAnchorRef.current = null;
    const header = container.querySelector<HTMLElement>(`[data-action-group-key="${anchor.key.replace(/["\\]/g, "\\$&")}"] > button`);
    if (!header) return;
    const delta = header.getBoundingClientRect().top - anchor.top;
    if (delta !== 0) container.scrollTop += delta;
  });
  // A jump (user message, star, render, task list) to a row inside a closed
  // group opens it first. No current target is folded — the grouping test
  // asserts that — so this is the safety net for one that is.
  const groupKeyByIndex = useMemo(() => groupKeysByIndex(timeline), [timeline]);
  useEffect(() => {
    const container = chatContainerRef.current;
    if (!container) return;
    return registerMessageRevealer(container, (index) => {
      const key = groupKeyByIndex.get(index);
      if (key === undefined || actionGroups.isOpen(key)) return false;
      actionGroups.reveal(key);
      return true;
    });
  });

  // One transcript row, as it renders on the timeline or inside an open group.
  const renderItem = useCallback(
    (item: DisplayItem): ReactNode => {
      if (item.kind === "tool_group") {
        return (
          <div key={`tool-${item.originalIndices[0]}`} data-message-index={item.originalIndices[0]}>
            <ToolCallBubble
              toolUse={item.toolUse}
              toolResult={item.toolResult}
              isRunning={item.toolResult === null && streaming}
              backgroundPending={!!item.toolResult?.backgroundTaskId && !!pendingBackgroundIds?.has(item.toolResult.backgroundTaskId)}
              chatId={tailChatId}
              ownerChatId={id}
            />
          </div>
        );
      }
      // The Continue button's prompt: a divider, like the
      // interruption it answers, rather than a bubble of
      // boilerplate the user never typed.
      if (isContinuePrompt(item.message)) {
        const afterRestart = isRestartContinueMessage(item.message);
        return (
          <div key={item.originalIndex} data-message-index={item.originalIndex}>
            <ContinuedDivider afterRestart={afterRestart} briefing={afterRestart ? summarizeRestartBriefing(item.message.content ?? "") : undefined} />
          </div>
        );
      }
      // Forkable: persisted conversational text messages on the
      // main timeline. Subagent messages are excluded — they
      // aren't a point in the main thread to branch from. Every
      // harness can be forked now: same-harness forks copy the
      // native session log where the provider supports it, and a
      // cross-harness fork seeds the target from the parsed
      // history.
      // `handleFork` is stable and takes the message's timestamp, so
      // the memoized bubble isn't handed a fresh closure per render.
      const canFork = item.message.type === "text" && !item.message.teamName && !!item.message.timestamp && !!id && forkSourceProvider !== null;
      const starKey = id ? starKeys.get(item.originalIndex) : undefined;
      return (
        <div key={item.originalIndex} data-message-index={item.originalIndex}>
          <MessageBubble
            message={item.message}
            teamColorMap={teamColorMap}
            onFork={canFork ? handleFork : undefined}
            forkCurrentProvider={forkSourceProvider ?? undefined}
            // Not while a run is in flight: the backend refuses a
            // chat that is streaming, and the transcript is still
            // growing under the message the user would pick.
            onRewrite={canFork && !streaming ? handleRewrite : undefined}
            // Where a rerun can start from: a user message that can be sent
            // again (not a slash command or a compaction summary), or a
            // reply whose prompt is one.
            onRerun={
              canFork && !streaming && (item.message.role === "assistant" ? replyRerunnable[item.originalIndex] : isRerunPrompt(item.message))
                ? handleRerun
                : undefined
            }
            forks={forkMarkers.get(item.originalIndex)}
            starKey={starKey}
            starred={!!starKey && starredKeys.has(starKey)}
            onToggleStar={starKey ? toggleStar : undefined}
            onInsertIntoMain={embedded?.insertIntoMain && item.message.role === "assistant" && hasMarkerSlot(item.message) ? handleInsertIntoMain : undefined}
            readAloud={readAloud}
          />
        </div>
      );
    },
    [
      streaming,
      pendingBackgroundIds,
      tailChatId,
      id,
      forkSourceProvider,
      starKeys,
      teamColorMap,
      handleFork,
      handleRewrite,
      replyRerunnable,
      handleRerun,
      forkMarkers,
      starredKeys,
      toggleStar,
      embedded?.insertIntoMain,
      handleInsertIntoMain,
      readAloud,
    ],
  );

  const [draftSuccessCallback, setDraftSuccessCallback] = useState<(() => void) | null>(null);
  const [draftImages, setDraftImages] = useState<File[]>([]);
  const [draftKeptImages, setDraftKeptImages] = useState<QueueItemImage[]>([]);

  const handleSaveDraft = useCallback(
    (message: string, images?: File[], onSuccess?: () => void) => {
      if (!message.trim()) return;
      if (draftRestore && !draftRestore.settled) {
        // The composer keeps its contents: `onSuccess` is what clears it.
        setNetworkError("This draft's images are still loading — save again once they appear.");
        return;
      }
      // Images the restore put back go in by their stored id; anything newly
      // attached is uploaded by the modal.
      const kept: QueueItemImage[] = [];
      const fresh: File[] = [];
      for (const file of images ?? []) {
        const stored = draftRestore?.restored.get(file);
        if (stored) kept.push(stored);
        else fresh.push(file);
      }
      setDraftMessage(message.trim());
      setDraftImages(fresh);
      setDraftKeptImages([...kept, ...(draftRestore?.unrestored ?? [])]);
      setShowDraftModal(true);
      // Store the success callback to call when draft is saved
      if (onSuccess) {
        setDraftSuccessCallback(() => onSuccess);
      }
    },
    [draftRestore],
  );

  /**
   * Put a slash command in the composer without taking the message with it.
   *
   * Every surface that offers a command — the launchpad's skill chips, the nav
   * drawer's commands panel, the commands browser — used to call a bare *set*,
   * which meant clicking one after typing anything wiped what was typed. No
   * undo, no warning. The launchpad in particular declines to send on click
   * precisely so the user keeps the message they came here to write, and then
   * discarded it anyway.
   *
   * So the command is *prefixed*, and the typed text becomes its argument:
   * `for v2` + the release-notes chip is `/callboard:release-notes for v2`,
   * which is the shape the composer already sends. Any command already leading
   * the value is replaced rather than stacked — the chip is a leading command,
   * and `parseLeadingCommand` is the composer's own rule for what one is, so
   * picking a second command swaps it and keeps the argument. An empty composer
   * behaves exactly as it did.
   *
   * @param command the command with its trailing space, e.g. `/compact `.
   */
  const insertCommandPrompt = useCallback(
    (command: string) => {
      promptInputSetValue?.((current) => {
        const { rest } = parseLeadingCommand(current, allSlashCommands);
        const argument = rest.trim();
        return argument ? `${command}${argument}` : command;
      });
    },
    [promptInputSetValue, allSlashCommands],
  );

  const handleCommandSelect = insertCommandPrompt;

  const handleKeywordSelect = useCallback(
    (keyword: Keyword) => {
      promptInputInsertAtCaret?.(keyword.body);
    },
    [promptInputInsertAtCaret],
  );

  // Early return: no folder specified in new chat mode
  if (!id && !folder) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <p style={{ color: "var(--text-muted)" }}>No folder specified. Please select a folder from the chat list.</p>
      </div>
    );
  }

  /**
   * What to call the branch a *new* chat's folder is on, in the two places the
   * header names it.
   *
   * `git_branch` reports `"main"` for a checkout on no branch — the fallback
   * the whole UI reads — so both sites printed "Branch: main" a few lines above
   * a branch box that had just been taught to say this checkout is on none.
   * `isDetached` is already in hand here for the box, and this PR is what
   * created the contradiction.
   *
   * New chats only. `chat.git_branch`, for an existing chat, has no such flag
   * on the wire and goes on saying "main" until it does.
   */
  const newChatOnNoBranch = !!info?.isDetached;

  // View mode radio-style switcher: explicit Chat button first (active by
  // default), followed by Git diff / Debug / Job buttons when applicable.
  const viewModeButtons: { mode: "chat" | "diff" | "debug" | "job" | "computer"; icon: ReactNode; title: string }[] = [
    { mode: "chat", icon: <MessageSquare size={16} />, title: "Show chat" },
  ];
  // A chat whose folder is gone (its worktree deleted) still has the PRs its
  // git trail recorded, so the git view stays offered — see ChatGitView.
  if ((!id && info?.is_git_repo) || (id && (chat?.is_git_repo || chatMeta.hasGitTrail))) {
    viewModeButtons.push({ mode: "diff", icon: <GitBranch size={16} />, title: "Show git diff" });
  }
  if (id) {
    viewModeButtons.push({ mode: "debug", icon: <Activity size={16} />, title: "Show debug metrics" });
  }
  if (computerChatId) {
    viewModeButtons.push({ mode: "computer", icon: <Monitor size={16} />, title: "Show computer control" });
  }
  if (chatJobRunId) {
    viewModeButtons.push({ mode: "job", icon: <Workflow size={16} />, title: "Show job run progress" });
  }
  const viewModeSwitcher =
    viewModeButtons.length > 1 ? (
      <div
        role="radiogroup"
        aria-label="View mode"
        style={{ display: "flex", borderRadius: 6, overflow: "hidden", border: "1px solid var(--border)", flexShrink: 0 }}
      >
        {viewModeButtons.map((b, i) => (
          <button
            key={b.mode}
            role="radio"
            aria-checked={viewMode === b.mode}
            onClick={() => setViewMode(b.mode)}
            style={{
              background: viewMode === b.mode ? "var(--accent)" : "var(--bg-secondary, var(--surface))",
              color: viewMode === b.mode ? "var(--text-on-accent)" : "var(--text)",
              padding: "8px",
              border: "none",
              borderRight: i < viewModeButtons.length - 1 ? "1px solid var(--border)" : "none",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              transition: "all 0.15s ease",
            }}
            aria-label={b.title}
            title={b.title}
          >
            {b.icon}
          </button>
        ))}
      </div>
    ) : null;

  // Previous / next starred message, once something is starred. Outside the
  // chat view there is no transcript to move through: the arrows are disabled
  // rather than removed, which would shift the view switcher under the pointer.
  // `divided` when it follows other segments.
  const showStarNav = !!id && starNav.count > 0;
  const starNavSegments = (divided: boolean) => (
    <StarredMessageNavigator
      count={starNav.count}
      current={starNav.current}
      canPrev={viewMode === "chat" && starNav.canPrev}
      canNext={viewMode === "chat" && starNav.canNext}
      onPrev={starNav.goPrev}
      onNext={starNav.goNext}
      divided={divided}
    />
  );

  // Header arrows: top / user messages / bottom, then the starred messages.
  // Either half can be there without the other. Rendered in the desktop header
  // or the mobile action bar, never both.
  const showUserMessageNav = !!id && userMessageIndices.length > 1;
  const messageNavGroup =
    showUserMessageNav || showStarNav ? (
      <div style={{ display: "flex", borderRadius: 6, overflow: "hidden", border: "1px solid var(--border)", flexShrink: 0 }}>
        {showUserMessageNav && (
          <>
            <button
              onClick={scrollToTop}
              style={{
                background: "var(--bg-secondary, var(--surface))",
                color: "var(--text)",
                padding: "8px",
                border: "none",
                borderRight: "1px solid var(--border)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s ease",
              }}
              title="Jump to top"
            >
              <ArrowUpToLine size={16} />
            </button>
            <button
              onClick={navigatePrevUserMessage}
              disabled={userMsgNavIndex === 0}
              style={{
                background: "var(--bg-secondary, var(--surface))",
                color: userMsgNavIndex === 0 ? "var(--text-muted)" : "var(--text)",
                padding: "8px",
                border: "none",
                borderRight: "1px solid var(--border)",
                cursor: userMsgNavIndex === 0 ? "default" : "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                opacity: userMsgNavIndex === 0 ? 0.4 : 1,
                transition: "all 0.15s ease",
              }}
              title="Previous user message"
            >
              <ChevronUp size={16} />
            </button>
            <button
              onClick={navigateNextUserMessage}
              disabled={userMsgNavIndex === null}
              style={{
                background: "var(--bg-secondary, var(--surface))",
                color: userMsgNavIndex === null ? "var(--text-muted)" : "var(--text)",
                padding: "8px",
                border: "none",
                borderRight: isMobile ? "none" : "1px solid var(--border)",
                cursor: userMsgNavIndex === null ? "default" : "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                opacity: userMsgNavIndex === null ? 0.4 : 1,
                transition: "all 0.15s ease",
              }}
              title="Next user message"
            >
              <ChevronDown size={16} />
            </button>
            <button
              onClick={scrollToBottom}
              style={{
                background: "var(--bg-secondary, var(--surface))",
                color: "var(--text)",
                padding: "8px",
                border: "none",
                borderLeft: "1px solid var(--border)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s ease",
              }}
              title="Jump to bottom"
            >
              <ArrowDownToLine size={16} />
            </button>
          </>
        )}
        {showStarNav && starNavSegments(showUserMessageNav)}
      </div>
    ) : null;

  const stopButton = (
    <button
      className="chat-header-generation-stop"
      onClick={handleStop}
      disabled={!canStop}
      style={{
        background: stopping ? "var(--bg-secondary)" : canStop ? "var(--danger-solid)" : "var(--border)",
        color: stopping ? "var(--danger)" : canStop ? "var(--text-on-danger)" : "var(--text-secondary)",
        padding: "8px",
        borderRadius: 6,
        border: "none",
        cursor: canStop ? "pointer" : "default",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        opacity: canStop || stopping ? 1 : 0.5,
      }}
      title={stopping ? "Stopping — cancelling the request" : canStop ? "Stop generation" : "No active generation"}
    >
      {stopping ? <Loader2 size={14} style={{ animation: "spin 1s linear infinite" }} /> : <Square size={14} />}
    </button>
  );

  /**
   * The panel's "Open as full chat": the same chat at its own URL. What is
   * typed in the panel's composer is saved first — its debounced save would
   * otherwise race the page swapping composers, and the full chat would open
   * with the last saved text, not what was on screen.
   */
  const openEmbeddedAsFullChat = () => {
    if (!id) return;
    const snapshot = composerSnapshotRef.current?.();
    if (snapshot) saveComposerDraft(id, snapshot.prompt);
    navigate(`/chat/${id}`);
  };

  const asideListButton =
    !embedded && id && asides.length > 0 ? (
      <AsideListButton asides={asides} openId={asideId} onOpen={(chatId, returnFocus) => openAside(chatId, { returnFocus })} onEmphasize={setHoveredAsides} />
    ) : null;

  // The artifacts list and the gallery button: the main chat's header only,
  // and only in the chat view, where the transcript they point into is mounted.
  // GalleryHeaderButton renders nothing while the gallery is empty.
  const showRenderButtons = !embedded && !!id && viewMode === "chat";
  const renderListButton = showRenderButtons && chatRenders.length > 0 ? <RenderListButton renders={chatRenders} onSelect={handleRenderSelect} /> : null;
  const galleryButton = showRenderButtons ? <GalleryHeaderButton /> : null;

  const page = (
    <div ref={pageLayoutRef} className="chat-layout" style={{ height: "100%", display: "flex", flexDirection: "column", flex: 1, minWidth: 0 }}>
      {embedded ? (
        <header
          className="aside-panel-header"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "8px 12px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-sidebar)",
            flexShrink: 0,
            minWidth: 0,
          }}
        >
          {/* The star arrows wrap below the title when the panel is too narrow for both. */}
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 8px" }}>
            <div style={{ flex: "1 1 120px", minWidth: 0, display: "flex", alignItems: "center", gap: 6 }}>{embedded.title}</div>
            {showStarNav && (
              <div style={{ display: "flex", borderRadius: 6, overflow: "hidden", border: "1px solid var(--border)", flexShrink: 0 }}>
                {starNavSegments(false)}
              </div>
            )}
          </div>
          {(networkError || streamUnavailable) && (
            <button
              onClick={handleReconnect}
              style={{
                background: "var(--accent)",
                color: "var(--text-on-accent)",
                padding: 8,
                borderRadius: 6,
                border: "none",
                cursor: "pointer",
                display: "flex",
              }}
              title="Reconnect to stream"
            >
              <RotateCw size={16} />
            </button>
          )}
          {stopButton}
          <button
            type="button"
            onClick={openEmbeddedAsFullChat}
            title="Open this aside as a full chat"
            aria-label="Open as full chat"
            style={{
              background: "var(--bg-secondary)",
              color: "var(--text)",
              padding: 8,
              borderRadius: 6,
              border: "1px solid var(--border)",
              cursor: "pointer",
              display: "flex",
            }}
          >
            <Maximize2 size={14} />
          </button>
          {embedded.actions}
        </header>
      ) : (
        <header
          className={`chat-header${isMobile ? " chat-header-mobile" : ""}`}
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-sidebar)",
            alignItems: "center",
            gap: 12,
            flexShrink: 0,
          }}
        >
          {isMobile && (
            <button
              onClick={() => navigate("/")}
              style={{
                background: "none",
                border: "none",
                padding: "4px 8px",
                cursor: "pointer",
                color: "var(--text)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
              title="Back to chat list"
            >
              <ArrowLeft size={20} />
            </button>
          )}
          <div className="chat-header-identity">
            <div className="chat-header-identity-line">
              <div style={{ fontSize: 15, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {!id
                  ? info?.is_git_repo
                    ? newChatOnNoBranch
                      ? "(no branch)"
                      : info.git_branch || "main"
                    : folder.split("/").pop() || "New Chat"
                  : chat?.is_git_repo
                    ? chat.git_branch || "main"
                    : chat?.folder?.split("/").pop() || "Chat"}
              </div>
              {!id ? (
                <div
                  style={{
                    fontSize: 11,
                    padding: "2px 6px",
                    borderRadius: 4,
                    background: "var(--accent)",
                    color: "var(--text-on-accent)",
                    fontWeight: 500,
                  }}
                >
                  New
                </div>
              ) : globalSessionActive ? (
                <div
                  data-testid="chat-header-running"
                  title={activeSessionLabel(globalSessionActive.type)}
                  style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0, fontSize: 11, fontWeight: 500, color: "var(--text-muted)" }}
                >
                  <RunningDot />
                  {/* The sidebar's dot, spelled out where there is room; on mobile the words are for screen readers only. */}
                  <span style={isMobile ? visuallyHidden : undefined}>{activeSessionLabel(globalSessionActive.type)}</span>
                </div>
              ) : null}
              {/* Worktree tag */}
              {(!id ? info?.is_worktree : chat?.folder && chat?.displayFolder && chat.folder !== chat.displayFolder) && (
                <div
                  style={{
                    fontSize: 11,
                    padding: "2px 6px",
                    borderRadius: 4,
                    background: "var(--badge-worktree)",
                    color: "var(--text-on-accent)",
                    fontWeight: 500,
                    display: "flex",
                    alignItems: "center",
                    gap: 3,
                    flexShrink: 0,
                  }}
                  title="This session is running in a git worktree"
                >
                  <GitFork size={10} />
                  {!isMobile && "worktree"}
                </div>
              )}
              {/* Provider badge — "CC" for Claude Code, "CX" for Codex, and so
                on. Fed the RAW metadata provider, not `chatProvider`: a chat on
                a removed harness must not be badged as the harness it fell back
                to. Model + effort selection has moved out of the header and into
                the composer's hamburger menu (see PromptInput's `menuItems`
                prop below). */}
              <ProviderBadge provider={rawChatProvider ?? chatProvider} />
              <ApiProfileChip
                listing={profileListing}
                provider={chatProvider}
                profileId={id ? chatMeta.apiProfileId : currentApiProfile}
                pendingId={pendingApiProfile}
                compact={isMobile}
              />
            </div>
            <div
              title={!id ? folder : chat?.folder}
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                direction: "rtl",
                textAlign: "left",
              }}
            >
              {!id ? folder : chat?.folder}
            </div>
          </div>
          {/* Desktop: action buttons inline, right-aligned */}
          {!isMobile && (
            <div className="chat-header-actions">
              {/* View mode switcher - Chat / Git diff / Debug / Job */}
              {viewModeSwitcher}

              {asideListButton}

              {renderListButton}

              {galleryButton}

              {messageNavGroup}

              {hasTodoList && (
                <button
                  onClick={handleTodoListClick}
                  style={{
                    background: "var(--accent)",
                    color: "var(--text-on-accent)",
                    padding: "8px",
                    borderRadius: 6,
                    border: "none",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  title="Jump to latest to-do list"
                >
                  <CheckSquare size={16} />
                </button>
              )}

              {/* Slash commands & MCP tools group */}
              <div style={{ display: "flex", borderRadius: 6, overflow: "hidden", border: "1px solid var(--border)" }}>
                {allSlashCommands.length > 0 && (
                  <button
                    onClick={() => {
                      setSlashCommandsModalTab("commands");
                      setShowSlashCommandsModal(true);
                    }}
                    style={{
                      background: "var(--bg-secondary)",
                      color: "var(--text)",
                      padding: "8px",
                      border: "none",
                      borderRight: "1px solid var(--border)",
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    title="View available slash commands"
                  >
                    <Slash size={16} />
                  </button>
                )}
                <button
                  onClick={() => {
                    setSlashCommandsModalTab("tools");
                    setShowSlashCommandsModal(true);
                  }}
                  style={{
                    background: "var(--bg-secondary)",
                    color: "var(--text)",
                    padding: "8px",
                    border: "none",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  title="View available MCP tools"
                >
                  <Wrench size={16} />
                </button>
              </div>

              {/* Chat Permissions Button */}
              <button
                onClick={() => setShowPermissionsModal(true)}
                style={{
                  background: "var(--bg-secondary)",
                  color: "var(--text)",
                  padding: "8px",
                  borderRadius: 6,
                  border: "1px solid var(--border)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
                title="Chat permissions"
              >
                <Shield size={16} />
              </button>

              {(networkError || streamUnavailable) && (
                <button
                  onClick={handleReconnect}
                  style={{
                    background: "var(--accent)",
                    color: "var(--text-on-accent)",
                    padding: "8px",
                    borderRadius: 6,
                    border: "none",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  title="Reconnect to stream"
                >
                  <RotateCw size={16} />
                </button>
              )}
            </div>
          )}

          {/* Stop button - always in top bar. Three states: idle (nothing to
            stop), armed, and stopping (cancel sent, waiting for the run to
            actually end server-side). */}
          {stopButton}

          {/* Desktop safety strip: separate from view navigation and general actions.
            The component returns null when unused, so no empty row is reserved. */}
          {!isMobile && computerChatId && <ComputerUseHeader controller={computerController} viewOpen={viewMode === "computer"} />}

          {/* Mobile: toggle button for secondary action bar */}
          {isMobile && (
            <button
              onClick={() => setShowMobileActions(!showMobileActions)}
              style={{
                background: showMobileActions ? "var(--accent)" : "var(--bg-secondary)",
                color: showMobileActions ? "var(--text-on-accent)" : "var(--text)",
                padding: "8px",
                borderRadius: 6,
                border: showMobileActions ? "none" : "1px solid var(--border)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
              title={showMobileActions ? "Hide actions" : "Show actions"}
            >
              <MoreHorizontal size={16} />
            </button>
          )}
        </header>
      )}

      {!embedded && isMobile && computerChatId && <ComputerUseHeader controller={computerController} viewOpen={viewMode === "computer"} />}

      {/* Mobile: secondary action bar */}
      {!embedded && isMobile && showMobileActions && (
        <div
          className={`chat-mobile-action-bar${showStarNav ? " chat-mobile-action-bar-starred" : ""}`}
          style={{
            padding: "6px 16px",
            borderBottom: "1px solid var(--border)",
            flexShrink: 0,
          }}
        >
          {/* View mode switcher - Chat / Git diff / Debug / Job */}
          {viewModeSwitcher}

          {asideListButton}

          {renderListButton}

          {galleryButton}

          {messageNavGroup}

          {hasTodoList && (
            <button
              onClick={handleTodoListClick}
              style={{
                background: "var(--accent)",
                color: "var(--text-on-accent)",
                padding: "8px",
                borderRadius: 6,
                border: "none",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
              title="Jump to latest to-do list"
            >
              <CheckSquare size={16} />
            </button>
          )}

          {/* Slash commands & MCP tools group */}
          <div style={{ display: "flex", borderRadius: 6, overflow: "hidden", border: "1px solid var(--border)", flexShrink: 0 }}>
            {allSlashCommands.length > 0 && (
              <button
                onClick={() => {
                  setSlashCommandsModalTab("commands");
                  setShowSlashCommandsModal(true);
                }}
                style={{
                  background: "var(--bg-secondary)",
                  color: "var(--text)",
                  padding: "8px",
                  border: "none",
                  borderRight: "1px solid var(--border)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
                title="View available slash commands"
              >
                <Slash size={16} />
              </button>
            )}
            <button
              onClick={() => {
                setSlashCommandsModalTab("tools");
                setShowSlashCommandsModal(true);
              }}
              style={{
                background: "var(--bg-secondary)",
                color: "var(--text)",
                padding: "8px",
                border: "none",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
              title="View available MCP tools"
            >
              <Wrench size={16} />
            </button>
          </div>

          {/* Chat Permissions Button */}
          <button
            onClick={() => setShowPermissionsModal(true)}
            style={{
              background: "var(--bg-secondary)",
              color: "var(--text)",
              padding: "8px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
            title="Chat permissions"
          >
            <Shield size={16} />
          </button>

          {(networkError || streamUnavailable) && (
            <button
              onClick={handleReconnect}
              style={{
                background: "var(--accent)",
                color: "var(--text-on-accent)",
                padding: "8px",
                borderRadius: 6,
                border: "none",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
              title="Reconnect to stream"
            >
              <RotateCw size={16} />
            </button>
          )}
        </div>
      )}

      <div style={{ flex: 1, position: "relative", overflow: "hidden" }}>
        {viewMode === "computer" && computerChatId ? (
          computerController.stopping ? (
            <p role="status">Stopping computer control…</p>
          ) : (
            <ComputerUsePanel
              key={`${computerChatId}:${computerController.viewerEpoch}`}
              chatId={computerChatId}
              controller={computerController}
              provider={chatProvider}
              permission={mostPermissiveLevel(effectivePermissions.browserControl, effectivePermissions.computerControl, effectivePermissions.sandboxControl)}
              targetPermissions={{
                browser: effectivePermissions.browserControl,
                native: effectivePermissions.computerControl,
                sandbox: effectivePermissions.sandboxControl,
              }}
              onPermissions={() => setShowPermissionsModal(true)}
            />
          )
        ) : viewMode === "diff" ? (
          <ChatGitView folder={!id ? folder : chat?.folder || folder} chatId={id} folderGone={!!id && !!chat && !chat.is_git_repo && !!chatMeta.hasGitTrail} />
        ) : viewMode === "debug" ? (
          <ChatDebugPanel messages={messages} />
        ) : viewMode === "job" && chatJobRunId ? (
          <div style={{ height: "100%", overflow: "auto" }}>
            <JobRunPanel runId={chatJobRunId} />
          </div>
        ) : (
          <div ref={chatContainerRef} style={{ height: "100%", overflow: "auto", padding: "12px 16px" }}>
            {!id ? (
              /* NEW CHAT MODE: Welcome screen */
              <>
                {networkError && (
                  <div
                    style={{
                      color: "var(--danger)",
                      background: "var(--danger-bg)",
                      padding: "12px 16px",
                      borderRadius: 6,
                      marginBottom: 16,
                    }}
                  >
                    {networkError}
                  </div>
                )}

                {!streaming && !networkError && (
                  <div style={{ padding: "40px 20px", maxWidth: 600, margin: "0 auto" }}>
                    {/* Folder info */}
                    <div
                      style={{
                        background: "var(--bg-secondary)",
                        borderRadius: 12,
                        padding: "20px 24px",
                        marginBottom: 16,
                      }}
                    >
                      <div style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 8 }}>Working Directory</div>
                      <div style={{ fontSize: 15, fontWeight: 500, wordBreak: "break-all" }}>{folder}</div>
                      {info?.is_git_repo && (
                        <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8 }}>
                          <span
                            style={{
                              background: "var(--status-active-solid)",
                              color: "var(--text-on-accent)",
                              padding: "3px 8px",
                              borderRadius: 4,
                              fontSize: 11,
                              fontWeight: 500,
                            }}
                          >
                            Git
                          </span>
                          <span style={{ fontSize: 13, color: "var(--text-muted)" }}>
                            {newChatOnNoBranch ? (
                              <>
                                Not on a branch — <strong style={{ color: "var(--text)" }}>detached HEAD</strong>
                              </>
                            ) : (
                              <>
                                Branch: <strong style={{ color: "var(--text)" }}>{info.git_branch || "main"}</strong>
                              </>
                            )}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Favorited skills and jobs — the one card here that
                        starts work, so it sits directly under the directory. */}
                    <NewChatLaunchpad
                      onInsertPrompt={insertCommandPrompt}
                      slashCommands={allSlashCommands}
                      favorites={resolvedFavorites}
                      onOpenCommands={() => {
                        setSlashCommandsModalTab("commands");
                        setShowSlashCommandsModal(true);
                      }}
                    />

                    {/* Everything the session merely *has* — commands, tools —
                        collapsed behind a count. See SessionInfoNav for why.
                        The Commands pill stands down when the launchpad above
                        is already showing the grid — and while the launchpad
                        has not decided yet, which is the same rule. "hidden"
                        is not "commands", so the pill used to render on every
                        cold load and then get pulled out from under the cursor
                        when the fallback grid arrived: 79 frames of it
                        measured in Chromium against a 1400ms favorites read
                        over the tunnel, 0 on localhost. The no-flash rule the
                        launchpad follows has to cover the nav beside it. */}
                    <SessionInfoNav
                      slashCommands={allSlashCommands}
                      mcpTools={mcpTools}
                      showCommands={launchpadCardMode !== "commands" && launchpadCardMode !== "hidden"}
                      onInsertPrompt={insertCommandPrompt}
                      onOpenModal={(tab) => {
                        setSlashCommandsModalTab(tab);
                        setShowSlashCommandsModal(true);
                      }}
                    />

                    {/* Getting started hint */}
                    <p style={{ color: "var(--text-muted)", textAlign: "center", fontSize: 14 }}>Send a message to start coding with Claude.</p>
                  </div>
                )}

                <InFlightBubbles messages={visibleInFlightMessages} />

                {streaming && (
                  <ThinkingIndicator>
                    <span>{providerDisplayName} is thinking...</span>
                  </ThinkingIndicator>
                )}
              </>
            ) : (
              /* EXISTING CHAT MODE: Message list. The image gallery (provided
                 around the whole page, so the header's gallery button can read
                 and open it) spans the transcript, so the viewer swipes across
                 messages. */
              <ServeChatContext.Provider value={id}>
                <>
                  {messages.length === 0 && !streaming && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        height: "100%",
                        color: "var(--text-muted)",
                        fontSize: 14,
                      }}
                    >
                      No messages in this conversation
                    </div>
                  )}
                  {timeline.map((item, i) =>
                    item.kind === "action_group" ? (
                      <ActionGroupRow
                        key={`group-${item.key}`}
                        group={item}
                        open={actionGroups.isOpen(item.key, item.inheritsFrom)}
                        live={liveGroupIndexValue === i}
                        onToggle={handleActionGroupToggle}
                        renderItem={renderItem}
                      />
                    ) : (
                      renderItem(item)
                    ),
                  )}
                  <InFlightBubbles messages={visibleInFlightMessages} />
                  {(networkError || streamUnavailable) && (
                    <div
                      style={{
                        color: "var(--danger)",
                        fontSize: 13,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        background: "var(--danger-bg)",
                        borderRadius: 6,
                        padding: "12px 16px",
                        margin: "8px 0",
                      }}
                    >
                      {/* A refusal is only shown once the page has stopped retrying it. */}
                      <div>
                        {networkError
                          ? // A refusal the server explained (a deleted API profile, a retired harness) is shown as it said it.
                            networkError === "network error"
                            ? "Network error occurred"
                            : networkError
                          : `Can't follow this run (${streamUnavailable}). Stopped retrying.`}
                      </div>
                      <button
                        onClick={handleReconnect}
                        style={{
                          background: "var(--accent)",
                          color: "var(--text-on-accent)",
                          padding: "4px 8px",
                          borderRadius: 4,
                          fontSize: 11,
                          marginLeft: "auto",
                        }}
                      >
                        <RotateCw size={12} style={{ marginRight: 4 }} />
                        Reconnect
                      </button>
                    </div>
                  )}
                  {/* Files copied out of this chat's Sandbox desktop sessions (~/outbox). */}
                  {id && (
                    <SandboxDeliveries
                      chatId={id}
                      sandboxLive={computerChatId === id && !!computerController.status?.sessions.some((session) => session.kind === "sandbox")}
                    />
                  )}
                  {streaming && (
                    <ThinkingIndicator>
                      <span>{compacting ? "Compacting conversation..." : `${providerDisplayName} is thinking...`}</span>
                      <span style={{ fontSize: 11, opacity: 0.7 }}>
                        {compacting ? "(Summarizing context to free up space)" : "(You can send another message anytime)"}
                      </span>
                    </ThinkingIndicator>
                  )}
                  {continueOffered && (
                    <ContinueButton
                      onContinue={handleContinue}
                      afterRestart={continueAfterRestart}
                      busy={continueAfterRestart && restartContinue.busy}
                      note={
                        !continueAfterRestart
                          ? undefined
                          : restartContinue.state.phase === "note"
                            ? restartContinue.state
                            : restartContinue.oldProcess === "stuck"
                              ? { text: PREVIOUS_RUN_STUCK_TEXT, error: true }
                              : restartContinue.oldProcess === "stopping"
                                ? { text: PREVIOUS_RUN_ALIVE_TEXT, error: false }
                                : undefined
                      }
                      warning={continueAfterRestart && restartContinue.mayStillBeRunning ? MAY_STILL_BE_RUNNING_TEXT : undefined}
                    />
                  )}
                  {/* After the turn they wait on: what goes next. */}
                  <HeldMessageList
                    items={heldMessages}
                    busyIds={heldBusy}
                    resuming={heldResuming}
                    onSendNow={handleHeldSendNow}
                    onEdit={handleHeldEdit}
                    onRemove={handleHeldRemove}
                    onResume={handleHeldResume}
                    profileNameOf={profileName}
                    currentProfileName={profileName(currentApiProfile)}
                    onResendAll={handleHeldResendAll}
                    resendAllLabel={`Resend all on ${profileName(currentApiProfile)}`}
                  />
                  <div ref={bottomRef} />
                </>
              </ServeChatContext.Provider>
            )}
          </div>
        )}

        {/* Jump-to-bottom button - appears when the user has scrolled up
            (auto-scroll unlatched); clicking scrolls down and re-latches */}
        {id && viewMode === "chat" && !autoScroll && (
          <button
            onClick={scrollToBottom}
            style={{
              position: "absolute",
              bottom: "20px",
              right: "20px",
              background: "var(--accent)",
              color: "var(--text-on-accent)",
              border: "none",
              borderRadius: "50%",
              width: "40px",
              height: "40px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              boxShadow: "var(--shadow-md)",
              zIndex: 10,
              transition: "all 0.2s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = "scale(1.1)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = "scale(1)";
            }}
            title="Scroll to bottom and resume auto-scroll"
          >
            <ArrowDown size={20} />
          </button>
        )}
      </div>

      {/* Branch selector for git repos - shown above prompt for new chats */}
      {branchBoxShown && info && (
        <div style={{ padding: "0 16px" }}>
          {/* `git_branch` is "main" on a detached HEAD — the fallback the whole
              UI reads — so the flag rides alongside it rather than replacing
              it, and the box decides what to say. Without it the box promised
              "Runs here on `main`" for a checkout on no branch, and offered a
              `<select>` whose value matched none of its options.

              Keyed on `folder`, which is what makes the box's state per-folder
              rather than per-mount: a folder change is a query-parameter change
              on a screen nothing else remounts, so without this the typed name,
              the picked base and the emitted config all outlived the repository
              they were chosen in. The remount is also the *only* thing that
              re-emits — the propagate effect depends on none of the props a
              folder change touches. */}
          <BranchSelector
            key={folder}
            folder={folder}
            spaceId={newChatSpaceId}
            currentBranch={info.git_branch || "main"}
            isDetached={info.isDetached}
            onChange={setBranchConfig}
          />
        </div>
      )}

      {worktreeCreation && <WorktreeCreationIndicator startedAt={worktreeCreation.startedAt} onCancel={cancelWorktreeCreation} />}

      {controlNotice && (
        <div role="status" style={{ padding: 12 }}>
          {controlNotice}
          <button onClick={() => setControlNotice("")}>Dismiss</button>
        </div>
      )}
      {responseError && (
        <div role="alert" style={{ padding: 12 }}>
          {responseError}
          <button
            onClick={async () => {
              const snapshot = capturePending();
              try {
                const chatId = id || tempChatIdRef.current;
                const next = chatId ? await getPending(chatId) : null;
                if (!isUnchangedPending(snapshot)) return;
                setPendingAction(next);
                setResponseError("");
              } catch {
                if (!isUnchangedPending(snapshot)) return;
                setResponseError("Could not refresh the pending request. Retry.");
              }
            }}
          >
            Refresh pending request
          </button>
        </div>
      )}
      {pendingAction && (
        <FeedbackPanel
          key={pendingKey}
          action={pendingAction}
          responding={responding}
          onRespond={handleRespond}
          agentName={providerDisplayName}
          approveLocked={approveLocked}
          onOpenChat={(chatId) => navigate(`/chat/${encodeURIComponent(chatId)}`)}
        />
      )}
      {/* Wrap the composer in a positioned container so the model/effort
          popover can anchor to the composer's edges (not the hamburger menu
          that opens it — anchoring to a button inside the composer would
          push the popover off the left edge on narrow viewports).

          While a pendingAction panel (permission request / user question /
          plan review) is up, the composer is HIDDEN rather than unmounted:
          PromptInput keeps its draft (typed text + attached images) in local
          state, so unmounting it would silently wipe whatever the user was
          typing when the panel appeared. */}
      <div style={{ position: "relative", display: pendingAction && !pendingAction.nonBlocking ? "none" : undefined }}>
        {modelPopoverOpen && composerProvider && (
          <>
            {/* Click-away overlay */}
            <div onClick={() => setModelPopoverOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 50 }} />
            <div
              style={{
                position: "absolute",
                bottom: "calc(100% + 8px)",
                // Span the composer's horizontal padding (12px each side)
                // so the popover hugs the chat column on mobile. On wide
                // viewports `maxWidth` + `marginLeft: auto` keeps it
                // pinned to the right-hand side (where the toggle is) at
                // a comfortable size rather than stretching across the
                // whole chat column.
                left: 12,
                right: 12,
                maxWidth: 480,
                marginLeft: "auto",
                zIndex: 51,
                padding: 12,
                borderRadius: 8,
                background: "var(--surface)",
                border: "1px solid var(--border)",
                boxShadow: "var(--shadow-md)",
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)", marginBottom: 8 }}>
                {chatProvider === "claude-code" ? "Model for this chat" : "Model & reasoning effort for this chat"}
              </div>
              {/* Every model prop shares the same pending-model cell — only the
                    control matching the chat's pinned provider renders. */}
              <ProviderConfigPicker
                provider={composerProvider}
                cwd={chat?.folder || folder || undefined}
                onProviderChange={() => {}}
                showProviderToggle={false}
                mode="inline"
                effort={pendingEffort !== null ? pendingEffort : currentEffort}
                onEffortChange={(v) => setPendingEffort(v === currentEffort ? null : v)}
                claudeModel={pendingModel ?? currentModel}
                onClaudeModelChange={(v) => setPendingModel(v === currentModel ? null : v)}
                codexModel={pendingModel ?? currentModel}
                onCodexModelChange={(v) => setPendingModel(v === currentModel ? null : v)}
                piModel={pendingModel ?? currentModel}
                onPiModelChange={(v) => setPendingModel(v === currentModel ? null : v)}
                codexConfigured={true}
                apiProfile={pendingApiProfile ?? settledChatProfile}
                profileListing={profileListing}
                {...activeRoutes}
                onOpenApiSettings={() => navigate("/settings/api")}
              />
              <div style={{ marginTop: 12 }}>
                <ApiProfilePicker
                  listing={profileListing}
                  provider={composerProvider}
                  value={pendingApiProfile ?? currentApiProfile}
                  onChange={(v) => {
                    if (v === currentApiProfile) return setPendingApiProfile(null);
                    // Leaving a contained profile: the stronger confirm, naming the policy.
                    const contained = id ? containedProfileLeftBy({ provider: chatProvider, id: v }) : null;
                    if (contained) {
                      if (!confirmLeavingContained(contained, messages.length, profileName(v))) return;
                    } else if (id && currentApiProfile !== "default" && !currentApiProfileDeleted) {
                      // Leaving a named profile moves the chat's whole history to the
                      // new one on the next send: never by a slip of the select.
                      const count = messages.length;
                      const ok = window.confirm(
                        `This chat's history (${count} message${count === 1 ? "" : "s"}) will be sent to the ${profileName(v)} API profile with your next message, leaving ${profileName(currentApiProfile)}. Stage this switch?`,
                      );
                      if (!ok) return;
                    }
                    setPendingApiProfile(v);
                  }}
                  notice={
                    currentApiProfileDeleted && pendingApiProfile === null
                      ? "This chat's API profile was deleted, so it will not run. Pick a profile to send your next message."
                      : undefined
                  }
                  hint={id ? "Kept for every later message once you send." : undefined}
                />
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 8 }}>Applies on your next message.</div>
            </div>
          </>
        )}
        {id && (
          <ActivityDock
            activities={activity.activities}
            conditionWatch={activity.conditionWatch}
            awaitingChildren={activity.awaitingChildren}
            onRelease={handleReleaseActivity}
          />
        )}
        {nativeAgent && (
          <div role="status" style={{ padding: 12 }}>
            Native Codex child · {nativeAgent.lifecycle} · read-only.{" "}
            {messages.length === 0 &&
              !chat?.session_log_path &&
              "Its Codex rollout is no longer on disk, so there is no transcript to show; this chat can be deleted. "}
            {nativeAgent.controlNote}{" "}
            <a
              href={`/chat/${nativeParentChatId}`}
              onClick={(e) => {
                e.preventDefault();
                navigate(`/chat/${nativeParentChatId}`);
              }}
            >
              Open parent thread
            </a>
          </div>
        )}
        {draftRestoring && (
          // The composer's Send is greyed out meanwhile and carries no tooltip,
          // so the reason is said here.
          <div role="status" style={{ padding: "4px 12px", fontSize: 12, color: "var(--text-muted)" }}>
            {DRAFT_RESTORING}
          </div>
        )}
        {asideError && asideError.chatId === id && quoteTray.quotes.length === 0 && (
          // A Send as aside from the composer with the tray empty: the tray's
          // controls, which say why an ask failed, are not on screen.
          <div role="alert" style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 12px", fontSize: 12, color: "var(--error)" }}>
            <span style={{ flex: 1, minWidth: 0 }}>{asideError.message}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setAsideError(null)}
              style={{ display: "flex", padding: 2, border: "none", background: "transparent", color: "var(--text-muted)", cursor: "pointer" }}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {uploadError && uploadError.chatId === id && (
          <div role="alert" style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 12px", fontSize: 12, color: "var(--error)" }}>
            <span style={{ flex: 1, minWidth: 0 }}>{uploadError.message}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setUploadError(null)}
              style={{ display: "flex", padding: 2, border: "none", background: "transparent", color: "var(--text-muted)", cursor: "pointer" }}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {heldError && heldError.chatId === id && (
          <div role="alert" style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 12px", fontSize: 12, color: "var(--error)" }}>
            <span style={{ flex: 1, minWidth: 0 }}>{heldError.message}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setHeldError(null)}
              style={{ display: "flex", padding: 2, border: "none", background: "transparent", color: "var(--text-muted)", cursor: "pointer" }}
            >
              <X size={14} />
            </button>
          </div>
        )}
        <MessageQuoteSelection
          chatId={id}
          messages={messages}
          containerRef={chatContainerRef}
          enabled={!nativeAgent}
          resetKey={`${id}:${viewMode}`}
          onAsk={focusComposer ?? undefined}
        />
        {/* The read-aloud bar: docked here, directly above the composer, so
            the controls stay on screen however far the message being read
            has scrolled. A sibling of the composer's root rather than inside
            it, so the composer's dictation Escape never sees the bar's keys.
            Renders nothing unless one of this chat's bubbles is reading. */}
        <ReadAloudPlayer scope={readAloudScope} getComposer={getReadAloudComposer} />
        <PromptInput
          onSend={handleComposerSend}
          sendVariants={sendVariants}
          onSendVariant={handleSendVariant}
          sendInterrupts={streaming || globalSessionActive?.type === "web"}
          // The mic, once system-info says whether the server can transcribe:
          // rendered disabled (with the reason) without an OpenRouter key, not
          // hidden. The same composer serves /chat/new and /chat/:id.
          voiceInput={voiceInput}
          // A recording is the chat's content: its profile's OpenRouter credential,
          // or for a chat not created yet, the engine and profile it will have.
          voiceScope={voiceScope}
          onFocusRequest={setFocusComposer}
          onSnapshotRequest={registerComposerSnapshot}
          isCommandPrompt={isCommandPrompt}
          onCommandLeadChange={setComposerLeadsWithCommand}
          accessory={
            <QuoteTray
              quotes={quoteTray.quotes}
              onRemove={quoteTray.remove}
              onClear={quoteTray.clear}
              actions={
                id && !embedded && !nativeAgent && !isRetiredHarness ? (
                  <AskAsideControls
                    chatProvider={chatProvider}
                    busy={asideInFlight}
                    error={asideError?.chatId === id ? asideError.message : null}
                    blockedReason={composerLeadsWithCommand ? ASIDE_COMMAND_BLOCKED : (deletedProfileBlockedReason ?? undefined)}
                    sameEngineBlockedReason={profileSwitchBlockedReason}
                    profileListing={profileListing}
                    profilesLoading={profilesStatus === "loading"}
                    chatApiProfile={settledChatProfile}
                    activeRoutes={otherEngineRoutes}
                    sourceProfileName={sourceProfileName}
                    onTargetChange={(target) => setTrayAsideProvider(target?.provider ?? null)}
                    onAsk={handleAskAside}
                  />
                ) : undefined
              }
            />
          }
          disabled={!!nativeAgent || (!id && streaming)}
          sendBlockedReason={composerBlockedReason}
          composerNotice={profileNotice && profileNotice.chatId === id ? profileNotice.message : undefined}
          sendBlockedAction={
            !id && profilesStatus === "failed" && composerBlockedReason === API_PROFILES_FAILED_REASON ? { label: "Retry", onClick: retryProfiles } : undefined
          }
          onSaveDraft={handleSaveDraft}
          slashCommands={allSlashCommands}
          commandDescriptions={pluginCommandDescriptions}
          onSetValue={setPromptInputSetValue}
          onInsertAtCaret={setPromptInputInsertAtCaret}
          onAddImages={setPromptInputAddImages}
          onRemoveImages={setPromptInputRemoveImages}
          // Unsent text is kept per chat. Every compose screen shares one
          // "new" slot: there is no id to tell them apart, and whatever is in
          // it is on its way to becoming a chat — the send that creates one
          // empties the slot, and the created chat starts with its own.
          //
          // Paused while an opened Staging draft holds the composer. Its text
          // is the server draft's: kept locally it would come back after the
          // hold is gone, and a send then would leave the draft in Staging to
          // be sent twice. It would also overwrite this chat's own kept text.
          // Also paused while a new chat's first send is in flight, so the
          // "new" slot is not loaded back into the composer between that send
          // and the redirect to the chat it creates.
          draftKey={id ?? NEW_CHAT_DRAFT_KEY}
          draftPaused={!!activeDraftId || (!id && streaming)}
          // Opening a chat or the new-chat composer, on a device with a
          // keyboard, puts the caret in the composer.
          focusKey={id ?? NEW_CHAT_DRAFT_KEY}
          keywords={keywords}
          onKeywordCreated={handleKeywordCreated}
          chatId={id}
          // New-chat mode has no id, and the chip popover still has to resolve
          // — the folder is what the lookup actually keys on server-side.
          folder={folder}
          // A new chat's command bodies follow its space's agent scope.
          // A new chat's space, or an existing chat's own: part of the
          // command-body cache key, so a body cached before the chat moved to
          // a space with a different agent scope is not shown after.
          space={id ? (chatMeta.spaceId ?? DEFAULT_SPACE_ID) : newChatSpaceId}
          activePlugins={activePluginIds}
          menuItems={
            !streaming && composerProvider
              ? [
                  // Opens the model (+ reasoning effort) popover above the
                  // composer. Hidden while streaming so the model can't
                  // change mid-run; the header shows the active provider
                  // via ProviderBadge. Also hidden on a retired-harness chat,
                  // which has no controls to open — see `composerProvider`.
                  {
                    key: "model",
                    icon: <SlidersHorizontal size={16} />,
                    label: composerProvider === "claude-code" ? "Model" : "Model & reasoning effort",
                    onClick: () => setModelPopoverOpen(true),
                    active: pendingModel !== null || pendingEffort !== null || pendingApiProfile !== null,
                    title:
                      pendingApiProfile !== null && pendingModel === null && pendingEffort === null
                        ? `Switch to the ${profileName(pendingApiProfile)} API profile pending — applies on next message`
                        : pendingModel !== null || pendingEffort !== null || pendingApiProfile !== null
                          ? `Model change pending${pendingApiProfile !== null ? ` (and a switch to ${profileName(pendingApiProfile)})` : ""} — applies on next message`
                          : composerProvider === "codex"
                            ? "Change the Codex model / reasoning effort for this chat"
                            : "Change the Anthropic model for this chat",
                  },
                  // Card actions deliberately live in the sidebar row menu, not
                  // here: this menu is about sending the next message.
                ]
              : []
          }
        />
      </div>

      <DraftModal
        isOpen={showDraftModal}
        onClose={() => {
          setShowDraftModal(false);
          setDraftMessage("");
          setDraftImages([]);
          setDraftKeptImages([]);
          setDraftSuccessCallback(null);
        }}
        chatId={id || null}
        message={draftMessage}
        images={draftImages}
        keptImages={draftKeptImages}
        onSuccess={draftSuccessCallback || undefined}
        folder={!id ? folder : undefined}
        defaultPermissions={!id ? defaultPermissions : undefined}
        existingDraftId={activeDraftId}
      />

      <SlashCommandsModal
        isOpen={showSlashCommandsModal}
        onClose={() => setShowSlashCommandsModal(false)}
        slashCommands={slashCommands}
        plugins={plugins}
        appPluginsData={appPluginsData}
        onCommandSelect={handleCommandSelect}
        onActivePluginsChange={setActivePluginIds}
        onAppPluginsDataChange={setAppPluginsData}
        mcpTools={mcpTools}
        mcpToolsLoading={mcpToolsLoading}
        activeTab={slashCommandsModalTab}
        onTabChange={setSlashCommandsModalTab}
        keywords={keywords}
        onKeywordSelect={handleKeywordSelect}
      />

      <ChatPermissionsModal
        isOpen={showPermissionsModal}
        onClose={() => setShowPermissionsModal(false)}
        chatId={id}
        permissions={effectivePermissions}
        onPermissionsChange={setChatPermissions}
        provider={chatProvider}
        review={chatReview ?? chatMeta.review}
        hasParent={!!chatMeta.parentChatId}
        onReviewChange={setChatReview}
        questionRouting={chatQuestionRouting ?? chatMeta.questionRouting ?? "user"}
        onQuestionRoutingChange={setChatQuestionRouting}
        folder={!id ? folder : chat?.folder}
      />

      <ForkHandoffModal
        // Keyed on the target so each opening gets a fresh model field.
        key={pendingHandoff?.provider ?? "none"}
        target={pendingHandoff?.provider ?? null}
        from={forkSourceProvider}
        profileListing={profileListing}
        profilesLoading={profilesStatus === "loading"}
        activeRoutes={otherEngineRoutes}
        sourceProfileName={sourceProfileName}
        onCancel={() => setPendingHandoff(null)}
        onConfirm={({ model, apiProfile }) => {
          const handoff = pendingHandoff;
          // Out of a contained profile: the stronger confirm. Declining keeps the dialog open and forks nothing.
          if (handoff && apiProfile && !confirmLeavingContainedRef.current({ provider: handoff.provider, id: apiProfile }, handoff.timestamp)) return;
          setPendingHandoff(null);
          if (handoff) void runFork(handoff.timestamp, { provider: handoff.provider, ...(model && { model }), ...(apiProfile && { apiProfile }) });
        }}
      />

      <ConfirmModal
        isOpen={pendingRewrite?.action === "continue"}
        onClose={() => setPendingRewrite(null)}
        onConfirm={() => {
          const pending = pendingRewrite;
          if (pending) void runContinueFrom(pending.timestamp);
        }}
        title="Continue from this message"
        message="A new chat with the history up to and including this message takes this chat's place in the sidebar. This chat is kept, unchanged, as its child."
        confirmText="Continue from here"
      />

      <ConfirmModal
        isOpen={!!pendingRerun}
        onClose={() => setPendingRerun(null)}
        onConfirm={() => {
          const pending = pendingRerun;
          if (pending) void runRerun(pending.timestamp, pending.role);
        }}
        title="Rerun from here"
        message={
          pendingRerun?.role === "assistant"
            ? "The prompt this reply answers is sent again, in a new chat with the history before that prompt. It takes this chat's place in the sidebar; this chat is kept, unchanged, as its child."
            : "This message is sent again, in a new chat with the history before it. It takes this chat's place in the sidebar; this chat is kept, unchanged, as its child."
        }
        confirmText="Rerun"
      />

      {rerunInFlight && (
        <ModalOverlay onClose={() => {}}>
          <div
            role="status"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "14px 18px",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              boxShadow: "var(--shadow-md)",
              color: "var(--text)",
              fontSize: 14,
            }}
          >
            <Loader2 size={16} style={{ animation: "spin 1s linear infinite", color: "var(--text-muted)" }} />
            Starting the rerun…
          </div>
        </ModalOverlay>
      )}

      {id && pendingRewrite && pendingRewrite.action !== "continue" && (
        <CompressChatModal
          // Remounted per request, so a second compression starts from a fresh summary.
          key={`${pendingRewrite.action}@${pendingRewrite.timestamp}`}
          chatId={id}
          timestamp={pendingRewrite.timestamp}
          direction={pendingRewrite.action === "compress-before" ? "before" : "after"}
          precondition={{ expectedParentChatId: chatMeta.treeParentChatId ?? null }}
          onCancel={() => setPendingRewrite(null)}
          onDone={({ chat }) => finishRewrite(chat.id)}
        />
      )}

      <ConfirmModal
        isOpen={branchChangeConfirm.isOpen}
        onClose={() => setBranchChangeConfirm({ isOpen: false, prompt: "", message: "" })}
        // Only backing out hands the quotes and question back: Confirm also
        // closes the modal, and its retry carries `onRefused` on instead.
        onCancel={branchChangeConfirm.onRefused}
        onConfirm={handleConfirmBranchChange}
        title="Uncommitted Changes Detected"
        message={branchChangeConfirm.message}
        confirmText="Switch Branch Anyway"
        confirmStyle="danger"
      />

      <ConfirmModal
        isOpen={branchDriftConfirm.isOpen}
        onClose={() => setBranchDriftConfirm({ isOpen: false, prompt: "", message: "" })}
        // Only backing out hands the quotes and question back: Confirm also
        // closes the modal, and its retry carries `onRefused` on instead.
        onCancel={branchDriftConfirm.onRefused}
        onConfirm={handleConfirmBranchDrift}
        title="Branch Changed"
        message={branchDriftConfirm.message}
        confirmText="Continue Anyway"
        confirmStyle="danger"
      />
    </div>
  );

  // One gallery per chat page, around the header as well as the transcript:
  // the header's gallery button reads its count and opens it. The embedded
  // aside chat is its own page with its own gallery.
  const galleryPage = <ChatGalleryProvider resetKey={id}>{page}</ChatGalleryProvider>;

  // The panel's own chat: and nothing in it opens a panel inside the panel.
  if (embedded)
    return (
      <AsideContext.Provider value={null}>
        <ReadAloudScope.Provider value={readAloudScope}>
          <ReadAloudChat.Provider value={id ? voiceScope : undefined}>{galleryPage}</ReadAloudChat.Provider>
        </ReadAloudScope.Provider>
      </AsideContext.Provider>
    );

  // Always this shape, panel or not: the main chat stays the first child of
  // one element, so opening the panel never remounts it (its scroll position,
  // its stream, its composer all carry on).
  return (
    <AsideContext.Provider value={id ? asideActions : null}>
      <div className="chat-page" style={{ height: "100%", display: "flex", minWidth: 0 }}>
        <ReadAloudScope.Provider value={readAloudScope}>
          <ReadAloudChat.Provider value={id ? voiceScope : undefined}>{galleryPage}</ReadAloudChat.Provider>
        </ReadAloudScope.Provider>
        {asideId && id && !asideInvalid && embeddedOptions && (
          <AsidePanel
            label={openAsideEntry?.title ?? "Aside"}
            isMobile={isMobile}
            onClose={closeAside}
            getReturnFocus={() => asideReturnFocusRef.current}
            // The opener gone too (Ask as aside empties the tray its button sat in): the main composer.
            getFallbackFocus={() => pageLayoutRef.current?.querySelector<HTMLElement>("[data-composer] textarea:not([disabled])") ?? null}
          >
            {/* An aside that crashes takes down the panel, not the chat beside it. */}
            <ErrorBoundary region="This aside" variant="region" resetKey={asideId}>
              <EmbeddedChat key={asideId} chatId={asideId} onChatListRefresh={onChatListRefresh} embedded={embeddedOptions} />
            </ErrorBoundary>
          </AsidePanel>
        )}
      </div>
    </AsideContext.Provider>
  );
}

/**
 * The aside panel's chat. Memoized so the main chat re-rendering (every
 * streamed frame) does not re-render the aside: its props are a chat id, the
 * page's stable list-refresh callback and identity-stable options.
 */
const EmbeddedChat = memo(Chat);
