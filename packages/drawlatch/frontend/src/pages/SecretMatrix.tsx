import { Fragment, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, KeyRound } from "lucide-react";
import type { AdminSecret } from "drawlatch-admin-types";
import { api, isDaemonDown } from "../api";
import { useDaemon } from "../contexts/DaemonContext";
import { useNow, usePolling } from "../hooks/usePolling";
import DaemonOffline from "../components/DaemonOffline";
import EmptyState, { LoadingState } from "../components/EmptyState";
import OnePasswordSection from "../components/OnePasswordSection";
import { timeAgo } from "../utils/format";
import { countSecrets, unavailableText, type SecretCounts } from "../utils/secretCounts";
import "./SecretMatrix.css";

const POLL_INTERVAL_MS = 10_000;

export default function SecretMatrix() {
  const { daemon } = useDaemon();
  const now = useNow(5_000);
  // The last matrix that loaded stays on screen when a poll fails.
  const [secrets, setSecrets] = useState<AdminSecret[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);

  usePolling(
    async (ctx) => {
      const res = await api.secrets();
      if (!ctx.active()) return;
      if (isDaemonDown(res)) {
        setError(res.error);
        return;
      }
      setSecrets(res);
      setError(null);
      setLoadedAt(Date.now());
    },
    POLL_INTERVAL_MS,
    { enabled: daemon === "up" },
  );

  const matrix = useMemo(() => (secrets ? buildMatrix(secrets) : null), [secrets]);
  const summary = useMemo(() => (secrets ? countSecrets(secrets) : null), [secrets]);

  const header = (
    <header className="page-header">
      <div>
        <h1 className="page-title">Secrets</h1>
        <div className="subtitle-meta">
          <span>Which secrets each caller has set, by connection</span>
          <span className="dot-sep">·</span>
          <span>polling every 10s</span>
        </div>
      </div>
      {/* Hidden while offline: a stale count beside "not reachable". */}
      {summary && summary.total > 0 && daemon !== "down" && (
        <span className="page-subtitle">
          {summary.present} of {summary.total} required secrets configured
          {summary.unavailable > 0 && (
            <span className="dl-matrix-unavailable"> · {unavailableText(summary)}</span>
          )}
        </span>
      )}
    </header>
  );

  const down = daemon === "down";
  return (
    <>
      {header}

      {down && <DaemonOffline action="load the secrets matrix" />}

      {!down && !secrets && !error && <LoadingState label="Loading secrets…" />}

      {!down && error && (
        <div className={`banner ${secrets ? "banner-warn" : "banner-offline"}`} role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {secrets
              ? `Couldn't refresh: ${error}. Last updated ${timeAgo(loadedAt, now)}.`
              : `Couldn't load secrets: ${error}`}
          </span>
        </div>
      )}

      {/* Mounted while offline too: it may hold a dialog someone is typing in. */}
      <OnePasswordSection>
        {matrix && matrix.groups.length === 0 && (
          <EmptyState
            icon={<KeyRound size={20} />}
            title="No secrets declared"
            body="None of your callers' connections declare required or optional secrets."
          />
        )}

        {matrix && matrix.groups.length > 0 && (
          <>
            <div className="dl-matrix-toolbar">
              <label className="dl-matrix-toggle">
                <input
                  type="checkbox"
                  checked={onlyMissing}
                  onChange={(e) => setOnlyMissing(e.target.checked)}
                />
                <span>Only show missing required secrets</span>
              </label>
              <Legend unavailable={secrets?.some((s) => s.unavailable) === true} />
            </div>
            <MatrixTable matrix={matrix} onlyMissing={onlyMissing} />
          </>
        )}
      </OnePasswordSection>
    </>
  );
}

// ── Model ────────────────────────────────────────────────────────────────

type Cell = Pick<AdminSecret, "required" | "present" | "unavailable"> | undefined;

interface SecretRow {
  name: string;
  required: boolean;
  /** caller alias → cell; absent when that caller doesn't use the secret. */
  cells: Map<string, Cell>;
  missingRequired: boolean;
}

interface ConnectionGroup {
  connection: string;
  rows: SecretRow[];
  counts: SecretCounts;
}

interface Matrix {
  callers: string[];
  groups: ConnectionGroup[];
}

/** One row per (connection, secret name), one column per caller. */
function buildMatrix(secrets: readonly AdminSecret[]): Matrix {
  const callers = new Set<string>();
  const byConnection = new Map<string, Map<string, SecretRow>>();
  const listed = new Map<string, AdminSecret[]>();

  for (const s of secrets) {
    callers.add(s.callerAlias);
    let rows = byConnection.get(s.connection);
    if (!rows) byConnection.set(s.connection, (rows = new Map()));
    let row = rows.get(s.name);
    if (!row) {
      row = { name: s.name, required: false, cells: new Map(), missingRequired: false };
      rows.set(s.name, row);
    }
    // If a name is required for any caller, the row is a required one.
    row.required ||= s.required;
    row.cells.set(s.callerAlias, s);
    if (s.required && !s.present) row.missingRequired = true;
    listed.set(s.connection, [...(listed.get(s.connection) ?? []), s]);
  }

  const groups: ConnectionGroup[] = [...byConnection.entries()]
    .map(([connection, rows]) => ({
      connection,
      rows: [...rows.values()].sort((a, b) =>
        a.required !== b.required ? (a.required ? -1 : 1) : a.name.localeCompare(b.name),
      ),
      counts: countSecrets(listed.get(connection) ?? []),
    }))
    .sort((a, b) => a.connection.localeCompare(b.connection));

  return { callers: [...callers].sort((a, b) => a.localeCompare(b)), groups };
}

