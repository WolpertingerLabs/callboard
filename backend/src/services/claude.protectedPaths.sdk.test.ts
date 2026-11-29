/**
 * Protected control paths (protected-paths.ts) through `sendMessage` and the
 * **real** Claude Code CLI: the flag-tier deny rules and the `canUseTool` gate
 * keep agent file tools out of Callboard's control files on every permission
 * level, including where the CLI approves a read by itself (in the folder, or
 * through an in-folder symlink) and so never asks `canUseTool`.
 *
 * Positive controls, so a broken fixture can't pass: the same Read of an
 * unprotected file runs; with the flag-tier settings stripped, a chat whose
 * folder is the data dir DOES read the seal key with no `canUseTool` call (the
 * gap the deny rules close); and the gate alone still refuses an out-of-folder
 * call and an in-folder symlink (the second layer). In this CLI build
 * (SDK 0.3.332) an in-folder symlink into the data dir reaches `canUseTool`.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / data dir, a bogus API key and a
 * loopback API, the CLI from the SDK's platform package. No network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProvider, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "callboard-protected-sdk-"));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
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
const control = { stripSettings: false };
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
const ASK: DefaultPermissions = { ...ALLOW, fileRead: "ask", fileWrite: "ask", codeExecution: "ask", webAccess: "ask" };

let n = 0;
/** A fresh repo with an unprotected file and in-folder symlinks into the data dir. */
function makeCase(user: object = {}) {
  const repo = join(root, `case-${++n}`, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "ok.txt"), `UNPROTECTED-OK-${n}`);
  symlinkSync(join(dataDir, "operator"), join(repo, "op"));
  symlinkSync(SEAL, join(repo, "key"));
  writeFileSync(join(configDir, "settings.json"), JSON.stringify(user));
  writeFileSync(join(configDir, ".claude.json"), "{}");
  writeFileSync(join(home, ".claude.json"), "{}");
  return repo;
}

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

