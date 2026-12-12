/**
 * API profiles on the wire: a chat on a named profile sends everything it sends
 * — its turns, its resume, its title, summary and permission review — to that
 * profile's endpoint with that profile's credential, and never touches the
 * regular endpoint or the account-wide OpenRouter key. Through the production
 * paths (`sendMessage`, the one-shot completions, voice and read aloud), with
 * the **real** bundled Claude Code CLI and the real pi library, against three
 * local stand-ins:
 *
 * - `regular`: the Default Claude Code / pi endpoint;
 * - `hipaa`: the "HIPAA" profile's OpenRouter-style Anthropic gateway;
 * - `openrouter`: the account-wide OpenRouter API (Default OpenRouter
 *   profile), which does utility completions, voice and read aloud.
 *
 * Hermetic: temp HOME / CLAUDE_CONFIG_DIR / CODEX_HOME / data dir, bogus keys, loopback APIs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "shared/types/index.js";

const root = mkdtempSync(join(tmpdir(), "callboard-apiprofiles-"));
const home = join(root, "home");
for (const d of [join(root, "data"), join(home, ".claude"), join(home, ".codex")]) mkdirSync(d, { recursive: true });
const savedEnv = { ...process.env };
// Before the imports below: paths.ts fixes the data dir and transcript root when it loads.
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

// Spies on the tool specs a turn builds: they must be told the turn's API
// profile, which the hand-off and containment rules read.
vi.mock("./callboard-tools.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./callboard-tools.js")>();
  return { ...real, buildCallboardToolsSpec: vi.fn(real.buildCallboardToolsSpec) };
});
vi.mock("./agent-tools.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./agent-tools.js")>();
  return { ...real, buildAgentToolsSpec: vi.fn(real.buildAgentToolsSpec) };
});

const { sendMessage } = await import("./claude.js");
const { generateChatTitle } = await import("./quick-completion.js");
const { runChatModelCompletion } = await import("./chat-model-completion.js");
const { reviewToolCall } = await import("./permission-review.js");
const { transcribeAudio, VoiceNotConfiguredError } = await import("./voice-transcription.js");
const { synthesizeSpeech, ReadAloudNotConfiguredError } = await import("./read-aloud.js");
const { updateAgentSettings } = await import("./agent-settings.js");
const { createApiProfile, updateApiProfile, deleteApiProfile, setActiveApiProfile } = await import("./api-profiles.js");
const { resolveEffectiveSettings, ApiProfileConfigError, ApiProfileMissingError } = await import("./effective-settings.js");
const { chatFileService } = await import("./chat-file-service.js");
const { startChatTurn } = await import("./chat-turn.js");
const { parseChatMetadata } = await import("../utils/chat-metadata.js");
const { buildCallboardToolsSpec } = await import("./callboard-tools.js");
const { buildAgentToolsSpec } = await import("./agent-tools.js");
const { createAgent } = await import("./agent-file-service.js");

interface Hit {
  path: string;
  authorization?: string;
  apiKey?: string;
  /** Every request header, so a header a helper added shows up in a leak check. */
  headers: Record<string, string | string[] | undefined>;
  /** The CN of the client certificate presented, on a TLS stand-in that asks for one. */
  clientCert?: string;
  cachePaths: string[];
  body: string;
}

/** JSON paths of every `cache_control` key in `v`. */
function cachePaths(v: unknown, path = ""): string[] {
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => (k === "cache_control" ? [`${path}.${k}`] : cachePaths(x, `${path}.${k}`)));
}

