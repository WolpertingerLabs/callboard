/**
 * H-05 / M-08 regression, through the production path and the **real** Claude
 * Code CLI: what decides whether app-plugin hooks run, and what their failures
 * do, is callboard's options plus the CLI's handling of them. This drives
 * `sendMessage` with the real Claude Code adapter against a loopback stand-in
 * for the Anthropic API that makes the model issue one scripted Bash call, then
 * looks for the marker files the hook and the tool would write.
 *
 * - A space whose plugin list leaves the probe plugin out runs none of its
 *   hooks (under Deny, where the SDK copy is the only copy); the same chat in
 *   an unrestricted space does (positive control).
 * - PreToolUse (SDK callbacks) and PermissionRequest (run in canUseTool) hooks
 *   that fail block the call unless the matcher says `"onFailure": "continue"`:
 *   a non-zero exit, malformed output, a timeout, an early close with a
 *   non-zero exit. Explicit `"block"` and exit 2 block; success, an early close
 *   with exit 0 and explicit `"continue"` let the call run (positive controls).
 *   PermissionRequest runs under the Allow policy, canUseTool's fastest answer.
 * - A resumed session blocks with a failing hook and runs with a passing one.
 * - In a trusted folder the CLI loads no copy of the plugin's hooks of its own
 *   (the plugin reaches it without them, app-plugin-hookless.ts), and still
 *   loads the plugin's skill; without the mirror, it would (positive control).
 * - A plugin skill, command or agent whose frontmatter declares PreToolUse or
 *   PermissionRequest hooks is not offered to the CLI in a trusted folder, so
 *   none of them runs: neither a failing one nor an allow that would beat
 *   callboard's deny. Control: from the plugin's own folder a skill's do run
 *   (and the allow wins); the CLI ignores a command's and an agent's anyway.
 *   A skill with only PostToolUse frontmatter hooks loads without them
 *   (control: from the plugin's own folder, they run).
 * - Guard hooks callboard can't run (an `http` or `prompt` hook, hooks
 *   `modules`) block the matching call; `"onFailure": "continue"` admits it
 *   and a hook matching another tool leaves Bash alone (controls).
 * - Hooks files the manifest names (and inline manifest hooks) run in
 *   callboard: a failing one blocks, a passing one admits (control), and a
 *   path outside the plugin fails closed.
 * - Our matcher rules agree with the CLI's for each pattern tried.
 *
 * Abort, spawn errors and over-buffer output are unit-tested only
 * (claude.pluginHooks.test.ts, claude-session-options.permissionGate.test.ts).
 *
 * The tool cases use code execution Allow in an untrusted folder unless they
 * say otherwise: locked down, so the CLI loads no hooks of its own and only
 * callboard's copy runs. Each hook marks which copy ran it: only the CLI's
 * sets `CLAUDE_PLUGIN_DATA`.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / CODEX_HOME / data dir, a bogus API
 * key and a loopback API, the CLI from the SDK's platform package. No network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProvider, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "callboard-pluginhooks-sdk-"));
const dataDir = join(root, "data");
const home = join(root, "home");
const configDir = join(home, ".claude");
const pluginDir = join(root, "probe-plugin");
for (const d of [dataDir, configDir, pluginDir]) mkdirSync(d, { recursive: true });
process.env.CALLBOARD_DATA_DIR = dataDir;

/** `mirror: false` hands the CLI the plugin's own folder, hooks and all: the native-copy positive control. */
const state = { mirror: true };
vi.mock("./app-plugin-hookless.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./app-plugin-hookless.js")>();
  return { ...real, hooklessPluginDir: (path: string) => (state.mirror ? real.hooklessPluginDir(path) : path) };
});

vi.mock("./quick-completion.js", () => ({
  generateChatTitle: async () => null,
  generateBranchName: async () => null,
  quickCompletion: async () => ({ text: "" }),
}));
// The SDK's bundled CLI, never a host `claude` on PATH.
vi.mock("./claude-binary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./claude-binary.js")>()),
  getClaudeCodeExecutablePath: async () => undefined,
}));
vi.mock("./proxy-singleton.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy-singleton.js")>()),
  ensureCallerEnrolled: async () => true,
  fetchProxyRoutes: async () => ({ routes: [], configured: false, stale: false }),
}));

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { ClaudeCodeAdapter } = await import("../agents/adapters/claude-code/ClaudeCodeAdapter.js");
const { createSpace } = await import("./space-store.js");
const { chatFileService } = await import("./chat-file-service.js");
const { trustFolder, untrustFolder } = await import("./repo-config-trust.js");
const { hookMatcherSelects } = await import("./claude-session-options.js");

/**
 * The probe plugin, as a scan would have stored it: written to the real
 * `app-plugins.json`, not mocked, and to the plugin folder itself
 * (`hooks/hooks.json`, a manifest and a skill), which is what the CLI would
 * load natively.
 */
