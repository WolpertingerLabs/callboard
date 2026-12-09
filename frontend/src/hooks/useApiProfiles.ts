import { useEffect, useState } from "react";
import type { ApiProfilesListing } from "shared/types/index.js";
import { loadApiProfiles } from "../api";

/**
 * The API profile listing (names and ids, no keys), fetched once per mount.
 * `null` until it loads, or when it cannot: callers then show no profile UI
 * and send no profile, so the server uses the active one.
 */
export function useApiProfiles(): ApiProfilesListing | null {
  const [listing, setListing] = useState<ApiProfilesListing | null>(null);
  useEffect(() => {
    let live = true;
    void loadApiProfiles().then((l) => {
      if (live) setListing(l);
    });
    return () => {
      live = false;
    };
  }, []);
  return listing;
}