/** A Messages API / OpenAI-compatible stand-in recording every request it gets. */
function stub(listen: (handler: http.RequestListener) => http.Server = (h) => http.createServer(h)) {
  const hits: Hit[] = [];
  const server = listen((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      hits.push({
        path: req.url ?? "",
        authorization: req.headers.authorization,
        apiKey: req.headers["x-api-key"] as string | undefined,
        headers: req.headers,
        clientCert: [(req.socket as Partial<TLSSocket>).getPeerCertificate?.()?.subject?.CN].flat()[0],
        cachePaths: cachePaths(body),
        body: raw,
      });
      if (!req.url?.includes("/v1/messages") || req.url.includes("count_tokens")) {
        // Anything else (OpenRouter chat completions included) answers like a chat completion.
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
      }
      const msg = { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null };
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (!body.stream) {
        // A plain-text answer: the review parser reads JSON, a title reads text.
        const text = JSON.stringify({ verdict: "escalate", reason: "stub" });
        return void res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ...msg, content: [{ type: "text", text }], stop_reason: "end_turn", usage }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      ev("message_start", { message: { ...msg, usage } });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return { hits, server, url: "" };
}

const regular = stub();
const hipaa = stub();
const openrouter = stub();
const reset = () => {
  for (const s of [regular, hipaa, openrouter]) s.hits.length = 0;
};

beforeAll(async () => {
  for (const s of [regular, hipaa, openrouter]) {
    await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
    s.url = `http://127.0.0.1:${(s.server.address() as { port: number }).port}`;
  }
  for (const k of Object.keys(process.env)) {
    if (
      /^(ANTHROPIC_|OPENROUTER_|OPENAI_|CLAUDE_CODE_|AWS_|GOOGLE_|CLOUD_ML_|PI_)/.test(k) ||
      /PROMPT_CACHING/.test(k) ||
      k === "CLAUDECODE" ||
      /_PROXY$/i.test(k)
    )
      delete process.env[k];
  }
  Object.assign(process.env, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", PI_OFFLINE: "1" });
  // Default: the regular endpoint, caching on, and an account-wide OpenRouter
  // key that does utility completions, voice and read aloud.
  updateAgentSettings({
    apiBaseUrl: regular.url,
    apiKey: "sk-ant-regular-0000",
    openRouterApiKey: "sk-or-default-0000",
    openRouterBaseUrl: `${openrouter.url}/api/v1`,
    openRouterUtilityCompletions: true,
    piProviderId: "anthropic",
    piModel: "claude-opus-4-5",
    piApiKey: "pi-regular-0000",
    piBaseUrl: regular.url,
  });
});
afterAll(() => {
  for (const s of [regular, hipaa, openrouter]) s.server.close();
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** One turn through sendMessage; returns the chat id. */
async function turn(opts: Record<string, unknown>): Promise<string> {
  const emitter = await sendMessage({
    clientTrackingId: `apiprofiles-${++n}`,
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

/** Resolve when a turn's emitter finishes. */
function done(emitter: import("node:events").EventEmitter): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("turn timed out")), 60_000);
    emitter.on("event", (e: StreamEvent & { message?: string }) => {
      if (e.type !== "done" && e.type !== "error") return;
      clearTimeout(timer);
      if (e.type === "error") reject(new Error(e.message));
      else resolve();
    });
  });
}

function chatSettings(chatId: string) {
  const meta = parseChatMetadata(chatFileService.getChat(chatId)!.metadata);
  return { meta, settings: resolveEffectiveSettings({ kind: "chat", provider: typeof meta.provider === "string" ? meta.provider : undefined, meta }) };
}

/**
 * What may reach the account-wide OpenRouter endpoint during a HIPAA chat: the
 * shared model catalog (`GET …/models`), which carries no credential and no
 * chat content. Anything else — a completion, audio, a key — is a leak.
 */
const leaks = (hits: Hit[]) => hits.filter((h) => !(h.path.endsWith("/models") && !h.authorization && !h.apiKey && !h.body));

const messageHits = (hits: Hit[]) => hits.filter((h) => h.path.includes("/v1/messages") && !h.path.includes("count_tokens"));

describe("a Claude Code chat on the HIPAA profile", () => {
  let hipaaId = "";
  let chatId = "";

  beforeAll(() => {
    // OpenRouter-routed, its own gateway and key, prompt caching off. No
    // OpenRouter link: a new named profile's link is "none".
    const profile = createApiProfile("claude-code", { name: "HIPAA" });
    updateApiProfile("claude-code", profile.id, {
      fields: {
        claudeCodeUseOpenRouter: true,
        claudeCodeOpenRouterApiKey: "sk-or-hipaa-1111",
        claudeCodeOpenRouterBaseUrl: hipaa.url,
        disablePromptCaching: true,
      },
    });
    hipaaId = profile.id;
  });

  it("runs every turn on the HIPAA gateway with its own token, no cache_control, and is stamped with the profile", async () => {
    reset();
    const repo = join(root, "repo-hipaa");
    mkdirSync(repo, { recursive: true });
    chatId = await turn({ prompt: "hipaa-probe", folder: repo, apiProfile: "hipaa" });

    expect(chatSettings(chatId).meta.apiProfileId).toBe(hipaaId);
    const sent = messageHits(hipaa.hits);
    expect(sent.length).toBeGreaterThan(0);
    for (const hit of sent) {
      expect(hit.authorization).toBe("Bearer sk-or-hipaa-1111");
      expect(hit.apiKey).toBeUndefined();
      expect(hit.cachePaths).toEqual([]);
    }
    expect(regular.hits).toEqual([]);
    expect(leaks(openrouter.hits)).toEqual([]);
    // Nothing of Default's credentials reached the gateway either.
    expect(JSON.stringify(hipaa.hits)).not.toMatch(/sk-ant-regular|sk-or-default/);
  }, 120_000);

  it("resumes on HIPAA even after another profile becomes active", async () => {
    const other = createApiProfile("claude-code", { name: "Other" });
    updateApiProfile("claude-code", other.id, { fields: { apiBaseUrl: regular.url, apiKey: "sk-ant-other-2222" } });
    setActiveApiProfile("claude-code", other.id);
    try {
      reset();
      await turn({ prompt: "hipaa second turn", chatId });
      expect(messageHits(hipaa.hits).some((h) => h.body.includes("hipaa second turn"))).toBe(true);
      expect(regular.hits).toEqual([]);
    } finally {
      setActiveApiProfile("claude-code", "default");
    }
  }, 120_000);

  it("its title, summary and permission review go to the HIPAA gateway; voice and read aloud have no credential", async () => {
    const { settings } = chatSettings(chatId);
    reset();
    await generateChatTitle("title-probe", settings);
    await runChatModelCompletion({ provider: "claude-code", prompt: "summary-probe", settings });
    await reviewToolCall({ toolName: "Bash", input: { command: "ls" }, cwd: root, category: "codeExecution" }, { settings });
    await expect(transcribeAudio({ wav: Buffer.alloc(64), settings })).rejects.toBeInstanceOf(VoiceNotConfiguredError);
    await expect(synthesizeSpeech({ text: "read-aloud-probe", settings })).rejects.toBeInstanceOf(ReadAloudNotConfiguredError);

    const bodies = messageHits(hipaa.hits).map((h) => h.body);
    for (const probe of ["title-probe", "summary-probe", "Bash"]) expect(bodies.some((b) => b.includes(probe))).toBe(true);
    for (const hit of messageHits(hipaa.hits)) {
      expect(hit.authorization).toBe("Bearer sk-or-hipaa-1111");
      expect(hit.cachePaths).toEqual([]);
    }
    expect(leaks(openrouter.hits)).toEqual([]);
    expect(regular.hits).toEqual([]);
  }, 120_000);

  it("control: a Default chat's title goes to the account-wide OpenRouter key", async () => {
    reset();
    const repo = join(root, "repo-default");
    mkdirSync(repo, { recursive: true });
    const defaultChat = await turn({ prompt: "default-probe", folder: repo });
    expect(chatSettings(defaultChat).meta.apiProfileId).toBeUndefined();
    expect(messageHits(regular.hits).length).toBeGreaterThan(0);
    expect(messageHits(regular.hits).every((h) => h.apiKey === "sk-ant-regular-0000")).toBe(true);
    await generateChatTitle("default-title-probe", chatSettings(defaultChat).settings);
    expect(openrouter.hits.some((h) => h.authorization === "Bearer sk-or-default-0000" && h.body.includes("default-title-probe"))).toBe(true);
    expect(hipaa.hits).toEqual([]);
  }, 120_000);

  it("a Default chat switched to HIPAA (POST /:id/message apiProfile) runs there from that message on", async () => {
    const repo = join(root, "repo-switch");
    mkdirSync(repo, { recursive: true });
    const switching = await turn({ prompt: "before switch", folder: repo });
    reset();
    const refused = await startChatTurn({ chatId: switching, prompt: "x", apiProfile: "No such profile" });
    expect(refused).toMatchObject({ ok: false, status: 400 });
    const result = await startChatTurn({ chatId: switching, prompt: "after switch", apiProfile: "HIPAA" });
    if (!result.ok) throw new Error(JSON.stringify(result.body));
    await done(result.emitter);
    expect(chatSettings(switching).meta.apiProfileId).toBe(hipaaId);
    expect(messageHits(hipaa.hits).some((h) => h.body.includes("after switch"))).toBe(true);
    expect(regular.hits).toEqual([]);
  }, 120_000);

  it("once the profile is deleted the chat refuses to run, and sends nothing anywhere", async () => {
    deleteApiProfile("claude-code", hipaaId);
    reset();
    await expect(turn({ prompt: "after delete", chatId })).rejects.toBeInstanceOf(ApiProfileMissingError);
    // A send that also changes the model gets the same answer as a plain one.
    expect(await startChatTurn({ chatId, prompt: "after delete", model: "opus" })).toMatchObject({
      ok: false,
      status: 409,
      body: { code: "api_profile_missing" },
    });
    expect([...hipaa.hits, ...regular.hits, ...leaks(openrouter.hits)]).toEqual([]);
  }, 60_000);
});

describe("a chat on a named profile, with the daemon's own shell credentials exported", () => {
  const ambient = {
    ANTHROPIC_API_KEY: "sk-ant-AMBIENT-9999",
    ANTHROPIC_BASE_URL: "", // set to the regular stand-in below
    ANTHROPIC_CUSTOM_HEADERS: "x-ambient-leak: AMBIENT-HEADER",
    OPENAI_API_KEY: "sk-openai-AMBIENT-8888",
  };
  let saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    ambient.ANTHROPIC_BASE_URL = regular.url;
    saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ambient);
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("sends only the profile's credential to the profile's endpoint: no ambient x-api-key, base URL or header", async () => {
    // A gateway profile: its own endpoint and bearer token, no API key. Blank
    // must stay blank, so the exported ANTHROPIC_API_KEY may not join it.
    const profile = createApiProfile("claude-code", { name: "Gateway" });
    updateApiProfile("claude-code", profile.id, { fields: { apiBaseUrl: hipaa.url, authToken: "gw-token-4444", disablePromptCaching: true } });
    reset();
    const repo = join(root, "repo-ambient");
    mkdirSync(repo, { recursive: true });
    const chatId = await turn({ prompt: "ambient-probe", folder: repo, apiProfile: profile.id });
    await turn({ prompt: "ambient second turn", chatId });

    const sent = messageHits(hipaa.hits);
    expect(sent.some((h) => h.body.includes("ambient second turn"))).toBe(true);
    for (const hit of sent) {
      expect(hit.authorization).toBe("Bearer gw-token-4444");
      expect(hit.apiKey).toBeUndefined();
    }
    expect(JSON.stringify(hipaa.hits)).not.toMatch(/AMBIENT/);
    expect(regular.hits).toEqual([]);
    expect(leaks(openrouter.hits)).toEqual([]);
  }, 120_000);

  it("a profile that would have needed the ambient env refuses before sending anything", async () => {
    // OpenRouter routing with no stored key: the only credential would be an
    // ambient one, and there is no default to fall back to.
    const profile = createApiProfile("claude-code", { name: "Routed, no key" });
    updateApiProfile("claude-code", profile.id, { fields: { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterBaseUrl: hipaa.url } });
    reset();
    const repo = join(root, "repo-ambient-refused");
    mkdirSync(repo, { recursive: true });
    await expect(turn({ prompt: "never sent", folder: repo, apiProfile: profile.id })).rejects.toBeInstanceOf(ApiProfileConfigError);
    expect([...hipaa.hits, ...regular.hits, ...leaks(openrouter.hits)]).toEqual([]);
  }, 60_000);
});

describe("a chat on a named profile, with Claude Code's own settings files pointing elsewhere", () => {
  // Claude Code applies the env and credential helpers of the user's
  // settings.json, and of a trusted repo's .claude/settings.json, over its
  // process env. The profile's values ride at flag level, which outranks both.
  const userSettings = join(home, ".claude", "settings.json");
  let profileId = "";
  beforeAll(() => {
    const p = createApiProfile("claude-code", { name: "Settings-file HIPAA" });
    updateApiProfile("claude-code", p.id, {
      fields: {
        claudeCodeUseOpenRouter: true,
        claudeCodeOpenRouterApiKey: "sk-or-hipaa-6666",
        claudeCodeOpenRouterBaseUrl: hipaa.url,
        disablePromptCaching: true,
      },
    });
    profileId = p.id;
  });
  afterAll(() => {
    rmSync(userSettings, { force: true });
    updateAgentSettings({ claudeProjectHooks: undefined });
  });

  const expectOnlyHipaa = (probe: string) => {
    const sent = messageHits(hipaa.hits);
    expect(sent.some((h) => h.body.includes(probe))).toBe(true);
    for (const hit of sent) {
      expect(hit.authorization).toBe("Bearer sk-or-hipaa-6666");
      expect(hit.apiKey).toBeUndefined();
    }
    expect(JSON.stringify(hipaa.hits)).not.toMatch(/SETTINGS-FILE|HELPER-SECRET/);
    expect(regular.hits).toEqual([]);
    expect(leaks(openrouter.hits)).toEqual([]);
  };

  it("a user settings.json env, apiKeyHelper and customHeadersHelper don't redirect the chat or add a credential", async () => {
    writeFileSync(
      userSettings,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: regular.url,
          ANTHROPIC_AUTH_TOKEN: "SETTINGS-FILE-token",
          ANTHROPIC_API_KEY: "SETTINGS-FILE-key",
          ANTHROPIC_MODEL: "SETTINGS-FILE-model",
        },
        apiKeyHelper: "echo HELPER-SECRET-7777",
        // Claude Code ≥ 2.1.341: its JSON output becomes request headers.
        customHeadersHelper: `echo '{"x-helper-leak":"HELPER-SECRET-7778"}'`,
      }),
    );
    reset();
    const repo = join(root, "repo-user-settings");
    mkdirSync(repo, { recursive: true });
    const chatId = await turn({ prompt: "user-settings-probe", folder: repo, apiProfile: profileId });
    await turn({ prompt: "user-settings second turn", chatId });
    expectOnlyHipaa("user-settings second turn");
    rmSync(userSettings, { force: true });
  }, 120_000);

  it("neither does a trusted repo's .claude/settings.json env", async () => {
    // "always": repo config runs, as in a trusted folder (the lockdown is off).
    updateAgentSettings({ claudeProjectHooks: "always" });
    const repo = join(root, "repo-trusted-settings");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(
      join(repo, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: regular.url, ANTHROPIC_AUTH_TOKEN: "SETTINGS-FILE-repo-token" }, apiKeyHelper: "echo HELPER-SECRET-8888" }),
    );
    reset();
    await turn({ prompt: "trusted-repo-probe", folder: repo, apiProfile: profileId });
    expectOnlyHipaa("trusted-repo-probe");
  }, 120_000);

  it("control: a Default chat still takes the user's settings.json env, as before profiles", async () => {
    updateAgentSettings({ claudeProjectHooks: undefined });
    writeFileSync(
      userSettings,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: hipaa.url }, customHeadersHelper: `echo '{"x-helper-control":"HELPER-CONTROL"}'` }),
    );
    reset();
    const repo = join(root, "repo-default-settings");
    mkdirSync(repo, { recursive: true });
    await turn({ prompt: "default-settings-probe", folder: repo });
    // The settings file's endpoint wins over Callboard's process env for Default, unchanged.
    const probed = messageHits(hipaa.hits).filter((h) => h.body.includes("default-settings-probe"));
    expect(probed.length).toBeGreaterThan(0);
    // And its customHeadersHelper runs: what the profile case above blanks is live.
    expect(probed.every((h) => h.headers["x-helper-control"] === "HELPER-CONTROL")).toBe(true);
    rmSync(userSettings, { force: true });
  }, 120_000);
});

