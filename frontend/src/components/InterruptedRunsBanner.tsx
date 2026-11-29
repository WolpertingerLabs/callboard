import { useEffect, useState, type CSSProperties } from "react";
import { AlertTriangle, X } from "lucide-react";
import { useSessionContext } from "../contexts/SessionContext";
import { getInterruptedChats } from "../api";
import { getDismissedInterruptedRuns, saveDismissedInterruptedRuns, type DismissedInterruptedRuns } from "../utils/localStorage";
import InterruptedRunsModal from "./InterruptedRunsModal";

/** Where focus lands when the Review list closes after the banner has gone: the chat list itself. */
const chatListRoot = () => document.querySelector<HTMLElement>("[data-chat-list-root]");

/** The newest cut-off time in the list, or null for an empty list. */
function newestInterruptedAt(times: string[]): string | null {
  let newest: string | null = null;
  for (const t of times) if (newest === null || Date.parse(t) > Date.parse(newest)) newest = t;
  return newest;
}

/**
 * Whether a ✕ already covers what the banner would show now: nothing flagged
 * since that dismissal. With the newest cut-off time known that is a time
 * comparison — flags are only created at boot, so a later restart is the one
 * way a newer one appears. Without it (the list has not loaded, or failed),
 * the count stands in, so a dismissal holds until the count grows.
 */
export function coveredByDismissal(dismissed: DismissedInterruptedRuns | null, count: number, newestAt: string | null | undefined): boolean {
  if (!dismissed) return false;
  if (newestAt && dismissed.newestAt) return Date.parse(newestAt) <= Date.parse(dismissed.newestAt);
  return count <= dismissed.count;
}

/**
 * "N chats were cut off when Callboard stopped · Review", across the top of
 * the sidebar's chat list.
 *
 * Fed by the session poll's `interruptedCount`: a daemon that predates it
 * never sends one, which reads as null and shows nothing. In flow rather than
 * floating, so it pushes the list down instead of covering a row, and like
 * `StaleBundleBanner` it is `status`/`polite` with no autofocus: it reports,
 * it does not demand.
 *
 * The ✕ is stored, not just held, and synced across tabs with a `storage`
 * listener — every open tab shows this after a restart, so one click per tab
 * would be the nagging it means to avoid. It holds until another restart
 * flags something newer (see {@link coveredByDismissal}).
 */
export default function InterruptedRunsBanner() {
  // Through `useSessionContext`, which every page this mounts in already
  // reads, rather than its own hook. Missing (an older daemon) reads as null.
  const count = useSessionContext().interruptedCount ?? null;
  const [dismissed, setDismissed] = useState<DismissedInterruptedRuns | null>(() => getDismissedInterruptedRuns());
  // The newest cut-off time, and the count it was read for. `newestAt` below is
  // `undefined` until the list for the current count has been read, and null
  // when it could not be.
  const [newest, setNewest] = useState<{ forCount: number; at: string | null } | null>(null);
  const newestAt = newest && newest.forCount === count ? newest.at : undefined;
  const [reviewing, setReviewing] = useState(false);

  useEffect(() => {
    const onStorage = () => setDismissed(getDismissedInterruptedRuns());
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // The newest cut-off time keys the ✕. Read again whenever the count moves,
  // which is when the set of flagged chats can have changed.
  useEffect(() => {
    if (!count) return;
    let cancelled = false;
    getInterruptedChats()
      .then((list) => {
        if (!cancelled) setNewest({ forCount: count, at: newestInterruptedAt(list.groups.flatMap((g) => g.chats.map((c) => c.interruptedAt))) });
      })
      .catch(() => {
        if (!cancelled) setNewest({ forCount: count, at: null });
      });
    return () => {
      cancelled = true;
    };
  }, [count]);

  // The Review list outlives the banner: Continue can bring the count to 0
  // while it is open, and its results are worth reading.
  const modal = reviewing && <InterruptedRunsModal onClose={() => setReviewing(false)} restoreFocusFallback={chatListRoot} />;

  if (!count || coveredByDismissal(dismissed, count, newestAt)) return modal || null;

  const dismiss = () => {
    const value = { count, newestAt: newestAt ?? null };
    saveDismissedInterruptedRuns(value);
    setDismissed(value);
  };

  return (
    <>
      <div role="status" aria-live="polite" data-testid="interrupted-runs-banner" style={wrapStyle}>
        <AlertTriangle size={14} style={{ color: "var(--warning)", flexShrink: 0 }} aria-hidden="true" />
        <span style={{ flex: 1, minWidth: 0, color: "var(--text)" }}>
          {count === 1 ? "1 chat was" : `${count} chats were`} cut off when Callboard stopped
          <span style={{ color: "var(--text-muted)" }}> · </span>
          <button type="button" onClick={() => setReviewing(true)} style={reviewButtonStyle}>
            Review
          </button>
        </span>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Hide cut-off chats notice"
          title="Hide until another restart cuts chats off"
          style={closeButtonStyle}
        >
          <X size={12} />
        </button>
      </div>
      {modal}
    </>
  );
}

const wrapStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  margin: "6px 12px 0",
  padding: "6px 10px",
  borderRadius: 8,
  background: "var(--surface)",
  border: "1px solid var(--border)",
  fontSize: 12,
  lineHeight: 1.4,
};

const reviewButtonStyle: CSSProperties = {
  padding: 0,
  background: "none",
  border: "none",
  color: "var(--accent-text)",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  textDecoration: "underline",
  textUnderlineOffset: 2,
};

const closeButtonStyle: CSSProperties = {
  background: "none",
  border: "none",
  color: "var(--text-muted)",
  cursor: "pointer",
  padding: 2,
  display: "flex",
  flexShrink: 0,
};
