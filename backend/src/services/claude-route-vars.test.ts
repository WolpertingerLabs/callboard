/**
 * The bundled Claude Code CLI reads environment variables that choose where a
 * request goes (provider switches, base URLs, sockets) and with which
 * credential. A chat on a named API profile blanks every such variable it
 * doesn't set, by pattern (`isClaudeRouteVar`), not by a fixed list: Claude
 * Code keeps adding providers. This test pulls those names out of the CLI
 * binary itself and fails on any the pattern doesn't cover, so an SDK bump
 * that adds a provider (or an endpoint variable outside the known prefixes)
 * fails the build until someone decides about it.
 *
 * The scan only finds names matching its patterns: a future switch named
 * outside them (say `CLAUDE_CODE_ENABLE_X_PROVIDER`) wouldn't be caught here.
 * The prefix rule (`isClaudeRouteVar`) blanks every `ANTHROPIC_*` and
 * `CLAUDE_CODE_USE_*` name by default, which covers most such additions.
 */
import { describe, expect, it } from "vitest";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CLAUDE_ROUTE_VAR_EXCEPTIONS, isClaudeRouteVar } from "./agent-settings.js";

/** Names that match the scan but don't route model traffic, each with the reason it was judged so. */
const REVIEWED_NOT_ROUTES: Record<string, string> = {
  VOICE_STREAM_BASE_URL: "voice dictation stream of the interactive CLI; not a model endpoint, and unused under the SDK",
};

/** Where a model request can be sent, and with what: what the scan pulls out of the binary. */
const ROUTE_NAME_PATTERNS = [
  /\bCLAUDE_CODE_USE_[A-Z0-9_]+/g,
  /\bANTHROPIC_[A-Z0-9_]*(?:BASE_URL|API_KEY|AUTH_TOKEN|WORKSPACE_ID|API_HOST|UNIX_SOCKET)\b/g,
  /\bAWS_BEARER_TOKEN_[A-Z0-9_]*/g,
  /\bCLAUDE_[A-Z0-9_]*(?:BASE_URL|_TOKEN|API_KEY|API_HOST)\b/g,
  /\b[A-Z][A-Z0-9_]*_(?:BASE_URL|API_HOST|UNIX_SOCKET)\b/g,
  // Request-body injection: on a gateway it can pick the upstream provider and its data policy.
  /\bCLAUDE_CODE_EXTRA_[A-Z0-9_]*BODY\b/g,
];

function bundledCliPath(): string | undefined {
  const require = createRequire(import.meta.url);
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  try {
    const dir = dirname(require.resolve(`${pkg}/package.json`));
    return join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  } catch {
    return undefined;
  }
}

/** Every pattern match in the file, read in chunks (the binary is hundreds of MB). */
function scan(path: string): Set<string> {
  const found = new Set<string>();
  const fd = openSync(path, "r");
  const chunk = Buffer.alloc(32 * 1024 * 1024);
  const overlap = 256;
  try {
    let carry = "";
    for (let position = 0; position < statSync(path).size; ) {
      const read = readSync(fd, chunk, 0, chunk.length, position);
      if (read <= 0) break;
      position += read;
      const text = carry + chunk.toString("latin1", 0, read);
      for (const pattern of ROUTE_NAME_PATTERNS) for (const m of text.matchAll(pattern)) found.add(m[0]);
      carry = text.slice(-overlap);
    }
  } finally {
    closeSync(fd);
  }
  return found;
}

const cli = bundledCliPath();

describe("Claude Code route variables", () => {
  it("counts CLAUDE_CODE_EXTRA_BODY as a route variable: its provider object can choose where content goes", () => {
    expect(isClaudeRouteVar("CLAUDE_CODE_EXTRA_BODY")).toBe(true);
    // Not a blanket CLAUDE_CODE_* match: ordinary toggles stay the user's.
    expect(isClaudeRouteVar("CLAUDE_CODE_EXTRA_METADATA")).toBe(false);
    expect(isClaudeRouteVar("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS")).toBe(false);
  });

  // CI installs the platform's CLI package; a local checkout without it skips, loudly.
  it.skipIf(!cli && !process.env.CI)(
    "every credential and endpoint variable the bundled CLI reads is blanked for a named profile",
    () => {
      expect(cli, "the bundled Claude Code CLI package for this platform is not installed").toBeDefined();
      const names = scan(cli!);
      // The scan works: known names are in it.
      for (const known of ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BASE_URL", "AWS_BEARER_TOKEN_BEDROCK", "CLAUDE_CODE_EXTRA_BODY"])
        expect(names).toContain(known);
      // A name in CLAUDE_ROUTE_VAR_EXCEPTIONS is a reviewed non-route toggle: it must still be one the CLI reads.
      for (const name of CLAUDE_ROUTE_VAR_EXCEPTIONS) if (name !== "ANTHROPIC_CONFIG_DIR") expect(names).toContain(name);
      const uncovered = [...names].filter((name) => !isClaudeRouteVar(name) && !CLAUDE_ROUTE_VAR_EXCEPTIONS.has(name) && !(name in REVIEWED_NOT_ROUTES)).sort();
      expect(uncovered, "add these to isClaudeRouteVar (agent-settings.ts), or to REVIEWED_NOT_ROUTES with the reason").toEqual([]);
    },
    60_000,
  );
});
