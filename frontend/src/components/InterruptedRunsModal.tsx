import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Loader2 } from "lucide-react";
import type { InterruptedChatItem, InterruptedRunGroup } from "shared/types/interruptedRuns.js";
import { continueInterruptedChats, dismissInterruptedChats, getInterruptedChats } from "../api";
import { useSessionContext } from "../contexts/SessionContext";
import { formatRelativeTime } from "../utils/dateFormat";
import { errorMessage } from "../utils/errorMessage";
import ModalOverlay from "./ModalOverlay";
import {
  MAY_STILL_BE_RUNNING_REREAD_MS,
  MAY_STILL_BE_RUNNING_TEXT,
  OLD_PROCESS_MAX_READS,
  OLD_PROCESS_READ_MS,
  PREVIOUS_RUN_ALIVE_TEXT,
  PREVIOUS_RUN_STUCK_TEXT,
  autoSkipReasonText,
  skipReasonText,
} from "../utils/interruptedRuns";
import { useDialogFocus } from "../hooks/useDialogFocus";

/** How often the list is re-read while a Continue batch is still starting chats. */
const CONTINUING_REFRESH_MS = 2_000;

function chatLabel(title: string | null | undefined): string {
  return title?.trim() || "Untitled chat";
}

/** What one action did, kept on screen after the list refreshes. */
interface ActionResult {
  verb: "continue" | "dismiss";
  done: number;
  skipped: { chatId: string; reason: string; title: string }[];
  settledCallbacks?: number;
}

/**
 * The Review list behind `InterruptedRunsBanner`: every chat a Callboard
 * restart cut off, grouped by its chat tree, to Continue or Dismiss in bulk.
 *
 * Read on open and again whenever the poll's count moves; while a Continue
 * batch is still starting chats (some item is `continuing`), also every few
 * seconds, since a refused start changes an item (`continueError`) without
 * changing the count.
 *
 * Every chat starts checked, and so does any that appears on a later read.
 * Grouping is the daemon's — by lineage root, never by folder or workspace —
 * and within a group a chat is indented by how many cut-off ancestors it has.
 */
