import { useCallback, useEffect, useState } from "react";
import type { ApiProfilesListing } from "shared/types/index.js";
import { fetchApiProfiles } from "../api";

/**
 * Where the API profile listing stands:
 * - `loading`: not answered yet;
 * - `ready`: `listing` holds it;
 * - `unsupported`: an older daemon without profiles — no profile UI, no
 *   `apiProfile` on requests;
 * - `failed`: the daemon may have profiles but the listing could not be had (an
 *   error, or no answer in time). A send whose profile depends on it — a new
 *   chat — is refused until {@link ApiProfilesState.retry} loads it.
 */
export type ApiProfilesStatus = "loading" | "ready" | "unsupported" | "failed";

export interface ApiProfilesState {
  listing: ApiProfilesListing | null;
  status: ApiProfilesStatus;
  /** `ready` or `unsupported`: what a send needs to know is known. */
  settled: boolean;
  retry: () => void;
}

/** Shown wherever a send is refused because the listing failed. */
export const API_PROFILES_FAILED_REASON = "Couldn't load API profiles, so this chat's profile can't be shown. Retry before sending.";

/** The API profile listing (names and ids, no keys), fetched per mount and on {@link ApiProfilesState.retry}. */
export function useApiProfilesState(): ApiProfilesState {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ listing: ApiProfilesListing | null; status: ApiProfilesStatus }>({ listing: null, status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    setState((current) => (current.status === "loading" ? current : { listing: current.listing, status: "loading" }));
    fetchApiProfiles({ signal: controller.signal }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setState(answer === "unsupported" ? { listing: null, status: "unsupported" } : { listing: answer.listing, status: "ready" });
      },
      () => {
        if (!controller.signal.aborted) setState({ listing: null, status: "failed" });
      },
    );
    return () => controller.abort();
  }, [attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, settled: state.status === "ready" || state.status === "unsupported", retry };
}

/** {@link useApiProfilesState}'s listing alone. */
export function useApiProfiles(): ApiProfilesListing | null {
  return useApiProfilesState().listing;
}
