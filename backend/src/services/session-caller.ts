/**
 * Which drawlatch caller (proxy identity) a session runs as, and what it hands
 * on to the sessions it starts.
 *
 * A session is one of:
 *
 * - **an agent session** (`agentAlias`): exactly the agent's operator-assigned
 *   binding, or none — never the default caller;
 * - **a pinned session** (`proxyCaller` set, no agent): a chat started from an
 *   agent's context (a child of an agent, or of another pinned chat). It runs
 *   as that caller, `""` meaning none;
 * - **an operator session** (neither): the configured default caller.
 *
 * Agent and pinned sessions are "restricted": a child they start without an
 * agent is pinned to their own resolved caller, so an agent with no binding
 * (or a limited one) cannot reach the default caller through a child. The pin
 * is persisted on the child's chat record (`proxyCaller` metadata), so a
 * continuation keeps it.
 */
import type { JobPrincipal } from "shared";
import { getAgent } from "./agent-file-service.js";
import { resolveAgentKeyAlias, resolveDefaultCaller } from "./agent-settings.js";
import { chatFileService } from "./chat-file-service.js";
import { parseChatMetadataRecord } from "../utils/chat-metadata.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("session-caller");

export interface SessionIdentity {
  agentAlias?: string;
  proxyCaller?: string;
}

/** Read the identity fields a chat record's parsed metadata carries. */
export function identityFromMetadata(meta: Record<string, unknown> | null | undefined): SessionIdentity {
  return {
    ...(typeof meta?.agentAlias === "string" && meta.agentAlias && { agentAlias: meta.agentAlias }),
    ...(typeof meta?.proxyCaller === "string" && { proxyCaller: meta.proxyCaller }),
  };
}

/** An agent session, or one pinned to an agent's caller. */
export function isRestrictedSession(identity: SessionIdentity): boolean {
  return !!identity.agentAlias || typeof identity.proxyCaller === "string";
}

/** The drawlatch caller the session runs as; undefined = no proxy identity. */
export function resolveSessionCaller(identity: SessionIdentity): string | undefined {
  if (identity.agentAlias) {
    const agent = getAgent(identity.agentAlias);
    return (agent && resolveAgentKeyAlias(agent).mcpKeyAlias) || undefined;
  }
  if (typeof identity.proxyCaller === "string") return identity.proxyCaller || undefined;
  return resolveDefaultCaller();
}

/**
 * The `proxyCaller` pin for a non-agent session started by `parent`:
 * undefined for an operator parent (the child keeps today's default-caller
 * behaviour), else the parent's resolved caller (`""`: none).
 */
export function childProxyCaller(parent: SessionIdentity): string | undefined {
  return isRestrictedSession(parent) ? (resolveSessionCaller(parent) ?? "") : undefined;
}

/**
 * The job principal for a job written from this session (job-store
 * `principalViolations`): the agent, or the pinned caller; undefined for an
 * operator session.
 */
export function jobPrincipalFor(identity: SessionIdentity): JobPrincipal | undefined {
  if (identity.agentAlias) return { agentAlias: identity.agentAlias };
  if (typeof identity.proxyCaller === "string") return { proxyCaller: identity.proxyCaller };
  return undefined;
}

/**
 * The metadata marker saying a chat's identity was decided when its record was
 * written: `agentAlias`, else `proxyCaller` (a pin, `""` = none), else neither
 * — an operator chat, the default caller. Every record written from now on
 * carries it (chat-file-service stamps it at creation, with the identity
 * {@link creationIdentityFields} derives). A record without it is "legacy":
 * written before identities were stamped, so its identity is derived from its
 * lineage ({@link resumeProxyCaller}) and then stamped too.
 */
export const CALLER_STAMP_KEY = "callerPinned";

/** Whether a record's identity fields are authoritative (see {@link CALLER_STAMP_KEY}). */
export function isCallerStamped(meta: Record<string, unknown> | null | undefined): boolean {
  return meta?.[CALLER_STAMP_KEY] === true;
}