export default function InterruptedRunsModal({
  onClose,
  restoreFocusFallback,
}: {
  onClose: () => void;
  /** Where focus goes on close when the element that opened the list is gone (the banner unmounts once the count reaches 0). */
  restoreFocusFallback?: () => HTMLElement | null;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The heading, not the first checkbox: a screen reader hears what this is
  // before it hears what to tick, and nothing is toggled by a stray Space.
  useDialogFocus(dialogRef, { initial: headingRef, fallback: restoreFocusFallback });
  const count = useSessionContext().interruptedCount ?? null;
  const [groups, setGroups] = useState<InterruptedRunGroup[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  // Every id ever seen, so only a newly listed chat is checked by default —
  // one the user unchecked stays unchecked across a refresh.
  const seenRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const list = await getInterruptedChats();
      if (!mountedRef.current) return;
      const all = list.groups.flatMap((g) => g.chats);
      const fresh = all.filter((c) => !seenRef.current.has(c.chatId));
      for (const c of fresh) seenRef.current.add(c.chatId);
      // A chat a Continue is already starting can be neither continued nor
      // dismissed, so it leaves the selection — and stays out if the start is
      // refused, rather than coming back checked for a retry nobody chose.
      const selectable = new Set(all.filter((c) => !c.continuing).map((c) => c.chatId));
      setSelected((prev) => new Set([...[...prev].filter((id) => selectable.has(id)), ...fresh.filter((c) => selectable.has(c.chatId)).map((c) => c.chatId)]));
      setGroups(list.groups);
      setLoadError(null);
    } catch (err) {
      if (mountedRef.current) setLoadError(errorMessage(err, "Failed to load the chats a restart cut off"));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, count]);

  const anyContinuing = !!groups?.some((g) => g.chats.some((c) => c.continuing));
  useEffect(() => {
    if (!anyContinuing) return;
    const timer = setInterval(() => void load(), CONTINUING_REFRESH_MS);
    return () => clearInterval(timer);
  }, [anyContinuing, load]);

  // While a previous run's process is being stopped, which clears in seconds
  // without moving the count: re-read, but at most OLD_PROCESS_MAX_READS times,
  // and not for one the daemon says survived (that stays for the whole boot).
  // Past the bound, those rows say the process hasn't stopped.
  const anyStopping = !!groups?.some((g) => g.chats.some((c) => c.previousRunAlive && !c.previousRunSurvived));
  const [stoppingGaveUp, setStoppingGaveUp] = useState(false);
  useEffect(() => {
    if (!anyStopping || stoppingGaveUp) return;
    let reads = 0;
    const timer = setInterval(() => {
      if (++reads >= OLD_PROCESS_MAX_READS) {
        clearInterval(timer);
        setStoppingGaveUp(true);
        return;
      }
      void load();
    }, OLD_PROCESS_READ_MS);
    return () => clearInterval(timer);
  }, [anyStopping, stoppingGaveUp, load]);

  // `mayStillBeRunning` can clear on its own about 30 s after boot (the CLI
  // watcher stops seeing the transcript written) without moving the count, so
  // a list opened in that window reads once more after it.
  const anyMayStillBeRunning = !!groups?.some((g) => g.chats.some((c) => c.mayStillBeRunning));
  const mayStillReread = useRef(false);
  useEffect(() => {
    if (!anyMayStillBeRunning || mayStillReread.current) return;
    const timer = setTimeout(() => {
      mayStillReread.current = true;
      void load();
    }, MAY_STILL_BE_RUNNING_REREAD_MS);
    return () => clearTimeout(timer);
  }, [anyMayStillBeRunning, load]);

  // Escape closes, from `document` (MoveToFolderModal's shape) — held while an action is out.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const items = groups?.flatMap((g) => g.chats) ?? [];
  const titleOf = (chatId: string) => chatLabel(items.find((c) => c.chatId === chatId)?.title);
  const chosen = items.filter((c) => selected.has(c.chatId) && !c.continuing).map((c) => c.chatId);

  const toggle = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const act = async (verb: "continue" | "dismiss") => {
    if (chosen.length === 0) return;
    // An action can find an old process alive again: give it a fresh bound.
    setStoppingGaveUp(false);
    setBusy(true);
    setActionError(null);
    try {
      if (verb === "continue") {
        const res = await continueInterruptedChats(chosen);
        if (!mountedRef.current) return;
        setResult({ verb, done: res.accepted.length, skipped: res.skipped.map((s) => ({ ...s, title: titleOf(s.chatId) })) });
      } else {
        const res = await dismissInterruptedChats(chosen);
        if (!mountedRef.current) return;
        setResult({
          verb,
          done: res.dismissed.length,
          skipped: res.skipped.map((s) => ({ ...s, title: titleOf(s.chatId) })),
          settledCallbacks: res.settledCallbacks,
        });
      }
      await load();
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err, verb === "continue" ? "Failed to continue chats" : "Failed to dismiss chats"));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const closeUnlessBusy = () => {
    if (!busy) onClose();
  };

  const empty = groups !== null && items.length === 0;

  return (
    <ModalOverlay onClose={onClose} onBackdropClick={closeUnlessBusy}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="interrupted-runs-title"
        tabIndex={-1}
        data-testid="interrupted-runs-modal"
        style={{
          background: "var(--bg)",
          borderRadius: 8,
          padding: 20,
          width: "90%",
          maxWidth: 560,
          maxHeight: "85vh",
          display: "flex",
          flexDirection: "column",
          border: "1px solid var(--border)",
          boxSizing: "border-box",
          outline: "none",
        }}
      >
        <h2 ref={headingRef} id="interrupted-runs-title" tabIndex={-1} style={{ margin: "0 0 6px", fontSize: 17, outline: "none" }}>
          Chats cut off by a restart
        </h2>
        <p style={{ margin: "0 0 14px", fontSize: 13, color: "var(--text-muted)", lineHeight: 1.4 }}>
          These were running when Callboard stopped. Continue picks each one up where it left off; Dismiss leaves it as it is.
        </p>

        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
          {groups === null && !loadError && <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)" }}>Loading…</p>}
          {loadError && (
            <p role="alert" style={{ margin: 0, fontSize: 13, color: "var(--danger)" }}>
              {loadError}
            </p>
          )}
          {empty && <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)" }}>Nothing left to review.</p>}
          {groups?.map((group) => (
            <GroupSection
              key={group.rootChatId}
              group={group}
              selected={selected}
              disabled={busy}
              stoppingGaveUp={stoppingGaveUp}
              onToggle={toggle}
              onNavigate={onClose}
            />
          ))}
        </div>

        {result && (
          <ResultNote result={result} survived={new Set(groups?.flatMap((g) => g.chats.filter((c) => c.previousRunSurvived).map((c) => c.chatId)) ?? [])} />
        )}
        {actionError && (
          <p role="alert" style={{ margin: "12px 0 0", fontSize: 13, color: "var(--danger)" }}>
            {actionError}
          </p>
        )}

        {!empty && groups !== null && (
          <p style={{ margin: "12px 0 0", fontSize: 12, color: "var(--text-muted)", lineHeight: 1.4 }}>
            Children are resumed before the chats waiting on them, a few at a time.
          </p>
        )}

        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center", marginTop: 16, flexWrap: "wrap" }}>
          <button type="button" onClick={onClose} disabled={busy} style={{ ...secondaryButton(busy), marginRight: "auto" }}>
            Close
          </button>
          {!empty && (
            <>
              <button
                type="button"
                onClick={() => void act("dismiss")}
                disabled={busy || chosen.length === 0}
                style={secondaryButton(busy || chosen.length === 0)}
              >
                Dismiss selected
              </button>
              <button
                type="button"
                onClick={() => void act("continue")}
                disabled={busy || chosen.length === 0}
                style={primaryButton(busy || chosen.length === 0)}
              >
                Continue selected{chosen.length > 0 ? ` (${chosen.length})` : ""}
              </button>
            </>
          )}
        </div>
      </div>
    </ModalOverlay>
  );
}

