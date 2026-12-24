import { useState, useEffect } from "react";
import { Plus, Play, Pause, CheckCircle, Clock, RotateCcw, Calendar, Trash2, X, Pencil, Zap, Loader2, SkipForward } from "lucide-react";
import { useIsMobile } from "../../../hooks/useIsMobile";
import { useSystemInfo } from "../../../hooks/useSystemInfo";
import ConfirmModal from "../../../components/ConfirmModal";
import ProviderConfigPicker from "../../../components/ProviderConfigPicker";
import ApiProfilePicker from "../../../components/ApiProfilePicker";
import { useApiProfilesState } from "../../../hooks/useApiProfiles";
import { settledApiProfile } from "../../../utils/modelPickerSource";
import { getAgentCronJobs, createAgentCronJob, updateAgentCronJob, deleteAgentCronJob, runAgentCronJob } from "../../../api";
import type { CronJob, AgentConfig } from "../../../api";
import type { AgentProviderKind } from "../../../utils/localStorage";
import { errorMessage } from "../../../utils/errorMessage";
import { QuietHoursBadge, QuietHoursFields } from "./QuietHours";
import { deleteButtonStyle } from "./dashboardStyles";
import { EMPTY_CRON_JOB_FORM, cronJobCreatePayload, cronJobFormFromJob, cronJobUpdatePayload, isCronJobFormComplete, type CronJobForm } from "./cronJobForm";
import { formatShortAgo } from "../../../utils/dateFormat";

function timeUntil(ts: number): string {
  const diff = ts - Date.now();
  if (diff < 0) return "Overdue";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `in ${days}d`;
}

const statusConfig: Record<string, { color: string; icon: typeof Play; label: string }> = {
  active: { color: "var(--success)", icon: Play, label: "Active" },
  paused: { color: "var(--warning)", icon: Pause, label: "Paused" },
  completed: { color: "var(--text-muted)", icon: CheckCircle, label: "Completed" },
};

/**
 * Get the browser's timezone abbreviation (e.g., "EST", "PST").
 */
function getBrowserTzAbbr(): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(new Date());
  return parts.find((p) => p.type === "timeZoneName")?.value || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Convert a time (hour:minute) from a source IANA timezone to the browser's local timezone.
 * Uses Intl to compute the correct offset, accounting for DST.
 */
function convertToLocalTime(cronHour: number, cronMinute: number, sourceTimezone: string): { hour: number; minute: number } {
  const now = new Date();

  // Start with a UTC date at the cron hour:minute
  const guessUTC = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), cronHour, cronMinute, 0));

  // See what time this UTC instant shows in the source timezone
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: sourceTimezone,
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  });
  const parts = formatter.formatToParts(guessUTC);
  const shownHour = parseInt(parts.find((p) => p.type === "hour")?.value || "0") % 24;
  const shownMinute = parseInt(parts.find((p) => p.type === "minute")?.value || "0");

  // The difference tells us the adjustment needed so the source timezone reads cronHour:cronMinute
  const wantedMinutes = cronHour * 60 + cronMinute;
  const shownMinutes = shownHour * 60 + shownMinute;
  let diffMinutes = wantedMinutes - shownMinutes;
  if (diffMinutes > 720) diffMinutes -= 1440;
  if (diffMinutes < -720) diffMinutes += 1440;

  // Adjust to get the correct UTC instant, then read browser-local time
  const correctedUTC = new Date(guessUTC.getTime() + diffMinutes * 60000);
  return { hour: correctedUTC.getHours(), minute: correctedUTC.getMinutes() };
}

/**
 * Lightweight cron-expression → human-readable string converter.
 * Converts times from the source (scheduling) timezone to the browser's local timezone.
 * Handles common patterns; falls back to the raw expression for exotic ones.
 */
