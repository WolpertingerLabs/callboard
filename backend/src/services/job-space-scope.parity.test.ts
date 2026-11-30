/**
 * `landingFor` (job-space-scope.ts) repeats `resolveNewChatSpace`'s no-tree
 * path rather than importing it (an import cycle). This pins the two to the
 * same answer across a table of requested spaces and folders, so they can't
 * drift: live, unknown, archived and absent requests, the default space by
 * id, and folders matching a space's rule, below it, outside every rule,
 * and empty.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "callboard-landing-parity-")));
process.env.CALLBOARD_DATA_DIR = join(tmpRoot, "data");
mkdirSync(join(tmpRoot, "data"), { recursive: true });
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

vi.mock("./claude.js", () => ({ getActiveSession: () => undefined, hasPendingRequest: () => false }));

const { landingFor } = await import("./job-space-scope.js");
const { resolveNewChatSpace } = await import("./space-service.js");
const { createSpace, updateSpace } = await import("./space-store.js");

const ruled = join(tmpRoot, "ruled");
const globbed = join(tmpRoot, "globbed");
const elsewhere = join(tmpRoot, "elsewhere");
for (const d of [ruled, join(ruled, "deep", "er"), globbed, join(globbed, "a"), elsewhere]) mkdirSync(d, { recursive: true });

const plainRule = createSpace({ name: "Plain rule", agentScope: { plugins: [] }, folderRules: [ruled] });
const globRule = createSpace({ name: "Glob rule", folderRules: [`${globbed}/**`] });
const live = createSpace({ name: "Live" });
const archived = createSpace({ name: "Archived", folderRules: [elsewhere] });
updateSpace(archived.id, { archived: true });

const REQUESTS: (string | undefined)[] = [undefined, "", live.id, plainRule.id, "default", "sp_unknown", archived.id];
const FOLDERS = [ruled, join(ruled, "deep", "er"), globbed, join(globbed, "a"), elsewhere, tmpRoot, "/", "", "{{inputs.dir}}", join(ruled, "..", "ruled")];

describe("landingFor agrees with resolveNewChatSpace (no tree to join)", () => {
  const cases = REQUESTS.flatMap((requested) => FOLDERS.map((folder) => [requested ?? "(none)", folder || "(empty)", requested, folder] as const));
  it.each(cases)("requested %s, folder %s", (_r, _f, requested, folder) => {
    expect(landingFor(requested, folder)).toBe(resolveNewChatSpace({ requested, folder }));
  });

  it("the table really exercises both branches: folder rules and the request each decide some cases", () => {
    const answers = new Set(cases.map(([, , requested, folder]) => landingFor(requested, folder)));
    expect(answers).toEqual(new Set([plainRule.id, globRule.id, live.id, "default"]));
  });
});
