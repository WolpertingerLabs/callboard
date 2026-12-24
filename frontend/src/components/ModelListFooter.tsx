import { useEffect, useState, type CSSProperties, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";
import type { OpenRouterListInfo } from "shared/types/index.js";
import type { ModelCatalog, ModelCatalogSnapshot } from "../hooks/useModelCatalog";
import { visuallyHidden } from "../utils/visuallyHidden";

/**
 * The "Refresh list · updated 12 min ago" row at the bottom of every model
 * picker's dropdown, and the keyboard and screen-reader plumbing that goes
 * with it.
 *
 * ## Not an option
 *
 * The pickers are comboboxes over a `role="listbox"`, with the highlighted row
 * exposed through `aria-activedescendant`. The footer is an action, not a
 * model, so it sits *outside* the listbox as a plain `<button>`: a screen
 * reader never counts it among the options or announces it as selectable.
 * When the keyboard moves onto it the combobox drops `aria-activedescendant`
 * (which may only point into the listbox) and the polite live region below
 * says what Enter will do instead.
 *
 * ## Never in the way of free text
 *
 * The footer acts only when it was explicitly reached — arrow-keyed past the
 * last model with the field empty, or with nothing matching — or clicked. It is never highlighted by default, so Enter with
 * nothing highlighted, a typed id with no matches, Tab and blur all do exactly
 * what they did before it existed. It is out of the Tab order for the same
 * reason (Tab from the field still goes to the next field).
 */

/** Below this age, a "checked" answer reads "checked moments ago". */
const CHECKED_RECENTLY_MS = 60_000;
/** How often the relative time re-renders while the dropdown is open. */
const TICK_MS = 30_000;

/** "just now", "12 min ago", "3 h ago", "2 d ago" — or "now", "12m", "3h", "2d" compact. */
export function formatCatalogAge(fetchedAt: number, now: number, compact = false): string {
  const mins = Math.max(0, Math.floor((now - fetchedAt) / 60_000));
  if (mins < 1) return compact ? "now" : "just now";
  if (mins < 60) return compact ? `${mins}m` : `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return compact ? `${hours}h` : `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return compact ? `${days}d` : `${days} d ago`;
}

const PUBLIC_REASON: Record<string, string> = {
  "no-key": "no key saved",
  "key-rejected": "key rejected",
  unsupported: "this endpoint can't filter by key",
  unavailable: "couldn't check this key",
};

/**
 * Whether the list is what the API key can use or everything OpenRouter has,
 * and then why. Undefined for a list that isn't OpenRouter's, or one from a
 * daemon that doesn't say.
 */
export function listLabel({ list, listReason }: OpenRouterListInfo): string | undefined {
  if (list === "key") return "Models this key can use";
  if (list !== "public") return undefined;
  const reason = listReason && PUBLIC_REASON[listReason];
  return reason ? `All OpenRouter models (${reason})` : "All OpenRouter models";
}

const PROFILE_GONE = "This API profile no longer exists";

/** Whose list it is, or that the profile it was asked for is gone: the line above the refresh row. */
function listStatus(catalog: ModelCatalogSnapshot<unknown>): string | undefined {
  return catalog.loadFailed === "profile-gone" ? PROFILE_GONE : listLabel(catalog);
}

/** What a screen reader hears for a list that couldn't be had at all. */
function loadFailedText({ loadFailed }: ModelCatalogSnapshot<unknown>): string {
  return `${loadFailed === "profile-gone" ? `${PROFILE_GONE}. ` : ""}Couldn't load the model list.`;
}

/**
 * What to say in place of rows when a labelled list shows none, so that a
 * short per-key list doesn't read as a broken picker: the field is free text,
 * and nothing is checked against the list.
 */
export function emptyListNote(catalog: ModelCatalogSnapshot<unknown>, count: number, query: string): string | undefined {
  if (count > 0 || !listLabel(catalog)) return undefined;
  const typed = query.trim();
  if (typed) return `“${typed}” isn't in this list. You can still use it.`;
  return catalog.list === "key"
    ? "This key has no models that support tool calling. You can still type a model ID."
    : "Nothing listed. You can still type a model ID.";
}

export type FooterTone = "normal" | "busy" | "failed";

export interface FooterText {
  /** The action, e.g. "Refresh list" / "Refreshing…" / "Couldn't refresh". */
  action: string;
  /** Status after the action, e.g. "updated 12 min ago". */
  detail?: string;
  /** Trailing call to action on failure. */
  retry?: boolean;
  tone: FooterTone;
  /** Full sentence for screen readers and the tooltip. */
  spoken: string;
}

/** What the footer says for a catalog state. Pure, so every state is testable. */
export function footerText(catalog: ModelCatalogSnapshot<unknown>, now: number, compact = false): FooterText {
  if (catalog.data === null) {
    if (!catalog.loadFailed) return { action: "Loading…", tone: "busy", spoken: "Loading the model list…" };
    return { action: compact ? "Failed" : "Couldn't load", retry: true, tone: "failed", spoken: `${loadFailedText(catalog)} Press Enter to retry.` };
  }
  if (catalog.refreshing) return { action: "Refreshing…", tone: "busy", spoken: "Refreshing the model list…" };
  const label = listLabel(catalog);
  const whose = label ? `${label}. ` : "";
  const age = catalog.fetchedAt !== undefined ? formatCatalogAge(catalog.fetchedAt, now, compact) : undefined;
  if (catalog.refreshFailed) {
    const detail = age ? (compact ? age : `showing list from ${age}`) : undefined;
    return {
      action: compact ? "Failed" : "Couldn't refresh",
      detail,
      retry: true,
      tone: "failed",
      spoken: `${whose}Couldn't refresh the model list${age ? `; showing the list from ${formatCatalogAge(catalog.fetchedAt!, now)}` : ""}. Press Enter to retry.`,
    };
  }
  const action = compact ? "Refresh" : "Refresh list";
  let detail: string | undefined;
  if (catalog.outcome === "checked" && catalog.outcomeAt !== undefined && now - catalog.outcomeAt < CHECKED_RECENTLY_MS) {
    detail = compact ? "checked" : "checked moments ago";
  } else if (age) {
    detail = compact ? age : `updated ${age}`;
  }
  return { action, detail, tone: "normal", spoken: `${whose}Refresh the model list${detail ? `, ${detail}` : ""}. Press Enter to refresh.` };
}

/**
 * The clock, ticking every {@link TICK_MS} while `active` (and once as soon as
 * it becomes active, so a dropdown opened after a long while is not aged from
 * when it mounted). Never older than `floor`: the catalog's own last update,
 * so a refresh landing between ticks does not read a minute low.
 */
function useNow(active: boolean, floor = 0): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const id = setInterval(tick, TICK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [active]);
  return Math.max(now, floor);
}