/** Deepest parent chain the lineage derivation walks before failing closed. */
const MAX_PIN_DEPTH = 64;

/**
 * Parent pointer, aliasing legacy `forkedFrom` — chat-lineage's
 * `getParentChatId`, inlined because chat-lineage imports claude.ts, which
 * imports this module.
 */
function parentOf(meta: Record<string, unknown>): string | undefined {
  const parent = meta.parentChatId ?? meta.forkedFrom;
  return typeof parent === "string" && parent.length > 0 ? parent : undefined;
}

/**
 * The pin a non-agent chat with no stored pin gets from its parent: the
 * parent's own caller when it is restricted, none (undefined) when it is an
 * operator chat. A stamped parent's identity is authoritative; only a legacy
 * parent is itself derived, recursively. "fail" = a legacy chain that can't be
 * followed (a parent record missing, a cycle, too deep).
 */
function derivePin(meta: Record<string, unknown>, visited: Set<string>): string | undefined | "fail" {
  const parentId = parentOf(meta);
  if (!parentId) return undefined;
  if (visited.has(parentId) || visited.size >= MAX_PIN_DEPTH) return "fail";
  visited.add(parentId);
  const parent = chatFileService.getChat(parentId);
  if (!parent) return "fail";
  const parentMeta = parseChatMetadataRecord(parent.metadata);
  let parentIdentity = identityFromMetadata(parentMeta);
  if (!isRestrictedSession(parentIdentity) && !isCallerStamped(parentMeta)) {
    const inherited = derivePin(parentMeta, visited);
    if (inherited === "fail") return "fail";
    if (inherited !== undefined) parentIdentity = { proxyCaller: inherited };
  }
  return childProxyCaller(parentIdentity);
}

/**
 * The pin a chat runs with: its stored identity when it has one or is stamped,
 * else (legacy) the one derived from its lineage, failing closed to `""`.
 * `derived` says whether it came from the lineage.
 */
function effectivePin(chatId: string | undefined, meta: Record<string, unknown>): { pin: string | undefined; derived: boolean; incomplete: boolean } {
  const stored = identityFromMetadata(meta);
  if (stored.agentAlias || typeof stored.proxyCaller === "string" || isCallerStamped(meta)) {
    return { pin: stored.agentAlias ? undefined : stored.proxyCaller, derived: false, incomplete: false };
  }
  const derived = derivePin(meta, new Set(chatId ? [chatId] : []));
  return { pin: derived === "fail" ? "" : derived, derived: true, incomplete: derived === "fail" };
}

/**
 * The identity fields to write on a NEW chat record, whose metadata is
 * `meta`: the stamp, plus — for a non-agent chat with no pin of its own — the
 * pin its parent gives it (none for an operator lineage). Empty when the
 * metadata is already stamped. The parent normally still exists at creation;
 * a missing one fails closed to `""`.
 */
export function creationIdentityFields(meta: Record<string, unknown>, chatId?: string): Record<string, unknown> {
  if (isCallerStamped(meta)) return {};
  const { pin, derived } = effectivePin(chatId, meta);
  return { [CALLER_STAMP_KEY]: true, ...(derived && pin !== undefined && { proxyCaller: pin }) };
}

/**
 * Stamp `meta` (a new chat's metadata, about to be written) in place with
 * {@link creationIdentityFields}; returns the pin the chat runs with. For
 * sendMessage's new-chat path, so the first turn already runs as the identity
 * the record will carry.
 */
export function stampNewChatIdentity(meta: Record<string, unknown>): string | undefined {
  Object.assign(meta, creationIdentityFields(meta));
  return meta.agentAlias ? undefined : typeof meta.proxyCaller === "string" ? meta.proxyCaller : undefined;
}

/**
 * Stamp a legacy record with the identity derived from its lineage, so it no
 * longer depends on that lineage: before an ancestor is deleted, before the
 * chat is detached from its parent, or at its first resume. No-op (returns
 * the stored pin) for a stamped or pinned record.
 */