function describeCron(expr: string, sourceTimezone: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;

  const [minute, hour, dom, month, dow] = parts;

  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  const formatTime12 = (h: number, m: number): string => {
    const period = h >= 12 ? "PM" : "AM";
    const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
    return `${h12}:${m.toString().padStart(2, "0")} ${period}`;
  };

  const ordinal = (n: number): string => {
    const s = n % 100;
    if (s === 11 || s === 12 || s === 13) return `${n}th`;
    if (s % 10 === 1) return `${n}st`;
    if (s % 10 === 2) return `${n}nd`;
    if (s % 10 === 3) return `${n}rd`;
    return `${n}th`;
  };

  // Frequency-based patterns — no timezone conversion needed

  // Every minute
  if (minute === "*" && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    return "Every minute";
  }

  // Every N minutes
  if (minute.startsWith("*/") && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    return `Every ${minute.slice(2)} minutes`;
  }

  // Every hour (at minute 0 or specific minute)
  if (hour === "*" && dom === "*" && month === "*" && dow === "*") {
    if (minute === "0") return "Every hour";
    return `Every hour at :${minute.padStart(2, "0")}`;
  }

  // Every N hours
  if (hour.startsWith("*/") && dom === "*" && month === "*" && dow === "*") {
    const n = hour.slice(2);
    return minute === "0" ? `Every ${n} hours` : `Every ${n} hours at :${minute.padStart(2, "0")}`;
  }

  // From here we need a concrete hour — bail on wildcards / step values in hour
  if (hour.includes("*") || hour.includes("/")) return expr;

  const cronHour = parseInt(hour);
  const cronMinute = parseInt(minute);
  if (isNaN(cronHour) || isNaN(cronMinute)) return expr;

  // Convert from source (scheduling) timezone → browser local timezone
  const local = convertToLocalTime(cronHour, cronMinute, sourceTimezone);
  const timeStr = formatTime12(local.hour, local.minute);
  const tzLabel = getBrowserTzAbbr();

  // Daily
  if (dom === "*" && month === "*" && dow === "*") {
    return `Daily at ${timeStr} ${tzLabel}`;
  }

  // Day-of-week patterns
  if (dom === "*" && month === "*" && dow !== "*") {
    if (dow === "1-5" || dow.toUpperCase() === "MON-FRI") return `Weekdays at ${timeStr} ${tzLabel}`;
    if (dow === "0,6" || dow.toUpperCase() === "SAT,SUN") return `Weekends at ${timeStr} ${tzLabel}`;

    const names = dow.split(",").map((d) => {
      const i = parseInt(d);
      return isNaN(i) ? d : dayNames[i] || d;
    });
    return `${names.join(", ")} at ${timeStr} ${tzLabel}`;
  }

  // Specific month + day (e.g. Feb 21)
  if (dom !== "*" && month !== "*" && dow === "*") {
    const mi = parseInt(month);
    const monthName = isNaN(mi) ? month : monthNames[mi - 1] || month;
    return `${monthName} ${dom} at ${timeStr} ${tzLabel}`;
  }

  // Day of month, every month
  if (dom !== "*" && month === "*" && dow === "*") {
    const d = parseInt(dom);
    return isNaN(d) ? expr : `${ordinal(d)} of every month at ${timeStr} ${tzLabel}`;
  }

  // Fallback: show time + raw expression
  return `${timeStr} ${tzLabel} — ${expr}`;
}

const typeConfig: Record<string, { color: string; icon: typeof Clock }> = {
  "one-off": { color: "var(--accent-text)", icon: Calendar },
  recurring: { color: "var(--success)", icon: RotateCcw },
  indefinite: { color: "var(--warning)", icon: Clock },
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  padding: "10px 12px",
  fontSize: 14,
};

const checkboxRowStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" };

/** What the provider picker needs from system-info, identical for the create and edit forms. */
interface CronPickerContext {
  cwd: string | undefined;
  codexConfigured: boolean | null;
  claudeCodeUseOpenRouter: boolean;
  codexUseOpenRouter: boolean;
}

/**
 * The fields of the cron job editor, used by both the New Job form and the
 * inline edit form. Submit/cancel buttons stay with the caller — they are
 * what actually differs between the two.
 */
