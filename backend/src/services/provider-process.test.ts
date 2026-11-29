/**
 * Recognising and stopping a provider process that outlived its daemon — on
 * real processes. The point of the fingerprint is that a reused pid never gets
 * an unrelated process killed, so every "kills" case has a "leaves alone"
 * control beside it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  RUN_MARKER_ENV,
  currentBootId,
  environHasMarker,
  findOwnChildWithMarker,
  isRecordedProcessAlive,
  newRunMarker,
  processStartTime,
  processTrackingAvailable,
  terminateOrphan,
  watchProviderProcess,
  type ProviderProcessRecord,
} from "./provider-process.js";

const children: ChildProcess[] = [];

/** A long-lived node process, optionally with a marker and a child of its own (a "tool"), optionally ignoring SIGTERM. */
function start(opts: { marker?: string; withToolChild?: boolean; ignoreTerm?: boolean } = {}): ChildProcess {
  const script = [
    opts.ignoreTerm ? "process.on('SIGTERM', () => {});" : "",
    opts.withToolChild ? "require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" : "",
    "setInterval(() => {}, 1000);",
    "process.stdout.write('ready');",
  ].join("");
  const child = spawn(process.execPath, ["-e", script], {
    env: { ...process.env, ...(opts.marker && { [RUN_MARKER_ENV]: opts.marker }) },
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  return child;
}

const ready = (child: ChildProcess) => new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return processStartTime(pid) !== null;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
};

afterEach(() => {
  for (const c of children.splice(0)) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
});

describe.skipIf(!processTrackingAvailable())("provider-process (Linux /proc)", () => {
  it("finds the daemon's child spawned with a marker, and fingerprints it", async () => {
    const marker = newRunMarker();
    start(); // an unrelated sibling, no marker
    const child = start({ marker });
    await ready(child);
    const rec = findOwnChildWithMarker(marker)!;
    expect(rec).toMatchObject({ pid: child.pid, marker });
    expect(rec.startTime).toBe(processStartTime(child.pid!));
    expect(rec.bootId).toBe(currentBootId() ?? undefined);
    expect(environHasMarker(child.pid!, marker)).toBe(true);
    expect(findOwnChildWithMarker(newRunMarker())).toBeNull();
  });

  it("watchProviderProcess reports the child once it appears", async () => {
    const marker = newRunMarker();
    const found = new Promise<ProviderProcessRecord>((resolve) => watchProviderProcess(marker, resolve, () => true, { pollMs: 20 }));
    const child = start({ marker });
    expect((await found).pid).toBe(child.pid);
  });

  it("a recorded process is alive only while pid, start time, boot and marker all match", async () => {
    const marker = newRunMarker();
    const child = start({ marker });
    await ready(child);
    const rec = findOwnChildWithMarker(marker)!;
    expect(isRecordedProcessAlive(rec)).toBe(true);
    // A reused pid: same number, another process (different start time).
    expect(isRecordedProcessAlive({ ...rec, startTime: String(Number(rec.startTime) - 1) })).toBe(false);
    // Same pid and start time but not spawned with this marker.
    expect(isRecordedProcessAlive({ ...rec, marker: newRunMarker() })).toBe(false);
    // Recorded before a reboot.
    if (rec.bootId) expect(isRecordedProcessAlive({ ...rec, bootId: "another-boot" })).toBe(false);
    // Never this process.
    expect(isRecordedProcessAlive({ ...rec, pid: process.pid, startTime: processStartTime(process.pid)! })).toBe(false);
  });

  it("kills a live orphan and the tool processes carrying its marker", async () => {
    const marker = newRunMarker();
    const cli = start({ marker, withToolChild: true });
    await ready(cli);
    const rec = findOwnChildWithMarker(marker)!;
    expect(await terminateOrphan(rec, { graceMs: 2000, pollMs: 25 })).toBe(true);
    expect(await until(() => !alive(cli.pid!))).toBe(true);
    // Nothing carrying the marker is left (the "tool" inherited the environment).
    const { readdirSync } = await import("node:fs");
    const left = readdirSync("/proc")
      .filter((n) => /^\d+$/.test(n))
      .map(Number)
      .filter((pid) => pid !== process.pid && environHasMarker(pid, marker));
    expect(left).toEqual([]);
  });

  it("SIGKILLs one that ignores SIGTERM, after the grace period", async () => {
    const marker = newRunMarker();
    const cli = start({ marker, ignoreTerm: true });
    await ready(cli);
    const rec = findOwnChildWithMarker(marker)!;
    expect(await terminateOrphan(rec, { graceMs: 300, pollMs: 25 })).toBe(true);
    expect(await until(() => !alive(cli.pid!))).toBe(true);
  });

  it("leaves a process alone when the record's fingerprint does not match (stale pid)", async () => {
    const marker = newRunMarker();
    const bystander = start({ marker: newRunMarker() });
    await ready(bystander);
    const stale: ProviderProcessRecord = {
      pid: bystander.pid!,
      startTime: String(Number(processStartTime(bystander.pid!)) + 7),
      marker,
      ...(currentBootId() && { bootId: currentBootId()! }),
    };
    expect(await terminateOrphan(stale, { graceMs: 200, pollMs: 25 })).toBe(true); // nothing of that run is alive
    expect(alive(bystander.pid!)).toBe(true);

    // Right start time, but a marker the process was never spawned with.
    const unmarked: ProviderProcessRecord = { ...stale, startTime: processStartTime(bystander.pid!)! };
    await terminateOrphan(unmarked, { graceMs: 200, pollMs: 25 });
    expect(alive(bystander.pid!)).toBe(true);
  });
});