export function stampLegacyIdentity(chatId: string, meta: Record<string, unknown>, why: string): string | undefined {
  const { pin, derived, incomplete } = effectivePin(chatId, meta);
  if (!derived) return pin;
  chatFileService.updateChatMetadata(chatId, { [CALLER_STAMP_KEY]: true, ...(pin !== undefined && { proxyCaller: pin }) }, { touch: false });
  log.info(
    `Chat ${chatId}: identity stamped ${why} — ${pin === undefined ? "operator (default caller)" : pin ? `caller "${pin}"` : "no caller"}${incomplete ? " (lineage incomplete)" : ""}`,
  );
  return pin;
}

/**
 * The `proxyCaller` pin a resumed non-agent chat runs with.
 *
 * A stamped record's identity is authoritative, and a stored pin wins. A
 * legacy record (written before identities were stamped) carries only its
 * parent pointer, so its pin is derived from that lineage the way
 * {@link childProxyCaller} would have set it at start: the nearest restricted
 * ancestor's caller, or none (undefined) when every ancestor is an operator
 * chat. A legacy chain that can't be followed (a parent record is gone, a
 * cycle, too deep) fails closed to `""` — no caller — rather than to the
 * default caller.
 *
 * Unless `persist: false`, a legacy record is then stamped with what was
 * derived, so it no longer depends on its lineage.
 */
export function resumeProxyCaller(chatId: string, meta: Record<string, unknown>, opts?: { persist?: boolean }): string | undefined {
  const { pin, derived } = effectivePin(chatId, meta);
  if (derived && opts?.persist !== false) stampLegacyIdentity(chatId, meta, "from its lineage at resume");
  return pin;
}

type ChatRecordLike = { id: string; session_id: string; metadata?: string | null };

/** Records grouped by their parent pointer, for {@link stampChildrenBeforeDelete}. Built once per batch. */
export function childrenByParent<T extends ChatRecordLike>(records: Iterable<T>): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const record of records) {
    const parentId = parentOf(parseChatMetadataRecord(record.metadata));
    if (!parentId) continue;
    const list = index.get(parentId);
    if (list) list.push(record);
    else index.set(parentId, [record]);
  }
  return index;
}

/**
 * Before a chat is deleted (`deletedIds`: every id it is known by): stamp
 * each direct child that is still legacy with the identity it derives now,
 * while the lineage still exists, so deleting an ancestor can never change a
 * descendant's caller. Each child is re-read fresh before it is stamped.
 */
export function stampChildrenBeforeDelete(deletedIds: ReadonlySet<string>, children: ReadonlyMap<string, ChatRecordLike[]>): void {
  const seen = new Set<string>();
  for (const parentId of deletedIds) {
    for (const candidate of children.get(parentId) ?? []) {
      if (deletedIds.has(candidate.id) || seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const fresh = chatFileService.getChat(candidate.id);
      if (!fresh) continue;
      const meta = parseChatMetadataRecord(fresh.metadata);
      if (parentOf(meta) !== parentId) continue;
      // Best effort: a child left unstamped fails closed (no caller) later, so
      // a failed write here must not block the delete.
      try {
        stampLegacyIdentity(fresh.id, meta, "before its parent was deleted");
      } catch (error) {
        log.warn(`Chat ${fresh.id}: could not stamp its identity before its parent was deleted: ${(error as Error).message}`);
      }
    }
  }
}

/**
 * The `proxyCaller` a chat made out of `meta`'s history (fork, aside, handoff,
 * compression, rerun) inherits: the source's own pin, or for a legacy source
 * the one its lineage gives it. Undefined for an agent or operator source.
 */
export function inheritedProxyCaller(chatId: string | undefined, meta: Record<string, unknown>): string | undefined {
  if (meta.agentAlias) return undefined;
  return effectivePin(chatId, meta).pin;
}
