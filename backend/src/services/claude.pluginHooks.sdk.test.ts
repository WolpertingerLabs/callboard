/**
 * H-05 / M-08 regression, through the production path and the **real** Claude
 * Code CLI: app-plugin hooks are SDK callbacks, so what decides whether they
 * run (and what their failures do) is callboard's options plus the CLI's
 * handling of them. This drives `sendMessage` with the real Claude Code
 * adapter against a loopback stand-in for the Anthropic API that makes the
 * model issue one scripted Bash call, then looks for the marker files the hook
 * and the tool would write.
 *
 * - A space whose plugin list leaves the probe plugin out runs none of its
 *   hooks (under Deny, where the SDK copy is the only copy); the same chat in
 *   an unrestricted space does (positive control).
 * - A PreToolUse matcher with `onFailure: "block"` whose command fails blocks
 *   the call; without it the call runs (positive control). Exit 2 blocks.
 * - A resumed session with a `"block"` matcher still starts and still blocks.
 *
 * The tool cases use code execution Allow in an untrusted folder: locked down,
 * so the CLI loads no hooks of its own and only the SDK callback runs.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / data dir, a bogus API key and a
 * loopback API, the CLI from the SDK's platform package. No network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

/** The probe plugin, as a scan would have stored it: written to the real `app-plugins.json`, not mocked. */
function writeProbePlugin(hooks: Record<string, unknown[]>): void {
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

/** The current case's scripted Bash call (or none), and every tool_result the CLI sent back. */
const api: { command: string | null; results: string[]; url: string; close: () => void } = { command: null, results: [], url: "", close: () => {} };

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
        const useTool = api.command !== null && toolResults.length === 0 && (parsed.tools ?? []).some((t) => t.name === "Bash");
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
          ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${messages.length}`, name: "Bash", input: {} } });
          ev("content_block_delta", {
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: api.command, description: "probe" }) },
          });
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
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: "sk-invalid", ANTHROPIC_BASE_URL: api.url });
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

describe("PreToolUse failures and blocking (M-08), real CLI", () => {
  /** A probe plugin whose PreToolUse hook on Bash runs `hookCommand`; the scripted Bash call touches `ran`. */
  function toolCase(hookCommand: string, matcherExtra: Record<string, unknown> = {}) {
    const { repo, markers } = makeCase();
    const ran = join(markers, "ran");
    writeProbePlugin({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hookCommand }], ...matcherExtra }] });
    api.command = `touch "${ran}"`;
    return { repo, ran };
  }

  it("positive control: a hook that exits 0 lets the call run", async () => {
    const { repo, ran } = toolCase("exit 0");
    const r = await runTurn(repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(existsSync(ran)).toBe(true);
  }, 90_000);

  it('onFailure "block": a hook that exits 1 blocks the call', async () => {
    const { repo, ran } = toolCase("exit 1", { onFailure: "block" });
    const r = await runTurn(repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(r.results.length).toBeGreaterThan(0); // the model did make the call
    expect(existsSync(ran)).toBe(false);
  }, 90_000);

  it("positive control: without onFailure the same failing hook is reported and the call runs", async () => {
    const { repo, ran } = toolCase("exit 1");
    const r = await runTurn(repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(existsSync(ran)).toBe(true);
    // Recorded: the SDK's failure warning does not reach callboard's stream
    // (the daemon log has "Plugin hook … failed"); the turn runs normally.
    const types = r.events.map((e) => e.type);
    expect(types).toContain("tool_result");
    expect(types).not.toContain("error");
  }, 90_000);

  it("exit 2 blocks the call, with stderr as the reason the model reads", async () => {
    const { repo, ran } = toolCase("echo 'blocked by probe guard' >&2; exit 2");
    const r = await runTurn(repo, ALLOW);
    expect(r.outcome).toBe("done");
    expect(existsSync(ran)).toBe(false);
    expect(r.results.join("\n")).toContain("blocked by probe guard");
  }, 90_000);

  it('a resumed session with an onFailure "block" matcher starts, and still blocks', async () => {
    const { repo, ran } = toolCase("exit 1", { onFailure: "block" });
    api.command = null; // turn 1: no tool call
    const first = await runTurn(repo, ALLOW);
    expect(first.outcome).toBe("done");
    const chat = chatFileService.getAllChats().find((c) => c.folder === repo);
    expect(chat).toBeDefined();
    api.command = `touch "${ran}"`;
    const second = await runTurn(repo, ALLOW, { chatId: chat!.id });
    expect(second.outcome).toBe("done");
    expect(second.results.length).toBeGreaterThan(0);
    expect(existsSync(ran)).toBe(false);
  }, 120_000);
});
