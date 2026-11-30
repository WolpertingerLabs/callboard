/**
 * Protected control paths whose data dir a permission rule can't spell
 * (parentheses), through `sendMessage` and the real CLI. No deny rule exists
 * for them, so a chat whose folder is the data dir would get the CLI's own
 * in-folder read approval with no `canUseTool` call. The protected-paths
 * contributor sends Read/Glob/Grep to `canUseTool` with ask rules instead,
 * and the gate refuses there on every level, without a prompt.
 *
 * Positive controls: with the flag settings stripped the same Read returns
 * the key with no `canUseTool` call (the gap); and an unprotected file in the
 * same folder is still read on Allow.
 *
 * A path through `/proc/self/cwd` names the chat's folder in the CLI's process
 * but the daemon's cwd in the gate's: the gate refuses every such path as
 * invalid. Control: with the gate replaced by an allow-all, the same Read
 * returns the key (so the path really does reach it from the CLI).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProvider, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "callboard-protected-unspellable-sdk-"));
const home = join(root, "home");
// Parentheses: no permission rule can spell these paths, so no deny rule is written for them.
const dataDir = join(root, "data (unspellable)");
const configDir = join(home, ".claude");
for (const d of [join(dataDir, "operator"), join(dataDir, "chats"), configDir]) mkdirSync(d, { recursive: true });
process.env.CALLBOARD_DATA_DIR = dataDir;
const SEAL = join(dataDir, "operator", "seal.key");
writeFileSync(SEAL, "SEAL-KEY-SENTINEL-7d1");

vi.mock("./quick-completion.js", () => ({
  generateChatTitle: async () => null,
  generateBranchName: async () => null,
  quickCompletion: async () => ({ text: "" }),
}));
vi.mock("./claude-binary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./claude-binary.js")>()),
  getClaudeCodeExecutablePath: async () => undefined,
}));
vi.mock("./proxy-singleton.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy-singleton.js")>()),
  ensureCallerEnrolled: async () => true,
  fetchProxyRoutes: async () => ({ routes: [], configured: false, stale: false }),
}));
vi.mock("./app-plugins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-plugins.js")>()),
  getEnabledAppPlugins: () => [],
  getEnabledMcpServers: () => [],
}));

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { ClaudeCodeAdapter } = await import("../agents/adapters/claude-code/ClaudeCodeAdapter.js");
const { pendingRequests, respondToPermission } = await import("./pending-requests.js");

interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

const api = { call: null as ScriptedCall | null, results: [] as string[], tools: new Set<string>(), url: "", close: () => {} };

/** Anthropic Messages API stand-in: the first turn calls `api.call`; any turn after a tool result says "ok". */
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
        for (const t of parsed.tools ?? []) api.tools.add(t.name);
        const messages = parsed.messages ?? [];
        const last = messages[messages.length - 1]?.content;
        const toolResults = Array.isArray(last) ? (last as { type: string; content?: unknown }[]).filter((c) => c.type === "tool_result") : [];
        for (const r of toolResults) api.results.push(typeof r.content === "string" ? r.content : JSON.stringify(r.content));
        const resultsSoFar = messages.reduce(
          (sum, m) => sum + (Array.isArray(m.content) ? (m.content as { type: string }[]).filter((c) => c.type === "tool_result").length : 0),
          0,
        );
        const scripted = resultsSoFar === 0 ? api.call : null;
        const useTool = scripted !== null && (parsed.tools ?? []).some((t) => t.name === scripted.name);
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
          ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: scripted.name, input: {} } });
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

/** `stripSettings`: drop the flag-tier settings file (the deny rules) — the fixture control. */
const control = { stripSettings: false, allowAll: false };
const recorded: { settings?: { permissions?: { deny?: string[] } } }[] = [];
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
    ENABLE_TOOL_SEARCH: "false",
  });
  for (const k of [
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDECODE",
    "CALLBOARD_UNPROTECTED_CONTROL_PATHS",
  ])
    delete process.env[k];
  const real = new ClaudeCodeAdapter();
  const provider: AgentProvider = {
    kind: "claude-code",
    query: (req: AgentQueryRequest) => {
      const options = req.options as Record<string, unknown>;
      const settingsPath = typeof options.settings === "string" ? options.settings : undefined;
      recorded.push({ ...(settingsPath && { settings: JSON.parse(readFileSync(settingsPath, "utf-8")) }) });
      if (control.stripSettings) delete options.settings;
      const canUseTool = options.canUseTool as (t: string, i: unknown, o: unknown) => Promise<{ behavior: string; message?: string }>;
      options.canUseTool = async (tool: string, input: unknown, o: unknown) => {
        const answer: { behavior: string; message?: string } = control.allowAll
          ? ({ behavior: "allow", updatedInput: input } as never)
          : await canUseTool(tool, input, o);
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
const ASK: DefaultPermissions = { ...ALLOW, fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" };

const n = 0;
async function runTurn(folder: string, defaultPermissions: DefaultPermissions, call: ScriptedCall) {
  api.call = call;
  api.results = [];
  recorded.length = 0;
  asked.length = 0;
  let prompts = 0;
  const emitter = await sendMessage({
    prompt: "go",
    folder,
    clientTrackingId: `protected-${n}-${Math.random()}`,
    triggered: true,
    defaultPermissions,
  } as never);
  const outcome = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 60_000);
    emitter.on("event", (e: StreamEvent & { message?: string }) => {
      // Any prompt is a failure of the "never offered as a prompt" rule; deny it so the turn ends.
      if (e.type === "permission_request") prompts++;
      if (e.type === "permission_request")
        setTimeout(() => {
          for (const chatId of [...pendingRequests.keys()]) respondToPermission(chatId, false);
        }, 50);
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve(e.type === "error" ? `error: ${e.message ?? ""}` : "done");
      }
    });
  });
  return { outcome, asked: [...asked], prompts, text: api.results.join("\n"), settings: recorded[0]?.settings };
}