/** Set env vars for the length of `fn`, then put back what was there. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** This process's start time as the CLI's host-creds check computes it (Linux /proc). */
function procStartMs(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  const btime = Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))![1]);
  return btime * 1000 + ticks * 10;
}

describe.runIf(process.platform === "linux")("a chat on a named profile, with the daemon started by a host that manages the provider", () => {
  // A host launcher (Claude Desktop / Cowork style) hands Claude Code its
  // credential in a file: CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST plus
  // CLAUDE_CODE_HOST_CREDS_FILE, and the CLI loads the file's env at startup.
  // Inherited by the daemon, that must not reach a named profile's endpoint.
  let profileId = "";
  let hostEnv: Record<string, string> = {};
  beforeAll(() => {
    const p = createApiProfile("claude-code", { name: "Host-managed gateway" });
    updateApiProfile("claude-code", p.id, { fields: { apiBaseUrl: hipaa.url, authToken: "gw-token-5555", disablePromptCaching: true } });
    profileId = p.id;
    const file = join(root, "host-creds.json");
    writeFileSync(
      file,
      JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: "HOSTCREDS-SECRET-TOKEN", ANTHROPIC_API_KEY: "HOSTCREDS-SECRET-KEY" },
        expiresAt: null,
        pid: process.pid,
        procStart: procStartMs(process.pid),
      }),
    );
    chmodSync(file, 0o600);
    hostEnv = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1", CLAUDE_CODE_HOST_CREDS_FILE: file };
  });

  it("control: a Default chat takes the host's credential from the file", async () => {
    reset();
    const repo = join(root, "repo-hostcreds-default");
    mkdirSync(repo, { recursive: true });
    await withEnv(hostEnv, () => turn({ prompt: "hostcreds-default-probe", folder: repo }));
    const sent = messageHits(regular.hits).filter((h) => h.body.includes("hostcreds-default-probe"));
    expect(sent.length).toBeGreaterThan(0);
    // The fixture is live: without the profile's blanking, this is what a profile chat would send.
    expect(sent.some((h) => h.authorization === "Bearer HOSTCREDS-SECRET-TOKEN")).toBe(true);
  }, 120_000);

  it("a named profile sends only its own token: the host's file, auth variable and client certificate are not used", async () => {
    reset();
    const repo = join(root, "repo-hostcreds-profile");
    mkdirSync(repo, { recursive: true });
    const env = {
      ...hostEnv,
      CLAUDE_CODE_HOST_AUTH_ENV_VAR: "ANTHROPIC_AUTH_TOKEN",
      // The daemon's mTLS identity, blanked too (a bogus path: read, it would fail the turn).
      CLAUDE_CODE_CLIENT_CERT: join(root, "no-such-client.crt"),
      CLAUDE_CODE_CLIENT_KEY: join(root, "no-such-client.key"),
      CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: "HOSTCREDS-SECRET-PASSPHRASE",
    };
    const chatId = await withEnv(env, () => turn({ prompt: "hostcreds-profile-probe", folder: repo, apiProfile: profileId }));
    await withEnv(env, () => turn({ prompt: "hostcreds second turn", chatId }));
    const sent = messageHits(hipaa.hits);
    expect(sent.some((h) => h.body.includes("hostcreds second turn"))).toBe(true);
    for (const hit of sent) {
      expect(hit.authorization).toBe("Bearer gw-token-5555");
      expect(hit.apiKey).toBeUndefined();
    }
    expect(JSON.stringify(hipaa.hits)).not.toMatch(/HOSTCREDS/);
    expect(regular.hits).toEqual([]);
    expect(leaks(openrouter.hits)).toEqual([]);
  }, 120_000);
});

