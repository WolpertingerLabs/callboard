/**
 * Every `--config` key Callboard sends is one the bundled Codex CLI accepts.
 *
 * codex-cli 0.175.0 deprecated `-c`/`--config` and restricted it to a frozen
 * list of legacy keys (openai/codex#65357, `codex-rs/utils/cli/src/legacy_fields.rs`):
 * an unknown key, including one nested in an inline table, fails the whole
 * `codex exec` before a turn starts (`unknown configuration field … for
 * -c/--config`). Callboard configures every Codex turn through `--config`
 * (permission profile, feature gates, MCP servers, providers, lockdown), so a
 * key that falls off that list on a future bump would break every chat that
 * emits it. Only `app-server` skips the check, so the route probe and
 * directUiPolicy.test.ts (both `app-server`) can't catch it.
 *
 * Each case below runs the production translation, captures the exact argv
 * the SDK would spawn (a stub binary), then hands that argv to the real
 * bundled CLI with a `CODEX_HOME` that doesn't exist: the CLI validates the
 * overrides first and then stops at the missing home, so reaching that error
 * proves every key passed. No auth, no model, no network.
 *
 * Key names only, not values: the legacy-key check runs before config load,
 * and values are validated later, at load (after the home check), so
 * `approval_policy="bogus"` passes here too. This is not a full config check;
 * value shapes are covered where they are used (optionsAdapter tests, and the
 * real-CLI turns in codex.protectedPaths.cli.test.ts and directUiPolicy.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Codex, type CodexOptions, type ThreadOptions } from "@openai/codex-sdk";
import type { DefaultPermissions } from "shared/types/index.js";
import { skipWithoutCodexCli } from "../../../__tests__/codex-cli.js";
import { probeProfileArgs } from "../../../services/codex-sandbox-probe.js";
import { translateCodexOptions } from "./optionsAdapter.js";
import { buildCodexToolServer, type CodexToolServerHandle } from "./toolAdapter.js";

const noCli = skipWithoutCodexCli("codex.configKeys.cli.test.ts");
const require = createRequire(import.meta.url);

let root: string;
let handle: CodexToolServerHandle;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cb-codex-config-keys-"));
  handle = buildCodexToolServer({ name: "callboard-tools", version: "1", tools: [] });
});
afterAll(async () => {
  await handle?.close();
  rmSync(root, { recursive: true, force: true });
});

const ALLOW_ALL: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "allow",
  computerControl: "allow",
  sandboxControl: "allow",
};
const WRITE_NO_WEB: DefaultPermissions = { ...ALLOW_ALL, webAccess: "deny", browserControl: "deny", computerControl: "deny" };

/** The argv (after the binary) the SDK spawns for one turn with these options. */
async function sdkArgv(codexOpts: CodexOptions, threadOptions: ThreadOptions, resumeId: string | null): Promise<string[]> {
  const dir = mkdtempSync(join(root, "argv-"));
  const argvPath = join(dir, "argv.json");
  const stub = join(dir, "codex-stub.cjs");
  writeFileSync(
    stub,
    `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'stub'})+'\\n');
  process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:0,output_tokens:0,cached_input_tokens:0}})+'\\n');
});
`,
    { mode: 0o700 },
  );
  const codex = new Codex({ ...codexOpts, codexPathOverride: stub });
  const thread = resumeId ? codex.resumeThread(resumeId, threadOptions) : codex.startThread(threadOptions);
  const { events } = await thread.runStreamed("config keys", { signal: AbortSignal.timeout(10_000) });
  for await (const event of events) void event;
  return JSON.parse(readFileSync(argvPath, "utf8")) as string[];
}

/** Run the bundled CLI with `args` and a missing CODEX_HOME; its stderr. */
function runCli(args: string[]): string {
  const cli = join(dirname(require.resolve("@openai/codex/package.json")), "bin", "codex.js");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, CODEX_HOME: join(root, "no-such-codex-home") };
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, input: "", encoding: "utf8", timeout: 20_000 });
  return `${result.stderr}${result.stdout}`;
}

function expectAccepted(output: string): void {
  expect(output).not.toMatch(/unknown configuration field/i);
  // Past the overrides: the only complaint is the home we pointed nowhere.
  expect(output).toMatch(/CODEX_HOME points to .*no-such-codex-home/);
}

type Options = Parameters<typeof translateCodexOptions>[0];
const work = () => join(root, "work");