function GroupSection({
  group,
  selected,
  disabled,
  stoppingGaveUp,
  onToggle,
  onNavigate,
}: {
  group: InterruptedRunGroup;
  selected: Set<string>;
  disabled: boolean;
  stoppingGaveUp: boolean;
  onToggle: (ids: string[], on: boolean) => void;
  onNavigate: () => void;
}) {
  // Only chats that can be acted on: one a Continue is starting has no box to tick.
  const ids = group.chats.filter((c) => !c.continuing).map((c) => c.chatId);
  const checkedCount = ids.filter((id) => selected.has(id)).length;
  const all = ids.length > 0 && checkedCount === ids.length;
  const groupRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (groupRef.current) groupRef.current.indeterminate = checkedCount > 0 && !all;
  }, [checkedCount, all]);

  return (
    <section aria-label={chatLabel(group.rootTitle)} style={{ border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-secondary)" }}>
      {/* A single-chat group's row says everything; the group toggle is only worth a line above two or more. */}
      {group.chats.length > 1 && (
        <label style={{ ...rowStyle, borderBottom: "1px solid var(--border-light)", fontWeight: 600, cursor: disabled ? "default" : "pointer" }}>
          <input
            ref={groupRef}
            type="checkbox"
            checked={all}
            disabled={disabled || ids.length === 0}
            onChange={(e) => onToggle(ids, e.target.checked)}
            aria-label={`Select all in ${chatLabel(group.rootTitle)}`}
          />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>{chatLabel(group.rootTitle)}</span>
          <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>{group.chats.length} chats</span>
        </label>
      )}
      {group.chats.map((item) => (
        <ChatRow
          key={item.chatId}
          item={item}
          checked={selected.has(item.chatId)}
          disabled={disabled}
          stoppingGaveUp={stoppingGaveUp}
          onToggle={onToggle}
          onNavigate={onNavigate}
        />
      ))}
    </section>
  );
}

