import type { TriggerFilter } from "./agentFeatures.js";
import type { UiAgentProviderKind, EffortLevel } from "./providers.js";

// ── Jobs: deterministic multi-step agent workflows ──────────────────
//
// A JobDefinition is a reusable workflow template: an ordered series of
// steps where control flow is deterministic backend code (the job runner)
// and the work inside steps is done by spawned agent sessions.
// Spawning a job creates a JobRun — a persisted state machine.

export type JobStepType = "agent" | "approval" | "poll" | "wait_event" | "gate" | "notify" | "parallel" | "job";

export interface JobInputDef {
  key: string;
  label?: string;
  /** "text" renders as multiline in the UI; both are strings at runtime. */
  type?: "string" | "text";
  required?: boolean;
  default?: string;
}

interface JobStepBase {
  /** Unique within the job. Referenced by next/onPass/onFail/etc. */
  id: string;
  /** Display name (defaults to id). */
  name?: string;
  /**
   * Step id to enter after this step completes. Defaults to the following
   * step in the array; "end" finishes the run successfully.
   */
  next?: string;
}

/** Session-spawning fields shared by agent and poll steps. */
interface JobSessionFields {
  /** Working directory for the session. Falls back to defaults.folder. */
  folder?: string;
  provider?: UiAgentProviderKind;
  /**
   * Model for the step's provider — an Anthropic model alias ("opus", "sonnet",
   * "haiku", "opusplan") or full ID for "claude-code", a Codex slug for
   * "codex". A cross-harness model alias (e.g. "planner") also works with any
   * provider and resolves to that provider's configured target. Omit to use the
   * provider's configured default.
   */
  model?: string;
  /** Reasoning effort. Honored on the reasoning-capable harnesses. */
  effort?: EffortLevel;
  /**
   * API profile for the step's session — a profile name or id of its
   * provider's profiles (Settings → API), or "default". Omit to use, in order:
   * the job's `defaults.apiProfile` (when the step runs on the default
   * provider), the profile of the chat that spawned the run (same provider
   * only), then the provider's active profile. One that does not exist when
   * the step starts fails the step.
   */
  apiProfile?: string;
  /** Run the session as a configured agent (identity prompt + workspace). */
  agentAlias?: string;
  maxTurns?: number;
  /**
   * Require the step session to call complete_job_step before its stream
   * ends — sessions that end without reporting are re-prompted ("nudged")
   * to continue, up to a cap, before the runner's normal missing-output
   * retry/fail handling kicks in. Default: false.
   */
  requireExplicitCompletion?: boolean;
}

export interface AgentJobStep extends JobStepBase, JobSessionFields {
  type: "agent";
  /** Prompt template — supports {{inputs.*}}, {{steps.<id>.outputs.*}}, {{run.*}}. */
  prompt: string;
  /**
   * Output keys the session must report via complete_job_step. Missing keys
   * fail the step (after retries). Omit to accept unstructured completion.
   */
  outputs?: string[];
  retry?: { attempts: number; backoffSeconds?: number };
}

export interface ApprovalJobStep extends JobStepBase {
  type: "approval";
  /** Message template shown to the user when asking for signoff. */
  message: string;
  /** Spawn a notifier session to reach the user off-platform (default: true). */
  notify?: boolean;
  timeoutHours?: number;
  /** Step id or "fail" (default) when the user rejects. */
  onReject?: string;
  /** Step id or "fail" (default) when timeoutHours elapses. */
  onTimeout?: string;
}

export interface PollJobStep extends JobStepBase, JobSessionFields {
  type: "poll";
  /**
   * Checker prompt template. The checker session must call complete_job_step
   * with verdict "done" (advance) or "not_yet" (sleep and re-check).
   */
  prompt: string;
  intervalMinutes: number;
  maxAttempts: number;
  /** Output keys harvested from the final ("done") check. */
  outputs?: string[];
  /** Step id or "fail" (default) when maxAttempts is exhausted. */
  onTimeout?: string;
}

export interface WaitEventJobStep extends JobStepBase {
  type: "wait_event";
  /** Same filter shape as agent triggers (source/eventType/conditions). */
  filter: TriggerFilter;
  timeoutMinutes?: number;
  /** Step id or "fail" (default) when timeoutMinutes elapses. */
  onTimeout?: string;
}