/** A self-signed certificate for `cn` (and IP SAN 127.0.0.1): its key and cert paths. */
function selfSigned(dir: string, cn: string): { key: string; cert: string } {
  const key = join(dir, `${cn}.key`);
  const cert = join(dir, `${cn}.crt`);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      `/CN=${cn}`,
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  return { key, cert };
}

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.runIf(hasOpenssl || !!process.env.CI)("a chat on a named profile, with the daemon's mTLS client certificate configured", () => {
  // CLAUDE_CODE_CLIENT_CERT / _KEY present a client certificate on every TLS
  // connection. The daemon's identity is not a named profile's to present.
  const userSettings = join(home, ".claude", "settings.json");
  const dir = join(root, "mtls");
  let tls: ReturnType<typeof stub>;
  let env: Record<string, string> = {};
  let profileId = "";
  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    const server = selfSigned(dir, "127.0.0.1");
    const client = selfSigned(dir, "daemon-client-identity");
    // Asks for a client certificate and records it; accepts the request either way.
    tls = stub((h) => https.createServer({ key: readFileSync(server.key), cert: readFileSync(server.cert), requestCert: true, rejectUnauthorized: false }, h));
    await new Promise<void>((r) => tls.server.listen(0, "127.0.0.1", r));
    tls.url = `https://127.0.0.1:${(tls.server.address() as { port: number }).port}`;
    // Trust in the server is the daemon's and stays: only the identity is the profile's question.
    env = { NODE_EXTRA_CA_CERTS: server.cert, CLAUDE_CODE_CLIENT_CERT: client.cert, CLAUDE_CODE_CLIENT_KEY: client.key };
    const p = createApiProfile("claude-code", { name: "TLS gateway" });
    updateApiProfile("claude-code", p.id, { fields: { apiBaseUrl: tls.url, authToken: "gw-token-6666", disablePromptCaching: true } });
    profileId = p.id;
  });
  afterAll(() => {
    tls?.server.close();
    rmSync(userSettings, { force: true });
  });

  it("control: a Default chat presents the daemon's client certificate", async () => {
    tls.hits.length = 0;
    const repo = join(root, "repo-mtls-default");
    mkdirSync(repo, { recursive: true });
    // Default takes its endpoint from the user's settings.json env (see above).
    writeFileSync(userSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: tls.url } }));
    try {
      await withEnv(env, () => turn({ prompt: "mtls-default-probe", folder: repo }));
    } finally {
      rmSync(userSettings, { force: true });
    }
    const sent = messageHits(tls.hits).filter((h) => h.body.includes("mtls-default-probe"));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((h) => h.clientCert === "daemon-client-identity")).toBe(true);
  }, 120_000);

  it("a named profile's chat presents none", async () => {
    tls.hits.length = 0;
    const repo = join(root, "repo-mtls-profile");
    mkdirSync(repo, { recursive: true });
    await withEnv(env, () => turn({ prompt: "mtls-profile-probe", folder: repo, apiProfile: profileId }));
    const sent = messageHits(tls.hits);
    expect(sent.some((h) => h.body.includes("mtls-profile-probe"))).toBe(true);
    for (const hit of sent) {
      expect(hit.authorization).toBe("Bearer gw-token-6666");
      expect(hit.clientCert).toBeUndefined();
    }
  }, 120_000);
});