function CronJobFormFields({
  form,
  setForm,
  schedulePlaceholder,
  configError,
  picker,
}: {
  form: CronJobForm;
  setForm: React.Dispatch<React.SetStateAction<CronJobForm>>;
  schedulePlaceholder: string;
  configError: string | null;
  picker: CronPickerContext;
}) {
  const set = (patch: Partial<CronJobForm>) => setForm((prev) => ({ ...prev, ...patch }));
  const { listing: profileListing, status: profilesStatus } = useApiProfilesState();
  const setModel = (provider: AgentProviderKind, model: string) => setForm((prev) => ({ ...prev, models: { ...prev.models, [provider]: model } }));
  return (
    <>
      <input type="text" value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Job name" style={inputStyle} />
      <input type="text" value={form.schedule} onChange={(e) => set({ schedule: e.target.value })} placeholder={schedulePlaceholder} style={inputStyle} />
      <select value={form.type} onChange={(e) => set({ type: e.target.value as CronJob["type"] })} style={{ ...inputStyle, cursor: "pointer" }}>
        <option value="recurring">Recurring</option>
        <option value="one-off">One-off</option>
        <option value="indefinite">Indefinite</option>
      </select>
      <input type="text" value={form.description} onChange={(e) => set({ description: e.target.value })} placeholder="Description" style={inputStyle} />
      <textarea
        value={form.prompt}
        onChange={(e) => set({ prompt: e.target.value })}
        placeholder="Prompt for the agent (optional)"
        rows={3}
        style={{ ...inputStyle, resize: "vertical", minHeight: 60 }}
      />
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          border: "1px solid var(--border)",
          background: "var(--bg)",
        }}
      >
        {configError && <div role="alert">{configError}</div>}
        <ProviderConfigPicker
          cwd={picker.cwd}
          provider={form.provider}
          onProviderChange={(provider) => set({ provider })}
          effort={form.effort}
          onEffortChange={(effort) => set({ effort })}
          claudeModel={form.models["claude-code"] ?? ""}
          onClaudeModelChange={(model) => setModel("claude-code", model)}
          codexModel={form.models.codex ?? ""}
          onCodexModelChange={(model) => setModel("codex", model)}
          piModel={form.models.pi ?? ""}
          onPiModelChange={(model) => setModel("pi", model)}
          codexConfigured={picker.codexConfigured}
          apiProfile={settledApiProfile(profilesStatus, form.apiProfiles[form.provider] ?? "")}
          profileListing={profileListing}
          claudeCodeUseOpenRouter={picker.claudeCodeUseOpenRouter}
          codexUseOpenRouter={picker.codexUseOpenRouter}
          onOpenApiSettings={() => {
            window.location.href = "/settings/api";
          }}
        />
        <ApiProfilePicker
          listing={profileListing}
          provider={form.provider}
          value={form.apiProfiles[form.provider] ?? ""}
          onChange={(id) => setForm((prev) => ({ ...prev, apiProfiles: { ...prev.apiProfiles, [form.provider]: id } }))}
          followActiveLabel="Whichever is active when it runs"
        />
      </div>
      <QuietHoursFields
        enabled={form.qhEnabled}
        start={form.qhStart}
        end={form.qhEnd}
        onEnabledChange={(qhEnabled) => set({ qhEnabled })}
        onStartChange={(qhStart) => set({ qhStart })}
        onEndChange={(qhEnd) => set({ qhEnd })}
        inputStyle={inputStyle}
      />
      <div>
        <label style={checkboxRowStyle}>
          <input type="checkbox" checked={form.skipIfRunning} onChange={(e) => set({ skipIfRunning: e.target.checked })} style={{ width: 16, height: 16 }} />
          <span style={{ fontSize: 13, fontWeight: 500 }}>Skip if running</span>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>— skip execution if previous run is still active</span>
        </label>
      </div>
      <div>
        <label style={checkboxRowStyle}>
          <input
            type="checkbox"
            checked={form.requireCompletion}
            onChange={(e) => set({ requireCompletion: e.target.checked })}
            style={{ width: 16, height: 16 }}
          />
          <span style={{ fontSize: 13, fontWeight: 500 }}>Require explicit completion</span>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>— session must call objective_complete; re-prompted if it stops early</span>
        </label>
      </div>
    </>
  );
}