// ── View ─────────────────────────────────────────────────────────────────

function Legend({ unavailable }: { unavailable: boolean }) {
  return (
    <ul className="dl-matrix-legend" aria-label="Legend">
      <li>
        <Mark kind="set" /> Set
      </li>
      {unavailable && (
        <li>
          <Mark kind="unavailable" /> Set, but unavailable
        </li>
      )}
      <li>
        <Mark kind="missing" /> Required, missing
      </li>
      <li>
        <Mark kind="unset" /> Optional, not set
      </li>
      <li>
        <Mark kind="unused" /> Caller doesn't use it
      </li>
    </ul>
  );
}

function MatrixTable({ matrix, onlyMissing }: { matrix: Matrix; onlyMissing: boolean }) {
  const groups = onlyMissing
    ? matrix.groups
        .map((g) => ({ ...g, rows: g.rows.filter((r) => r.missingRequired) }))
        .filter((g) => g.rows.length > 0)
    : matrix.groups;

  if (groups.length === 0) {
    const unavailable = matrix.groups.reduce((n, g) => n + g.counts.unavailable, 0);
    return (
      <EmptyState
        icon={unavailable > 0 ? <AlertTriangle size={20} /> : <CheckCircle2 size={20} />}
        title="All required secrets are set"
        body={
          "Every caller has every required secret configured." +
          (unavailable > 0 ? ` But ${unavailable} can't be read from 1Password now.` : "")
        }
      />
    );
  }

  const span = matrix.callers.length + 1;
  return (
    <div className="data-table-wrap dl-matrix-wrap">
      <table className="data-table dl-matrix-table">
        <thead>
          <tr>
            <th scope="col" className="dl-matrix-name">
              Secret
            </th>
            {matrix.callers.map((alias) => (
              <CallerHeader key={alias} alias={alias} />
            ))}
          </tr>
        </thead>
        {groups.map((group) => (
          <tbody key={group.connection}>
            <tr className="dl-matrix-group">
              <th colSpan={span} scope="colgroup">
                <div className="dl-matrix-group-inner">
                  <span className="mono dl-matrix-group-name">{group.connection}</span>
                  <span className="dl-matrix-group-meta">
                    {group.counts.total === 0
                      ? "optional only"
                      : `${group.counts.present} of ${group.counts.total} required set`}
                    {group.counts.unavailable > 0 && (
                      <span className="dl-matrix-unavailable">
                        {" "}
                        · {unavailableText(group.counts)}
                      </span>
                    )}
                  </span>
                </div>
              </th>
            </tr>
            {group.rows.map((row) => (
              <tr key={row.name}>
                <th scope="row" className="dl-matrix-name">
                  <span className={`mono ${row.required ? "" : "dl-matrix-optional-name"}`}>
                    {breakAfterUnderscores(row.name)}
                  </span>
                  {!row.required && <span className="dl-matrix-optional-tag">optional</span>}
                </th>
                {matrix.callers.map((alias) => (
                  <td key={alias} className="dl-matrix-cell">
                    <CellMark cell={row.cells.get(alias)} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

/** A caller column's header. The alias is clamped to a few lines so one long
 *  alias can't make the header band tall. A clamped one becomes a button that
 *  shows it in full: the title tooltip alone can't be reached on touch. */
function CallerHeader({ alias }: { alias: string }) {
  const thRef = useRef<HTMLTableCellElement>(null);
  const [clamped, setClamped] = useState(false);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const th = thRef.current;
    if (!th || open) return;
    // The name span is re-created when it moves into the button, so look it
    // up at each measure; the cell itself is stable.
    const measure = () => {
      const el = th.querySelector<HTMLElement>(".dl-matrix-caller-name");
      if (el) setClamped(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(th);
    return () => ro.disconnect();
  }, [alias, open]);

  const name = (
    <span className={`mono dl-matrix-caller-name${open ? " is-open" : ""}`}>{alias}</span>
  );
  return (
    <th ref={thRef} scope="col" className="dl-matrix-caller" title={alias}>
      {clamped || open ? (
        <button
          type="button"
          className="dl-matrix-caller-toggle"
          aria-expanded={open}
          onClick={() => setOpen((x) => !x)}
        >
          {name}
        </button>
      ) : (
        name
      )}
    </th>
  );
}

function CellMark({ cell }: { cell: Cell }) {
  if (!cell) return <Mark kind="unused" label="not used" />;
  if (cell.unavailable) return <Mark kind="unavailable" label="set, but unavailable" />;
  if (cell.present) return <Mark kind="set" label="set" />;
  return cell.required ? (
    <Mark kind="missing" label="missing" />
  ) : (
    <Mark kind="unset" label="not set" />
  );
}

/** SLACK_BOT_TOKEN → SLACK_<wbr>BOT_<wbr>TOKEN: a narrow column wraps it
 *  between words instead of mid-word. */
function breakAfterUnderscores(name: string) {
  const parts = name.split("_");
  return parts.map((part, i) => (
    <Fragment key={i}>
      {part}
      {i < parts.length - 1 && (
        <>
          _<wbr />
        </>
      )}
    </Fragment>
  ));
}

const MARK_GLYPH = { set: "✓", unavailable: "!", missing: "✗", unset: "○", unused: "—" } as const;

/** The glyph is decorative; the label is screen-reader text (a span's
 *  aria-label is ignored). */
function Mark({ kind, label }: { kind: keyof typeof MARK_GLYPH; label?: string }) {
  return (
    <>
      <span className={`dl-matrix-mark is-${kind}`} aria-hidden="true">
        {MARK_GLYPH[kind]}
      </span>
      {label && <span className="sr-only">{label}</span>}
    </>
  );
}
