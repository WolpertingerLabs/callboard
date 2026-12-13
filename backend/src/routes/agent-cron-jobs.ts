import { apiProfileNamesById, prepareActionForSave } from "../services/api-profile-choice.js";
import { Router } from "express";
import type { Request, Response } from "express";
import { getAgent, getAgentWorkspacePath } from "../services/agent-file-service.js";
import { listCronJobs, getCronJob, createCronJob, updateCronJob, deleteCronJob } from "../services/agent-cron-jobs.js";
import { scheduleJobOrError, cancelJob } from "../services/cron-scheduler.js";
import { cronTimezone, prepareCronSchedule, updatedJobScheduleProblem } from "../services/cron-schedule.js";
import { executeAgent } from "../services/agent-executor.js";
import { createLogger } from "../utils/logger.js";
import type { CronJob, CronAction, QuietHours } from "shared";

const log = createLogger("cron-jobs-api");

export const agentCronJobsRouter = Router({ mergeParams: true });

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

function validateQuietHours(qh: QuietHours | undefined): string | null {
  if (!qh) return null;
  if (typeof qh.enabled !== "boolean") return "quietHours.enabled must be a boolean";
  if (qh.enabled) {
    if (!TIME_REGEX.test(qh.start) || !TIME_REGEX.test(qh.end)) {
      return "quietHours start/end must be in HH:MM format (00:00 - 23:59)";
    }
  }
  return null;
}

/** GET /api/agents/:alias/cron-jobs — list all cron jobs for this agent */
agentCronJobsRouter.get("/", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;

  const jobs = listCronJobs(alias);
  res.json({ jobs, apiProfileNames: apiProfileNamesById() });
});

/** GET /api/agents/:alias/cron-jobs/:jobId — get a single cron job */
agentCronJobsRouter.get("/:jobId", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const jobId = req.params.jobId as string;

  const job = getCronJob(alias, jobId);
  if (!job) {
    res.status(404).json({ error: "Cron job not found" });
    return;
  }

  res.json({ job, apiProfileNames: apiProfileNamesById() });
});

/** POST /api/agents/:alias/cron-jobs — create a new cron job */
agentCronJobsRouter.post("/", async (req: Request, res: Response): Promise<void> => {
  const alias = req.params.alias as string;

  const { name, schedule, type, description, action, status, quietHours, skipIfRunning } = req.body as Partial<CronJob>;

  if (!name || !schedule || !type || !description) {
    res.status(400).json({ error: "name, schedule, type, and description are required" });
    return;
  }

  const validTypes = ["one-off", "recurring", "indefinite"];
  if (!validTypes.includes(type)) {
    res.status(400).json({ error: `type must be one of: ${validTypes.join(", ")}` });
    return;
  }

  const preparedSchedule = prepareCronSchedule(schedule, cronTimezone(getAgent(alias)));
  if (!preparedSchedule.ok) {
    res.status(400).json({ error: preparedSchedule.error });
    return;
  }

  const qhError = validateQuietHours(quietHours);
  if (qhError) {
    res.status(400).json({ error: qhError });
    return;
  }

  const prepared = await prepareActionForSave(action || { type: "start_session" }, getAgentWorkspacePath(alias));
  if (!prepared.ok) {
    res.status(400).json({ error: prepared.error, ...(prepared.code && { code: prepared.code }) });
    return;
  }
  const cronAction: CronAction = prepared.action;

  const job = createCronJob(alias, {
    name: name.trim(),
    schedule: preparedSchedule.schedule,
    type,
    status: status || "active",
    description: description.trim(),
    action: cronAction,
    ...(quietHours && { quietHours }),
    ...(skipIfRunning !== undefined && { skipIfRunning }),
  });

  // Sync scheduler: schedule the job if it's active. If it can't be (it was
  // checked above, so this is a race with a timezone change), it isn't kept:
  // a 201 must mean a job that will run.
  if (job.status === "active") {
    const scheduleError = scheduleJobOrError(alias, job);
    if (scheduleError) {
      deleteCronJob(alias, job.id);
      res.status(400).json({ error: `schedule ${scheduleError}; the job was not created` });
      return;
    }
  }

  res.status(201).json({ job });
});

