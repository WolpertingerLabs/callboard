import { resolveJobSessionFolder } from "./job-session-folder.js";
import { runLandingSpace } from "./job-space-scope.js";
import { protectedFolderRefusal } from "./protected-paths.js";
import { resolveJobSessionModel } from "./job-session-model.js";
import { effectiveProvenance, resolveEffectiveSettings } from "./effective-settings.js";
import { assertHandoffAllowed, contentOriginFor, resolveJobSessionApiProfile } from "./api-profile-choice.js";
/**
 * Job runner — the deterministic state machine behind job runs.
 *
 * Control flow lives here, not in any agent's context window: the runner
 * walks a run's frozen step list, spawns agent sessions for the steps that
 * need judgment, persists every transition to the run file, and resumes
 * cleanly after a backend restart (re-arming timers, re-registering event
 * listeners, and harvesting step sessions that finished while it was down).
 *
 * Step session lifecycle:
 *   enterStep() → spawnStepSession() → session runs (and may call the
 *   complete_job_step tool, which persists a pendingResult onto the run) →
 *   sessionRegistry emits session_stopped → handleStepSessionEnd() harvests
 *   the result and advances the machine.
 *
 * Dependencies on claude.ts (sendMessage, stopSession, getActiveSession) are
 * injected via setJobRunnerDeps() — the same lazy pattern the other
 * services use to break the circular import.
 */
import { parseChatMetadata } from "../utils/chat-metadata.js";
import type { EventEmitter } from "events";
import { existsSync } from "fs";
import { randomUUID } from "node:crypto";
import type {
  AgentJobStep,
  ApprovalJobStep,
  JobPrincipal,
  JobRun,
  JobRunHistoryEntry,
  JobStep,
  NotifyJobStep,
  ParallelAgentBranch,
  ParallelJobStep,
  PollJobStep,
  SubJobStep,
} from "shared";
import { sessionRegistry, type SessionEvent } from "./session-registry.js";
import {
  getJob,
  getRun,
  latestRunChatId,
  saveRun,
  createRun,
  executionKey,
  findRunByExecutionKey,
  findChildRun,
  listResumableRuns,
  validateJobDefinition,
  principalViolations,
  definitionHasOperatorGateRoutes,
  JobValidationError,
  JobNotFoundError,
  JobConflictError,
  JOB_TARGET_END,
  JOB_TARGET_FAIL,
  TERMINAL_JOB_RUN_STATUSES,
  DEFAULT_MAX_TOTAL_SESSIONS,
  DEFAULT_MAX_DURATION_HOURS,
  MAX_JOB_DEPTH,
  type RunParentLink,
} from "./job-store.js";
import { buildRunContext, interpolate, evaluateGate, resolveRunOutputs } from "./job-template.js";
import { clearListCaches } from "./list-caches.js";
import { announcedApprovalChat, clearApprovalParked, isApprovalAnnounced, markApprovalParked } from "./job-approval-signal.js";
import { agentOwner, registerEphemeralEventListener, unregisterEphemeralEventListener } from "./trigger-dispatcher.js";
import { validateTriggerFilter } from "./automation-schema.js";
import { getAgent, getAgentWorkspacePath } from "./agent-file-service.js";
import { compileSystemPrompt } from "./claude-compiler.js";
import { readChatSessionMessages, findChat, findChatIdByJobExecutionKey } from "../utils/chat-lookup.js";
import { createLogger } from "../utils/logger.js";
import type { SendMessageOptions } from "./claude.js";
import { awaitChatCreated, ChatCreatedTimeoutError, toPromptIterable, unattendedPermissions } from "./session-spawn.js";
import { waitForOrphanKill } from "./interrupted-runs-state.js";

const log = createLogger("job-runner");

// ── Injected dependencies (claude.ts registers these on module load) ──

export interface JobContext {
  runId: string;
  stepId: string;
  branchId?: string;
  /** Identity of the spawn this session belongs to — stamped into chat metadata. */
  executionKey?: string;
  /** Advisory sessions (approval notifiers) never advance the run. */
  advisory?: boolean;
  /**
   * Root chat id of the lineage tree this run belongs to — stamped into
   * step-chat metadata.rootChatId so step chats fold under the root's card
   * (and its sidebar tree row) without a parent pointer.
   */
  rootChatId?: string;
}

// The real options type, imported type-only: a value import would close the
// cycle this indirection exists to break (the emitted JS has no import).
type MessageSender = (opts: SendMessageOptions) => Promise<EventEmitter>;

interface JobRunnerDeps {
  sendMessage: MessageSender;
  stopSession: (chatId: string) => boolean;
  getActiveSession: (chatId: string) => unknown | undefined;
}

let _deps: JobRunnerDeps | null = null;

export function setJobRunnerDeps(deps: JobRunnerDeps): void {
  _deps = deps;
}

function deps(): JobRunnerDeps {
  if (!_deps) throw new Error("Job runner dependencies not registered — claude.ts must load first");
  return _deps;
}

// ── In-memory tracking (rebuilt from run files on boot) ─────────────

/** chatId → which run/step that session belongs to. */
const chatToStep = new Map<string, JobContext>();
/**
 * chatId → the `error` its session ended on, captured off the run's emitter
 * (claude.ts emits it just before the registry's session_stopped). Read and
 * dropped by handleStepSessionEnd: a step whose session errored without
 * reporting a result fails with this message, instead of being harvested as a
 * successful unstructured completion with an empty `_final`.
 *
 * In memory only, so this covers the live path alone. A session that errors
 * while the daemon is down (or across a restart) is harvested by the
 * restart/adoption paths with no error to read, and is still treated as an
 * unstructured completion. That is the behaviour from before this map existed.
 */
const sessionErrors = new Map<string, string>();
/** runId → pending wake timer (poll interval, retry backoff, timeouts). */
const timers = new Map<string, NodeJS.Timeout>();
/** Per-run queues serialize concurrent branch/session completions without dropping events. */
const runQueues = new Map<string, Promise<void>>();

let _initialized = false;

// ── Init / resume ───────────────────────────────────────────────────

export function initJobRunner(): void {
  if (_initialized) return;
  _initialized = true;

  sessionRegistry.on("change", (event: SessionEvent) => {
    if (event.event !== "session_stopped") return;
    const ctx = chatToStep.get(event.chatId);
    // A session nobody will harvest (cancelled run, superseded attempt,
    // advisory notifier) must not leave its captured error behind.
    if (!ctx || ctx.advisory) sessionErrors.delete(event.chatId);
    if (!ctx) return;
    chatToStep.delete(event.chatId);
    if (ctx.advisory) return;
    void enqueueRun(ctx.runId, () => handleStepSessionEnd(ctx.runId, ctx.stepId, event.chatId, ctx.branchId)).catch((err) => {
      log.error(`Step session end handling failed for run ${ctx.runId}: ${err.message}`);
    });
  });

  const resumable = listResumableRuns();
  if (resumable.length > 0) log.info(`Resuming ${resumable.length} job run(s) after restart`);
  for (const run of resumable) {
    try {
      resumeRunAfterRestart(run);
    } catch (err: any) {
      log.error(`Failed to resume run ${run.runId}: ${err.message}`);
      failRun(run, `Failed to resume after restart: ${err.message}`);
    }
  }

  log.info("Job runner initialized");
}

export function shutdownJobRunner(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}

function resumeRunAfterRestart(run: JobRun): void {
  switch (run.status) {
    case "running": {
      // The step session (a child process) did not survive the restart.
      // Harvest whatever it managed to report; the fallback path inside
      // handleStepSessionEnd reads the transcript for unstructured output.
      const parallelBranches = run.activeStep?.parallel?.branches;
      if (parallelBranches) {
        const parallelStepId = run.activeStep!.stepId;
        let unrecoverable = false;
        for (const branch of Object.values(parallelBranches)) {
          if (branch.status !== "running" && branch.status !== "starting") continue;
          // No chatId: the crash landed between this branch's intent write and
          // its session. Its key says whether a session was ever created —
          // adopt it if so, otherwise spawn the branch that never started.
          if (!branch.chatId) {
            if (!isKeyedRun(run) || !branch.executionKey) {
              unrecoverable = true; // pre-execution-key branch, no key to look up
              continue;
            }
            const recovered = findChatIdByJobExecutionKey(branch.executionKey);
            if (!recovered) {
              // The key never produced a session — this branch is simply
              // unstarted, so start it now rather than failing the step.
              //
              // It re-spawns under the SAME key rather than minting a fresh
              // ordinal: branch keys are derived from the step's ordinal via
              // branchExecutionKey, so re-keying one branch would desynchronise
              // it from its siblings. The invariant is "a key names at most one
              // materialised session", and we have just proved none exists —
              // see plans/idempotent-execution-ids.md.
              const branchDef = (findStep(run, parallelStepId) as ParallelJobStep | undefined)?.branches.find((b) => b.id === branch.branchId);
              if (!branchDef) {
                // Dropping this silently would leave the branch "starting"
                // forever: parallel steps arm no wake timer and have no
                // timeout, so nothing would ever resolve the step again.
                const detail = `branch "${branch.branchId}" is no longer defined in parallel step "${parallelStepId}" — cannot restart it`;
                log.error(`Run ${run.runId}: ${detail}`);
                branch.status = "failed";
                branch.endedAt = new Date().toISOString();
                branch.detail = detail;
                appendHistory(run, {
                  stepId: parallelStepId,
                  branchId: branch.branchId,
                  stepType: "agent",
                  attempt: branch.attempt,
                  startedAt: branch.startedAt,
                  endedAt: branch.endedAt,
                  result: "error",
                  detail,
                });
                continue;
              }
              log.info(`Run ${run.runId}: parallel branch ${branch.branchId} never spawned (${branch.executionKey}) — starting it`);
              void spawnParallelBranch(run.runId, parallelStepId, branchDef);
              continue;
            }
            log.info(`Run ${run.runId}: adopting parallel branch ${branch.branchId} session ${recovered} by execution key ${branch.executionKey}`);
            branch.chatId = recovered;
            branch.status = "running";
            saveRun(run);
          }
          log.info(`Run ${run.runId}: harvesting parallel branch ${branch.branchId} session ${branch.chatId} that ended during downtime`);
          // Not before the previous daemon's CLI for it is stopped (interrupted-runs.ts):
          // it may still be writing the transcript this reads.
          const branchChatId = branch.chatId!;
          void enqueueRun(run.runId, () =>
            waitForOrphanKill(branchChatId).then(() => handleStepSessionEnd(run.runId, parallelStepId, branchChatId, branch.branchId)),
          ).catch((err) => {
            log.error(`Restart harvest failed for run ${run.runId}: ${err.message}`);
          });
        }
        if (unrecoverable) {
          failRun(run, `Parallel step "${parallelStepId}" could not recover one or more branch sessions after restart`);
        } else {
          // Every branch may already be terminal with the step still
          // unresolved: handleParallelBranchSessionEnd persists the branch
          // result and only then awaits resolveParallelIfReady, so a crash in
          // between leaves nothing for the loop above to harvest and nothing
          // to resolve the step. Parallel steps arm no wake timer and have no
          // timeout, so without this the run hangs forever. A no-op while any
          // branch is still live.
          void enqueueRun(run.runId, () => resolveParallelIfReady(run.runId, parallelStepId)).catch((err) => {
            log.error(`Restart parallel resolve failed for run ${run.runId}: ${err.message}`);
          });
        }
      } else if (run.activeStep?.chatId) {
        const chatId = run.activeStep.chatId;
        log.info(`Run ${run.runId}: harvesting step session ${chatId} that ended during downtime`);
        // Not before the previous daemon's CLI for it is stopped (interrupted-runs.ts):
        // it may still be writing the final output this reads.
        const stepId = run.activeStep.stepId;
        void enqueueRun(run.runId, () => waitForOrphanKill(chatId).then(() => handleStepSessionEnd(run.runId, stepId, chatId))).catch((err) => {
          log.error(`Restart harvest failed for run ${run.runId}: ${err.message}`);
        });
      } else if (run.currentStepId) {
        // Died between entering the step and the session/child spawning. For a
        // job step, first look for a child spawned in the crash window before
        // the waiting_child linkage was persisted — adopt it rather than
        // spawning a duplicate. Session steps get the same treatment via their
        // execution key: the chat may exist even though its id never landed.
        const step = findStep(run, run.currentStepId);
        if (step?.type === "job" && adoptOrphanChildRun(run, step)) break;
        if (adoptOrphanStepSession(run)) break;
        enterStep(run, run.currentStepId, 0);
      } else {
        // Never entered the first step.
        enterStep(run, run.definition.steps[0].id, 0);
      }
      break;
    }
    case "waiting_approval":
      // A gate opened before gate instances existed gets one now, so the
      // operator can still answer it; nothing is decided on its behalf.
      ensureApprovalGate(run);
      // Re-adopt the badge this run was already showing before the restart,
      // so answering the approval still clears it. syncApprovalSignal only
      // announces a release for a run it believes it announced a park for.
      syncApprovalSignal(run);
      armWakeTimer(run);
      break;
    case "sleeping":
      armWakeTimer(run);
      break;
    case "waiting_child": {
      // The child run resumes (or already finished) independently — reconcile
      // rather than wait for a notification that may have fired mid-downtime.
      const childRunId = run.activeStep?.childRunId;
      const child = childRunId ? getRun(childRunId) : null;
      // No linkage on a keyed run: the crash landed inside the window the key
      // exists to close. Either the key resolves to a child (adopt it) or
      // nothing was spawned (re-enter the step, spawning exactly once).
      if (!childRunId && isKeyedRun(run) && run.currentStepId) {
        const step = findStep(run, run.currentStepId);
        if (step?.type === "job") {
          if (!adoptOrphanChildRun(run, step)) {
            // "Resolved to nothing" is not quite "was never spawned": a child
            // whose run file was deleted or corrupted looks identical from
            // here, and re-entering spawns a replacement alongside it.
            // findRunByExecutionKey logs a warning when it can tell.
            log.info(
              `Run ${run.runId}: job step "${step.id}" has no child for ${run.activeStep?.executionKey ?? "its (unwritten) execution key"} — re-entering the step to spawn one`,
            );
            run.status = "running";
            enterStep(run, step.id, 0);
          }
          break;
        }
      }
      if (!childRunId || !child) {
        failRun(run, `Job step "${run.currentStepId}" lost its child run${childRunId ? ` ${childRunId}` : ""} — cannot resume`);
      } else if (TERMINAL_JOB_RUN_STATUSES.has(child.status)) {
        void enqueueRun(run.runId, () => handleChildRunEnd(run.runId, childRunId)).catch((err) => {
          log.error(`Child-run reconciliation failed for run ${run.runId}: ${err.message}`);
        });
      } else {
        armWakeTimer(run); // still in flight — its finishRun/failRun will notify
      }
      break;
    }
    case "waiting_event": {
      const step = findStep(run, run.currentStepId!);
      if (step?.type === "wait_event" && !listenForWaitEvent(run, step)) break;
      armWakeTimer(run);
      break;
    }
    case "paused":
      break; // explicit user resume required
  }
}

