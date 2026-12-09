import { useEffect, useState } from "react";
import type { ApiProfilesListing } from "shared/types/index.js";
import { loadApiProfiles } from "../api";

/**
 * The API profile listing (names and ids, no keys), fetched once per mount.
 * `listing` is `null` until it loads, or when it cannot (an older daemon):
 * callers then show no profile UI and send no profile. `settled` tells the
 * two apart — a send whose profile depends on the listing waits for it.
 */
export function useApiProfilesState(): { listing: ApiProfilesListing | null; settled: boolean } {
  const [state, setState] = useState<{ listing: ApiProfilesListing | null; settled: boolean }>({ listing: null, settled: false });
  useEffect(() => {
    let live = true;
    void loadApiProfiles().then((listing) => {
      if (live) setState({ listing, settled: true });
    });
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/** {@link useApiProfilesState}'s listing alone. */
export function useApiProfiles(): ApiProfilesListing | null {
  return useApiProfilesState().listing;
}
