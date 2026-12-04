import type { CSSProperties } from "react";
import { ChevronDown, ChevronUp, Star } from "lucide-react";

interface Props {
  count: number;
  /** 0-based position of the star last navigated to, or null before the first jump. */
  current: number | null;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  /** Draw a divider on the left: other segments come before these in the group. */
  divided?: boolean;
}

/**
 * Up/down through the chat's starred messages, as segments of a bordered
 * button group in the chat header: the caller draws the group's outline. The
 * arrows take the star's colour and flank the position, to tell them from the
 * user-message arrows beside them. Renders nothing when there are no stars.
 */
export default function StarredMessageNavigator({ count, current, canPrev, canNext, onPrev, onNext, divided = false }: Props) {
  if (count === 0) return null;
  return (
    <div
      role="group"
      aria-label="Starred messages"
      style={{
        display: "flex",
        borderLeft: divided ? "1px solid var(--border)" : "none",
      }}
    >
      <button onClick={onPrev} disabled={!canPrev} title="Previous starred message" aria-label="Previous starred message" style={arrowStyle(canPrev)}>
        <ChevronUp size={16} />
      </button>
      <div
        data-testid="starred-position"
        aria-live="polite"
        title={`${count} starred message${count === 1 ? "" : "s"}`}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          padding: "0 8px",
          background: "var(--bg-secondary, var(--surface))",
          borderLeft: "1px solid var(--border)",
          borderRight: "1px solid var(--border)",
          fontSize: 12,
          fontVariantNumeric: "tabular-nums",
          color: "var(--text-muted)",
          whiteSpace: "nowrap",
        }}
      >
        <Star size={12} fill="currentColor" style={{ color: "var(--warning)", flexShrink: 0 }} />
        {/* As wide as "count / count", so the next arrow stays put under the pointer. */}
        <span style={{ minWidth: `${String(count).length * 2 + 2}ch`, textAlign: "center" }}>{`${current === null ? "–" : current + 1} / ${count}`}</span>
      </div>
      <button onClick={onNext} disabled={!canNext} title="Next starred message" aria-label="Next starred message" style={arrowStyle(canNext)}>
        <ChevronDown size={16} />
      </button>
    </div>
  );
}

const arrowStyle = (enabled: boolean): CSSProperties => ({
  padding: "8px",
  background: "var(--bg-secondary, var(--surface))",
  border: "none",
  color: enabled ? "var(--warning)" : "var(--text-muted)",
  opacity: enabled ? 1 : 0.4,
  cursor: enabled ? "pointer" : "default",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  transition: "all 0.15s ease",
});