// ── Public API ──────────────────────────────────────────────────────

/**
 * Spawn a run of `jobId`. Idempotent when given an `executionKey`: a spawn
 * that already landed under that key resolves to the run it created rather
 * than a second one, which is what makes retrying a spawn safe.
 */
export function spawnJobRun(
  jobId: string,
  inputs: Record<string, string>,
  parent?: RunParentLink,
  opts?: {
    rootChatId?: string;
    executionKey?: string;
    /** The spawning chat's API profile (or the parent run's), for same-provider steps that name none. */
    spawnApiProfile?: JobRun["spawnApiProfile"];
    /** A sub-job run inherits its parent run's principal (it overrides the child job's own). */
    principal?: JobPrincipal;
    /**
     * The restricted session (an agent, or a chat pinned to a caller) starting
     * this top-level run. The run takes the spawner's principal, so an
     * operator-written job it starts runs as the spawner, never as the
     * operator: a no-agent step gets the spawner's caller (none, for an
     * agent), and a step naming another agent refuses the spawn. A job written
     * under a different principal is refused outright. Absent for operator
     * spawns, which are unchanged.
     */
    spawner?: JobPrincipal;
  },
): JobRun {
  if (opts?.executionKey) {
    // The terminal check is deliberate, and deliberately NOT shared with
    // findRunByExecutionKey, which returns terminal runs. The two callers want
    // opposite things from the same key: adoption must see a terminal child so
    // a run that completed but was never harvested can still be harvested,
    // while a spawn must not hand its caller back a finished run as though it
    // were the live one it just asked for.
    const existing = findRunByExecutionKey(opts.executionKey);
    if (existing && !TERMINAL_JOB_RUN_STATUSES.has(existing.status)) {
      log.info(`Spawn for execution key ${opts.executionKey} already exists — returning run ${existing.runId}`);
      return existing;
    }
  }

  const job = getJob(jobId);
  if (!job) throw new JobNotFoundError(`Job "${jobId}" not found`);

  // Spawn-time validation skips cross-job checks: a "job" step whose child
  // was deleted or drifted must route its onFailure at step start, not block
  // the whole run (or a parent's unrelated spawn) here.
  const errors = validateJobDefinition(job, { crossJob: false });
  if (errors.length > 0) throw new JobValidationError(errors);

  // Validate inputs against declarations; apply defaults.
  const resolved: Record<string, string> = {};
  for (const def of job.inputs ?? []) {
    // Own keys only: an input named `constructor` must fall back to its
    // default, not resolve to Object.prototype's member.
    const value = (Object.hasOwn(inputs, def.key) ? inputs[def.key] : undefined) ?? def.default;
    if (def.required && (value === undefined || value === "")) {
      throw new Error(`Missing required input "${def.key}"${def.label ? ` (${def.label})` : ""}`);
    }
    if (value !== undefined) Object.defineProperty(resolved, def.key, { value, writable: true, enumerable: true, configurable: true });
  }

  if (opts?.spawner) {
    if (job.principal && !samePrincipal(job.principal, opts.spawner)) {
      throw new JobForbiddenError(`Job "${jobId}" was written under a different identity than this session, so it may not start it — ask the user to run it`);
    }
    const violations = principalViolations(job, opts.spawner);
    if (violations.length > 0) throw new JobValidationError(violations);
  }
  const principal = opts?.principal ?? opts?.spawner;
  const frozen = principal ? { ...job, principal } : job;
  const run = createRun(frozen, resolved, parent, opts?.rootChatId, opts?.executionKey, opts?.spawnApiProfile);
  log.info(`Spawned run ${run.runId} of job "${jobId}" (version ${job.version})${parent ? ` as child of ${parent.parentRunId}` : ""}`);
  enterStep(run, job.steps[0].id, 0);
  return getRun(run.runId) ?? run;
}

/** A run-control request from a session whose identity does not own the run. */
export class JobForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobForbiddenError";
  }
}

function samePrincipal(a: JobPrincipal | undefined, b: JobPrincipal | undefined): boolean {
  return (a?.agentAlias ?? undefined) === (b?.agentAlias ?? undefined) && (a?.proxyCaller ?? undefined) === (b?.proxyCaller ?? undefined);
}

/**
 * Refuse a restricted session (`principal` set) acting on a run that does not
 * run under that same principal — restarting, retrying or answering one would
 * start step sessions as the run's identity, not the caller's. An operator
 * caller (`principal` undefined) may act on any run. A run's principal is
 * frozen at spawn, so the check cannot go stale before the action.
 */
export function assertRunWithinPrincipal(run: JobRun, principal: JobPrincipal | undefined): void {
  if (!principal || samePrincipal(run.definition.principal, principal)) return;
  throw new JobForbiddenError(
    `Run ${run.runId} runs under a different identity than this session, so it may not be resumed, retried or answered from here — ask the user to resume it in Callboard`,
  );
}

/**
 * Who is deciding an approval gate:
 *
 * - `operator`: a logged-in browser session that presented a valid approval
 *   token for this gate instance (checked by the jobs route). May approve or
 *   reject.
 * - `agent`: a tool call from any session. May only reject, and only where
 *   rejecting fails the run — an `onReject` route would start the step it
 *   names, unattended, as surely as an approval would.
 */
export type ApprovalActor = "operator" | "agent";

/** Thrown when an agent asks for a gate decision only the user can make. */
export class JobApprovalForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobApprovalForbiddenError";
  }
}

/**
 * Give a waiting run's open gate an instance id if it has none (a gate opened
 * before instances existed). Saves the run when it changed it. Returns the run.
 */
export function ensureApprovalGate(run: JobRun): JobRun {
  if (run.status !== "waiting_approval" || !run.activeStep || run.activeStep.approvalGate) return run;
  run.activeStep.approvalGate = { gateId: randomUUID(), openedAt: run.activeStep.startedAt ?? new Date().toISOString() };
  saveRun(run);
  return run;
}

export function respondToApproval(runId: string, decision: "approve" | "reject", comment?: string, via?: string, actor: ApprovalActor = "agent"): JobRun {
  const run = mustGetRun(runId);
  if (run.status !== "waiting_approval") {
    throw new JobConflictError(`Run ${runId} is not waiting for approval (status: ${run.status})`);
  }
  const step = findStep(run, run.currentStepId!) as ApprovalJobStep;
  if (actor !== "operator") {
    if (decision === "approve") {
      throw new JobApprovalForbiddenError(
        `Run ${runId} can only be approved by the user, in Callboard (the run's Job panel). Ask them to review it — summon_user or notify_user can reach them.`,
      );
    }
    if ((step.onReject ?? JOB_TARGET_FAIL) !== JOB_TARGET_FAIL) {
      throw new JobApprovalForbiddenError(
        `Rejecting run ${runId} would start step "${step.onReject}", so only the user can reject it, in Callboard. Ask them to review it, or cancel the run.`,
      );
    }
  }
  clearWakeTimer(run);
  // The gate instance is spent: any token bound to it is now void.
  if (run.activeStep) delete run.activeStep.approvalGate;

  appendHistory(run, {
    stepId: step.id,
    stepType: "approval",
    attempt: 1,
    startedAt: run.activeStep?.startedAt ?? run.updatedAt,
    endedAt: new Date().toISOString(),
    result: decision === "approve" ? "approved" : "rejected",
    ...(comment && { detail: comment }),
    outputs: { decision, ...(comment && { comment }), ...(via && { via }) },
  });
  log.info(`Run ${runId}: approval step "${step.id}" ${decision}d${via ? ` via ${via}` : ""}`);

  if (decision === "approve") {
    run.status = "running";
    enterStep(run, resolveNext(run, step), 0);
  } else {
    const target = step.onReject ?? JOB_TARGET_FAIL;
    if (target === JOB_TARGET_FAIL) {
      failRun(run, `Approval step "${step.id}" was rejected${comment ? `: ${comment}` : ""}`);
    } else {
      run.status = "running";
      enterStep(run, target, 0);
    }
  }
  return mustGetRun(runId);
}

export function cancelRun(runId: string): JobRun {
  const run = mustGetRun(runId);
  if (TERMINAL_JOB_RUN_STATUSES.has(run.status)) throw new JobConflictError(`Run ${runId} already ended (status: ${run.status})`);

  const chatIds = activeChatIds(run);
  for (const chatId of chatIds) chatToStep.delete(chatId); // prevent stop events from advancing the run
  for (const chatId of chatIds) {
    if (deps().getActiveSession(chatId)) deps().stopSession(chatId);
  }
  const childRunId = run.activeStep?.childRunId;
  finishRun(run, "cancelled");
  // Cascade AFTER this run is terminal: the child's end notification then
  // no-ops against a cancelled parent instead of advancing it.
  if (childRunId) {
    const child = getRun(childRunId);
    if (child && !TERMINAL_JOB_RUN_STATUSES.has(child.status)) {
      try {
        cancelRun(childRunId);
      } catch (err: any) {
        log.warn(`Run ${runId}: failed to cascade-cancel child run ${childRunId}: ${err.message}`);
      }
    }
  }
  return mustGetRun(runId);
}

