import { useMemo } from "react";
import type { NativeCodexAgent } from "shared/types/chat.js";
import type { DefaultPermissions, EffortLevel, PermissionReviewSettings, UiAgentProviderKind } from "shared/types/index.js";
import { normalizeQuestionRouting, type QuestionRouting } from "shared/types/permissions.js";

/**
 * The fields the Chat page reads off a chat's `metadata` JSON string, each
 * already narrowed to the shape its readers accept. A field that is missing or
 * of the wrong type is absent here, exactly as if the metadata didn't carry it;
 * metadata that doesn't parse (or isn't an object) reads as carrying nothing.
 */
export interface ChatMeta {
  /** The raw `metadata.provider` — non-empty string or null. Not normalized: see {@link providerKindOf}. */
  provider: string | null;
  jobRunId?: string;
  /** Not validated beyond being present: the native-child view trusts the daemon's shape. */
  nativeAgent?: NativeCodexAgent;
  /** Explicit Callboard parentage, when a non-empty string. */
  parentChatId?: string;
  /**
   * The parent the server's tree reads: `parentChatId`, else the legacy
   * `forkedFrom` (backend `getParentChatId`). What a supersede precondition
   * compares against.
   */
  treeParentChatId?: string;
  model?: string;
  effort?: EffortLevel;
  /** The chat's API profile id; absent ⇒ the provider's Default profile. */
  apiProfileId?: string;
  /**
   * The profile this chat's content came from, when it differs from where it
   * runs now (a hand-off or a switch out of a contained profile; #699's
   * `metadata.contentOrigin`). Read leniently — a profile id on the chat's own
   * engine, or `{ provider, id }` — and absent from daemons that predate it.
   */
  contentOrigin?: { provider?: string; id: string };
  /** Present when truthy; still to be run through `normalizePermissions`. */
  defaultPermissions?: DefaultPermissions;
  /** Who besides the human may answer a permission ask. Absent when both are off. */
  review?: PermissionReviewSettings;
  /** Who answers the chat's questions, when the parent does (`metadata.questionRouting`). Absent = the user. */
  questionRouting?: Exclude<QuestionRouting, "user">;
  /** The agent the chat was started from — agent chats run with the agent tool set. */
  agentAlias?: string;
  /** The chat's own space stamp (absent = General). Moving the tree rewrites it. */
  spaceId?: string;
  /** Keys of the starred messages (see utils/starredMessages.ts). Absent when none. */
  starredMessages?: string[];
  /** Revision of `starredMessages`, bumped on every star write. Absent before the first. */
  starredMessagesRev?: number;
  /** True when the chat's git trail (`metadata.gitTrail`) has recorded any branch. Absent otherwise. */
  hasGitTrail?: true;
}

const NO_META: ChatMeta = { provider: null };

function contentOriginOf(value: unknown): ChatMeta["contentOrigin"] {
  if (typeof value === "string" && value) return { id: value };
  if (value && typeof value === "object") {
    const { provider, id, profileId } = value as { provider?: unknown; id?: unknown; profileId?: unknown };
    const ref = typeof id === "string" && id ? id : typeof profileId === "string" && profileId ? profileId : undefined;
    if (ref) return { ...(typeof provider === "string" && provider && { provider }), id: ref };
  }
  return undefined;
}

function questionRoutingOf(value: unknown): ChatMeta["questionRouting"] {
  const routing = normalizeQuestionRouting(value);
  return routing === "user" ? undefined : routing;
}

/** Parse a chat's metadata string once. Never throws. */
export function parseChatMeta(metadata: string | null | undefined): ChatMeta {
  if (!metadata) return NO_META;
  let raw: unknown;
  try {
    raw = JSON.parse(metadata);
  } catch {
    return NO_META;
  }
  if (!raw || typeof raw !== "object") return NO_META;
  const meta = raw as Record<string, unknown>;
  const str = (value: unknown) => (typeof value === "string" ? value : undefined);
  const nonEmpty = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return {
    provider: nonEmpty(meta.provider) ?? null,
    jobRunId: str(meta.jobRunId),
    nativeAgent: (meta.nativeAgent || undefined) as NativeCodexAgent | undefined,
    parentChatId: nonEmpty(meta.parentChatId),
    treeParentChatId: nonEmpty(meta.parentChatId) ?? nonEmpty(meta.forkedFrom),
    model: str(meta.model),
    apiProfileId: nonEmpty(meta.apiProfileId),
    contentOrigin: contentOriginOf(meta.contentOrigin),
    effort: str(meta.effort) as EffortLevel | undefined,
    defaultPermissions: (meta.defaultPermissions || undefined) as DefaultPermissions | undefined,
    review:
      meta.modelReview === true || meta.parentAnswers === true
        ? { modelReview: meta.modelReview === true, parentAnswers: meta.parentAnswers === true }
        : undefined,
    questionRouting: questionRoutingOf(meta.questionRouting),
    agentAlias: nonEmpty(meta.agentAlias),
    spaceId: nonEmpty(meta.spaceId),
    starredMessagesRev: Number.isInteger(meta.starredMessagesRev) ? (meta.starredMessagesRev as number) : undefined,
    starredMessages: Array.isArray(meta.starredMessages) ? meta.starredMessages.filter((key): key is string => typeof key === "string") : undefined,
    hasGitTrail: Array.isArray(meta.gitTrail) && meta.gitTrail.length > 0 ? true : undefined,
  };
}

/**
 * The harness kind a chat runs on, from its raw `metadata.provider`. Anything
 * unrecognized — absent, a retired harness — collapses to "claude-code", so a
 * caller that drives a control from it must check `isRetiredProviderId` first.
 */
export function providerKindOf(provider: string | null): UiAgentProviderKind {
  if (provider === "codex" || provider === "pi") return provider;
  return "claude-code";
}

/**
 * `chat` with its stored API profile set to `profileId`, as the daemon stores it:
 * Default is the absence of `apiProfileId`. For showing an accepted switch
 * before the refetched record arrives. Unparseable metadata is left alone.
 */
export function withApiProfileId<T extends { metadata?: string | null }>(chat: T, profileId: string): T {
  let meta: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(chat.metadata || "{}");
    if (!parsed || typeof parsed !== "object") return chat;
    meta = { ...(parsed as Record<string, unknown>) };
  } catch {
    return chat;
  }
  if (profileId === "default") delete meta.apiProfileId;
  else meta.apiProfileId = profileId;
  return { ...chat, metadata: JSON.stringify(meta) };
}

/** {@link parseChatMeta}, memoized on the metadata string. */
export function useChatMeta(metadata: string | null | undefined): ChatMeta {
  return useMemo(() => parseChatMeta(metadata), [metadata]);
}
