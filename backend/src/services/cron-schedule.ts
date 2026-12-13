/**
 * The one check every writer of a cron job's schedule uses (the POST and PUT
 * routes, the agent's create/update tools, import), so nothing is stored that
 * the scheduler can't run.
 *
 * node-cron 4's `validate()` is not enough on its own: it accepts `L-n` and
 * `nW` day-of-month tokens without checking that they can ever match, so
 * `0 0 L-30 2 *`, `0 0 31W 2 *` and `0 0 L-29 2 *` validate, and then
 * `cron.schedule()` throws ("Could not find next matching date within
 * reasonable time range"). This asks node-cron itself for the next run, on a
 * task that is created but never started and is destroyed before returning.
 */
import cron from "node-cron";

/** Longest schedule any writer accepts. */
export const MAX_CRON_SCHEDULE_LENGTH = 256;

/** Why node-cron can't run `schedule`, as a phrase that follows the word "schedule", or null when it can. */
export function cronScheduleProblem(schedule: unknown): string | null {
  if (typeof schedule !== "string" || schedule === "") return "must be a non-empty string";
  if (schedule.length > MAX_CRON_SCHEDULE_LENGTH) return `must be at most ${MAX_CRON_SCHEDULE_LENGTH} characters`;
  const shown = JSON.stringify(schedule);
  if (!cron.validate(schedule)) return `${shown} is not a valid cron expression`;
  let task: ReturnType<typeof cron.createTask> | undefined;
  try {
    // createTask registers the task in node-cron's global registry (unstarted), so it must be destroyed.
    task = cron.createTask(schedule, () => {});
    if (task.getNextRuns(1).length === 0) return `${shown} never fires`;
  } catch {
    return `${shown} never fires (no date matches it)`;
  } finally {
    void task?.destroy();
  }
  return null;
}
