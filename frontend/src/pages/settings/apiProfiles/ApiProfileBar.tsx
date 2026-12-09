/**
 * The profile bar at the top of each Settings → API provider tab: which
 * profile the tab is editing, which one is active, and the actions on them
 * (new, duplicate, rename, delete, make active), plus — for a named harness
 * profile — which OpenRouter credential its chats use.
 *
 * The bar only manages profiles. The tab's own fields below it edit whichever
 * profile is selected here, and the page's Save writes them to it (see
 * profileForm.ts). Every action here is saved immediately.
 */
import { useId, useState } from "react";
import { Layers } from "lucide-react";
import type { ApiProfileProvider, ApiProfileRef, ApiProfilesListing, HarnessApiProfileProvider } from "shared/types/index.js";
import { createApiProfile, deleteApiProfile, getApiProfileUsage, setActiveApiProfile, setDefaultApiProfileLabel, updateApiProfile } from "../../../api";
import ConfirmModal from "../../../components/ConfirmModal";
import { errorMessage } from "../../../utils/errorMessage";
import { headerStyle, helpStyle, inputStyle, sectionStyle } from "../styles";

const PROVIDER_LABEL: Record<ApiProfileProvider, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "pi", openrouter: "OpenRouter" };

/** Global settings shown on each tab that every profile shares — said once, so nobody expects them to follow the profile. */
const SHARED_FIELDS_NOTE: Partial<Record<ApiProfileProvider, string>> = {
  "claude-code": "The Claude Code binary and the folder-config policy on this tab are shared by every profile.",
  codex: "The Codex binary, CODEX_HOME (and its ChatGPT login) and the sandbox cap on this tab are shared by every profile.",
};

export interface ApiProfileBarProps {
  provider: ApiProfileProvider;
  listing: ApiProfilesListing;
  /** The profile this tab is editing ("default" for Default). */
  target: string;
  /** Switch the tab to another profile. The page decides about unsaved edits. */
  onTarget: (id: string) => void;
  /** A profile write landed: reload the listing and the masked settings. `select` switches the tab to that profile. */
  onChanged: (select?: string) => void | Promise<void>;
  /** Disable the bar while the page is saving. */
  busy?: boolean;
  /**
   * Asked before any action that reloads this tab's fields (every action here
   * does): false keeps the user's unsaved edits and cancels the action.
   */
  confirmDiscard?: () => boolean;
}

type Draft = { kind: "new" | "duplicate" | "rename"; name: string } | null;

const buttonStyle = (disabled: boolean): React.CSSProperties => ({
  padding: "6px 10px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: disabled ? "var(--text-muted)" : "var(--text)",
  fontSize: 12,
  cursor: disabled ? "not-allowed" : "pointer",
  minHeight: 32,
});

