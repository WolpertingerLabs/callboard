/**
 * Effort checks made when a job, cron job or trigger is saved, or an agent
 * archive imported, judge the effort under the profile the step or action
 * will run on, not the provider's active one. A profile that does not exist
 * (or cannot run) skips the check instead of failing the save: the session
 * start refuses it. Saving a cron or trigger action still stores the
 * profile's id, so an unknown one, or one that isn't a string, is a 400.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenRaw } from "../routes/__fixtures__/raw-http.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-effort-profile-"));
process.env.CALLBOARD_DATA_DIR = DATA;
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

const checks = vi.hoisted(() => [] as Array<{ kind: string; settings: object }>);
vi.mock("./reasoning-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reasoning-capabilities.js")>()),
  assertReasoningEffort: vi.fn(async (input: { settings: object }) => void checks.push({ kind: "explicit", settings: input.settings })),
  assertStoredReasoningEffort: vi.fn(async (input: { settings: object }) => void checks.push({ kind: "stored", settings: input.settings })),
}));

const { assertJobReasoningEfforts } = await import("./job-reasoning-validation.js");
const { dropUnsupportedActionEfforts } = await import("../routes/agent-export-import.js");
const { agentCronJobsRouter } = await import("../routes/agent-cron-jobs.js");
const { agentTriggersRouter } = await import("../routes/agent-triggers.js");
const { createApiProfile } = await import("./api-profiles.js");
const { createAgent } = await import("./agent-file-service.js");
const { effectiveProvenance } = await import("./effective-settings.js");

createAgent({ name: "E", alias: "eff", description: "d", createdAt: 0 });
const cx = createApiProfile("codex", { name: "Effort codex" });
const profileOf = (i: number) => effectiveProvenance(checks[i].settings)?.profileId;

beforeEach(() => {
  checks.length = 0;
});

describe("job definitions", () => {
  it("a step is checked under its own profile, else the job default's on the default provider", async () => {
    await assertJobReasoningEfforts({
      defaults: { provider: "codex", apiProfile: cx.id, folder: DATA },
      steps: [
        { id: "a", type: "agent", prompt: "x", effort: "high" },
        { id: "b", type: "agent", prompt: "x", effort: "high", apiProfile: "default" },
        { id: "c", type: "agent", prompt: "x", effort: "high", provider: "claude-code" },
      ],
    });
    expect(checks.map((_, i) => profileOf(i))).toEqual([cx.id, "default", "default"]);
  });

  it("a profile that does not exist skips the check, not the save", async () => {
    await expect(
      assertJobReasoningEfforts({ steps: [{ id: "a", type: "agent", prompt: "x", folder: DATA, effort: "high", apiProfile: "Gone" }] }),
    ).resolves.toBeUndefined();
    expect(checks).toEqual([]);
  });
});

describe("agent archive import", () => {
  it("judges an imported action under its profile, and keeps the effort when the profile isn't here", async () => {
    const parsed = [
      { id: "1", action: { type: "start_session", provider: "codex", apiProfile: cx.id, effort: "high" } },
      { id: "2", action: { type: "start_session", provider: "codex", apiProfile: "Elsewhere", effort: "high" } },
    ];
    await dropUnsupportedActionEfforts("eff", "cron-jobs.json", parsed);
    expect(checks).toHaveLength(1);
    expect(profileOf(0)).toBe(cx.id);
    expect(parsed[1].action.effort).toBe("high");
  });
});

describe("cron and trigger routes", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/agents/:alias/cron-jobs", agentCronJobsRouter);
  app.use("/api/agents/:alias/triggers", agentTriggersRouter);
  const server = await listenRaw(app);
  afterAll(() => server.close());
  const post = (path: string, body: object) =>
    fetch(`${server.origin}/api/agents/eff/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const cron = (action: object) => post("cron-jobs", { name: "n", schedule: "0 0 1 1 *", type: "recurring", status: "paused", description: "d", action });
  const trigger = (action: object) => post("triggers", { name: "t", status: "paused", filter: { source: "github" }, action });

  it("check the effort under the action's profile and store its id", async () => {
    const res = await cron({ type: "start_session", provider: "codex", apiProfile: "effort CODEX", effort: "high" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { job: { action: { apiProfile: string } } }).job.action.apiProfile).toBe(cx.id);
    expect(profileOf(0)).toBe(cx.id);
    expect((await trigger({ type: "start_session", provider: "codex", apiProfile: cx.id, effort: "high" })).status).toBe(201);
    expect(profileOf(1)).toBe(cx.id);
  });

  it("refuse an unknown profile (there is no id to store) and a non-string one with a 400, not a crash", async () => {
    for (const send of [cron, trigger]) {
      const unknown = await send({ type: "start_session", provider: "codex", apiProfile: "Gone" });
      expect(unknown.status).toBe(400);
      expect(((await unknown.json()) as { code?: string }).code).toBe("api_profile_missing");
      const malformed = await send({ type: "start_session", apiProfile: 42 });
      expect(malformed.status).toBe(400);
      expect(((await malformed.json()) as { error: string }).error).toMatch(/apiProfile must be a string/);
    }
  });
});
