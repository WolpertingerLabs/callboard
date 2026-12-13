/**
 * Shape checks for an agent's stored automation: `cron-jobs.json` and
 * `triggers.json`.
 *
 * Two strictnesses, for two different jobs:
 *
 * - **Import** ({@link validateImportedCronJobs}, {@link validateImportedTriggers})
 *   checks every field of every entry and refuses the whole file on the first
 *   problem. An archive comes from somewhere else, so nothing in it is written
 *   until all of it is known to be well formed.
 *
 * - **Runtime** ({@link isRunnableCronJob}, {@link isRunnableTrigger}) checks
 *   only what the scheduler and dispatcher would crash on. Files on disk were
 *   written by this or an earlier version through routes that never enforced
 *   the full schema, so a stricter reader would silently drop jobs that run
 *   today. An entry that fails is skipped with a warning; it never takes the
 *   agent's other entries, or any other agent's, down with it.
 */
import { existsSync, readFileSync, statSync } from "fs";
import type { CronAction, CronJob, FilterCondition, QuietHours, Trigger, TriggerDebounce } from "shared";
import { createLogger } from "../utils/logger.js";
import { regexConditionProblem } from "../utils/safe-regex.js";
import { normalizeCronSchedule, prepareCronSchedule } from "./cron-schedule.js";

const log = createLogger("automation-schema");

/** Most entries one imported file may carry. */
export const MAX_IMPORTED_ENTRIES = 500;
/**
 * Most `matches` conditions one agent's triggers may hold in total. Each costs
 * a fixed slice of time per event even when its pattern is fast, and an
 * agent's triggers share one regex budget per event.
 */
export const MAX_MATCHES_CONDITIONS_PER_AGENT = 200;

/** How many `matches` conditions these filters hold. */
export function countMatchesConditions(filters: Iterable<unknown>): number {
  let n = 0;
  for (const filter of filters) {
    const conditions = isObject(filter) ? filter.conditions : undefined;
    if (Array.isArray(conditions)) n += conditions.filter((c) => isObject(c) && c.operator === "matches").length;
  }
  return n;
}

/** A trigger write that would take an agent past {@link MAX_MATCHES_CONDITIONS_PER_AGENT}. */
export class TooManyRegexConditionsError extends Error {
  constructor(readonly count: number) {
    super(`this agent's triggers would hold ${count} "matches" conditions; the limit is ${MAX_MATCHES_CONDITIONS_PER_AGENT}`);
    this.name = "TooManyRegexConditionsError";
  }
}

/** Largest an agent's cron-jobs.json or triggers.json may be, imported or written. */
export const MAX_AUTOMATION_FILE_BYTES = 1024 * 1024;
/** Longest prompt (template) one imported action may carry, in characters. */
export const MAX_PROMPT_LENGTH = 200_000;
const MAX_SHORT_STRING = 1_000;
const MAX_LONG_STRING = 20_000;
const MAX_CONDITIONS = 100;

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const CRON_TYPES = new Set(["one-off", "recurring", "indefinite"]);
const CRON_STATUSES = new Set(["active", "paused", "completed"]);
const TRIGGER_STATUSES = new Set(["active", "paused"]);
const ACTION_TYPES = new Set(["start_session", "send_message"]);
const OPERATORS = new Set(["equals", "contains", "matches", "exists", "not_exists"]);

type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Problems {
  readonly list: string[] = [];
  constructor(private readonly where: string) {}
  add(message: string): void {
    this.list.push(`${this.where}: ${message}`);
  }
  string(obj: Obj, key: string, opts: { required?: boolean; nonEmpty?: boolean; max?: number } = {}): void {
    const v = obj[key];
    if (v === undefined) {
      if (opts.required) this.add(`${key} is required`);
      return;
    }
    if (typeof v !== "string") return this.add(`${key} must be a string`);
    if (opts.nonEmpty && v.trim() === "") this.add(`${key} must not be empty`);
    if (v.length > (opts.max ?? MAX_SHORT_STRING)) this.add(`${key} is longer than ${opts.max ?? MAX_SHORT_STRING} characters`);
  }
  boolean(obj: Obj, key: string): void {
    if (obj[key] !== undefined && typeof obj[key] !== "boolean") this.add(`${key} must be a boolean`);
  }
  timestamp(obj: Obj, key: string): void {
    const v = obj[key];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) this.add(`${key} must be a non-negative number`);
  }
  oneOf(obj: Obj, key: string, allowed: Set<string>, required = true): void {
    const v = obj[key];
    if (v === undefined && !required) return;
    if (typeof v !== "string" || !allowed.has(v)) this.add(`${key} must be one of: ${[...allowed].join(", ")}`);
  }
}

