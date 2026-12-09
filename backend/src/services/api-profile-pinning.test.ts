/**
 * Automations store the API profile they run on by id: a cron or trigger
 * action, a job's defaults, steps and parallel branches. Renaming a profile, or
 * deleting it and making a new one with the same name, must never re-target
 * an automation. And no profile name may look like an id, since refs are
 * looked up by id first.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-profile-pinning-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { createApiProfile, deleteApiProfile, updateApiProfile, ApiProfileWriteError } = await import("./api-profiles.js");
const { apiProfileNamesById, pinActionApiProfile, pinJobDefinitionApiProfiles } = await import("./api-profile-choice.js");
const { createCronJob, getCronJob, updateCronJob } = await import("./agent-cron-jobs.js");
const { createJob, getJob } = await import("./job-store.js");
const { resolveApiProfileRefNow } = await import("./api-profiles.js");

describe("names", () => {
  it("refuses a name shaped like a profile id", () => {
    const real = createApiProfile("claude-code", { name: "Real" });
    expect(() => createApiProfile("claude-code", { name: real.id })).toThrow(ApiProfileWriteError);
    expect(() => createApiProfile("codex", { name: "PROF_abc" })).toThrow(/looks like a profile id/);
    expect(() => updateApiProfile("claude-code", real.id, { name: "prof_123" })).toThrow(/looks like a profile id/);
    // A name that merely contains it is fine.
    expect(createApiProfile("claude-code", { name: "my prof_x" }).name).toBe("my prof_x");
  });
});

describe("pinning", () => {
  it("a cron action stores the id; a rename or a same-name replacement doesn't re-target it", () => {
    const hipaa = createApiProfile("claude-code", { name: "HIPAA" });
    const job = createCronJob("pin-agent", {
      name: "j",
      schedule: "0 9 * * *",
      type: "recurring",
      status: "paused",
      description: "",
      action: { type: "start_session", prompt: "p", apiProfile: "hipaa" },
    });
    expect(job.action.apiProfile).toBe(hipaa.id);
    updateApiProfile("claude-code", hipaa.id, { name: "Renamed" });
    expect(getCronJob("pin-agent", job.id)!.action.apiProfile).toBe(hipaa.id);
    // Delete and recreate the name: the job still names the deleted id, so it fails closed at run time.
    deleteApiProfile("claude-code", hipaa.id);
    const impostor = createApiProfile("claude-code", { name: "HIPAA" });
    expect(getCronJob("pin-agent", job.id)!.action.apiProfile).not.toBe(impostor.id);
    // Updates pin too.
    expect(updateCronJob("pin-agent", job.id, { action: { type: "start_session", prompt: "p", apiProfile: "HIPAA" } })!.action.apiProfile).toBe(impostor.id);
  });

  it("an action on another engine resolves against that engine's profiles", () => {
    const cx = createApiProfile("codex", { name: "Codex work" });
    expect(pinActionApiProfile({ provider: "codex", apiProfile: "codex WORK" }).apiProfile).toBe(cx.id);
    expect(() => pinActionApiProfile({ provider: "claude-code", apiProfile: "Codex work" })).toThrow(/no Claude Code API profile/);
    expect(pinActionApiProfile({ provider: "codex", apiProfile: "default" }).apiProfile).toBe("default");
    expect(pinActionApiProfile({ provider: "codex" })).toEqual({ provider: "codex" });
  });

  it("a job definition's defaults, steps and branches are stored by id; unknown names are validation errors", () => {
    const cc = createApiProfile("claude-code", { name: "Job CC" });
    const cx = createApiProfile("codex", { name: "Job CX" });
    const job = createJob({
      id: "pin-job",
      name: "Pin job",
      defaults: { folder: dataDir, apiProfile: "job cc" },
      steps: [
        { id: "a", type: "agent", prompt: "x", apiProfile: "Job CC" },
        { id: "b", type: "agent", prompt: "x", provider: "codex", apiProfile: "job cx" },
        { id: "c", type: "parallel", mode: "all", branches: [{ id: "c1", type: "agent", prompt: "x", provider: "codex", apiProfile: "Job CX" }] },
      ],
    } as never);
    const stored = getJob(job.id)! as never as {
      defaults: { apiProfile: string };
      steps: Array<{ apiProfile?: string; branches?: Array<{ apiProfile: string }> }>;
    };
    expect(stored.defaults.apiProfile).toBe(cc.id);
    expect(stored.steps[0].apiProfile).toBe(cc.id);
    expect(stored.steps[1].apiProfile).toBe(cx.id);
    expect(stored.steps[2].branches![0].apiProfile).toBe(cx.id);

    const { errors } = pinJobDefinitionApiProfiles({ steps: [{ id: "z", type: "agent", prompt: "x", apiProfile: "Nope" }] } as never);
    expect(errors).toEqual([expect.stringMatching(/step "z" apiProfile: There is no Claude Code API profile "Nope"/)]);
  });

  it("names every named profile by id for display, and never carries a credential", () => {
    const p = createApiProfile("pi", { name: "pi named" });
    updateApiProfile("pi", p.id, { fields: { piApiKey: "pi-secret-key-0000" } });
    const names = apiProfileNamesById();
    expect(names[p.id]).toBe("pi named");
    expect(JSON.stringify(names)).not.toContain("pi-secret-key-0000");
    expect(resolveApiProfileRefNow("pi", "PI NAMED")).toBe(p.id);
  });
});

describe("job export and import", () => {
  it("the export names the profiles the job references; an import missing one says which it wanted", async () => {
    const { exportJobEnvelope, importJobDefinition, JobValidationError } = await import("./job-store.js");
    const { deleteApiProfile } = await import("./api-profiles.js");
    const travelling = createApiProfile("claude-code", { name: "Travelling HIPAA" });
    createJob({ id: "export-me", name: "Export me", steps: [{ id: "a", type: "agent", prompt: "x", apiProfile: "travelling hipaa" }] } as never);
    const envelope = exportJobEnvelope("export-me")!;
    expect(envelope.apiProfileNames).toEqual({ [travelling.id]: "Travelling HIPAA" });
    expect(JSON.stringify(envelope)).not.toMatch(/sk-|apiKey/);

    deleteApiProfile("claude-code", travelling.id); // as on another install
    let caught: unknown;
    try {
      importJobDefinition(envelope, { mode: "copy" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JobValidationError);
    expect((caught as InstanceType<typeof JobValidationError>).errors.join("\n")).toMatch(/the profile named "Travelling HIPAA" where this job was exported/);
  });
});
