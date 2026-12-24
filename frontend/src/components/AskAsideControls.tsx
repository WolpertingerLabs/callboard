/**
 * "Ask as aside" for the quote tray (its `actions` slot): the tray's quotes
 * and the composer's text become a side question in a child chat forked at the
 * latest quote, instead of going to the main thread.
 *
 * A compact options row rides with the button:
 * - **Read only** — one click; asks fileWrite and codeExecution to "ask", the
 *   rest inherited (the daemon caps it to never be looser than this chat). Its
 *   last state is kept in localStorage and pre-selected next time.
 * - **Harness / model** — "Same as chat" by default. An explicit choice is
 *   remembered and offered next time as a one-click recent chip, but never
 *   pre-selected: a stored model may belong to another harness than the chat's.
 *
 * Pure presentation plus the two preferences; the request is the caller's
 * (`onAsk`), which resolves to how it went ({@link AskAsideResult}).
 */
import { useEffect, useId, useRef, useState } from "react";
import { History, Lock, MessageSquareQuote } from "lucide-react";
import HarnessModelSelector from "./HarnessModelSelector";
import { modelPickerSource, settledApiProfile, type ActiveProfileRoutes } from "../utils/modelPickerSource";
import { getAgentSettings, type ForkProvider } from "../api";
import { useIsMobile } from "../hooks/useIsMobile";
import type { ApiProfilesListing } from "shared/types/index.js";
import ApiProfilePicker from "./ApiProfilePicker";
import { chooseApiProfile } from "../utils/apiProfileChoice";
import {
  clearAsideRecentTarget,
  getAsideReadOnly,
  getAsideRecentTarget,
  saveAsideReadOnly,
  saveAsideRecentTarget,
  getDefaultApiProfiles,
  type AsideTarget,
} from "../utils/localStorage";

export interface AskAsideOptions {
  readOnly: boolean;
  /** null = same harness and model as the chat. `apiProfile`: the profile on another engine. */
  target: (AsideTarget & { apiProfile?: string }) | null;
}

interface Props {
  /** The chat's own harness, named in "Same as chat". */
  chatProvider: ForkProvider;
  /** True while a request is out: the button is disabled (no double submit). */
  busy: boolean;
  /** Why the last attempt failed, shown under the row. */
  error?: string | null;
  /** Why asking is not possible right now (a slash command in the composer); disables the button. */
  blockedReason?: string;
  /**
   * Why an aside on the chat's own engine is not possible right now (a staged
   * API profile switch it could not carry). An aside on another engine is not
   * affected: it names its own profile.
   */
  sameEngineBlockedReason?: string;
  /** The API profiles, for an aside on another engine (null: none listed). */
  profileListing?: ApiProfilesListing | null;
  /** The listing hasn't been answered yet: another engine's profile isn't known, so none of its models are listed. */
  profilesLoading?: boolean;
  /** The chat's own API profile, which an aside on the chat's engine runs on; `null` while not known. */
  chatApiProfile: string | null;
  /** The active profiles' OpenRouter routing, for a daemon whose listing doesn't say. */
  activeRoutes?: ActiveProfileRoutes;
  /**
   * The named API profile the chat is on (or switching to), if any. An aside on
   * another engine then preselects nothing: its profile is named and must be
   * picked, even when that engine has only Default.
   */
  sourceProfileName?: string;
  /**
   * The harness the tray is set to (null: the chat's own), as it changes and
   * null again on unmount — so the composer's aside shortcut can follow it
   * rather than ask somewhere the tray doesn't show.
   */
  onTargetChange?: (target: AsideTarget | null) => void;
  onAsk: (options: AskAsideOptions) => Promise<AskAsideResult>;
}

/**
 * How an ask went: the aside's first turn `started`; it was `created` but its
 * question did not go out; the daemon `refused` the chosen harness or its
 * model/effort; it `failed` for another reason (network, quotes, an older
 * daemon); or it was `skipped` before any request (no question, attachments,
 * already asking). A remembered harness/model is forgotten on `refused` only.
 */
export type AskAsideResult = "started" | "created" | "refused" | "failed" | "skipped";

/**
 * What Read only guarantees on each harness. Claude Code and pi ask per call;
 * Codex collapses permissions onto a sandbox at thread start, so there the
 * guarantee is the read-only sandbox, and commands inside it run unprompted.
 */
export function readOnlyTooltip(harness: ForkProvider): string {
  if (harness === "codex") {
    return "Read only: Codex runs in a read-only sandbox, so nothing can be written; commands inside it run without asking. Never controls the computer.";
  }
  return "Read only: the aside asks you before writing files or running code (no model reviewer answers for you) and never controls the computer.";
}

