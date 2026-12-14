/**
 * Cron job scheduler.
 *
 * Loads cron jobs from all agents on startup and schedules them with node-cron.
 * Provides functions to sync the scheduler when jobs are created/updated/deleted
 * via the API.
 */
import cron, { type ScheduledTask } from "node-cron";
import { CronExpressionParser } from "cron-parser";
import { listAgents, getAgent } from "./agent-file-service.js";
import { getCronJob, listCronJobs, updateCronJob, ensureDefaultCronJobs } from "./agent-cron-jobs.js";
import { executeAgent } from "./agent-executor.js";
import { appendActivity } from "./agent-activity.js";
import { sessionRegistry } from "./session-registry.js";
import { isInQuietHours } from "../utils/quiet-hours.js";
import { createLogger } from "../utils/logger.js";
import { cronScheduleProblem, cronTimezone, normalizeCronSchedule } from "./cron-schedule.js";

import type { CronJob } from "shared";

const log = createLogger("cron-scheduler");

/** node-cron's own log lines (missed runs, task failures) as one line each, with any error's message. */
export function nodeCronLine(message: unknown, error?: unknown): string {
  const describe = (value: unknown) => (value instanceof Error ? value.message : String(value));
  return error === undefined ? describe(message) : `${describe(message)}: ${describe(error)}`;
}
const nodeCronLog = createLogger("node-cron");
// node-cron 4 logs through console with its own colours (e.g. "missed execution
// at …" when the event loop stalls past a slot); send that through our logger.
cron.setLogger({
  info: (message) => nodeCronLog.info(message),
  warn: (message) => nodeCronLog.warn(message),
  error: (message, error) => nodeCronLog.error(nodeCronLine(message, error)),
  debug: (message, error) => nodeCronLog.debug(nodeCronLine(message, error)),
});

// Job ids are only unique within one agent: an imported or cloned agent, or a
// hand-edited file, can repeat another agent's id. Every map here is therefore
// keyed by (alias, jobId), never by the bare id, so one agent's jobs can never
// replace, cancel or block another's.
interface ScheduledEntry {
  alias: string;
  jobId: string;
  task: ScheduledTask;
}

/** The scheduler's key for one agent's job. Aliases cannot contain ":", so the pair is unambiguous. */
function jobKey(alias: string, jobId: string): string {
  return `${alias}:${jobId}`;
}

// (alias, jobId) → scheduled cron task
const scheduledTasks = new Map<string, ScheduledEntry>();
// (alias, jobId) → chatId of the currently-running session (for skipIfRunning)
const runningChatIds = new Map<string, string>();

/**
 * Initialize the scheduler: load all agents, load their cron jobs,
 * and schedule active ones.
 */
export function initScheduler(): void {
  log.info("Initializing cron scheduler...");

  const agents = listAgents();
  let totalScheduled = 0;

  for (const agent of agents) {
    // One agent's bad state must not keep every agent after it unscheduled.
    try {
      totalScheduled += scheduleAgentJobs(agent.alias, agent.enabled !== false);
    } catch (error) {
      log.error(`Could not schedule cron jobs for agent ${agent.alias}: ${(error as Error).message}`);
    }
  }

  log.info(`Cron scheduler initialized: ${totalScheduled} active jobs scheduled`);
}

/**
 * Ensure an agent's default jobs exist and, if `enabled`, schedule its active
 * jobs. Returns how many were scheduled. A job that fails to schedule is
 * logged and skipped; the agent's other jobs still are.
 */
export function scheduleAgentJobs(alias: string, enabled: boolean): number {
  // Ensure default cron jobs (e.g., heartbeat) exist for every agent
  ensureDefaultCronJobs(alias);

  // Skip scheduling for disabled agents
  if (!enabled) {
    log.info(`Agent ${alias} is disabled — skipping cron scheduling`);
    for (const job of listCronJobs(alias)) if (job.status === "active") clearNextRun(alias, job.id);
    return 0;
  }

  let scheduled = 0;
  for (const job of listCronJobs(alias)) {
    if (job.status !== "active") continue;
    try {
      if (scheduleJob(alias, job)) scheduled++;
      // Skipped (logged by scheduleJob): no next run to show for a job that won't run.
      else clearNextRun(alias, job.id);
    } catch (error) {
      log.error(`Could not schedule cron job ${job.id} for agent ${alias}: ${(error as Error).message}`);
    }
  }
  return scheduled;
}

/**
 * Schedule a single cron job. If this agent already has a job with the same
 * ID scheduled, it is replaced once the new task is running; if the new one
 * can't be scheduled, the old one is left as it was, and the caller decides
 * (a writer that has already stored the new job cancels it: see
 * {@link scheduleJobOrError}). Another agent's job is never touched.
 *
 * Returns true if the job was scheduled successfully; never throws for a bad
 * schedule or timezone (it logs and returns false).
 */
