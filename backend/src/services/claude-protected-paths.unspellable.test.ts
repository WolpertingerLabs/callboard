/**
 * A data dir whose path a permission rule can't spell (parentheses): no deny
 * rule for its entries, so when the chat's folder contains them the in-folder
 * read tools get `ask` rules instead and every call reaches the gate.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "claude-unspellable-"));
const home = join(root, "home");
const dataDir = join(root, "data (dev)");
const elsewhere = join(root, "repo");
for (const d of [join(dataDir, "operator"), home, elsewhere]) mkdirSync(d, { recursive: true });
const saved = { HOME: process.env.HOME, CALLBOARD_DATA_DIR: process.env.CALLBOARD_DATA_DIR };
process.env.HOME = home;
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

const { IN_FOLDER_READ_TOOLS, protectedPathDenyRules, protectedPathsContributor, withProtectedPathGate } = await import("./claude-protected-paths.js");

const ctx = (cwd: string) => ({ providerKind: "claude-code", cwd, env: () => ({}), codeExecution: () => "ask" as const, mode: () => undefined });
type Perms = { permissions?: { deny?: string[]; ask?: string[] } };

describe("unspellable protected paths", () => {
  it("get no deny rule (they are reported instead)", () => {
    const { rules, skipped } = protectedPathDenyRules();
    expect(rules.some((r) => r.includes(dataDir))).toBe(false);
    expect(skipped).toContain(join(dataDir, "operator"));
  });

  it("a chat whose folder contains them sends the in-folder read tools to canUseTool", async () => {
    const out = (await protectedPathsContributor.contribute(ctx(dataDir))) as { settings: Perms };
    expect(out.settings.permissions?.ask).toEqual([...IN_FOLDER_READ_TOOLS]);
  });

  it("a chat elsewhere is unchanged (no ask rules, no extra prompts)", async () => {
    const out = (await protectedPathsContributor.contribute(ctx(elsewhere))) as { settings: Perms };
    expect(out.settings.permissions?.ask).toBeUndefined();
  });

  it("the gate then refuses on every level without asking", async () => {
    let asked = 0;
    const gate = withProtectedPathGate(
      (async () => {
        asked++;
        return { behavior: "allow" as const, updatedInput: {} };
      }) as unknown as Parameters<typeof withProtectedPathGate>[0],
      { cwd: dataDir },
    );
    expect(await gate("Read", { file_path: "operator/seal.key" }, {} as never)).toMatchObject({ behavior: "deny", interrupt: false });
    expect(asked).toBe(0);
  });
});
