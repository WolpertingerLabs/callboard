/**
 * Source guard: the daemon's log descriptor (its stdout/stderr, set up by
 * `callboard start`) stays the daemon's own.
 *
 * The running daemon bounds that log by copying it aside and truncating it in
 * place (`startLogSizeWatch`, drawlatch's shared/daemon-files). That is
 * line-safe for the daemon's own synchronous writes, but another process
 * writing through an inherited fd 1/2 could lose a line written between the
 * copy and the truncate. So no spawn here hands the child our stdout/stderr
 * (`stdio: "inherit"`, `1`/`2` or `process.stdout`/`stderr` in a stdio array),
 * and nothing uses `fork()` (which inherits them by default).
 *
 * Not covered: `execFileSync`/`execSync` without a `stdio` option let a
 * child's stderr through to ours. Those are short, rare diagnostics; a line
 * that lands in the rotation window can be lost.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "__fixtures__" ? [] : sourceFiles(path);
    return /\.(ts|js|mjs|cjs)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name) ? [path] : [];
  });
}

const INHERITS = /stdio:\s*(['"]inherit['"]|\[[^\]]*(['"]inherit['"]|\b[12]\b|process\.std(out|err)))|\bfork\(/;

describe("the daemon's log descriptor", () => {
  it("is never passed to a child process", () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => INHERITS.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("the pattern catches the forms it is meant to", () => {
    expect(INHERITS.test(`spawn("x", [], { stdio: "inherit" })`)).toBe(true);
    expect(INHERITS.test(`spawn("x", [], { stdio: ["ignore", 1, "pipe"] })`)).toBe(true);
    expect(INHERITS.test(`spawn("x", [], { stdio: ["ignore", "pipe", process.stderr] })`)).toBe(true);
    expect(INHERITS.test(`fork("./worker.js")`)).toBe(true);
    expect(INHERITS.test(`spawn("x", [], { stdio: ["ignore", "pipe", "pipe"] })`)).toBe(false);
  });
});