function checkAction(p: Problems, action: unknown): void {
  if (!isObject(action)) return p.add("action must be an object");
  p.oneOf(action, "type", ACTION_TYPES);
  p.string(action, "prompt", { max: MAX_PROMPT_LENGTH });
  p.string(action, "folder", { max: 4_096 });
  p.string(action, "provider", { max: 64 });
  p.string(action, "model", { max: 256 });
  p.string(action, "effort", { max: 64 });
  p.string(action, "apiProfile", { max: 128 });
  p.boolean(action, "requireExplicitCompletion");
  const turns = action.maxTurns;
  if (turns !== undefined && (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1 || turns > 10_000)) {
    p.add("action.maxTurns must be an integer between 1 and 10000");
  }
}

function checkQuietHours(p: Problems, qh: unknown): void {
  if (qh === undefined) return;
  if (!isObject(qh)) return p.add("quietHours must be an object");
  if (typeof qh.enabled !== "boolean") p.add("quietHours.enabled must be a boolean");
  // As the routes: start/end are only constrained while the window is on.
  for (const key of ["start", "end"] as const) {
    const v = qh[key];
    if (qh.enabled === true) {
      if (typeof v !== "string" || !TIME_REGEX.test(v)) p.add(`quietHours.${key} must be HH:MM (00:00 - 23:59)`);
    } else if (v !== undefined && (typeof v !== "string" || v.length > 16)) {
      p.add(`quietHours.${key} must be a string`);
    }
  }
}

function checkDebounce(p: Problems, debounce: unknown): void {
  if (debounce === undefined) return;
  if (!isObject(debounce)) return p.add("debounce must be an object");
  if (typeof debounce.enabled !== "boolean") p.add("debounce.enabled must be a boolean");
  const { windowMs, maxWaitMs } = debounce;
  // As the trigger routes: the window is only constrained when debouncing is on.
  if (typeof windowMs !== "number" || !Number.isInteger(windowMs) || windowMs < 0 || windowMs > 300_000) {
    p.add("debounce.windowMs must be an integer no greater than 300000");
  } else if (debounce.enabled === true && windowMs < 100) {
    p.add("debounce.windowMs must be at least 100 when debounce is enabled");
  }
  if (maxWaitMs !== undefined && maxWaitMs !== null) {
    if (typeof maxWaitMs !== "number" || !Number.isInteger(maxWaitMs) || maxWaitMs > 86_400_000) {
      p.add("debounce.maxWaitMs must be an integer no greater than 86400000");
    } else if (typeof windowMs === "number" && maxWaitMs < windowMs) {
      p.add("debounce.maxWaitMs must be >= debounce.windowMs");
    }
  }
}

function checkFilter(p: Problems, filter: unknown): void {
  if (!isObject(filter)) return p.add("filter must be an object");
  p.string(filter, "source");
  p.string(filter, "eventType");
  const conditions = filter.conditions;
  if (conditions === undefined) return;
  if (!Array.isArray(conditions)) return p.add("filter.conditions must be an array");
  if (conditions.length > MAX_CONDITIONS) p.add(`filter.conditions has more than ${MAX_CONDITIONS} entries`);
  conditions.forEach((c, i) => {
    if (!isObject(c)) return p.add(`filter.conditions[${i}] must be an object`);
    const before = p.list.length;
    p.string(c, "field", { required: true, nonEmpty: true });
    p.oneOf(c, "operator", OPERATORS);
    p.string(c, "value", { max: MAX_LONG_STRING });
    if (p.list.length > before) return;
    if (c.operator === "matches") {
      const problem = regexConditionProblem(String(c.value ?? ""));
      if (problem) p.add(`filter.conditions[${i}].value ${problem}`);
    }
  });
}

function checkEntries(kind: string, raw: unknown, checkOne: (p: Problems, entry: Obj) => void): string[] {
  if (!Array.isArray(raw)) return [`${kind} must be a JSON array`];
  if (raw.length > MAX_IMPORTED_ENTRIES) return [`${kind} has ${raw.length} entries; the limit is ${MAX_IMPORTED_ENTRIES}`];
  const problems: string[] = [];
  const ids = new Set<string>();
  raw.forEach((entry, i) => {
    const p = new Problems(`${kind}[${i}]`);
    if (!isObject(entry)) {
      p.add("must be an object");
    } else {
      p.string(entry, "id", { required: true, nonEmpty: true, max: 256 });
      if (typeof entry.id === "string") {
        if (ids.has(entry.id)) p.add(`duplicate id "${entry.id}"`);
        ids.add(entry.id);
      }
      checkOne(p, entry);
    }
    problems.push(...p.list);
  });
  return problems;
}

/**
 * Every problem with a trigger filter, or `[]`. Used by the trigger routes and
 * agent tools as well as import, so an unsafe `matches` pattern is refused
 * wherever a trigger is saved.
 */