export function scheduleJob(alias: string, job: CronJob): boolean {
  return scheduleJobOrError(alias, job) === null;
}

/** {@link scheduleJob}, returning why it failed (a phrase after "schedule"), or null once scheduled. */
export function scheduleJobOrError(alias: string, job: CronJob): string | null {
  // Resolved once, the same way every writer's check resolves it, so the
  // check and the task can't disagree about the zone.
  const timezone = cronTimezone(getAgent(alias));

  // What is stored may predate node-cron 4 (and the normaliser every writer
  // now uses): node-cron 3 accepted surrounding whitespace and `0/15`, v4
  // rejects both. Normalised, they schedule as before, and `N/S` runs as
  // `N-max/S`, the meaning the UI's next run already showed.
  const schedule = normalizeCronSchedule(job.schedule);
  const problem = cronScheduleProblem(schedule, timezone);
  if (problem) {
    // e.g. `0 0 30 2 *` or a 7-field schedule, which node-cron 3 accepted (the first never fired).
    log.warn(
      `Cron job "${job.name}" (${job.id}) of agent ${alias} is not scheduled: its schedule ${problem}. ` +
        `node-cron 4 can't run it; edit the job's schedule to re-enable it.`,
    );
    return problem;
  }

  const key = jobKey(alias, job.id);
  // This task, once created below. A run that outlives it (the job was
  // replaced, cancelled or completed meanwhile) must not touch whatever is
  // scheduled under the key now: cancel it, or write this schedule's nextRun.
  let task: ScheduledTask | undefined;
  const isCurrent = () => task !== undefined && scheduledTasks.get(key)?.task === task;

  const fire = async (): Promise<void> => {
    // Agent-level enabled check — skip if agent is disabled
    const latestConfig = getAgent(alias);
    if (latestConfig?.enabled === false) {
      log.info(`Agent ${alias} is disabled — skipping cron job: ${job.name} (${job.id})`);
      computeAndStoreNextRun(alias, job.id, schedule, timezone);
      return;
    }

    log.info(`Cron job fired: ${job.name} (${job.id}) for agent ${alias}`);

    // Skip-if-running check — skip if previous session is still active
    if (job.skipIfRunning) {
      const activeChatId = runningChatIds.get(key);
      if (activeChatId && sessionRegistry.has(activeChatId)) {
        log.info(`Skipping job ${job.name} (${job.id}) — previous session ${activeChatId} still running`);
        appendActivity(alias, {
          type: "cron",
          message: `Cron job "${job.name}" skipped (previous run still active)`,
          metadata: { jobId: job.id, jobName: job.name, reason: "skip_if_running", activeChatId },
        });
        computeAndStoreNextRun(alias, job.id, schedule, timezone);
        return;
      }
    }

    // Quiet hours check — skip repetitive jobs, let one-off jobs through
    if (job.type !== "one-off" && isInQuietHours(job.quietHours, latestConfig?.userTimezone)) {
      log.info(`Quiet hours active for agent ${alias}, skipping cron job: ${job.name} (${job.id})`);
      appendActivity(alias, {
        type: "cron",
        message: `Cron job "${job.name}" skipped (quiet hours active)`,
        metadata: { jobId: job.id, jobName: job.name, reason: "quiet_hours" },
      });
      computeAndStoreNextRun(alias, job.id, schedule, timezone);
      return;
    }

    // Update lastRun timestamp
    const now = Date.now();
    // Informational: a failed write (corrupt or oversized file) must not stop the run.
    try {
      updateCronJob(alias, job.id, { lastRun: now });
    } catch (error) {
      log.error(`Could not record lastRun for cron job ${job.id} of agent ${alias}: ${(error as Error).message}`);
    }

    // Execute the agent. Provider/model/effort, when set on the action,
    // override the agent's default — that's how a single agent can have
    // some cron jobs running on Claude Code and others on OpenRouter
    // with custom reasoning budgets. The executor forwards them to
    // claude.ts#sendMessage which persists into chat metadata.
    const prompt = job.action?.prompt || `Cron job "${job.name}" fired. Execute the scheduled task.`;
    const result = await executeAgent({
      agentAlias: alias,
      prompt,
      triggeredBy: "cron",
      metadata: { jobId: job.id, jobName: job.name, schedule: job.schedule },
      maxTurns: job.action?.maxTurns,
      ...(job.action?.provider && { provider: job.action.provider }),
      ...(job.action?.model && { model: job.action.model }),
      ...(job.action?.effort && { effort: job.action.effort }),
      ...(job.action?.apiProfile && { apiProfile: job.action.apiProfile }),
      ...(job.action?.contentOrigin && { contentOrigin: job.action.contentOrigin }),
      ...(job.action?.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
    });

    if (!isCurrent()) {
      log.info(`Cron job ${job.name} (${job.id}) for agent ${alias} finished after it was replaced or cancelled; leaving the job as it is now`);
      return;
    }

    // Track running session for skipIfRunning
    if (result?.chatId) {
      runningChatIds.set(key, result.chatId);
    }

    // For one-off jobs, mark as completed after first execution
    if (job.type === "one-off") {
      log.info(`One-off cron job completed: ${job.name} (${job.id})`);
      try {
        updateCronJob(alias, job.id, { status: "completed" });
      } finally {
        // Never fire a one-off twice, even if its status could not be saved.
        // (cancelJob also clears its nextRun: there is no next run.)
        cancelJob(alias, job.id);
      }
      return;
    }

    // Compute and store nextRun
    computeAndStoreNextRun(alias, job.id, schedule, timezone);
  };

  // The check above runs node-cron's own next-run search in the same zone,
  // so schedule() shouldn't throw; if it does, nothing is left in node-cron's
  // registry, and the job's existing task, if any, keeps running: it is
  // replaced only below.
  try {
    task = cron.schedule(
      schedule,
      () =>
        fire().catch((error: Error) => {
          // e.g. the agent's cron-jobs.json was corrupted since it was scheduled
          log.error(`Cron job ${job.id} for agent ${alias} failed: ${error.message}`);
        }),
      {
        ...(timezone ? { timezone } : {}),
      },
    );
  } catch (error) {
    const message = (error as Error).message;
    log.warn(`Could not schedule cron job "${job.name}" (${job.id}) for agent ${alias} with schedule "${schedule}": ${message}`);
    return `${JSON.stringify(schedule)} could not be scheduled: ${message}`;
  }

  // Replace this agent's existing task for the job, if present (its nextRun is
  // replaced just below, so it isn't cleared first)
  cancelJob(alias, job.id, { keepNextRun: true });
  scheduledTasks.set(key, { alias, jobId: job.id, task });

  // Set initial nextRun
  computeAndStoreNextRun(alias, job.id, schedule, timezone);

  log.debug(`Scheduled job ${job.id} (${job.name}) for agent ${alias}: ${schedule}`);
  return null;
}

/**
 * Cancel one agent's scheduled cron job. A job with the same ID belonging to
 * another agent is left alone.
 */
export function cancelJob(alias: string, jobId: string, { keepNextRun = false }: { keepNextRun?: boolean } = {}): void {
  const key = jobKey(alias, jobId);
  const entry = scheduledTasks.get(key);
  if (entry) {
    // destroy(), not stop(): node-cron 4 keeps every task in a global registry
    // until it is destroyed, so a stopped task would leak on each reschedule.
    void entry.task.destroy();
    scheduledTasks.delete(key);
    runningChatIds.delete(key);
    log.debug(`Cancelled job ${jobId} for agent ${alias}`);
  }
  // Whatever it was scheduled to do next won't happen; the UI must not say it will.
  if (!keepNextRun) clearNextRun(alias, jobId);
}

/** Drop a job's stored nextRun, if it has one. Informational: a failed write is logged, never thrown. */
function clearNextRun(alias: string, jobId: string): void {
  try {
    if (getCronJob(alias, jobId)?.nextRun !== undefined) updateCronJob(alias, jobId, { nextRun: undefined });
  } catch (error) {
    log.error(`Could not clear nextRun for cron job ${jobId} of agent ${alias}: ${(error as Error).message}`);
  }
}

/**
 * Cancel all jobs for a specific agent (used when agent is deleted).
 */
export function cancelAllJobsForAgent(alias: string): void {
  const toCancel = [...scheduledTasks.values()].filter((entry) => entry.alias === alias);
  for (const { jobId } of toCancel) {
    cancelJob(alias, jobId);
  }
}

/** Whether this agent's job is currently scheduled. */
export function isJobScheduled(alias: string, jobId: string): boolean {
  return scheduledTasks.has(jobKey(alias, jobId));
}

/**
 * Compute the next run time for a cron job and persist it.
 */
function computeAndStoreNextRun(alias: string, jobId: string, schedule: string, timezone?: string): void {
  try {
    const interval = CronExpressionParser.parse(schedule, {
      ...(timezone ? { tz: timezone } : {}),
    });
    const nextRun = interval.next().toDate().getTime();
    updateCronJob(alias, jobId, { nextRun });
  } catch {
    // Non-critical — nextRun is informational only
  }
}

/**
 * Graceful shutdown: stop all scheduled tasks.
 */
export function shutdownScheduler(): void {
  for (const { alias, jobId, task } of scheduledTasks.values()) {
    void task.destroy();
    log.debug(`Shutdown: stopped job ${jobId} for agent ${alias}`);
  }
  scheduledTasks.clear();
  runningChatIds.clear();
  log.info("Cron scheduler shut down");
}