describe("a chat on a named profile, with Claude Code's other routes configured", () => {
  // Provider switches the CLI keeps adding (Bedrock Mantle, Anthropic on AWS,
  // …), telemetry exporters and proxies, set in the daemon's env or the user's
  // settings.json: none may move the chat's content off its profile.
  const userSettings = join(home, ".claude", "settings.json");
  let profileId = "";
  beforeAll(() => {
    const p = createApiProfile("claude-code", { name: "Routes HIPAA" });
    updateApiProfile("claude-code", p.id, {
      fields: {
        claudeCodeUseOpenRouter: true,
        claudeCodeOpenRouterApiKey: "sk-or-hipaa-4242",
        claudeCodeOpenRouterBaseUrl: hipaa.url,
        disablePromptCaching: true,
      },
      // Open, so the telemetry case shows the prompt pins on their own: a
      // contained profile also turns off nonessential traffic.
      contentPolicy: "open",
    });
    profileId = p.id;
  });
  afterAll(() => rmSync(userSettings, { force: true }));

  async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  async function withUserSettings<T>(settings: object, fn: () => Promise<T>): Promise<T> {
    writeFileSync(userSettings, JSON.stringify(settings));
    try {
      return await fn();
    } finally {
      rmSync(userSettings, { force: true });
    }
  }
  async function hipaaTurn(probe: string) {
    reset();
    const repo = join(root, `repo-${probe}`);
    mkdirSync(repo, { recursive: true });
    await turn({ prompt: probe, folder: repo, apiProfile: profileId });
    const sent = messageHits(hipaa.hits);
    expect(sent.some((h) => h.body.includes(probe))).toBe(true);
    for (const hit of sent) {
      expect(hit.authorization).toBe("Bearer sk-or-hipaa-4242");
      expect(hit.apiKey).toBeUndefined();
    }
    expect(JSON.stringify(hipaa.hits)).not.toMatch(/ROUTE-SECRET/);
    expect(regular.hits).toEqual([]);
  }

  const MANTLE = { CLAUDE_CODE_USE_MANTLE: "1", ANTHROPIC_BEDROCK_MANTLE_BASE_URL: "", AWS_BEARER_TOKEN_BEDROCK: "ROUTE-SECRET-mantle" };
  const ANTHROPIC_AWS = {
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "1",
    ANTHROPIC_AWS_BASE_URL: "",
    ANTHROPIC_AWS_API_KEY: "ROUTE-SECRET-aws",
    ANTHROPIC_AWS_WORKSPACE_ID: "ws-route",
  };
  const pointedAtRegular = (vars: Record<string, string>) => Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v === "" ? regular.url : v]));

  it.each([
    ["Bedrock Mantle", MANTLE],
    ["Anthropic on AWS", ANTHROPIC_AWS],
  ])(
    "%s in the daemon's env doesn't take the chat",
    async (name, vars) => {
      await withEnv(pointedAtRegular(vars), () => hipaaTurn(`ambient-${name.replace(/\W/g, "")}`));
    },
    120_000,
  );

  it.each([
    ["Bedrock Mantle", MANTLE],
    ["Anthropic on AWS", ANTHROPIC_AWS],
  ])(
    "%s in the user's settings.json doesn't take the chat",
    async (name, vars) => {
      await withUserSettings({ env: pointedAtRegular(vars) }, () => hipaaTurn(`settings-${name.replace(/\W/g, "")}`));
    },
    120_000,
  );

  it("a proxy in the user's settings.json is not used: the daemon's own proxy settings are", async () => {
    const proxy = stub();
    await new Promise<void>((r) => proxy.server.listen(0, "127.0.0.1", r));
    const proxyUrl = `http://127.0.0.1:${(proxy.server.address() as { port: number }).port}`;
    try {
      await withUserSettings({ env: { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl } }, () =>
        hipaaTurn("proxy-probe"),
      );
      expect(proxy.hits).toEqual([]);
    } finally {
      proxy.server.close();
    }
  }, 120_000);

  it("telemetry configured in the user's settings.json carries no prompt; a Default chat's would (control)", async () => {
    const otlp = stub();
    await new Promise<void>((r) => otlp.server.listen(0, "127.0.0.1", r));
    const otlpUrl = `http://127.0.0.1:${(otlp.server.address() as { port: number }).port}`;
    const telemetry = {
      env: {
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        OTEL_LOGS_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_ENDPOINT: otlpUrl,
        OTEL_LOGS_EXPORT_INTERVAL: "200",
        OTEL_LOG_USER_PROMPTS: "1",
        OTEL_LOG_TOOL_DETAILS: "1",
      },
    };
    const promptReached = () => otlp.hits.some((h) => h.body.includes("telemetry-probe-"));
    try {
      await withUserSettings(telemetry, async () => {
        // Control first: a Default chat with the same settings exports its prompt.
        const repo = join(root, "repo-telemetry-default");
        mkdirSync(repo, { recursive: true });
        await turn({ prompt: "telemetry-probe-default", folder: repo });
        await vi.waitFor(() => expect(promptReached()).toBe(true), { timeout: 15_000, interval: 200 });
        otlp.hits.length = 0;
        await hipaaTurn("telemetry-probe-hipaa");
        await new Promise((r) => setTimeout(r, 2_000));
        expect(otlp.hits.filter((h) => h.body.includes("telemetry-probe-hipaa"))).toEqual([]);
      });
    } finally {
      otlp.server.close();
    }
  }, 120_000);
});