function ChatRow({
  item,
  checked,
  disabled,
  stoppingGaveUp,
  onToggle,
  onNavigate,
}: {
  item: InterruptedChatItem;
  checked: boolean;
  disabled: boolean;
  /** The list stopped waiting for old processes to be stopped. */
  stoppingGaveUp: boolean;
  onToggle: (ids: string[], on: boolean) => void;
  onNavigate: () => void;
}) {
  const absolute = new Date(item.interruptedAt).toLocaleString();
  const oldProcessStuck = !!item.previousRunAlive && (!!item.previousRunSurvived || stoppingGaveUp);
  const checkboxId = `interrupted-${item.chatId}`;
  return (
    <div data-testid="interrupted-chat-row" data-depth={item.depth} style={{ ...rowStyle, alignItems: "flex-start", paddingLeft: 10 + item.depth * 18 }}>
      <input
        id={checkboxId}
        type="checkbox"
        checked={checked && !item.continuing}
        disabled={disabled || !!item.continuing}
        onChange={(e) => onToggle([item.chatId], e.target.checked)}
        aria-label={`Select ${chatLabel(item.title)}`}
        style={{ marginTop: 3 }}
      />
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Link
            to={`/chat/${encodeURIComponent(item.chatId)}`}
            onClick={onNavigate}
            style={{ color: "var(--text)", fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
          >
            {chatLabel(item.title)}
          </Link>
          {item.continuing && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>
              <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} aria-hidden="true" />
              Continuing…
            </span>
          )}
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.4 }}>
          <span title={absolute}>Cut off {formatRelativeTime(item.interruptedAt) || absolute}</span>
          {item.lastToolName && (
            <>
              {" · "}was running: <code style={{ fontSize: 11 }}>{item.lastToolName}</code>
            </>
          )}
        </div>
        {item.hasInterruptedDescendants && (
          <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.4 }}>Will be told which of its chats were resumed</div>
        )}
        {item.mayStillBeRunning && (
          <div
            data-testid="may-still-be-running"
            style={{ display: "flex", alignItems: "flex-start", gap: 4, fontSize: 12, color: "var(--text)", lineHeight: 1.4 }}
          >
            <AlertTriangle size={12} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
            <span>{MAY_STILL_BE_RUNNING_TEXT}</span>
          </div>
        )}
        {item.previousRunAlive && (
          <div data-testid="previous-run-alive" style={{ fontSize: 12, color: oldProcessStuck ? "var(--error)" : "var(--text-muted)", lineHeight: 1.4 }}>
            {oldProcessStuck ? PREVIOUS_RUN_STUCK_TEXT : PREVIOUS_RUN_ALIVE_TEXT}
          </div>
        )}
        {/* Not when the line above already says the same thing. */}
        {item.autoContinueSkippedReason &&
          !(item.autoContinueSkippedReason === "may_still_be_running" && item.mayStillBeRunning) &&
          !(item.autoContinueSkippedReason === "previous_run_alive" && item.previousRunAlive) && (
            <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.4 }}>{autoSkipReasonText(item.autoContinueSkippedReason)}</div>
          )}
        {item.continueError && (
          <div role="alert" style={{ fontSize: 12, color: "var(--error)", lineHeight: 1.4, overflowWrap: "anywhere" }}>
            Couldn&rsquo;t continue: {item.continueError}
          </div>
        )}
      </div>
    </div>
  );
}

function ResultNote({ result, survived }: { result: ActionResult; survived: ReadonlySet<string> }) {
  const verbDone = result.verb === "continue" ? "Continuing" : "Dismissed";
  return (
    <div role="status" data-testid="interrupted-runs-result" style={{ marginTop: 12, fontSize: 13, color: "var(--text)", lineHeight: 1.4 }}>
      {result.done > 0 && (
        <div>
          {verbDone} {result.done === 1 ? "1 chat" : `${result.done} chats`}.
          {result.verb === "dismiss" && !!result.settledCallbacks && (
            <span style={{ color: "var(--text-muted)" }}>
              {" "}
              {result.settledCallbacks === 1 ? "1 chat waiting on them was" : `${result.settledCallbacks} chats waiting on them were`} told they won&rsquo;t
              finish.
            </span>
          )}
        </div>
      )}
      {result.skipped.length > 0 && (
        <ul style={{ margin: "4px 0 0", paddingLeft: 18, color: "var(--text-muted)", fontSize: 12 }}>
          {result.skipped.map((s) => (
            <li key={s.chatId}>
              Skipped {s.title}: {s.reason === "previous_run_alive" && survived.has(s.chatId) ? PREVIOUS_RUN_STUCK_TEXT : skipReasonText(s.reason)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const rowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "8px 10px",
  fontSize: 13,
  color: "var(--text)",
};

const secondaryButton = (off: boolean): CSSProperties => ({
  padding: "6px 14px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--bg-secondary)",
  color: "var(--text)",
  fontSize: 14,
  cursor: off ? "default" : "pointer",
  opacity: off ? 0.6 : 1,
});

const primaryButton = (off: boolean): CSSProperties => ({
  padding: "6px 14px",
  borderRadius: 6,
  border: "none",
  fontSize: 14,
  background: off ? "var(--border)" : "var(--accent)",
  color: off ? "var(--text-muted)" : "var(--text-on-accent)",
  cursor: off ? "default" : "pointer",
});