export function pauseRun(runId: string): JobRun {
  const run = mustGetRun(runId);
  if (!["sleeping", "waiting_approval", "waiting_event", "waiting_child"].includes(run.status)) {
    throw new JobConflictError(`Run ${runId} cannot be paused while ${run.status} — only waiting/sleeping runs can pause`);
  }
  clearWakeTimer(run);
  if (run.status === "waiting_event") unregisterEphemeralEventListener(`job-run:${runId}`);
  // Pausing a waiting_child run does NOT pause the child — it keeps running
  // and can be paused independently; resume reconciles if it finished.
  run.pausedFrom = run.status;
  run.pausedAt = new Date().toISOString();
  run.status = "paused";
  saveRun(run);
  notifyRunUpdated(run);
  return run;
}

export function resumeRun(runId: string): JobRun {
  const run = mustGetRun(runId);
  if (run.status !== "paused") throw new JobConflictError(`Run ${runId} is not paused (status: ${run.status})`);
  run.status = run.pausedFrom ?? "sleeping";
  // The pause suspended the clock: push any pending deadline (poll interval,
  // approval/event/child timeout) out by the paused duration, so resuming
  // past a stale deadline doesn't fire it instantly.
  if (run.nextWakeAt && run.pausedAt) {
    const pausedMs = Date.now() - new Date(run.pausedAt).getTime();
    if (pausedMs > 0) run.nextWakeAt = new Date(new Date(run.nextWakeAt).getTime() + pausedMs).toISOString();
  }
  delete run.pausedFrom;
  delete run.pausedAt;
  saveRun(run);
  resumeRunAfterRestart(run);
  notifyRunUpdated(run);
  return mustGetRun(runId);
}

/** Re-enter the current step of a failed run with a fresh attempt. */
export function retryRunStep(runId: string): JobRun {
  const run = mustGetRun(runId);
  if (run.status !== "failed") throw new JobConflictError(`Run ${runId} is not failed (status: ${run.status})`);
  if (!run.currentStepId) throw new JobConflictError(`Run ${runId} has no current step to retry`);
  run.status = "running";
  delete run.error;
  delete run.endedAt;
  saveRun(run);
  log.info(`Run ${runId}: retrying step "${run.currentStepId}"`);
  enterStep(run, run.currentStepId, 0);
  return mustGetRun(runId);
}

// ── Execution keys ──────────────────────────────────────────────────
//
// Every spawn a step makes — a step session, a parallel branch session, a
// child run — is identified by a key minted and persisted BEFORE the spawn
// happens, so restart recovery is an exact lookup instead of a guess over
// whatever is lying on disk. See the ordering comment in startSubJobStep.

/**
 * Mint the next execution key for an attempt at `stepId`, bumping the run's
 * per-step counter. Retries and loop re-entries each get their own identity,
 * which `activeStep.attempt` alone cannot give (it resets to 1 on re-entry).
 * The caller must saveRun() the mutated run before spawning anything.
 */
function nextExecutionKey(run: JobRun, stepId: string): string {
  return executionKey(run.runId, stepId, bumpStepCount((run.executionCounts ??= {}), stepId));
}

/**
 * Read a persisted per-step counter. Step ids come from the job definition, so
 * `constructor`, `toString`, `__proto__`, ... must not resolve to inherited
 * Object.prototype members: `Object + 1` is a string, and a string never
 * compares greater than `maxLoops`, so the bound would never trip.
 */
