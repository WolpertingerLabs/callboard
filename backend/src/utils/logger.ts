import { EOL } from "node:os";

/**
 * Callboard's backend logger. One line per call on stdout:
 *
 *   [2026-01-01 22:04:05] [info] [module] message
 *
 * local time, the level word wrapped in ANSI colour codes (always, TTY or not),
 * and the `[module]` segment left out when there is no module. This is
 * byte-for-byte the format the daemon wrote while it used winston
 * (`timestamp` + `colorize` + `printf`, one Console transport); `logger.test.ts`
 * pins it against lines captured from winston 3.19.
 */
export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

type Method = keyof Logger;

/** npm's levels, which winston used: `LOG_LEVEL` may name any of them. */
const LEVELS: Readonly<Record<string, number>> = { error: 0, warn: 1, info: 2, http: 3, verbose: 4, debug: 5, silly: 6 };
const DEFAULT_LEVEL = "info";

/** Foreground colour per level, closed with 39 (default foreground), as `@colors/colors` did. */
const COLOURS: Readonly<Record<Method, number>> = { error: 31, warn: 33, info: 32, debug: 34 };

const pad = (n: number) => String(n).padStart(2, "0");

function timestamp(now: Date): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function formatLine(level: Method, module: string, message: unknown): string {
  const text = message instanceof Error ? message.message : String(message);
  const mod = module ? ` [${module}]` : "";
  return `[${timestamp(new Date())}] [\u001b[${COLOURS[level]}m${level}\u001b[39m]${mod} ${text}`;
}

/**
 * `JSON.stringify`, plus `\uXXXX` escapes for what it leaves raw but a log
 * viewer may treat as a line break (U+0085, U+2028, U+2029) or that reorders
 * the text on screen (bidi embeddings, overrides and isolates). For quoting an
 * environment value in a log line.
 */
function quoteForLog(value: string | undefined): string {
  return String(JSON.stringify(value)).replace(/[\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const testSinks = new Set<(line: string) => void>();
/** Set while sinks run, so a sink that logs doesn't recurse into the sinks. */
let inSinks = false;

function write(level: Method, module: string, message: unknown): void {
  const line = formatLine(level, module, message) + EOL;
  process.stdout.write(line);
  if (inSinks || testSinks.size === 0) return;
  inSinks = true;
  try {
    for (const sink of testSinks) {
      try {
        sink(line);
      } catch {
        // A test's sink must never stop the daemon logging.
      }
    }
  } finally {
    inSinks = false;
  }
}

/**
 * The most verbose level that is written, read from `LOG_LEVEL` once, on the
 * first `createLogger`/`getLogger` call. Modules call `createLogger` at import
 * time, so in practice this happens before any `.env` file is loaded:
 * `LOG_LEVEL` is process environment only.
 */
let threshold: number | null = null;
/** The level name in effect, and the `LOG_LEVEL` value it came from (set with `threshold`). */
let effectiveLevel = DEFAULT_LEVEL;
let rawLevel: string | undefined;

function ensureInitialized(): number {
  if (threshold !== null) return threshold;
  rawLevel = process.env.LOG_LEVEL;
  const name = (rawLevel ?? "").trim().toLowerCase() || DEFAULT_LEVEL;
  if (Object.hasOwn(LEVELS, name)) {
    effectiveLevel = name;
    return (threshold = LEVELS[name]);
  }
  effectiveLevel = DEFAULT_LEVEL;
  threshold = LEVELS[DEFAULT_LEVEL];
  // Quoted so a control or line-breaking character in the value can't forge a log line.
  write("warn", "logger", `Unknown LOG_LEVEL ${quoteForLog(rawLevel)}; using ${DEFAULT_LEVEL}`);
  return threshold;
}

/**
 * The level in effect, for the startup banner: `debug`, or with the raw
 * `LOG_LEVEL` (JSON-quoted) when it isn't written exactly that way, e.g.
 * `warn (LOG_LEVEL " WARN")` or `info (LOG_LEVEL "bogus" is unknown)`.
 * An unset or blank `LOG_LEVEL` is just the default.
 */
export function describeLogLevel(): string {
  ensureInitialized();
  if (rawLevel === undefined || rawLevel.trim() === "" || rawLevel === effectiveLevel) return effectiveLevel;
  const known = Object.hasOwn(LEVELS, rawLevel.trim().toLowerCase());
  return `${effectiveLevel} (LOG_LEVEL ${quoteForLog(rawLevel)}${known ? "" : " is unknown"})`;
}

function makeLogger(module: string): Logger {
  const at = (level: Method) => (message: string) => {
    if (LEVELS[level] <= ensureInitialized()) write(level, module, message);
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

let root: Logger | null = null;

/** The root logger, with no module tag. */
function getLogger(): Logger {
  ensureInitialized();
  return (root ??= makeLogger(""));
}

/**
 * Create a logger with a fixed module label.
 */
export function createLogger(module: string): Logger {
  ensureInitialized();
  return makeLogger(module);
}

/**
 * TEST ONLY: also hand every line that is written (exactly the bytes sent to
 * stdout, colour codes and line ending included) to `sink`. Returns a function
 * that removes it. A sink that throws is ignored. Nothing in the daemon may
 * call this.
 */
export function addLogSinkForTests(sink: (line: string) => void): () => void {
  testSinks.add(sink);
  return () => {
    testSinks.delete(sink);
  };
}

export default getLogger;