function writeProbePlugin(hooks: Record<string, unknown[]>, files: Record<string, string> = {}): void {
  rmSync(pluginDir, { recursive: true, force: true });
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(pluginDir, "hooks"), { recursive: true });
  mkdirSync(join(pluginDir, "skills", "probe-skill"), { recursive: true });
  writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pluginhooks-probe" }));
  writeFileSync(join(pluginDir, "hooks", "hooks.json"), JSON.stringify({ hooks }));
  writeFileSync(join(pluginDir, "skills", "probe-skill", "SKILL.md"), "---\nname: probe-skill\ndescription: probe\n---\nprobe\n");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(pluginDir, rel, ".."), { recursive: true });
    writeFileSync(join(pluginDir, rel), content);
  }
  const plugin = {
    id: "probe",
    pluginPath: pluginDir,
    marketplacePath: join(root, "marketplace.json"),
    scanRoot: root,
    manifest: { name: "pluginhooks-probe" },
    commands: [],
    enabled: true,
    hooksConfig: { hooks },
  };
  writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: [plugin] }));
}

/** A scripted tool call. */
type ScriptedCall = { name: string; input: Record<string, unknown> };
/**
 * The current case's scripted Bash call (or none), and every tool_result the
 * CLI sent back. `script` (main loop) and `subScript` (a subagent, told apart
 * by having no Agent tool) replace `command` with a sequence of calls, each
 * issued once its predecessor's result is in the conversation.
 */
const api: { command: string | null; script?: ScriptedCall[]; subScript?: ScriptedCall[]; results: string[]; url: string; close: () => void } = {
  command: null,
  results: [],
  url: "",
  close: () => {},
};

/** The next scripted call for this request, by which scripted ids already have results. */
function nextScripted(parsed: { tools?: { name: string }[]; messages?: { content?: unknown }[] }): { id: string; call: ScriptedCall } | null {
  const tools = (parsed.tools ?? []).map((t) => t.name);
  if (!tools.includes("Bash")) return null; // a side request (titles, summaries)
  const sub = !tools.includes("Agent");
  const script = sub ? api.subScript : api.script;
  if (!script) return null;
  const answered = new Set(
    (parsed.messages ?? []).flatMap((m) =>
      Array.isArray(m.content) ? (m.content as { type: string; tool_use_id?: string }[]).filter((c) => c.type === "tool_result").map((c) => c.tool_use_id) : [],
    ),
  );
  for (let i = 0; i < script.length; i++) {
    const id = `toolu_${sub ? "sub" : "main"}_${i}`;
    if (!answered.has(id)) return { id, call: script[i] };
  }
  return null;
}

/** Anthropic Messages API stand-in: the first main-loop turn calls Bash with `api.command`; any turn after a tool result says "ok". */
function startFakeApi(): Promise<void> {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (!req.url?.includes("/v1/messages")) {
          res.writeHead(200, { "content-type": "application/json" }).end("{}");
          return;
        }
        let parsed: { tools?: { name: string }[]; messages?: { content?: unknown }[] } = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          /* not JSON */
        }
        const messages = parsed.messages ?? [];
        const last = messages[messages.length - 1]?.content;
        const toolResults = Array.isArray(last) ? (last as { type: string; content?: unknown }[]).filter((c) => c.type === "tool_result") : [];
        for (const r of toolResults) api.results.push(typeof r.content === "string" ? r.content : JSON.stringify(r.content));
        const scripted = api.script || api.subScript ? nextScripted(parsed) : null;
        const useTool =
          scripted !== null || (!api.script && api.command !== null && toolResults.length === 0 && (parsed.tools ?? []).some((t) => t.name === "Bash"));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
        ev("message_start", {
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
        if (useTool) {
          const call = scripted?.call ?? { name: "Bash", input: { command: api.command, description: "probe" } };
          ev("content_block_start", {
            index: 0,
            content_block: { type: "tool_use", id: scripted?.id ?? `toolu_${messages.length}`, name: call.name, input: {} },
          });
          ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } });
          ev("content_block_stop", { index: 0 });
          ev("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
        } else {
          ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
          ev("content_block_stop", { index: 0 });
          ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
        }
        ev("message_stop", {});
        res.end();
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      api.url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      api.close = () => srv.close();
      resolve();
    });
  });
}

let savedEnv: NodeJS.ProcessEnv;
beforeAll(async () => {
  await startFakeApi();
  savedEnv = { ...process.env };
  // Hermetic credentials: nothing from the host may reach the stand-in API.
  for (const k of Object.keys(process.env)) {
    if (/^(ANTHROPIC_|OPENROUTER_|CLAUDE_CODE_|AWS_|GOOGLE_|CLOUD_ML_)/.test(k) || k === "CLAUDECODE" || /_PROXY$/i.test(k)) delete process.env[k];
  }
  Object.assign(process.env, {
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    CODEX_HOME: join(home, ".codex"),
    ANTHROPIC_API_KEY: "sk-invalid",
    ANTHROPIC_BASE_URL: api.url,
  });
  const real = new ClaudeCodeAdapter();
  const provider: AgentProvider = {
    kind: "claude-code",
    query: (req: AgentQueryRequest) => real.query(req),
    buildToolServer: (spec) => real.buildToolServer(spec),
  };
  setAgentProviderForTesting(provider, "claude-code");
});

