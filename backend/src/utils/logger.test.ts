/**
 * Pins the logger's output to what the daemon wrote while it used winston 3.19
 * (`timestamp({ format: "YYYY-MM-DD HH:mm:ss" })` + `colorize()` + `printf`,
 * one Console transport). `callboard.log` is that stdout, so a change here
 * changes every operator's log file: update the golden lines only on purpose.
 */
import { EOL } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Captured from the winston-backed logger with TZ=America/New_York,
 * LOG_LEVEL=debug, the clock at 2026-01-02T03:04:05.006Z:
 *   l = createLogger("golden"); l.error("e msg"); l.warn("w msg"); l.info("i msg");
 *   l.debug("d msg"); getLogger().info("root msg"); l.info("two\nlines");
 */
const WINSTON_GOLDEN =
  "[2026-01-01 22:04:05] [\u001b[31merror\u001b[39m] [golden] e msg\n" +
  "[2026-01-01 22:04:05] [\u001b[33mwarn\u001b[39m] [golden] w msg\n" +
  "[2026-01-01 22:04:05] [\u001b[32minfo\u001b[39m] [golden] i msg\n" +
  "[2026-01-01 22:04:05] [\u001b[34mdebug\u001b[39m] [golden] d msg\n" +
  "[2026-01-01 22:04:05] [\u001b[32minfo\u001b[39m] root msg\n" +
  "[2026-01-01 22:04:05] [\u001b[32minfo\u001b[39m] [golden] two\nlines\n";

const FIXED = Date.UTC(2026, 0, 2, 3, 4, 5, 6);
const savedEnv = { TZ: process.env.TZ, LOG_LEVEL: process.env.LOG_LEVEL, NO_COLOR: process.env.NO_COLOR };

let stdout: string;
let stderr: string;

beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  vi.useFakeTimers({ toFake: ["Date"], now: FIXED });
  process.env.TZ = "America/New_York";
  delete process.env.LOG_LEVEL;
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A fresh copy of the module, so `LOG_LEVEL` is read again. */
async function load(level?: string) {
  if (level === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = level;
  return import("./logger.js");
}

const line = (level: string, colour: number, rest: string) => `[2026-01-01 22:04:05] [\u001b[${colour}m${level}\u001b[39m] ${rest}${EOL}`;

describe("line format", () => {
  it("is byte-identical to winston's", async () => {
    const { createLogger, default: getLogger } = await load("debug");
    const l = createLogger("golden");
    l.error("e msg");
    l.warn("w msg");
    l.info("i msg");
    l.debug("d msg");
    getLogger().info("root msg");
    l.info("two\nlines");
    expect(stdout).toBe(WINSTON_GOLDEN.replaceAll(/\n(?=\[|$)/g, EOL));
    expect(stderr).toBe("");
  });

  it("colours only the level word, on every stream, TTY or not, whatever NO_COLOR says", async () => {
    process.env.NO_COLOR = "1";
    const { createLogger } = await load();
    const saved = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      for (const isTTY of [false, true]) {
        Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
        createLogger("m").warn("x");
      }
    } finally {
      if (saved) Object.defineProperty(process.stdout, "isTTY", saved);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
    expect(stdout).toBe(line("warn", 33, "[m] x").repeat(2));
  });

  it("uses local time, zero-padded, 24-hour", async () => {
    process.env.TZ = "UTC";
    vi.setSystemTime(Date.UTC(2026, 8, 7, 6, 5, 4));
    (await load()).createLogger("m").info("x");
    vi.setSystemTime(Date.UTC(2026, 11, 31, 23, 59, 59));
    (await load()).createLogger("m").info("y");
    expect(stdout).toBe(`[2026-09-07 06:05:04] [\u001b[32minfo\u001b[39m] [m] x${EOL}[2026-12-31 23:59:59] [\u001b[32minfo\u001b[39m] [m] y${EOL}`);
  });

  it("leaves out an empty module tag", async () => {
    (await load()).createLogger("").info("x");
    expect(stdout).toBe(line("info", 32, "x"));
  });

  it("prints an Error passed at runtime as its message, as winston did", async () => {
    (await load()).createLogger("m").error(new Error("boom") as unknown as string);
    expect(stdout).toBe(line("error", 31, "[m] boom"));
  });
});

describe("LOG_LEVEL", () => {
  const emitAll = (l: import("./logger.js").Logger) => {
    l.error("E");
    l.warn("W");
    l.info("I");
    l.debug("D");
  };
  const written = () => [...stdout.matchAll(/\] ([EWID])\r?\n/g)].map((m) => m[1]).join("");

  it.each([
    [undefined, "EWI"],
    ["", "EWI"],
    ["   ", "EWI"],
    ["error", "E"],
    ["warn", "EW"],
    ["info", "EWI"],
    ["http", "EWI"],
    ["verbose", "EWI"],
    ["debug", "EWID"],
    ["silly", "EWID"],
    ["WARN", "EW"],
    [" Debug\n", "EWID"],
  ])("%j writes %s, with no warning", async (level, expected) => {
    emitAll((await load(level)).createLogger("m"));
    expect(written()).toBe(expected);
    expect(stdout).not.toContain("Unknown LOG_LEVEL");
  });

  it("falls back to info on an unknown value, with one warning naming it", async () => {
    const { createLogger } = await load("bogus");
    emitAll(createLogger("a"));
    emitAll(createLogger("b"));
    expect(stdout.split(EOL)[0] + EOL).toBe(line("warn", 33, '[logger] Unknown LOG_LEVEL "bogus"; using info'));
    expect(stdout.match(/Unknown LOG_LEVEL/g)).toHaveLength(1);
    expect(written()).toBe("EWIEWI");
  });

  it("quotes an unknown value so it can't forge a line", async () => {
    (await load("x\n[2026-01-01 22:04:05] [error] forged")).createLogger("m");
    expect(stdout).toBe(line("warn", 33, '[logger] Unknown LOG_LEVEL "x\\n[2026-01-01 22:04:05] [error] forged"; using info'));
  });

  it.each([
    ["U+2028", "\u2028", "\\u2028"],
    ["U+2029", "\u2029", "\\u2029"],
    ["U+0085 (NEL)", "\u0085", "\\u0085"],
    ["U+202A", "\u202a", "\\u202a"],
    ["U+202E (RTL override)", "\u202e", "\\u202e"],
    ["U+2066", "\u2066", "\\u2066"],
    ["U+2069", "\u2069", "\\u2069"],
  ])("escapes %s in the warning, which JSON.stringify leaves raw", async (_name, char, escaped) => {
    (await load(`a${char}[2026-01-01 22:04:05] [error] forged`)).createLogger("m");
    expect(stdout).toBe(line("warn", 33, `[logger] Unknown LOG_LEVEL "a${escaped}[2026-01-01 22:04:05] [error] forged"; using info`));
    expect(stdout).not.toContain(char);
  });

  it("is read once, on the first createLogger, not at import and not later", async () => {
    const mod = await load("error");
    process.env.LOG_LEVEL = "debug";
    const l = mod.createLogger("m");
    process.env.LOG_LEVEL = "error";
    emitAll(l);
    emitAll(mod.createLogger("n"));
    expect(written()).toBe("EWIDEWID");
  });
});

describe("describeLogLevel (the startup banner)", () => {
  it.each([
    [undefined, "info"],
    ["", "info"],
    ["  ", "info"],
    ["debug", "debug"],
    ["verbose", "verbose"],
    ["DEBUG", 'debug (LOG_LEVEL "DEBUG")'],
    [" verbose\n", 'verbose (LOG_LEVEL " verbose\\n")'],
    ["bogus", 'info (LOG_LEVEL "bogus" is unknown)'],
    ["x\n[error] forged", 'info (LOG_LEVEL "x\\n[error] forged" is unknown)'],
    ["a\u2028b\u2029c\u0085d", 'info (LOG_LEVEL "a\\u2028b\\u2029c\\u0085d" is unknown)'],
    ["\u202eofni\u202c\u2066x\u2069", 'info (LOG_LEVEL "\\u202eofni\\u202c\\u2066x\\u2069" is unknown)'],
  ])("%j → %s (every case here is at least info, so the banner is shown)", async (level, expected) => {
    expect((await load(level)).describeLogLevel()).toBe(expected);
  });

  it("reports the level read at init, not the environment now", async () => {
    const mod = await load("error");
    mod.createLogger("m");
    process.env.LOG_LEVEL = "debug";
    expect(mod.describeLogLevel()).toBe("error");
  });
});

describe("addLogSinkForTests", () => {
  it("gets exactly what is written to stdout, only for lines that pass the level", async () => {
    const { createLogger, addLogSinkForTests } = await load();
    const seen: string[] = [];
    const remove = addLogSinkForTests((l) => seen.push(l));
    createLogger("m").info("x");
    createLogger("m").debug("hidden");
    remove();
    createLogger("m").info("after");
    expect(seen).toEqual([line("info", 32, "[m] x")]);
  });

  it("a sink that logs doesn't recurse: the nested line goes to stdout only", async () => {
    const { createLogger, addLogSinkForTests } = await load();
    const log = createLogger("m");
    const seen: string[] = [];
    let calls = 0;
    addLogSinkForTests((l) => {
      calls++;
      seen.push(l);
      log.warn("from the sink");
    });
    log.info("x");
    expect(calls).toBe(1);
    expect(seen).toEqual([line("info", 32, "[m] x")]);
    expect(stdout).toBe(line("info", 32, "[m] x") + line("warn", 33, "[m] from the sink"));
    log.info("y");
    expect(calls).toBe(2);
  });

  it("a throwing sink can't stop logging or other sinks", async () => {
    const { createLogger, addLogSinkForTests } = await load();
    const seen: string[] = [];
    addLogSinkForTests(() => {
      throw new Error("sink broke");
    });
    addLogSinkForTests((l) => seen.push(l));
    expect(() => createLogger("m").error("x")).not.toThrow();
    expect(stdout).toBe(line("error", 31, "[m] x"));
    expect(seen).toEqual([stdout]);
  });
});
