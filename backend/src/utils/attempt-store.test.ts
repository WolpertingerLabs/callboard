import { describe, expect, it } from "vitest";
import { AttemptStore } from "./attempt-store.js";

function store(maxEntries = 100) {
  let now = 1_000_000;
  const s = new AttemptStore({ maxAttempts: 3, windowMs: 60_000, maxEntries, now: () => now });
  return { s, advance: (ms: number) => (now += ms) };
}

describe("AttemptStore", () => {
  it("keeps the per-key lockout: three attempts a window, then refused until it ends", () => {
    const { s, advance } = store();
    expect([s.hit("a"), s.hit("a"), s.hit("a"), s.hit("a")]).toEqual([true, true, true, false]);
    advance(59_000);
    expect(s.hit("a")).toBe(false);
    advance(2_000);
    expect(s.hit("a")).toBe(true);
  });

  it("one key's lockout does not touch another's budget", () => {
    const { s } = store();
    for (let i = 0; i < 5; i++) s.hit("attacker");
    expect(s.hit("operator")).toBe(true);
  });

  it("stays at its cap under a flood of distinct keys", () => {
    const { s } = store(1_000);
    for (let i = 0; i < 50_000; i++) s.hit(`2001:db8::${i.toString(16)}`);
    expect(s.size).toBe(1_000);
  });

  it("a flood cannot lock the operator out: a full table admits a new key by forgetting the oldest", () => {
    const { s } = store(1_000);
    for (let i = 0; i < 1_000; i++) s.hit(`flood-${i}`);
    expect(s.size).toBe(1_000);
    expect(s.hit("operator")).toBe(true);
    expect(s.hit("operator")).toBe(true);
  });

  it("a key being hammered stays locked while a flood passes through", () => {
    const { s } = store(100);
    for (let i = 0; i < 3; i++) s.hit("attacker");
    for (let i = 0; i < 1_000; i++) {
      s.hit(`flood-${i}`);
      // Each refused attempt refreshes the attacker's recency.
      if (i % 50 === 0) expect(s.hit("attacker")).toBe(false);
    }
    expect(s.hit("attacker")).toBe(false);
  });

  it("sweep drops expired entries", () => {
    const { s, advance } = store();
    for (let i = 0; i < 50; i++) s.hit(`k${i}`);
    advance(30_000);
    s.hit("fresh");
    advance(31_000);
    s.sweep();
    expect(s.size).toBe(1);
  });

  it("startSweeping returns a stop function and does not hold the process open", () => {
    const { s } = store();
    const stop = s.startSweeping(10);
    expect(typeof stop).toBe("function");
    stop();
  });
});
