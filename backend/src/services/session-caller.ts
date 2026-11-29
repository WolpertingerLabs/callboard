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

/** Deepest parent chain {@link resumeProxyCaller} walks before failing closed. */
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

/** "fail" = a parent record is missing, or the chain cycles or runs too deep. */
function derivePin(meta: Record<string, unknown>, visited: Set<string>): string | undefined | "fail" {
  const parentId = parentOf(meta);
  if (!parentId) return undefined;
  if (visited.has(parentId) || visited.size >= MAX_PIN_DEPTH) return "fail";
  visited.add(parentId);
  const parent = chatFileService.getChat(parentId);
  if (!parent) return "fail";
  const parentMeta = parseChatMetadataRecord(parent.metadata);
  let parentIdentity = identityFromMetadata(parentMeta);
  if (!isRestrictedSession(parentIdentity)) {
    const inherited = derivePin(parentMeta, visited);
    if (inherited === "fail") return "fail";
    if (inherited !== undefined) parentIdentity = { proxyCaller: inherited };
  }
  return childProxyCaller(parentIdentity);
}

/**
 * The `proxyCaller` pin a resumed non-agent chat runs with.
 *
 * A stored identity (an agent, or a pin) wins. A chat from before children
 * were pinned carries only its parent pointer; its pin is derived from that
 * lineage the same way {@link childProxyCaller} would have set it at start:
 * the nearest restricted ancestor's caller, or none (undefined) when every
 * ancestor is an operator chat. A root chat is unchanged. A chain that can't
 * be followed (a parent record is gone, a cycle, too deep) fails closed to
 * `""` — no caller — rather than to the default caller.
 *
 * A derived pin is persisted on the chat (once), unless `persist: false`, so
 * later resumes stay stable even if the lineage changes.
 */
export function resumeProxyCaller(chatId: string, meta: Record<string, unknown>, opts?: { persist?: boolean }): string | undefined {
  const stored = identityFromMetadata(meta);
  if (stored.agentAlias) return stored.proxyCaller;
  if (typeof stored.proxyCaller === "string") return stored.proxyCaller;
  const derived = derivePin(meta, new Set([chatId]));
  const pin = derived === "fail" ? "" : derived;
  if (pin === undefined) return undefined;
  if (opts?.persist !== false) {
    chatFileService.updateChatMetadata(chatId, { proxyCaller: pin }, { touch: false });
    log.info(`Chat ${chatId}: pinned to ${pin ? `caller "${pin}"` : "no caller"} from its lineage${derived === "fail" ? " (lineage incomplete)" : ""}`);
  }
  return pin;
}