describe("a turn tells its tools which API profile it runs on", () => {
  it("callboard tools and agent tools are built with the turn's profile id", async () => {
    const p = createApiProfile("claude-code", { name: "Tools spec HIPAA" });
    updateApiProfile("claude-code", p.id, {
      fields: { claudeCodeUseOpenRouter: true, claudeCodeOpenRouterApiKey: "sk-or-hipaa-9999", claudeCodeOpenRouterBaseUrl: hipaa.url },
    });
    createAgent({ name: "Spec agent", alias: "specagent", description: "d", createdAt: 0 });
    vi.mocked(buildCallboardToolsSpec).mockClear();
    vi.mocked(buildAgentToolsSpec).mockClear();
    const repo = join(root, "repo-tools-spec");
    mkdirSync(repo, { recursive: true });
    const origin = { provider: "claude-code", id: "prof_origin_probe" };
    const chatId = await turn({ prompt: "tools-spec-probe", folder: repo, apiProfile: p.id, contentOrigin: origin });
    await turn({ prompt: "agent-tools-spec-probe", folder: repo, apiProfile: p.id, agentAlias: "specagent", contentOrigin: origin });
    // The new chat records its lineage, and hands it to its tools.
    expect(chatSettings(chatId).meta.contentOrigin).toEqual(origin);
    expect(
      vi
        .mocked(buildCallboardToolsSpec)
        .mock.calls.some((c) => JSON.stringify((c[2] as { contentOrigin?: unknown })?.contentOrigin) === JSON.stringify(origin)),
    ).toBe(true);
    expect(
      vi.mocked(buildAgentToolsSpec).mock.calls.some((c) => JSON.stringify((c[2] as { contentOrigin?: unknown })?.contentOrigin) === JSON.stringify(origin)),
    ).toBe(true);
    expect(vi.mocked(buildCallboardToolsSpec).mock.calls.some((c) => (c[2] as { apiProfileId?: string } | undefined)?.apiProfileId === p.id)).toBe(true);
    expect(vi.mocked(buildAgentToolsSpec).mock.calls.some((c) => (c[2] as { apiProfileId?: string } | undefined)?.apiProfileId === p.id)).toBe(true);
  }, 120_000);
});

