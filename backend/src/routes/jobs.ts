import { assertJobReasoningEfforts } from "../services/job-reasoning-validation.js";
import { apiProfileNamesById } from "../services/api-profile-choice.js";
import { Router } from "express";
import type { Request, Response } from "express";
import type { JobRun, JobRunStatus } from "shared";
import {
  listJobs,
  getJob,
  createJob,
  updateJob,
  deleteJob,
  listRuns,
  getRun,
  exportJobEnvelope,
  importJobDefinition,
  JobValidationError,
  JobImportConflictError,
  JobNotFoundError,
  JobConflictError,
} from "../services/job-store.js";
import {
  spawnJobRun,
  respondToApproval,
  cancelRun,
  pauseRun,
  resumeRun,
  retryRunStep,
  ensureApprovalGate,
  JobApprovalForbiddenError,
} from "../services/job-runner.js";
import { issueApprovalToken, verifyApprovalToken } from "../services/job-approval-token.js";
import { controlOriginError } from "../auth.js";
import { createLogger } from "../utils/logger.js";
import { DEFAULT_SPACE_ID } from "shared";
import { jobSpaceRefusal } from "../services/job-space-scope.js";

const log = createLogger("jobs-route");

/** Did a logged-in operator, rather than a bearer API key, send this request? */
const isOperatorSession = (res: Response) => res.locals.authMethod === "session";

/**
 * Why an API key may not write or spawn `def`, or null: a run with no root
 * card would land (by `defaults.spaceId` or a step's folder rules) in a
 * space that leaves out an app plugin, and so its hooks, that the default
 * space has, or `defaults.spaceId` names no live space (job-space-scope.ts).
 * As on the spaces routes (routes/spaces.ts), a logged-in session may.
 * `existing`: the job as stored, whose landing spaces stand.
 */
function jobSpaceApiRefusal(res: Response, def: unknown, existing?: unknown): string | null {
  if (isOperatorSession(res)) return null;
  return jobSpaceRefusal(def, DEFAULT_SPACE_ID, existing);
}
const refuseSpace = (res: Response, why: string) => res.status(403).json({ error: `Refused for an API key: ${why} A logged-in session can.` });

/**
 * A run as this caller may see it: a logged-in browser session waiting on a
 * gate also gets the token that answers it, so a gate re-opened by a resume,
 * a retry or a decision can be answered with the very next click.
 */
function runForCaller(run: JobRun, res: Response): JobRun {
  const approvalToken = isOperatorSession(res) ? issueApprovalToken(ensureApprovalGate(run)) : undefined;
  if (!approvalToken) return run;
  res.setHeader("Cache-Control", "no-store");
  return { ...run, approvalToken };
}

export const jobsRouter = Router();

/**
 * Map a job-store/job-runner error to a status by its type. Anything untyped —
 * including a `TypeError` whose message happens to say "is not" — is a 500.
 */
function sendError(res: Response, err: any): void {
  if (err instanceof JobValidationError) {
    res.status(400).json({ error: err.message, errors: err.errors });
  } else if (err instanceof JobNotFoundError) {
    res.status(404).json({ error: err.message });
  } else if (err instanceof JobApprovalForbiddenError) {
    res.status(403).json({ error: err.message });
  } else if (err instanceof JobConflictError) {
    res.status(409).json({ error: err.message });
  } else {
    res.status(500).json({ error: err.message || "Internal error" });
  }
}

// ── Runs (registered before /:id so "runs" isn't matched as a job id) ──

// List runs, optionally filtered
jobsRouter.get("/runs", (req: Request, res: Response): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'List job runs'
  const { jobId, status, limit } = req.query;
  res.json({
    runs: listRuns({
      jobId: typeof jobId === "string" ? jobId : undefined,
      status: typeof status === "string" ? (status as JobRunStatus) : undefined,
      limit: typeof limit === "string" ? Number(limit) : undefined,
    }),
  });
});

// Get a single run (full state, including frozen definition and history)
jobsRouter.get("/runs/:runId", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Get a job run'
  const run = getRun(req.params.runId);
  if (!run) {
    res.status(404).json({ error: "Job run not found" });
    return;
  }
  // Only a logged-in browser session gets the token that answers the gate.
  res.json({ run: runForCaller(run, res) });
});

/**
 * Approve or reject a run waiting at an approval step. This is the one place a
 * gate is decided as the operator, so it requires all of: a cookie session
 * (never a bearer key), a same-origin browser request, and the approval token
 * from that session's `GET` of the run, which binds the decision to this run,
 * step and gate instance and is spent by it. Agents can only reject, through
 * their own tool, where rejecting fails the run.
 */
jobsRouter.post("/runs/:runId/approval", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Approve or reject a run waiting at an approval step (logged-in browser session only)'
  const { decision, comment, approvalToken } = req.body ?? {};
  if (decision !== "approve" && decision !== "reject") {
    res.status(400).json({ error: 'decision must be "approve" or "reject"' });
    return;
  }
  if (!isOperatorSession(res)) {
    log.warn(`Refused a ${res.locals.authMethod ?? "unauthenticated"} attempt to ${decision} run ${req.params.runId}`);
    res.status(403).json({ error: "Job approvals can only be decided by the user, logged in to Callboard in the browser — not with an API key." });
    return;
  }
  const originError = controlOriginError(req);
  if (originError) {
    log.warn(`Refused a cross-origin attempt to ${decision} run ${req.params.runId}`);
    res.status(403).json({ error: "Job approvals require a same-origin browser session." });
    return;
  }
  const run = getRun(req.params.runId);
  if (!run) {
    res.status(404).json({ error: "Job run not found" });
    return;
  }
  if (run.status === "waiting_approval") {
    const check = verifyApprovalToken(run, approvalToken);
    if (!check.ok) {
      // Never log the token itself.
      log.warn(`Refused an approval decision on run ${run.runId}: token ${check.reason}`);
      res.status(409).json({
        error: "This approval request has changed or expired. Review the run again and decide once more.",
        code: "approval_token_stale",
      });
      return;
    }
  }
  try {
    const decided = respondToApproval(run.runId, decision, typeof comment === "string" ? comment : undefined, "ui", "operator");
    res.json({ run: runForCaller(decided, res) });
  } catch (err: any) {
    sendError(res, err);
  }
});