/** The configured pi provider, for a daemon whose profile listing doesn't say: fetched once and only when pi is picked for an aside. */
let piProviderIdPromise: Promise<string> | null = null;
function configuredPiProviderId(): Promise<string> {
  piProviderIdPromise ??= getAgentSettings()
    .then((s) => s.piProviderId ?? "")
    .catch(() => {
      piProviderIdPromise = null;
      return "";
    });
  return piProviderIdPromise;
}

const HARNESSES: { kind: ForkProvider; label: string }[] = [
  { kind: "claude-code", label: "Claude Code" },
  { kind: "codex", label: "Codex" },
  { kind: "pi", label: "pi" },
];
const harnessLabel = (kind: ForkProvider) => HARNESSES.find((h) => h.kind === kind)?.label ?? kind;
const targetLabel = (t: AsideTarget) => (t.model ? `${harnessLabel(t.provider)} · ${t.model}` : harnessLabel(t.provider));
const sameTarget = (a: AsideTarget | null, b: AsideTarget | null) => !!a && !!b && a.provider === b.provider && (a.model ?? "") === (b.model ?? "");

const chipStyle = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  minHeight: 28,
  padding: "2px 8px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--text)",
  fontSize: 12,
  cursor: "pointer",
} as const;

export default function AskAsideControls({
  chatProvider,
  busy,
  error,
  blockedReason: baseBlockedReason,
  sameEngineBlockedReason,
  profileListing = null,
  profilesLoading = false,
  chatApiProfile,
  activeRoutes = {},
  sourceProfileName,
  onTargetChange,
  onAsk,
}: Props) {
  const isMobile = useIsMobile();
  // 44px on touch layouts (WCAG 2.5.5), compact otherwise.
  const chip = { ...chipStyle, minHeight: isMobile ? 44 : chipStyle.minHeight, ...(isMobile && { padding: "2px 12px", fontSize: 13 }) };
  const [readOnly, setReadOnly] = useState(getAsideReadOnly);
  const [target, setTarget] = useState<AsideTarget | null>(null);
  const onTargetChangeRef = useRef(onTargetChange);
  onTargetChangeRef.current = onTargetChange;
  useEffect(() => {
    onTargetChangeRef.current?.(target);
  }, [target]);
  useEffect(() => () => onTargetChangeRef.current?.(null), []);
  const [recent, setRecent] = useState(getAsideRecentTarget);
  // Another engine: its profile, starting on its remembered pick or active one, and shown.
  const otherEngine = !!target && target.provider !== chatProvider;
  const [pickedProfiles, setPickedProfiles] = useState<Partial<Record<string, string>>>({});
  const profileChoice =
    otherEngine && profileListing
      ? chooseApiProfile({ listing: profileListing, provider: target!.provider, remembered: getDefaultApiProfiles()[target!.provider] })
      : undefined;
  const mustPick = otherEngine && sourceProfileName !== undefined && profileListing !== null;
  const targetProfile = otherEngine
    ? mustPick
      ? (pickedProfiles[target!.provider] ?? "")
      : (pickedProfiles[target!.provider] ?? profileChoice?.id)
    : undefined;
  const blockedReason =
    baseBlockedReason ??
    (otherEngine
      ? mustPick && !targetProfile
        ? `This chat runs on the ${sourceProfileName} API profile: choose the ${harnessLabel(target!.provider)} API profile for this aside.`
        : undefined
      : sameEngineBlockedReason);
  const modelId = useId();
  const blockedId = useId();
  // Two clicks in one tick both run before `busy` re-renders: guard locally too.
  const askingRef = useRef(false);

  const toggleReadOnly = () => {
    const next = !readOnly;
    setReadOnly(next);
    saveAsideReadOnly(next);
  };

  const ask = async () => {
    if (busy || blockedReason || askingRef.current) return;
    askingRef.current = true;
    const chosen = target && { provider: target.provider, ...(target.model?.trim() && { model: target.model.trim() }) };
    let result: AskAsideResult = "skipped";
    try {
      result = await onAsk({ readOnly, target: chosen && { ...chosen, ...(targetProfile && { apiProfile: targetProfile }) } });
    } finally {
      askingRef.current = false;
    }
    if (!chosen) return;
    // Remembered only once it has actually run; forgotten when the daemon
    // refused it, so a broken choice is not offered again.
    if (result === "started") {
      saveAsideRecentTarget(chosen);
      setRecent(chosen);
    } else if (result === "refused" && sameTarget(getAsideRecentTarget(), chosen)) {
      clearAsideRecentTarget();
      setRecent(null);
    }
  };

  const [piProviderId, setPiProviderId] = useState<string | undefined>(undefined);
  // Whose models to list: this chat's profile, or the one picked for another engine.
  const choosesProfile = mustPick && !targetProfile;
  const modelProfile = !otherEngine
    ? chatApiProfile
    : choosesProfile
      ? null
      : settledApiProfile(
          profilesLoading ? "loading" : "ready",
          targetProfile ?? getDefaultApiProfiles()[target!.provider] ?? "",
          target!.provider,
          activeRoutes,
        );
  const wantsPi =
    target?.provider === "pi" &&
    modelProfile !== null &&
    !modelPickerSource({ listing: profileListing, provider: "pi", apiProfile: modelProfile, fallback: activeRoutes }).piProviderId;
  useEffect(() => {
    if (!wantsPi) return;
    let live = true;
    void configuredPiProviderId().then((id) => {
      if (live) setPiProviderId(id);
    });
    return () => {
      live = false;
    };
  }, [wantsPi]);

  return (
    <div role="group" aria-label="Ask as aside" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, flexBasis: "100%", minWidth: 0 }}>
      <button
        type="button"
        aria-pressed={readOnly}
        onClick={toggleReadOnly}
        title={readOnlyTooltip(target?.provider ?? chatProvider)}
        style={{
          ...chip,
          ...(readOnly && { background: "var(--accent)", color: "var(--text-on-accent)", borderColor: "var(--accent)" }),
        }}
      >
        <Lock size={12} aria-hidden />
        Read only
      </button>
      <select
        aria-label="Aside harness"
        value={target?.provider ?? ""}
        onChange={(e) => setTarget(e.target.value ? { provider: e.target.value as ForkProvider } : null)}
        style={{ ...chip, paddingRight: 4 }}
      >
        <option value="">Same as chat ({harnessLabel(chatProvider)})</option>
        {HARNESSES.map((h) => (
          <option key={h.kind} value={h.kind}>
            {h.label}
          </option>
        ))}
      </select>
      {target && (
        <div style={{ flex: "1 1 160px", minWidth: 140, maxWidth: 280, fontSize: 12 }}>
          <label htmlFor={modelId} style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
            Aside model
          </label>
          <HarnessModelSelector
            id={modelId}
            value={target.model ?? ""}
            onChange={(model) => setTarget((t) => t && { ...t, model })}
            placeholder="Default model"
            provider={target.provider}
            listing={profileListing}
            apiProfile={modelProfile}
            fallback={activeRoutes}
            fallbackPiProviderId={piProviderId}
            choosesProfile={choosesProfile}
          />
        </div>
      )}
      {otherEngine && (mustPick || targetProfile) && (
        <div style={{ flex: "1 1 160px", minWidth: 140, maxWidth: 280, fontSize: 12 }}>
          <ApiProfilePicker
            listing={profileListing}
            provider={target!.provider}
            value={targetProfile ?? ""}
            onChange={(id) => setPickedProfiles((prev) => ({ ...prev, [target!.provider]: id }))}
            notice={!mustPick && pickedProfiles[target!.provider] === undefined ? profileChoice?.notice : undefined}
            label="Aside API profile"
            requirePick={mustPick ? "Choose a profile…" : undefined}
          />
        </div>
      )}
      {recent && !sameTarget(recent, target) && (
        <button type="button" onClick={() => setTarget(recent)} title="Use the harness and model of your last aside" style={chip}>
          <History size={12} aria-hidden />
          {targetLabel(recent)}
        </button>
      )}
      <button
        type="button"
        onClick={() => void ask()}
        disabled={busy || !!blockedReason}
        aria-busy={busy}
        aria-describedby={blockedReason ? blockedId : undefined}
        title={blockedReason ?? "Ask the composer's question about the quoted passages in a side branch"}
        style={{
          ...chip,
          marginLeft: "auto",
          background: "var(--accent)",
          color: "var(--text-on-accent)",
          borderColor: "var(--accent)",
          opacity: busy || blockedReason ? 0.6 : 1,
          cursor: busy || blockedReason ? "default" : "pointer",
        }}
      >
        <MessageSquareQuote size={12} aria-hidden />
        {busy ? "Asking…" : "Ask as aside"}
      </button>
      {blockedReason && !busy && (
        <div id={blockedId} role="status" style={{ flexBasis: "100%", color: "var(--text-muted)", fontSize: 12 }}>
          {blockedReason}
        </div>
      )}
      {error && (
        <div role="alert" style={{ flexBasis: "100%", color: "var(--error)", fontSize: 12 }}>
          {error}
        </div>
      )}
    </div>
  );
}
