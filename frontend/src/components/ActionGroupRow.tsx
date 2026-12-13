/**
 * One folded run of agent actions — tool calls, thinking, orphan results —
 * as a summary header that opens to the very rows it stands for. See
 * `plans/collapse-agent-actions.md` and `utils/actionGrouping.ts`.
 *
 * Memoised: `Chat` re-renders on every stream event, and a long transcript has
 * many of these. A collapsed group mounts none of its children.
 */
import { Fragment, memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ChevronUp, RotateCw } from "lucide-react";
import type { ActionGroup } from "../utils/actionGrouping";
import type { DisplayItem } from "../utils/toolGrouping";
import { useRelativeTime } from "../hooks/useRelativeTime";
import { formatElapsed } from "./ToolCallBubble";
import { getToolDisplayName, getToolIntent, getToolSummary } from "./toolFormatting";

/** How many tools the settled summary names. */
const TOP_TOOLS = 3;

interface ActionGroupRowProps {
  group: ActionGroup;
  open: boolean;
  /** The chat is streaming and this is the newest thing in it. */
  live: boolean;
  /** Stable: called with the group's key. */
  /**
   * Stable. Called with the group and the viewport top (px) of the control
   * that was clicked, so the caller can keep that spot where it was.
   */
  onToggle: (group: ActionGroup, anchorTop: number) => void;
  /** Builds one folded item's row, exactly as the transcript would without folding. */
  renderItem: (item: DisplayItem) => ReactNode;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A duration for the header; sub-second runs read `<1s`, not `0s`. */
function formatSpan(ms: number): string {
  return ms < 1000 ? "<1s" : formatElapsed(ms);
}

/** Seconds that tick while `active`, and never otherwise — a settled transcript runs no timers. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    // Catch up at once: `now` may date from a mount long before going live.
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [active]);
  return now;
}

function ActionGroupRow({ group, open, live, onToggle, renderItem }: ActionGroupRowProps) {
  const { stats } = group;
  const bodyId = useId();
  const headerRef = useRef<HTMLButtonElement>(null);
  // The Hide row unmounts as the group closes. If it had focus (a keyboard
  // activation), hand focus to the header, or it falls to <body> and the next
  // Tab starts from the top of the transcript. No scroll: the caller anchors.
  const focusHeaderOnClose = useRef(false);
  useLayoutEffect(() => {
    if (open || !focusHeaderOnClose.current) return;
    focusHeaderOnClose.current = false;
    headerRef.current?.focus({ preventScroll: true });
  }, [open]);
  const now = useNow(live);

  const lastIso = useMemo(() => (stats.lastMs === null ? undefined : new Date(stats.lastMs).toISOString()), [stats.lastMs]);
  const lastRelative = useRelativeTime(live ? undefined : lastIso);

  // The running action, named the way its own row's header names it.
  const running = live ? stats.running : null;
  const runningLabel = useMemo(() => {
    if (!running) return null;
    const raw = running.toolUse.toolName || "unknown";
    const name = running.toolUse.toolName ? getToolDisplayName(raw) : "unknown";
    const intent = getToolIntent(raw, running.toolUse.content);
    const detail = intent ? intent.description : getToolSummary(raw, running.toolUse.content).replace(/^\s*[-–:]\s*/, "");
    return detail ? `${name} – ${detail}` : name;
  }, [running]);
  const runningStartedMs = running?.toolUse.timestamp ? Date.parse(running.toolUse.timestamp) : NaN;

  const parts: string[] = [];
  if (live) parts.push("Working");
  parts.push(plural(stats.actions, "action"));
  if (stats.thinking > 0) parts.push(`${stats.thinking} thinking`);
  if (stats.agentReports > 0) parts.push(plural(stats.agentReports, "agent report"));
  // Both durations count from `spanStartMs` (the prompt or reply the run
  // follows, when that bounds it), so the final figure continues the clock.
  // "Last action" is the run's own: it tells working from wedged.
  if (live && stats.spanStartMs !== null) parts.push(formatSpan(Math.max(0, now - stats.spanStartMs)));
  else if (!live && stats.spanMs !== null) parts.push(formatSpan(stats.spanMs));
  if (live && stats.lastMs !== null) parts.push(`last action ${formatSpan(Math.max(0, now - stats.lastMs))} ago`);

  const chips = live ? [] : stats.byTool.slice(0, TOP_TOOLS);
  // Not rebuilt by the header's own ticks (live clock, relative time).
  const body = useMemo(() => (open ? group.items.map(renderItem) : null), [open, group.items, renderItem]);

  return (
    <div data-testid="action-group" data-action-group-key={group.key} style={{ margin: "4px 0" }}>
      <button
        ref={headerRef}
        type="button"
        onClick={(e) => onToggle(group, e.currentTarget.getBoundingClientRect().top)}
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        // While folded the header *is* the run's row: jumps and selection that
        // look for the first item's index find it here. Open, the rows carry
        // their own indices and the header steps aside, so no index is nested.
        data-message-index={open ? undefined : group.firstIndex}
        title={open ? "Hide these actions" : "Show these actions"}
        style={{
          display: "block",
          width: "100%",
          textAlign: "left",
          background: "transparent",
          border: "none",
          borderLeft: "2px solid var(--accent)",
          borderRadius: 0,
          padding: open ? "4px 12px" : "6px 12px",
          margin: 0,
          fontSize: 13,
          color: "var(--text-muted)",
          cursor: "pointer",
        }}
      >
        <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: "1 1 auto" }}>
            <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
              {open ? <ChevronDown size={12} style={{ opacity: 0.5 }} /> : <ChevronRight size={12} style={{ opacity: 0.5 }} />}
            </span>
            {live && (
              <RotateCw
                size={12}
                aria-hidden
                data-testid="action-group-spinner"
                style={{ flexShrink: 0, color: "var(--accent-text)", animation: "spin 1s linear infinite" }}
              />
            )}
            <span data-testid="action-group-summary" style={{ fontWeight: 500, fontVariantNumeric: "tabular-nums", minWidth: 0 }}>
              {/* Each part stays whole; the line breaks only after a separator. */}
              {parts.map((part, i) => (
                <Fragment key={i}>
                  {i > 0 && <span style={{ whiteSpace: "nowrap" }}>{"\u00a0·"}</span>}
                  {i > 0 && " "}
                  <span style={{ whiteSpace: "nowrap" }}>{part}</span>
                </Fragment>
              ))}
            </span>
          </span>
          {(chips.length > 0 || stats.backgroundPending > 0 || lastRelative) && (
            <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2, marginLeft: "auto", fontSize: 11 }}>
              {stats.backgroundPending > 0 && (
                <span
                  data-testid="action-group-background"
                  title="Started in the background — this chat stays open until it reports back"
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    padding: "1px 6px",
                    borderRadius: 999,
                    color: "var(--warning)",
                    border: "1px solid var(--warning)",
                    whiteSpace: "nowrap",
                  }}
                >
                  {plural(stats.backgroundPending, "background task")} running
                </span>
              )}
              {chips.length > 0 && (
                <span data-testid="action-group-tools" style={{ opacity: 0.8 }}>
                  {chips.map(([name, count], i) => (
                    <Fragment key={name}>
                      {i > 0 && <span style={{ whiteSpace: "nowrap" }}>{"\u00a0·"}</span>}
                      {i > 0 && " "}
                      <span style={{ whiteSpace: "nowrap" }}>
                        {name} {count}
                      </span>
                    </Fragment>
                  ))}
                </span>
              )}
              {lastRelative && <span style={{ fontSize: 10, opacity: 0.6, whiteSpace: "nowrap" }}>{lastRelative}</span>}
            </span>
          )}
        </span>
        {running && !open && runningLabel && (
          <span
            data-testid="action-group-running"
            style={{ display: "flex", alignItems: "center", gap: 8, padding: "2px 0 0 18px", fontSize: 12, minWidth: 0 }}
          >
            <span
              style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)" }}
              title={runningLabel}
            >
              {runningLabel}
            </span>
            {Number.isFinite(runningStartedMs) && (
              <span style={{ flexShrink: 0, fontSize: 11, opacity: 0.7, fontVariantNumeric: "tabular-nums" }}>
                {formatSpan(Math.max(0, now - runningStartedMs))}
              </span>
            )}
          </span>
        )}
      </button>
      {open && (
        <div id={bodyId}>
          {body}
          {/* A long open group can be closed from its end too, not only from a
              header thousands of pixels up. */}
          <button
            type="button"
            data-testid="action-group-hide"
            onClick={(e) => {
              focusHeaderOnClose.current = document.activeElement === e.currentTarget;
              onToggle(group, e.currentTarget.getBoundingClientRect().top);
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              width: "100%",
              textAlign: "left",
              background: "transparent",
              border: "none",
              borderLeft: "2px solid var(--accent)",
              borderRadius: 0,
              padding: "4px 12px",
              margin: "4px 0 0",
              fontSize: 12,
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
            <ChevronUp size={12} style={{ opacity: 0.5 }} />
            {stats.actions > 0 ? `Hide ${plural(stats.actions, "action")}` : "Hide"}
          </button>
        </div>
      )}
    </div>
  );
}

export default memo(ActionGroupRow);
