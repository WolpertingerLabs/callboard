import { useState, useEffect, useCallback, useRef } from "react";
import { usePolling } from "../hooks/usePolling";
import { useNavigate } from "react-router-dom";
import {
  CheckCircle2,
  XCircle,
  Circle,
  CircleDot,
  Loader2,
  Clock,
  MessageSquare,
  Ban,
  Pause,
  Play,
  RotateCcw,
  Trophy,
  ChevronDown,
  ChevronRight,
  Workflow,
} from "lucide-react";
import { getJobRun, respondJobApproval, cancelJobRun, pauseJobRun, resumeJobRun, retryJobStep } from "../api";
import type { JobRun, JobRunStatus, JobStep } from "../api";

const TERMINAL_STATUSES: JobRunStatus[] = ["succeeded", "failed", "cancelled"];

export const JOB_RUN_STATUS_META: Record<JobRunStatus, { label: string; color: string }> = {
  running: { label: "Running", color: "var(--accent-text)" },
  waiting_approval: { label: "Waiting for approval", color: "var(--warning)" },
  waiting_event: { label: "Waiting for event", color: "var(--badge-info)" },
  waiting_child: { label: "Running sub-job", color: "var(--accent-text)" },
  sleeping: { label: "Sleeping", color: "var(--badge-info)" },
  paused: { label: "Paused", color: "var(--text-muted)" },
  succeeded: { label: "Succeeded", color: "var(--success)" },
  failed: { label: "Failed", color: "var(--danger)" },
  cancelled: { label: "Cancelled", color: "var(--text-muted)" },
};

interface JobRunPanelProps {
  runId: string;
  /** Compact mode for embedding (settings runs table expansion). */
  compact?: boolean;
  /** Nesting level when rendered as a child run inside a parent's "job" step. */
  nested?: boolean;
}

/**
 * Live view of a job run: status, step progress, approval actions, history.
 * Polls the run every 4s while it is in a non-terminal status.
 */