export function validateTriggerFilter(filter: unknown): string[] {
  const p = new Problems("filter");
  checkFilter(p, filter);
  return p.list;
}

/** Whether `tz` is an IANA time zone this runtime (and so node-cron) accepts. */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz === "" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** A cron-jobs.json or triggers.json write that would exceed {@link MAX_AUTOMATION_FILE_BYTES}. */
export class AutomationFileTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`would be ${bytes} bytes; the limit is ${MAX_AUTOMATION_FILE_BYTES}`);
    this.name = "AutomationFileTooLargeError";
  }
}

/**
 * Serialize an automation file for writing, refusing one that would grow past
 * the size cap. A file already over it (written before the cap existed) can
 * still be rewritten no larger, so it can be cleaned up.
 */
export function serializeAutomationFile(entries: unknown[], path: string): string {
  const text = JSON.stringify(entries, null, 2);
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_AUTOMATION_FILE_BYTES && bytes > fileSize(path)) throw new AutomationFileTooLargeError(bytes);
  return text;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Every problem with an imported `cron-jobs.json`, or `[]` when it is well
 * formed. `timezone` is the imported agent's (`cronTimezone` of its
 * agent.json): a schedule is checked in the zone it will run in.
 */
export function validateImportedCronJobs(raw: unknown, timezone: string | undefined): string[] {
  return checkEntries("cron-jobs.json", raw, (p, job) => {
    p.string(job, "name", { required: true, nonEmpty: true });
    p.string(job, "description", { required: true, max: MAX_LONG_STRING });
    p.oneOf(job, "type", CRON_TYPES);
    p.oneOf(job, "status", CRON_STATUSES);
    const schedule = prepareCronSchedule(job.schedule, timezone);
    if (!schedule.ok) p.add(schedule.error);
    checkAction(p, job.action);
    p.boolean(job, "isDefault");
    p.boolean(job, "skipIfRunning");
    p.timestamp(job, "lastRun");
    p.timestamp(job, "nextRun");
    checkQuietHours(p, job.quietHours);
  });
}

/** Every problem with an imported `triggers.json`, or `[]` when it is well formed. */
export function validateImportedTriggers(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const regexes = countMatchesConditions(raw.map((t) => (isObject(t) ? t.filter : undefined)));
    if (regexes > MAX_MATCHES_CONDITIONS_PER_AGENT) {
      return [`triggers.json has ${regexes} "matches" conditions; the limit is ${MAX_MATCHES_CONDITIONS_PER_AGENT}`];
    }
  }
  return checkEntries("triggers.json", raw, (p, trigger) => {
    p.string(trigger, "name", { required: true, nonEmpty: true });
    p.string(trigger, "description", { required: true, max: MAX_LONG_STRING });
    p.oneOf(trigger, "status", TRIGGER_STATUSES);
    checkFilter(p, trigger.filter);
    checkAction(p, trigger.action);
    const count = trigger.triggerCount;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) p.add("triggerCount must be a non-negative integer");
    p.timestamp(trigger, "lastTriggered");
    checkQuietHours(p, trigger.quietHours);
    checkDebounce(p, trigger.debounce);
  });
}

/**
 * Enough of a cron job for the scheduler to handle without throwing: a string
 * id and schedule, a known status, and an action that is absent or an object.
 * Whether the schedule is a valid expression is the scheduler's own check.
 */
export function isRunnableCronJob(entry: unknown): entry is CronJob {
  return (
    isObject(entry) &&
    typeof entry.id === "string" &&
    entry.id !== "" &&
    typeof entry.schedule === "string" &&
    typeof entry.status === "string" &&
    (entry.action === undefined || isObject(entry.action)) &&
    runnableQuietHours(entry.quietHours)
  );
}

/**
 * Enough of a trigger for the dispatcher to handle without throwing: a string
 * id, an object filter whose conditions (if any) are objects with a string
 * field, and an object action.
 */
export function isRunnableTrigger(entry: unknown): entry is Trigger {
  if (!isObject(entry) || typeof entry.id !== "string" || entry.id === "" || typeof entry.status !== "string") return false;
  if (!isObject(entry.filter) || !isObject(entry.action)) return false;
  const conditions = entry.filter.conditions;
  if (conditions !== undefined && !(Array.isArray(conditions) && conditions.every((c) => isObject(c) && typeof c.field === "string"))) return false;
  if (entry.debounce !== undefined && entry.debounce !== null && !isObject(entry.debounce)) return false;
  return runnableQuietHours(entry.quietHours);
}

/** quietHours is absent, or an object whose start/end (when set) are strings. */
function runnableQuietHours(qh: unknown): boolean {
  if (qh === undefined || qh === null) return true;
  if (!isObject(qh)) return false;
  return (qh.start === undefined || typeof qh.start === "string") && (qh.end === undefined || typeof qh.end === "string");
}