export type JobGateOp = "eq" | "neq" | "contains" | "exists" | "not_exists" | "gt" | "lt";

export interface JobGateCondition {
  /** Dot path into the run context, e.g. "steps.review.outputs.verdict". */
  ref: string;
  op: JobGateOp;
  value?: string;
}

export interface GateJobStep extends JobStepBase {
  type: "gate";
  /** Provide all (AND) and/or any (OR); both present = AND of the two groups. */
  condition: { all?: JobGateCondition[]; any?: JobGateCondition[] };
  /** Step id or "end" when the condition holds (default: next). */
  onPass?: string;
  /** Step id or "fail" when the condition does not hold. */
  onFail: string;
  /** Required when onPass/onFail jumps backwards — bounds the loop. */
  maxLoops?: number;
}

export interface NotifyJobStep extends JobStepBase {
  type: "notify";
  /** Message template delivered to the user via a notifier session. */
  message: string;
  channel?: "discord" | "telegram" | "email";
}

export interface ParallelAgentBranch extends Omit<AgentJobStep, "next" | "retry"> {
  type: "agent";
}

export interface ParallelJobStep extends JobStepBase {
  type: "parallel";
  mode: "race" | "all";
  branches: ParallelAgentBranch[];
  /** Step id or "fail" (default) when the parallel step cannot succeed. */
  onFailure?: string;
}

export interface SubJobStep extends JobStepBase {
  type: "job";
  /** Id of the job to run as a child. The child's definition is frozen when this step starts (not when the parent spawns). */
  jobId: string;
  /** Input values for the child run — values support {{...}} templating like prompts. */
  inputs?: Record<string, string>;
  /**
   * Output keys harvested from the child run's declared run-level outputs.
   * Missing keys fail the step. Omit to accept whatever the child produces.
   */
  outputs?: string[];
  timeoutHours?: number;
  /** Step id or "fail" (default) when timeoutHours elapses — the child run is cancelled. */
  onTimeout?: string;
  /** Step id or "fail" (default) when the child run fails or is cancelled. */
  onFailure?: string;
  /** Required when onFailure/onTimeout jumps backwards (or to this step) — bounds the retry loop. */
  maxLoops?: number;
}

export type JobStep = AgentJobStep | ApprovalJobStep | PollJobStep | WaitEventJobStep | GateJobStep | NotifyJobStep | ParallelJobStep | SubJobStep;

export interface JobDefinition {
  /** Slug, unique across jobs (e.g. "bake-devin-pr"). */
  id: string;
  name: string;
  description?: string;
  /** Bumped on every update. In-flight runs keep their frozen copy. */
  version: number;
  inputs?: JobInputDef[];
  defaults?: {
    folder?: string;
    provider?: UiAgentProviderKind;
    /**
     * Model for steps running on the default harness (`provider`, claude-code
     * when unset). A step that names another provider does not inherit it — a
     * model id is harness-specific — unless it is a cross-harness alias, which
     * resolves per provider. An OpenRouter `vendor/slug` never reaches a native
     * Claude Code or Codex step.
     */
    model?: string;
    /**
     * API profile for steps on the default harness (`provider`, claude-code
     * when unset). Like `model`, a step on another harness does not inherit
     * it: profiles belong to one provider.
     */
    apiProfile?: string;
    agentAlias?: string;
    /**
     * Space the run's chats are filed into when the run has no root chat to
     * inherit one from. A run attached to a card always follows that card's
     * space — a tree never spans two.
     */
    spaceId?: string;
  };
  limits?: {
    /** Max sessions a single run may spawn (default 50). */
    maxTotalSessions?: number;
    /** Max wall-clock hours for a run (default 168). */
    maxDurationHours?: number;
  };
  steps: JobStep[];
  /**
   * Run-level outputs, resolved from the run context when a run succeeds
   * (e.g. { "pr_url": "{{steps.create_pr.outputs.pr_url}}" }). A value that
   * is exactly one {{ref}} keeps the referenced value's native type. This is
   * what a parent run's "job" step harvests.
   */
  outputs?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  createdBy?: { kind: "chat" | "agent" | "ui" | "api"; ref?: string };
  /**
   * Whose identity this job's sessions may run with, when it is not the
   * operator's. Set by the job tools when an agent (or a chat pinned to an
   * agent's drawlatch caller) creates or updates the job; absent for jobs the
   * operator wrote. Never accepted from a create/update/import payload.
   * See {@link JobPrincipal}.
   */
  principal?: JobPrincipal;
  /**
   * `true` when the definition was last written by a logged-in operator in
   * the browser (a cookie session on the jobs routes); `false` after any write
   * through the tools or a bearer API key; absent on definitions written
   * before the field existed. Unless it is true, an approval step's timeout
   * fails the run instead of following `onTimeout`, so a job written by an
   * agent cannot turn a human gate into a timer. Never accepted from a
   * create/update/import payload.
   */
  gateRoutesByOperator?: boolean;
}

