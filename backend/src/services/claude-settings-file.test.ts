/**
 * The flag-settings file (claude-settings-file.ts): private, deletable, and
 * swept only when the daemon that wrote it is provably gone. That nothing from
 * it reaches argv is checked against the real CLI in claude.repoHooks.sdk.test.ts.
 */
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-settings-file-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const { writeClaudeSettingsFile, sweepClaudeSettingsFiles, CLAUDE_SETTINGS_DIR, ownerIsGone, processStartTicks } = await import("./claude-settings-file.js");
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

/** A fake instance dir owned by `owner`, holding one settings file. */
function instance(name: string, owner: object | null): { dir: string; file: string } {
  const dir = join(CLAUDE_SETTINGS_DIR, name);
  mkdirSync(dir, { recursive: true });
  if (owner) writeFileSync(join(dir, "owner.json"), JSON.stringify(owner));
  const file = join(dir, "s.json");
  writeFileSync(file, "{}");
  return { dir, file };
}

describe("claude settings file", () => {
  it("writes the object to a fresh 0600 file in this daemon's 0700 instance dir, and dispose deletes it once", () => {
    const f = writeClaudeSettingsFile({ disableAllHooks: true, env: { K: "secret" } });
    expect(JSON.parse(readFileSync(f.path, "utf-8"))).toEqual({ disableAllHooks: true, env: { K: "secret" } });
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    const inst = dirname(f.path);
    expect(basename(inst)).toMatch(new RegExp(`^${process.pid}-[0-9a-f]{12}$`));
    for (const d of [inst, CLAUDE_SETTINGS_DIR, join(dataDir, "run")]) expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(inst, "owner.json"), "utf-8")).pid).toBe(process.pid);
    const g = writeClaudeSettingsFile({});
    expect(dirname(g.path)).toBe(inst);
    f.dispose();
    f.dispose();
    expect(existsSync(f.path)).toBe(false);
    g.dispose();
  });

  it("ownerIsGone: a dead pid is gone; a live pid with the same start time isn't; a reused pid (other start time) is", () => {
    expect(ownerIsGone({ pid: 999_999_999 })).toBe(true);
    const parentTicks = processStartTicks(process.ppid);
    expect(ownerIsGone({ pid: process.ppid, startTicks: parentTicks })).toBe(false);
    if (parentTicks !== undefined) expect(ownerIsGone({ pid: process.ppid, startTicks: "1" })).toBe(true);
    expect(ownerIsGone({ pid: process.ppid })).toBe(false); // can't tell ⇒ alive
  });

  it("the startup sweep removes only instances whose daemon is provably gone", () => {
    const mine = writeClaudeSettingsFile({});
    const dead = instance("999999999-aaaaaaaaaaaa", { pid: 999_999_999 });
    const otherLive = instance(`${process.ppid}-bbbbbbbbbbbb`, { pid: process.ppid, startTicks: processStartTicks(process.ppid) });
    const reused = instance(`${process.ppid}-cccccccccccc`, { pid: process.ppid, startTicks: "1" });
    const fresh = instance("0-dddddddddddd", null); // owner.json not written yet
    const oldOwnerless = instance("0-eeeeeeeeeeee", null);
    utimesSync(oldOwnerless.dir, new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));
    const legacyDead = join(CLAUDE_SETTINGS_DIR, "999999998-deadbeef.json");
    writeFileSync(legacyDead, "{}");
    const legacyLive = join(CLAUDE_SETTINGS_DIR, `${process.ppid}-cafecafe.json`);
    writeFileSync(legacyLive, "{}");

    const removed = sweepClaudeSettingsFiles();
    expect(existsSync(dead.dir)).toBe(false);
    expect(existsSync(oldOwnerless.dir)).toBe(false);
    expect(existsSync(legacyDead)).toBe(false);
    expect(existsSync(otherLive.file)).toBe(true); // a second daemon on this data dir keeps its live files
    expect(existsSync(fresh.file)).toBe(true);
    expect(existsSync(legacyLive)).toBe(true);
    expect(existsSync(mine.path)).toBe(true);
    if (processStartTicks(process.ppid) !== undefined) expect(existsSync(reused.dir)).toBe(false);
    expect(removed).toBeGreaterThanOrEqual(3);
    mine.dispose();
  });
});
