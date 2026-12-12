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
 *
 * Since Claude Code 2.1.339 the CLI is compiled ahead of time: there is no JS
 * source in the binary, and its names sit in packed string tables with nothing
 * between them (`…ANTHROPIC_UNIX_SOCKETANTHROPIC_VERTEX_BASE_URLANTHROPIC_VERTEX_PROJECT_ID…`).
 * A `\b`-anchored scan sees only the name at the end of each run, so it found
 * about half of them and still passed. Where one name ends there is unknowable,
 * so {@link namesInRun} over-reads: it tries every start at a known prefix and
 * every end at a route suffix or the next prefix. The extra candidates are
 * covered by the same prefixes (fail safe), and the `known` list below holds
 * names that only appear inside such tables, so a scan that can't read them fails.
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

/** Where a model request can be sent, and with what: the whole names the scan keeps. */
const ROUTE_NAME_PATTERNS = [
  /^CLAUDE_CODE_USE_[A-Z0-9_]+$/,
  /^ANTHROPIC_[A-Z0-9_]*(?:BASE_URL|API_KEY|AUTH_TOKEN|WORKSPACE_ID|API_HOST|UNIX_SOCKET)$/,
  /^AWS_BEARER_TOKEN_[A-Z0-9_]+$/,
  /^_?CLAUDE_[A-Z0-9_]*(?:BASE_URL|_TOKEN|API_KEY|API_HOST)(?:_FILE|_FILE_DESCRIPTOR)?$/,
  // Request-body injection: on a gateway it can pick the upstream provider and its data policy.
  /^CLAUDE_CODE_EXTRA_[A-Z0-9_]*BODY$/,
];
/** Any other name ending like an endpoint: never read across a prefix, so a glued neighbour can't make one up. */
const ENDPOINT_NAME_PATTERN = /^[A-Z][A-Z0-9_]*_(?:BASE_URL|API_HOST|UNIX_SOCKET)$/;
/** Where a name the patterns care about can start inside a packed run. */
const NAME_STARTS = /_?CLAUDE_|ANTHROPIC_|AWS_/g;
/** Where one can end: a route suffix (besides the next start and the run's end). */
const NAME_ENDS = /BASE_URL|API_KEY|_TOKEN(?:_FILE(?:_DESCRIPTOR)?)?|WORKSPACE_ID|API_HOST|UNIX_SOCKET|BODY/g;

/**
 * Every route-variable candidate in one run of `[A-Z0-9_]`: from each start (the
 * run's own, and every prefix inside it) to each end, spanning at most one
 * other start (`CLAUDE_CODE_USE_ANTHROPIC_AWS`, `ANTHROPIC_AWS_API_KEY`).
 */
function namesInRun(run: string, out: Set<string>): void {
  const starts = [0];
  for (const m of run.matchAll(NAME_STARTS)) if (m.index > 0) starts.push(m.index);
  const ends = new Set([run.length, ...starts.slice(1)]);
  for (const m of run.matchAll(NAME_ENDS)) ends.add(m.index + m[0].length);
  for (let i = 0; i < starts.length; i++) {
    for (const end of ends) {
      if (end <= starts[i]) continue;
      const inner = starts.slice(i + 1).filter((s) => s < end).length;
      const name = run.slice(starts[i], end);
      // `AWS_BASE_URL` inside `ANTHROPIC_AWS_BASE_URL` is no name of its own: a name doesn't start after "_".
      const freeStanding = inner === 0 && run[starts[i] - 1] !== "_";
      if ((inner <= 1 && ROUTE_NAME_PATTERNS.some((p) => p.test(name))) || (freeStanding && ENDPOINT_NAME_PATTERN.test(name))) out.add(name);
    }
  }
}

/** A run of name characters; `…_API_KEYOrganization`: an uppercase letter before lowercase may start the next word. */
const RUN = /[A-Z0-9_]{6,}(?=([a-z]?))/g;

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

/** Every candidate in the file, read in chunks (the binary is hundreds of MB). */
function scan(path: string): Set<string> {
  const found = new Set<string>();
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  const chunk = Buffer.alloc(32 * 1024 * 1024);
  try {
    let carry = "";
    for (let position = 0; position < size; ) {
      const read = readSync(fd, chunk, 0, chunk.length, position);
      if (read <= 0) break;
      position += read;
      let text = carry + chunk.toString("latin1", 0, read);
      carry = "";
      if (position < size) {
        // A word running into the chunk's end finishes in the next one: hold it back whole.
        const tail = /[A-Za-z0-9_]*$/.exec(text)!;
        if (text.length - tail.index < 1024 * 1024) {
          carry = text.slice(tail.index);
          text = text.slice(0, tail.index);
        }
      }
      for (const m of text.matchAll(RUN)) {
        namesInRun(m[0], found);
        if (m[1] && /[A-Z]$/.test(m[0])) namesInRun(m[0].slice(0, -1), found);
      }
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
      // The scan works: known names are in it, including some 2.1.346 keeps only inside packed string tables.
      for (const known of [
        "CLAUDE_CODE_USE_BEDROCK",
        "ANTHROPIC_BASE_URL",
        "AWS_BEARER_TOKEN_BEDROCK",
        "ANTHROPIC_VERTEX_BASE_URL",
        "ANTHROPIC_AWS_API_KEY",
        "CLAUDE_CODE_USE_MANTLE",
        "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
        "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
        "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
        "CLAUDE_CODE_EXTRA_BODY",
      ])
        expect(names).toContain(known);
      // A name in CLAUDE_ROUTE_VAR_EXCEPTIONS is a reviewed non-route toggle: it must still be one the CLI reads.
      for (const name of CLAUDE_ROUTE_VAR_EXCEPTIONS) if (name !== "ANTHROPIC_CONFIG_DIR") expect(names).toContain(name);
      const uncovered = [...names].filter((name) => !isClaudeRouteVar(name) && !CLAUDE_ROUTE_VAR_EXCEPTIONS.has(name) && !(name in REVIEWED_NOT_ROUTES)).sort();
      expect(uncovered, "add these to isClaudeRouteVar (agent-settings.ts), or to REVIEWED_NOT_ROUTES with the reason").toEqual([]);
    },
    60_000,
  );
});
