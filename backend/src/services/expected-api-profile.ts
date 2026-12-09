/**
 * `expectedApiProfile`: a client's statement of which API profile it believes
 * a chat is on, sent with a request that acts on the chat. A tab opened before
 * the chat was switched elsewhere would otherwise send its stale explicit
 * `apiProfile` and switch the chat back, sending the chat's history to the
 * old profile. When the expectation doesn't match the stored profile, the
 * request is refused before it has any effect, and the client re-reads the
 * chat. Omitted (an older bundle): no check, as before.
 *
 * For an explicit switch (`apiProfile`), `expectedApiProfile` is the profile
 * being switched FROM, so the same comparison applies.
 */
import { DEFAULT_API_PROFILE_ID } from "shared/types/index.js";

export const API_PROFILE_CHANGED = "api_profile_changed";

/** A profile id (`prof_…`) or "default": never a name, so a rename can't make two tabs disagree about it. */
const PROFILE_ID_SHAPE = /^prof_[A-Za-z0-9]{1,64}$/;

/** `raw` as an expected profile id; `undefined` when omitted, `{ error }` when malformed. */
export function parseExpectedApiProfile(raw: unknown): { value: string | undefined } | { error: string } {
  if (raw === undefined) return { value: undefined };
  if (typeof raw !== "string" || (raw !== DEFAULT_API_PROFILE_ID && !PROFILE_ID_SHAPE.test(raw))) {
    return { error: 'expectedApiProfile must be a profile id ("prof_…") or "default"' };
  }
  return { value: raw };
}

/** The profile a chat's metadata says it runs on: its stamp, or "default" when unstamped. */
export function storedApiProfile(meta: Readonly<Record<string, unknown>>): string {
  return typeof meta.apiProfileId === "string" && meta.apiProfileId ? meta.apiProfileId : DEFAULT_API_PROFILE_ID;
}

/** The 409 body when `expected` is set and differs from the chat's stored profile. */
export function apiProfileChanged(
  expected: string | undefined,
  meta: Readonly<Record<string, unknown>>,
): { error: string; code: typeof API_PROFILE_CHANGED; currentApiProfile: string } | undefined {
  if (expected === undefined) return undefined;
  const current = storedApiProfile(meta);
  if (current === expected) return undefined;
  return {
    error: "This chat's API profile was changed elsewhere since this page loaded, so nothing was sent. Reload the chat and send again.",
    code: API_PROFILE_CHANGED,
    currentApiProfile: current,
  };
}
