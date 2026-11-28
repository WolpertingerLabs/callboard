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
