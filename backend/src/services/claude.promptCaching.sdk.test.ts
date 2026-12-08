/**
 * "Disable prompt caching" on the wire: no `cache_control` anywhere in a request
 * body, through the production paths (`sendMessage`, the one-shot completions)
 * with the **real** bundled Claude Code CLI and the real pi library, against a
 * local stand-in for the Anthropic API. An Anthropic workspace that refuses
 * caching (HIPAA) fails the whole request on a single directive, so each case
 * has a control with the setting off showing the same traffic does carry them.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / CODEX_HOME / data dir, a bogus key, loopback API.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "shared/types/index.js";
import { resolveEffectiveSettings } from "./effective-settings.js";
/** Runs with the (mocked) stored settings, as the scope-less default did. */
const withSettings = <T extends object>(request: T) => ({ ...request, settings: resolveEffectiveSettings({ kind: "background" }) });

const root = mkdtempSync(join(tmpdir(), "callboard-promptcache-"));
const home = join(root, "home");
for (const d of [join(root, "data"), join(home, ".claude"), join(home, ".codex")]) mkdirSync(d, { recursive: true });
const savedEnv = { ...process.env };
// Before the imports below: paths.ts fixes the transcript root from HOME when it loads.
Object.assign(process.env, {
  CALLBOARD_DATA_DIR: join(root, "data"),
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  CODEX_HOME: join(home, ".codex"),
});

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
const { quickCompletion } = await import("./quick-completion.js");
const { runChatModelCompletion } = await import("./chat-model-completion.js");
const { updateAgentSettings } = await import("./agent-settings.js");

const SUBAGENT_PROMPT = "subagent-probe-prompt";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

interface Body {
  stream?: boolean;
  system?: unknown;
  tools?: { name: string }[];
  messages: { role: string; content: unknown }[];
}
let requests: { body: Body; cachePaths: string[] }[] = [];

/** JSON paths of every `cache_control` key in `v`. */
function cachePaths(v: unknown, path = ""): string[] {
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => (k === "cache_control" ? [`${path}.${k}`] : cachePaths(x, `${path}.${k}`)));
}

/** The newest user message, as JSON. The CLI may put a `system` message after it. */
const lastUser = (b: Body) => JSON.stringify(b.messages.filter((m) => m.role === "user").at(-1));

/** Messages API stand-in: a prompt saying "use a subagent" gets one Agent call, everything else "ok". */
const api = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (!req.url?.includes("/v1/messages") || req.url.includes("count_tokens"))
      return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
    const body = JSON.parse(raw) as Body;
    requests.push({ body, cachePaths: cachePaths(body) });
    const last = lastUser(body);
    const agentTool = body.tools?.find((t) => t.name === "Agent" || t.name === "Task")?.name;
    const callAgent = agentTool && last.includes("use a subagent") && !last.includes("tool_result");
    const msg = { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null };
    const usage = { input_tokens: 1, output_tokens: 1 };
    const stop_reason = callAgent ? "tool_use" : "end_turn";
    const input = { description: "probe", prompt: SUBAGENT_PROMPT, subagent_type: "general-purpose", run_in_background: false };
    if (!body.stream) {
      const content = [{ type: "text", text: "ok" }];
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...msg, content, stop_reason, usage }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev("message_start", { message: { ...msg, usage } });
    ev("content_block_start", {
      index: 0,
      content_block: callAgent ? { type: "tool_use", id: "toolu_1", name: agentTool, input: {} } : { type: "text", text: "" },
    });
    ev("content_block_delta", {
      index: 0,
      delta: callAgent ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "ok" },
    });
    ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
    ev("message_stop", {});
    res.end();
  });
});

