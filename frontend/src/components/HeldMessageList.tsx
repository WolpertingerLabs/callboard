import type { HeldMessage } from "shared/types/index.js";
import { AttachedFileChips } from "./MessageBubble";
import { visuallyHidden } from "../utils/visuallyHidden";

/**
 * The messages this chat holds until its turn ends ("Enqueue Send"), shown
 * at the end of the transcript, after the turn they wait on. Each one looks
 * like the user bubble it will become, dashed and muted because it has not
 * been sent, with a line saying where it stands and what can be done with it.
 *
 * Presentation only: the list is the daemon's (`/activity`'s
 * `heldMessages`), and every action is the page's.
 */
export interface HeldMessageListProps {
  items: readonly HeldMessage[];
  /** Items with an action out right now: their buttons are greyed until it settles. */
  busyIds?: ReadonlySet<string>;
  /** A Resume queue request is out. */
  resuming?: boolean;
  onSendNow: (item: HeldMessage) => void;
  onEdit: (item: HeldMessage) => void;
  onRemove: (item: HeldMessage) => void;
  /** Re-queue the paused and failed items. */
  onResume: () => void;
  /** A profile id's name, for an item held back because the chat's profile changed. */
  profileNameOf?: (profileId: string) => string;
  /** The chat's current profile as the page shows it — what a Resend uses — for the Resend button's label. */
  currentProfileName?: string;
  /**
   * Resend every paused or failed item on the chat's current profile — the
   * ones held back for a profile change, and those paused behind them (which
   * a plain Resume would hold back too). Offered when one is held back and
   * more than one would go.
   */
  onResendAll?: () => void;
  /** The button's label, naming that profile ("Resend all on HIPAA"). */
  resendAllLabel?: string;
}

/**
 * A held message the daemon would not release because the chat was switched
 * to another API profile after it was held (`blockedReason:
 * "api_profile_changed"`, with the profile the chat is on now). A daemon
 * without the field shows items as before.
 */
export function heldProfileBlock(item: HeldMessage): { currentApiProfile?: string } | null {
  if (item.blockedReason !== "api_profile_changed") return null;
  return item.currentApiProfile ? { currentApiProfile: item.currentApiProfile } : {};
}

/**
 * Where an item stands. `queuePosition` is its 1-based place among the
 * queued items, given only when more than one is queued.
 */
export function heldStateLine(item: HeldMessage, queuePosition?: number): string {
  switch (item.state) {
    case "queued":
      return queuePosition ? `Queued · #${queuePosition} in queue` : "Queued · sends when this turn ends";
    case "delivering":
      return "Sending…";
    case "paused":
      return item.reason ? `Paused · ${item.reason}` : "Paused";
    case "failed":
      return item.reason ? `Couldn't send · ${item.reason}` : "Couldn't send";
    default:
      // A state a newer daemon added: the type promises it is "not sending yet".
      return "Waiting";
  }
}

const actionStyle = (disabled: boolean): React.CSSProperties => ({
  padding: "2px 8px",
  fontSize: 12,
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--bg-secondary)",
  color: "var(--text)",
  cursor: disabled ? "default" : "pointer",
  opacity: disabled ? 0.6 : 1,
});

const STATE_WORDS: Record<string, string> = { queued: "queued", delivering: "sending", paused: "paused", failed: "couldn't send" };

/**
 * The one spoken summary of the list ("3 held messages: 2 queued, 1
 * paused"), for its live region: a state change is announced once, not by
 * every item's line. Empty when nothing is held.
 */