export interface ModelListFooterState {
  /** The keyboard is on the footer (explicitly; never by default). */
  footerActive: boolean;
  setFooterActive: (active: boolean) => void;
  /** The user typed into the field: the highlight leaves the footer. */
  onType: () => void;
  /**
   * Handle a key for the footer before the picker's own handler. Returns true
   * when it consumed the key. `highlight`/`count` are the picker's own.
   */
  onKeyDown: (
    e: KeyboardEvent<HTMLInputElement>,
    ctx: { open: boolean; highlight: number; count: number; setHighlight: (h: number) => void; empty: boolean },
  ) => boolean;
  /** Start a refresh from this picker (the footer's click). */
  refresh: () => void;
  /** Live-region text; render it with {@link ModelListAnnouncer}. */
  announcement: string;
  now: number;
}

const OUTCOME_ANNOUNCEMENT = {
  refreshing: "Refreshing the model list…",
  failed: "Couldn't refresh the model list. The previous list is still shown.",
  checked: "Model list checked moments ago; it is up to date.",
  refreshed: "Model list refreshed.",
} as const;

export function useModelListFooter(catalog: ModelCatalog<unknown>, open: boolean): ModelListFooterState {
  const now = useNow(open, catalog.updatedAt);
  // When the keyboard reached the footer (null: it is not there), and when
  // *this* picker started a refresh (null: it has not, since it opened). Both
  // are set from events, never by default.
  const [activeAt, setActiveAt] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const footerActive = activeAt !== null;
  const setFooterActive = (active: boolean) => setActiveAt(active ? Date.now() : null);
  const onType = () => setActiveAt(null);

  // Opening or closing the dropdown always leaves the footer and forgets this
  // picker's refresh (adjusting state during render, React's pattern for
  // "reset when a prop changes").
  // A different list (the profile was switched) is a fresh start too: the
  // refresh was of the other one.
  const [prev, setPrev] = useState({ open, key: catalog.key });
  if (prev.open !== open || prev.key !== catalog.key) {
    setPrev({ open, key: catalog.key });
    setActiveAt(null);
    setStartedAt(null);
  }

  // Opening re-reads the list in the background (shared and rate-limited in
  // the store), so a long-lived tab does not keep the list it loaded first.
  const { revalidate } = catalog;
  useEffect(() => {
    if (open) revalidate();
  }, [open, revalidate]);

  // What the live region says, derived rather than synced: progress and
  // outcome of a refresh *this picker started while open* — another picker's
  // refresh, or an outcome from before this dropdown opened, is not news here —
  // and what Enter will do when the keyboard reaches the footer. The footer
  // sentence is worded at the moment it was reached, so the clock ticking does
  // not re-announce it.
  let announcement = "";
  if (open) {
    const ours = startedAt !== null && catalog.outcomeAt !== undefined && catalog.outcomeAt >= startedAt;
    const outcomeIsLatest = ours && (activeAt === null || catalog.outcomeAt! >= activeAt);
    if (catalog.refreshing && startedAt !== null) announcement = OUTCOME_ANNOUNCEMENT.refreshing;
    else if (catalog.loadFailed && (activeAt === null || outcomeIsLatest)) announcement = loadFailedText(catalog);
    else if (catalog.outcome && outcomeIsLatest) announcement = [OUTCOME_ANNOUNCEMENT[catalog.outcome], listLabel(catalog)].filter(Boolean).join(" ");
    else if (activeAt !== null) announcement = footerText(catalog, activeAt).spoken;
  }

  const refresh = () => {
    setStartedAt(Date.now());
    void catalog.refresh();
  };

  const onKeyDown: ModelListFooterState["onKeyDown"] = (e, { open: isOpen, highlight, count, setHighlight, empty }) => {
    if (!isOpen) return false;
    if (e.key === "ArrowDown") {
      if (footerActive) {
        e.preventDefault();
        return true;
      }
      // Only past the last model — the footer is never where the keyboard
      // starts — and only when the field is empty (browsing the whole list)
      // or nothing matches. With any text and matches, ↓ stops at the last
      // match as it always did, so ↓ Enter still saves it: however the text
      // got there (typed now, typed before an Escape, or already saved in the
      // field). The mouse can always reach the footer.
      if (count === 0 || (empty && highlight >= count - 1)) {
        e.preventDefault();
        setFooterActive(true);
        return true;
      }
      return false;
    }
    if (e.key === "ArrowUp" && footerActive) {
      e.preventDefault();
      setFooterActive(false);
      setHighlight(Math.max(0, count - 1));
      return true;
    }
    if (e.key === "Enter" && footerActive) {
      // Refresh, keep the dropdown open, leave the typed value alone.
      e.preventDefault();
      refresh();
      return true;
    }
    return false;
  };

  return { footerActive, setFooterActive, onType, onKeyDown, refresh, announcement, now };
}

