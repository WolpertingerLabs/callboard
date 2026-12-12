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
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CLAUDE_ROUTE_VAR_EXCEPTIONS, isClaudeRouteVar } from "./agent-settings.js";

/**
 * Names that end like an endpoint (`*_BASE_URL`, `*_API_HOST`, `*_UNIX_SOCKET`)
 * outside the rule's prefixes and don't route model traffic, each with the
 * reason it was judged so. Each must still be found in the binary (live).
 */
const REVIEWED_NOT_ROUTES: Record<string, string> = {
  VOICE_STREAM_BASE_URL: "voice dictation stream of the interactive CLI; not a model endpoint, and unused under the SDK",
};

/**
 * Where a model request can be sent, with what, or as whom: the whole names the
 * scan keeps, by shape. Each shape lists samples, one per branch of
 * `isClaudeRouteVar` it stands for: the rule test below fails if the rule stops
 * blanking any of them, whether or not today's binary has such a name.
 */
const ROUTE_SHAPES: { pattern: RegExp; samples: string[]; /** Never contains another prefix: don't read across one. */ single?: true }[] = [
  { pattern: /^CLAUDE_CODE_USE_[A-Z0-9_]+$/, samples: ["CLAUDE_CODE_USE_NEWCLOUD"] },
  {
    pattern: /^ANTHROPIC_[A-Z0-9_]*(?:BASE_URL|API_KEY|AUTH_TOKEN|WORKSPACE_ID|API_HOST|UNIX_SOCKET)$/,
    samples: [
      "ANTHROPIC_NEWCLOUD_BASE_URL",
      "ANTHROPIC_NEW_API_KEY",
      "ANTHROPIC_NEW_AUTH_TOKEN",
      "ANTHROPIC_NEW_WORKSPACE_ID",
      "ANTHROPIC_NEW_API_HOST",
      "ANTHROPIC_NEW_UNIX_SOCKET",
    ],
  },
  { pattern: /^AWS_BEARER_TOKEN_[A-Z0-9_]+$/, samples: ["AWS_BEARER_TOKEN_NEWTHING"] },
  {
    pattern: /^_?CLAUDE_[A-Z0-9_]*(?:BASE_URL|_TOKEN|API_KEY|API_HOST|_OAUTH_URL|_PROXY_URL)(?:_FILE|_FILE_DESCRIPTOR)?$/,
    samples: [
      "CLAUDE_CODE_NEW_BASE_URL",
      "CLAUDE_CODE_NEW_TOKEN",
      "CLAUDE_CODE_NEW_API_KEY",
      "CLAUDE_CODE_NEW_API_HOST",
      "CLAUDE_CODE_NEW_OAUTH_URL",
      "CLAUDE_CODE_NEW_PROXY_URL",
      "CLAUDE_CODE_NEW_TOKEN_FILE",
      "CLAUDE_CODE_NEW_API_KEY_FILE_DESCRIPTOR",
      "_CLAUDE_CODE_NEW_BASE_URL",
    ],
  },
  { pattern: /^_?CLAUDE_[A-Z0-9_]*_AUTH_FILE(?:_DESCRIPTOR)?$/, samples: ["CLAUDE_CODE_NEW_AUTH_FILE", "CLAUDE_CODE_NEW_AUTH_FILE_DESCRIPTOR"] },
  // Request-body injection: on a gateway it can pick the upstream provider and its data policy.
  // Wider than the rule (that one name), on purpose: a new `CLAUDE_CODE_EXTRA_*BODY` fails the scan for review.
  { pattern: /^CLAUDE_CODE_EXTRA_[A-Z0-9_]*BODY$/, samples: ["CLAUDE_CODE_EXTRA_BODY"], single: true },
  // The host-managed provider family: a host's credential file, auth variable and refresh.
  {
    pattern: /^CLAUDE_CODE_(?:PROVIDER_[A-Z0-9_]+|HOST_(?:AUTH|CREDS?|GATEWAY)_[A-Z0-9_]+|SDK_HAS_[A-Z0-9_]*AUTH_REFRESH|LAUNCHER_RUNS_[A-Z0-9_]+)$/,
    samples: [
      "CLAUDE_CODE_PROVIDER_NEW_BY_HOST",
      "CLAUDE_CODE_HOST_AUTH_NEW",
      "CLAUDE_CODE_HOST_CREDS_NEW",
      "CLAUDE_CODE_HOST_CRED_NEW",
      "CLAUDE_CODE_HOST_GATEWAY_NEW",
      "CLAUDE_CODE_SDK_HAS_NEW_AUTH_REFRESH",
      "CLAUDE_CODE_LAUNCHER_RUNS_NEW_HELPER",
    ],
  },
  // The mTLS client identity.
  { pattern: /^CLAUDE_CODE_CLIENT_(?:CERT|KEY)[A-Z0-9_]*$/, samples: ["CLAUDE_CODE_CLIENT_CERT_NEW", "CLAUDE_CODE_CLIENT_KEY_NEW"] },
];
/** Where a name the shapes care about can start inside a packed run. */
const NAME_STARTS = /_?CLAUDE_|ANTHROPIC_|AWS_/g;
/** Where one can end: a route suffix (besides the next start and the run's end). */
const NAME_ENDS = /BASE_URL|API_KEY|_TOKEN(?:_FILE(?:_DESCRIPTOR)?)?|_AUTH_FILE(?:_DESCRIPTOR)?|WORKSPACE_ID|API_HOST|UNIX_SOCKET|_OAUTH_URL|_PROXY_URL|BODY/g;
/** An endpoint ending, whatever the prefix. */
const ENDPOINT_ENDS = /_(?:BASE_URL|API_HOST|UNIX_SOCKET)/g;
/**
 * How far back a prefixed name may start and still explain an endpoint ending.
 * The longest in 2.1.346 is 40 (`_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`); a
 * prefix further back is a different name glued in front of this one.
 */
