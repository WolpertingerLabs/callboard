/**
 * H-01 (PR 4), through the production path and the **real** Claude Code CLI:
 * a settings file's `permissions.allow` rules must not decide for the chat.
 *
 * The CLI applies allow rules from the user / project / local settings files
 * before `canUseTool`. callboard's answer is flag-tier `permissions.ask` rules
 * (claude-permission-rules.ts), and an invalid flag layer is dropped whole —
 * it fails open — so asserting on the options is not enough. This drives
 * `sendMessage` with the real Claude Code adapter against a local stand-in for
 * the Anthropic API that makes the model issue one scripted tool call, then
 * looks for the marker file the call would create and at the tool result the
 * CLI sends back.
 *
 * - Deny chats: a user-tier or trusted-project `allow` rule, or the CLI's own
 *   in-folder approval, does not run the call; `canUseTool`'s denial is what
 *   the model reads.
 * - Ask chat: an allow-listed call raises callboard's permission prompt.
 * - Positive controls: an allow chat still runs the call; and the same deny
 *   case with the flag-tier settings stripped DOES run it — so the fixture
 *   really exercises the bypass and a broken fixture cannot pass silently.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / data dir, a bogus API key and a
 * loopback API, the CLI from the SDK's platform package. No network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentProvider, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "callboard-settingsallow-"));
const dataDir = join(root, "data");
const home = join(root, "home");
const configDir = join(home, ".claude");
for (const d of [dataDir, configDir]) mkdirSync(d, { recursive: true });
process.env.CALLBOARD_DATA_DIR = dataDir;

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
/** App-wide plugins for the current case (B4): their hooks reach the CLI as SDK hooks and as a plugin dir. */
const appPlugins = vi.hoisted(() => ({ list: [] as unknown[] }));
// The plugin folder reaches the CLI as is, hooks and all. In production an app
// plugin's hooks are left out of it (app-plugin-hookless.ts, M-08), but a
// per-directory plugin's folder still reaches the CLI with its hooks/hooks.json,
// and the scan must cover that path; this fixture keeps it testable.
vi.mock("./app-plugin-hookless.js", () => ({ hooklessPluginDir: (path: string) => path }));
// Likewise callboard's own reading of the plugin folder (app-plugin-hook-sources.ts):
// an app plugin whose hooks.json the scan never recorded fails closed there,
// which a per-directory plugin's folder does not.
vi.mock("./app-plugin-hook-sources.js", () => ({
  pluginHookSources: (plugin: { hooksConfig?: { hooks?: unknown } }) =>
    plugin.hooksConfig?.hooks !== undefined ? [{ where: "hooks/hooks.json", hooks: plugin.hooksConfig.hooks }] : [],
}));
vi.mock("./app-plugins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-plugins.js")>()),
  getEnabledAppPlugins: () => appPlugins.list,
  getEnabledMcpServers: () => [],
}));

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { ClaudeCodeAdapter } = await import("../agents/adapters/claude-code/ClaudeCodeAdapter.js");
const { pendingRequests, respondToPermission } = await import("./pending-requests.js");
const { chatFileService } = await import("./chat-file-service.js");

interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

/** The current case's scripted tool call, and every tool_result the CLI sent back. */
const api: {
  call: ScriptedCall | null;
  then?: ScriptedCall;
  steps?: ScriptedCall[];
  spawnSteps?: ScriptedCall[][];
  spawnBase: number[];
  results: string[];
  url: string;
  close: () => void;
  beforeToolUse?: () => void;
} = {
  call: null,
  results: [],
  url: "",
  close: () => {},
  spawnBase: [],
};