export default function JobRunPanel({ runId, compact, nested }: JobRunPanelProps) {
  const navigate = useNavigate();
  const [run, setRun] = useState<JobRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const [comment, setComment] = useState("");
  const [expandedChildren, setExpandedChildren] = useState<Record<string, boolean>>({});

  const refresh = useCallback(() => {
    return getJobRun(runId)
      .then((r) => {
        setRun(r);
        setError(null);
      })
      .catch((err) => setError(err.message));
  }, [runId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Keyed on the derived boolean, not `run`, so each fetch doesn't tear down
  // and rebuild the timer.
  usePolling(refresh, 4000, { enabled: !!run && !TERMINAL_STATUSES.includes(run.status) });

  // A run shown waiting at a gate without that gate's token (it arrived from
  // an action that re-opened the gate, or the run changed state under us) is
  // fetched again at once, so the first Approve click carries a live token
  // instead of waiting for the next poll. Once per gate instance, so a
  // response that can never carry a token cannot loop.
  const fetchedForGate = useRef<string | null>(null);
  const waitingWithoutToken = run?.status === "waiting_approval" && !run.approvalToken;
  const gateKey = `${run?.runId}:${run?.activeStep?.approvalGate?.gateId ?? ""}`;
  useEffect(() => {
    if (!waitingWithoutToken || fetchedForGate.current === gateKey) return;
    fetchedForGate.current = gateKey;
    refresh();
  }, [waitingWithoutToken, gateKey, refresh]);

  const act = async (fn: () => Promise<JobRun>) => {
    setActing(true);
    setError(null);
    try {
      setRun(await fn());
    } catch (err: any) {
      setError(err.message);
    } finally {
      setActing(false);
    }
  };

  // A gate decision that fails (most often: the gate changed or the token
  // expired) re-fetches the run, so the panel shows what is pending now and
  // the next click carries a fresh token.
  const decide = async (decision: "approve" | "reject") => {
    if (!run) return;
    setActing(true);
    setError(null);
    try {
      setRun(await respondJobApproval(run.runId, decision, run.approvalToken, comment || undefined));
    } catch (err: any) {
      await refresh();
      setError(err.message);
    } finally {
      setActing(false);
    }
  };

  if (!run) {
    return <div style={{ padding: 16, color: "var(--text-muted)", fontSize: 13 }}>{error || "Loading job run…"}</div>;
  }

  const statusMeta = JOB_RUN_STATUS_META[run.status];
  const approvalMessage = run.status === "waiting_approval" ? run.activeStep?.pendingResult?.summary : undefined;

  // Latest history entry per step, for status icons and detail lines.
  const latestByStep = new Map<string, JobRun["history"][number]>();
  for (const entry of run.history) latestByStep.set(entry.stepId, entry);

  const branchIcon = (status: string) => {
    if (status === "running" || status === "starting")
      return <Loader2 size={13} style={{ color: "var(--accent-text)", animation: "spin 1.5s linear infinite" }} />;
    if (status === "completed") return <CheckCircle2 size={13} style={{ color: "var(--success)" }} />;
    if (status === "cancelled") return <Ban size={13} style={{ color: "var(--text-muted)" }} />;
    return <XCircle size={13} style={{ color: "var(--danger)" }} />;
  };

  const parallelProgress = (stepId: string) => {
    const active = run.activeStep?.stepId === stepId ? run.activeStep.parallel : undefined;
    if (active) {
      const branches = Object.values(active.branches);
      const terminal = branches.filter((b) => ["completed", "failed", "cancelled"].includes(b.status)).length;
      if (active.mode === "race" && active.winnerBranchId) return `race · winner: ${active.winnerBranchId}`;
      return `${active.mode}${active.mode === "all" ? ` · ${terminal}/${branches.length} complete` : ""}`;
    }
    const parent = [...run.history].reverse().find((h) => h.stepId === stepId && h.stepType === "parallel");
    if (parent?.outputs?._winner) return `race · winner: ${String(parent.outputs._winner)}`;
    return parent ? parent.result : undefined;
  };

  const branchRows = (step: JobStep) => {
    if (step.type !== "parallel") return null;
    const active = run.activeStep?.stepId === step.id ? run.activeStep.parallel : undefined;
    const rows = step.branches.map((branch) => {
      const history = [...run.history].reverse().find((h) => h.stepId === step.id && h.branchId === branch.id);
      const activeBranch = active?.branches[branch.id];
      const status = activeBranch?.status ?? history?.result ?? "pending";
      const chatId = activeBranch?.chatId ?? history?.chatId;
      const isWinner =
        active?.winnerBranchId === branch.id ||
        [...run.history].reverse().some((h) => h.stepId === step.id && h.stepType === "parallel" && h.outputs?._winner === branch.id);
      return { id: branch.id, status, chatId, isWinner, detail: activeBranch?.detail ?? history?.detail };
    });
    return (
      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
        {rows.map((row) => (
          <div key={row.id} style={{ display: "flex", alignItems: "center", gap: 7, paddingLeft: 12, fontSize: 12, color: "var(--text-muted)" }}>
            {branchIcon(row.status)}
            <span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{row.id}</span>
            <span>{row.status}</span>
            {row.isWinner && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "var(--warning)" }}>
                <Trophy size={12} /> winner
              </span>
            )}
            {row.chatId && (
              <button
                onClick={() => navigate(`/chat/${row.chatId}`)}
                title="Open branch chat"
                style={{
                  background: "none",
                  border: "none",
                  padding: 0,
                  cursor: "pointer",
                  color: "var(--accent-text)",
                  display: "inline-flex",
                  alignItems: "center",
                }}
              >
                <MessageSquare size={12} />
              </button>
            )}
            {row.detail && <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.detail}</span>}
          </div>
        ))}
      </div>
    );
  };

  /** Child run of a "job" step: the live one while waiting, else the latest recorded one. */
  const subJobChildRunId = (step: JobStep): string | undefined => {
    if (step.type !== "job") return undefined;
    if (run.activeStep?.stepId === step.id && run.activeStep.childRunId) return run.activeStep.childRunId;
    return [...run.history].reverse().find((h) => h.stepId === step.id && h.childRunId)?.childRunId;
  };

  const subJobRows = (step: JobStep) => {
    const childRunId = subJobChildRunId(step);
    if (!childRunId) return null;
    const expanded = !!expandedChildren[step.id];
    return (
      <div style={{ marginTop: 6 }}>
        <button
          onClick={() => setExpandedChildren((prev) => ({ ...prev, [step.id]: !expanded }))}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            background: "none",
            border: "none",
            padding: 0,
            cursor: "pointer",
            color: "var(--accent-text)",
            fontSize: 12,
          }}
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Workflow size={12} />
          <span style={{ fontFamily: "var(--font-mono)" }}>{childRunId}</span>
        </button>
        {expanded && (
          <div style={{ marginTop: 4, border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)" }}>
            <JobRunPanel runId={childRunId} compact nested />
          </div>
        )}
      </div>
    );
  };

  const stepIcon = (step: JobStep) => {
    const latest = latestByStep.get(step.id);
    const isCurrent = run.currentStepId === step.id && !TERMINAL_STATUSES.includes(run.status);
    if (isCurrent) {
      if (run.status === "running" || run.status === "waiting_child")
        return <Loader2 size={15} style={{ color: "var(--accent-text)", animation: "spin 1.5s linear infinite" }} />;
      if (run.status === "waiting_approval") return <Clock size={15} style={{ color: "var(--warning)" }} />;
      if (run.status === "sleeping" || run.status === "waiting_event") return <Clock size={15} style={{ color: "var(--badge-info)" }} />;
      return <CircleDot size={15} style={{ color: "var(--text-muted)" }} />;
    }
    if (run.status === "failed" && run.currentStepId === step.id) return <XCircle size={15} style={{ color: "var(--danger)" }} />;
    if (!latest) return <Circle size={15} style={{ color: "var(--text-muted)", opacity: 0.5 }} />;
    if (["error", "rejected", "timeout", "failed"].includes(latest.result) && run.currentStepId === step.id) {
      return <XCircle size={15} style={{ color: "var(--danger)" }} />;
    }
    return <CheckCircle2 size={15} style={{ color: "var(--success)" }} />;
  };

  return (
    <div style={{ padding: nested ? 10 : compact ? 12 : 16, fontSize: 13, color: "var(--text)" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
        <span style={{ fontSize: compact ? 14 : 16, fontWeight: 600 }}>{run.jobName}</span>
        <span
          style={{
            padding: "2px 10px",
            borderRadius: 999,
            fontSize: 12,
            fontWeight: 600,
            color: statusMeta.color,
            border: `1px solid ${statusMeta.color}`,
          }}
        >
          {statusMeta.label}
        </span>
        <span style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>{run.runId}</span>
        <span style={{ flex: 1 }} />
        {!TERMINAL_STATUSES.includes(run.status) && (
          <>
            {["sleeping", "waiting_event", "waiting_approval", "waiting_child"].includes(run.status) && (
              <button onClick={() => act(() => pauseJobRun(run.runId))} disabled={acting} style={actionButtonStyle}>
                <Pause size={13} /> Pause
              </button>
            )}
            {run.status === "paused" && (
              <button onClick={() => act(() => resumeJobRun(run.runId))} disabled={acting} style={actionButtonStyle}>
                <Play size={13} /> Resume
              </button>
            )}
            <button
              onClick={() => window.confirm("Cancel this job run? This cannot be undone.") && act(() => cancelJobRun(run.runId))}
              disabled={acting}
              style={{ ...actionButtonStyle, color: "var(--danger)", borderColor: "var(--danger)" }}
            >
              <Ban size={13} /> Cancel
            </button>
          </>
        )}
        {run.status === "failed" && (
          <button onClick={() => act(() => retryJobStep(run.runId))} disabled={acting} style={actionButtonStyle}>
            <RotateCcw size={13} /> Retry step
          </button>
        )}
      </div>

      {error && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 6,
            background: "var(--danger-bg)",
            border: "1px solid var(--danger-border)",
            color: "var(--danger)",
            marginBottom: 12,
          }}
        >
          {error}
        </div>
      )}

      {run.error && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 6,
            background: "var(--danger-bg)",
            border: "1px solid var(--danger-border)",
            color: "var(--danger)",
            marginBottom: 12,
          }}
        >
          {run.error}
        </div>
      )}

      {/* Approval prompt */}
      {run.status === "waiting_approval" && (
        <div style={{ padding: 12, borderRadius: 8, border: "1px solid var(--warning)", marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6, color: "var(--warning)" }}>Approval needed</div>
          {approvalMessage && <div style={{ whiteSpace: "pre-wrap", marginBottom: 10, maxHeight: 240, overflow: "auto" }}>{approvalMessage}</div>}
          <input
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Optional comment…"
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "6px 10px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--surface)",
              color: "var(--text)",
              fontSize: 13,
              marginBottom: 8,
            }}
          />
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => decide("approve")}
              disabled={acting}
              style={{ ...actionButtonStyle, background: "var(--success)", color: "var(--text-on-accent)", border: "none", fontWeight: 600 }}
            >
              Approve
            </button>
            <button
              onClick={() => decide("reject")}
              disabled={acting}
              style={{ ...actionButtonStyle, background: "var(--danger-solid)", color: "var(--text-on-danger)", border: "none", fontWeight: 600 }}
            >
              Reject
            </button>
          </div>
        </div>
      )}

      {/* Inputs */}
      {Object.keys(run.inputs).length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 4, color: "var(--text-muted)", fontSize: 12, textTransform: "uppercase", letterSpacing: 0.4 }}>
            Inputs
          </div>
          {Object.entries(run.inputs).map(([key, value]) => (
            <div key={key} style={{ display: "flex", gap: 8, marginBottom: 2 }}>
              <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)", flexShrink: 0 }}>{key}:</span>
              <span style={{ wordBreak: "break-word", whiteSpace: "pre-wrap", maxHeight: 60, overflow: "hidden", textOverflow: "ellipsis" }}>{value}</span>
            </div>
          ))}
        </div>
      )}

      {/* Run-level outputs (resolved when the run succeeds) */}
      {run.outputs && Object.keys(run.outputs).length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 4, color: "var(--text-muted)", fontSize: 12, textTransform: "uppercase", letterSpacing: 0.4 }}>
            Outputs
          </div>
          {Object.entries(run.outputs).map(([key, value]) => (
            <div key={key} style={{ display: "flex", gap: 8, marginBottom: 2 }}>
              <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)", flexShrink: 0 }}>{key}:</span>
              <span style={{ wordBreak: "break-word", whiteSpace: "pre-wrap", maxHeight: 60, overflow: "hidden", textOverflow: "ellipsis" }}>
                {typeof value === "string" ? value : JSON.stringify(value)}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Stepper */}
      <div style={{ fontWeight: 600, marginBottom: 6, color: "var(--text-muted)", fontSize: 12, textTransform: "uppercase", letterSpacing: 0.4 }}>Steps</div>
      <div style={{ display: "flex", flexDirection: "column", marginBottom: 14 }}>
        {run.definition.steps.map((step, i) => {
          const latest = latestByStep.get(step.id);
          const isCurrent = run.currentStepId === step.id && !["succeeded"].includes(run.status);
          const loopCount = run.loopCounts[step.id];
          const stepEntries = run.history.filter((h) => h.stepId === step.id && (step.type !== "parallel" || !h.branchId));
          return (
            <div key={step.id} style={{ display: "flex", gap: 10 }}>
              {/* Icon + connector */}
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 16, flexShrink: 0 }}>
                <div style={{ paddingTop: 3 }}>{stepIcon(step)}</div>
                {i < run.definition.steps.length - 1 && <div style={{ width: 1, flex: 1, background: "var(--border)", minHeight: 10 }} />}
              </div>
              <div style={{ paddingBottom: 14, minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontWeight: isCurrent ? 700 : 600 }}>{step.name || step.id}</span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)", border: "1px solid var(--border)", borderRadius: 4, padding: "0 5px" }}>
                    {step.type}
                  </span>
                  {step.type === "parallel" && parallelProgress(step.id) && (
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{parallelProgress(step.id)}</span>
                  )}
                  {isCurrent && run.activeStep && run.activeStep.attempt > 1 && (
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>attempt {run.activeStep.attempt}</span>
                  )}
                  {loopCount !== undefined && <span style={{ fontSize: 11, color: "var(--badge-trigger)" }}>loops: {loopCount}</span>}
                  {isCurrent && run.nextWakeAt && ["sleeping", "waiting_approval", "waiting_event", "waiting_child"].includes(run.status) && (
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>wakes {new Date(run.nextWakeAt).toLocaleString()}</span>
                  )}
                </div>
                {latest?.detail && (
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {latest.detail}
                  </div>
                )}
                {branchRows(step)}
                {subJobRows(step)}
                {stepEntries.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                    {stepEntries.map((entry, j) => (
                      <span key={j} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--text-muted)" }}>
                        <span>{entry.result}</span>
                        {entry.chatId && (
                          <button
                            onClick={() => navigate(`/chat/${entry.chatId}`)}
                            title="Open step chat"
                            style={{
                              background: "none",
                              border: "none",
                              padding: 0,
                              cursor: "pointer",
                              color: "var(--accent-text)",
                              display: "inline-flex",
                              alignItems: "center",
                            }}
                          >
                            <MessageSquare size={12} />
                          </button>
                        )}
                        {j < stepEntries.length - 1 && <span>·</span>}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
        Started {new Date(run.createdAt).toLocaleString()}
        {run.endedAt && <> · ended {new Date(run.endedAt).toLocaleString()}</>} · {run.sessionsSpawned} session{run.sessionsSpawned === 1 ? "" : "s"} spawned ·
        job version {run.definition.version}
      </div>
    </div>
  );
}

const actionButtonStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  padding: "5px 10px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "var(--text)",
  fontSize: 12,
  cursor: "pointer",
};