// ── Reading the stored files ─────────────────────────────────────

/** A stored automation file that is not a JSON array: it is left alone, never overwritten. */
export class CorruptAutomationFileError extends Error {
  constructor(readonly path: string) {
    super(`${path} is corrupt (not a JSON array); fix or remove it by hand`);
    this.name = "CorruptAutomationFileError";
  }
}

export interface LoadedAutomation<T> {
  /** The file's array exactly as stored, including entries the runtime skips; writers modify and save this. */
  raw: unknown[];
  /** The entries the runtime can use: well enough formed, first of any repeated id. */
  entries: T[];
}

/** Last warning logged per file, so a file read on every event is not logged on every event. */
const warned = new Map<string, string>();

function warnOnce(path: string, message: string): void {
  if (warned.get(path) === message) return;
  warned.set(path, message);
  log.warn(message);
}

/**
 * Read one agent's stored automation file. Returns null when the file exists
 * but is unreadable or not a JSON array: the caller treats that agent as
 * having none and never writes over it. Entries `isRunnable` rejects, and
 * later entries reusing an id, are skipped with a warning.
 */
export function loadAutomationFile<T extends { id: string }>(path: string, isRunnable: (entry: unknown) => entry is T): LoadedAutomation<T> | null {
  if (!existsSync(path)) return { raw: [], entries: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    warnOnce(path, `Ignoring ${path}: ${(error as Error).message}`);
    return null;
  }
  if (!Array.isArray(parsed)) {
    warnOnce(path, `Ignoring ${path}: not a JSON array`);
    return null;
  }
  const entries: T[] = [];
  const ids = new Set<string>();
  const skipped: string[] = [];
  parsed.forEach((entry, i) => {
    if (!isRunnable(entry)) skipped.push(`#${i} (malformed)`);
    else if (ids.has(entry.id)) skipped.push(`#${i} (repeats id ${entry.id})`);
    else {
      ids.add(entry.id);
      entries.push(entry);
    }
  });
  if (skipped.length > 0) warnOnce(path, `Skipping entries in ${path}: ${skipped.join(", ")}`);
  else warned.delete(path);
  return { raw: parsed, entries };
}

// ── Normalizing imported entries ─────────────────────────────────

function pick<T>(source: Obj, keys: readonly string[]): T {
  const out: Obj = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out as T;
}

const ACTION_KEYS = ["type", "prompt", "folder", "maxTurns", "provider", "model", "effort", "apiProfile", "requireExplicitCompletion"] as const;
const QUIET_HOURS_KEYS = ["enabled", "start", "end"] as const;

/**
 * An imported job as this agent will store it: a fresh id (ids are only
 * unique per agent, and a clone would otherwise share every one with its
 * source), no run history, and only the fields the schema knows. Call only
 * on an entry {@link validateImportedCronJobs} accepted.
 */
export function normalizeImportedCronJob(entry: unknown, id: string): CronJob {
  const job = entry as Obj;
  return {
    ...pick<Omit<CronJob, "id" | "action" | "quietHours">>(job, ["name", "schedule", "type", "status", "description", "isDefault", "skipIfRunning"]),
    id,
    // Validated as a string by validateImportedCronJobs; stored the way every writer stores it.
    schedule: normalizeCronSchedule(job.schedule as string),
    action: pick<CronAction>(job.action as Obj, ACTION_KEYS),
    ...(job.quietHours !== undefined && { quietHours: pick<QuietHours>(job.quietHours as Obj, QUIET_HOURS_KEYS) }),
  };
}

/** As {@link normalizeImportedCronJob}, for a trigger {@link validateImportedTriggers} accepted; its count starts again at 0. */
export function normalizeImportedTrigger(entry: unknown, id: string): Trigger {
  const trigger = entry as Obj;
  const filter = trigger.filter as Obj;
  return {
    ...pick<Pick<Trigger, "name" | "description" | "status">>(trigger, ["name", "description", "status"]),
    id,
    filter: {
      ...pick<Pick<Trigger["filter"], "source" | "eventType">>(filter, ["source", "eventType"]),
      ...(Array.isArray(filter.conditions) && {
        conditions: (filter.conditions as Obj[]).map((c) => pick<FilterCondition>(c, ["field", "operator", "value"])),
      }),
    },
    action: pick<CronAction>(trigger.action as Obj, ACTION_KEYS),
    triggerCount: 0,
    ...(trigger.quietHours !== undefined && { quietHours: pick<QuietHours>(trigger.quietHours as Obj, QUIET_HOURS_KEYS) }),
    ...(isObject(trigger.debounce) && { debounce: pick<TriggerDebounce>(trigger.debounce, ["enabled", "windowMs", "maxWaitMs"]) }),
  };
}