/**
 * Polite live region for {@link useModelListFooter}'s announcements.
 *
 * Rendered while the dropdown is open — every announcement happens after it
 * opens, so the region is in the DOM before its text changes, which is what
 * screen readers need to hear it. Not `role="status"`: a settings page holds
 * a dozen pickers, and they must not add a dozen status regions to it.
 */
export function ModelListAnnouncer({ message }: { message: string }) {
  return (
    <div aria-live="polite" aria-atomic="true" data-testid="model-list-announcer" style={visuallyHidden}>
      {message}
    </div>
  );
}

interface FooterProps {
  id: string;
  catalog: ModelCatalogSnapshot<unknown>;
  state: ModelListFooterState;
  compact?: boolean;
  /** Rows shown, and the field's text, for {@link emptyListNote}. */
  count?: number;
  query?: string;
}

/** The footer's label or status, and note, as one text for the combobox's description. */
function listInfo(catalog: ModelCatalogSnapshot<unknown>, note?: string): string | undefined {
  if (catalog.data === null) return catalog.loadFailed ? loadFailedText(catalog) : "Loading the model list…";
  const label = listLabel(catalog);
  return label && [label, note].filter(Boolean).join(". ");
}

/** The DOM id of {@link listInfo}'s text, for the combobox's `aria-describedby`; undefined when there is nothing to describe. */
export function listInfoId(footerId: string, catalog: ModelCatalogSnapshot<unknown>, open: boolean): string | undefined {
  return open && listInfo(catalog) ? `${footerId}-info` : undefined;
}

const toneColor: Record<FooterTone, string> = {
  normal: "var(--text-muted)",
  busy: "var(--text-muted)",
  failed: "var(--warning)",
};

