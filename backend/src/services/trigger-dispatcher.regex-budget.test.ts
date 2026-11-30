/**
 * Trigger regexes that pass the static safety check but are still slow
 * (polynomial backtracking): one event's dispatch must stay bounded however
 * many such triggers exist, a legitimate trigger must not be starved by them,
 * and a trigger that keeps timing out is paused with a visible reason.
 *
 * Real trigger store, dispatcher and trigger routes on a temp data dir; only
 * the agent executor is stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Trigger } from "shared";
import { listenRaw, type RawServer } from "../routes/__fixtures__/raw-http.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-regex-budget-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const executeAgent = vi.hoisted(() => vi.fn(async (_opts: Record<string, unknown>) => ({ chatId: "chat-1" })));
vi.mock("./agent-executor.js", () => ({ executeAgent }));
vi.mock("./reasoning-capabilities.js", () => ({ assertReasoningEffort: vi.fn(async () => {}), assertStoredReasoningEffort: vi.fn(async () => {}) }));

const { dispatchEvent, backtestFilter, TRIGGER_TIMEOUT_LIMIT, agentOwner, registerEphemeralEventListener, unregisterEphemeralEventListener } =
  await import("./trigger-dispatcher.js");
const { MAX_MATCHES_CONDITIONS_PER_AGENT } = await import("./automation-schema.js");
const { createAgent, getAgentDataDir } = await import("./agent-file-service.js");
const { listTriggers } = await import("./agent-triggers.js");
const { agentTriggersRouter, MAX_BACKTEST_EVENTS } = await import("../routes/agent-triggers.js");
const { EVENT_REGEX_BUDGET_MS } = await import("../utils/safe-regex.js");

let server: RawServer;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/agents/:alias/triggers", agentTriggersRouter);
  server = await listenRaw(app);
});

afterAll(async () => {
  await server.close();
  rmSync(DATA, { recursive: true, force: true });
});

beforeEach(() => {
  executeAgent.mockClear();
  rmSync(join(DATA, "agents"), { recursive: true, force: true });
});

/** Passes the static check (no nested quantifiers), but backtracks polynomially: minutes on SLOW_INPUT. */
const slowPattern = (i: number) => `^a*a*a*a*b${i}`;
const SLOW_INPUT = "a".repeat(3000);

const trigger = (id: string, pattern: string): Trigger => ({
  id,
  name: id,
  description: "",
  status: "active",
  filter: { source: "hook", conditions: [{ field: "body", operator: "matches", value: pattern }] },
  action: { type: "start_session", prompt: `fired ${id}` },
  triggerCount: 0,
});

function agentWithTriggers(alias: string, triggers: Trigger[]): void {
  createAgent({ name: alias, alias, description: "d", createdAt: 1 });
  writeFileSync(join(getAgentDataDir(alias), "triggers.json"), JSON.stringify(triggers));
}

let eventId = 0;
const event = () => ({ id: ++eventId, source: "hook", eventType: "msg", receivedAt: new Date().toISOString(), data: { body: SLOW_INPUT } }) as never;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Longest gap seen by a 1ms timer chain while `run` executes: how long the event loop was blocked. */
async function eventLoopDrift(run: () => void): Promise<number> {
  let last = performance.now();
  let worst = 0;
  let running = true;
  const tick = () => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
    if (running) setTimeout(tick, 1);
  };
  setTimeout(tick, 1);
  await sleep(20);
  run();
  await sleep(20);
  running = false;
  await sleep(5);
  return worst;
}

const firedPrompts = () => executeAgent.mock.calls.map(([opts]) => opts.prompt);