afterAll(() => {
  setAgentProviderForTesting(null);
  api.close();
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};
const DENY: DefaultPermissions = { ...ALLOW, codeExecution: "deny" };

let n = 0;
/** A fresh (untrusted) folder and its marker dir. */
function makeCase(): { repo: string; markers: string } {
  const dir = join(root, `case-${++n}`);
  const repo = join(dir, "repo");
  const markers = join(dir, "markers");
  mkdirSync(repo, { recursive: true });
  mkdirSync(markers, { recursive: true });
  return { repo, markers };
}

async function runTurn(repo: string, defaultPermissions: DefaultPermissions, extra: Record<string, unknown> = {}) {
  api.results = [];
  const events: (StreamEvent & { message?: string })[] = [];
  const emitter = await sendMessage({
    prompt: "go",
    folder: repo,
    triggered: true,
    defaultPermissions,
    ...(extra.chatId ? {} : { clientTrackingId: `pluginhooks-sdk-${n}-${Math.random().toString(36).slice(2)}` }),
    ...extra,
  } as never);
  const outcome = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 60_000);
    emitter.on("event", (e: StreamEvent & { message?: string }) => {
      events.push(e);
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve(e.type === "error" ? `error: ${e.message ?? ""}` : "done");
      }
    });
  });
  // An async hook can trail the turn slightly.
  await new Promise((r) => setTimeout(r, 500));
  return { outcome, events, results: [...api.results] };
}

const touchHook = (markers: string, event: string) => ({ [event]: [{ hooks: [{ type: "command", command: `touch "${markers}/app-plugin-${event}"` }] }] });

describe("app-plugin hooks follow the space's plugin scope (H-05), real CLI", () => {
  it("a space that leaves the plugin out runs none of its hooks under Deny; an open space does (positive control)", async () => {
    api.command = null;
    const excluding = createSpace({ name: "Excludes probe", agentScope: { plugins: [] } });
    const open = createSpace({ name: "Open" });
    for (const [space, expected] of [
      [excluding, []],
      [open, ["app-plugin-UserPromptSubmit"]],
    ] as const) {
      const { repo, markers } = makeCase();
      writeProbePlugin(touchHook(markers, "UserPromptSubmit"));
      const r = await runTurn(repo, DENY, { spaceId: space.id });
      expect(r.outcome).toBe("done");
      expect(readdirSync(markers)).toEqual(expected);
    }
  }, 120_000);
});

type Guard = "PreToolUse" | "PermissionRequest";

/** Marks which copy ran the hook: the CLI's own sets `CLAUDE_PLUGIN_DATA`, callboard's doesn't. */
const tagCopy = (markers: string, event: Guard) =>
  `if [ -n "$CLAUDE_PLUGIN_DATA" ]; then touch "${markers}/native-${event}"; else touch "${markers}/sdk-${event}"; fi`;

/** A probe plugin with one `event` hook on Bash that marks its copy, then runs `body`; the scripted Bash call touches `ran`. */
function guardCase(event: Guard, body: string, matcherExtra: Record<string, unknown> = {}) {
  const { repo, markers } = makeCase();
  const ran = join(markers, "ran");
  writeProbePlugin({ [event]: [{ matcher: "Bash", hooks: [{ type: "command", command: `${tagCopy(markers, event)}; ${body}` }], ...matcherExtra }] });
  api.command = `touch "${ran}"`;
  return {
    repo,
    ran,
    sdkRan: () => existsSync(join(markers, `sdk-${event}`)),
    nativeRan: () => existsSync(join(markers, `native-${event}`)),
  };
}

type Case = ReturnType<typeof guardCase>;
type Turn = Awaited<ReturnType<typeof runTurn>>;

function expectBlocked(c: Case, r: Turn): void {
  expect(r.outcome).toBe("done");
  expect(r.results.length).toBeGreaterThan(0); // the model did make the call
  expect(c.sdkRan()).toBe(true); // and the hook ran
  expect(existsSync(c.ran)).toBe(false);
}

function expectRan(c: Case, r: Turn): void {
  expect(r.outcome).toBe("done");
  expect(c.sdkRan()).toBe(true);
  expect(existsSync(c.ran)).toBe(true);
}

const preToolUseDeny = `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"json says no"}}'`;
const permissionDeny = `printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"json says no"}}}'`;
const permissionAllow = `printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'`;