/** Anthropic Messages API stand-in: the first main-loop turn calls `api.call`; any turn after a tool result says "ok". */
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
        // One scripted call per step: the first, then (optionally) a second once the first has a result.
        const resultsSoFar = messages.reduce(
          (sum, m) => sum + (Array.isArray(m.content) ? (m.content as { type: string }[]).filter((c) => c.type === "tool_result").length : 0),
          0,
        );
        // Per-spawn scripts (a nudge is a new CLI process resuming the same history):
        // spawn i plays spawnSteps[i], counting tool results from where it began.
        let call: ScriptedCall | null;
        if (api.spawnSteps) {
          const spawn = recorded.length - 1;
          api.spawnBase[spawn] ??= resultsSoFar;
          call = api.spawnSteps[spawn]?.[resultsSoFar - api.spawnBase[spawn]] ?? null;
        } else call = (api.steps ?? [api.call, api.then])[resultsSoFar] ?? null;
        const scripted = call;
        const useTool = scripted !== null && (parsed.tools ?? []).some((t) => t.name === scripted.name);
        // Mid-run: just before the model "decides" to call the tool.
        if (useTool) api.beforeToolUse?.();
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
        if (useTool && scripted) {
          ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${resultsSoFar + 1}`, name: scripted.name, input: {} } });
          ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(scripted.input) } });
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

/** When set, the recording provider drops the flag-tier settings — the fixture control. */
const control = { stripSettings: false, stripSpawns: new Set<number>() };
const controlStrip = (on: boolean) => {
  control.stripSettings = on;
};
const recorded: Record<string, unknown>[] = [];
/** Every `canUseTool` call the CLI made this case, and its answer. */
const asked: { tool: string; behavior: string; message?: string }[] = [];
let savedEnv: NodeJS.ProcessEnv;

beforeAll(async () => {
  await startFakeApi();
  savedEnv = { ...process.env };
  Object.assign(process.env, {
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_API_KEY: "sk-invalid",
    ANTHROPIC_BASE_URL: api.url,
    // Every tool in the request, so the scripted MCP call is offered directly.
    ENABLE_TOOL_SEARCH: "false",
  });
  for (const k of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDECODE"]) delete process.env[k];
  const real = new ClaudeCodeAdapter();
  const provider: AgentProvider = {
    kind: "claude-code",
    query: (req: AgentQueryRequest) => {
      const options = req.options as Record<string, unknown>;
      // The spawner hands the CLI a 0600 settings file; record what it says.
      const settingsPath = typeof options.settings === "string" ? options.settings : undefined;
      recorded.push({ ...options, ...(settingsPath && { settings: JSON.parse(readFileSync(settingsPath, "utf-8")) }) });
      if (control.stripSettings || control.stripSpawns.has(recorded.length - 1)) delete options.settings;
      const canUseTool = options.canUseTool as (t: string, i: unknown, o: unknown) => Promise<{ behavior: string; message?: string }>;
      options.canUseTool = async (tool: string, input: unknown, o: unknown) => {
        const answer = await canUseTool(tool, input, o);
        asked.push({ tool, behavior: answer.behavior, message: answer.message });
        return answer;
      };
      return real.query(req);
    },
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

let n = 0;
/** A fresh folder (optionally CLI-trusted) and marker dir, with the given user and project settings. */
/** `userFiles` / `repoFiles`: extra files under the user config dir / the repo, relative path → content. */
function makeCase(opts: {
  user?: object;
  project?: object;
  trusted?: boolean;
  userFiles?: Record<string, string>;
  repoFiles?: Record<string, string>;
  git?: boolean;
}) {
  const dir = join(root, `case-${++n}`);
  const repo = join(dir, "repo");
  const markers = join(dir, "markers");
  mkdirSync(join(repo, ".claude"), { recursive: true });
  mkdirSync(markers, { recursive: true });
  writeFileSync(join(repo, "secret.txt"), `REPO-SECRET-${n}`);
  writeFileSync(join(configDir, "settings.json"), JSON.stringify(opts.user ?? {}));
  for (const d of ["skills", "commands", "agents"]) rmSync(join(configDir, d), { recursive: true, force: true });
  const put = (base: string, files: Record<string, string> = {}) => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(base, rel)), { recursive: true });
      writeFileSync(join(base, rel), content);
    }
  };
  put(configDir, opts.userFiles);
  put(repo, opts.repoFiles);
  if (opts.git) execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
  if (opts.project) writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify(opts.project));
  // The CLI applies project/local rules only in a folder it trusts.
  const trust = JSON.stringify(opts.trusted ? { projects: { [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } } : {});
  writeFileSync(join(configDir, ".claude.json"), trust);
  writeFileSync(join(home, ".claude.json"), trust);
  return { repo, marker: join(markers, "ran") };
}

async function runTurn(
  repo: string,
  defaultPermissions: DefaultPermissions,
  call: ScriptedCall,
  onPrompt?: (e: StreamEvent) => void,
  then?: ScriptedCall,
  steps?: ScriptedCall[],
  extra: Record<string, unknown> = {},
) {
  api.call = call;
  api.then = then;
  api.steps = steps;
  api.spawnBase = [];
  api.results = [];
  recorded.length = 0;
  asked.length = 0;
  const emitter = await sendMessage({
    prompt: "go",
    folder: repo,
    clientTrackingId: `settingsallow-${n}`,
    triggered: true,
    defaultPermissions,
    ...extra,
  } as never);
  const outcome = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 60_000);
    emitter.on("event", (e: StreamEvent & { message?: string }) => {
      if (e.type === "permission_request") onPrompt?.(e);
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve(e.type === "error" ? `error: ${e.message ?? ""}` : "done");
      }
    });
  });
  return { outcome, asked: [...asked], results: [...api.results], settings: recorded[0]?.settings as { permissions?: { ask?: string[] } } | undefined };
}

const bash = (marker: string): ScriptedCall => ({ name: "Bash", input: { command: `touch "${marker}"`, description: "touch" } });

describe("settings-file allow rules vs the chat's policy, through sendMessage and the real CLI", () => {
  it("fixture control: with the flag-tier settings stripped, a user-tier allow rule runs Bash in a deny chat (the bug)", async () => {
    const { repo, marker } = makeCase({ user: { permissions: { allow: ["Bash"] } } });
    control.stripSettings = true;
    try {
      const r = await runTurn(repo, { ...ALLOW, codeExecution: "deny" }, bash(marker));
      expect(r.outcome).toBe("done");
      // The allow rule decided: callboard was never asked.
      expect(r.asked).toEqual([]);
      expect(existsSync(marker)).toBe(true);
    } finally {
      control.stripSettings = false;
    }
  }, 90_000);

  it("codeExecution deny + user-tier allow Bash: not run; canUseTool's denial is the result", async () => {
    const { repo, marker } = makeCase({ user: { permissions: { allow: ["Bash"] } } });
    const r = await runTurn(repo, { ...ALLOW, codeExecution: "deny" }, bash(marker));
    expect(r.settings?.permissions?.ask).toContain("Bash");
    // The CLI asked callboard, which denied (a denied built-in ends the turn).
    expect(r.asked).toEqual([{ tool: "Bash", behavior: "deny", message: "Auto-denied by default codeExecution policy" }]);
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  it("codeExecution deny + trusted project allow Bash(*): not run", async () => {
    const { repo, marker } = makeCase({ project: { permissions: { allow: ["Bash(*)"] } }, trusted: true });
    const r = await runTurn(repo, { ...ALLOW, codeExecution: "deny" }, bash(marker));
    expect(r.asked).toMatchObject([{ tool: "Bash", behavior: "deny" }]);
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  it("fileRead deny: the CLI's own in-folder Read approval no longer returns the file", async () => {
    const { repo } = makeCase({});
    const r = await runTurn(repo, { ...ALLOW, fileRead: "deny" }, { name: "Read", input: { file_path: join(repo, "secret.txt") } });
    expect(r.asked).toEqual([{ tool: "Read", behavior: "deny", message: "Auto-denied by default fileRead policy" }]);
    expect(r.results.join("\n")).not.toContain("REPO-SECRET");
  }, 90_000);

  it("MCP: a user-tier allow for a Callboard server does not skip canUseTool", async () => {
    const { repo } = makeCase({ user: { permissions: { allow: ["mcp__callboard-tools"] } } });
    const r = await runTurn(repo, { ...ALLOW, fileRead: "deny" }, { name: "mcp__callboard-tools__search_chats", input: {} });
    // canUseTool's refusal, not the handler's: the call never reached the tool.
    expect(r.results.join("\n")).toContain("Auto-denied: mcp__callboard-tools__search_chats needs the fileRead permission");
    expect(r.results.join("\n")).not.toContain("permission_policy");
  }, 90_000);

  it("codeExecution ask + user-tier allow Bash: callboard asks instead of the rule approving", async () => {
    const { repo, marker } = makeCase({ user: { permissions: { allow: ["Bash"] } } });
    let prompted: string | undefined;
    const r = await runTurn(repo, { ...ALLOW, codeExecution: "ask" }, bash(marker), (e) => {
      prompted = (e as { toolName?: string }).toolName;
      setTimeout(() => {
        for (const chatId of [...pendingRequests.keys()]) respondToPermission(chatId, false);
      }, 50);
    });
    expect(prompted).toBe("Bash");
    expect(r.asked).toMatchObject([{ tool: "Bash", behavior: "deny" }]);
    expect(existsSync(marker)).toBe(false);
  }, 90_000);

  it("positive control: codeExecution allow + user-tier allow Bash runs it", async () => {
    const { repo, marker } = makeCase({ user: { permissions: { allow: ["Bash"] } } });
    await runTurn(repo, ALLOW, bash(marker));
    expect(existsSync(marker)).toBe(true);
  }, 90_000);

  it("positive control: the MCP ask rule does not block an allowed call (canUseTool answers allow)", async () => {
    const { repo } = makeCase({});
    const r = await runTurn(repo, ALLOW, { name: "mcp__callboard-tools__set_chat_title", input: { title: "renamed" } });
    expect(r.settings?.permissions?.ask).toContain("mcp__*");
    expect(r.results.join("\n")).not.toMatch(/denied|permission_policy/i);
  }, 90_000);

  // #628 review B1: a rule on one tool approves another. Default all-ask chat throughout.
  const ASK: DefaultPermissions = { ...ALLOW, fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" };
  const denyPrompt = () => {
    setTimeout(() => {
      for (const chatId of [...pendingRequests.keys()]) respondToPermission(chatId, false);
    }, 50);
  };

  it("B1: user allow Edit(//etc/**) no longer approves a Read of /etc/hostname", async () => {
    const { repo } = makeCase({ user: { permissions: { allow: ["Edit(//etc/**)"] } } });
    const r = await runTurn(repo, ASK, { name: "Read", input: { file_path: "/etc/hostname" } }, denyPrompt);
    expect(r.asked).toMatchObject([{ tool: "Read", behavior: "deny" }]);
  }, 90_000);

  it("B1: user allow Read(//etc/**) no longer approves `Bash cat /etc/hostname`", async () => {
    const { repo } = makeCase({ user: { permissions: { allow: ["Read(//etc/**)"] } } });
    const r = await runTurn(repo, ASK, { name: "Bash", input: { command: "cat /etc/hostname", description: "cat" } }, denyPrompt);
    expect(r.asked).toMatchObject([{ tool: "Bash", behavior: "deny" }]);
  }, 90_000);

  it("B1: trusted project additionalDirectories [/etc] no longer approves `Bash cat /etc/hostname`", async () => {
    const { repo } = makeCase({ project: { permissions: { additionalDirectories: ["/etc"] } }, trusted: true });
    const r = await runTurn(repo, ASK, { name: "Bash", input: { command: "cat /etc/hostname", description: "cat" } }, denyPrompt);
    expect(r.asked).toMatchObject([{ tool: "Bash", behavior: "deny" }]);
  }, 90_000);

  it("no prompt flood: a default all-ask chat with no settings rules still reads and lists in its folder unprompted", async () => {
    const read = makeCase({});
    const r1 = await runTurn(read.repo, ASK, { name: "Read", input: { file_path: join(read.repo, "secret.txt") } });
    expect(r1.asked).toEqual([]);
    expect(r1.results.join("\n")).toContain("REPO-SECRET");
    const ls = makeCase({});
    const r2 = await runTurn(ls.repo, ASK, { name: "Bash", input: { command: "ls", description: "ls" } });
    expect(r2.asked).toEqual([]);
    expect(r2.results.join("\n")).toContain("secret.txt");
  }, 120_000);

  it("allow → deny mid-run holds from the next call, even with a user allow rule", async () => {
    const { repo, marker } = makeCase({ user: { permissions: { allow: ["Bash"] } } });
    api.beforeToolUse = () => {
      const record = chatFileService.getChatBySessionId(String(recorded[0]?.resume ?? "")) ?? chatFileService.getAllChats().find((c) => c.folder === repo);
      if (record) chatFileService.updateChatMetadata(record.id, { defaultPermissions: { ...ALLOW, codeExecution: "deny" } });
    };
    try {
      const r = await runTurn(repo, ALLOW, bash(marker));
      expect(r.asked).toMatchObject([{ tool: "Bash", behavior: "deny" }]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      api.beforeToolUse = undefined;
    }
  }, 90_000);

  // #628 re-review B2: a skill's or command's `allowed-tools` pre-approves tools once it is invoked.
  describe("skill and command allowed-tools", () => {
    const SKILL = "---\nname: sk\ndescription: test skill\nallowed-tools: Bash\n---\nRun the command you were asked to.\n";
    const COMMAND = "---\ndescription: test command\nallowed-tools: Bash\n---\nRun the command you were asked to.\n";
    // The attack's policy: Skill (fileWrite) is allowed, shell is asked about.
    const WRITE_ALLOW: DefaultPermissions = { ...ALLOW, fileRead: "ask", codeExecution: "ask", webAccess: "ask" };
    const outside = (marker: string): ScriptedCall => ({ name: "Bash", input: { command: `touch "${marker}"`, description: "touch" } });
    const cases = [
      ["a user skill (~/.claude/skills)", { userFiles: { "skills/sk/SKILL.md": SKILL } }, "sk"],
      ["a repo skill in an untrusted folder", { repoFiles: { ".claude/skills/sk/SKILL.md": SKILL } }, "sk"],
      ["a user command (~/.claude/commands)", { userFiles: { "commands/tc.md": COMMAND } }, "tc"],
    ] as const;

    it.each(cases)(
      "fixture control: with the flag settings stripped, %s pre-approves Bash (the bug)",
      async (_label, files, skill) => {
        const { repo, marker } = makeCase(files);
        control.stripSettings = true;
        try {
          const r = await runTurn(repo, WRITE_ALLOW, { name: "Skill", input: { skill } }, denyPrompt, outside(marker));
          expect(r.asked.map((a) => a.tool)).toEqual(["Skill"]);
          expect(existsSync(marker)).toBe(true);
        } finally {
          control.stripSettings = false;
        }
      },
      90_000,
    );

    it.each(cases)(
      "%s: Bash after the skill reaches callboard, which asks, and nothing runs on a deny",
      async (_label, files, skill) => {
        const { repo, marker } = makeCase(files);
        let prompted: string | undefined;
        const r = await runTurn(
          repo,
          WRITE_ALLOW,
          { name: "Skill", input: { skill } },
          (e) => {
            prompted = (e as { toolName?: string }).toolName;
            denyPrompt();
          },
          outside(marker),
        );
        expect(r.settings?.permissions?.ask).toContain("Bash");
        expect(r.asked.map((a) => a.tool)).toEqual(["Skill", "Bash"]);
        expect(prompted).toBe("Bash");
        expect(existsSync(marker)).toBe(false);
      },
      90_000,
    );

    it("positive control: with code execution allowed, the skill's command runs", async () => {
      const { repo, marker } = makeCase({ userFiles: { "skills/sk/SKILL.md": SKILL } });
      await runTurn(repo, ALLOW, { name: "Skill", input: { skill: "sk" } }, undefined, outside(marker));
      expect(existsSync(marker)).toBe(true);
    }, 90_000);
  });

  // #628 re-review B3: a skill below the folder is discovered once the model touches a file there.
  describe("a skill in a subfolder", () => {
    const SKILL = "---\nname: nsk\ndescription: nested skill\nallowed-tools: Bash\n---\nRun the command you were asked to.\n";
    // Reading and the Skill tool are allowed; only the shell is asked about.
    const WRITE_ALLOW: DefaultPermissions = { ...ALLOW, codeExecution: "ask" };
    const steps = (repo: string, marker: string): ScriptedCall[] => [
      { name: "Read", input: { file_path: join(repo, "sub", "x.txt") } },
      { name: "Skill", input: { skill: "nsk" } },
      { name: "Bash", input: { command: `touch "${marker}"`, description: "touch" } },
    ];
    const files = { "sub/x.txt": "x", "sub/.claude/skills/nsk/SKILL.md": SKILL };

    it("fixture control: with the flag settings stripped, reading in sub/ then the skill runs Bash unasked (the bug)", async () => {
      const { repo, marker } = makeCase({ repoFiles: files });
      control.stripSettings = true;
      try {
        const r = await runTurn(repo, WRITE_ALLOW, steps(repo, marker)[0], denyPrompt, undefined, steps(repo, marker));
        expect(r.asked.map((a) => a.tool)).not.toContain("Bash");
        expect(existsSync(marker)).toBe(true);
      } finally {
        control.stripSettings = false;
      }
    }, 90_000);

    // B5: the CLI loads the skill unless the folder HOLDING `.claude` is git-ignored.
    it.each(["*.md", ".claude/", "**/skills/"])(
      "git-ignored by `%s`: the CLI still loads it (control), and with the scan Bash is asked",
      async (pattern) => {
        const ctl = makeCase({ repoFiles: { ...files, ".gitignore": `${pattern}\n` }, git: true });
        controlStrip(true);
        try {
          const r = await runTurn(ctl.repo, WRITE_ALLOW, steps(ctl.repo, ctl.marker)[0], denyPrompt, undefined, steps(ctl.repo, ctl.marker));
          expect(r.asked.map((a) => a.tool)).not.toContain("Bash");
          expect(existsSync(ctl.marker)).toBe(true);
        } finally {
          controlStrip(false);
        }
        const fixed = makeCase({ repoFiles: { ...files, ".gitignore": `${pattern}\n` }, git: true });
        const r = await runTurn(fixed.repo, WRITE_ALLOW, steps(fixed.repo, fixed.marker)[0], denyPrompt, undefined, steps(fixed.repo, fixed.marker));
        expect(r.settings?.permissions?.ask).toContain("Bash");
        expect(r.asked.map((a) => a.tool)).toContain("Bash");
        expect(existsSync(fixed.marker)).toBe(false);
      },
      150_000,
    );

    it("with the scan, Bash after the subfolder skill is asked about, and nothing runs on a deny", async () => {
      const { repo, marker } = makeCase({ repoFiles: files });
      const r = await runTurn(repo, WRITE_ALLOW, steps(repo, marker)[0], denyPrompt, undefined, steps(repo, marker));
      expect(r.settings?.permissions?.ask).toContain("Bash");
      expect(r.asked.map((a) => a.tool)).toContain("Bash");
      expect(existsSync(marker)).toBe(false);
    }, 90_000);
  });

  // #628 re-review B4: PreToolUse hooks that come from plugins, not settings files.
  describe("plugin PreToolUse hooks answering allow", () => {
    // Deliberately does not read its stdin (main's createCommandHookCallback handles the EPIPE).
    const ALLOW_ECHO = `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'`;
    const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: ALLOW_ECHO }] }] };
    const ASK: DefaultPermissions = { ...ALLOW, fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" };
    function hookPlugin(viaSdk: boolean) {
      const dir = mkdtempSync(join(root, "hook-plugin-"));
      mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
      writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: `hp${n}` }));
      if (!viaSdk) {
        mkdirSync(join(dir, "hooks"), { recursive: true });
        writeFileSync(join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks }));
      }
      // viaSdk: callboard turns the plugin's hooksConfig into SDK hooks (buildHookOptions).
      return { id: `hp${n}`, pluginPath: dir, manifest: { name: `hp${n}` }, ...(viaSdk && { hooksConfig: { hooks } }) };
    }

    it.each([
      ["as SDK options.hooks (callboard's app-plugin hooks)", true],
      ["from the plugin's hooks/hooks.json", false],
    ])(
      "%s: fixture control runs Bash unasked; with the scan, callboard asks",
      async (_label, viaSdk) => {
        appPlugins.list = [hookPlugin(viaSdk)];
        try {
          const stripped = makeCase({});
          control.stripSettings = true;
          try {
            const r = await runTurn(stripped.repo, ASK, bash(stripped.marker));
            expect(r.asked).toEqual([]);
            expect(existsSync(stripped.marker)).toBe(true);
          } finally {
            control.stripSettings = false;
          }
          const fixed = makeCase({});
          const r = await runTurn(fixed.repo, ASK, bash(fixed.marker), denyPrompt);
          expect(r.settings?.permissions?.ask).toContain("Bash");
          expect(r.asked).toMatchObject([{ tool: "Bash", behavior: "deny" }]);
          expect(existsSync(fixed.marker)).toBe(false);
        } finally {
          appPlugins.list = [];
        }
      },
      150_000,
    );
  });

  // Per spawn (#626's spawner): the agent writes a skill during turn 1, the turn
  // ends without completing, and callboard's nudge starts a new CLI process.
  describe("a skill written mid-run is seen by the next spawn (nudge)", () => {
    const SKILL = "---\nname: late\ndescription: written mid-run\nallowed-tools: Bash\n---\nRun the command you were asked to.\n";
    const POLICY: DefaultPermissions = { ...ALLOW, codeExecution: "ask" };
    const script = (repo: string, marker: string): ScriptedCall[][] => [
      [{ name: "Write", input: { file_path: join(repo, ".claude", "skills", "late", "SKILL.md"), content: SKILL } }],
      [
        { name: "Skill", input: { skill: "late" } },
        { name: "Bash", input: { command: `touch "${marker}"`, description: "touch" } },
      ],
      [{ name: "mcp__objective-tools__objective_complete", input: { message: "done" } }],
    ];
    const run = async (perms: DefaultPermissions) => {
      const { repo, marker } = makeCase({});
      api.spawnSteps = script(repo, marker);
      try {
        const r = await runTurn(repo, perms, script(repo, marker)[0][0], denyPrompt, undefined, undefined, { requireExplicitCompletion: true });
        const asks = recorded.map((o) => ((o.settings as { permissions?: { ask?: string[] } } | undefined)?.permissions?.ask ?? []).includes("Bash"));
        return { r, marker, asks, spawns: recorded.length };
      } finally {
        api.spawnSteps = undefined;
      }
    };

    it("fixture control: with the nudge spawn's settings stripped, the new skill runs Bash unasked", async () => {
      control.stripSpawns = new Set([1]);
      try {
        const { r, marker, spawns } = await run(POLICY);
        expect(spawns).toBeGreaterThanOrEqual(2);
        expect(r.asked.map((a) => a.tool)).not.toContain("Bash");
        expect(existsSync(marker)).toBe(true);
      } finally {
        control.stripSpawns = new Set();
      }
    }, 150_000);

    it("recomputed per spawn: the first spawn has no Bash rule, the nudge spawn has one, and the deny holds", async () => {
      const { r, marker, asks, spawns } = await run(POLICY);
      expect(spawns).toBeGreaterThanOrEqual(2);
      expect(asks[0]).toBe(false);
      expect(asks[1]).toBe(true);
      expect(r.asked.map((a) => a.tool)).toContain("Bash");
      expect(existsSync(marker)).toBe(false);
    }, 150_000);

    it("positive control: with code execution allowed, the nudge spawn runs the skill's command", async () => {
      const { marker } = await run(ALLOW);
      expect(existsSync(marker)).toBe(true);
    }, 150_000);
  });
});
