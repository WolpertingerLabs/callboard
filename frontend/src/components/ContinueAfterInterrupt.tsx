import { AlertTriangle, Loader2, Play } from "lucide-react";
import type { RestartBriefingSummary } from "../utils/continueAfterInterrupt";

/**
 * The button under a transcript whose last turn the user stopped, or a
 * Callboard restart cut off (`afterRestart`). Sits where
 * the "thinking" row would be, left-aligned and quiet: it is an offer, not a
 * prompt the user has to dismiss.
 *
 * `busy` is the restart Continue waiting on the daemon (asked, or accepted
 * and not yet running): disabled, saying so. `warning` says the cut-off run may still be going, before the user
 * clicks. `note` is what its last attempt
 * came to — a skip reason, or an error — said beside the button, which stays
 * so the user can try again.
 */
export function ContinueButton({
  onContinue,
  afterRestart = false,
  busy = false,
  note,
  warning,
}: {
  onContinue: () => void;
  afterRestart?: boolean;
  busy?: boolean;
  note?: { text: string; error: boolean };
  /** Said before the button, with a warning icon: the cut-off run may still be going (`mayStillBeRunning`). */
  warning?: string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 0", flexWrap: "wrap" }}>
      {warning && (
        <div
          data-testid="continue-warning"
          style={{ display: "flex", alignItems: "flex-start", gap: 6, flexBasis: "100%", fontSize: 12, color: "var(--text)", lineHeight: 1.4 }}
        >
          <AlertTriangle size={13} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 1 }} aria-hidden />
          <span>{warning}</span>
        </div>
      )}
      <button
        type="button"
        data-testid="continue-after-interrupt"
        onClick={onContinue}
        disabled={busy}
        aria-busy={busy || undefined}
        title="Resume the interrupted work where it left off"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          // At least the WCAG 2.5.8 24px target, with room to spare on touch.
          minHeight: 28,
          background: "var(--accent)",
          color: "var(--text-on-accent)",
          padding: "4px 12px",
          borderRadius: 4,
          fontSize: 12,
          border: "none",
          cursor: busy ? "default" : "pointer",
          opacity: busy ? 0.6 : 1,
        }}
      >
        {busy ? <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} aria-hidden /> : <Play size={12} aria-hidden />}
        {busy ? "Continuing…" : "Continue"}
      </button>
      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
        {afterRestart ? "Callboard stopped while this was running. Pick up where it was cut off" : "Pick up where it was interrupted"}
      </span>
      {/* Always mounted, so a screen reader hears the note arrive. */}
      <span
        role="status"
        aria-live="polite"
        data-testid="continue-note"
        style={{ fontSize: 12, color: note?.error ? "var(--error)" : "var(--text-muted)", flexBasis: "100%" }}
      >
        {note?.text}
      </span>
    </div>
  );
}

/**
 * What a Continue prompt renders as in the transcript: a divider like the
 * interruption marker above it, not a user bubble of boilerplate.
 *
 * `afterRestart` is the restart briefing's form — "Continued after Callboard
 * restarted" — with the relatives the briefing names in small muted print
 * underneath, so the user can see what the model was told without the prompt.
 */
export function ContinuedDivider({ afterRestart = false, briefing }: { afterRestart?: boolean; briefing?: RestartBriefingSummary }) {
  const lines = briefing
    ? [
        briefing.resumed.length > 0 && `Resumed with it: ${briefing.resumed.join(", ")}`,
        briefing.pending.length > 0 && `Not resumed yet: ${briefing.pending.join(", ")}`,
        briefing.dismissed.length > 0 && `Dismissed: ${briefing.dismissed.join(", ")}`,
      ].filter((line): line is string => !!line)
    : [];
  return (
    <div data-testid="continued-divider" style={{ margin: "12px 0", padding: "0 8px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
        <div style={{ fontSize: 11, color: "var(--text-muted)", fontStyle: "italic", whiteSpace: "nowrap", userSelect: "none" }}>
          {afterRestart ? "Continued after Callboard restarted" : "Continued"}
        </div>
        <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
      </div>
      {lines.length > 0 && (
        <div style={{ marginTop: 4, fontSize: 11, color: "var(--text-muted)", textAlign: "center", lineHeight: 1.4, overflowWrap: "anywhere" }}>
          {lines.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
      )}
    </div>
  );
}