describe("dispatch under a per-event regex budget", () => {
  it("500 slow triggers stall one event by well under 250ms", async () => {
    agentWithTriggers(
      "many",
      Array.from({ length: 500 }, (_, i) => trigger(`slow-${String(i).padStart(3, "0")}`, slowPattern(i))),
    );
    for (let i = 0; i < 3; i++) {
      const drift = await eventLoopDrift(() => dispatchEvent(event()));
      expect(drift).toBeLessThan(250);
    }
    expect(executeAgent).not.toHaveBeenCalled();
  });

  it("a fast trigger listed after the slow ones fires, and keeps firing once they are paused", async () => {
    const slow = Array.from({ length: 4 }, (_, i) => trigger(`starve-${i}`, slowPattern(i)));
    agentWithTriggers("starve", [...slow, trigger("starve-fast", "^a+$")]);

    // Within one owner, triggers that timed out go after clean ones: each
    // event at most one new slow trigger spends the owner's share, so the
    // fast one gets budget once every slow one has timed out once.
    for (let i = 0; i < 5; i++) dispatchEvent(event());
    expect(firedPrompts()).toContain("fired starve-fast");

    // Within a bounded number of events every slow trigger is paused.
    for (let i = 0; i < 20 && listTriggers("starve").some((t) => t.id !== "starve-fast" && t.status === "active"); i++) dispatchEvent(event());
    const after = listTriggers("starve");
    for (const t of after.filter((t) => t.id !== "starve-fast")) {
      expect(t.status).toBe("paused");
      expect(t.pausedReason).toMatch(/Paused automatically/);
    }

    // With them paused, the fast trigger fires on every event, quickly.
    executeAgent.mockClear();
    const started = performance.now();
    dispatchEvent(event());
    expect(performance.now() - started).toBeLessThan(EVENT_REGEX_BUDGET_MS);
    expect(firedPrompts()).toEqual(["fired starve-fast"]);
    expect(after.find((t) => t.id === "starve-fast")!.status).toBe("active");
  });
});

describe("auto-pause", () => {
  it(`pauses a trigger after ${TRIGGER_TIMEOUT_LIMIT} timeouts with a visible reason, and resuming clears it`, async () => {
    agentWithTriggers("pausing", [trigger("pausing-slow", slowPattern(0))]);
    for (let i = 1; i < TRIGGER_TIMEOUT_LIMIT; i++) {
      dispatchEvent(event());
      expect(listTriggers("pausing")[0].status).toBe("active");
    }
    dispatchEvent(event());
    const [paused] = listTriggers("pausing");
    expect(paused.status).toBe("paused");
    expect(paused.pausedReason).toMatch(/timed out on 3 events/);

    // The trigger list (the UI's source) carries the reason.
    const listed = (await (await fetch(`${server.origin}/api/agents/pausing/triggers`)).json()) as { triggers: Trigger[] };
    expect(listed.triggers[0].pausedReason).toBe(paused.pausedReason);

    // A paused trigger costs nothing.
    const started = performance.now();
    dispatchEvent(event());
    expect(performance.now() - started).toBeLessThan(20);

    // Resuming clears the reason and starts the count again from zero.
    const resumed = await fetch(`${server.origin}/api/agents/pausing/triggers/pausing-slow`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "active", pausedReason: "forged" }),
    });
    expect(resumed.status).toBe(200);
    expect(listTriggers("pausing")[0].pausedReason).toBeUndefined();
    dispatchEvent(event());
    expect(listTriggers("pausing")[0].status).toBe("active");
  });
});

