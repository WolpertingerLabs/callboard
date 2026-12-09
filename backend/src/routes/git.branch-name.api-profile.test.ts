/**
 * POST /api/git/generate-branch-name sends the new chat's prompt with the
 * settings that chat will run on: its engine and its API profile. Once a
 * named harness profile exists, a request naming no profile is refused
 * (400 API_PROFILE_SCOPE_REQUIRED) rather than sent on the active profile.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const DATA = mkdtempSync(join(tmpdir(), "callboard-branch-name-profile-"));
process.env.CALLBOARD_DATA_DIR = DATA;
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

const generateBranchName = vi.hoisted(() => vi.fn(async (_prompt: string, _settings: unknown) => "feat/x"));
vi.mock("../services/quick-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/quick-completion.js")>()),
  generateBranchName,
}));

const { gitRouter } = await import("./git.js");
const { createApiProfile, updateApiProfile, deleteApiProfile } = await import("../services/api-profiles.js");
const { effectiveProvenance } = await import("../services/effective-settings.js");

const handler = (gitRouter as any).stack.find((layer: any) => layer.route?.path === "/generate-branch-name" && layer.route.methods.post).route.stack[0]
  .handle as (req: Request, res: Response) => Promise<void>;

async function post(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const out = { status: 200, body: undefined as any };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(payload: unknown) {
      out.body = payload;
      return res;
    },
  };
  await handler({ body } as unknown as Request, res as unknown as Response);
  return out;
}

beforeEach(() => generateBranchName.mockClear());

describe("generate-branch-name and API profiles", () => {
  it("with no named profiles, a request naming none runs as before", async () => {
    expect(await post({ prompt: "add a login page" })).toEqual({ status: 200, body: { branchName: "feat/x" } });
  });

  it("runs on the named profile, and refuses a request naming none once one exists", async () => {
    const cx = createApiProfile("codex", { name: "Branch codex" });
    updateApiProfile("codex", cx.id, { fields: { codexAuthMode: "api-key", codexApiKey: "sk-cx" } });
    try {
      const refused = await post({ prompt: "p", provider: "codex" });
      expect(refused).toMatchObject({ status: 400, body: { code: "API_PROFILE_SCOPE_REQUIRED" } });
      expect(generateBranchName).not.toHaveBeenCalled();

      expect((await post({ prompt: "p", provider: "codex", apiProfile: "branch CODEX" })).status).toBe(200);
      expect(effectiveProvenance(generateBranchName.mock.calls[0][1] as object)).toMatchObject({ harness: "codex", profileId: cx.id });
      // Naming Default explicitly is a choice too.
      expect((await post({ prompt: "p", provider: "codex", apiProfile: "default" })).status).toBe(200);

      expect(await post({ prompt: "p", provider: "codex", apiProfile: "No such profile" })).toMatchObject({
        status: 409,
        body: { code: "api_profile_missing" },
      });
      expect(await post({ prompt: "p", apiProfile: 42 })).toMatchObject({ status: 400 });
    } finally {
      deleteApiProfile("codex", cx.id);
    }
  });
});