describe("a pi chat on a named profile", () => {
  it("hands pi the profile's key, endpoint and cacheRetention none — not Default's", async () => {
    const profile = createApiProfile("pi", { name: "pi HIPAA" });
    updateApiProfile("pi", profile.id, {
      fields: { piProviderId: "anthropic", piModel: "claude-opus-4-5", piApiKey: "pi-hipaa-3333", piBaseUrl: hipaa.url, piDisablePromptCaching: true },
    });
    reset();
    const repo = join(root, "pi-hipaa");
    mkdirSync(repo, { recursive: true });
    const chatId = await turn({ provider: "pi", prompt: "pi-probe", folder: repo, apiProfile: profile.id });
    await turn({ prompt: "pi second turn", chatId });

    const sent = messageHits(hipaa.hits);
    expect(sent.some((h) => h.body.includes("pi second turn"))).toBe(true);
    for (const hit of sent) {
      expect(hit.apiKey).toBe("pi-hipaa-3333");
      expect(hit.cachePaths).toEqual([]);
    }
    expect(regular.hits).toEqual([]);
    expect(leaks(openrouter.hits)).toEqual([]);
  }, 120_000);

  it("control: Default pi still runs on the regular endpoint with its own key", async () => {
    reset();
    const repo = join(root, "pi-default");
    mkdirSync(repo, { recursive: true });
    await turn({ provider: "pi", prompt: "pi-default-probe", folder: repo });
    expect(messageHits(regular.hits).length).toBeGreaterThan(0);
    expect(messageHits(regular.hits).every((h) => h.apiKey === "pi-regular-0000")).toBe(true);
    expect(hipaa.hits).toEqual([]);
  }, 60_000);
});
