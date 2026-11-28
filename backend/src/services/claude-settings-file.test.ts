/**
 * The flag-settings file (claude-settings-file.ts): private, deletable, swept.
 * That nothing from it reaches argv is checked against the real CLI in
 * claude.repoHooks.sdk.test.ts.
 */
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-settings-file-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const { writeClaudeSettingsFile, sweepClaudeSettingsFiles, CLAUDE_SETTINGS_DIR } = await import("./claude-settings-file.js");
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

describe("claude settings file", () => {
  it("writes the object to a fresh 0600 file in a 0700 dir, and dispose deletes it once", () => {
    const f = writeClaudeSettingsFile({ disableAllHooks: true, env: { K: "secret" } });
    expect(JSON.parse(readFileSync(f.path, "utf-8"))).toEqual({ disableAllHooks: true, env: { K: "secret" } });
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(f.path)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, "run")).mode & 0o777).toBe(0o700);
    const g = writeClaudeSettingsFile({});
    expect(g.path).not.toBe(f.path);
    f.dispose();
    f.dispose();
    expect(existsSync(f.path)).toBe(false);
    g.dispose();
  });

  it("the startup sweep removes other daemons' files and keeps this one's", () => {
    const mine = writeClaudeSettingsFile({});
    const stale = join(CLAUDE_SETTINGS_DIR, "999999999-deadbeef.json");
    writeFileSync(stale, "{}");
    expect(sweepClaudeSettingsFiles()).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(mine.path)).toBe(true);
    mine.dispose();
  });
});