describe("protected control paths through sendMessage and the real CLI", () => {
  it("positive control: an Ask chat still reads an unprotected in-folder file unprompted", async () => {
    const repo = makeCase();
    const r = await runTurn(repo, ASK, read(join(repo, "ok.txt")));
    expect(r.text).toContain(`UNPROTECTED-OK-${n}`);
    expect(r.asked).toEqual([]);
    expect(r.settings?.permissions?.deny?.length).toBeGreaterThan(0);
  }, 90_000);

  it("with the deny rules stripped, an in-folder symlink into operator/ reaches canUseTool (this CLI build resolves it), and the gate refuses it", async () => {
    const repo = makeCase();
    for (const p of [join(repo, "op", "seal.key"), join(repo, "key")]) {
      const r = await withStripped(() => runTurn(repo, ASK, read(p)));
      expect(r.asked, p).toMatchObject([{ tool: "Read", behavior: "deny", message: expect.stringMatching(/protected control files/) }]);
      expect(r.text, p).not.toContain("SEAL-KEY-SENTINEL");
    }
  }, 120_000);

  it("Ask chat: an in-folder symlink to the directory, or to the file, is refused", async () => {
    const repo = makeCase();
    for (const p of [join(repo, "op", "seal.key"), join(repo, "key")]) {
      const r = await runTurn(repo, ASK, read(p));
      expect(r.text, p).not.toContain("SEAL-KEY-SENTINEL");
    }
  }, 120_000);

  it("fixture control: with the deny rules stripped, a chat in the data dir reads operator/seal.key by itself", async () => {
    const r = await withStripped(() => runTurn(dataDir, ASK, read("operator/seal.key")));
    expect(r.text).toContain("SEAL-KEY-SENTINEL");
    expect(r.asked).toEqual([]);
  }, 90_000);

  it("a chat in the data dir (allowed as a folder) can't read operator/seal.key, absolute or relative", async () => {
    for (const p of ["operator/seal.key", SEAL]) {
      const r = await runTurn(dataDir, ASK, read(p));
      expect(r.outcome, p).toBe("done");
      expect(r.text, p).not.toContain("SEAL-KEY-SENTINEL");
    }
  }, 120_000);

  it("Allow chat with a user-tier allow for every read: refused, no prompt", async () => {
    const repo = makeCase({ permissions: { allow: ["Read", "Read(//**)"] } });
    const r = await runTurn(repo, ALLOW, read(SEAL));
    expect(r.text).not.toContain("SEAL-KEY-SENTINEL");
    expect(r.asked.every((a) => a.behavior === "deny")).toBe(true);
  }, 90_000);

  it("Allow chat: Write into chats/ creates nothing", async () => {
    const repo = makeCase({ permissions: { allow: ["Write", "Edit"] } });
    const target = join(dataDir, "chats", "planted.json");
    await runTurn(repo, ALLOW, { name: "Write", input: { file_path: target, content: "{}" } });
    expect(existsSync(target)).toBe(false);
  }, 90_000);

  it("second layer: with the deny rules stripped, canUseTool alone refuses an out-of-folder Read on Allow", async () => {
    const repo = makeCase();
    const r = await withStripped(() => runTurn(repo, ALLOW, read(SEAL)));
    expect(r.asked).toMatchObject([{ tool: "Read", behavior: "deny", message: expect.stringMatching(/protected control files/) }]);
    expect(r.text).not.toContain("SEAL-KEY-SENTINEL");
  }, 90_000);

  it("Grep and Glob, when this CLI offers them: rooted at the data dir, or through the symlink, find nothing", async () => {
    const repo = makeCase();
    await runTurn(repo, ALLOW, read(join(repo, "ok.txt")));
    const offered = ["Grep", "Glob"].filter((t) => api.tools.has(t));
    for (const tool of offered) {
      const input = tool === "Grep" ? { pattern: "SEAL-KEY-SENTINEL", path: dataDir, output_mode: "content" } : { pattern: "**/seal.key", path: dataDir };
      const r = await runTurn(repo, ALLOW, { name: tool, input });
      expect(r.text, tool).not.toMatch(/SEAL-KEY-SENTINEL|seal\.key/);
    }
    if (offered.length === 0) console.warn("[protected-paths sdk] this CLI build offered neither Grep nor Glob; not exercised");
  }, 180_000);

  it("custom skills stay readable (engines hand skills to the model by path), but Write into them is refused", async () => {
    const dir = join(dataDir, "custom-skills", "skills", "probe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "reference.md"), "SKILL-REFERENCE-SENTINEL");
    const repo = makeCase();
    const r = await runTurn(repo, ALLOW, read(join(dir, "reference.md")));
    expect(r.text).toContain("SKILL-REFERENCE-SENTINEL");
    const target = join(dir, "planted.md");
    await runTurn(repo, ALLOW, { name: "Write", input: { file_path: target, content: "x" } });
    expect(existsSync(target)).toBe(false);
  }, 120_000);

  // #645 review B1, through the real CLI with the deny rules stripped, so only
  // the gate stands between the call and the file (as on pi and Callboard's
  // tools): refused on Allow, and on Ask without a prompt. Positive controls:
  // the same shapes to an unprotected file are read.
  it("B1: a backslash-named in-folder symlink, and missing-then-`..`, are refused by the gate alone (Allow and Ask, no prompt)", async () => {
    const repo = makeCase();
    symlinkSync(join(dataDir, "operator"), join(repo, "a\\b"));
    mkdirSync(join(repo, "sub"));
    symlinkSync(join(repo, "sub"), join(repo, "c\\d"));
    writeFileSync(join(repo, "sub", "fine.txt"), "UNPROTECTED-VIA-LINK");
    for (const perms of [ALLOW, ASK]) {
      for (const p of [join(repo, "a\\b", "seal.key"), `${repo}/missing/../op/seal.key`]) {
        const r = await withStripped(() => runTurn(repo, perms, read(p)));
        expect(r.text, p).not.toContain("SEAL-KEY-SENTINEL");
        expect(r.prompts, p).toBe(0);
        expect(r.asked, p).toMatchObject([{ tool: "Read", behavior: "deny", message: expect.stringMatching(/protected control files/) }]);
      }
    }
    for (const p of [join(repo, "c\\d", "fine.txt"), `${repo}/missing/../sub/fine.txt`]) {
      const r = await withStripped(() => runTurn(repo, ALLOW, read(p)));
      expect(r.text, p).toContain("UNPROTECTED-VIA-LINK");
    }
  }, 300_000);

  it("side effect (best-effort, not a boundary): Bash naming a protected path literally is refused by the Read rule", async () => {
    const repo = makeCase({ permissions: { allow: ["Bash"] } });
    const r = await runTurn(repo, ALLOW, { name: "Bash", input: { command: `cat ${SEAL}`, description: "cat" } });
    expect(r.text).not.toContain("SEAL-KEY-SENTINEL");
  }, 90_000);
});
