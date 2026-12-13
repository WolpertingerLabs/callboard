import { describe, expect, it } from "vitest";
import {
  MAX_IMPORTED_ENTRIES,
  isRunnableCronJob,
  isRunnableTrigger,
  normalizeImportedCronJob,
  normalizeImportedTrigger,
  validateImportedCronJobs,
  validateImportedTriggers,
} from "./automation-schema.js";

const job = {
  id: "j",
  name: "n",
  schedule: "*/5 * * * *",
  type: "recurring",
  status: "active",
  description: "",
  action: { type: "start_session", prompt: "p" },
};
const trigger = {
  id: "t",
  name: "n",
  description: "",
  status: "paused",
  filter: { source: "s", conditions: [{ field: "a.b", operator: "matches", value: "^x" }] },
  action: { type: "send_message" },
  triggerCount: 0,
};

describe("validateImportedCronJobs", () => {
  it("accepts well-formed jobs, including optional fields and a disabled quiet-hours window", () => {
    expect(validateImportedCronJobs([], "UTC")).toEqual([]);
    expect(
      validateImportedCronJobs(
        [
          job,
          {
            ...job,
            id: "k",
            isDefault: true,
            skipIfRunning: false,
            lastRun: 1,
            quietHours: { enabled: false, start: "", end: "" },
            action: { ...job.action, provider: "codex", model: "m", effort: "high", maxTurns: 3, requireExplicitCompletion: true },
          },
          { ...job, id: "q", quietHours: { enabled: true, start: "22:00", end: "07:00" } },
        ],
        "UTC",
      ),
    ).toEqual([]);
  });

  it.each([
    ["not an array", { a: 1 }],
    ["too many entries", Array.from({ length: MAX_IMPORTED_ENTRIES + 1 }, (_, i) => ({ ...job, id: String(i) }))],
    ["a missing id", [{ ...job, id: undefined }]],
    ["a numeric schedule", [{ ...job, schedule: 5 }]],
    ["a bad type", [{ ...job, type: "sometimes" }]],
    ["a bad action type", [{ ...job, action: { type: "rm" } }]],
    ["an action that is an array", [{ ...job, action: [] }]],
    ["a zero maxTurns", [{ ...job, action: { type: "start_session", maxTurns: 0 } }]],
    ["an enabled quiet-hours window without times", [{ ...job, quietHours: { enabled: true } }]],
    ["a negative lastRun", [{ ...job, lastRun: -1 }]],
    ["a non-boolean skipIfRunning", [{ ...job, skipIfRunning: "yes" }]],
  ])("refuses %s", (_label, raw) => {
    expect(validateImportedCronJobs(raw, "UTC").length).toBeGreaterThan(0);
  });
});

describe("validateImportedTriggers", () => {
  it("accepts a well-formed trigger, with or without debounce", () => {
    expect(validateImportedTriggers([trigger, { ...trigger, id: "u", debounce: { enabled: true, windowMs: 500, maxWaitMs: 1000 } }])).toEqual([]);
    expect(validateImportedTriggers([{ ...trigger, debounce: { enabled: false, windowMs: 0 } }])).toEqual([]);
  });

  it.each([
    ["a filter that is a string", [{ ...trigger, filter: "x" }]],
    ["conditions that are not an array", [{ ...trigger, filter: { conditions: {} } }]],
    ["an unknown operator", [{ ...trigger, filter: { conditions: [{ field: "a", operator: "like" }] } }]],
    ["a negative triggerCount", [{ ...trigger, triggerCount: -1 }]],
    ["maxWaitMs below windowMs", [{ ...trigger, debounce: { enabled: true, windowMs: 500, maxWaitMs: 100 } }]],
    ["a duplicate id", [trigger, trigger]],
  ])("refuses %s", (_label, raw) => {
    expect(validateImportedTriggers(raw).length).toBeGreaterThan(0);
  });
});

describe("normalizing imported entries", () => {
  it("assigns the new id, drops run history and unknown fields", () => {
    const out = normalizeImportedCronJob({ ...job, lastRun: 1, nextRun: 2, extra: "x", action: { ...job.action, junk: 1 } }, "new");
    expect(out).toEqual({ ...job, id: "new" });
    const t = normalizeImportedTrigger({ ...trigger, triggerCount: 9, lastTriggered: 3, extra: 1 }, "new-t");
    expect(t).toEqual({ ...trigger, id: "new-t", triggerCount: 0 });
  });
});

describe("runtime shape checks", () => {
  it("accept what the scheduler and dispatcher can run, and nothing they would crash on", () => {
    expect(isRunnableCronJob(job)).toBe(true);
    expect(isRunnableCronJob({ ...job, action: undefined })).toBe(true);
    expect(isRunnableCronJob({ ...job, schedule: 1 })).toBe(false);
    expect(isRunnableCronJob({ ...job, quietHours: { enabled: true, start: 1 } })).toBe(false);
    expect(isRunnableCronJob(null)).toBe(false);
    expect(isRunnableTrigger(trigger)).toBe(true);
    expect(isRunnableTrigger({ ...trigger, action: undefined })).toBe(false);
    expect(isRunnableTrigger({ ...trigger, filter: { conditions: [null] } })).toBe(false);
    expect(isRunnableTrigger({ ...trigger, filter: { conditions: "x" } })).toBe(false);
  });
});