/** PUT /api/agents/:alias/cron-jobs/:jobId — update a cron job */
agentCronJobsRouter.put("/:jobId", async (req: Request, res: Response): Promise<void> => {
  const alias = req.params.alias as string;
  const jobId = req.params.jobId as string;

  // Strip protected fields — isDefault and id cannot be changed via API
  const { id: _id, isDefault: _isDefault, ...safeUpdates } = req.body as Partial<CronJob>;

  if (safeUpdates.schedule !== undefined) {
    const preparedSchedule = prepareCronSchedule(safeUpdates.schedule, cronTimezone(getAgent(alias)));
    if (!preparedSchedule.ok) {
      res.status(400).json({ error: preparedSchedule.error });
      return;
    }
    safeUpdates.schedule = preparedSchedule.schedule;
  }

  const qhError = validateQuietHours(safeUpdates.quietHours);
  if (qhError) {
    res.status(400).json({ error: qhError });
    return;
  }

  if (safeUpdates.action !== undefined) {
    const prepared = await prepareActionForSave(safeUpdates.action, getAgentWorkspacePath(alias));
    if (!prepared.ok) {
      res.status(400).json({ error: prepared.error, ...(prepared.code && { code: prepared.code }) });
      return;
    }
    safeUpdates.action = prepared.action;
  }

  // From here to the write nothing awaits, so the job checked is the job updated.
  const stored = getCronJob(alias, jobId);
  if (!stored) {
    res.status(404).json({ error: "Cron job not found" });
    return;
  }
  // Refused before anything is written if the job would end up active with a
  // schedule that can't run, whichever field the edit touches.
  const activeProblem = updatedJobScheduleProblem(stored, safeUpdates, cronTimezone(getAgent(alias)));
  if (activeProblem) {
    res.status(400).json({ error: activeProblem });
    return;
  }

  let job = updateCronJob(alias, jobId, safeUpdates);
  if (!job) {
    res.status(404).json({ error: "Cron job not found" });
    return;
  }

  // Sync scheduler: scheduleJob replaces the old task only once the new one is
  // running. It was checked above in the same zone, so a failure here is a
  // fault, not an input: the job is paused rather than left stored as active
  // with nothing scheduled.
  if (job.status === "active") {
    const scheduleError = scheduleJobOrError(alias, job);
    if (scheduleError) {
      cancelJob(alias, jobId);
      job = updateCronJob(alias, jobId, { status: "paused" }) ?? job;
      res.status(422).json({ error: `schedule ${scheduleError}; the job was saved but paused, because it can't be scheduled`, job });
      return;
    }
  } else cancelJob(alias, jobId);

  res.json({ job: getCronJob(alias, jobId) ?? job });
});

/** POST /api/agents/:alias/cron-jobs/:jobId/run — manually trigger a cron job */
agentCronJobsRouter.post("/:jobId/run", async (req: Request, res: Response): Promise<void> => {
  const alias = req.params.alias as string;
  const jobId = req.params.jobId as string;

  const job = getCronJob(alias, jobId);
  if (!job) {
    res.status(404).json({ error: "Cron job not found" });
    return;
  }

  // Update lastRun timestamp
  const now = Date.now();
  const updated = updateCronJob(alias, jobId, { lastRun: now });

  // Fire the agent execution in the background (don't await). Mirrors the
  // forwarding in cron-scheduler.ts so a manually-triggered run uses the
  // same provider/model/effort as a scheduled run.
  const prompt = job.action?.prompt || `Cron job "${job.name}" fired (manual run). Execute the scheduled task.`;
  executeAgent({
    agentAlias: alias,
    prompt,
    triggeredBy: "cron",
    metadata: { jobId: job.id, jobName: job.name, schedule: job.schedule, manual: true },
    maxTurns: job.action?.maxTurns,
    ...(job.action?.provider && { provider: job.action.provider }),
    ...(job.action?.model && { model: job.action.model }),
    ...(job.action?.effort && { effort: job.action.effort }),
    ...(job.action?.apiProfile && { apiProfile: job.action.apiProfile }),
    ...(job.action?.contentOrigin && { contentOrigin: job.action.contentOrigin }),
    ...(job.action?.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
  }).catch((err) => {
    log.error(`Manual cron run failed for job ${jobId}: ${err}`);
  });

  res.json({ ok: true, job: updated });
});

/** DELETE /api/agents/:alias/cron-jobs/:jobId — delete a cron job */
agentCronJobsRouter.delete("/:jobId", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const jobId = req.params.jobId as string;

  // Prevent deletion of system-defined cron jobs
  const existing = getCronJob(alias, jobId);
  if (existing?.isDefault) {
    res.status(403).json({ error: "System-defined cron jobs cannot be deleted. You can pause them instead." });
    return;
  }

  // Cancel from scheduler before deleting
  cancelJob(alias, jobId);

  const deleted = deleteCronJob(alias, jobId);
  if (!deleted) {
    res.status(404).json({ error: "Cron job not found" });
    return;
  }

  res.json({ ok: true });
});
