/**
 * Which API profile a session started on someone's behalf runs on, when it
 * names none: a start_chat_session child, a job step. Kept apart from the
 * modules that call it so it can be tested on its own.
 */
import type { JobRun } from "shared/types/index.js";
import { ApiProfileMissingError, resolveApiProfileSelection, type EffectiveSettings } from "./effective-settings.js";

/**
 * The API profile a chat started by start_chat_session runs on. Explicit
 * wins; else a child on the caller's own engine inherits the caller's profile;
 * else the engine's active profile. Returned resolved, with the settings the
 * child's preflight (effort check) uses.
 */
export function childApiProfile(
  requested: string | undefined,
  childProvider: string | undefined,
  callerProvider: string | undefined,
  callerProfileId: string | undefined,
): { ok: true; id: string; name: string; source: "explicit" | "inherited" | "active"; settings: EffectiveSettings } | { ok: false; message: string } {
  const sameEngine = callerProvider !== undefined && (callerProvider || "claude-code") === (childProvider || "claude-code");
  const inherited = requested === undefined && sameEngine && callerProfileId ? callerProfileId : undefined;
  const profile = requested ?? inherited;
  try {
    const selection = resolveApiProfileSelection({ kind: "new-chat", provider: childProvider, ...(profile && { profile }) });
    return {
      ok: true,
      id: selection.profileId,
      name: selection.profileName,
      source: requested !== undefined ? "explicit" : inherited ? "inherited" : "active",
      settings: selection.settings,
    };
  } catch (err) {
    if (err instanceof ApiProfileMissingError) return { ok: false, message: err.message };
    throw err;
  }
}

/**
 * Which API profile a step session runs on, by name or id, or `undefined` for
 * the provider's active profile: the step's own; the job default when the
 * step runs on the job's default provider (profiles belong to one provider,
 * like model ids); the spawning chat's when on its provider.
 */
export function resolveJobSessionApiProfile(
  step: { provider?: string; apiProfile?: string },
  defaults: { provider?: string; apiProfile?: string },
  spawned: JobRun["spawnApiProfile"],
  provider: string,
): string | undefined {
  if (step.apiProfile?.trim()) return step.apiProfile.trim();
  if (defaults.apiProfile?.trim() && provider === (defaults.provider ?? "claude-code")) return defaults.apiProfile.trim();
  if (spawned && (spawned.provider || "claude-code") === provider) return spawned.apiProfileId;
  return undefined;
}