export default function ApiProfileBar({ provider, listing, target, onTarget, onChanged, busy = false, confirmDiscard = () => true }: ApiProfileBarProps) {
  const selectId = useId();
  const nameId = useId();
  const linkId = useId();
  const containedId = useId();
  const [draft, setDraft] = useState<Draft>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<{ chats: number; linkedProfiles: number } | null>(null);

  const profiles = listing.profiles[provider] ?? [];
  const active = listing.active[provider] ?? "default";
  const current = profiles.find((p) => p.id === target) ?? profiles[0];
  const isDefault = target === "default";
  const disabled = busy || working;
  const label = PROVIDER_LABEL[provider];

  /**
   * Run a profile write, then have the page reload. `action` may name the
   * profile to switch the tab to (a created one) — passed through `onChanged`,
   * which reads the fresh settings, never selected afterwards from a render
   * that predates the write.
   */
  const run = async (action: () => Promise<{ select?: string } | unknown>, select?: string, confirmed = false) => {
    if (!confirmed && !confirmDiscard()) return;
    setWorking(true);
    setError("");
    try {
      const result = await action();
      const chosen = result && typeof result === "object" && "select" in result && typeof result.select === "string" ? result.select : select;
      await onChanged(chosen);
      setDraft(null);
    } catch (e) {
      setError(errorMessage(e, "That did not save"));
    } finally {
      setWorking(false);
    }
  };

  const submitDraft = () => {
    if (!draft) return;
    const name = draft.name.trim();
    if (draft.kind === "rename") {
      void run(() => (isDefault ? setDefaultApiProfileLabel(provider, name) : updateApiProfile(provider, target, { name })));
      return;
    }
    if (!name) {
      setError("A profile needs a name.");
      return;
    }
    void run(async () => {
      const created = await createApiProfile(provider, { name, ...(draft.kind === "duplicate" && { copyFrom: target }) });
      return { select: created.id };
    });
  };

  const startDelete = async () => {
    if (!confirmDiscard()) return;
    setError("");
    try {
      setConfirmDelete(await getApiProfileUsage(provider, target));
    } catch (e) {
      setError(errorMessage(e, "Could not check what uses this profile"));
    }
  };

  const openRouterProfiles = listing.profiles.openrouter ?? [];
  const link = current?.openRouterProfileId ?? "none";

  return (
    <div style={sectionStyle} data-testid={`api-profile-bar-${provider}`}>
      <div style={headerStyle}>
        <Layers size={16} style={{ color: "var(--accent-text)" }} aria-hidden="true" />
        <span style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>Profile</span>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <label htmlFor={selectId} style={{ fontSize: 13, color: "var(--text-muted)" }}>
          Editing
        </label>
        <select
          id={selectId}
          value={target}
          disabled={disabled}
          onChange={(e) => {
            setDraft(null);
            setError("");
            onTarget(e.target.value);
          }}
          style={{ ...inputStyle, width: "auto", minWidth: 160, flex: "1 1 160px", maxWidth: 320 }}
        >
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.id === active ? " (active)" : ""}
            </option>
          ))}
        </select>
        {target === active ? (
          <span
            style={{ fontSize: 12, padding: "4px 8px", borderRadius: 999, background: "var(--accent-bg)", color: "var(--accent-text)" }}
            aria-label={`${current?.name ?? "This profile"} is the active ${label} profile`}
          >
            Active
          </span>
        ) : (
          <button type="button" disabled={disabled} style={buttonStyle(disabled)} onClick={() => void run(() => setActiveApiProfile(provider, target))}>
            Make active
          </button>
        )}
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
        <button type="button" disabled={disabled} style={buttonStyle(disabled)} onClick={() => setDraft({ kind: "new", name: "" })}>
          New
        </button>
        <button
          type="button"
          disabled={disabled}
          style={buttonStyle(disabled)}
          onClick={() => setDraft({ kind: "duplicate", name: `${current?.name ?? "Default"} copy` })}
          title="A copy of this profile, keys included — copied on the server, never through this page"
        >
          Duplicate
        </button>
        <button type="button" disabled={disabled} style={buttonStyle(disabled)} onClick={() => setDraft({ kind: "rename", name: current?.name ?? "" })}>
          Rename
        </button>
        {!isDefault && (
          <button
            type="button"
            disabled={disabled}
            style={{ ...buttonStyle(disabled), color: disabled ? "var(--text-muted)" : "var(--danger)" }}
            onClick={() => void startDelete()}
          >
            Delete
          </button>
        )}
      </div>

      {draft && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitDraft();
          }}
          style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 10 }}
        >
          <label htmlFor={nameId} style={{ fontSize: 13, color: "var(--text-muted)" }}>
            {draft.kind === "rename" ? "New name" : draft.kind === "duplicate" ? `Copy of ${current?.name}` : `New ${label} profile`}
          </label>
          <input
            id={nameId}
            autoFocus
            value={draft.name}
            maxLength={60}
            placeholder={draft.kind === "rename" && isDefault ? "Default" : "e.g. HIPAA"}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            style={{ ...inputStyle, width: "auto", flex: "1 1 160px", maxWidth: 320 }}
          />
          <button
            type="submit"
            disabled={disabled}
            style={{ ...buttonStyle(disabled), background: "var(--accent)", color: "var(--text-on-accent)", border: "none" }}
          >
            {draft.kind === "rename" ? "Rename" : "Create"}
          </button>
          <button type="button" style={buttonStyle(false)} onClick={() => setDraft(null)}>
            Cancel
          </button>
          {draft.kind === "new" && (
            <div style={{ ...helpStyle, flexBasis: "100%" }}>A new profile starts empty: nothing is copied from {current?.name ?? "Default"}.</div>
          )}
          {draft.kind === "rename" && isDefault && <div style={{ ...helpStyle, flexBasis: "100%" }}>Leave empty to call it “Default” again.</div>}
        </form>
      )}

      {provider !== "openrouter" && !isDefault && (
        <div style={{ marginTop: 12 }}>
          <label htmlFor={linkId} style={{ display: "block", fontSize: 13, color: "var(--text)", marginBottom: 4 }}>
            OpenRouter credential for this profile&rsquo;s chats
          </label>
          <select
            id={linkId}
            value={link}
            disabled={disabled}
            onChange={(e) => void run(() => updateApiProfile(provider, target, { openRouterProfileId: e.target.value }))}
            style={{ ...inputStyle, maxWidth: 360 }}
          >
            <option value="none">None — keep this profile&rsquo;s chats off OpenRouter</option>
            <option value="active">The active OpenRouter profile</option>
            {openRouterProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <div style={helpStyle}>
            Used for &ldquo;route subscription through OpenRouter&rdquo;, and for these chats&rsquo; titles, branch names, permission review, voice input and
            read aloud. With None, those run on this profile itself, and voice and read aloud are off in its chats.
          </div>
        </div>
      )}

      {provider !== "openrouter" && !isDefault && current?.contentPolicy !== undefined && (
        <ContentPolicyControls
          provider={provider}
          profileId={target}
          profileName={current.name}
          contained={current.contentPolicy === "contained"}
          allowed={current.allowedHandoffProfiles ?? []}
          listing={listing}
          disabled={disabled}
          checkboxId={containedId}
          onPolicy={(contentPolicy) => void run(() => updateApiProfile(provider, target, { contentPolicy }))}
          onAllowed={(allowedHandoffProfiles) => void run(() => updateApiProfile(provider, target, { allowedHandoffProfiles }))}
        />
      )}

      <div style={{ ...helpStyle, marginTop: 10 }}>
        New chats that name no profile, and background work, use the active profile; existing chats keep the profile they started on. The fields below edit{" "}
        <strong>{current?.name ?? "Default"}</strong>;{" "}
        {isDefault
          ? "Save writes them as before."
          : "Save writes only the fields you changed, to this profile only, and a field left empty stays empty for its chats. A field you set back to the value this page loaded counts as unchanged, so a change made elsewhere in the meantime stays (the page shows it after Save)."}{" "}
        {SHARED_FIELDS_NOTE[provider] ?? ""}
      </div>

      {error && (
        <div role="alert" style={{ ...helpStyle, color: "var(--error)" }}>
          {error}
        </div>
      )}

      <ConfirmModal
        isOpen={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => {
          setConfirmDelete(null);
          // Already confirmed in startDelete.
          void run(() => deleteApiProfile(provider, target), "default", true);
        }}
        title={`Delete the ${label} profile “${current?.name}”?`}
        message={deleteMessage(current?.name ?? "", confirmDelete, target === active)}
        confirmText="Delete profile"
        confirmStyle="danger"
      />
    </div>
  );
}