/** The footer: whose list this is, then the refresh row. Lives inside the dropdown, after (not inside) the listbox. */
export function ModelListFooter({ id, catalog, state, compact = false, count = 0, query = "" }: FooterProps) {
  const text = footerText(catalog, state.now, compact);
  const label = listStatus(catalog);
  const note = emptyListNote(catalog, count, query);
  const info = listInfo(catalog, note);
  const style: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 4,
    width: "100%",
    minHeight: compact ? 28 : 32,
    padding: compact ? "4px 8px" : "6px 12px",
    border: "none",
    // Opaque: it is sticky over scrolling rows, and the highlight colour is
    // translucent, so the highlight is layered over the surface rather than
    // replacing it.
    background: state.footerActive ? "linear-gradient(var(--chatlist-item-active-bg), var(--chatlist-item-active-bg)), var(--surface)" : "var(--surface)",
    color: toneColor[text.tone],
    fontSize: compact ? 11 : 12,
    fontFamily: "inherit",
    textAlign: "left",
    cursor: catalog.refreshing ? "default" : "pointer",
    boxSizing: "border-box",
  };
  return (
    <>
      {note && (
        <div style={{ padding: compact ? "8px" : "10px 12px", fontSize: compact ? 11 : 12, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{note}</div>
      )}
      <div style={{ position: "sticky", bottom: 0, borderTop: "1px solid var(--border)", background: "var(--surface)" }}>
        {label && (
          // Wraps rather than truncates: the reason is the part that must not be cut off.
          <div
            data-testid="model-list-label"
            style={{ padding: compact ? "4px 8px 0" : "6px 12px 0", fontSize: 11, lineHeight: 1.4, color: "var(--text-muted)" }}
          >
            {label}
          </div>
        )}
        <button
          type="button"
          id={id}
          tabIndex={-1}
          aria-label={text.spoken}
          aria-disabled={catalog.refreshing || undefined}
          title={text.spoken}
          data-testid="model-list-refresh"
          onMouseDown={(e) => {
            // mousedown + preventDefault, like the option rows: the input keeps
            // focus and the dropdown stays open.
            e.preventDefault();
            if (!catalog.refreshing) state.refresh();
          }}
          onClick={(e) => e.preventDefault()}
          style={style}
        >
          <span aria-hidden="true" style={{ flexShrink: 0, display: "inline-flex", width: 12, justifyContent: "center" }}>
            {text.tone === "busy" ? <Spinner /> : text.tone === "failed" ? "⚠" : "⟳"}
          </span>
          {/* Only the detail shrinks: on a narrow picker the action and "Retry" stay whole. */}
          <span aria-hidden="true" style={{ flexShrink: 0, color: text.tone === "failed" ? "var(--warning)" : "var(--text)", whiteSpace: "nowrap" }}>
            {text.action}
          </span>
          {text.detail && (
            <span aria-hidden="true" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              · {text.detail}
            </span>
          )}
          {text.retry && (
            <span aria-hidden="true" style={{ flexShrink: 0, color: "var(--accent-text)", whiteSpace: "nowrap" }}>
              · Retry
            </span>
          )}
        </button>
      </div>
      {info && (
        <div id={`${id}-info`} hidden>
          {info}
        </div>
      )}
    </>
  );
}

function Spinner() {
  return (
    <span
      style={{
        width: 10,
        height: 10,
        borderRadius: "50%",
        border: "2px solid var(--border)",
        borderTopColor: "var(--accent)",
        display: "inline-block",
        animation: "spin 0.8s linear infinite",
        boxSizing: "border-box",
      }}
    />
  );
}

/** DOM id of the listbox option at `index`, for `aria-activedescendant`. */
export function optionId(listId: string, index: number): string {
  return `${listId}-opt-${index}`;
}

/**
 * The picker's highlighted row. Back to the first when the list is another
 * scope's (`listKey`) or no longer has that row: a highlight past the end shows
 * nothing, makes Enter do nothing, and sends the next ↓ to the footer. An
 * engine's own list (`clamp` false) only starts over when the list is another.
 */
export function useListHighlight(listKey: string | null, count: number, clamp: boolean): [number, Dispatch<SetStateAction<number>>] {
  const [highlight, setHighlight] = useState(0);
  const [prevKey, setPrevKey] = useState(listKey);
  // Adjusted during render, so no frame shows (or acts on) the stale row.
  if (prevKey !== listKey) {
    setPrevKey(listKey);
    setHighlight(0);
  } else if (clamp && count > 0 && highlight >= count) {
    setHighlight(0);
  }
  return [highlight, setHighlight];
}