const MAX_NAME = 64;

interface Scan {
  /** Every candidate of a route shape. */
  names: Set<string>;
  /** Endpoint endings no covered prefixed name or reviewed name explains: the text leading up to each. */
  unexplainedEndpoints: Set<string>;
  /** The REVIEWED_NOT_ROUTES names that explained one. */
  reviewedSeen: Set<string>;
}

const newScan = (): Scan => ({ names: new Set(), unexplainedEndpoints: new Set(), reviewedSeen: new Set() });

/**
 * Every route-shaped candidate in one run of `[A-Z0-9_]`: from each start (the
 * run's own, and every prefix inside it, however many lie between) to each end.
 * The extra candidates a packed table produces (`ANTHROPIC_API_KEYANTHROPIC_AUTH_TOKEN`)
 * have a covered shape too, so over-reading fails safe.
 *
 * And every endpoint ending, which must be explained: by a prefixed name the
 * rule blanks that starts at most {@link MAX_NAME} back, or by a reviewed name
 * the text ends with. A name outside the prefixes (`VOICE_STREAM_BASE_URL`) has
 * no knowable start inside a table, so an unexplained one is reported as the
 * text before it, for someone to read. Residual: such a name glued within
 * MAX_NAME of a prefixed one looks like part of it, and is explained away.
 */
function scanRun(run: string, out: Scan): void {
  const starts = [0];
  for (const m of run.matchAll(NAME_STARTS)) if (m.index > 0) starts.push(m.index);
  const ends = new Set([run.length, ...starts.slice(1)]);
  for (const m of run.matchAll(NAME_ENDS)) ends.add(m.index + m[0].length);
  for (const start of starts) {
    for (const end of ends) {
      if (end <= start) continue;
      const name = run.slice(start, end);
      const spans = starts.some((s) => s > start && s < end);
      if (ROUTE_SHAPES.some((s) => (!spans || !s.single) && s.pattern.test(name))) out.names.add(name);
    }
  }
  for (const m of run.matchAll(ENDPOINT_ENDS)) {
    if (m.index === 0) continue; // a bare `_BASE_URL` (a template's tail) names nothing
    const end = m.index + m[0].length;
    if (starts.some((s) => s < end && end - s <= MAX_NAME && isClaudeRouteVar(run.slice(s, end)))) continue;
    const before = run.slice(0, end);
    const reviewed = Object.keys(REVIEWED_NOT_ROUTES).find((r) => before.endsWith(r));
    if (reviewed) out.reviewedSeen.add(reviewed);
    else out.unexplainedEndpoints.add(before.slice(-MAX_NAME));
  }
}

