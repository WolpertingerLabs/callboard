/**
 * node-cron 4 logs missed runs and task failures itself, by default with
 * coloured console output. The scheduler hands it a logger that writes
 * through winston (the "node-cron" module logger) instead.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import cron from "node-cron";

const lines = vi.hoisted(() => [] as Array<{ module: string; level: string; message: string }>);
vi.mock("../utils/logger.js", () => {
  const make = (module: string) =>
    Object.fromEntries(["info", "warn", "error", "debug"].map((level) => [level, (message: string) => lines.push({ module, level, message })]));
  return { createLogger: make, default: () => make("root") };
});
vi.mock("./agent-executor.js", () => ({ executeAgent: vi.fn() }));

await import("./cron-scheduler.js");

const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
afterAll(() => consoleSpies.forEach((spy) => spy.mockRestore()));

describe("node-cron's own log lines", () => {
  it("go through winston, not the console", async () => {
    const task = cron.createTask("* * * * *", () => {
      throw new Error("boom");
    });
    try {
      await task.execute().catch(() => {});
    } finally {
      await task.destroy();
    }
    expect(lines).toContainEqual({ module: "node-cron", level: "error", message: expect.stringContaining("boom") });
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });
});