const cases: { name: string; options: () => Options }[] = [
  { name: "no permissions (every axis ask), legacy tiers", options: () => ({ cwd: work() }) },
  {
    name: "read-only profile, protected and readable paths",
    options: () => ({
      cwd: work(),
      codex: { protectedPaths: { paths: [join(root, "data", "operator")], readablePaths: [join(root, "data", "custom-skills")], roots: [] } },
    }),
  },
  {
    name: "workspace-write profile with the user's [sandbox_workspace_write]",
    options: () => ({
      cwd: work(),
      codex: {
        permissions: { ...WRITE_NO_WEB, webAccess: "allow" },
        sandboxMode: "workspace-write",
        protectedPaths: {
          paths: [join(root, "data", "operator")],
          roots: [join(root, "data")],
          workspaceWrite: { writableRoots: [join(root, "extra")], networkAccess: true, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
        },
      },
    }),
  },
  {
    name: "legacy fallback (no profile here): view_image off",
    options: () => ({ cwd: work(), codex: { permissions: WRITE_NO_WEB, sandboxProfileUnavailable: true } }),
  },
  {
    name: "allow all: Callboard tools, direct UI split, external stdio and HTTP servers",
    options: () => ({
      cwd: work(),
      systemPrompt: "system prompt",
      mcpServers: {
        "callboard-tools": handle,
        ext_stdio: { command: "node", args: ["--version"], env: { A: "b" } },
        ext_http: { type: "http", url: "https://example.invalid/mcp" },
      },
      codex: {
        permissions: ALLOW_ALL,
        reasoningEffort: "high",
        developerInstructions: "developer note",
        uiAliasPresence: { "callboard-ui": false, callboard_ui: false },
        directUiPolicy: "unconfigured",
        directUiNamespaces: ["mcp__callboard_ui__"],
        directUiCodeModeEnabled: true,
        configMcpServerNames: ["users_server"],
      },
    }),
  },
  {
    name: "code execution not allowed: the user's config MCP servers and reserved UI aliases disabled",
    options: () => ({
      cwd: work(),
      mcpServers: { "callboard-tools": handle },
      codex: {
        permissions: { ...ALLOW_ALL, codeExecution: "ask" },
        uiAliasPresence: { "callboard-ui": true, callboard_ui: false },
        configMcpServerNames: ["users_server"],
      },
    }),
  },
  { name: "lockdown (tool-less one-shot)", options: () => ({ cwd: work(), codex: { lockdown: { mcpServerNames: ["users_server"] } } }) },
  { name: "OpenRouter provider, effort none", options: () => ({ cwd: work(), codex: { useOpenRouter: true, reasoningEffort: "none" } }) },
  { name: "subscription via OpenRouter", options: () => ({ cwd: work(), codex: { subscriptionViaOpenRouter: true } }) },
  {
    name: "named API profile: pinned native provider, endpoints, telemetry redaction",
    options: () => ({
      cwd: work(),
      codex: {
        authMode: "api-key",
        apiKey: "sk-not-a-key",
        baseUrl: "https://api.example.invalid/v1",
        pinNativeProvider: true,
        nativeBaseUrl: "https://api.example.invalid/v1",
        chatgptBaseUrl: "https://chatgpt.example.invalid/backend-api/",
        redactTelemetry: true,
      },
    }),
  },
];

describe.skipIf(noCli)("the bundled Codex CLI accepts every --config key Callboard sends", () => {
  it.each(cases)(
    "$name",
    async ({ options }) => {
      const { codexOpts, threadOptions } = translateCodexOptions(options());
      for (const resumeId of [null, "01a20000-0000-7000-8000-000000000000"]) {
        const argv = await sdkArgv(codexOpts, threadOptions, resumeId);
        expect(argv.filter((a) => a === "--config").length).toBeGreaterThan(0);
        expectAccepted(runCli(argv));
      }
    },
    60_000,
  );

  it("the sandbox probe's profile overrides", () => {
    expectAccepted(runCli(["sandbox", ...probeProfileArgs(join(root, "blocked")), "--", "true"]));
  });

  it("control: an unknown key is refused, so the assertions above can fail", () => {
    expect(runCli(["exec", "--experimental-json", "--skip-git-repo-check", "--config", "callboard_bogus_key=1", "hi"])).toMatch(
      /unknown configuration field `callboard_bogus_key`/,
    );
  });
});
