/**
 * The grant of one `render_artifact` mount, decided from the artifact as it is
 * now: {@link judgeRender} before mounting, {@link recheckGrant} while it runs.
 * A render shown in a chat is also held to that chat's live permissions
 * ({@link policyCeiling}).
 */
import { artifactPolicyCeiling, getArtifact, getChatPermissions, minArtifactStorageAccess } from "../api";
import type { Artifact, ArtifactStorageAccess, DefaultPermissions, RenderArtifactToolResult } from "../api";
import { createSharedLookup, type RequestBudget, type SharedLookup } from "./artifactBudget";

/**
 * What mounting this render is allowed to do, decided from the artifact as it
 * is NOW — not as it was when the tool result was written.
 */
export type Verdict = { status: "checking" } | { status: "ok"; access: ArtifactStorageAccess; sha256: string } | { status: "refused"; reason: string };

/**
 * A render_artifact result is frozen in the chat transcript, but the artifact
 * it names is not: it can lose access, be deleted, have the version pruned, or
 * be deleted and recreated (versions restart at 1, so "v1" is now different
 * code). So before anything is mounted the host re-reads the artifact and:
 *
 * - refuses (nothing mounted, a clear message) if the artifact or the version
 *   is gone, or the version's sha256 no longer matches the one the result
 *   pinned — that is not the code the grant was made for;
 * - refuses a storage-bound result with no sha256 (written before pinning
 *   existed): its grant cannot be tied to any particular code;
 * - otherwise grants the lesser of the result's access and the artifact's
 *   current declared access (unbound ⇒ none), pinned to the sha256 it checked:
 *   the frame's src carries it and the server refuses to serve other bytes,
 *   and the live bridge re-runs this same judgement before writes (see
 *   {@link recheckGrant}).
 *
 * Fail closed: an error fetching the artifact is a refusal too.
 */
export function judgeRender(data: RenderArtifactToolResult, artifact: Artifact): Verdict {
  const v = artifact.versions.find((x) => x.version === data.version);
  if (!v && data.version > artifact.currentVersion) {
    return { status: "refused", reason: `version ${data.version} of "${artifact.name}" does not exist — the latest is v${artifact.currentVersion}.` };
  }
  if (!v) {
    return { status: "refused", reason: `version ${data.version} of "${artifact.name}" is no longer kept — render the artifact again.` };
  }
  if (data.sha256 !== undefined && v.sha256 !== data.sha256) {
    return {
      status: "refused",
      reason: `version ${data.version} of "${artifact.id}" has been replaced since this was rendered (the artifact was deleted and recreated), so it is not run here — render the artifact again.`,
    };
  }
  if (data.storage_key && data.sha256 === undefined) {
    return {
      status: "refused",
      reason: "this render predates version pinning, so its storage grant cannot be verified — render the artifact again.",
    };
  }
  if (artifact.contentType !== data.content_type) {
    return { status: "refused", reason: `"${artifact.id}" is no longer a ${data.content_type} artifact — render it again.` };
  }
  return { status: "ok", access: data.storage_key ? minArtifactStorageAccess(data.storage_access, artifact.storageAccess) : "none", sha256: v.sha256 };
}

/**
 * Every re-check in the tab goes through this one lookup of `GET
 * /api/artifacts/:id`, shared per artifact: all mounts of an artifact reuse a
 * fetch fresh enough for the caller (see createSharedLookup), and the
 * renderer's judgement before mounting seeds it.
 */
export const artifactLookup: SharedLookup<Artifact> = createSharedLookup((id) => getArtifact(id));

/**
 * On whose authority a render runs.
 *
 * - `user` — the person opened it themselves (the standalone artifact page,
 *   the Settings preview): only the artifact's own grant applies.
 * - `chat` — an agent rendered it in chat `chatId`: the grant is also capped
 *   by that chat's live permissions. No `chatId` (the bubble could not say
 *   which chat it is in) means no storage at all.
 */
export type ArtifactOwner = { kind: "user" } | { kind: "chat"; chatId?: string };

export const USER_OWNER: ArtifactOwner = { kind: "user" };

/**
 * Every policy check in the tab goes through this one lookup of `GET
 * /api/chats/:id/permissions`, shared per chat like {@link artifactLookup}.
 */
export const chatPolicyLookup: SharedLookup<DefaultPermissions | null> = createSharedLookup((id) => getChatPermissions(id));

/** A 404 the API itself answered (its JSON `error`), not a proxy's page. */
function isNotFound(err: unknown): boolean {
  return err instanceof Error && /not found/i.test(err.message);
}

/**
 * The most `owner` lets this render do with its binding, from a policy check
 * that started at most `maxAgeMs` ago (shared; a new fetch spends one token
 * of `budget`): `artifactPolicyCeiling` over the chat's effective
 * permissions. A user owner is not capped. A chat with no id, or one the API
 * says does not exist, gets "none". Throws when the policy could not be
 * looked at, like {@link recheckGrant}.
 */
export async function policyCeiling(
  owner: ArtifactOwner,
  data: RenderArtifactToolResult,
  maxAgeMs: number,
  budget: RequestBudget | null,
  lookup: SharedLookup<DefaultPermissions | null> = chatPolicyLookup,
): Promise<ArtifactStorageAccess> {
  if (owner.kind === "user") return "readwrite";
  if (!owner.chatId) return "none";
  let perms: DefaultPermissions | null;
  try {
    perms = await lookup.get(owner.chatId, maxAgeMs, budget);
  } catch (err) {
    if (isNotFound(err)) return "none";
    throw err;
  }
  return artifactPolicyCeiling(perms, data.storage_write_approved === true);
}

/** `verdict` with its access lowered to `ceiling`; refusals pass through. */
export function capVerdict(verdict: Verdict, ceiling: ArtifactStorageAccess): Verdict {
  return verdict.status === "ok" ? { ...verdict, access: minArtifactStorageAccess(verdict.access, ceiling) } : verdict;
}

/**
 * The live bridge's re-check: {@link judgeRender} against the artifact as
 * seen by a check that started at most `maxAgeMs` ago (shared; a new fetch
 * spends one token of `budget`), for the bytes this mount is running
 * (`servedSha256`), capped by {@link policyCeiling} for `owner` (checked as
 * fresh, from the same budget). Anything but the same code still granted is
 * "none" — deleted (a 404 the server itself reported), replaced, pruned,
 * lowered.
 * Throws only when the artifact could not be looked at — over budget
 * (RateLimitedError), aborted, a 5xx, a 404 that is not the API's own answer
 * (a proxy's HTML page) — and the bridge then refuses that one request but
 * keeps the grant.
 */
export async function recheckGrant(
  data: RenderArtifactToolResult,
  servedSha256: string,
  owner: ArtifactOwner,
  maxAgeMs: number,
  budget: RequestBudget | null,
  lookups: { artifact?: SharedLookup<Artifact>; policy?: SharedLookup<DefaultPermissions | null> } = {},
): Promise<ArtifactStorageAccess> {
  let artifact: Artifact;
  try {
    artifact = await (lookups.artifact ?? artifactLookup).get(data.artifact_id, maxAgeMs, budget);
  } catch (err) {
    if (isNotFound(err)) return "none";
    throw err;
  }
  const verdict = judgeRender(data, artifact);
  const granted = verdict.status === "ok" && verdict.sha256 === servedSha256 ? verdict.access : "none";
  // Nothing left to cap: no need to look at the chat.
  if (granted === "none") return "none";
  return minArtifactStorageAccess(granted, await policyCeiling(owner, data, maxAgeMs, budget, lookups.policy));
}