/** The delete confirm: what stops working, in numbers. */
export function deleteMessage(name: string, usage: { chats: number; linkedProfiles: number } | null, isActive: boolean): string {
  const parts: string[] = [];
  if (usage && usage.chats > 0) {
    parts.push(
      `${usage.chats} chat${usage.chats === 1 ? " runs" : "s run"} on “${name}”. ${usage.chats === 1 ? "It" : "They"} will refuse to run until switched to another profile — never quietly moved to another one.`,
    );
  } else {
    parts.push(`No chat runs on “${name}”.`);
  }
  if (usage && usage.linkedProfiles > 0) {
    parts.push(`${usage.linkedProfiles} profile${usage.linkedProfiles === 1 ? " uses" : "s use"} it as their OpenRouter credential; they will have none.`);
  }
  if (isActive) parts.push("It is the active profile, so Default becomes active.");
  parts.push("Its keys are deleted with it.");
  return parts.join(" ");
}

const HARNESS_LABELS: Record<HarnessApiProfileProvider, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "pi" };

/**
 * A named harness profile's content policy: "contained" keeps the chat's
 * content on this profile or the ones it allows. Agents (MCP and agent tools)
 * are refused anything else by the daemon; the user is not limited, but a move
 * of theirs out of it asks first (plan §12). Each change saves at once,
 * like the OpenRouter link above.
 */
