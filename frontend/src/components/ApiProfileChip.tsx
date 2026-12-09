/**
 * The chat header's note of which API profile (Settings → API) the chat runs
 * on. Shown only when it is worth saying: a named profile, a switch waiting
 * for the next message, or a profile that no longer exists (the chat refuses
 * to run until switched). A chat on Default shows nothing, as before profiles.
 */
import { Layers } from "lucide-react";
import type { ApiProfilesListing } from "shared/types/index.js";
import { apiProfileProviderOf } from "../utils/apiProfileChoice";

export interface ApiProfileChipProps {
  listing: ApiProfilesListing | null;
  provider: string;
  /** The chat's stamped profile; undefined ⇒ Default. */
  profileId: string | undefined;
  /** A switch staged for the next message. */
  pendingId: string | null;
  compact?: boolean;
}

export default function ApiProfileChip({ listing, provider, profileId, pendingId, compact }: ApiProfileChipProps) {
  if (!listing) return null;
  const profiles = listing.profiles[apiProfileProviderOf(provider)] ?? [];
  const nameOf = (id: string) => profiles.find((p) => p.id === id)?.name;
  const current = profileId ?? "default";
  const deleted = current !== "default" && !nameOf(current);
  const pending = pendingId !== null && pendingId !== current ? pendingId : null;
  if (!deleted && !pending && current === "default") return null;

  const text = pending ? `→ ${nameOf(pending) ?? "?"}` : deleted ? "Profile deleted" : nameOf(current)!;
  const title = pending
    ? `API profile switches from ${deleted ? "a deleted profile" : (nameOf(current) ?? "Default")} to ${nameOf(pending)} on your next message`
    : deleted
      ? "This chat's API profile was deleted. It will not run until you pick another profile in the composer's model menu."
      : `API profile: ${nameOf(current)} (Settings → API)`;
  const tone = deleted && !pending ? "var(--warning)" : "var(--accent-text)";
  return (
    <span
      title={title}
      aria-label={title}
      data-testid="api-profile-chip"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "1px 6px",
        borderRadius: 4,
        border: `1px solid ${tone}`,
        color: tone,
        fontSize: 11,
        lineHeight: "16px",
        maxWidth: compact ? 96 : 180,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      <Layers size={10} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{text}</span>
    </span>
  );
}
