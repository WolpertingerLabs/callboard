/**
 * The one normaliser and check every writer of a cron job's schedule uses
 * (the POST and PUT routes, the agent's create/update tools, import), through
 * {@link prepareCronSchedule}, so nothing is stored that the scheduler can't
 * run. The scheduler applies the same normaliser to what is already stored.
 *
 * node-cron 4's `validate()` is not enough on its own: it accepts `L-n` and
 * `nW` day-of-month tokens without checking that they can ever match, so
 * `0 0 L-30 2 *`, `0 0 31W 2 *` and `0 0 L-29 2 *` validate, and then
 * `cron.schedule()` throws ("Could not find next matching date within
 * reasonable time range"). This asks node-cron itself for the next run, on a
 * task that is created but never started and is destroyed before returning.
 */
import cron from "node-cron";
import { CronExpressionParser } from "cron-parser";

/** Longest schedule any writer accepts. */
export const MAX_CRON_SCHEDULE_LENGTH = 256;

/**
 * The time zone an agent's cron jobs run in: its `userTimezone`, or the
 * server's when it has none. The scheduler and every writer's check resolve it
 * here, so a schedule is checked in the zone it will run in.
 */
export function cronTimezone(agent: { userTimezone?: string } | null | undefined): string | undefined {
  return agent?.userTimezone || undefined;
}

/** Each field's [min, max], for 5-field (minute first) and 6-field (second first) schedules. */
const MINUTE = [0, 59];
const FIELD_BOUNDS: Record<number, readonly (readonly number[])[]> = {
  5: [MINUTE, [0, 23], [1, 31], [1, 12], [0, 7]],
  6: [[0, 59], MINUTE, [0, 23], [1, 31], [1, 12], [0, 7]],
};
const STEP_FROM_START = /^(\d+)\/(\d+)$/;

/**
 * `schedule` in the form node-cron 4 accepts, with the meaning the UI shows:
 *
 * - **Trimmed.** v3 accepted surrounding whitespace (a trailing newline from
 *   a pasted or model-written schedule); v4 rejects it.
 * - **`N/S` → `N-max/S`** in any field or list item (`0/15 * * * *` →
 *   `0-59/15 * * * *`), when N is within the field's bounds. v4 rejects the
 *   bare step-from-start form; cron-parser, which computes the next run the UI
 *   shows, reads it as `N-max/S`, the standard meaning, and so does this.
 *   (node-cron 3 accepted it only for N = 0 and in fact fired it only at 0,
 *   e.g. once an hour for `0/15`.) An out-of-range N (`13/1` for a month) is
 *   left as it is, and refused: rewritten it would be a reversed range, which
 *   node-cron 4 accepts and runs as something else.
 *
 * Anything else is returned trimmed and otherwise unchanged. Pure.
 */
export function normalizeCronSchedule(schedule: string): string {
  const trimmed = schedule.trim();
  const fields = trimmed.split(/\s+/);
  const bounds = FIELD_BOUNDS[fields.length];
  if (!bounds || !trimmed.includes("/")) return trimmed;
  let changed = false;
  const out = fields.map((field, i) =>
    field
      .split(",")
      .map((part) => {
        const m = STEP_FROM_START.exec(part);
        const [min, max] = bounds[i];
        if (!m || Number(m[1]) < min || Number(m[1]) > max) return part;
        changed = true;
        return `${m[1]}-${max}/${m[2]}`;
      })
      .join(","),
  );
  return changed ? out.join(" ") : trimmed;
}

/**
 * For writers: the schedule to store ({@link normalizeCronSchedule}), or why
 * it can't be (an error that starts with "schedule"). `timezone` is the
 * agent's ({@link cronTimezone}): a schedule can fire in one zone and never in
 * another (`30 2 * 3 0#2` lands only on New York's skipped hour).
 */
export function prepareCronSchedule(raw: unknown, timezone: string | undefined): { ok: true; schedule: string } | { ok: false; error: string } {
  const schedule = typeof raw === "string" ? normalizeCronSchedule(raw) : raw;
  const problem = cronScheduleProblem(schedule, timezone);
  return problem ? { ok: false, error: `schedule ${problem}` } : { ok: true, schedule: schedule as string };
}

/**
 * Why `schedule` (as given, not normalised) can't run in `timezone`, as a
 * phrase that follows the word "schedule", or null when it can. Three checks,
 * all of which must pass:
 *
 * 1. node-cron 4's validate().
 * 2. cron-parser, which computes the next run the UI shows, parses it and
 *    finds a next run in the same zone. node-cron 4's validator accepts
 *    reversed and out-of-range ranges (`0 0 * 13-12 *`, `5-2 * * * *`) and
 *    runs them as something else; cron-parser refuses them. It also refuses
 *    a few forms node-cron 4 added (`@midnight`, `LW`, `L-n`, `nW`), which the
 *    UI could never show a next run for anyway.
 * 3. node-cron's own next-run search, on a task created in the zone but never
 *    started, and destroyed before returning. node-cron 4's validate() accepts
 *    `L-n` and `nW` without checking that they can ever match, and schedule()
 *    then throws; this is the same search schedule() runs.
 */
export function cronScheduleProblem(schedule: unknown, timezone: string | undefined): string | null {
  if (typeof schedule !== "string" || schedule === "") return "must be a non-empty string";
  if (schedule.length > MAX_CRON_SCHEDULE_LENGTH) return `must be at most ${MAX_CRON_SCHEDULE_LENGTH} characters`;
  const shown = JSON.stringify(schedule);
  if (timezone !== undefined && !isTimeZone(timezone)) return `can't run in ${JSON.stringify(timezone)}, which isn't a time zone`;
  const zone = timezone ? ` in ${timezone}` : "";
  if (!cron.validate(schedule)) return `${shown} is not a valid cron expression`;
  try {
    CronExpressionParser.parse(schedule, timezone ? { tz: timezone } : {}).next();
  } catch (error) {
    return `${shown} is not a valid cron expression (${(error as Error).message})`;
  }
  let task: ReturnType<typeof cron.createTask> | undefined;
  try {
    // createTask registers the task in node-cron's global registry (unstarted), so it must be destroyed.
    task = cron.createTask(schedule, () => {}, timezone ? { timezone } : {});
    if (task.getNextRuns(1).length === 0) return `${shown} never fires${zone}`;
  } catch {
    return `${shown} never fires${zone} (no date matches it)`;
  } finally {
    void task?.destroy();
  }
  return null;
}

function isTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * For an update (PUT, `update_cron_job`): why the job as it would be stored,
 * `stored` with `patch` applied, can't be scheduled, or null. Checked only
 * when the result is active, and on the effective schedule (the patch's,
 * already prepared, or the stored one, normalised as the scheduler would), so
 * a status-only or rename-only edit of a job whose stored schedule can't run
 * (a v3-era `0 0 30 2 *`, say) is refused while it would be active, and
 * allowed while it stays paused. Refusing before the write keeps the store
 * and the scheduler in step: nothing is stored as active that isn't scheduled.
 */
export function updatedJobScheduleProblem(
  stored: { schedule: string; status: string },
  patch: { schedule?: string; status?: string },
  timezone: string | undefined,
): string | null {
  if ((patch.status ?? stored.status) !== "active") return null;
  const problem = cronScheduleProblem(patch.schedule ?? normalizeCronSchedule(stored.schedule), timezone);
  return problem ? `schedule ${problem}; fix the schedule or pause the job` : null;
}