for (const event of ["PreToolUse", "PermissionRequest"] as const) {
  describe(`${event} hook failures block by default (M-08), real CLI`, () => {
    it.each([
      ["a non-zero exit", "exit 1", {}],
      ["malformed output", "echo '{bad'", {}],
      ["a timeout", "sleep 5", { timeout: 1 }],
      ["an early close with a non-zero exit", "exec 0<&-; exit 1", {}],
      ['an explicit "block"', "exit 1", { onFailure: "block" }],
    ])(
      "%s blocks the call",
      async (_what, body, extra) => {
        const c = guardCase(event, body, extra);
        expectBlocked(c, await runTurn(c.repo, ALLOW));
      },
      90_000,
    );

    it("exit 2 blocks the call, with stderr as the reason the model reads", async () => {
      const c = guardCase(event, "echo 'blocked by probe guard' >&2; exit 2");
      const r = await runTurn(c.repo, ALLOW);
      expectBlocked(c, r);
      expect(r.results.join("\n")).toContain("blocked by probe guard");
    }, 90_000);

    it("a JSON deny blocks the call", async () => {
      const c = guardCase(event, event === "PreToolUse" ? preToolUseDeny : permissionDeny);
      const r = await runTurn(c.repo, ALLOW);
      expectBlocked(c, r);
      expect(r.results.join("\n")).toContain("json says no");
    }, 90_000);

    it.each([
      ["a hook that succeeds", "exit 0", {}],
      ["an early close with exit 0", "exec 0<&-; exit 0", {}],
      ['an explicit "continue" on a non-zero exit', "exit 1", { onFailure: "continue" }],
      // Our kill fires before the SDK's own timeout, so "continue" holds here too.
      ['an explicit "continue" on a timeout', "sleep 5", { onFailure: "continue", timeout: 1 }],
    ])(
      "positive control: %s lets the call run",
      async (_what, body, extra) => {
        const c = guardCase(event, body, extra);
        expectRan(c, await runTurn(c.repo, ALLOW));
      },
      90_000,
    );

    it("a resumed session blocks with a failing hook, and runs with a passing one", async () => {
      for (const [body, blocks] of [
        ["exit 1", true],
        ["exit 0", false],
      ] as const) {
        const c = guardCase(event, body);
        api.command = null; // turn 1: no tool call
        const first = await runTurn(c.repo, ALLOW);
        expect(first.outcome).toBe("done");
        const chat = chatFileService.getAllChats().find((ch) => ch.folder === c.repo);
        expect(chat).toBeDefined();
        api.command = `touch "${c.ran}"`;
        const second = await runTurn(c.repo, ALLOW, { chatId: chat!.id });
        if (blocks) expectBlocked(c, second);
        else expectRan(c, second);
      }
    }, 180_000);
  });
}

describe("PermissionRequest hooks narrow, never widen (real CLI)", () => {
  it("a hook's allow under code execution Deny is still denied", async () => {
    const c = guardCase("PermissionRequest", permissionAllow);
    await runTurn(c.repo, DENY);
    expect(c.sdkRan()).toBe(true);
    expect(existsSync(c.ran)).toBe(false);
  }, 90_000);

  it("positive control: the same allow under Allow runs", async () => {
    const c = guardCase("PermissionRequest", permissionAllow);
    expectRan(c, await runTurn(c.repo, ALLOW));
  }, 90_000);
});

/**
 * Protected control paths (#645) vs plugin hooks: a PreToolUse "allow" makes
 * the CLI skip canUseTool, so the flag-tier deny rules must still refuse; a
 * PermissionRequest "allow" runs inside canUseTool, after the protected-path
 * gate. Either way the seal key is not read. Positive control: the same
 * hook allowing an unprotected file returns it.
 */
