import { writeFileSync, existsSync, mkdirSync } from "fs";
import { pinActionApiProfile } from "./api-profile-choice.js";
import { join } from "path";
import { randomUUID } from "crypto";
import { getAgentDataDir } from "./agent-file-service.js";
import { CorruptAutomationFileError, serializeAutomationFile, isRunnableCronJob, loadAutomationFile, type LoadedAutomation } from "./automation-schema.js";
import { createLogger } from "../utils/logger.js";
import type { CronJob } from "shared";

const log = createLogger("agent-cron-jobs");

function cronJobsPath(alias: string): string {
  return join(getAgentDataDir(alias), "cron-jobs.json");
}

function ensureAgentDir(alias: string): void {
  const dir = getAgentDataDir(alias);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/** The agent's jobs, or null when its file is corrupt (logged, and never written over). */
function loadJobs(alias: string): LoadedAutomation<CronJob> | null {
  return loadAutomationFile(cronJobsPath(alias), isRunnableCronJob);
}

/** For writers: a corrupt file is refused rather than replaced, so its contents survive for repair. */
function loadJobsForWrite(alias: string): LoadedAutomation<CronJob> {
  const loaded = loadJobs(alias);
  if (!loaded) throw new CorruptAutomationFileError(cronJobsPath(alias));
  return loaded;
}

function writeJobs(alias: string, jobs: unknown[]): void {
  ensureAgentDir(alias);
  const path = cronJobsPath(alias);
  writeFileSync(path, serializeAutomationFile(jobs, path));
}

/** The agent's usable jobs. A corrupt file reads as none, and malformed entries are skipped; both are logged. */
export function listCronJobs(alias: string): CronJob[] {
  return loadJobs(alias)?.entries ?? [];
}

export function getCronJob(alias: string, jobId: string): CronJob | undefined {
  return listCronJobs(alias).find((j) => j.id === jobId);
}

export function createCronJob(alias: string, job: Omit<CronJob, "id">): CronJob {
  // The profile is stored by id, so a rename can't re-target it (api-profile-choice.ts).
  if (job.action) job = { ...job, action: pinActionApiProfile(job.action) };
  const { raw } = loadJobsForWrite(alias);
  const newJob: CronJob = {
    ...job,
    id: randomUUID(),
  };
  raw.push(newJob);
  writeJobs(alias, raw);
  return newJob;
}

export function updateCronJob(alias: string, jobId: string, updates: Partial<CronJob>): CronJob | undefined {
  const { raw, entries } = loadJobsForWrite(alias);
  const existing = entries.find((j) => j.id === jobId);
  if (!existing) return undefined;

  // Don't allow changing the id
  const { id: _id, ...safeUpdates } = updates;
  if (safeUpdates.action) safeUpdates.action = pinActionApiProfile(safeUpdates.action);
  const updated: CronJob = { ...existing, ...safeUpdates };
  raw[raw.indexOf(existing)] = updated;
  writeJobs(alias, raw);
  return updated;
}

export function deleteCronJob(alias: string, jobId: string): boolean {
  const { raw, entries } = loadJobsForWrite(alias);
  const existing = entries.find((j) => j.id === jobId);
  if (!existing) return false;

  raw.splice(raw.indexOf(existing), 1);
  writeJobs(alias, raw);
  return true;
}

// ── Default Cron Jobs ──────────────────────────────────

const HEARTBEAT_PROMPT =
  "Read HEARTBEAT.md if it exists in your workspace. Follow any instructions in it. " + "If nothing needs attention, reply HEARTBEAT_OK.";

const CONSOLIDATION_PROMPT = [
  "# Daily Memory Consolidation",
  "",
  "This is your scheduled nightly memory consolidation task.",
  "",
  "## Step 1: Review Recent Journals",
  "",
  "Read all daily journal files in `memory/` from the past 14 days.",
  "Focus on entries you haven't already consolidated into MEMORY.md.",
  "",
  "## Step 2: Update MEMORY.md",
  "",
  "Read MEMORY.md first — you can't update what you haven't read. Then, in this order:",
  "",
  "1. **Remove** anything no longer true or no longer relevant, and merge entries that say the same thing.",
  "2. **Update in place** when a fact has changed — edit the existing entry, don't add a second one beside it.",
  "3. **Add** only what will still matter weeks from now and isn't already covered.",
  "",
  "Guidelines:",
  "- Keep it curated — MEMORY.md is your long-term memory, not a dump of everything",
  "- Reuse existing headings where they fit; drop headings left empty",
  "- Include dates for time-sensitive context",
  "- Preserve the existing structure and tone",
  "",
  "The journals keep the full record, so nothing is lost by trimming.",
  "",
  "## Step 3: Update Other Files (If Relevant)",
  "",
  "Review recent journals for information that belongs in other workspace files:",
  "- SOUL.md — your personality, self-knowledge, preferences",
  "- USER.md — what you've learned about your human",
  "- TOOLS.md — tool usage patterns, configurations, tips",
  "- Or create a new file if the information doesn't fit existing files.",
  "",
  "Only update these if there is genuinely new, relevant information. Read each file first, and revise",
  "what's now wrong rather than appending a correction under it.",
  "",
  "## Step 4: Log Summary",
  "",
  "After completing all steps, append a brief note to today's journal in `memory/`:",
  "- How many journals you reviewed",
  "- Key insights consolidated (if any)",
  "- Anything you pruned or merged (skip if there was nothing to prune)",
  "",
  "Keep the consolidation note to 2-3 lines. If there was nothing significant to consolidate, just note that.",
].join("\n");

const DEFAULT_CRON_JOBS: Array<Omit<CronJob, "id">> = [
  {
    name: "Heartbeat",
    schedule: "*/30 * * * *",
    type: "recurring",
    status: "active",
    description: "Periodic check-in: reads HEARTBEAT.md and acts on any instructions.",
    action: {
      type: "start_session",
      prompt: HEARTBEAT_PROMPT,
    },
    isDefault: true,
  },
  {
    name: "Memory Consolidation",
    schedule: "0 3 * * *",
    type: "recurring",
    status: "active",
    description:
      "Nightly review of journal entries. Prunes stale memory, revises existing entries in place, and distills new insights into MEMORY.md, updating SOUL.md, USER.md, TOOLS.md as needed.",
    action: {
      type: "start_session",
      prompt: CONSOLIDATION_PROMPT,
    },
    isDefault: true,
  },
];

/**
 * Ensure all default cron jobs exist for the given agent.
 * Checks by the `isDefault` flag and name to avoid duplicates. Does nothing
 * for an agent whose file is corrupt. Returns the list of newly created jobs (empty if all already exist).
 */
export function ensureDefaultCronJobs(alias: string): CronJob[] {
  const loaded = loadJobs(alias);
  // A corrupt file is left for repair; the agent just runs no jobs until then.
  if (!loaded) return [];
  const existingJobs = loaded.entries;
  const created: CronJob[] = [];

  for (const defaultJob of DEFAULT_CRON_JOBS) {
    const exists = existingJobs.some((j) => j.isDefault === true && j.name === defaultJob.name);

    if (!exists) {
      const newJob = createCronJob(alias, defaultJob);
      log.info(`Created default cron job "${defaultJob.name}" for agent ${alias}`);
      created.push(newJob);
    }
  }

  return created;
}