export default function CronJobs({ agent }: { agent: AgentConfig }) {
  const isMobile = useIsMobile();
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);

  // Create form state
  const [createForm, setCreateForm] = useState<CronJobForm>(EMPTY_CRON_JOB_FORM);
  const [formSaving, setFormSaving] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  // System-info fetch — drives whether the Codex option is enabled in
  // ProviderConfigPicker (`null` while in flight so the toggle stays clickable
  // optimistically) and whether the model pickers show OpenRouter slugs.
  //
  // `refresh` rather than the cached default, because what this gates is not a
  // chat the user is about to watch start. A stale `codexConfigured: true`
  // lets someone save a cron job against a Codex that is not configured, and
  // that does not fail here — it fails on a schedule, hours later, with nobody
  // watching. Deferred unattended failure is worse than the immediate kind,
  // not a lesser version of it, so this one pays the round trip.
  const { info: systemInfo, failed: systemInfoFailed } = useSystemInfo({ refresh: true });
  const codexConfigured = systemInfo ? (systemInfo.codexConfigured ?? false) : systemInfoFailed ? false : null;
  const claudeCodeUseOpenRouter = Boolean(systemInfo?.claudeCodeUseOpenRouter);
  const codexUseOpenRouter = Boolean(systemInfo?.codexUseOpenRouter);

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<CronJob | null>(null);

  // Run now state: "sending" while request is in-flight, "queued" during cooldown
  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [runPhase, setRunPhase] = useState<"sending" | "queued">("sending");

  // Edit form state
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<CronJobForm>(EMPTY_CRON_JOB_FORM);
  const [editSaving, setEditSaving] = useState(false);

  const loadJobs = () => {
    setLoading(true);
    getAgentCronJobs(agent.alias)
      .then(setJobs)
      .catch(() => setJobs([]))
      .finally(() => setLoading(false));
  };

  useEffect(loadJobs, [agent.alias]);

  const toggleJob = async (id: string, currentStatus: string) => {
    const newStatus = currentStatus === "active" ? "paused" : "active";
    try {
      const updated = await updateAgentCronJob(agent.alias, id, { status: newStatus });
      setJobs((prev) => prev.map((j) => (j.id === id ? updated : j)));
    } catch {
      // ignore
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteAgentCronJob(agent.alias, deleteTarget.id);
      setJobs((prev) => prev.filter((j) => j.id !== deleteTarget.id));
    } catch {
      // ignore
    } finally {
      setDeleteTarget(null);
    }
  };

  const handleRunNow = async (job: CronJob) => {
    if (runningJobId) return;
    setRunPhase("sending");
    setRunningJobId(job.id);
    try {
      const updated = await runAgentCronJob(agent.alias, job.id);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? updated : j)));
    } catch {
      // ignore
    }
    // Show "Queued" for 5 seconds to prevent rapid re-triggers
    setRunPhase("queued");
    setTimeout(() => setRunningJobId(null), 5000);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isCronJobFormComplete(createForm)) return;

    setConfigError(null);
    setFormSaving(true);
    try {
      const job = await createAgentCronJob(agent.alias, cronJobCreatePayload(createForm));
      setJobs((prev) => [...prev, job]);
      setShowForm(false);
      setCreateForm(EMPTY_CRON_JOB_FORM);
    } catch (error) {
      setConfigError(errorMessage(error, "Could not save cron configuration"));
    } finally {
      setFormSaving(false);
    }
  };

  const startEditing = (job: CronJob) => {
    setEditingJobId(job.id);
    setEditForm(cronJobFormFromJob(job));
  };

  const cancelEditing = () => {
    setEditingJobId(null);
  };

  const handleEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingJobId || !isCronJobFormComplete(editForm)) return;

    setConfigError(null);
    setEditSaving(true);
    try {
      const existingAction = jobs.find((job) => job.id === editingJobId)?.action;
      const updated = await updateAgentCronJob(agent.alias, editingJobId, cronJobUpdatePayload(editForm, existingAction));
      setJobs((prev) => prev.map((j) => (j.id === editingJobId ? updated : j)));
      setEditingJobId(null);
    } catch (error) {
      setConfigError(errorMessage(error, "Could not save cron configuration"));
    } finally {
      setEditSaving(false);
    }
  };

  // Shared by the create and edit forms' provider pickers.
  const pickerContext: CronPickerContext = { cwd: agent.workspacePath, codexConfigured, claudeCodeUseOpenRouter, codexUseOpenRouter };

  const scheduleTz = agent.userTimezone || agent.serverTimezone || "UTC";

  // Split jobs into user-defined and system-defined, with inactive jobs sorted to the bottom
  const statusOrder: Record<string, number> = { active: 0, paused: 1, completed: 2 };
  const sortByStatus = (a: CronJob, b: CronJob) => (statusOrder[a.status] ?? 0) - (statusOrder[b.status] ?? 0);
  const userJobs = jobs.filter((j) => !j.isDefault).sort(sortByStatus);
  const systemJobs = jobs.filter((j) => j.isDefault).sort(sortByStatus);

  const renderJobCard = (job: CronJob) => {
    // If this job is being edited, show the edit form
    if (editingJobId === job.id) {
      return (
        <form
          key={job.id}
          onSubmit={handleEdit}
          style={{
            background: "var(--surface)",
            border: "1px solid var(--accent)",
            borderRadius: "var(--radius)",
            padding: 20,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <CronJobFormFields
            form={editForm}
            setForm={setEditForm}
            schedulePlaceholder="Schedule (cron expression)"
            configError={configError}
            picker={pickerContext}
          />
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button
              type="button"
              onClick={cancelEditing}
              style={{
                padding: "8px 14px",
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 500,
                background: "transparent",
                color: "var(--text-muted)",
                border: "1px solid var(--border)",
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!isCronJobFormComplete(editForm) || editSaving}
              style={{
                padding: "8px 14px",
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 500,
                background: "var(--accent)",
                color: "var(--text-on-accent)",
                cursor: editSaving ? "not-allowed" : "pointer",
              }}
            >
              {editSaving ? "Saving..." : "Save"}
            </button>
          </div>
        </form>
      );
    }

    // Display mode
    const sConf = statusConfig[job.status] || statusConfig.active;
    const tConf = typeConfig[job.type] || typeConfig.recurring;
    const StatusIcon = sConf.icon;
    const TypeIcon = tConf.icon;
    const canToggle = job.status !== "completed";
    const isDimmed = job.status === "paused" || job.status === "completed";
    // Widened to `string` on purpose — see the provider badge below.
    const actionProvider: string = job.action?.provider ?? "claude-code";

    return (
      <div
        key={job.id}
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius)",
          padding: isMobile ? "14px 16px" : "16px 20px",
          opacity: isDimmed ? 0.5 : 1,
          transition: "opacity 0.15s",
        }}
      >
        {/* Top row: name, status, type */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            marginBottom: 8,
            flexWrap: "wrap",
          }}
        >
          <h3 style={{ fontSize: 15, fontWeight: 600 }}>
            {job.name}
            {job.isDefault && (
              <span
                style={{
                  marginLeft: 8,
                  fontSize: 10,
                  fontWeight: 500,
                  color: "var(--text-muted)",
                  background: "var(--bg)",
                  padding: "2px 6px",
                  borderRadius: 4,
                  border: "1px solid var(--border)",
                  verticalAlign: "middle",
                }}
              >
                System
              </span>
            )}
          </h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 500,
                color: tConf.color,
                background: `color-mix(in srgb, ${tConf.color} 12%, transparent)`,
                padding: "3px 8px",
                borderRadius: 6,
              }}
            >
              <TypeIcon size={12} />
              {job.type}
            </span>
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 500,
                color: sConf.color,
                background: `color-mix(in srgb, ${sConf.color} 12%, transparent)`,
                padding: "3px 8px",
                borderRadius: 6,
              }}
            >
              <StatusIcon size={12} />
              {sConf.label}
            </span>
            {/* Provider/model/effort badge — only rendered when the cron job
                opts into a non-default provider or a non-default model.
                Default Claude Code crons (the majority today) skip the badge
                to keep the row uncluttered.

                Read through a widened `string`: crons stored on the removed
                OpenRouter harness still exist on disk, and a row that showed no
                badge for one would be claiming it runs on Claude Code. Such a
                cron now fails at fire time with a named error — showing what it
                is actually configured for is what makes that legible. Editing it
                re-targets it to Claude Code. */}
            {actionProvider !== "openrouter" && actionProvider !== "codex" && job.action?.model && (
              <span
                title={`Claude Code · ${job.action.model}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 11,
                  fontWeight: 500,
                  color: "var(--text)",
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  padding: "3px 8px",
                  borderRadius: 6,
                  maxWidth: 220,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                <span style={{ opacity: 0.7, fontFamily: "monospace" }}>{job.action.model}</span>
              </span>
            )}
            {actionProvider === "openrouter" && (
              <span
                title={`OpenRouter${job.action?.model ? ` · ${job.action.model}` : ""}${job.action.effort ? ` · ${job.action.effort}` : ""}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 11,
                  fontWeight: 500,
                  color: "var(--text)",
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  padding: "3px 8px",
                  borderRadius: 6,
                  maxWidth: 220,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                OR
                {job.action.model && <span style={{ opacity: 0.7, fontFamily: "monospace" }}>· {job.action.model}</span>}
                {job.action.effort && <span style={{ opacity: 0.7 }}>· {job.action.effort}</span>}
              </span>
            )}
            {job.action?.provider === "codex" && (
              <span
                title={`Codex${job.action.model ? ` · ${job.action.model}` : ""}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 11,
                  fontWeight: 500,
                  color: "var(--text)",
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  padding: "3px 8px",
                  borderRadius: 6,
                  maxWidth: 220,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                CX
                {job.action.model && <span style={{ opacity: 0.7, fontFamily: "monospace" }}>· {job.action.model}</span>}
              </span>
            )}
          </div>
        </div>

        {/* Schedule */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 13,
            color: "var(--text-muted)",
            marginBottom: 6,
          }}
        >
          <Clock size={13} />
          <span>{describeCron(job.schedule, scheduleTz)}</span>
          <span style={{ opacity: 0.5 }}>({job.schedule})</span>
        </div>

        {/* Skip if running indicator */}
        {job.skipIfRunning && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              fontSize: 12,
              color: "var(--text-muted)",
              marginBottom: 6,
            }}
          >
            <SkipForward size={12} />
            <span>Skip if previous run active</span>
          </div>
        )}

        {/* Quiet hours indicator */}
        <QuietHoursBadge quietHours={job.quietHours} />

        {/* Description */}
        <p style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.5, marginBottom: 10 }}>{job.description}</p>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 10,
            borderTop: "1px solid var(--border)",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", gap: 16, fontSize: 12, color: "var(--text-muted)" }}>
            {job.lastRun && <span>Last run: {formatShortAgo(job.lastRun)}</span>}
            {job.nextRun && <span style={{ color: "var(--text)" }}>Next run: {timeUntil(job.nextRun)}</span>}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => handleRunNow(job)}
              disabled={runningJobId === job.id}
              title="Run now"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "6px 12px",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 500,
                background: "transparent",
                color: "var(--accent-text)",
                border: "1px solid color-mix(in srgb, var(--accent) 30%, transparent)",
                transition: "background 0.15s",
                cursor: runningJobId === job.id ? "not-allowed" : "pointer",
                opacity: runningJobId === job.id ? 0.6 : 1,
              }}
              onMouseEnter={(e) => {
                if (runningJobId !== job.id) e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 10%, transparent)";
              }}
              onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
            >
              {runningJobId === job.id ? (
                runPhase === "sending" ? (
                  <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} />
                ) : (
                  <CheckCircle size={12} />
                )
              ) : (
                <Zap size={12} />
              )}
              {runningJobId === job.id ? (runPhase === "sending" ? "Starting..." : "Queued") : "Run Now"}
            </button>
            {canToggle && (
              <button
                onClick={() => toggleJob(job.id, job.status)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "6px 12px",
                  borderRadius: 6,
                  fontSize: 12,
                  fontWeight: 500,
                  background: "transparent",
                  color: job.status === "active" ? "var(--warning)" : "var(--success)",
                  border: `1px solid color-mix(in srgb, ${job.status === "active" ? "var(--warning)" : "var(--success)"} 30%, transparent)`,
                  transition: "background 0.15s",
                  cursor: "pointer",
                }}
                onMouseEnter={(e) =>
                  (e.currentTarget.style.background = `color-mix(in srgb, ${job.status === "active" ? "var(--warning)" : "var(--success)"} 10%, transparent)`)
                }
                onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
              >
                {job.status === "active" ? <Pause size={12} /> : <Play size={12} />}
                {job.status === "active" ? "Pause" : "Resume"}
              </button>
            )}
            <button
              aria-label={`Edit ${job.name}`}
              onClick={() => startEditing(job)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                padding: "6px 10px",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 500,
                background: "transparent",
                color: "var(--text-muted)",
                border: "1px solid var(--border)",
                cursor: "pointer",
                transition: "background 0.15s",
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "color-mix(in srgb, var(--text-muted) 10%, transparent)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
            >
              <Pencil size={12} />
            </button>
            {!job.isDefault && (
              <button onClick={() => setDeleteTarget(job)} style={deleteButtonStyle}>
                <Trash2 size={12} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div style={{ padding: isMobile ? "16px" : "24px 32px", maxWidth: 800, margin: "0 auto" }}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 20,
        }}
      >
        <div>
          <h1 style={{ fontSize: 20, fontWeight: 700 }}>Cron Jobs</h1>
          <p style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
            Scheduled tasks and timed events
            <span style={{ marginLeft: 6, opacity: 0.7 }}>({getBrowserTzAbbr()})</span>
          </p>
        </div>
        <button
          onClick={() => setShowForm(!showForm)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            background: showForm ? "transparent" : "var(--accent)",
            color: showForm ? "var(--text-muted)" : "var(--text-on-accent)",
            padding: "8px 14px",
            borderRadius: 8,
            fontSize: 14,
            fontWeight: 500,
            border: showForm ? "1px solid var(--border)" : "none",
            transition: "background 0.15s",
          }}
        >
          {showForm ? <X size={16} /> : <Plus size={16} />}
          {!isMobile && (showForm ? "Cancel" : "New Job")}
        </button>
      </div>

      {/* Create form */}
      {showForm && (
        <form
          onSubmit={handleCreate}
          style={{
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius)",
            padding: 20,
            marginBottom: 20,
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <CronJobFormFields
            form={createForm}
            setForm={setCreateForm}
            schedulePlaceholder="Schedule (e.g. Every weekday at 9:00 AM)"
            configError={configError}
            picker={pickerContext}
          />
          <button
            type="submit"
            disabled={!isCronJobFormComplete(createForm) || formSaving}
            style={{
              background: "var(--accent)",
              color: "var(--text-on-accent)",
              padding: "10px 18px",
              borderRadius: 8,
              fontSize: 14,
              fontWeight: 500,
              alignSelf: "flex-end",
            }}
          >
            {formSaving ? "Creating..." : "Create Job"}
          </button>
        </form>
      )}

      {/* Job list */}
      {loading ? (
        <div style={{ textAlign: "center", padding: "48px 20px", color: "var(--text-muted)", fontSize: 14 }}>Loading cron jobs...</div>
      ) : jobs.length === 0 ? (
        <div style={{ textAlign: "center", padding: "48px 20px", color: "var(--text-muted)", fontSize: 14 }}>
          No cron jobs yet. Create one to schedule automated tasks.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {/* User-defined jobs */}
          {userJobs.map(renderJobCard)}

          {/* System-defined jobs */}
          {systemJobs.length > 0 && (
            <>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  marginTop: userJobs.length > 0 ? 12 : 0,
                  marginBottom: 2,
                  paddingLeft: 2,
                }}
              >
                System
              </div>
              {systemJobs.map(renderJobCard)}
            </>
          )}
        </div>
      )}
      {/* Delete confirmation modal */}
      <ConfirmModal
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        title="Delete Cron Job"
        message={`Are you sure you want to delete "${deleteTarget?.name}"? This action cannot be undone.`}
        confirmText="Delete"
        confirmStyle="danger"
      />
    </div>
  );
}