/**
 * The restricted identity a job was authored under.
 *
 * - `agentAlias`: written by that agent. Steps may run as that agent or with
 *   no agent; a no-agent step gets no drawlatch caller at all (never the
 *   default one).
 * - `proxyCaller` only: written by a non-agent chat pinned to that caller (a
 *   child of an agent). No step may name an agent; no-agent steps run as that
 *   caller (`""`: none).
 *
 * A sub-job run inherits its parent run's principal.
 */
export interface JobPrincipal {
  agentAlias?: string;
  proxyCaller?: string;
}

/**
 * The create/update payload for a job definition — a JobDefinition with the
 * server-managed fields (version, createdAt, updatedAt, createdBy) stripped.
 * This is the shape carried inside a JobExportEnvelope and accepted by import.
 */
export interface JobDefinitionPayload {
  /** Omit to derive the slug from `name`. */
  id?: string;
  name: string;
  description?: string;
  inputs?: JobInputDef[];
  defaults?: JobDefinition["defaults"];
  limits?: JobDefinition["limits"];
  steps: JobStep[];
  outputs?: JobDefinition["outputs"];
}

/** Self-describing envelope for exporting/importing a single job definition. */
export interface JobExportEnvelope {
  callboardJobExport: 1;
  exportedAt: string;
  job: JobDefinitionPayload;
  /**
   * The names, where it was exported, of the API profiles the job references
   * (it stores ids, which mean nothing on another install). Informational: an
   * import whose profile id doesn't exist names the profile it wanted.
   */
  apiProfileNames?: Record<string, string>;
}

export type JobRunStatus = "running" | "waiting_approval" | "waiting_event" | "waiting_child" | "sleeping" | "paused" | "succeeded" | "failed" | "cancelled";

/** Structured result reported by a step session via complete_job_step. */
export interface JobStepResult {
  outputs?: Record<string, unknown>;
  verdict?: string;
  summary?: string;
}

export interface JobRunHistoryEntry {
  stepId: string;
  stepType: JobStepType;
  /** 1-based attempt number (retries / poll checks). */
  attempt: number;
  startedAt: string;
  endedAt: string;
  chatId?: string;
  /** Branch id when this entry records one branch of a parallel step. */
  branchId?: string;
  /** Child run id when this entry records a "job" step. */
  childRunId?: string;
  result:
    | "completed"
    | "completed_unstructured"
    | "approved"
    | "rejected"
    | "passed"
    | "failed"
    | "timeout"
    | "done"
    | "not_yet"
    | "event_received"
    | "notified"
    | "cancelled"
    | "error";
  outputs?: Record<string, unknown>;
  detail?: string;
}

export interface JobRunActiveBranch {
  branchId: string;
  status: "starting" | "running" | "completed" | "failed" | "cancelled";
  attempt: number;
  startedAt: string;
  endedAt?: string;
  chatId?: string;
  /** Execution key of this branch's spawn, written before the session starts. */
  executionKey?: string;
  pendingResult?: JobStepResult;
  outputs?: Record<string, unknown>;
  detail?: string;
}

export interface JobRunActiveStep {
  stepId: string;
  attempt: number;
  chatId?: string;
  /**
   * Deterministic identity of this step attempt's spawn (`runId:stepId:n`),
   * written to disk *before* the session/child run is spawned. Restart
   * recovery looks the spawn up by this key instead of guessing. Absent on
   * runs persisted before execution keys existed.
   */
  executionKey?: string;
  /** Child run spawned by a "job" step — the run this step is waiting on. */
  childRunId?: string;
  startedAt: string;
  /** Written by the complete_job_step tool, harvested when the session ends. */
  pendingResult?: JobStepResult;
  /**
   * The open instance of an approval gate. A fresh `gateId` is minted every
   * time the run enters an approval step, and cleared when it is decided, so
   * an approval token bound to it is single-use. Not secret.
   */
  approvalGate?: { gateId: string; openedAt: string };
  parallel?: {
    mode: "race" | "all";
    branches: Record<string, JobRunActiveBranch>;
    winnerBranchId?: string;
  };
}

