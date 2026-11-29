/**
 * The spawn contributor refuses every engine's session once a protected root
 * has moved since it was recorded (#646 review B3): Claude Code's deny rules
 * and the canUseTool and pi gates name paths, so a renamed data dir would
 * leave its moved copy outside all of them.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "contributor-identity-"));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
const repo = join(root, "repo");
for (const d of [join(dataDir, "operator"), repo]) mkdirSync(d, { recursive: true });
const saved = { HOME: process.env.HOME, CALLBOARD_DATA_DIR: process.env.CALLBOARD_DATA_DIR };
process.env.HOME = home;
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

const { protectedPathsContributor } = await import("./claude-protected-paths.js");
const { recordProtectedRoots } = await import("./protected-root-identity.js");
const ctx = (providerKind: string) => ({ providerKind, cwd: repo, env: () => ({}), codeExecution: () => "allow" as const, mode: () => undefined });

describe("protected-paths contributor: moved roots", () => {
  it("refuses Claude Code, pi and Codex sessions while the data dir is moved; passes again once it's back", async () => {
    recordProtectedRoots();
    for (const kind of ["claude-code", "pi", "codex"]) expect((await protectedPathsContributor.contribute(ctx(kind)))?.refusal, kind).toBeUndefined();
    renameSync(dataDir, `${dataDir}.moved`);
    try {
      for (const kind of ["claude-code", "pi", "codex"])
        expect((await protectedPathsContributor.contribute(ctx(kind)))?.refusal, kind).toMatch(
          /Refusing to start a session: Callboard's control files have moved/,
        );
    } finally {
      renameSync(`${dataDir}.moved`, dataDir);
    }
    // The same directory back in place (same inode): fine again.
    expect((await protectedPathsContributor.contribute(ctx("claude-code")))?.refusal).toBeUndefined();
  });
});
