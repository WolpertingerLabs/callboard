/**
 * 1Password on the Secrets page. With a token or a reference: a panel above
 * the matrix with the token, the lookups and every reference. With neither:
 * one line below it.
 *
 * The token goes in and never comes back out: the daemon only says whether
 * one is set. No secret value is ever part of what it sends here.
 */
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, KeyRound, Loader2, RotateCw } from 'lucide-react';
import type {
  AdminOnePassword,
  AdminOnePasswordReference,
  AdminOnePasswordUse,
} from 'drawlatch-admin-types';
import { api, isDaemonDown } from '../api';
import { useDaemon } from '../contexts/DaemonContext';
import { useNow, usePolling } from '../hooks/usePolling';
import { plural, timeAgo, timeUntil } from '../utils/format';
import ConfirmDialog from './ConfirmDialog';
import Modal from './Modal';
import { useToast } from './Toast';
import './OnePasswordSection.css';

const POLL_MS = 10_000;
/** While a lookup is running, or a reference is about to be read. */
const POLL_BUSY_MS = 1_500;
/** A list this short is shown even when nothing in it needs attention. */
const SHORT_LIST = 8;

export const REFERENCE_STATE: Record<
  AdminOnePasswordReference['state'],
  { label: string; badge: string }
> = {
  ok: { label: 'Loaded', badge: 'badge-success' },
  stale: { label: 'Using last value', badge: 'badge-warning' },
  failed: { label: 'Unavailable', badge: 'badge-danger' },
  waiting: { label: 'Not read yet', badge: 'badge-muted' },
};

/** Those that need attention first; otherwise as listed. */
const REFERENCE_ORDER: AdminOnePasswordReference['state'][] = ['failed', 'stale', 'waiting', 'ok'];
const byAttention = (a: AdminOnePasswordReference, b: AdminOnePasswordReference): number =>
  REFERENCE_ORDER.indexOf(a.state) - REFERENCE_ORDER.indexOf(b.state);

interface Refusal {
  error: string;
  /** It ends by itself then (epoch ms). */
  until?: number;
}

/**
 * While the daemon is down only an open dialog is shown: what was typed stays,
 * and a save in progress can still say how it went.
 */
export default function OnePasswordSection({ children }: { children: ReactNode }) {
  const { daemon } = useDaemon();
  const toast = useToast();
  // The last view that loaded stays on screen when a poll fails.
  const [view, setView] = useState<AdminOnePassword | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'token' | 'remove' | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  const { refresh: reload } = usePolling(
    async (ctx) => {
      const res = await api.onePassword();
      if (!ctx.active()) return;
      if (isDaemonDown(res)) {
        // 404: a daemon from before this panel. Nothing is wrong with it.
        const unknown = res.status === 404;
        if (unknown) setView(null);
        setError(unknown ? null : res.error);
        return;
      }
      setView(res);
      setError(null);
    },
    view?.lookingUp || view?.references.some((r) => r.state === 'waiting' && !r.reason)
      ? POLL_BUSY_MS
      : POLL_MS,
    { enabled: daemon === 'up' },
  );

  const refreshNow = async () => {
    if (refreshing || view?.lookingUp) return;
    setRefreshing(true);
    const res = await api.refreshOnePassword();
    setRefreshing(false);
    setRefusal(res.ok ? null : res);
    // Refused: the view says until when.
    if (res.ok) setView(res.data);
    void reload();
  };

  const remove = async () => {
    setRemoving(true);
    setRemoveError(null);
    const res = await api.removeOnePasswordToken();
    setRemoving(false);
    void reload();
    if (!res.ok) {
      setRemoveError(res.error);
      return;
    }
    setView(res.data);
    setRefusal(null);
    setDialog(null);
    toast.show('1Password token removed');
  };

  const inUse =
    view !== null &&
    (view.token.state !== 'none' ||
      view.token.outside ||
      view.references.length > 0 ||
      view.malformed.length > 0);

  const up = daemon !== 'down';
  return (
    <>
      {up && error && (
        <div className="banner banner-warn" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>Couldn&apos;t load the 1Password status: {error}</span>
        </div>
      )}
      {up && view && inUse && (
        <Panel
          view={view}
          refreshing={refreshing}
          refusal={refusal}
          onRefresh={() => void refreshNow()}
          onSetToken={() => setDialog('token')}
          onRemoveToken={() => {
            setRemoveError(null);
            setDialog('remove');
          }}
        />
      )}
      {up && children}
      {up && view && !inUse && (
        <p className="dl-op-hint">
          Keep secrets in 1Password? Drawlatch can read them from a vault, using{' '}
          <code>op://vault/item/field</code> as a secret&apos;s value.{' '}
          <button type="button" className="dl-op-link" onClick={() => setDialog('token')}>
            Set up 1Password
          </button>
        </p>
      )}

      {view && dialog === 'token' && (
        <TokenDialog
          token={view.token}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            setView(next);
            setRefusal(null);
            setDialog(null);
            void reload();
            toast.show('1Password token saved');
          }}
        />
      )}
      {view && dialog === 'remove' && (
        <ConfirmDialog
          title="Remove the 1Password token?"
          confirmLabel="Remove token"
          busy={removing}
          error={removeError}
          description={<RemovalSummary view={view} />}
          onConfirm={remove}
          onCancel={() => setDialog(null)}
        />
      )}
    </>
  );
}