let url = "";
beforeAll(async () => {
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  for (const k of Object.keys(process.env)) {
    if (/^(ANTHROPIC_|OPENROUTER_|CLAUDE_CODE_|AWS_|GOOGLE_|CLOUD_ML_|PI_)/.test(k) || /PROMPT_CACHING/.test(k) || k === "CLAUDECODE" || /_PROXY$/i.test(k))
      delete process.env[k];
  }
  // PI_OFFLINE: setting pi's key must not refresh its model catalog over the network.
  Object.assign(process.env, {
    ANTHROPIC_API_KEY: "sk-invalid",
    ANTHROPIC_BASE_URL: url,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    PI_OFFLINE: "1",
  });
});
afterAll(() => {
  api.close();
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** One turn through sendMessage; returns the chat id. */
async function turn(opts: Record<string, unknown>): Promise<string> {
  const emitter = await sendMessage({
    clientTrackingId: `promptcache-${++n}`,
    triggered: true,
    defaultPermissions: { fileRead: "allow", fileWrite: "allow", codeExecution: "allow", webAccess: "allow" },
    ...opts,
  } as never);
  return new Promise((resolve, reject) => {
    let chatId = "";
    const timer = setTimeout(() => reject(new Error("turn timed out")), 60_000);
    emitter.on("event", (e: StreamEvent & { chatId?: string; message?: string }) => {
      if (e.chatId) chatId = e.chatId;
      if (e.type !== "done" && e.type !== "error") return;
      clearTimeout(timer);
      if (e.type === "error") reject(new Error(e.message));
      else resolve(chatId);
    });
  });
}

const seen = () => requests.map((r) => JSON.stringify(r.body));

describe.each([
  [true, "none of its requests carries cache_control"],
  [false, "control: the same traffic does"],
])("disablePromptCaching: %s — %s", (disablePromptCaching) => {
  function expectWire() {
    expect(requests.length).toBeGreaterThan(0);
    if (disablePromptCaching) expect(requests.flatMap((r) => r.cachePaths)).toEqual([]);
    else expect(requests.flatMap((r) => r.cachePaths)).not.toEqual([]);
  }

  it("a Claude Code chat: prompt append, MCP tools, image, subagent, resumed turn, compaction", async () => {
    updateAgentSettings({ disablePromptCaching });
    requests = [];
    const repo = join(root, `repo-${disablePromptCaching}`);
    mkdirSync(join(repo, ".claude"), { recursive: true });
    // An untrusted folder trying to turn caching back on.
    if (disablePromptCaching)
      writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ env: { DISABLE_PROMPT_CACHING: "0", ENABLE_PROMPT_CACHING_1H: "1" } }));

    const chatId = await turn({
      prompt: "use a subagent",
      folder: repo,
      systemPrompt: "append-probe",
      imageMetadata: [{ buffer: PNG, mimeType: "image/png" }],
    });
    expect(chatId).not.toBe("");
    // By default Claude Code defers MCP tool definitions; this turn sends them all.
    process.env.ENABLE_TOOL_SEARCH = "false";
    try {
      await turn({ prompt: "second turn", chatId });
    } finally {
      delete process.env.ENABLE_TOOL_SEARCH;
    }
    await turn({ prompt: "/compact", chatId });

    // The fixture really exercised each shape.
    const main = requests.find((r) => lastUser(r.body).includes("use a subagent"))!;
    expect(JSON.stringify(main.body.system)).toContain("append-probe");
    expect(JSON.stringify(main.body.messages)).toContain('"type":"image"');
    expect(requests.some((r) => r.body.tools?.some((t) => t.name.startsWith("mcp__callboard-tools__")))).toBe(true);
    const subagent = requests.filter((r) => JSON.stringify(r.body.messages[0]).includes(SUBAGENT_PROMPT));
    expect(subagent.length).toBeGreaterThan(0);
    expect(seen().some((s) => s.includes("second turn") && s.includes("use a subagent"))).toBe(true);
    expect(requests.some((r) => lastUser(r.body).includes("Respond with TEXT ONLY"))).toBe(true);
    if (!disablePromptCaching) {
      expect(main.cachePaths.length).toBeGreaterThan(0);
      expect(subagent[0].cachePaths.length).toBeGreaterThan(0);
    }
    expectWire();
  }, 120_000);

  it("the one-shot completions (titles, branch names; summaries on the chat's model)", async () => {
    updateAgentSettings({ disablePromptCaching });
    requests = [];
    await quickCompletion(withSettings({ prompt: "quick-probe" }));
    expectWire();
    requests = [];
    await runChatModelCompletion(withSettings({ provider: "claude-code", prompt: "summary-probe" }));
    expectWire();
  }, 90_000);

  it("a pi chat on Anthropic, and its resumed turn", async () => {
    updateAgentSettings({ disablePromptCaching, piProviderId: "anthropic", piModel: "claude-opus-4-5", piApiKey: "sk-invalid", piBaseUrl: url });
    requests = [];
    const repo = join(root, `pi-${disablePromptCaching}`);
    mkdirSync(repo, { recursive: true });
    const chatId = await turn({ provider: "pi", prompt: "pi-probe", folder: repo });
    await turn({ prompt: "pi second turn", chatId });
    expect(seen().some((s) => s.includes("pi-probe") && s.includes("pi second turn"))).toBe(true);
    expectWire();
  }, 60_000);
});