/** A run of name characters; `…_API_KEYOrganization`: an uppercase letter before lowercase may start the next word. */
const RUN = /[A-Z0-9_]{6,}(?=([a-z]?))/g;

function scanText(text: string, out: Scan): void {
  for (const m of text.matchAll(RUN)) {
    scanRun(m[0], out);
    if (m[1] && /[A-Z]$/.test(m[0])) scanRun(m[0].slice(0, -1), out);
  }
}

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

/** Scan a file in chunks (the binary is hundreds of MB), carrying a word cut at a chunk's end into the next. */
function scanFile(path: string, chunkSize = 32 * 1024 * 1024): Scan {
  const out = newScan();
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  const chunk = Buffer.alloc(chunkSize);
  try {
    let carry = "";
    for (let position = 0; position < size; ) {
      const read = readSync(fd, chunk, 0, chunk.length, position);
      if (read <= 0) break;
      position += read;
      let text = carry + chunk.toString("latin1", 0, read);
      carry = "";
      if (position < size) {
        const tail = /[A-Za-z0-9_]*$/.exec(text)!;
        if (text.length - tail.index < 1024 * 1024) {
          carry = text.slice(tail.index);
          text = text.slice(0, tail.index);
        }
      }
      scanText(text, out);
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

/** What the test fails on: shaped names the rule doesn't blank, and endpoint endings nothing explains. */
function uncovered(scan: Scan): string[] {
  const names = [...scan.names].filter((name) => !isClaudeRouteVar(name) && !CLAUDE_ROUTE_VAR_EXCEPTIONS.has(name));
  return [...names, ...[...scan.unexplainedEndpoints].map((t) => `…${t}`)].sort();
}

const cli = bundledCliPath();

describe("Claude Code route variables", () => {
  it("counts CLAUDE_CODE_EXTRA_BODY as a route variable: its provider object can choose where content goes", () => {
    expect(isClaudeRouteVar("CLAUDE_CODE_EXTRA_BODY")).toBe(true);
    // Not a blanket CLAUDE_CODE_* match: ordinary toggles stay the user's.
    expect(isClaudeRouteVar("CLAUDE_CODE_EXTRA_METADATA")).toBe(false);
    expect(isClaudeRouteVar("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS")).toBe(false);
    expect(isClaudeRouteVar("CLAUDE_CODE_HOST_WORKTREE")).toBe(false);
    expect(isClaudeRouteVar("CLAUDE_CODE_CLIENT_DATA_URL")).toBe(false);
  });

  it("the rule blanks every shape the scan looks for, branch by branch", () => {
    for (const { pattern, samples } of ROUTE_SHAPES) {
      for (const sample of samples) {
        expect([sample, pattern.test(sample)]).toEqual([sample, true]);
        expect([sample, isClaudeRouteVar(sample)]).toEqual([sample, true]);
      }
    }
  });

  describe("the scan reads packed string tables", () => {
    const run = (text: string) => {
      const out = newScan();
      scanText(text, out);
      return out;
    };

    it("finds names glued end to end, after a CamelCase word and with digits", () => {
      const out = run("xCLAUDE_CODE_USE_ANTHROPIC_AWSCLAUDE_CODE_USE_MANTLEANTHROPIC_API_KEYOrganization CLAUDE_CODE_USE_CCR_V2record");
      for (const n of ["CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_MANTLE", "ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_CCR_V2"])
        expect(out.names).toContain(n);
    });

    it("finds a name with two prefixes inside it", () => {
      expect(run("DISABLE_XCLAUDE_CODE_ANTHROPIC_AWS_NEW_TOKENCLAUDE_CODE_FOO").names).toContain("CLAUDE_CODE_ANTHROPIC_AWS_NEW_TOKEN");
    });

    it("reports an endpoint name outside the prefixes, free-standing or glued deep into a table", () => {
      expect([...run(" FOO_API_HOST ").unexplainedEndpoints]).toEqual(["FOO_API_HOST"]);
      const glued = run(`CLAUDE_TMPDIR${"LOCAL_BRIDGE".repeat(8)}BRAND_NEW_BASE_URLauto`);
      expect([...glued.unexplainedEndpoints].some((t) => t.endsWith("LOCAL_BRIDGEBRAND_NEW_BASE_URL"))).toBe(true);
      // A prefixed one is explained by the rule, wherever it sits.
      expect(run(`${"LOCAL_BRIDGE".repeat(8)}ANTHROPIC_AWS_BASE_URLANTHROPIC_X`).unexplainedEndpoints.size).toBe(0);
    });

    it("explains a reviewed name glued into a table, and records it as seen", () => {
      const out = run(`CLAUDE_TMPDIR${"LOCAL_BRIDGE".repeat(8)}ULTRAPLAN_PROMPT_FILEVOICE_STREAM_BASE_URLauto`);
      expect(out.unexplainedEndpoints.size).toBe(0);
      expect([...out.reviewedSeen]).toEqual(["VOICE_STREAM_BASE_URL"]);
    });

    it("keeps a name cut by a chunk boundary whole", () => {
      const dir = mkdtempSync(join(tmpdir(), "route-vars-"));
      try {
        const file = join(dir, "bin");
        const text = `${"\0".repeat(60)}MCP_TIMEOUTCLAUDE_CODE_PROVIDER_MANAGED_BY_HOSTCLAUDE_CODE_HOST_CREDS_FILE\0`;
        writeFileSync(file, Buffer.from(text, "latin1"));
        for (const chunk of [16, 64, 80, 100]) {
          const out = scanFile(file, chunk);
          expect([chunk, out.names.has("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"), out.names.has("CLAUDE_CODE_HOST_CREDS_FILE")]).toEqual([chunk, true, true]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // CI installs the platform's CLI package; a local checkout without it skips, loudly.
  it.skipIf(!cli && !process.env.CI)(
    "every credential and endpoint variable the bundled CLI reads is blanked for a named profile",
    () => {
      expect(cli, "the bundled Claude Code CLI package for this platform is not installed").toBeDefined();
      const scan = scanFile(cli!);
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
        "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR",
        "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
        "CLAUDE_CODE_EXTRA_BODY",
        "CLAUDE_CODE_CUSTOM_OAUTH_URL",
        "CLAUDE_CODE_PROXY_URL",
        "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
        "CLAUDE_CODE_HOST_CREDS_FILE",
        "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
        "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
        "CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER",
        "CLAUDE_CODE_CLIENT_CERT",
        "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      ])
        expect(scan.names).toContain(known);
      // A name in CLAUDE_ROUTE_VAR_EXCEPTIONS is a reviewed non-route toggle: it must still be one the CLI reads.
      for (const name of CLAUDE_ROUTE_VAR_EXCEPTIONS) if (name !== "ANTHROPIC_CONFIG_DIR") expect(scan.names).toContain(name);
      // So must every reviewed endpoint name: a stale entry would explain away a new one.
      expect([...scan.reviewedSeen].sort()).toEqual(Object.keys(REVIEWED_NOT_ROUTES).sort());
      expect(uncovered(scan), "add these to isClaudeRouteVar (agent-settings.ts), or to REVIEWED_NOT_ROUTES with the reason").toEqual([]);
    },
    120_000,
  );
});
