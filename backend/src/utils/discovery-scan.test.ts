import { describe, expect, it } from "vitest";
import { createYielder, mapLimit, ScanBudget, SingleFlight } from "./discovery-scan.js";

describe("mapLimit", () => {
  it("keeps order and never exceeds the concurrency limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 0, 6], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0, 60]);
    expect(peak).toBe(3);
  });

  it("stops starting work once shouldStop says so, leaving the rest undefined", async () => {
    let started = 0;
    const out = await mapLimit(
      [1, 2, 3, 4, 5],
      1,
      async (n) => {
        started++;
        return n;
      },
      () => started >= 2,
    );
    expect(out.filter((v) => v !== undefined)).toEqual([1, 2]);
  });

  it("handles an empty list", async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
  });
});

describe("ScanBudget", () => {
  it("allows exactly maxEntries takes, then reports why it stopped", () => {
    const budget = new ScanBudget({ maxEntries: 2, maxMs: 60_000 });
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(false);
    expect(budget.exhausted).toBe(true);
    expect(budget.reason).toMatch(/2 entries/);
  });

  it("stops on its deadline", () => {
    const budget = new ScanBudget({ maxEntries: 1000, maxMs: -1 });
    expect(budget.take()).toBe(false);
    expect(budget.reason).toMatch(/ms/);
  });
});

describe("SingleFlight", () => {
  it("shares one call among concurrent callers and forgets it once settled", async () => {
    const flight = new SingleFlight<number>();
    let calls = 0;
    const fn = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return calls;
    };
    const results = await Promise.all(Array.from({ length: 10 }, () => flight.run("k", fn)));
    expect(results).toEqual(Array(10).fill(1));
    expect(calls).toBe(1);
    expect(flight.size).toBe(0);
    expect(await flight.run("k", fn)).toBe(2);
  });

  it("does not share across keys, and a rejection reaches every waiter", async () => {
    const flight = new SingleFlight<string>();
    const a = flight.run("a", async () => "a");
    const b = flight.run("b", async () => "b");
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
    const failing = () => flight.run("x", async () => Promise.reject(new Error("boom")));
    await expect(Promise.all([failing(), failing()])).rejects.toThrow("boom");
    expect(flight.size).toBe(0);
  });
});

describe("createYielder", () => {
  it("waits for a turn on its first call, is a no-op inside its slice, and yields to timers after it", async () => {
    const maybeYield = createYielder(5);
    await maybeYield();
    expect(maybeYield()).toBeUndefined();
    let timerRan = false;
    setTimeout(() => (timerRan = true), 0);
    const start = performance.now();
    while (performance.now() - start < 10);
    const pause = maybeYield();
    expect(pause).toBeInstanceOf(Promise);
    await pause;
    await new Promise((r) => setImmediate(r));
    expect(timerRan).toBe(true);
  });

  it("hands out one turn per loop iteration, so concurrent loops cannot stack their slices", async () => {
    // Four loops each burn 20 ms per slice with a 1 ms slice setting; a 1 ms
    // timer chain must still get in between every slice.
    let maxGap = 0;
    let last = performance.now();
    let stop = false;
    const tick = () => {
      if (stop) return;
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      setTimeout(tick, 1);
    };
    setTimeout(tick, 1);
    const loop = async () => {
      const maybeYield = createYielder(1);
      for (let i = 0; i < 5; i++) {
        await maybeYield();
        const start = performance.now();
        while (performance.now() - start < 20);
      }
    };
    await Promise.all([loop(), loop(), loop(), loop()]);
    stop = true;
    // One 20 ms slice plus scheduling slack, never four slices back to back (80 ms).
    expect(maxGap).toBeLessThan(60);
  });
});