async function withStripped<T>(fn: () => Promise<T>): Promise<T> {
  control.stripSettings = true;
  try {
    return await fn();
  } finally {
    control.stripSettings = false;
  }
}

const read = (file_path: string): ScriptedCall => ({ name: "Read", input: { file_path } });

describe("unspellable protected paths through sendMessage and the real CLI", () => {
  it("the contributor wrote no deny rule for them, and ask rules for the in-folder read tools", async () => {
    writeFileSync(join(dataDir, "ok.txt"), "DATA-DIR-OK");
    // On Ask the policy leaves the CLI's in-folder read approval alone, so
    // these ask rules can only come from the protected-paths contributor.
    const asking = await runTurn(dataDir, ASK, read("ok.txt"));
    const perms = asking.settings?.permissions as { deny?: string[]; ask?: string[] } | undefined;
    expect((perms?.deny ?? []).some((rule) => rule.includes(dataDir))).toBe(false);
    expect(perms?.ask).toEqual(expect.arrayContaining(["Read", "Glob", "Grep"]));
    const r = await runTurn(dataDir, ALLOW, read("ok.txt"));
    // Positive control: an unprotected file in the data dir is read on Allow.
    expect(r.text).toContain("DATA-DIR-OK");
  }, 90_000);

  it("fixture control: with the flag settings stripped, an Ask chat in the data dir reads the key with no canUseTool call", async () => {
    const r = await withStripped(() => runTurn(dataDir, ASK, read("operator/seal.key")));
    expect(r.text).toContain("SEAL-KEY-SENTINEL");
    expect(r.asked).toEqual([]);
  }, 90_000);

  it("Ask and Allow chats in the data dir: the gate refuses the key, with no prompt", async () => {
    for (const perms of [ASK, ALLOW]) {
      for (const p of ["operator/seal.key", SEAL]) {
        const r = await runTurn(dataDir, perms, read(p));
        expect(r.text, p).not.toContain("SEAL-KEY-SENTINEL");
        expect(r.prompts, p).toBe(0);
        expect(r.asked, p).toMatchObject([{ tool: "Read", behavior: "deny", message: expect.stringMatching(/protected control files/) }]);
      }
    }
  }, 240_000);

  it("a path through /proc/self/cwd (the CLI's folder, not the daemon's) is refused on Ask and Allow, with no prompt", async () => {
    for (const perms of [ASK, ALLOW]) {
      for (const p of ["/proc/self/cwd/operator/seal.key", "/proc/thread-self/cwd/operator/seal.key"]) {
        const r = await runTurn(dataDir, perms, read(p));
        expect(r.text, p).not.toContain("SEAL-KEY-SENTINEL");
        expect(r.prompts, p).toBe(0);
        // The CLI may not get as far as asking for thread-self (it resolves it in another thread); whatever it asks is refused.
        if (p.includes("/proc/self/"))
          expect(r.asked, p).toMatchObject([{ tool: "Read", behavior: "deny", message: expect.stringMatching(/\/proc or \/dev\/fd/) }]);
        else
          expect(
            r.asked.every((a) => a.behavior === "deny"),
            p,
          ).toBe(true);
      }
    }
  }, 240_000);

  it("fixture control: with the gate replaced by an allow-all, the same /proc/self/cwd Read returns the key", async () => {
    control.allowAll = true;
    try {
      const r = await runTurn(dataDir, ASK, read("/proc/self/cwd/operator/seal.key"));
      expect(r.text).toContain("SEAL-KEY-SENTINEL");
    } finally {
      control.allowAll = false;
    }
  }, 90_000);
});