export function heldSummary(items: readonly HeldMessage[]): string {
  if (items.length === 0) return "";
  const counts = new Map<string, number>();
  for (const item of items) {
    const word = STATE_WORDS[item.state] ?? "waiting";
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const parts = [...counts].map(([word, count]) => `${count} ${word}`);
  return `${items.length} held message${items.length === 1 ? "" : "s"}: ${parts.join(", ")}`;
}

export default function HeldMessageList({
  items,
  busyIds,
  resuming = false,
  onSendNow,
  onEdit,
  onRemove,
  onResume,
  profileNameOf,
  currentProfileName,
  onResendAll,
  resendAllLabel = "Resend all",
}: HeldMessageListProps) {
  // The live region stays mounted while the list is empty: one that appears
  // together with its first content is not reliably announced.
  const liveRegion = (
    <div role="status" style={visuallyHidden}>
      {heldSummary(items)}
    </div>
  );
  if (items.length === 0) return liveRegion;
  const queued = items.filter((item) => item.state === "queued");
  // A message held back for a profile change is resent or discarded, not
  // re-queued: the queue would only hold it back again.
  const canResume = items.some((item) => (item.state === "paused" || item.state === "failed") && !heldProfileBlock(item));
  const blockedCount = items.filter((item) => heldProfileBlock(item)).length;
  const waitingCount = items.filter((item) => item.state === "paused" || item.state === "failed").length;
  const canResendAll = !!onResendAll && blockedCount > 0 && waitingCount > 1;
  return (
    <section aria-label="Held messages" style={{ display: "flex", flexDirection: "column", gap: 4, margin: "6px 0" }}>
      {liveRegion}
      {items.map((item, index) => {
        const position = queued.length > 1 ? queued.indexOf(item) + 1 : 0;
        const busy = busyIds?.has(item.id) ?? false;
        // Being sent right now: the daemon refuses to give it back.
        const locked = busy || item.state === "delivering";
        const block = heldProfileBlock(item);
        const failed = item.state === "failed" || !!block;
        // What happened (the line): the profile the chat was on when the daemon held it back.
        const nowOn = block?.currentApiProfile ? (profileNameOf?.(block.currentApiProfile) ?? block.currentApiProfile) : undefined;
        // What a Resend does (the button): the profile the chat is on now, as the page shows it.
        const resendOn = currentProfileName ?? nowOn;
        return (
          <article
            key={item.id}
            // Its position, so the Send now / Edit / Remove of one item can be
            // told from another's by a screen reader moving between them.
            aria-label={`Held message ${index + 1} of ${items.length}`}
            data-held-state={item.state}
            style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", margin: "4px 0" }}
          >
            <div
              style={{
                maxWidth: "92%",
                padding: "10px 14px",
                borderRadius: "var(--radius)",
                border: "1px dashed var(--border)",
                color: "var(--text-muted)",
                fontSize: 14,
                lineHeight: 1.5,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {item.text}
              {item.images && item.images.length > 0 && <AttachedFileChips files={item.images.map((image) => ({ name: image.originalName }))} />}
            </div>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: 6,
                marginTop: 4,
                fontSize: 11,
                color: failed ? "var(--error)" : "var(--text-muted)",
              }}
            >
              <span data-held-line>
                {block
                  ? `Not sent · this chat was switched to ${nowOn ? `the ${nowOn} API profile` : "another API profile"} after you held it`
                  : heldStateLine(item, position || undefined)}
              </span>
              <button
                type="button"
                style={actionStyle(locked)}
                disabled={locked}
                onClick={() => onSendNow(item)}
                title={
                  block
                    ? `Send it now on ${resendOn ? `the ${resendOn} API profile` : "the chat's current API profile"}`
                    : "Send it now, interrupting the current turn"
                }
              >
                {block ? (resendOn ? `Resend on ${resendOn}` : "Resend") : "Send now"}
              </button>
              <button type="button" style={actionStyle(locked)} disabled={locked} onClick={() => onEdit(item)} title="Take it back into the composer">
                Edit
              </button>
              <button type="button" style={actionStyle(locked)} disabled={locked} onClick={() => onRemove(item)} title="Remove without sending">
                {block ? "Discard" : "Remove"}
              </button>
            </div>
          </article>
        );
      })}
      {(canResume || canResendAll) && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
          {canResendAll && (
            <button
              type="button"
              style={actionStyle(resuming)}
              disabled={resuming}
              onClick={onResendAll}
              title="Send every paused or held-back message on the chat's current API profile"
            >
              {resendAllLabel}
            </button>
          )}
          {canResume && (
            <button type="button" style={actionStyle(resuming)} disabled={resuming} onClick={onResume} title="Queue the paused messages again">
              Resume queue
            </button>
          )}
        </div>
      )}
    </section>
  );
}
