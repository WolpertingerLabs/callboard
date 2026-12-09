/**
 * Which API profile (Settings → API) a chat runs on: the New Chat panel's
 * choice for the chat about to start, and the composer's switch for an
 * existing chat's next message. Renders nothing for a provider with only its
 * Default profile — unless there is a notice to show (a remembered profile
 * that was deleted), which is never swallowed.
 */
import { useId } from "react";
import { Layers } from "lucide-react";
import type { ApiProfilesListing } from "shared/types/index.js";
import { apiProfileProviderOf, hasProfileChoice } from "../utils/apiProfileChoice";

export interface ApiProfilePickerProps {
  listing: ApiProfilesListing | null;
  /** The chat's engine. */
  provider: string;
  value: string;
  onChange: (id: string) => void;
  /** Shown under the select, e.g. a deleted remembered profile. */
  notice?: string;
  /** Extra help under the select. */
  hint?: string;
  disabled?: boolean;
  label?: string;
  /**
   * For automations: offer `""` — no pinned profile, so each run uses whichever
   * is active when it fires — labelled with this text.
   */
  followActiveLabel?: string;
  /**
   * The user must choose: the select is always shown (even for an engine with
   * only Default), `value` may be `""` (nothing picked yet, shown as this
   * placeholder), and no profile is preselected. For content leaving a chat on
   * a named profile for another engine.
   */
  requirePick?: string;
  /**
   * The only profiles to offer (a contained source's allowed targets, see
   * `allowedTargetProfiles`); `null`/omitted offers every profile.
   */
  allowedIds?: string[] | null;
}

export default function ApiProfilePicker({
  listing,
  provider,
  value,
  onChange,
  notice,
  hint,
  disabled,
  label = "API profile",
  followActiveLabel,
  requirePick,
  allowedIds,
}: ApiProfilePickerProps) {
  const id = useId();
  const noticeId = useId();
  if (!listing) return null;
  const key = apiProfileProviderOf(provider);
  const listed = listing.profiles[key] ?? [];
  const profiles = allowedIds ? listed.filter((p) => allowedIds.includes(p.id)) : listed;
  const active = listing.active[key];
  const unpicked = requirePick !== undefined && value === "";
  const known = unpicked || (followActiveLabel !== undefined && value === "") || profiles.some((p) => p.id === value);
  // A deleted current profile always gets the select: it is how the chat is switched back to a live one.
  // A contained source narrowing the list still shows it (and the hint saying
  // why), even down to one: the user sees what is and isn't offered.
  const restricted = !!allowedIds && profiles.length < listed.length;
  const showSelect = requirePick !== undefined || restricted || hasProfileChoice(listing, provider) || !known;
  if (!showSelect && !notice) return null;
  return (
    <div style={{ marginBottom: 12 }} data-testid="api-profile-picker">
      <label htmlFor={id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 500, color: "var(--text)", marginBottom: 4 }}>
        <Layers size={14} aria-hidden="true" style={{ color: "var(--accent-text)" }} />
        {label}
      </label>
      {showSelect && (
        <select
          id={id}
          value={known ? value : ""}
          disabled={disabled}
          aria-describedby={notice ? noticeId : undefined}
          onChange={(e) => onChange(e.target.value)}
          style={{
            width: "100%",
            padding: "8px 10px",
            minHeight: 36,
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--surface)",
            color: "var(--text)",
            fontSize: 13,
          }}
        >
          {!known && (
            <option value="" disabled>
              (deleted profile)
            </option>
          )}
          {unpicked && (
            <option value="" disabled>
              {requirePick}
            </option>
          )}
          {followActiveLabel !== undefined && <option value="">{followActiveLabel}</option>}
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.id === active ? " (active)" : ""}
            </option>
          ))}
        </select>
      )}
      {notice && (
        <div id={noticeId} role="status" style={{ fontSize: 12, color: "var(--warning)", marginTop: 4 }}>
          {notice}
        </div>
      )}
      {hint && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>{hint}</div>}
    </div>
  );
}
