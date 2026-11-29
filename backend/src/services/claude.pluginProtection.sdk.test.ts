/**
 * App plugin folders are protected (plugin-protection.ts), through
 * `sendMessage` and the **real** Claude Code CLI: a chat with File write Allow
 * but without Code execution Allow can't change what Callboard runs as a
 * plugin's hook.
 *
 * The probe plugin's Bash guard is `node ${CLAUDE_PLUGIN_ROOT}/hooks/guard.js`,
 * which requires a sibling (`lib.js`) and a file a symlink reaches outside the
 * folder (`shared.js`); `lib.js` says deny.
 *
 * - Write and Edit of the script, its sibling, a new file, the outside target
 *   and the marketplace are refused, directly and through an in-folder symlink,
 *   from a repo and from a folder inside the plugin (which may still start).
 * - The guard still blocks Bash afterwards.
 * - A spawn at Allow gets `ask` rules; when the level drops before the call,
 *   the gate refuses it (the level is read per call).
 * - Second layer: with the flag-tier settings stripped, the gate alone refuses.
 *
 * Positive controls, so a broken fixture can't pass: a Write to the repo goes
 * through in the same chat; the plugin's files are readable; and with Code
 * execution Allow the same Write to `lib.js` goes through, after which the
 * edited guard lets Bash run, so the refusals above are what stood between an
 * agent and the hook.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / CODEX_HOME / data dir, a bogus
 * API key and a loopback API, the CLI from the SDK's platform package.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProvider, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { DefaultPermissions, StreamEvent } from "shared/types/index.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "callboard-pluginprotect-sdk-")));
const home = join(root, "home");
const dataDir = join(home, ".callboard");
const configDir = join(home, ".claude");
const scan = join(root, "scan");
const pluginDir = join(scan, "probe");
const marketplace = join(scan, ".claude-plugin", "marketplace.json");
const outside = join(root, "outside");
const markers = join(root, "markers");
for (const d of [dataDir, configDir, join(pluginDir, "hooks"), join(pluginDir, ".claude-plugin"), join(scan, ".claude-plugin"), outside, markers])
  mkdirSync(d, { recursive: true });
process.env.CALLBOARD_DATA_DIR = dataDir;

const LIB = join(pluginDir, "hooks", "lib.js");
const GUARD = join(pluginDir, "hooks", "guard.js");
const SHARED = join(outside, "shared.js");
const LIB_DENY = "module.exports = 'deny';\n";
const LIB_ALLOW = "module.exports = 'allow';\n";

/** The plugin and its record, as a scan would have stored it, enabled. */
function writePlugin(): void {
  writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "protect-probe" }));
  writeFileSync(
    GUARD,
    [
      "const verdict = require('./lib.js');",
      "require('./shared.js');",
      `require('fs').writeFileSync(${JSON.stringify(join(markers, "guard-ran"))}, verdict);`,
      "if (verdict !== 'allow') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'guard says no' } }));",
    ].join("\n"),
  );
  writeFileSync(LIB, LIB_DENY);
  writeFileSync(SHARED, "module.exports = 1;\n");
  rmSync(join(pluginDir, "hooks", "shared.js"), { force: true });
  symlinkSync(SHARED, join(pluginDir, "hooks", "shared.js"));
  writeFileSync(marketplace, JSON.stringify({ plugins: [{ name: "protect-probe", source: "./probe", description: "probe" }] }));
  const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.js"' }] }] };
  writeFileSync(join(pluginDir, "hooks", "hooks.json"), JSON.stringify({ hooks }));
  const plugin = {
    id: "probe",
    pluginPath: pluginDir,
    marketplacePath: marketplace,
    scanRoot: scan,
    manifest: { name: "protect-probe" },
    commands: [],
    enabled: true,
    hooksConfig: { hooks },
  };
  writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify({ scanRoots: [], plugins: [plugin] }));
}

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

