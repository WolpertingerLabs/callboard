import { useEffect, useId, useState } from "react";
import ModalOverlay from "./ModalOverlay";
import ClaudeModelSelector from "./ClaudeModelSelector";
import CodexModelSelector from "./CodexModelSelector";
import PiModelSelector from "./PiModelSelector";
import type { ForkProvider } from "../api";
import type { ApiProfilesListing } from "shared/types/index.js";
import ApiProfilePicker from "./ApiProfilePicker";
import { chooseApiProfile } from "../utils/apiProfileChoice";
import { getDefaultApiProfiles } from "../utils/localStorage";

interface Props {
  /** Target harness, or null when the modal is closed. */
  target: ForkProvider | null;
  /**
   * The chat's own harness, named in the explanation. `null` for a chat that
   * cannot be forked at all (a retired harness).
   */
  from: ForkProvider | null;
  /** The API profiles, to pick the target engine's (null: none listed — an older daemon). */
  profileListing?: ApiProfilesListing | null;
  /**
   * The name of the named API profile the source chat is on (or is switching
   * to), if it is on one. Its content then never goes to another engine on a
   * preselected profile: the confirm names the target profile, and one must be
   * picked — even when the target engine has only Default.
   */
  sourceProfileName?: string;
  /**
   * The target engine's profiles the source chat's profile allows, when it
   * keeps its content contained (`allowedTargetProfiles`); `null`/omitted: any.
   */
  allowedTargetIds?: string[] | null;
  onCancel: () => void;
  onConfirm: (opts: { model?: string; apiProfile?: string }) => void;
}

const LABELS: Record<ForkProvider, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "pi",
};

/**
 * Confirmation step for handing a conversation to a different harness.
 *
 * Exists mainly to carry the model field: a switch cannot inherit the source
 * chat's model (the ids are per-harness), so without somewhere to choose one
 * every handoff would silently land on the target's global default. The
 * explanatory text is the other half — the fidelity loss is real and easier to
 * accept when stated before the fork than discovered after it.
 */
/**
 * Model state resets between openings because the caller keys this component
 * on the target harness — a different target remounts it, so a slug typed for
 * one harness can't leak into a handoff to another where it means nothing.
 */
export default function ForkHandoffModal({ target, from, profileListing = null, sourceProfileName, allowedTargetIds, onCancel, onConfirm }: Props) {
  const [model, setModel] = useState("");
  const titleId = useId();
  const noteId = useId();
  // The target engine's profile: a hand-off is a new chat there, so it starts
  // on that engine's remembered pick, else its active profile — shown, and
  // always sent, never chosen implicitly by the server.
  const [pickedProfile, setPickedProfile] = useState<string | null>(null);
  const choice =
    target && profileListing ? chooseApiProfile({ listing: profileListing, provider: target, remembered: getDefaultApiProfiles()[target] }) : undefined;
  // From a named profile: nothing preselected, the user picks.
  const mustPick = (sourceProfileName !== undefined || !!allowedTargetIds) && profileListing !== null;
  // Contained, and nothing on this engine allowed: no hand-off from here.
  const noneAllowed = !!allowedTargetIds && allowedTargetIds.length === 0;
  const apiProfile = mustPick ? (pickedProfile ?? "") : (pickedProfile ?? choice?.id);
  const targetProfileName = apiProfile ? (profileListing?.profiles[target ?? "claude-code"]?.find((p) => p.id === apiProfile)?.name ?? apiProfile) : undefined;

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [target, onCancel]);

  if (!target || !from) return null;

  const label = LABELS[target];

  return (
    <ModalOverlay onClose={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={mustPick ? noteId : undefined}
        style={{
          background: "var(--bg)",
          borderRadius: 8,
          padding: 24,
          width: "90%",
          maxWidth: 460,
          border: "1px solid var(--border)",
        }}
      >
        <h2 id={titleId} style={{ margin: "0 0 12px 0", fontSize: 18 }}>
          Continue in {label}
        </h2>

        <p style={{ margin: "0 0 16px 0", fontSize: 14, color: "var(--text)", lineHeight: 1.5 }}>
          Forks this conversation into a new {label} chat, carrying the history up to the message you picked. {LABELS[from]} stays untouched.
        </p>
        <p style={{ margin: "0 0 20px 0", fontSize: 13, color: "var(--text-muted)", lineHeight: 1.5 }}>
          Tool calls carry over as text summaries rather than real tool history, and {label} re-reads the whole conversation on its first reply.
        </p>

        <label htmlFor="fork-handoff-model" style={{ display: "block", fontSize: 13, marginBottom: 6, color: "var(--text)" }}>
          Model <span style={{ color: "var(--text-muted)" }}>— optional</span>
        </label>
        <div style={{ marginBottom: 24 }}>
          {target === "claude-code" && <ClaudeModelSelector id="fork-handoff-model" value={model} onChange={setModel} placeholder="Default model" />}
          {target === "codex" && <CodexModelSelector id="fork-handoff-model" value={model} onChange={setModel} placeholder="Default model" />}
          {target === "pi" && <PiModelSelector id="fork-handoff-model" value={model} onChange={setModel} placeholder="Default model" />}
        </div>
        {mustPick && (
          <p id={noteId} role="note" style={{ margin: "0 0 12px 0", fontSize: 13, color: "var(--warning)", lineHeight: 1.5 }}>
            {noneAllowed
              ? `This chat runs on the ${sourceProfileName ?? "current"} API profile, which keeps its content contained and allows no ${label} profile. To hand it off, allow one in Settings → API.`
              : allowedTargetIds
                ? `This chat runs on the ${sourceProfileName ?? "current"} API profile, which keeps its content contained. Choose one of the ${label} profiles it allows.`
                : `This chat runs on the ${sourceProfileName} API profile. Choose which ${label} profile its history goes to.`}
          </p>
        )}
        {!noneAllowed && (mustPick || apiProfile) && (
          <ApiProfilePicker
            listing={profileListing}
            provider={target}
            value={apiProfile ?? ""}
            onChange={setPickedProfile}
            notice={!mustPick && pickedProfile === null ? choice?.notice : undefined}
            hint={`The ${label} profile the new chat runs on.`}
            label={`${label} API profile`}
            requirePick={mustPick ? "Choose a profile…" : undefined}
            allowedIds={allowedTargetIds}
          />
        )}

        <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
          <button
            type="button"
            onClick={onCancel}
            style={{
              padding: "8px 16px",
              borderRadius: 6,
              fontSize: 14,
              background: "var(--bg-secondary)",
              border: "1px solid var(--border)",
              color: "var(--text)",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={mustPick && !apiProfile}
            title={mustPick && !apiProfile ? `Choose a ${label} API profile first` : undefined}
            onClick={() => onConfirm({ ...(model.trim() && { model: model.trim() }), ...(apiProfile && { apiProfile }) })}
            style={{
              padding: "8px 16px",
              borderRadius: 6,
              fontSize: 14,
              background: "var(--accent)",
              color: "var(--text-on-accent)",
              border: "none",
              cursor: mustPick && !apiProfile ? "not-allowed" : "pointer",
              opacity: mustPick && !apiProfile ? 0.5 : 1,
            }}
          >
            {targetProfileName && profileListing ? `Continue in ${label} on ${targetProfileName}` : `Continue in ${label}`}
          </button>
        </div>
      </div>
    </ModalOverlay>
  );
}