// ── Panel ────────────────────────────────────────────────────────────────

const TOKEN_BADGE = {
  set: { label: 'Token set', badge: 'badge-success' },
  invalid: { label: 'Token not valid', badge: 'badge-danger' },
  none: { label: 'No token', badge: 'badge-warning' },
} as const;

interface PanelProps {
  view: AdminOnePassword;
  refreshing: boolean;
  refusal: Refusal | null;
  onRefresh: () => void;
  onSetToken: () => void;
  onRemoveToken: () => void;
}

function Panel({ view, refreshing, refusal, onRefresh, onSetToken, onRemoveToken }: PanelProps) {
  const now = useNow(1_000);
  const titleId = useId();
  const { token, references, malformed, budget, pause, lookingUp } = view;
  const attention = references.filter((r) => r.state !== 'ok').length + malformed.length;
  const count = references.length + malformed.length;
  const busy = refreshing || lookingUp;

  return (
    <section className="card dl-op-panel" aria-labelledby={titleId}>
      <div className="dl-op-head">
        <h2 id={titleId} className="dl-op-title">
          1Password
          <span className={`badge ${TOKEN_BADGE[token.state].badge}`}>
            {TOKEN_BADGE[token.state].label}
          </span>
        </h2>
        <div className="dl-op-actions">
          {token.state === 'set' && references.length > 0 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onRefresh}
              // Not `disabled`: that would drop the focus.
              aria-disabled={busy || undefined}
            >
              {busy ? (
                <Loader2 size={13} className="spinner" aria-hidden="true" />
              ) : (
                <RotateCw size={13} aria-hidden="true" />
              )}
              {busy ? 'Looking up…' : 'Refresh now'}
            </button>
          )}
          <button
            type="button"
            className={`btn btn-sm ${token.state === 'set' ? 'btn-secondary' : 'btn-primary'}`}
            onClick={onSetToken}
          >
            {token.state === 'none' ? 'Set token' : 'Replace token'}
          </button>
          {(token.state !== 'none' || token.inEnvFile) && (
            <button type="button" className="btn btn-danger-outline btn-sm" onClick={onRemoveToken}>
              Remove token
            </button>
          )}
        </div>
      </div>

      {refusal && (refusal.until === undefined || now < refusal.until) && (
        <div className="modal-error" role="alert">
          {refusal.error}
        </div>
      )}
      {token.outside && (
        <p className="dl-op-note">
          <code>OP_SERVICE_ACCOUNT_TOKEN</code> also comes from outside Drawlatch&apos;s{' '}
          <code>.env</code> file (the environment the daemon was started in). A token set or removed
          here counts until the daemon restarts; then that one is used again. Change it where it is
          set.
        </p>
      )}
      {pause && (
        <p className="dl-op-note is-warning" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {PAUSE_TEXT[pause.reason]}
            {pause.until !== undefined && (
              <>
                {' '}
                Lookups resume {timeUntil(pause.until, now)} (<Clock at={pause.until} />
                ). Values already loaded stay in use.
              </>
            )}
            {view.earlierTokenInUse &&
              ' Some were read with the earlier token: the new one has not been tried for them yet.'}
          </span>
        </p>
      )}

      <dl className="dl-op-facts">
        <div>
          <dt>Last refresh</dt>
          <dd>{view.refreshedAt === undefined ? 'None yet' : timeAgo(view.refreshedAt, now)}</dd>
        </div>
        <div>
          <dt>Next refresh</dt>
          <dd aria-live="polite">
            {lookingUp
              ? 'Looking up now…'
              : view.nextAt === undefined
                ? 'None planned'
                : timeUntil(view.nextAt, now)}
          </dd>
        </div>
        <div>
          <dt>Requests in 24 hours (estimate)</dt>
          <dd>
            {budget.spent} of {budget.limit}
            <span className="cell-muted"> · refreshes stop at {budget.refreshLimit}</span>
          </dd>
        </div>
      </dl>

      {count === 0 ? (
        <p className="dl-op-note">
          No secret uses a reference yet. Enter <code>op://vault/item/field</code> as the value of a
          secret on a caller&apos;s connection.
        </p>
      ) : (
        <details className="dl-op-refs" open={attention > 0 || count <= SHORT_LIST}>
          <summary>
            {plural(count, 'reference')}
            {attention > 0 && (
              <span className="dl-op-attention">
                {' '}
                · {attention} {attention === 1 ? 'needs' : 'need'} attention
              </span>
            )}
          </summary>
          <ul>
            {malformed.length > 0 && (
              <li>
                <div className="dl-op-ref-head">
                  <span className="dl-op-ref">Malformed</span>
                  <span className="badge badge-danger">Unavailable</span>
                </div>
                <p className="dl-op-reason">
                  Not a valid 1Password reference. Enter it again as op://vault/item/field.
                </p>
                <Uses uses={malformed} />
              </li>
            )}
            {[...references].sort(byAttention).map((r) => (
              <li key={r.ref}>
                <div className="dl-op-ref-head">
                  <span className="mono dl-op-ref">{r.ref}</span>
                  <span className={`badge ${REFERENCE_STATE[r.state].badge}`}>
                    {REFERENCE_STATE[r.state].label}
                  </span>
                </div>
                {r.reason && (
                  <p className="dl-op-reason">
                    {r.reason}
                    <RetryNote at={r.retryAt} />
                  </p>
                )}
                <Uses uses={r.uses} />
                {r.loadedAt !== undefined && r.state !== 'failed' && (
                  <span className="dl-op-when">Value read {timeAgo(r.loadedAt, now)}</span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

const PAUSE_TEXT: Record<NonNullable<AdminOnePassword['pause']>['reason'], string> = {
  rate_limited: '1Password limited the number of requests, so Drawlatch is waiting.',
  budget: "Lookups are held back by Drawlatch's own daily limit on 1Password requests.",
  spacing:
    'Several lookups were made in the last few minutes, so the next one waits a little. Refresh now skips the wait.',
  too_many_references:
    'There are too many references for the daily request limit (165 at most), so none is looked up. Remove some.',
};

/** When a reference that is held back is looked up again. */
export function RetryNote({ at }: { at: number | undefined }) {
  if (at === undefined) return null;
  return (
    <>
      {' '}
      It is looked up again at <Clock at={at} />.
    </>
  );
}

function Clock({ at }: { at: number }) {
  const d = new Date(at);
  return (
    <time dateTime={d.toISOString()}>
      {d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
    </time>
  );
}

function Uses({ uses }: { uses: AdminOnePasswordUse[] }) {
  return (
    <ul className="dl-op-uses" aria-label="Used by">
      {uses.map((u) => (
        <li key={`${u.caller} ${u.connection ?? ''} ${u.secret}`}>
          {u.caller}
          {u.connection && <> → {u.connection}</>} <span className="mono">{u.secret}</span>
        </li>
      ))}
    </ul>
  );
}

// ── Removing the token ───────────────────────────────────────────────────

function RemovalSummary({ view }: { view: AdminOnePassword }) {
  const affected = new Set<string>();
  for (const r of view.references) {
    if (r.state !== 'ok' && r.state !== 'stale') continue;
    for (const u of r.uses) affected.add(`${u.caller} → ${u.connection ?? u.secret}`);
  }
  return (
    <>
      <p>Every value read from 1Password is dropped at once.</p>
      {affected.size === 0 ? (
        <p>Nothing uses one now, so nothing stops working.</p>
      ) : (
        <>
          <p>These stop working, and their running listeners stop, until a token is set again:</p>
          <ul className="dl-op-affected">
            {[...affected].sort().map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </>
      )}
      {view.token.outside ? (
        <p>
          The daemon also gets a token from the environment it was started in. It is used again at
          the next restart unless you remove it there.
        </p>
      ) : (
        <p>
          The token is also removed from Drawlatch&apos;s <code>.env</code> file. The service
          account itself stays: revoke it in 1Password if the token may have leaked.
        </p>
      )}
    </>
  );
}

// ── Setting the token ────────────────────────────────────────────────────

function SetupSteps() {
  return (
    <ol className="dl-op-steps">
      <li>
        In 1Password, create a vault just for Drawlatch and put the items it needs there. A service
        account can&apos;t use a built-in vault (Personal, Private, Employee or the default Shared).
      </li>
      <li>
        Create a service account with read-only access to that one vault. Its vaults can&apos;t be
        changed later, so the vault has to exist first.
      </li>
      <li>Paste its token below.</li>
      <li>
        Use <code>op://vault/item/field</code> as the value of any connection secret. On a personal
        or family plan, stay under about 35 references: 1Password allows 1,000 requests a day.
      </li>
    </ol>
  );
}

function TokenDialog({
  token,
  onClose,
  onSaved,
}: {
  token: AdminOnePassword['token'];
  onClose: () => void;
  onSaved: (view: AdminOnePassword) => void;
}) {
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const replacing = token.state !== 'none';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = value.trim();
    if (saving) return;
    if (!text.startsWith('ops_')) {
      setError('A 1Password service account token starts with ops_.');
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    const res = await api.setOnePasswordToken(text);
    setSaving(false);
    if (res.ok) onSaved(res.data);
    // No answer: it may have arrived all the same.
    else if (res.status === undefined) {
      setError(`${res.error} The token may not have been saved. Save it again once it is back.`);
    } else setError(res.error);
  };

  return (
    <Modal
      open
      title={replacing ? 'Replace the 1Password token' : 'Set up 1Password'}
      icon={<KeyRound size={16} />}
      onClose={onClose}
      busy={saving}
      dismissible={value === ''}
      initialFocusRef={inputRef}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="submit"
            form={`${id}-form`}
            className="btn btn-primary"
            disabled={saving || value.trim() === ''}
          >
            {saving && <Loader2 size={14} className="spinner" aria-hidden="true" />}
            {saving ? 'Saving…' : 'Save token'}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} className="dl-op-form" onSubmit={(e) => void submit(e)}>
        {replacing ? (
          <>
            <p>
              Values already loaded stay in use until 1Password answers with the new token. A
              reference it can&apos;t read then becomes unavailable.
            </p>
            <details>
              <summary>Setup steps</summary>
              <SetupSteps />
            </details>
          </>
        ) : (
          <SetupSteps />
        )}
        <div>
          <label className="field-label" htmlFor={`${id}-token`}>
            Service account token
          </label>
          <input
            ref={inputRef}
            id={`${id}-token`}
            className="input mono"
            type="password"
            // Browsers offer saved passwords in spite of "off".
            autoComplete="new-password"
            spellCheck={false}
            placeholder="ops_…"
            value={value}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
          />
          <p id={`${id}-help`} className="dl-op-help">
            Used right away, without a restart. It is saved in Drawlatch&apos;s <code>.env</code>{' '}
            file on the machine it runs on, and never shown again.
            {token.outside &&
              ' The daemon also gets a token from the environment it was started in, which is used again after a restart.'}
          </p>
        </div>
        {error && (
          <div id={`${id}-error`} className="modal-error" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}