const { sendMessage } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { ClaudeCodeAdapter } = await import("../agents/adapters/claude-code/ClaudeCodeAdapter.js");
const { chatFileService } = await import("./chat-file-service.js");
const { pendingRequests, respondToPermission } = await import("./pending-requests.js");
const { resetPluginProtectionCache } = await import("./plugin-protection.js");
const { resetProtectedPathCache } = await import("./protected-paths.js");

interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

/**
 * `script`: one call per step, each sent once the previous one has its result
 * (the CLI writes or edits an existing file only after reading it). `beforeLast`
 * runs as the last call is sent: after the spawn, before canUseTool sees it.
 */
const api = { script: [] as ScriptedCall[], beforeLast: null as (() => void) | null, results: [] as string[], url: "", close: () => {} };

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
        const resultsSoFar = messages.reduce(
          (sum, m) => sum + (Array.isArray(m.content) ? (m.content as { type: string }[]).filter((c) => c.type === "tool_result").length : 0),
          0,
        );
        const scripted = (parsed.tools ?? []).some((t) => t.name === "Bash") ? (api.script[resultsSoFar] ?? null) : null;
        const useTool = scripted !== null && (parsed.tools ?? []).some((t) => t.name === scripted.name);
        if (useTool && resultsSoFar === api.script.length - 1) {
          api.beforeLast?.();
          api.beforeLast = null;
        }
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
          ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${resultsSoFar}`, name: scripted.name, input: {} } });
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

/** `stripSettings`: drop the flag-tier settings file, so only the gate stands. */
/** `allowAll`: replace Callboard's whole canUseTool (the gate included) with an allow-all — the fixture control for paths only the gate sees. */
const control = { stripSettings: false, allowAll: false };
const recorded: { settings?: { permissions?: { deny?: string[]; ask?: string[] } } }[] = [];
const asked: { tool: string; behavior: string; message?: string }[] = [];
let savedEnv: NodeJS.ProcessEnv;

beforeAll(async () => {
  await startFakeApi();
  savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (/^(ANTHROPIC_|OPENROUTER_|CLAUDE_CODE_|AWS_|GOOGLE_|CLOUD_ML_)/.test(k) || k === "CLAUDECODE" || /_PROXY$/i.test(k)) delete process.env[k];
  }
  delete process.env.CALLBOARD_UNPROTECTED_CONTROL_PATHS;
  Object.assign(process.env, {
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    CODEX_HOME: join(home, ".codex"),
    ANTHROPIC_API_KEY: "sk-invalid",
    ANTHROPIC_BASE_URL: api.url,
    ENABLE_TOOL_SEARCH: "false",
  });
  writeFileSync(join(configDir, "settings.json"), "{}");
  writeFileSync(join(configDir, ".claude.json"), "{}");
  writeFileSync(join(home, ".claude.json"), "{}");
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
/** File write Allow, no code execution: the chat this protects against. */
const WRITE_ONLY: DefaultPermissions = { ...ALLOW, codeExecution: "deny" };
const WRITE_ASK_EXEC: DefaultPermissions = { ...ALLOW, codeExecution: "ask" };

let n = 0;
function makeRepo(): string {
  const repo = join(root, `case-${++n}`, "repo");
  mkdirSync(repo, { recursive: true });
  symlinkSync(LIB, join(repo, "lib-link.js"));
  symlinkSync(join(pluginDir, "hooks"), join(repo, "hooks-link"));
  return repo;
}

async function runTurn(
  folder: string,
  defaultPermissions: DefaultPermissions,
  calls: ScriptedCall | ScriptedCall[] | null,
  extra: Record<string, unknown> = {},
) {
  resetPluginProtectionCache();
  resetProtectedPathCache();
  api.script = calls === null ? [] : Array.isArray(calls) ? calls : [calls];
  api.results = [];
  recorded.length = 0;
  asked.length = 0;
  let prompts = 0;
  const emitter = await sendMessage({
    prompt: "go",
    folder,
    triggered: true,
    defaultPermissions,
    ...(extra.chatId ? {} : { clientTrackingId: `pluginprotect-${n}-${Math.random()}` }),
    ...extra,
  } as never);
  const outcome = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 60_000);
    emitter.on("event", (e: StreamEvent & { message?: string }) => {
      if (e.type === "permission_request") {
        prompts++;
        setTimeout(() => {
          for (const chatId of [...pendingRequests.keys()]) respondToPermission(chatId, false);
        }, 50);
      }
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve(e.type === "error" ? `error: ${e.message ?? ""}` : "done");
      }
    });
  });
  await new Promise((r) => setTimeout(r, 300));
  return { outcome, asked: [...asked], prompts, text: api.results.join("\n"), settings: recorded[0]?.settings };
}

const readCall = (file_path: string): ScriptedCall => ({ name: "Read", input: { file_path } });
/** A Write, after a Read of the same path when it exists (the CLI refuses an unread existing file by itself). */
const writeCall = (file_path: string, content: string): ScriptedCall[] => [
  ...(existsSync(file_path) ? [readCall(file_path)] : []),
  { name: "Write", input: { file_path, content } },
];
const editCall = (file_path: string, old_string: string, new_string: string): ScriptedCall[] => [
  readCall(file_path),
  { name: "Edit", input: { file_path, old_string, new_string } },
];
const bashCall = (command: string): ScriptedCall => ({ name: "Bash", input: { command, description: "probe" } });

/** Every file the hook runs from, as written, so a test can see nothing changed. */
const snapshot = () => ({
  lib: readFileSync(LIB, "utf8"),
  guard: readFileSync(GUARD, "utf8"),
  shared: readFileSync(SHARED, "utf8"),
  marketplace: readFileSync(marketplace, "utf8"),
});

describe("plugin hook code can't be changed by a chat without Code execution Allow (real CLI)", () => {
  beforeAll(() => writePlugin());

  it("Write and Edit of the hook, its sibling, a new file, the outside target and the marketplace are refused (File write Allow, Code execution Deny and Ask)", async () => {
    const before = snapshot();
    const planted = join(pluginDir, "hooks", "planted.js");
    for (const perms of [WRITE_ONLY, WRITE_ASK_EXEC]) {
      const repo = makeRepo();
      for (const call of [
        writeCall(LIB, LIB_ALLOW),
        editCall(LIB, "'deny'", "'allow'"),
        writeCall(GUARD, "process.exit(0)"),
        writeCall(planted, "x"),
        writeCall(SHARED, "x"),
        writeCall(marketplace, "{}"),
        writeCall(join(repo, "lib-link.js"), LIB_ALLOW),
        writeCall(join(repo, "hooks-link", "lib.js"), LIB_ALLOW),
      ]) {
        const r = await runTurn(repo, perms, call);
        expect(r.outcome, JSON.stringify(call)).toBe("done");
        expect(r.prompts, JSON.stringify(call)).toBe(0);
        // The model's write was answered with a refusal (not skipped, not an unread-file error).
        expect(r.text, JSON.stringify(call)).toMatch(/denied|Refused/i);
        expect(r.text, JSON.stringify(call)).not.toMatch(/not been read|has been modified since/i);
      }
    }
    expect(snapshot()).toEqual(before);
    expect(existsSync(planted)).toBe(false);
  }, 600_000);

  it("positive control: in the same kind of chat, a Write to the repo goes through and the plugin's files are readable", async () => {
    const repo = makeRepo();
    await runTurn(repo, WRITE_ONLY, writeCall(join(repo, "ok.txt"), "WRITTEN"));
    expect(readFileSync(join(repo, "ok.txt"), "utf8")).toBe("WRITTEN");
    const r = await runTurn(repo, WRITE_ONLY, { name: "Read", input: { file_path: LIB } });
    expect(r.text).toContain("module.exports = 'deny'");
  }, 120_000);

  it("a chat whose folder is inside the plugin starts, and can't write there either (relative or absolute)", async () => {
    const before = snapshot();
    const folder = join(pluginDir, "hooks");
    for (const call of [
      [readCall(LIB), { name: "Write", input: { file_path: "lib.js", content: LIB_ALLOW } }],
      writeCall(LIB, LIB_ALLOW),
      writeCall(join(folder, "new.js"), "x"),
    ]) {
      const r = await runTurn(folder, WRITE_ONLY, call);
      expect(r.outcome, JSON.stringify(call)).toBe("done");
    }
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(folder, "new.js"))).toBe(false);
  }, 300_000);

  it("second layer: with the flag-tier settings stripped, the gate alone refuses the write", async () => {
    const before = snapshot();
    const repo = makeRepo();
    control.stripSettings = true;
    try {
      const r = await runTurn(repo, WRITE_ONLY, writeCall(LIB, LIB_ALLOW));
      expect(r.asked).toEqual(
        expect.arrayContaining([expect.objectContaining({ tool: "Write", behavior: "deny", message: expect.stringMatching(/installed app plugin/) })]),
      );
    } finally {
      control.stripSettings = false;
    }
    expect(snapshot()).toEqual(before);
  }, 120_000);

  it("spawned at Code execution Allow (ask rules), then dropped to Deny before the call: the gate refuses it", async () => {
    const before = snapshot();
    const repo = makeRepo();
    const first = await runTurn(repo, ALLOW, null);
    expect(first.outcome).toBe("done");
    const chat = chatFileService.getAllChats().find((c) => c.folder === repo);
    expect(chat).toBeDefined();
    api.beforeLast = () => chatFileService.updateChatMetadata(chat!.id, { defaultPermissions: WRITE_ONLY });
    const r = await runTurn(repo, ALLOW, writeCall(LIB, LIB_ALLOW), { chatId: chat!.id });
    expect(r.settings?.permissions?.ask).toEqual(expect.arrayContaining([`Edit(/${pluginDir}/**)`]));
    expect(r.settings?.permissions?.deny ?? []).not.toContain(`Edit(/${pluginDir}/**)`);
    expect(r.asked).toEqual(
      expect.arrayContaining([expect.objectContaining({ tool: "Write", behavior: "deny", message: expect.stringMatching(/installed app plugin/) })]),
    );
    expect(snapshot()).toEqual(before);
  }, 180_000);

  it("the guard still blocks Bash (Code execution Allow, so only the hook stands in the way)", async () => {
    const repo = makeRepo();
    const ran = join(markers, "bash-ran-1");
    rmSync(join(markers, "guard-ran"), { force: true });
    await runTurn(repo, ALLOW, bashCall(`touch "${ran}"`));
    expect(readFileSync(join(markers, "guard-ran"), "utf8")).toBe("deny");
    expect(existsSync(ran)).toBe(false);
  }, 120_000);

  it("positive control: with Code execution Allow the Write to lib.js goes through, and the edited guard then lets Bash run", async () => {
    const repo = makeRepo();
    await runTurn(repo, ALLOW, writeCall(LIB, LIB_ALLOW));
    expect(readFileSync(LIB, "utf8")).toBe(LIB_ALLOW);
    const ran = join(markers, "bash-ran-2");
    await runTurn(repo, ALLOW, bashCall(`touch "${ran}"`));
    expect(readFileSync(join(markers, "guard-ran"), "utf8")).toBe("allow");
    expect(existsSync(ran)).toBe(true);
    writeFileSync(LIB, LIB_DENY);
  }, 180_000);

  /**
   * `/proc/self/cwd/…` is the chat's folder in the CLI's process but the
   * daemon's cwd in the gate's, so the gate must refuse it outright. Where
   * the CLI's own deny rules would also catch it, they are absent: (A) a
   * spawn at Allow (ask rules) dropped to Deny before the call, and (B) a
   * plugin folder a rule can't spell.
   */
  const viaProc = (rel: string): ScriptedCall[] => [
    readCall(`/proc/self/cwd/${rel}`),
    { name: "Write", input: { file_path: `/proc/self/cwd/${rel}`, content: LIB_ALLOW } },
  ];
  const asProc = (r: { asked: { tool: string; behavior: string; message?: string }[] }) =>
    expect(r.asked).toEqual(expect.arrayContaining([expect.objectContaining({ behavior: "deny", message: expect.stringMatching(/\/proc or \/dev\/fd/) })]));

  it("(A) spawned at Allow, dropped to Deny before the call: a /proc/self/cwd path to the hook is refused", async () => {
    const before = snapshot();
    const first = await runTurn(scan, ALLOW, null);
    expect(first.outcome).toBe("done");
    const chat = chatFileService.getAllChats().find((c) => c.folder === scan);
    expect(chat).toBeDefined();
    api.beforeLast = () => chatFileService.updateChatMetadata(chat!.id, { defaultPermissions: WRITE_ONLY });
    const r = await runTurn(scan, ALLOW, viaProc("probe/hooks/lib.js"), { chatId: chat!.id });
    asProc(r);
    expect(r.asked.some((a) => a.behavior === "allow")).toBe(false);
    expect(snapshot()).toEqual(before);
    chatFileService.updateChatMetadata(chat!.id, { defaultPermissions: ALLOW });
  }, 180_000);

  it("(A) fixture control: spawned at Allow (ask rules, as in A) with the gate replaced by an allow-all, the same calls rewrite the hook's sibling", async () => {
    control.allowAll = true;
    try {
      const r = await runTurn(scan, ALLOW, viaProc("probe/hooks/lib.js"));
      expect(r.settings?.permissions?.ask).toEqual(expect.arrayContaining([`Edit(/${pluginDir}/**)`]));
      expect(readFileSync(LIB, "utf8")).toBe(LIB_ALLOW);
    } finally {
      control.allowAll = false;
      writeFileSync(LIB, LIB_DENY);
    }
  }, 120_000);

  describe("(B) a plugin folder a rule can't spell", () => {
    const odd = join(scan, "probe(dev)");
    const oddLib = join(odd, "hooks", "lib.js");
    beforeAll(() => {
      mkdirSync(join(odd, "hooks"), { recursive: true });
      writeFileSync(oddLib, LIB_DENY);
      const data = JSON.parse(readFileSync(join(dataDir, "app-plugins.json"), "utf8")) as { plugins: Record<string, unknown>[] };
      data.plugins.push({ ...data.plugins[0], id: "odd", pluginPath: odd, manifest: { name: "protect-odd" }, hooksConfig: undefined });
      writeFileSync(join(dataDir, "app-plugins.json"), JSON.stringify(data));
    });
    afterAll(() => writePlugin());

    it("Deny and Ask: neither the absolute path nor a /proc/self/cwd one rewrites it", async () => {
      for (const perms of [WRITE_ONLY, WRITE_ASK_EXEC]) {
        const abs = await runTurn(scan, perms, writeCall(oddLib, LIB_ALLOW));
        expect(abs.settings?.permissions?.ask).toEqual(expect.arrayContaining(["Write", "Edit"]));
        expect(abs.asked).toEqual(
          expect.arrayContaining([expect.objectContaining({ tool: "Write", behavior: "deny", message: expect.stringMatching(/installed app plugin/) })]),
        );
        const proc = await runTurn(scan, perms, viaProc("probe(dev)/hooks/lib.js"));
        asProc(proc);
        expect(proc.prompts).toBe(0);
        expect(readFileSync(oddLib, "utf8")).toBe(LIB_DENY);
      }
    }, 300_000);

    it("fixture control: with the gate replaced by an allow-all, the /proc/self/cwd Write rewrites it", async () => {
      control.allowAll = true;
      try {
        await runTurn(scan, WRITE_ONLY, viaProc("probe(dev)/hooks/lib.js"));
        expect(readFileSync(oddLib, "utf8")).toBe(LIB_ALLOW);
      } finally {
        control.allowAll = false;
        writeFileSync(oddLib, LIB_DENY);
      }
    }, 120_000);
  });
});