function ContentPolicyControls({
  provider,
  profileId,
  profileName,
  contained,
  allowed,
  listing,
  disabled,
  checkboxId,
  onPolicy,
  onAllowed,
}: {
  provider: HarnessApiProfileProvider;
  profileId: string;
  profileName: string;
  contained: boolean;
  allowed: ApiProfileRef[];
  listing: ApiProfilesListing;
  disabled: boolean;
  checkboxId: string;
  onPolicy: (policy: "contained" | "open") => void;
  onAllowed: (allowed: ApiProfileRef[]) => void;
}) {
  const isAllowed = (ref: ApiProfileRef) => allowed.some((a) => a.provider === ref.provider && a.id === ref.id);
  const toggle = (ref: ApiProfileRef) =>
    onAllowed(isAllowed(ref) ? allowed.filter((a) => !(a.provider === ref.provider && a.id === ref.id)) : [...allowed, ref]);
  const targets = (Object.keys(HARNESS_LABELS) as HarnessApiProfileProvider[]).flatMap((engine) =>
    (listing.profiles[engine] ?? [])
      .filter((p) => !(engine === provider && p.id === profileId))
      .map((p) => ({ ref: { provider: engine, id: p.id }, name: p.name })),
  );
  return (
    <div style={{ marginTop: 12 }} data-testid="api-profile-content-policy">
      <label htmlFor={checkboxId} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text)" }}>
        <input id={checkboxId} type="checkbox" checked={contained} disabled={disabled} onChange={(e) => onPolicy(e.target.checked ? "contained" : "open")} />
        Keep this profile&rsquo;s content contained
      </label>
      <div style={helpStyle}>
        {contained
          ? `A chat on ${profileName} keeps its content here: its agent can start sessions, jobs and automations only on ${profileName} or a profile allowed below. You can still move a chat elsewhere yourself (switch it, hand it off, ask an aside on another engine); moving it outside these asks first. This guards against accidents and prompt-injected agents, not a determined one: tools such as Bash or curl can still send content out.`
          : `Open: a chat on ${profileName} may hand its content to any profile, including from its agent's tools.`}
      </div>
      {contained && (
        <fieldset style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "8px 10px", marginTop: 8, maxWidth: 420 }}>
          <legend style={{ fontSize: 12, color: "var(--text-muted)", padding: "0 4px" }}>Profiles its content may also go to</legend>
          {targets.length === 0 && <div style={helpStyle}>No other profiles yet.</div>}
          {targets.map(({ ref, name }) => (
            <label
              key={`${ref.provider}:${ref.id}`}
              style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text)", padding: "2px 0" }}
            >
              <input type="checkbox" checked={isAllowed(ref)} disabled={disabled} onChange={() => toggle(ref)} />
              {HARNESS_LABELS[ref.provider]} · {name}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}