export interface JobRun {
  runId: string;
  jobId: string;
  jobName: string;
  /** Human-readable title for this run, set by a step agent via set_job_run_title. */
  title?: string;
  /** Frozen copy of the definition at spawn time. */
  definition: JobDefinition;
  inputs: Record<string, string>;
  status: JobRunStatus;
  currentStepId: string | null;
  activeStep?: JobRunActiveStep;
  /** ISO timestamp of the next timer wake (poll interval, retry, timeout). */
  nextWakeAt?: string;
  /** Loop-back counter per gate step id. */
  loopCounts: Record<string, number>;
  /**
   * Monotonic per-step spawn counter, minted into execution keys. Bumped on
   * every attempt at a step (first entry, retry, loop re-entry) so two
   * attempts at the same step never share an identity.
   */
  executionCounts?: Record<string, number>;
  sessionsSpawned: number;
  history: JobRunHistoryEntry[];
  /** Declared run-level outputs, resolved when the run succeeds. */
  outputs?: Record<string, unknown>;
  /** Set when this run was spawned by a parent run's "job" step. */
  parentRunId?: string;
  /** The parent's "job" step id that spawned this run. */
  parentStepId?: string;
  /**
   * Execution key of the spawn that created this run — the parent step
   * attempt's identity. Set for runs spawned by a "job" step; absent for
   * top-level runs and for runs created before execution keys existed.
   */
  executionKey?: string;
  /** Sub-job nesting depth (0 for top-level runs). Bounded by MAX_JOB_DEPTH. */
  depth?: number;
  /**
   * Root chat id of the lineage tree this run belongs to — stamped at spawn
   * from the spawning chat's lineage root, and inherited by child runs
   * through run-tree parent links. The board rollup projects the run onto
   * that root's card. Absent for runs spawned outside any chat (e.g. from
   * the jobs page).
   */
  rootChatId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  /**
   * The API profile of the chat that spawned this run, recorded at spawn.
   * Steps on that same provider that name no profile run on it, so a run
   * started from a chat on a "HIPAA" profile stays there. Inherited by child
   * runs. Absent for runs spawned outside a chat.
   */
  spawnApiProfile?: {
    provider: string;
    apiProfileId: string;
    /** The contained profile the spawning chat's content came from (its `contentOrigin`), which binds the run's steps too. */
    contentOrigin?: { provider: "claude-code" | "codex" | "pi"; id: string };
  };
  /** Status the run was in when paused, restored on resume. */
  pausedFrom?: JobRunStatus;
  /** When the run was paused — used to extend nextWakeAt by the paused duration on resume. */
  pausedAt?: string;
  /**
   * Only on `GET /api/jobs/runs/:runId` responses to a logged-in browser
   * session, for a run waiting at an approval step: the token that session
   * must send back to approve or reject this gate instance. Never stored on
   * the run, pushed over SSE or returned by any tool.
   */
  approvalToken?: string;
}

/** Compact row for run listings. */
export interface JobRunListItem {
  runId: string;
  jobId: string;
  jobName: string;
  /** Human-readable title for this run, set by a step agent via set_job_run_title. */
  title?: string;
  status: JobRunStatus;
  currentStepId: string | null;
  /** Display name of the current step (falls back to its id). */
  currentStepName?: string;
  currentStepType?: JobStepType;
  /** 1-based position of the current step within the run's frozen definition. */
  currentStepIndex?: number;
  stepCount: number;
  completedStepEntries: number;
  sessionsSpawned: number;
  /** Chat backing the active step session, falling back to the most recent step chat. */
  latestChatId?: string;
  activeParallel?: { mode: "race" | "all"; completed: number; total: number; winnerBranchId?: string };
  /** Set when this run is a sub-job spawned by a parent run's "job" step. */
  parentRunId?: string;
  /** Child run the active "job" step is waiting on. */
  activeChildRunId?: string;
  /**
   * Root chat id of the lineage tree this run belongs to — the card the
   * board projects this run onto. See JobRun.rootChatId.
   */
  rootChatId?: string;
  nextWakeAt?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}