function stepCount(counts: Record<string, number>, stepId: string): number {
  const value = Object.hasOwn(counts, stepId) ? counts[stepId] : undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Increment and return a per-step counter. defineProperty rather than
 * assignment, because assigning to `counts["__proto__"]` is silently ignored
 * and the count would stay at 1 forever. JSON round-trips it as an own key.
 */
function bumpStepCount(counts: Record<string, number>, stepId: string): number {
  const next = stepCount(counts, stepId) + 1;
  Object.defineProperty(counts, stepId, { value: next, writable: true, enumerable: true, configurable: true });
  return next;
}

/**
 * Per-branch key of one parallel step attempt: every branch shares the step's
 * ordinal and is disambiguated by its branch id (same shape as
 * executionKey(runId, stepId, n, branchId)).
 */
function branchExecutionKey(stepExecutionKey: string, branchId: string): string {
  return `${stepExecutionKey}:${branchId}`;
}

/**
 * Whether this run mints execution keys — i.e. whether recovery may trust
 * keyed lookup, or has to fall back to the pre-execution-key heuristics.
 *
 * The discriminator is deliberately run-level rather than "does this step
 * attempt carry a key". A modern run can be killed between enterStep's saveRun
 * and the intent write, leaving an activeStep with no key; keying the choice
 * off activeStep would send that run down the legacy scan, whose
 * (parentRunId, parentStepId) key cannot tell two attempts at the same step
 * apart — so a step on its second attempt would adopt the first attempt's
 * child. `executionCounts` is written by createRun for every run this release
 * creates, and is absent only on runs persisted before keys existed.
 */
function isKeyedRun(run: JobRun): boolean {
  return run.executionCounts !== undefined;
}

// ── Step machine ────────────────────────────────────────────────────

function findStep(run: JobRun, stepId: string): JobStep | undefined {
  return run.definition.steps.find((s) => s.id === stepId);
}

/** Default next: the following step in the array, or "end" after the last. */
function resolveNext(run: JobRun, step: JobStep): string {
  if (step.next) return step.next;
  const idx = run.definition.steps.findIndex((s) => s.id === step.id);
  const following = run.definition.steps[idx + 1];
  return following ? following.id : JOB_TARGET_END;
}

/**
 * Enter a step (or a terminal target). `syncDepth` bounds chains of
 * session-less steps (gate → gate → …) within one synchronous call stack.
 */
function enterStep(run: JobRun, target: string, syncDepth: number): void {
  if (syncDepth > 100) {
    failRun(run, "Step chain exceeded 100 synchronous transitions — likely a gate cycle without sessions");
    return;
  }
  if (target === JOB_TARGET_END) {
    finishRun(run, "succeeded");
    return;
  }
  if (target === JOB_TARGET_FAIL) {
    failRun(run, `Step routed to "fail"`);
    return;
  }

  const step = findStep(run, target);
  if (!step) {
    failRun(run, `Unknown step "${target}"`);
    return;
  }

  // Run-level safety limits.
  const maxHours = run.definition.limits?.maxDurationHours ?? DEFAULT_MAX_DURATION_HOURS;
  if (Date.now() - new Date(run.createdAt).getTime() > maxHours * 3_600_000) {
    failRun(run, `Run exceeded maxDurationHours (${maxHours})`);
    return;
  }

  run.currentStepId = step.id;
  run.activeStep = { stepId: step.id, attempt: 1, startedAt: new Date().toISOString() };
  delete run.nextWakeAt;
  run.status = "running";
  saveRun(run);
  notifyRunUpdated(run);
  log.info(`Run ${run.runId}: entering step "${step.id}" (${step.type})`);

  switch (step.type) {
    case "gate":
      evaluateGateStep(run, step, syncDepth);
      break;
    case "agent":
      void startAgentAttempt(run.runId, step.id, 1);
      break;
    case "poll":
      void startPollAttempt(run.runId, step.id, 1);
      break;
    case "notify":
      void startNotifySession(run.runId, step.id);
      break;
    case "parallel":
      void startParallelStep(run.runId, step.id);
      break;
    case "approval":
      enterApprovalStep(run, step);
      break;
    case "job":
      startSubJobStep(run, step, syncDepth);
      break;
    case "wait_event":
      run.status = "waiting_event";
      if (step.timeoutMinutes) run.nextWakeAt = new Date(Date.now() + step.timeoutMinutes * 60_000).toISOString();
      saveRun(run);
      notifyRunUpdated(run);
      if (!listenForWaitEvent(run, step)) break;
      armWakeTimer(run);
      break;
  }
}

function evaluateGateStep(run: JobRun, step: Extract<JobStep, { type: "gate" }>, syncDepth: number): void {
  const ctx = buildRunContext(run);
  const passed = evaluateGate(step, ctx);
  const target = passed ? (step.onPass ?? resolveNext(run, step)) : step.onFail;

  appendHistory(run, {
    stepId: step.id,
    stepType: "gate",
    attempt: stepCount(run.loopCounts, step.id) + 1,
    startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
    endedAt: new Date().toISOString(),
    result: passed ? "passed" : "failed",
    detail: `→ ${target}`,
  });
  log.info(`Run ${run.runId}: gate "${step.id}" ${passed ? "passed" : "failed"} → ${target}`);

  // Backward jump = one loop iteration; enforce the gate's bound.
  const stepIdx = run.definition.steps.findIndex((s) => s.id === step.id);
  const targetIdx = run.definition.steps.findIndex((s) => s.id === target);
  if (targetIdx !== -1 && targetIdx <= stepIdx) {
    const count = bumpStepCount(run.loopCounts, step.id);
    if (step.maxLoops !== undefined && count > step.maxLoops) {
      failRun(run, `Gate "${step.id}" exceeded maxLoops (${step.maxLoops})`);
      return;
    }
    saveRun(run);
  }

  enterStep(run, target, syncDepth + 1);
}

function enterApprovalStep(run: JobRun, step: ApprovalJobStep): void {
  let message: string;
  try {
    message = interpolate(step.message, buildRunContext(run));
  } catch (err: any) {
    failRun(run, `Approval step "${step.id}": ${err.message}`);
    return;
  }

  run.status = "waiting_approval";
  if (step.timeoutHours) run.nextWakeAt = new Date(Date.now() + step.timeoutHours * 3_600_000).toISOString();
  // Stash the rendered message so the UI and MCP tools can show it.
  run.activeStep!.pendingResult = { summary: message };
  // A fresh instance on every entry, so a token for an earlier visit to this
  // step (a loop, a retry) cannot decide this one.
  run.activeStep!.approvalGate = { gateId: randomUUID(), openedAt: new Date().toISOString() };
  saveRun(run);
  notifyRunUpdated(run);
  armWakeTimer(run);
  log.info(`Run ${run.runId}: waiting for approval at step "${step.id}"`);

  if (step.notify !== false) {
    const prompt = [
      `A job run is waiting for the user's signoff. Deliver this approval request to the user:`,
      ``,
      `Job: ${run.jobName} (run ${run.runId})`,
      ``,
      message,
      ``,
      `Use the notify_user tool to find the user's contact channels and the mcp__mcp-proxy__* tools to deliver the message. ` +
        `Tell them to approve or reject it in Callboard (Settings → Jobs, or the Job tab of any chat in this run): only the user can approve it, ` +
        `there. If no contact channels are configured, call summon_user with a short version instead. ` +
        `Do not attempt to approve or reject the run yourself.`,
    ].join("\n");
    void spawnStepSession(run.runId, step.id, prompt, { advisory: true }).catch((err) => {
      log.warn(`Run ${run.runId}: approval notifier session failed to start: ${err.message}`);
    });
  }
}

// ── Sub-job steps ───────────────────────────────────────────────────
//
// A child run is to a "job" step what a session is to an "agent" step: the
// parent spawns it, goes to "waiting_child", and is woken by the child's
// terminal transition (finishRun/failRun notify the parent through its run
// queue) — no polling. The child enforces its own limits; the parent only
// bounds nesting depth and wall-clock time.

function startSubJobStep(run: JobRun, step: SubJobStep, syncDepth: number): void {
  const depth = run.depth ?? 0;
  if (depth >= MAX_JOB_DEPTH) {
    failRun(run, `Job step "${step.id}" would exceed the max sub-job nesting depth (${MAX_JOB_DEPTH})`);
    return;
  }

  // Anything that can throw is computed before the child is spawned, so a
  // failure here never leaves an orphaned child behind.
  const timeoutAt = step.timeoutHours ? new Date(Date.now() + step.timeoutHours * 3_600_000).toISOString() : undefined;
  let childInputs: Record<string, string>;
  try {
    const ctx = buildRunContext(run);
    childInputs = Object.fromEntries(Object.entries(step.inputs ?? {}).map(([key, template]) => [key, interpolate(template, ctx)]));
  } catch (err: any) {
    failSubJobStep(run, step, `Job step "${step.id}": ${err.message}`, syncDepth);
    return;
  }

  // Fail fast when the child's declared outputs cannot satisfy this step —
  // rechecked here (not just at validation) because the child definition is
  // only frozen now.
  const childJob = getJob(step.jobId);
  if (childJob) {
    const declared = new Set(Object.keys(childJob.outputs ?? {}));
    const undeclared = (step.outputs ?? []).filter((key) => !declared.has(key));
    if (undeclared.length > 0) {
      failSubJobStep(run, step, `Job step "${step.id}": child job "${step.jobId}" does not declare required output(s): ${undeclared.join(", ")}`, syncDepth);
      return;
    }
  }

  // ORDERING IS LOAD-BEARING — do not spawn before this write lands.
  //
  // The intent (which step attempt is about to spawn, under which execution
  // key) must be durable BEFORE anything is spawned. That is the entire
  // recovery argument: a crash anywhere after this point leaves a key on disk
  // that either resolves to a child run (adopt it) or does not (spawn it),
  // with no third possibility and no guessing. Reordering this to spawn first
  // silently reopens the window where a child exists that no parent knows
  // about — and, once a step can be retried, the window where the wrong
  // child gets adopted into the wrong attempt.
  const key = nextExecutionKey(run, step.id);
  run.activeStep = { stepId: step.id, attempt: 1, startedAt: new Date().toISOString(), executionKey: key };
  run.status = "waiting_child";
  if (timeoutAt) run.nextWakeAt = timeoutAt;
  saveRun(run);

  let child: JobRun;
  try {
    child = spawnJobRun(
      step.jobId,
      childInputs,
      { parentRunId: run.runId, parentStepId: step.id, depth: depth + 1 },
      {
        rootChatId: run.rootChatId,
        executionKey: key,
        ...(run.definition.principal && { principal: run.definition.principal }),
        ...(run.spawnApiProfile && { spawnApiProfile: run.spawnApiProfile }),
      },
    );
  } catch (err: any) {
    failSubJobStep(run, step, `Job step "${step.id}" failed to spawn child job "${step.jobId}": ${err.message}`, syncDepth);
    return;
  }

  // Persist the linkage synchronously: if the child already finished inside
  // spawnJobRun (e.g. a gate-only job), its parent notification is queued as
  // a microtask and must find childRunId set when it runs. Losing THIS write
  // is recoverable — the key above resolves to the child on restart.
  run.activeStep.childRunId = child.runId;
  saveRun(run);
  notifyRunUpdated(run);
  armWakeTimer(run);
  log.info(`Run ${run.runId}: job step "${step.id}" waiting on child run ${child.runId} ("${step.jobId}") [${key}]`);
}

/** Record a job-step failure in history, then route it via the given target with loop bounding. */
function failSubJobStep(run: JobRun, step: SubJobStep, message: string, syncDepth: number): void {
  appendHistory(run, {
    stepId: step.id,
    stepType: "job",
    attempt: run.activeStep?.attempt ?? 1,
    startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
    endedAt: new Date().toISOString(),
    ...(run.activeStep?.childRunId && { childRunId: run.activeStep.childRunId }),
    result: "error",
    detail: message,
  });
  routeSubJobExit(run, step, step.onFailure, message, syncDepth);
}

/**
 * Route a job step's failure/timeout target. A backward (or self) jump is one
 * retry-loop iteration — enforce the step's maxLoops bound (validation
 * requires it for such targets), mirroring the gate rule. syncDepth threads
 * through to enterStep so a synchronous failure loop trips the sync-chain
 * guard instead of recursing unbounded.
 */
function routeSubJobExit(run: JobRun, step: SubJobStep, target: string | undefined, message: string, syncDepth: number): void {
  const resolved = target ?? JOB_TARGET_FAIL;
  if (resolved !== JOB_TARGET_FAIL && resolved !== JOB_TARGET_END) {
    const stepIdx = run.definition.steps.findIndex((s) => s.id === step.id);
    const targetIdx = run.definition.steps.findIndex((s) => s.id === resolved);
    if (targetIdx !== -1 && targetIdx <= stepIdx) {
      const count = bumpStepCount(run.loopCounts, step.id);
      if (step.maxLoops !== undefined && count > step.maxLoops) {
        failRun(run, `Job step "${step.id}" exceeded maxLoops (${step.maxLoops}): ${message}`);
        return;
      }
      saveRun(run);
    }
  }
  routeStepFailure(run, resolved, message, syncDepth);
}

/** Harvest a terminal child run into its parent's waiting "job" step. */
async function handleChildRunEnd(parentRunId: string, childRunId: string): Promise<void> {
  const run = getRun(parentRunId);
  if (!run || TERMINAL_JOB_RUN_STATUSES.has(run.status) || run.status === "paused") return;
  if (run.status !== "waiting_child" || run.activeStep?.childRunId !== childRunId) return;
  const step = findStep(run, run.activeStep.stepId);
  if (!step || step.type !== "job") return;
  const child = getRun(childRunId);
  if (!child || !TERMINAL_JOB_RUN_STATUSES.has(child.status)) return;

  clearWakeTimer(run);
  delete run.nextWakeAt;
  const { startedAt, attempt } = run.activeStep;
  const endedAt = new Date().toISOString();

  if (child.status === "succeeded") {
    const outputs = child.outputs ?? {};
    const missing = (step.outputs ?? []).filter((key) => outputs[key] === undefined);
    if (missing.length > 0) {
      const reason = `child run succeeded but did not produce required output(s): ${missing.join(", ")}`;
      // Keep the partial outputs the child did produce — a failure-path step
      // may still reference them (parallel error entries do the same).
      appendHistory(run, { stepId: step.id, stepType: "job", attempt, startedAt, endedAt, childRunId, result: "error", outputs, detail: reason });
      routeSubJobExit(run, step, step.onFailure, `Job step "${step.id}" ${reason}`, 0);
      return;
    }
    appendHistory(run, {
      stepId: step.id,
      stepType: "job",
      attempt,
      startedAt,
      endedAt,
      childRunId,
      result: "completed",
      outputs,
      ...(child.title && { detail: child.title }),
    });
    log.info(`Run ${run.runId}: job step "${step.id}" completed (child run ${childRunId})`);
    enterStep(run, resolveNext(run, step), 0);
    return;
  }

  const detail = child.status === "cancelled" ? "child run was cancelled" : `child run failed: ${child.error ?? "unknown error"}`;
  appendHistory(run, {
    stepId: step.id,
    stepType: "job",
    attempt,
    startedAt,
    endedAt,
    childRunId,
    result: child.status === "cancelled" ? "cancelled" : "failed",
    detail,
  });
  routeSubJobExit(run, step, step.onFailure, `Job step "${step.id}": ${detail}`, 0);
}

/**
 * Restart-only: re-link a child run that was spawned before the parent's
 * waiting_child linkage hit disk. Returns false when this step attempt has no
 * child on disk (caller re-enters the step instead).
 *
 * On a keyed run this is an exact lookup — the child either was spawned under
 * this attempt's key or was not, and no key at all means the crash landed
 * before the intent write, so no spawn was made. Only runs persisted before
 * execution keys existed fall back to the legacy scan, which keys on
 * (parentRunId, parentStepId) and so cannot tell one attempt from another.
 * See isKeyedRun for why that choice is run-level rather than per-attempt.
 */
function adoptOrphanChildRun(run: JobRun, step: SubJobStep): boolean {
  const key = run.activeStep?.executionKey;
  let orphan: JobRun | null;
  if (isKeyedRun(run)) {
    orphan = key ? findRunByExecutionKey(key) : null;
  } else {
    const harvested = new Set(run.history.filter((h) => h.stepId === step.id && h.childRunId).map((h) => h.childRunId!));
    orphan = findChildRun(run.runId, step.id, harvested);
  }
  if (!orphan) return false;

  log.info(`Run ${run.runId}: adopting orphaned child run ${orphan.runId} for job step "${step.id}"${key ? ` [${key}]` : " (legacy scan)"} after restart`);
  const startedAt = run.activeStep?.startedAt ?? new Date().toISOString();
  run.activeStep = { stepId: step.id, attempt: run.activeStep?.attempt ?? 1, startedAt, ...(key && { executionKey: key }), childRunId: orphan.runId };
  run.status = "waiting_child";
  if (step.timeoutHours) run.nextWakeAt = new Date(new Date(startedAt).getTime() + step.timeoutHours * 3_600_000).toISOString();
  saveRun(run);
  notifyRunUpdated(run);

  if (TERMINAL_JOB_RUN_STATUSES.has(orphan.status)) {
    void enqueueRun(run.runId, () => handleChildRunEnd(run.runId, orphan.runId)).catch((err) => {
      log.error(`Adopted-child reconciliation failed for run ${run.runId}: ${err.message}`);
    });
  } else {
    armWakeTimer(run);
  }
  return true;
}

/**
 * Restart-only: re-link a step session that was created before its chatId hit
 * the run file. Without a key there is nothing to look up and the caller
 * re-enters the step — spawning a second session while the first one's work is
 * stranded on disk. Returns false when this attempt's key produced no session.
 */
function adoptOrphanStepSession(run: JobRun): boolean {
  const key = run.activeStep?.executionKey;
  if (!key || run.activeStep?.chatId) return false;
  const chatId = findChatIdByJobExecutionKey(key);
  if (!chatId) return false;

  log.info(`Run ${run.runId}: adopting orphaned step session ${chatId} for step "${run.activeStep!.stepId}" [${key}] after restart`);
  run.activeStep!.chatId = chatId;
  saveRun(run);
  notifyRunUpdated(run);
  // The session died with the process — harvest it like any other step
  // session that ended during downtime.
  void enqueueRun(run.runId, () => handleStepSessionEnd(run.runId, run.activeStep!.stepId, chatId)).catch((err) => {
    log.error(`Adopted-session harvest failed for run ${run.runId}: ${err.message}`);
  });
  return true;
}

/** Notify a waiting parent that this child run reached a terminal status. */
function notifyParentOfChildEnd(run: JobRun): void {
  const { parentRunId, runId } = run;
  if (!parentRunId) return;
  void enqueueRun(parentRunId, () => handleChildRunEnd(parentRunId, runId)).catch((err) => {
    log.error(`Child-run end handling failed for parent ${parentRunId}: ${err.message}`);
  });
}

// ── Session-spawning steps ──────────────────────────────────────────

async function startAgentAttempt(runId: string, stepId: string, attempt: number): Promise<void> {
  await startSessionAttempt<AgentJobStep>(runId, stepId, attempt, "Agent", (run, step) => {
    return (
      (step.outputs?.length
        ? `\n\nWhen you are done, you MUST call the complete_job_step tool with an "outputs" object containing: ${step.outputs.join(", ")}.`
        : `\n\nWhen you are done, call the complete_job_step tool with a short summary (and any useful outputs).`) +
      (run.title ? "" : ` This run has no title yet — call the set_job_run_title tool early with a short title specific to this run.`)
    );
  });
}

async function startPollAttempt(runId: string, stepId: string, attempt: number): Promise<void> {
  await startSessionAttempt<PollJobStep>(runId, stepId, attempt, "Poll", (_run, step) => {
    return (
      `\n\nThis is check ${attempt} of ${step.maxAttempts}. You MUST finish by calling the complete_job_step tool with verdict "done" ` +
      `(the condition is met) or "not_yet" (check again later).` +
      (step.outputs?.length ? ` When done, include an "outputs" object containing: ${step.outputs.join(", ")}.` : "")
    );
  });
}

/**
 * One attempt of a session-spawning step with a prompt (agent, poll): only the
 * instructions appended to the interpolated prompt and the failure label differ.
 */
async function startSessionAttempt<S extends AgentJobStep | PollJobStep>(
  runId: string,
  stepId: string,
  attempt: number,
  label: "Agent" | "Poll",
  instructionsFor: (run: JobRun, step: S) => string,
): Promise<void> {
  const run = mustGetRun(runId);
  const step = findStep(run, stepId) as S;
  let prompt: string;
  try {
    prompt = interpolate(step.prompt, buildRunContext(run));
  } catch (err: any) {
    failRun(run, `${label} step "${stepId}": ${err.message}`);
    return;
  }

  const instructions = instructionsFor(run, step);

  // Intent before spawn — see the ordering note in startSubJobStep. The key
  // is stamped into the session's chat metadata, so a crash before the chatId
  // lands on the run can still find the session.
  run.activeStep = { stepId, attempt, startedAt: new Date().toISOString(), executionKey: nextExecutionKey(run, stepId) };
  run.status = "running";
  delete run.nextWakeAt;
  saveRun(run);

  try {
    await spawnStepSession(runId, stepId, prompt + instructions, { step });
  } catch (err: any) {
    handleAttemptSpawnFailure(runId, stepId, attempt, err.message);
  }
}

async function startNotifySession(runId: string, stepId: string): Promise<void> {
  const run = mustGetRun(runId);
  const step = findStep(run, stepId) as NotifyJobStep;
  let message: string;
  try {
    message = interpolate(step.message, buildRunContext(run));
  } catch (err: any) {
    failRun(run, `Notify step "${stepId}": ${err.message}`);
    return;
  }

  // Notify steps keep the activeStep enterStep wrote; only the key is added.
  run.activeStep!.executionKey = nextExecutionKey(run, stepId);
  saveRun(run);

  const prompt = [
    `Deliver this notification from job "${run.jobName}" (run ${run.runId}) to the user:`,
    ``,
    message,
    ``,
    `Use the notify_user tool${step.channel ? ` with channel "${step.channel}"` : ""} to find the user's contact channels, then the ` +
      `mcp__mcp-proxy__* tools to deliver the message. If no contact channels are configured, call summon_user with a short version instead. ` +
      `Then call complete_job_step with a one-line summary of how the notification was delivered.`,
  ].join("\n");

  try {
    await spawnStepSession(runId, stepId, prompt, { step });
  } catch (err: any) {
    handleAttemptSpawnFailure(runId, stepId, 1, err.message);
  }
}

function handleAttemptSpawnFailure(runId: string, stepId: string, attempt: number, message: string): void {
  const run = getRun(runId);
  if (!run || TERMINAL_JOB_RUN_STATUSES.has(run.status)) return;
  const step = findStep(run, stepId);
  log.error(`Run ${runId}: failed to spawn session for step "${stepId}" attempt ${attempt}: ${message}`);
  if (step?.type === "agent" && step.retry && attempt < step.retry.attempts) {
    scheduleRetry(run, step, attempt, `spawn failed: ${message}`);
  } else {
    failRun(run, `Step "${stepId}" session failed to start: ${message}`);
  }
}

/** How long a step spawn waits for its session's `chat_created` before giving up on it. */
const STEP_SESSION_START_TIMEOUT_MS = 30_000;

/**
 * Stop a step session whose start this runner gave up waiting for. Until it
 * has a chat record the registry knows it by the tracking id the spawn chose,
 * then by its chat id — the two change together — so stop it by the tracking
 * id now and, should `chat_created` still arrive, by the chat id then. The
 * late listener detaches on the run's end. Mirrors the rerun route's
 * stopLateFreshChat.
 */
function abandonSpawn(emitter: EventEmitter, trackingId: string, runId: string, stepId: string, branchId: string | undefined): void {
  const what = `Run ${runId}: step "${stepId}"${branchId ? ` branch "${branchId}"` : ""}`;
  if (deps().stopSession(trackingId)) log.warn(`${what}: stopped the session it gave up waiting for (${trackingId})`);
  const onLate = (event: { type?: string; chatId?: string }) => {
    if (event.type === "chat_created" && event.chatId) {
      log.warn(`${what}: session ${event.chatId} started after the spawn gave up on it — stopping it`);
      deps().stopSession(event.chatId);
    }
    if (event.type === "chat_created" || event.type === "done" || event.type === "error") emitter.off("event", onLate);
  };
  emitter.on("event", onLate);
}

interface SpawnStepOptions {
  /** Session-config-bearing step (agent/poll/notify/parallel branch). Omitted for advisory notifiers. */
  step?: AgentJobStep | PollJobStep | NotifyJobStep | ParallelAgentBranch;
  advisory?: boolean;
  branchId?: string;
}

async function spawnStepSession(runId: string, stepId: string, prompt: string, opts: SpawnStepOptions): Promise<string> {
  const run = mustGetRun(runId);
  const step = opts.step;
  const sessionFields = step && step.type !== "notify" ? step : undefined;
  const defaults = run.definition.defaults ?? {};

  // Read the key back off the persisted run rather than taking it from the
  // caller: what goes into the chat metadata is then exactly what recovery
  // will look for. Advisory sessions have none — they never advance a run,
  // so there is nothing to recover.
  const stepExecutionKey = opts.advisory
    ? undefined
    : opts.branchId
      ? run.activeStep?.parallel?.branches[opts.branchId]?.executionKey
      : run.activeStep?.executionKey;

  const maxSessions = run.definition.limits?.maxTotalSessions ?? DEFAULT_MAX_TOTAL_SESSIONS;
  if (run.sessionsSpawned >= maxSessions) {
    throw new Error(`run exceeded maxTotalSessions (${maxSessions})`);
  }

  const agentAlias = sessionFields?.agentAlias ?? defaults.agentAlias;
  // A job written by an agent (or a chat pinned to an agent's caller) runs
  // only as that agent or with no agent, and a no-agent step gets the
  // principal's pinned caller — none for an agent — never the default caller.
  // Checked here as well as at create/update: a sub-job inherits the parent's
  // principal, and a definition on disk may predate the check.
  const principal = run.definition.principal;
  if (principal && agentAlias && agentAlias !== principal.agentAlias) {
    throw new Error(
      principal.agentAlias
        ? `this job was written by agent "${principal.agentAlias}" and may not run a step as agent "${agentAlias}"`
        : `this job was written without an agent identity and may not run a step as agent "${agentAlias}"`,
    );
  }
  const stepProxyCaller = principal && !agentAlias ? (principal.agentAlias ? "" : (principal.proxyCaller ?? "")) : undefined;
  let systemPrompt: string | undefined;

  if (agentAlias) {
    const config = getAgent(agentAlias);
    if (!config) throw new Error(`agent "${agentAlias}" not found`);
    const workspacePath = getAgentWorkspacePath(agentAlias);
    systemPrompt = compileSystemPrompt(config, workspacePath).prompt;
  }
  const folder = interpolate(resolveJobSessionFolder(sessionFields ?? {}, defaults), buildRunContext(run));
  // A missing cwd makes Node's spawn blame the executable ("Claude Code
  // native binary ... exists but failed to launch"), so fail loudly here.
  if (!existsSync(folder)) {
    throw new Error(`session folder does not exist: ${folder}`);
  }
  const refusedFolder = protectedFolderRefusal([folder]);
  if (refusedFolder) throw new Error(refusedFolder);

  const provider = sessionFields?.provider ?? defaults.provider ?? "claude-code";
  // The job-level default model belongs to the job-level default harness; a
  // step on another harness, or a native step handed an OpenRouter slug, gets
  // none — see resolveJobSessionModel.
  const apiProfile = resolveJobSessionApiProfile(sessionFields ?? {}, defaults, run.spawnApiProfile, provider);
  // A profile that no longer exists fails the step here, like any other spawn error.
  const stepSettings = resolveEffectiveSettings({ kind: "new-chat", provider, ...(apiProfile && { profile: apiProfile }) });
  // A run spawned from a chat on a contained profile keeps that chat's
  // content on it: a step (or sub-job step) on another profile fails here.
  assertHandoffAllowed(run.spawnApiProfile, { provider, profileId: effectiveProvenance(stepSettings)?.profileId ?? "default" }, `job step "${stepId}"`);
  const model = resolveJobSessionModel(sessionFields ?? {}, defaults, stepSettings);

  const promptIterable = toPromptIterable(prompt);

  // Deterministic chat title: triggered chats skip LLM title generation, so
  // without this the step chats render as "untitled" in card listings.
  const stepDisplay = (step && "name" in step && step.name) || stepId;
  const chatTitle = `${run.title || run.jobName} — ${stepDisplay}${opts.branchId ? ` (${opts.branchId})` : ""}`;

  // The id the session is registered under until it has a chat record, so a
  // spawn this runner gives up on can still be stopped (see abandonSpawn).
  const trackingId = `new-job-${randomUUID()}`;

  const emitter = await deps().sendMessage({
    prompt: promptIterable,
    clientTrackingId: trackingId,
    folder,
    ...(systemPrompt && { systemPrompt }),
    ...(agentAlias && { agentAlias }),
    ...(stepProxyCaller !== undefined && { proxyCaller: stepProxyCaller }),
    maxTurns: sessionFields?.maxTurns ?? (opts.advisory || step?.type === "notify" ? 40 : 200),
    defaultPermissions: unattendedPermissions(),
    triggered: true,
    triggeredBy: "job",
    provider,
    ...(model && { model }),
    ...(sessionFields?.effort && { effort: sessionFields.effort }),
    ...(apiProfile && { apiProfile }),
    // A run spawned from a chat bound to a contained profile binds its step chats too.
    ...(contentOriginFor(run.spawnApiProfile) && { contentOrigin: contentOriginFor(run.spawnApiProfile) }),
    // Only consulted when the run has no root to inherit a space from — see
    // sendMessage's space resolution. Then the space this step would land in,
    // unless a folder known only now would take a plugin of the job's own
    // space away (job-space-scope.ts).
    ...(run.rootChatId ? defaults.spaceId && { spaceId: defaults.spaceId } : { spaceId: runLandingSpace(run.definition, folder, runId) }),
    jobContext: {
      runId,
      stepId,
      ...(stepExecutionKey && { executionKey: stepExecutionKey }),
      ...(opts.branchId && { branchId: opts.branchId }),
      ...(opts.advisory && { advisory: true }),
      ...(run.rootChatId && { rootChatId: run.rootChatId }),
    },
    // Nudge the step session to keep going until it reports via
    // complete_job_step (advisory sessions have no step result to report).
    ...(!opts.advisory && sessionFields?.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
    chatTitle: chatTitle.slice(0, 120),
  });

  // Attached before awaiting chat_created so an error landing straight after it
  // (a Codex model_not_found arrives within the first second) is not missed.
  // Advisory sessions never advance the run, so their errors have no reader.
  if (!opts.advisory) captureSessionError(emitter);

  let chatId: string;
  try {
    chatId = await awaitChatCreated(emitter, {
      timeoutMs: STEP_SESSION_START_TIMEOUT_MS,
      timeoutMessage: "Timed out waiting for step session to start",
      failMessage: "Step session failed to start",
    });
  } catch (err) {
    // The caller fails or retries this attempt, but a timeout gives up on a
    // session that is still starting: sendMessage runs it detached, and
    // nothing else would ever stop it. Left alone it would run unattended,
    // and report through complete_job_step as if it were the retry.
    if (err instanceof ChatCreatedTimeoutError) abandonSpawn(emitter, trackingId, runId, stepId, opts.branchId);
    throw err;
  }

  chatToStep.set(chatId, { runId, stepId, ...(opts.branchId && { branchId: opts.branchId }), ...(opts.advisory && { advisory: true }) });

  // Persist the chatId (and session count) onto the run.
  const fresh = mustGetRun(runId);
  fresh.sessionsSpawned += 1;
  if (!opts.advisory) {
    // Staleness guard. The run can move on while sendMessage is in flight — a
    // race branch wins and the step routes onward, and that route can lead
    // straight back into this same step. Step id is NOT attempt identity: a
    // step that re-entered itself has the same stepId and the same branch ids,
    // so comparing on it would write this session into the *next* attempt's
    // record — orphaning the session that attempt really spawned (never
    // harvested, so an "all" step hangs forever) and harvesting this one's
    // output as that attempt's result. Compare the execution key this spawn
    // was made under against the key the record carries now; key equality
    // implies step-id equality, since the key embeds stepId.
    const branchRecord = opts.branchId ? fresh.activeStep?.parallel?.branches[opts.branchId] : undefined;
    const currentKey = opts.branchId ? branchRecord?.executionKey : fresh.activeStep?.executionKey;
    // Pre-execution-key runs have no key to compare, so they keep the old
    // (weaker) step-id check.
    const sameAttempt = stepExecutionKey ? currentKey === stepExecutionKey : fresh.activeStep?.stepId === stepId;
    // A key match is not enough on its own. failRun leaves activeStep (and its
    // keys) in place, and a race decided while this spawn was in flight has
    // already cancelled this branch: neither may take a session on, or it
    // would run unwatched on a run, or a branch, that is already over.
    const attemptDecided = TERMINAL_JOB_RUN_STATUSES.has(fresh.status) || (branchRecord !== undefined && isBranchTerminal(branchRecord.status));
    const belongsToThisAttempt = sameAttempt && !attemptDecided;

    if (!belongsToThisAttempt) {
      const why = !sameAttempt
        ? "belongs to a superseded attempt"
        : TERMINAL_JOB_RUN_STATUSES.has(fresh.status)
          ? `arrived after the run ${fresh.status}`
          : `arrived after its branch was ${branchRecord?.status}`;
      log.info(
        `Run ${runId}: session ${chatId} for step "${stepId}"${opts.branchId ? ` branch "${opts.branchId}"` : ""} ${why} (${stepExecutionKey ?? stepId}) — stopping it`,
      );
      chatToStep.delete(chatId);
      deps().stopSession(chatId);
    } else if (branchRecord) {
      branchRecord.chatId = chatId;
      branchRecord.status = "running";
    } else {
      fresh.activeStep!.chatId = chatId;
    }
  }
  saveRun(fresh);
  notifyRunUpdated(fresh);
  log.info(`Run ${runId}: step "${stepId}"${opts.branchId ? ` branch "${opts.branchId}"` : ""} session ${chatId} started${opts.advisory ? " (advisory)" : ""}`);

  // Race guard: if the session ended before we registered it, harvest now.
  if (!deps().getActiveSession(chatId) && chatToStep.has(chatId)) {
    chatToStep.delete(chatId);
    if (!opts.advisory) {
      void enqueueRun(runId, () => handleStepSessionEnd(runId, stepId, chatId, opts.branchId)).catch((err) => {
        log.error(`Immediate harvest failed for run ${runId}: ${err.message}`);
      });
    }
  }

  return chatId;
}

async function startParallelStep(runId: string, stepId: string): Promise<void> {
  const run = mustGetRun(runId);
  const step = findStep(run, stepId) as ParallelJobStep;
  const maxSessions = run.definition.limits?.maxTotalSessions ?? DEFAULT_MAX_TOTAL_SESSIONS;
  if (run.sessionsSpawned + step.branches.length > maxSessions) {
    failRun(run, `Parallel step "${stepId}" would exceed maxTotalSessions (${maxSessions})`);
    return;
  }

  // Intent before spawn — every branch's execution key is on disk before the
  // first session starts, so a crash mid-fan-out is reconcilable branch by
  // branch (see the ordering note in startSubJobStep).
  const startedAt = new Date().toISOString();
  const stepKey = nextExecutionKey(run, stepId);
  run.activeStep = {
    stepId,
    attempt: 1,
    startedAt,
    executionKey: stepKey,
    parallel: {
      mode: step.mode,
      branches: Object.fromEntries(
        step.branches.map((branch) => [
          branch.id,
          { branchId: branch.id, status: "starting" as const, attempt: 1, startedAt, executionKey: branchExecutionKey(stepKey, branch.id) },
        ]),
      ),
    },
  };
  run.status = "running";
  delete run.nextWakeAt;
  saveRun(run);
  notifyRunUpdated(run);

  await Promise.all(step.branches.map((branch) => spawnParallelBranch(runId, stepId, branch)));
  await enqueueRun(runId, () => resolveParallelIfReady(runId, stepId));
}

/**
 * Start one branch session of an already-persisted parallel step. Split out of
 * startParallelStep so restart recovery can spawn just the branches whose
 * execution keys never produced a session.
 */
async function spawnParallelBranch(runId: string, stepId: string, branch: ParallelAgentBranch): Promise<void> {
  // The attempt this spawn is for, read before anything awaits: a failure
  // that settles after the step moved on (or re-entered itself, with the
  // same step and branch ids) must not land on a later attempt's branch.
  const executionKey = mustGetRun(runId).activeStep?.parallel?.branches[branch.id]?.executionKey;
  let prompt: string;
  try {
    prompt = interpolate(branch.prompt, buildRunContext(mustGetRun(runId)));
  } catch (err: any) {
    markParallelBranchSpawnFailure(runId, stepId, branch.id, executionKey, `template failed: ${err.message}`);
    return;
  }
  const instructions =
    (branch.outputs?.length
      ? `\n\nWhen you are done, you MUST call the complete_job_step tool with an "outputs" object containing: ${branch.outputs.join(", ")}.`
      : `\n\nWhen you are done, call the complete_job_step tool with a short summary (and any useful outputs).`) +
    ` You are branch "${branch.id}" of parallel step "${stepId}".` +
    (mustGetRun(runId).title ? "" : ` This run has no title yet — call the set_job_run_title tool early with a short title specific to this run.`);
  try {
    await spawnStepSession(runId, stepId, prompt + instructions, { step: branch, branchId: branch.id });
  } catch (err: any) {
    markParallelBranchSpawnFailure(runId, stepId, branch.id, executionKey, `spawn failed: ${err.message}`);
  }
}

/**
 * Mark a branch failed because its spawn did. `executionKey` is the key the
 * spawn was made under; the failure is dropped unless the branch record still
 * carries it (a pre-execution-key branch, with none, keeps the step-id check).
 */
function markParallelBranchSpawnFailure(runId: string, stepId: string, branchId: string, executionKey: string | undefined, detail: string): void {
  const run = getRun(runId);
  if (!run || run.activeStep?.stepId !== stepId) return;
  const branch = run.activeStep.parallel?.branches[branchId];
  if (!branch || isBranchTerminal(branch.status)) return;
  if (branch.executionKey !== executionKey) {
    log.info(`Run ${runId}: dropping a spawn failure of step "${stepId}" branch "${branchId}" from superseded attempt ${executionKey ?? "(no key)"}`);
    return;
  }
  branch.status = "failed";
  branch.endedAt = new Date().toISOString();
  branch.detail = detail;
  appendHistory(run, {
    stepId,
    branchId,
    stepType: "agent",
    attempt: branch.attempt,
    startedAt: branch.startedAt,
    endedAt: branch.endedAt,
    result: "error",
    detail,
  });
  void enqueueRun(runId, () => resolveParallelIfReady(runId, stepId));
}

// ── Step completion handling ────────────────────────────────────────

async function handleStepSessionEnd(runId: string, stepId: string, chatId: string, branchId?: string): Promise<void> {
  const sessionError = sessionErrors.get(chatId);
  sessionErrors.delete(chatId);
  const run = getRun(runId);
  if (!run || TERMINAL_JOB_RUN_STATUSES.has(run.status) || run.status === "paused") return;

  if (branchId) {
    await handleParallelBranchSessionEnd(runId, stepId, branchId, chatId, sessionError);
    return;
  }

  if (run.activeStep?.stepId !== stepId || run.activeStep.chatId !== chatId) return;

  const step = findStep(run, stepId);
  if (!step) {
    failRun(run, `Active step "${stepId}" no longer exists in definition`);
    return;
  }

  const result = run.activeStep.pendingResult;
  const startedAt = run.activeStep.startedAt;
  const attempt = run.activeStep.attempt;

  switch (step.type) {
    case "agent": {
      const outputs = result?.outputs;
      const missing = (step.outputs ?? []).filter((key) => outputs?.[key] === undefined);
      // A result the session reported before erroring still stands; an error
      // with nothing reported is the session failing, whatever outputs it owed.
      const errored = sessionError !== undefined && !result;
      if (errored || missing.length > 0 || (step.outputs?.length && !outputs)) {
        const reason = errored ? sessionErrorReason(sessionError) : `did not report required output(s): ${missing.join(", ") || step.outputs!.join(", ")}`;
        if (step.retry && attempt < step.retry.attempts) {
          scheduleRetry(run, step, attempt, reason);
        } else {
          appendHistory(run, {
            stepId,
            stepType: "agent",
            attempt,
            startedAt,
            endedAt: new Date().toISOString(),
            chatId,
            result: "error",
            detail: reason,
          });
          failRun(run, `Agent step "${stepId}" ${reason}`);
        }
        return;
      }
      const finalOutputs = outputs ?? { _final: readFinalAssistantText(chatId) };
      appendHistory(run, {
        stepId,
        stepType: "agent",
        attempt,
        startedAt,
        endedAt: new Date().toISOString(),
        chatId,
        result: outputs ? "completed" : "completed_unstructured",
        outputs: finalOutputs,
        ...(result?.summary && { detail: result.summary }),
      });
      enterStep(run, resolveNext(run, step), 0);
      return;
    }

    case "poll": {
      const verdict = result?.verdict;
      if (verdict === "done") {
        const missing = (step.outputs ?? []).filter((key) => result?.outputs?.[key] === undefined);
        if (missing.length > 0) {
          failRun(run, `Poll step "${stepId}" reported done but missing output(s): ${missing.join(", ")}`);
          return;
        }
        appendHistory(run, {
          stepId,
          stepType: "poll",
          attempt,
          startedAt,
          endedAt: new Date().toISOString(),
          chatId,
          result: "done",
          ...(result?.outputs && { outputs: result.outputs }),
          ...(result?.summary && { detail: result.summary }),
        });
        enterStep(run, resolveNext(run, step), 0);
        return;
      }
      appendHistory(run, {
        stepId,
        stepType: "poll",
        attempt,
        startedAt,
        endedAt: new Date().toISOString(),
        chatId,
        result: "not_yet",
        ...(result?.summary && { detail: result.summary }),
        ...(!verdict && {
          detail:
            sessionError !== undefined
              ? `checker ${sessionErrorReason(sessionError)} — treating as not_yet`
              : "checker did not call complete_job_step — treating as not_yet",
        }),
      });
      if (attempt >= step.maxAttempts) {
        routeTimeout(run, step, `Poll step "${stepId}" exhausted maxAttempts (${step.maxAttempts})`);
        return;
      }
      run.status = "sleeping";
      run.nextWakeAt = new Date(Date.now() + step.intervalMinutes * 60_000).toISOString();
      run.activeStep = { stepId, attempt: attempt + 1, startedAt: new Date().toISOString() };
      saveRun(run);
      notifyRunUpdated(run);
      armWakeTimer(run);
      return;
    }

    case "notify": {
      appendHistory(run, {
        stepId,
        stepType: "notify",
        attempt,
        startedAt,
        endedAt: new Date().toISOString(),
        chatId,
        // A notifier that errored before reporting anything most likely never
        // delivered — record that rather than "notified". Non-blocking either way.
        ...(sessionError !== undefined && !result
          ? { result: "error" as const, detail: sessionErrorReason(sessionError) }
          : { result: "notified" as const, ...(result?.summary && { detail: result.summary }) }),
      });
      enterStep(run, resolveNext(run, step), 0);
      return;
    }

    default:
      return;
  }
}

async function handleParallelBranchSessionEnd(runId: string, stepId: string, branchId: string, chatId: string, sessionError?: string): Promise<void> {
  const run = getRun(runId);
  if (!run || TERMINAL_JOB_RUN_STATUSES.has(run.status) || run.status === "paused") return;
  if (run.activeStep?.stepId !== stepId) return;
  const step = findStep(run, stepId) as ParallelJobStep | undefined;
  if (!step || step.type !== "parallel") return;
  const activeBranch = run.activeStep.parallel?.branches[branchId];
  if (!activeBranch || activeBranch.chatId !== chatId || isBranchTerminal(activeBranch.status)) return;
  const branchDef = step.branches.find((b) => b.id === branchId);
  if (!branchDef) return;

  const result = activeBranch.pendingResult;
  const outputs = result?.outputs;
  const missing = (branchDef.outputs ?? []).filter((key) => outputs?.[key] === undefined);
  const endedAt = new Date().toISOString();
  const errored = sessionError !== undefined && !result;
  if (errored || missing.length > 0 || (branchDef.outputs?.length && !outputs)) {
    const reason = errored ? sessionErrorReason(sessionError) : `did not report required output(s): ${missing.join(", ") || branchDef.outputs!.join(", ")}`;
    activeBranch.status = "failed";
    activeBranch.endedAt = endedAt;
    activeBranch.detail = reason;
    appendHistory(run, {
      stepId,
      branchId,
      stepType: "agent",
      attempt: activeBranch.attempt,
      startedAt: activeBranch.startedAt,
      endedAt,
      chatId,
      result: "error",
      detail: reason,
    });
  } else {
    const finalOutputs = outputs ?? { _final: readFinalAssistantText(chatId) };
    activeBranch.status = "completed";
    activeBranch.endedAt = endedAt;
    activeBranch.outputs = finalOutputs;
    activeBranch.detail = result?.summary;
    appendHistory(run, {
      stepId,
      branchId,
      stepType: "agent",
      attempt: activeBranch.attempt,
      startedAt: activeBranch.startedAt,
      endedAt,
      chatId,
      result: outputs ? "completed" : "completed_unstructured",
      outputs: finalOutputs,
      ...(result?.summary && { detail: result.summary }),
    });
  }
  await resolveParallelIfReady(runId, stepId);
}

async function resolveParallelIfReady(runId: string, stepId: string): Promise<void> {
  const run = getRun(runId);
  if (!run || TERMINAL_JOB_RUN_STATUSES.has(run.status) || run.status === "paused") return;
  if (run.activeStep?.stepId !== stepId || !run.activeStep.parallel) return;
  const step = findStep(run, stepId) as ParallelJobStep | undefined;
  if (!step || step.type !== "parallel") return;
  const branches = run.activeStep.parallel.branches;
  const branchList = Object.values(branches);
  const completed = branchList.filter((b) => b.status === "completed");
  const failed = branchList.filter((b) => b.status === "failed");
  const terminal = branchList.filter((b) => isBranchTerminal(b.status));

  if (step.mode === "race") {
    // A winnerBranchId already on the record does NOT mean the step resolved:
    // it is set in memory here and then persisted by the first loser's
    // appendHistory, several writes before enterStep runs. A crash in that gap
    // comes back with a winner recorded, every branch terminal, and the step
    // still sitting on activeStep — and neither leg below used to fire
    // (`!winnerBranchId` is false, `completed.length === 0` is false), so the
    // run hung. Resume from the recorded winner instead; the block re-runs
    // harmlessly because already-cancelled losers are skipped and the step's
    // own history entry is appended at most once.
    const recordedWinnerId = run.activeStep.parallel.winnerBranchId;
    const winner = recordedWinnerId ? branchList.find((b) => b.branchId === recordedWinnerId) : completed[0];
    if (winner) {
      run.activeStep.parallel.winnerBranchId = winner.branchId;
      const now = new Date().toISOString();
      for (const loser of branchList) {
        if (loser.branchId === winner.branchId || isBranchTerminal(loser.status)) continue;
        if (loser.chatId) chatToStep.delete(loser.chatId);
      }
      for (const loser of branchList) {
        if (loser.branchId === winner.branchId || isBranchTerminal(loser.status)) continue;
        if (loser.chatId && deps().getActiveSession(loser.chatId)) deps().stopSession(loser.chatId);
        loser.status = "cancelled";
        loser.endedAt = now;
        loser.detail = `superseded by winning branch "${winner.branchId}"`;
        appendHistory(run, {
          stepId,
          branchId: loser.branchId,
          stepType: "agent",
          attempt: loser.attempt,
          startedAt: loser.startedAt,
          endedAt: now,
          ...(loser.chatId && { chatId: loser.chatId }),
          result: "cancelled",
          detail: loser.detail,
        });
      }
      const outputs = { _winner: winner.branchId, _winnerOutputs: winner.outputs ?? {}, [winner.branchId]: winner.outputs ?? {} };
      // The crash could equally have landed between this append and the
      // enterStep below, in which case the entry is already on disk.
      if (!hasParallelStepEntry(run, stepId)) {
        appendHistory(run, {
          stepId,
          stepType: "parallel",
          attempt: run.activeStep.attempt,
          startedAt: run.activeStep.startedAt,
          endedAt: now,
          result: "completed",
          outputs,
        });
      }
      enterStep(run, resolveNext(run, step), 0);
      return;
    }
    if (terminal.length === branchList.length && completed.length === 0) {
      const now = new Date().toISOString();
      appendHistory(run, {
        stepId,
        stepType: "parallel",
        attempt: run.activeStep.attempt,
        startedAt: run.activeStep.startedAt,
        endedAt: now,
        result: "error",
        outputs: Object.fromEntries(branchList.map((b) => [b.branchId, b.outputs ?? {}])),
        detail: `all race branches failed: ${failed.map((b) => b.branchId).join(", ")}`,
      });
      routeParallelFailure(run, step, `Parallel race step "${stepId}" had no successful branch`);
    }
    return;
  }

  if (terminal.length !== branchList.length) return;
  const now = new Date().toISOString();
  const outputs = Object.fromEntries(branchList.map((b) => [b.branchId, b.outputs ?? {}]));
  if (failed.length === 0) {
    appendHistory(run, {
      stepId,
      stepType: "parallel",
      attempt: run.activeStep.attempt,
      startedAt: run.activeStep.startedAt,
      endedAt: now,
      result: "completed",
      outputs,
    });
    enterStep(run, resolveNext(run, step), 0);
  } else {
    appendHistory(run, {
      stepId,
      stepType: "parallel",
      attempt: run.activeStep.attempt,
      startedAt: run.activeStep.startedAt,
      endedAt: now,
      result: "error",
      outputs,
      detail: `failed branch(es): ${failed.map((b) => b.branchId).join(", ")}`,
    });
    routeParallelFailure(run, step, `Parallel all step "${stepId}" failed branch(es): ${failed.map((b) => b.branchId).join(", ")}`);
  }
}

/** Route a failed/timed-out step via the given target (default: fail). */
function routeStepFailure(run: JobRun, onFailure: string | undefined, message: string, syncDepth = 0): void {
  const target = onFailure ?? JOB_TARGET_FAIL;
  if (target === JOB_TARGET_FAIL) {
    failRun(run, message);
  } else {
    log.info(`Run ${run.runId}: ${message} → continuing at "${target}"`);
    run.status = "running";
    enterStep(run, target, syncDepth + 1);
  }
}

function routeParallelFailure(run: JobRun, step: ParallelJobStep, message: string): void {
  routeStepFailure(run, step.onFailure, message);
}

function isBranchTerminal(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Whether this parallel step attempt already wrote its summary history entry.
 * `activeStep.startedAt` identifies the attempt: it is stamped fresh on every
 * entry, so a loop re-entry of the same step does not match the previous one's
 * entry. Only consulted on the resume-a-half-resolved-race path.
 */
function hasParallelStepEntry(run: JobRun, stepId: string): boolean {
  const startedAt = run.activeStep?.startedAt;
  return run.history.some((h) => h.stepId === stepId && h.stepType === "parallel" && !h.branchId && h.startedAt === startedAt);
}

function scheduleRetry(run: JobRun, step: AgentJobStep, failedAttempt: number, reason: string): void {
  const backoff = (step.retry?.backoffSeconds ?? 30) * 1000;
  appendHistory(run, {
    stepId: step.id,
    stepType: "agent",
    attempt: failedAttempt,
    startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
    endedAt: new Date().toISOString(),
    ...(run.activeStep?.chatId && { chatId: run.activeStep.chatId }),
    result: "error",
    detail: `${reason} — retrying (attempt ${failedAttempt + 1}/${step.retry!.attempts})`,
  });
  run.status = "sleeping";
  run.nextWakeAt = new Date(Date.now() + backoff).toISOString();
  run.activeStep = { stepId: step.id, attempt: failedAttempt + 1, startedAt: new Date().toISOString() };
  saveRun(run);
  notifyRunUpdated(run);
  armWakeTimer(run);
  log.warn(`Run ${run.runId}: step "${step.id}" attempt ${failedAttempt} failed (${reason}) — retry in ${backoff / 1000}s`);
}

// ── Waits: timers and events ────────────────────────────────────────

function armWakeTimer(run: JobRun): void {
  clearWakeTimer(run);
  if (!run.nextWakeAt) return;
  const delay = Math.max(0, new Date(run.nextWakeAt).getTime() - Date.now());
  // setTimeout caps at ~24.8 days; re-arm in slices for very long waits.
  const slice = Math.min(delay, 2_000_000_000);
  const timer = setTimeout(() => {
    timers.delete(run.runId);
    const fresh = getRun(run.runId);
    if (!fresh || !fresh.nextWakeAt) return;
    if (new Date(fresh.nextWakeAt).getTime() > Date.now() + 1000) {
      armWakeTimer(fresh);
      return;
    }
    onWake(fresh);
  }, slice);
  timer.unref?.();
  timers.set(run.runId, timer);
}

function clearWakeTimer(run: JobRun): void {
  const timer = timers.get(run.runId);
  if (timer) {
    clearTimeout(timer);
    timers.delete(run.runId);
  }
}

function onWake(run: JobRun): void {
  const step = run.currentStepId ? findStep(run, run.currentStepId) : undefined;
  if (!step) return;
  delete run.nextWakeAt;

  switch (run.status) {
    case "sleeping":
      if (step.type === "poll") {
        void startPollAttempt(run.runId, step.id, run.activeStep?.attempt ?? 1);
      } else if (step.type === "agent") {
        void startAgentAttempt(run.runId, step.id, run.activeStep?.attempt ?? 1);
      }
      break;
    case "waiting_approval": {
      const approval = step as ApprovalJobStep;
      appendHistory(run, {
        stepId: step.id,
        stepType: "approval",
        attempt: 1,
        startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
        endedAt: new Date().toISOString(),
        result: "timeout",
        detail: `No response within ${approval.timeoutHours}h`,
      });
      if (run.activeStep) delete run.activeStep.approvalGate;
      const timeoutMessage = `Approval step "${step.id}" timed out after ${approval.timeoutHours}h`;
      if ((approval.onTimeout ?? JOB_TARGET_FAIL) !== JOB_TARGET_FAIL && !definitionHasOperatorGateRoutes(run.definition)) {
        // A timer may only continue past a gate the operator wrote. Anything
        // else would let a job written by an agent approve itself by waiting.
        warnGateRouteIgnored(run);
        failRun(run, `${timeoutMessage}; its onTimeout route was not followed because the job was not last saved by the user in Callboard`);
      } else {
        routeTimeout(run, approval, timeoutMessage);
      }
      break;
    }
    case "waiting_event": {
      unregisterEphemeralEventListener(`job-run:${run.runId}`);
      const wait = step as Extract<JobStep, { type: "wait_event" }>;
      appendHistory(run, {
        stepId: step.id,
        stepType: "wait_event",
        attempt: 1,
        startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
        endedAt: new Date().toISOString(),
        result: "timeout",
        detail: `No matching event within ${wait.timeoutMinutes}m`,
      });
      routeTimeout(run, wait, `wait_event step "${step.id}" timed out after ${wait.timeoutMinutes}m`);
      break;
    }
    case "waiting_child": {
      const subJob = step as SubJobStep;
      const childRunId = run.activeStep?.childRunId;
      if (childRunId) {
        const child = getRun(childRunId);
        if (child && !TERMINAL_JOB_RUN_STATUSES.has(child.status)) {
          try {
            cancelRun(childRunId);
          } catch (err: any) {
            log.warn(`Run ${run.runId}: failed to cancel timed-out child run ${childRunId}: ${err.message}`);
          }
        }
      }
      appendHistory(run, {
        stepId: step.id,
        stepType: "job",
        attempt: run.activeStep?.attempt ?? 1,
        startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
        endedAt: new Date().toISOString(),
        ...(childRunId && { childRunId }),
        result: "timeout",
        detail: `Child run did not finish within ${subJob.timeoutHours}h`,
      });
      routeSubJobExit(run, subJob, subJob.onTimeout, `Job step "${step.id}" timed out after ${subJob.timeoutHours}h`, 0);
      break;
    }
  }
}

/** Definitions already warned about by {@link warnGateRouteIgnored} (`jobId@version`). */
const gateRouteWarned = new Set<string>();

/** Once per definition version: say why a gate timeout failed instead of routing, and how to fix it. */
function warnGateRouteIgnored(run: JobRun): void {
  const key = `${run.definition.id}@${run.definition.version}`;
  if (gateRouteWarned.has(key)) return;
  gateRouteWarned.add(key);
  log.warn(
    `Job "${run.definition.id}" (version ${run.definition.version}): an approval step's onTimeout route was not followed and run ${run.runId} failed, ` +
      `because the job was not last saved by the user in Callboard (a job last written by an agent, a chat or an API key, or created through the API ` +
      `before this check existed, counts as not saved). If the route is intended, open the job in Settings → Jobs and save it.`,
  );
}

/** Route an exhausted/timed-out step via its onTimeout target (default: fail). */
function routeTimeout(run: JobRun, step: JobStep & { onTimeout?: string }, message: string): void {
  routeStepFailure(run, step.onTimeout, message);
}

/** Whose regex budget a run's wait_event filter spends: the agent it runs as or that created it, else its creator. */
function waitEventOwner(run: JobRun): string {
  const def = run.definition;
  const alias = def.principal?.agentAlias ?? (def.createdBy?.kind === "agent" ? def.createdBy.ref : undefined);
  return alias ? agentOwner(alias) : `job-creator:${def.createdBy?.kind ?? "operator"}:${def.createdBy?.ref ?? ""}`;
}

/**
 * Register the run's wait_event listener. The filter is checked again here,
 * because a definition saved before filters were validated can still be
 * spawned or resumed: an unusable one fails the run with the reason rather
 * than leaving it waiting for an event it can never safely match. Returns
 * false when the run was failed.
 */
function listenForWaitEvent(run: JobRun, step: Extract<JobStep, { type: "wait_event" }>): boolean {
  const problems = validateTriggerFilter(step.filter);
  if (problems.length > 0) {
    failWaitEventStep(run.runId, step.id, `wait_event step "${step.id}" has an unusable filter: ${problems.join("; ")}`);
    return false;
  }
  registerEphemeralEventListener(`job-run:${run.runId}`, step.filter, (event) => onWaitEventMatch(run.runId, event.source, event.eventType, event.data), {
    owner: waitEventOwner(run),
    onRegexTimeouts: (reason) => failWaitEventStep(run.runId, step.id, `wait_event step "${step.id}" stopped listening: ${reason}`),
  });
  return true;
}

/** End a wait_event step that can no longer match: record why, and fail the run. */
function failWaitEventStep(runId: string, stepId: string, message: string): void {
  unregisterEphemeralEventListener(`job-run:${runId}`);
  const run = getRun(runId);
  if (!run || run.status !== "waiting_event" || run.currentStepId !== stepId) return;
  appendHistory(run, {
    stepId,
    stepType: "wait_event",
    attempt: 1,
    startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
    endedAt: new Date().toISOString(),
    result: "failed",
    detail: message,
  });
  failRun(run, message);
}

function onWaitEventMatch(runId: string, source: string, eventType: string, data: unknown): void {
  unregisterEphemeralEventListener(`job-run:${runId}`);
  const run = getRun(runId);
  if (!run || run.status !== "waiting_event") return;
  const step = findStep(run, run.currentStepId!);
  if (!step || step.type !== "wait_event") return;

  clearWakeTimer(run);
  delete run.nextWakeAt;
  appendHistory(run, {
    stepId: step.id,
    stepType: "wait_event",
    attempt: 1,
    startedAt: run.activeStep?.startedAt ?? new Date().toISOString(),
    endedAt: new Date().toISOString(),
    result: "event_received",
    outputs: { source, eventType, data },
  });
  log.info(`Run ${runId}: wait_event step "${step.id}" matched ${source}:${eventType}`);
  run.status = "running";
  enterStep(run, resolveNext(run, step), 0);
}

// ── Terminal transitions ────────────────────────────────────────────

function finishRun(run: JobRun, status: "succeeded" | "cancelled"): void {
  clearWakeTimer(run);
  unregisterEphemeralEventListener(`job-run:${run.runId}`);
  run.status = status;
  run.currentStepId = status === "succeeded" ? null : run.currentStepId;
  if (status === "succeeded" && run.definition.outputs) {
    const { outputs, omitted } = resolveRunOutputs(run);
    run.outputs = outputs;
    if (omitted.length > 0) log.warn(`Run ${run.runId}: run output(s) did not resolve and were omitted: ${omitted.join(", ")}`);
  }
  delete run.activeStep;
  delete run.nextWakeAt;
  run.endedAt = new Date().toISOString();
  saveRun(run);
  notifyRunUpdated(run);
  log.info(`Run ${run.runId}: ${status}`);
  notifyParentOfChildEnd(run);
}

function failRun(run: JobRun, error: string): void {
  clearWakeTimer(run);
  unregisterEphemeralEventListener(`job-run:${run.runId}`);
  run.status = "failed";
  run.error = error;
  delete run.nextWakeAt;
  run.endedAt = new Date().toISOString();
  saveRun(run);
  notifyRunUpdated(run);
  log.warn(`Run ${run.runId}: failed — ${error}`);
  notifyParentOfChildEnd(run);
}

// ── Helpers

/**
 * Remember the `error` a step session ends on (see {@link sessionErrors}). The
 * chat id is only known once `chat_created` arrives; an error before that
 * already rejects the spawn through awaitChatCreated. Detaches on the run's
 * terminal event so the listener doesn't outlive the session.
 */
function captureSessionError(emitter: EventEmitter): void {
  let chatId: string | undefined;
  const onEvent = (event: { type?: string; chatId?: string; content?: string }) => {
    if (event.type === "chat_created" && event.chatId) {
      chatId = event.chatId;
    } else if (event.type === "error") {
      if (chatId) sessionErrors.set(chatId, event.content || "The session ended with an error.");
      emitter.off("event", onEvent);
    } else if (event.type === "done") {
      emitter.off("event", onEvent);
    }
  };
  emitter.on("event", onEvent);
}

/** Test-only: how many captured session errors are waiting to be harvested. */
export function sessionErrorCountForTesting(): number {
  return sessionErrors.size;
}

function sessionErrorReason(error: string): string {
  return `session ended with an error: ${error}`;
}

function enqueueRun(runId: string, work: () => void | Promise<void>): Promise<void> {
  const previous = runQueues.get(runId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(work)
    .finally(() => {
      if (runQueues.get(runId) === next) runQueues.delete(runId);
    });
  runQueues.set(runId, next);
  return next;
}

function activeChatIds(run: JobRun): string[] {
  const ids: string[] = [];
  if (run.activeStep?.chatId) ids.push(run.activeStep.chatId);
  for (const branch of Object.values(run.activeStep?.parallel?.branches ?? {})) {
    if (branch.chatId) ids.push(branch.chatId);
  }
  return ids;
}

function mustGetRun(runId: string): JobRun {
  const run = getRun(runId);
  if (!run) throw new JobNotFoundError(`Job run "${runId}" not found`);
  return run;
}

function appendHistory(run: JobRun, entry: JobRunHistoryEntry): void {
  run.history.push(entry);
  saveRun(run);
}

/** Bump the metadata version so polling UIs refetch; tag the step chat when known. */
function notifyRunUpdated(run: JobRun): void {
  for (const chatId of activeChatIds(run)) {
    sessionRegistry.notifyMetadata(chatId, { jobRunId: run.runId, jobRunStatus: run.status });
  }
  syncApprovalSignal(run);
}

/**
 * Push a run's arrival at, or release from, `waiting_approval` to the sidebar.
 *
 * The loop above cannot carry this. It walks `activeChatIds`, which reads
 * `run.activeStep.chatId`, and an approval step never has one — `enterStep`
 * sets a chatId only when it spawns a session. So on the way *into*
 * `waiting_approval` that loop iterates an empty list, `metadataVersion` never
 * increments, and an idle sidebar issues no request at all (its 15s poll is
 * gated on there being a live session). The badge would then appear only if
 * something unrelated happened to wake the client — which, with `notify` on,
 * the advisory notifier's own `session_started` incidentally does, and with
 * `notify: false` nothing does. The same silence runs in reverse after you
 * approve, leaving rows insisting they still need you.
 *
 * Clearing the listing caches is the other half of one fix: the bump makes
 * the client ask, and this makes the answer describe the transition instead of
 * a response computed up to a TTL before it. Both listings carry the approval
 * signal's consequences, so both are cleared — see services/list-caches.ts.
 *
 * Deliberately scoped to approvals. `notifyRunUpdated` being chatId-scoped
 * drops every other session-less transition too (gate, sleep-wake, terminal);
 * that is a real and separate bug, not this one.
 */
function syncApprovalSignal(run: JobRun): void {
  const announced = isApprovalAnnounced(run.runId);
  if (run.status === "waiting_approval") {
    const chatId = latestRunChatId(run);
    // Defensive: as the code stands the representative cannot move while a run
    // is parked. The only session spawned during an approval is the notifier,
    // and it is advisory — spawnStepSession skips the activeStep.chatId write
    // for advisory sessions, and the session_stopped listener returns before
    // appending history — so neither input to latestRunChatId can change here.
    if (announced && announcedApprovalChat(run.runId) === chatId) return;
    markApprovalParked(run.runId, chatId);
    announceApprovalChange(run, chatId);
    return;
  }
  if (!announced) return;
  const parkedChatId = announcedApprovalChat(run.runId);
  clearApprovalParked(run.runId);
  announceApprovalChange(run, parkedChatId ?? latestRunChatId(run));
}

function announceApprovalChange(run: JobRun, chatId: string | undefined): void {
  clearListCaches();
  if (chatId) sessionRegistry.notifyMetadata(chatId, { jobRunId: run.runId, jobRunStatus: run.status });
}

/** Last assistant text from a step chat — the unstructured-output fallback. */
export function readFinalAssistantText(chatId: string): string {
  try {
    const chat = findChat(chatId, false);
    if (!chat) return "";
    const meta = parseChatMetadata(chat.metadata);
    const sessionIds: string[] = meta.session_ids || [];
    if (!sessionIds.includes(chat.session_id)) sessionIds.push(chat.session_id);

    for (const sid of [...sessionIds].reverse()) {
      const messages = readChatSessionMessages(chat, [sid]);
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.type === "text" && msg.role === "assistant" && msg.content) return msg.content;
      }
    }
  } catch (err: any) {
    log.warn(`readFinalAssistantText(${chatId}) failed: ${err.message}`);
  }
  return "";
}
