/**
 * Test support: whether the installed Codex CLI can run here.
 *
 * Most Codex tests must not need it: anything that drives a Codex turn mocks
 * the route probe (`resolveCodexExecutionRoute`), because CI has no CODEX_HOME
 * and, on some platforms, no Codex binary. The few tests that exist to check
 * the real CLI's behaviour call this and skip, with the reason logged, when it
 * can't run.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
let cached: { reason: string | undefined } | undefined;

/** Why the real Codex CLI can't be used in this environment, or `undefined` when it can. Checked once per process. */
export function codexCliSkipReason(): string | undefined {
  cached ??= { reason: probe() };
  return cached.reason;
}

function probe(): string | undefined {
  let cli: string;
  try {
    cli = join(dirname(require.resolve("@openai/codex/package.json")), "bin", "codex.js");
  } catch {
    return "@openai/codex is not installed";
  }
  try {
    execFileSync(process.execPath, [cli, "--version"], { stdio: ["ignore", "ignore", "pipe"], timeout: 15_000 });
    return undefined;
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? "";
    const lines = stderr.split("\n").map((l) => l.trim());
    // The error line itself, not the source excerpt or stack frames around it.
    const line =
      lines.find((l) => /^\w*Error\b|^Missing |ENOENT|not found/.test(l)) ??
      lines.find((l) => l && !l.startsWith("at ") && !l.startsWith("file:")) ??
      (error as Error).message;
    return `the Codex CLI doesn't run here (${line.trim().slice(0, 200)})`;
  }
}

/** For a `describe.skipIf`/`it.skipIf` guard: logs the reason once per file when skipping. */
export function skipWithoutCodexCli(file: string): boolean {
  const reason = codexCliSkipReason();
  // Straight to stderr: vitest drops console output from a file whose tests all skip.
  if (reason) process.stderr.write(`[${file}] skipping real Codex CLI tests: ${reason}\n`);
  return reason !== undefined;
}