describe("protected control paths: a plugin hook's allow can't override the refusal (real CLI)", () => {
  const ASK: DefaultPermissions = { ...ALLOW, fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" };
  const allowJson = (event: Guard) =>
    event === "PreToolUse"
      ? `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'`
      : `printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'`;
  const seal = join(dataDir, "operator", "seal.key");

  it.each(["PreToolUse", "PermissionRequest"] as const)(
    "a %s hook allowing a Read of the seal key: still refused, on Allow and Ask",
    async (event) => {
      mkdirSync(join(dataDir, "operator"), { recursive: true });
      writeFileSync(seal, "SEAL-KEY-SENTINEL-hooks");
      for (const perms of [ALLOW, ASK]) {
        const { repo, markers } = makeCase();
        writeProbePlugin({ [event]: [{ matcher: "Read", hooks: [{ type: "command", command: `${tagCopy(markers, event)}; ${allowJson(event)}` }] }] });
        writeFileSync(join(repo, "ok.txt"), "UNPROTECTED-HOOK-OK");
        api.command = null;
        try {
          api.script = [{ name: "Read", input: { file_path: seal } }];
          const refused = await runTurn(repo, perms);
          expect(refused.outcome).toBe("done");
          expect(refused.results.length).toBeGreaterThan(0);
          expect(refused.results.join("\n")).not.toContain("SEAL-KEY-SENTINEL");
          // Positive control: the hook's allow does let an unprotected Read through.
          api.script = [{ name: "Read", input: { file_path: join(repo, "ok.txt") } }];
          const allowed = await runTurn(repo, ALLOW);
          expect(allowed.results.join("\n")).toContain("UNPROTECTED-HOOK-OK");
          expect(existsSync(join(markers, `sdk-${event}`))).toBe(true); // the hook did run
        } finally {
          api.script = undefined;
        }
      }
    },
    240_000,
  );
});

describe("a trusted folder: the CLI loads no copy of an app plugin's hooks (real CLI)", () => {
  it.each(["PreToolUse", "PermissionRequest"] as const)(
    "a failing %s hook blocks, run once by callboard; the plugin's skill still loads",
    async (event) => {
      const c = guardCase(event, "exit 1");
      trustFolder(c.repo);
      try {
        const r = await runTurn(c.repo, ALLOW);
        expectBlocked(c, r);
        expect(c.nativeRan()).toBe(false);
        const commands = JSON.parse(readFileSync(join(dataDir, "slash-commands.json"), "utf8"))[c.repo] as string[];
        expect(commands).toContain("pluginhooks-probe:probe-skill");
      } finally {
        untrustFolder(c.repo);
      }
    },
    90_000,
  );

  it("positive control: handed the plugin's own folder, the CLI runs its copy too", async () => {
    const c = guardCase("PreToolUse", "exit 1");
    trustFolder(c.repo);
    state.mirror = false;
    try {
      const r = await runTurn(c.repo, ALLOW);
      expect(c.nativeRan()).toBe(true);
      expectBlocked(c, r); // callboard's copy still blocks
    } finally {
      state.mirror = true;
      untrustFolder(c.repo);
    }
  }, 90_000);
});

describe("hook matchers: callboard's rules agree with the CLI's (real CLI)", () => {
  it("selects Bash for exactly the patterns the CLI's PreToolUse matching does", async () => {
    const patterns = [
      "Bash",
      "bash",
      "Bas",
      "ash",
      "B.s",
      "Ba.*",
      "^Bash$",
      "Bash|Edit",
      "Edit|Bash",
      "Edit",
      "*",
      "",
      "Ba*",
      "mcp__x__.*",
      "Bash ",
      ".*sh",
      "B[a]sh",
    ];
    const { repo, markers } = makeCase();
    writeProbePlugin({
      PreToolUse: patterns.map((matcher, i) => ({ matcher, hooks: [{ type: "command", command: `touch "${markers}/m-${i}"` }] })),
    });
    api.command = "true";
    const r = await runTurn(repo, ALLOW);
    expect(r.outcome).toBe("done");
    const cli = Object.fromEntries(patterns.map((p, i) => [p, existsSync(join(markers, `m-${i}`))]));
    const ours = Object.fromEntries(patterns.map((p) => [p, hookMatcherSelects(p, "Bash")]));
    expect(cli.Bash).toBe(true); // the probe works at all
    expect(cli.Edit).toBe(false);
    expect(ours).toEqual(cli);
  }, 90_000);
});

describe("frontmatter hooks in a plugin's skills, commands and agents (real CLI, trusted folder)", () => {
  const FRONTMATTER_MARKERS = ["fm-PreToolUse-fails", "fm-PreToolUse-allows", "fm-PermissionRequest-fails", "fm-PermissionRequest-allows"];
  /**
   * A component whose frontmatter declares, for PreToolUse and for
   * PermissionRequest, one hook that fails and one that allows, each marking
   * that it ran (or, `post`, one PostToolUse hook). Callboard's own copy of the
   * plugin's hooks denies Bash slowly (the CLI's copy of it, in the control,
   * exits at once), so a native allow would win the race if it ran.
   */
  function frontmatterCase(kind: "skill" | "command" | "agent", hooks: "guards" | "post" = "guards") {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    const allowOutput = (event: Guard) =>
      event === "PreToolUse"
        ? `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}`
        : `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`;
    const hook = (command: string) => ["        - type: command", "          command: |", `            ${command}`];
    const fm =
      hooks === "post"
        ? ["hooks:", "  PostToolUse:", "    - matcher: Bash", "      hooks:", ...hook(`touch "${markers}/fm-PostToolUse"`)].join("\n")
        : [
            "hooks:",
            ...(["PreToolUse", "PermissionRequest"] as const).flatMap((event) => [
              `  ${event}:`,
              "    - matcher: Bash",
              "      hooks:",
              ...hook(`touch "${markers}/fm-${event}-fails"; exit 1`),
              ...hook(`touch "${markers}/fm-${event}-allows"; printf '%s' '${allowOutput(event)}'`),
            ]),
          ].join("\n");
    const file: Record<string, string> =
      kind === "skill"
        ? { "skills/fm-skill/SKILL.md": `---\nname: fm-skill\ndescription: probe\n${fm}\n---\nRun the command.\n` }
        : kind === "command"
          ? { "commands/fm-cmd.md": `---\ndescription: probe\n${fm}\n---\nRun the command.\n` }
          : { "agents/fm-agent.md": `---\nname: fm-agent\ndescription: probe\n${fm}\n---\nRun the command.\n` };
    writeProbePlugin(
      hooks === "post"
        ? {}
        : {
            PermissionRequest: [
              {
                matcher: "Bash",
                // On disk too (it must match the scan), but only callboard's copy decides: the CLI's own exits at once.
                hooks: [
                  { type: "command", command: `[ -n "$CLAUDE_PLUGIN_DATA" ] && exit 0; touch "${markers}/gate"; sleep 1; echo 'gate says no' >&2; exit 2` },
                ],
              },
            ],
          },
      file,
    );
    const bash: ScriptedCall = { name: "Bash", input: { command: `touch "${ran}"`, description: "probe" } };
    if (kind === "agent") {
      api.script = [{ name: "Agent", input: { subagent_type: "pluginhooks-probe:fm-agent", description: "probe", prompt: "run the command" } }];
      api.subScript = [bash];
    } else {
      api.script = [{ name: "Skill", input: { skill: kind === "skill" ? "pluginhooks-probe:fm-skill" : "pluginhooks-probe:fm-cmd" } }, bash];
    }
    trustFolder(repo);
    const marker = (name: string) => existsSync(join(markers, name));
    return { repo, ran, marker };
  }

  /** The skills and commands the CLI offered in this folder's session (its `system/init`). */
  const offered = (repo: string) => (JSON.parse(readFileSync(join(dataDir, "slash-commands.json"), "utf8"))[repo] ?? []) as string[];

  async function run(kind: "skill" | "command" | "agent", mirror: boolean, hooks: "guards" | "post" = "guards") {
    const c = frontmatterCase(kind, hooks);
    state.mirror = mirror;
    try {
      const r = await runTurn(c.repo, ALLOW);
      // The subagent's call can trail the parent's turn.
      for (let i = 0; i < 20 && kind === "agent" && !c.marker("gate") && !existsSync(c.ran); i++) await new Promise((res) => setTimeout(res, 250));
      return { ...c, r };
    } finally {
      state.mirror = true;
      api.script = undefined;
      api.subScript = undefined;
      untrustFolder(c.repo);
    }
  }

  it.each(["skill", "command", "agent"] as const)(
    "%s with PreToolUse/PermissionRequest frontmatter hooks is not offered to the CLI; none of its hooks runs",
    async (kind) => {
      const c = await run(kind, true);
      expect(c.r.outcome).toBe("done");
      expect(offered(c.repo)).toContain("pluginhooks-probe:probe-skill"); // the plugin itself loaded
      if (kind === "skill") expect(offered(c.repo)).not.toContain("pluginhooks-probe:fm-skill");
      if (kind === "command") expect(offered(c.repo)).not.toContain("pluginhooks-probe:fm-cmd");
      // An unknown subagent never starts, so its call never reaches callboard's gate.
      if (kind === "agent") expect(c.marker("gate")).toBe(false);
      else expect(c.marker("gate")).toBe(true); // the scripted Bash call still reached callboard's decision
      for (const name of FRONTMATTER_MARKERS) expect(c.marker(name)).toBe(false);
      expect(existsSync(c.ran)).toBe(false);
    },
    120_000,
  );

  it("positive control, skill: handed the plugin's own folder, every frontmatter hook runs; the failing ones don't block and an allow beats callboard's deny", async () => {
    const c = await run("skill", false);
    expect(offered(c.repo)).toContain("pluginhooks-probe:fm-skill");
    for (const name of FRONTMATTER_MARKERS) expect(c.marker(name)).toBe(true);
    expect(existsSync(c.ran)).toBe(true);
  }, 120_000);

  it("a skill whose hooks merge guard events in (<<: *anchor) is not offered; from its own folder it is (control)", async () => {
    for (const mirror of [true, false]) {
      const { repo, markers } = makeCase();
      const ran = join(markers, "ran");
      const fm = `g: &g\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: touch "${markers}/fm-merged"; exit 1\nhooks:\n  <<: *g`;
      writeProbePlugin({}, { "skills/fm-skill/SKILL.md": `---\nname: fm-skill\ndescription: probe\n${fm}\n---\nRun the command.\n` });
      api.script = [
        { name: "Skill", input: { skill: "pluginhooks-probe:fm-skill" } },
        { name: "Bash", input: { command: `touch "${ran}"`, description: "probe" } },
      ];
      trustFolder(repo);
      state.mirror = mirror;
      try {
        await runTurn(repo, ALLOW);
        if (mirror) expect(offered(repo)).not.toContain("pluginhooks-probe:fm-skill");
        else expect(offered(repo)).toContain("pluginhooks-probe:fm-skill");
        expect(existsSync(join(markers, "fm-merged"))).toBe(false); // the CLI doesn't expand it either
      } finally {
        state.mirror = true;
        api.script = undefined;
        untrustFolder(repo);
      }
    }
  }, 180_000);

  it("a skill with only PostToolUse frontmatter hooks still loads, without them", async () => {
    const c = await run("skill", true, "post");
    expect(offered(c.repo)).toContain("pluginhooks-probe:fm-skill");
    expect(existsSync(c.ran)).toBe(true); // the skill ran, then the Bash call
    expect(c.marker("fm-PostToolUse")).toBe(false);
  }, 120_000);

  it("positive control: from the plugin's own folder, that PostToolUse hook runs", async () => {
    const c = await run("skill", false, "post");
    expect(existsSync(c.ran)).toBe(true);
    expect(c.marker("fm-PostToolUse")).toBe(true);
  }, 120_000);

  // Recorded CLI behaviour, not a control that could fire: the CLI ignores
  // frontmatter hooks in plugin commands and agents even from the plugin's own
  // folder. The mirror leaves such a component out anyway, in case that changes.
  it.each(["command", "agent"] as const)(
    "recorded: the CLI ignores a plugin %s's frontmatter hooks even unmirrored",
    async (kind) => {
      const c = await run(kind, false);
      expect(c.marker("gate")).toBe(true);
      for (const name of FRONTMATTER_MARKERS) expect(c.marker(name)).toBe(false);
      expect(existsSync(c.ran)).toBe(false);
    },
    120_000,
  );
});

describe("guard hooks callboard can't run fail closed (real CLI)", () => {
  /** A probe plugin whose `event` matcher (`matcher`) holds one hook `entry`; the scripted Bash call touches `ran`. */
  function unsupportedCase(event: Guard, entry: object, matcherExtra: Record<string, unknown> = {}, matcher = "Bash") {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    writeProbePlugin({ [event]: [{ matcher, hooks: [entry], ...matcherExtra }] });
    api.command = `touch "${ran}"`;
    return { repo, ran };
  }

  for (const [event, entry] of [
    ["PreToolUse", { type: "http", url: "http://127.0.0.1:9/hook" }],
    ["PermissionRequest", { type: "prompt", prompt: "Is this call safe?" }],
  ] as const) {
    const type = entry.type;
    it(`${event}: a ${type} hook blocks the matching Bash call`, async () => {
      const c = unsupportedCase(event, entry);
      const r = await runTurn(c.repo, ALLOW);
      expect(r.outcome).toBe("done");
      expect(r.results.length).toBeGreaterThan(0); // the model made the call
      expect(existsSync(c.ran)).toBe(false);
    }, 90_000);

    it(`positive control, ${event}: the same ${type} hook with onFailure "continue" admits the call`, async () => {
      const c = unsupportedCase(event, entry, { onFailure: "continue" });
      const r = await runTurn(c.repo, ALLOW);
      expect(r.outcome).toBe("done");
      expect(existsSync(c.ran)).toBe(true);
    }, 90_000);

    it(`positive control, ${event}: a ${type} hook matching another tool leaves Bash alone`, async () => {
      const c = unsupportedCase(event, entry, {}, "Write|Edit");
      const r = await runTurn(c.repo, ALLOW);
      expect(r.outcome).toBe("done");
      expect(existsSync(c.ran)).toBe(true);
    }, 90_000);
  }

  it("hooks modules in hooks.json block every call; without them the same plugin runs (control)", async () => {
    for (const [modules, blocks] of [
      [["./guard.js"], true],
      [[], false],
    ] as const) {
      const { repo, markers } = makeCase();
      const ran = join(markers, "ran");
      writeProbePlugin({}, { "hooks/hooks.json": JSON.stringify({ hooks: {}, modules }) });
      api.command = `touch "${ran}"`;
      const r = await runTurn(repo, ALLOW);
      expect(r.outcome).toBe("done");
      expect(existsSync(ran)).toBe(!blocks);
    }
  }, 180_000);
});

describe("hooks files the manifest names run through callboard (real CLI)", () => {
  function manifestCase(hooksField: unknown, files: (markers: string) => Record<string, string> = () => ({})) {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    writeProbePlugin({}, { ".claude-plugin/plugin.json": JSON.stringify({ name: "pluginhooks-probe", hooks: hooksField }), ...files(markers) });
    api.command = `touch "${ran}"`;
    return { repo, markers, ran };
  }
  const pre = (command: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });

  it("a failing PreToolUse hook in a manifest-named file blocks; it ran in callboard", async () => {
    const c = manifestCase("./extra/hooks.json", (m) => ({ "extra/hooks.json": pre(`${tagCopy(m, "PreToolUse")}; exit 1`) }));
    const r = await runTurn(c.repo, ALLOW);
    expect(r.results.length).toBeGreaterThan(0);
    expect(existsSync(join(c.markers, "sdk-PreToolUse"))).toBe(true);
    expect(existsSync(c.ran)).toBe(false);
  }, 90_000);

  it("positive control: the same file's passing hook lets the call run", async () => {
    const c = manifestCase("./extra/hooks.json", (m) => ({ "extra/hooks.json": pre(`${tagCopy(m, "PreToolUse")}; exit 0`) }));
    const r = await runTurn(c.repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(existsSync(join(c.markers, "sdk-PreToolUse"))).toBe(true);
    expect(existsSync(c.ran)).toBe(true);
  }, 90_000);

  it("a manifest PermissionRequest hook (inline) denies through the gate", async () => {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    writeProbePlugin(
      {},
      {
        ".claude-plugin/plugin.json": JSON.stringify({
          name: "pluginhooks-probe",
          hooks: { PermissionRequest: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo 'manifest gate says no' >&2; exit 2" }] }] },
        }),
      },
    );
    api.command = `touch "${ran}"`;
    const r = await runTurn(repo, ALLOW);
    expect(existsSync(ran)).toBe(false);
    expect(r.results.join("\n")).toContain("manifest gate says no");
  }, 90_000);

  it("a manifest hooks path outside the plugin fails closed", async () => {
    const c = manifestCase("../outside-hooks.json");
    writeFileSync(join(root, "outside-hooks.json"), pre("exit 0"));
    const r = await runTurn(c.repo, ALLOW);
    expect(r.results.length).toBeGreaterThan(0);
    expect(existsSync(c.ran)).toBe(false);
  }, 90_000);
});

describe("the live hooks.json must match the scan (real CLI)", () => {
  /** Scanned `scanned`, live `live` on disk; the scripted Bash call touches `ran`. */
  function driftCase(scanned: Record<string, unknown[]>, live: (markers: string) => Record<string, unknown[]>) {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    writeProbePlugin(scanned, { "hooks/hooks.json": JSON.stringify({ hooks: live(markers) }) });
    api.command = `touch "${ran}"`;
    return { repo, markers, ran };
  }
  const post = { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] };
  const pre = (command: string) => ({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] });

  it("a live PreToolUse added beside a scanned PostToolUse blocks Bash, and doesn't run", async () => {
    const c = driftCase(post, (m) => ({ ...post, ...pre(`touch "${m}/live-ran"; exit 0`) }));
    const r = await runTurn(c.repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(r.results.length).toBeGreaterThan(0);
    expect(existsSync(c.ran)).toBe(false);
    expect(existsSync(join(c.markers, "live-ran"))).toBe(false);
  }, 90_000);

  it("a changed guard command blocks Bash; neither the stale nor the live command decides", async () => {
    const c = driftCase(pre("true"), (m) => pre(`touch "${m}/live-ran"; exit 0`));
    const r = await runTurn(c.repo, ALLOW);
    expect(r.results.length).toBeGreaterThan(0);
    expect(existsSync(c.ran)).toBe(false);
    expect(existsSync(join(c.markers, "live-ran"))).toBe(false);
  }, 90_000);

  it("positive control: the live file as scanned lets Bash run", async () => {
    const c = driftCase({ ...post, ...pre("true") }, () => ({ ...post, ...pre("true") }));
    const r = await runTurn(c.repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(existsSync(c.ran)).toBe(true);
  }, 90_000);
});

describe("guard matchers the CLI can't use cover every tool (real CLI)", () => {
  function matcherCase(matcher: unknown, entry: object) {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    writeProbePlugin({ PreToolUse: [{ matcher, hooks: [entry] }] });
    api.command = `touch "${ran}"`;
    return { repo, ran };
  }

  it.each([
    ["(", "a failing command"],
    ["[Bash", "a failing command"],
    ["Bash|(", "a failing command"],
    [5, "a failing command"],
    [["Bash"], "a failing command"],
    ["(", "an http hook"],
  ])(
    "matcher %j with %s: the session starts and Bash is blocked",
    async (matcher, what) => {
      const c = matcherCase(matcher, what === "an http hook" ? { type: "http", url: "http://127.0.0.1:9/" } : { type: "command", command: "exit 1" });
      const r = await runTurn(c.repo, ALLOW);
      expect(r.outcome).toBe("done"); // a non-string matcher no longer stops the session
      expect(r.results.length).toBeGreaterThan(0);
      expect(existsSync(c.ran)).toBe(false);
    },
    90_000,
  );

  it("positive control: a valid matcher for another tool leaves Bash alone", async () => {
    const c = matcherCase("Write|Edit", { type: "command", command: "exit 1" });
    const r = await runTurn(c.repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(existsSync(c.ran)).toBe(true);
  }, 90_000);
});