describe("backtest", () => {
  const backtest = (body: unknown) =>
    fetch(`${server.origin}/api/agents/bt/triggers/backtest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("refuses an unsafe filter and an out-of-range limit", async () => {
    createAgent({ name: "bt", alias: "bt", description: "d", createdAt: 1 });
    expect((await backtest({ filter: { conditions: [{ field: "x", operator: "matches", value: "^(a+)+$" }] } })).status).toBe(400);
    expect((await backtest({ filter: {}, limit: MAX_BACKTEST_EVENTS + 1 })).status).toBe(400);
    expect((await backtest({ filter: {}, limit: "all" })).status).toBe(400);
    expect((await backtest({ filter: {}, limit: 10 })).status).toBe(200);
  });

  it("spends one budget across every event and says when it ran out", () => {
    const events = Array.from({ length: 50 }, () => event());
    const filter = trigger("bt", slowPattern(0)).filter;
    const started = performance.now();
    const result = backtestFilter(events, filter);
    expect(performance.now() - started).toBeLessThan(250);
    expect(result).toEqual({ matches: [], budgetExhausted: true });
    expect(backtestFilter(events, trigger("bt", "^a+$").filter)).toEqual({ matches: events, budgetExhausted: false });
  });
});

describe("one agent cannot starve another agent's regex triggers", () => {
  /** Agent B: one legitimate regex trigger that matches every test event. */
  const victim = () => agentWithTriggers("b-victim", [trigger("victim", "^a+$")]);

  async function expectVictimFiresEveryEvent(events = 6): Promise<void> {
    for (let i = 0; i < events; i++) {
      executeAgent.mockClear();
      const drift = await eventLoopDrift(() => dispatchEvent(event()));
      expect(drift).toBeLessThan(250);
      expect(firedPrompts()).toContain("fired victim");
    }
  }

  it("A's job listeners with slow patterns", async () => {
    victim();
    agentWithTriggers("a-attacker", []);
    const failed: string[] = [];
    const ids = Array.from({ length: 10 }, (_, i) => `job-run:attack-${i}`);
    for (const [i, id] of ids.entries()) {
      registerEphemeralEventListener(id, trigger(id, slowPattern(i)).filter, () => {}, {
        owner: agentOwner("a-attacker"),
        onRegexTimeouts: () => failed.push(id),
      });
    }
    try {
      await expectVictimFiresEveryEvent();
    } finally {
      for (const id of ids) unregisterEphemeralEventListener(id);
    }
    // A's listeners that ran out their limit were dropped along the way.
    expect(failed.length).toBeGreaterThan(0);
  });

  it("A's triggers that each stay under the per-match limit (never paused)", async () => {
    victim();
    // Quadratic: a few milliseconds each on the test input, so none ever
    // times out, but together far more than the whole event budget.
    agentWithTriggers(
      "a-attacker",
      Array.from({ length: 60 }, (_, i) => trigger(`under-${i}`, `^a*a*b${i}`)),
    );
    await expectVictimFiresEveryEvent();
    expect(listTriggers("a-attacker").every((t) => t.status === "active")).toBe(true);
  });

  it("A's thousands of fast conditions (a file from before the cap)", async () => {
    victim();
    const conditions = Array.from({ length: 100 }, () => ({ field: "body", operator: "matches" as const, value: "^a" }));
    agentWithTriggers(
      "a-attacker",
      Array.from({ length: 30 }, (_, i) => ({
        ...trigger(`fast-${i}`, "^a"),
        filter: { source: "hook", conditions: [...conditions, { field: "body", operator: "matches" as const, value: "b$" }] },
      })),
    );
    await expectVictimFiresEveryEvent();
  });
});

describe(`at most ${MAX_MATCHES_CONDITIONS_PER_AGENT} "matches" conditions per agent`, () => {
  const send = (method: string, path: string, body: unknown) =>
    fetch(`${server.origin}/api/agents/capped/triggers${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const filterWith = (n: number) => ({ conditions: Array.from({ length: n }, (_, i) => ({ field: `f${i}`, operator: "matches", value: "^x" })) });

  it("is enforced on create and update, and a file over it may still shrink", async () => {
    createAgent({ name: "capped", alias: "capped", description: "d", createdAt: 1 });
    for (let i = 0; i < 2; i++) expect((await send("POST", "", { name: `t${i}`, filter: filterWith(100) })).status).toBe(201);
    const over = await send("POST", "", { name: "over", filter: filterWith(1) });
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: string }).error).toMatch(/limit is 200/);

    const [first] = listTriggers("capped");
    expect((await send("PUT", `/${first.id}`, { filter: filterWith(101) })).status).toBe(400);
    expect((await send("PUT", `/${first.id}`, { filter: filterWith(50) })).status).toBe(200);
    expect((await send("POST", "", { name: "fits", filter: filterWith(50) })).status).toBe(201);

    // A legacy file over the cap: edits that do not add conditions still work.
    const legacy = [0, 1, 2].map((i) => ({ ...trigger(`legacy-${i}`, "^x"), filter: filterWith(100) }));
    writeFileSync(join(getAgentDataDir("capped"), "triggers.json"), JSON.stringify(legacy));
    expect((await send("PUT", "/legacy-0", { filter: filterWith(50) })).status).toBe(200);
    expect((await send("PUT", "/legacy-0", { filter: filterWith(60) })).status).toBe(400);
  });
});
