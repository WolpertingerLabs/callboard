/**
 * The heartbeat answers "when was the previous process last alive?" — so the
 * previous value must be read before this process's first write replaces it.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-heartbeat-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const file = join(tmpRoot, "daemon-heartbeat.json");

const { readPreviousHeartbeat, writeHeartbeat, startDaemonHeartbeat, resetDaemonHeartbeatForTesting, BOOT_AT } = await import("./daemon-heartbeat.js");

afterAll(() => {
  resetDaemonHeartbeatForTesting();
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  resetDaemonHeartbeatForTesting();
  rmSync(file, { force: true });
});

describe("daemon heartbeat", () => {
  it("keeps the previous process's value after this one writes", () => {
    writeFileSync(file, JSON.stringify({ pid: 1, bootedAt: "2026-01-01T00:00:00.000Z", lastAliveAt: "2026-01-01T01:00:00.000Z" }));
    writeHeartbeat();
    expect(readPreviousHeartbeat()).toEqual({ pid: 1, bootedAt: "2026-01-01T00:00:00.000Z", lastAliveAt: "2026-01-01T01:00:00.000Z" });
    const now = JSON.parse(readFileSync(file, "utf8"));
    expect(now).toMatchObject({ pid: process.pid, bootedAt: new Date(BOOT_AT).toISOString() });
    expect(Date.parse(now.lastAliveAt)).toBeGreaterThanOrEqual(BOOT_AT);
  });

  it("is null on a first boot, and after starting the timer", () => {
    startDaemonHeartbeat(60_000);
    expect(readPreviousHeartbeat()).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
  });

  it("ignores an unreadable file or an unparseable time", () => {
    writeFileSync(file, "{not json");
    expect(readPreviousHeartbeat()).toBeNull();
    resetDaemonHeartbeatForTesting();
    writeFileSync(file, JSON.stringify({ lastAliveAt: "yesterday-ish" }));
    expect(readPreviousHeartbeat()).toEqual({});
  });
});