jobsRouter.post("/runs/:runId/cancel", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Cancel a job run'
  try {
    res.json({ run: runForCaller(cancelRun(req.params.runId), res) });
  } catch (err: any) {
    sendError(res, err);
  }
});

jobsRouter.post("/runs/:runId/pause", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Pause a waiting/sleeping job run'
  try {
    res.json({ run: runForCaller(pauseRun(req.params.runId), res) });
  } catch (err: any) {
    sendError(res, err);
  }
});

jobsRouter.post("/runs/:runId/resume", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Resume a paused job run'
  try {
    res.json({ run: runForCaller(resumeRun(req.params.runId), res) });
  } catch (err: any) {
    sendError(res, err);
  }
});

jobsRouter.post("/runs/:runId/retry-step", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Retry the current step of a failed run'
  try {
    res.json({ run: runForCaller(retryRunStep(req.params.runId), res) });
  } catch (err: any) {
    sendError(res, err);
  }
});

// ── Definitions ─────────────────────────────────────────────────────

jobsRouter.get("/", (_req: Request, res: Response): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'List job definitions'
  // Profiles are stored by id; this names them for display.
  res.json({ jobs: listJobs(), apiProfileNames: apiProfileNamesById() });
});

jobsRouter.get("/:id", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Get a job definition'
  const job = getJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  res.json({ job, apiProfileNames: apiProfileNamesById() });
});

// Export a job definition as a downloadable envelope. The two-segment
// "/:id/export" is more specific than "GET /:id" so it is not shadowed.
jobsRouter.get("/:id/export", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Export a job definition as a downloadable envelope'
  const envelope = exportJobEnvelope(req.params.id);
  if (!envelope) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="${req.params.id}.job.json"`);
  res.send(JSON.stringify(envelope, null, 2));
});

jobsRouter.post("/", async (req: Request, res: Response): Promise<void> => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Create a job definition'
  try {
    await assertJobReasoningEfforts(req.body);
    const why = jobSpaceApiRefusal(res, req.body);
    if (why) {
      refuseSpace(res, why);
      return;
    }
    const job = createJob({ ...req.body, createdBy: { kind: "ui" } }, { gateRoutesByOperator: isOperatorSession(res) });
    res.status(201).json({ job });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Import a job definition from an export envelope or a bare definition.
// Single-segment "/import" does not collide with "POST /" or "POST /:id/spawn".
jobsRouter.post("/import", async (req: Request, res: Response): Promise<void> => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Import a job definition (envelope or bare definition)'
  try {
    const { mode, ...rest } = req.body ?? {};
    await assertJobReasoningEfforts(rest.job ?? rest);
    const why = jobSpaceApiRefusal(res, rest.job ?? rest);
    if (why) {
      refuseSpace(res, why);
      return;
    }
    const job = importJobDefinition(rest, { mode, createdBy: { kind: "api" }, gateRoutesByOperator: isOperatorSession(res) });
    res.status(201).json({ job });
  } catch (err: any) {
    if (err instanceof JobImportConflictError) {
      res.status(409).json({ error: err.message, conflict: { id: err.jobId } });
    } else if (err instanceof JobValidationError) {
      res.status(400).json({ error: err.message, errors: err.errors });
    } else {
      // Unknown-version / malformed-payload problems are client errors.
      res.status(400).json({ error: err.message || "Invalid import payload" });
    }
  }
});

jobsRouter.put("/:id", async (req, res): Promise<void> => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Update a job definition (full replacement, bumps version)'
  try {
    await assertJobReasoningEfforts(req.body);
    const why = jobSpaceApiRefusal(res, req.body, getJob(req.params.id) ?? undefined);
    if (why) {
      refuseSpace(res, why);
      return;
    }
    // The operator rewrote it: the job runs under the operator's authority again.
    // Only a logged-in operator's save lets its approval steps time out onward.
    res.json({ job: updateJob(req.params.id, req.body, { principal: null, gateRoutesByOperator: isOperatorSession(res) }) });
  } catch (err: any) {
    sendError(res, err);
  }
});

jobsRouter.delete("/:id", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Delete a job definition'
  if (!deleteJob(req.params.id)) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  res.json({ ok: true });
});

jobsRouter.post("/:id/spawn", (req, res): void => {
  // #swagger.tags = ['Jobs']
  // #swagger.summary = 'Spawn a run of a job'
  try {
    const inputs = req.body?.inputs && typeof req.body.inputs === "object" ? req.body.inputs : {};
    // No root card: the run lands where the job says (job-space-scope.ts).
    const job = getJob(req.params.id);
    const why = job && jobSpaceApiRefusal(res, job);
    if (why) {
      refuseSpace(res, why);
      return;
    }
    // A run spawned here has no chat context (the jobs page is not a
    // conversation), so it carries no rootChatId — matching the old model,
    // where it only had a cardId when one was explicitly attached. The old
    // `cardId` body param is ignored: run membership is now derived from the
    // spawning chat's lineage root, which this route does not have. Spawn
    // from a chat (spawn_job tool) to put the run on that chat's card.
    const run = spawnJobRun(req.params.id, inputs, undefined);
    res.status(201).json({ run });
  } catch (err: any) {
    sendError(res, err);
  }
});
