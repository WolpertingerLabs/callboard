/**
 * What `quickCompletion` logs when a utility run on a named pi profile fails.
 *
 * The run is real end to end: `runChatModelCompletion`, the pi adapter and a
 * pi session, against a local fake OpenAI-compatible provider (never a billed
 * one). The provider rejects the request with an error body that echoes it
 * back, in the shapes real servers use: FastAPI/pydantic `detail[].input`
 * (vLLM, LiteLLM), a plain "could not parse request body {…}", and OpenAI's
 * `Invalid value: '…'`. The request is chat content (titles are built from the
 * user's messages, reviews from tool inputs), so the marker in the prompt must
 * never reach a log line. Callboard's own refusal of a retired model, whose
 * message comes from settings alone, is logged in full.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSettings, ApiProfile } from "shared";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-qc-faillog-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;
process.env.PI_OFFLINE = "1";

const { lines } = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../utils/logger.js", () => {
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      lines.push(`${level} ${args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
  return { createLogger: () => ({ debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") }) };
});

/**
 * A fake Claude Code provider for the one entry point that runs on it: its
 * query fails with the marker in the message, as an SDK error carrying a
 * provider's response would. Every other provider (pi) is the real one.
 */
const claudeQueries = vi.hoisted(() => ({ count: 0, marker: "" }));
vi.mock("../agents/factory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/factory.js")>();
  return {
    ...actual,
    getAgentProvider: (kind: string) =>
      kind === "claude-code"
        ? {
            buildToolServer: () => ({}),
            query: () => {
              claudeQueries.count++;
              return {
                [Symbol.asyncIterator]: () => ({
                  next: () => Promise.reject(new Error(`API Error: 400 {"error":"could not parse ${claudeQueries.marker}"}`)),
                }),
              };
            },
          }
        : actual.getAgentProvider(kind as never),
  };
});
vi.mock("./claude-binary.js", () => ({ getClaudeCodeExecutablePath: async () => "/nonexistent/claude" }));

const { quickCompletion, generateChatTitle, generateChatTitleFromTranscript, generateBranchName, describeHarnessFailure } =
  await import("./quick-completion.js");
const { reviewToolCall } = await import("./permission-review.js");
const { ChatModelCompletionError } = await import("./chat-model-completion.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");

const MARKER = "MARKER-7c1f-user-said-something-private";
claudeQueries.marker = MARKER;

/** Error bodies that echo the request, keyed by the shape's name. */
const ECHOES: Record<string, (body: string) => { status: number; type: string; text: string }> = {
  pydantic: (body) => ({
    status: 422,
    type: "application/json",
    text: JSON.stringify({
      detail: [{ type: "extra_forbidden", loc: ["body", "messages"], msg: "Extra inputs are not permitted", input: JSON.parse(body).messages.slice(-1) }],
    }),
  }),
  "plain text": (body) => ({ status: 400, type: "text/plain", text: `could not parse request body ${body}` }),
  openai: (body) => ({
    status: 400,
    type: "application/json",
    text: JSON.stringify({ error: { message: `Invalid value: '${JSON.stringify(JSON.parse(body).messages.slice(-1))}'`, type: "invalid_request_error" } }),
  }),
};

let shape = "pydantic";
let requests = 0;
/** Whether a reply the fake provider sent carried the marker back: proof the echo happened. */
let echoed = false;
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests++;
      const reply = ECHOES[shape](body);
      if (reply.text.includes(MARKER)) echoed = true;
      res.writeHead(reply.status, { "content-type": reply.type });
      res.end(reply.text);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
});

afterAll(() => {
  server.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  lines.length = 0;
  requests = 0;
  echoed = false;
});

const profile = (fields: object): ApiProfile => ({ id: "pi_named", name: "pi_named", fields, createdAt: "", updatedAt: "" }) as ApiProfile;
const settingsFor = (fields: object) =>
  resolveEffectiveSettings({ kind: "chat", provider: "pi", meta: { provider: "pi", apiProfileId: "pi_named" } }, {
    proxyMode: "local",
    apiProfiles: { pi: [profile(fields)] },
  } as AgentSettings);

describe("a failed utility run on a named pi profile", () => {
  it.each(Object.keys(ECHOES))("logs structure, never the provider's %s echo of the prompt", async (name) => {
    shape = name;
    const settings = settingsFor({ piProviderId: "openrouter", piModel: "openai/gpt-4o-mini", piApiKey: "fake-key", piBaseUrl: baseUrl });

    const failure = await quickCompletion({ prompt: `Title this: ${MARKER}`, settings }).then(
      () => undefined,
      (err: unknown) => err as Error,
    );

    // The provider really was reached and really did echo the prompt: without
    // that, a clean log would prove nothing.
    expect(requests).toBeGreaterThan(0);
    expect(failure?.message).toContain(MARKER);

    const warn = lines.filter((l) => l.startsWith("warn ") && l.includes("quickCompletion on pi"));
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('API profile "pi_named"');
    expect(warn[0]).toContain('(model "openai/gpt-4o-mini")');
    expect(warn[0]).toContain("ChatModelCompletionError/model_error");
    for (const line of lines) expect(line).not.toContain(MARKER);
  });

  it("logs Callboard's own refusal of a retired model in full", async () => {
    const settings = settingsFor({ piProviderId: "anthropic", piModel: "claude-sonnet-4-5", piApiKey: "fake-key" });

    await expect(quickCompletion({ prompt: `Title this: ${MARKER}`, settings })).rejects.toThrow(/not in pi's model catalog/);

    expect(requests).toBe(0);
    const warn = lines.filter((l) => l.startsWith("warn ") && l.includes("quickCompletion on pi"));
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('(model "claude-sonnet-4-5")');
    expect(warn[0]).toContain("PiModelRefusalError/model_not_in_catalog");
    expect(warn[0]).toContain('pi model "claude-sonnet-4-5" is not in pi\'s model catalog for provider "anthropic"');
    for (const line of lines) expect(line).not.toContain(MARKER);
  });
});

/**
 * The callers swallow the failure (a null title, an escalated review) and log
 * it themselves, so they are driven end to end too: the fix in quickCompletion
 * is worth nothing if the caller then logs the rethrown message.
 */
describe("callers of a failed utility run on a named pi profile", () => {
  const echoing = () => settingsFor({ piProviderId: "openrouter", piModel: "openai/gpt-4o-mini", piApiKey: "fake-key", piBaseUrl: baseUrl });

  it.each(Object.keys(ECHOES))("generateChatTitle logs no %s echo of the first message", async (name) => {
    shape = name;
    expect(await generateChatTitle(`Please help with ${MARKER}`, echoing())).toBeNull();
    expect(echoed).toBe(true);
    expect(lines.some((l) => l.startsWith("warn generateChatTitle failed: ChatModelCompletionError/model_error"))).toBe(true);
    for (const line of lines) expect(line).not.toContain(MARKER);
  });

  it.each(Object.keys(ECHOES))("a permission review logs no %s echo of the tool input", async (name) => {
    shape = name;
    const verdict = await reviewToolCall(
      { toolName: "Bash", input: { command: `echo ${MARKER}` }, cwd: tmpRoot, category: "codeExecution", taskExcerpt: "a task" },
      { settings: echoing() },
    );
    expect(verdict).toMatchObject({ verdict: "escalate", failure: "error" });
    expect(echoed).toBe(true);
    expect(lines.some((l) => l.startsWith("warn Reviewer call failed for Bash: ChatModelCompletionError/model_error"))).toBe(true);
    for (const line of lines) expect(line).not.toContain(MARKER);
  });
});

describe("describeHarnessFailure", () => {
  it("never includes a message from the error or anything in its cause chain", () => {
    const leaky = [
      new Error(`provider said ${MARKER}`),
      new ChatModelCompletionError(`The model did not answer: ${MARKER}`, "model_error"),
      new ChatModelCompletionError(`wrapped ${MARKER}`, "harness_error", { cause: new Error(`inner ${MARKER}`) }),
      new ChatModelCompletionError("The model took too long to answer", "timeout", { cause: new Error(`inner ${MARKER}`) }),
      new ChatModelCompletionError("outer", "harness_error", {
        cause: new ChatModelCompletionError(`middle ${MARKER}`, "model_error", { cause: new Error(MARKER) }),
      }),
      MARKER,
    ];
    for (const err of leaky) expect(describeHarnessFailure(err)).not.toContain(MARKER);
    expect(describeHarnessFailure(leaky[3])).toBe("ChatModelCompletionError/timeout (cause Error): The model took too long to answer");
  });
});

/**
 * One case per remaining entry point that logs a failed completion itself, so
 * reverting any one of them to `err.message` fails here. (The compression
 * route's log is pinned in routes/chats.supersede.test.ts.)
 */
describe("every utility entry point logs a failure without the provider's text", () => {
  const echoing = () => settingsFor({ piProviderId: "openrouter", piModel: "openai/gpt-4o-mini", piApiKey: "fake-key", piBaseUrl: baseUrl });
  const claudeCode = () =>
    resolveEffectiveSettings({ kind: "chat", provider: "claude-code", meta: { provider: "claude-code" } }, { proxyMode: "local" } as AgentSettings);

  it.each([
    [
      "generateChatTitleFromTranscript",
      () => generateChatTitleFromTranscript(`user: ${MARKER}`, echoing()),
      "warn generateChatTitleFromTranscript failed: ChatModelCompletionError/model_error",
    ],
    ["generateBranchName", () => generateBranchName(`add ${MARKER}`, echoing()), "warn generateBranchName failed: ChatModelCompletionError/model_error"],
  ])("%s on a named pi profile", async (_name, run, expected) => {
    shape = "openai";
    expect(await run()).toBeNull();
    expect(echoed).toBe(true);
    expect(lines.some((l) => l.startsWith(expected))).toBe(true);
    for (const line of lines) expect(line).not.toContain(MARKER);
  });

  it("quickCompletion's Claude Code path, and generateChatTitle above it", async () => {
    claudeQueries.count = 0;
    expect(await generateChatTitle(`Please help with ${MARKER}`, claudeCode())).toBeNull();
    expect(claudeQueries.count).toBe(1);
    expect(lines.some((l) => l.startsWith("error quickCompletion failed: Error"))).toBe(true);
    expect(lines.some((l) => l.startsWith("warn generateChatTitle failed: Error"))).toBe(true);
    for (const line of lines) expect(line).not.toContain(MARKER);
  });
});

/**
 * OpenRouter as the utility backend. Every attempt fails with the prompt
 * echoed back, in each form a failure takes there: an HTTP error body (a 500,
 * retried), a 200 carrying the provider's error in band (retried), and a
 * final 502. The retry warnings must name the error and status, nothing more.
 */
describe("the OpenRouter utility path", () => {
  let orServer: Server;
  let orBase = "";
  let orRequests = 0;
  let orEchoed = false;

  beforeAll(async () => {
    orServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        orRequests++;
        const prompt = JSON.stringify(JSON.parse(body).messages.slice(-1));
        if (orRequests === 2) {
          const text = JSON.stringify({ error: { message: `Provider returned error: could not parse ${prompt}`, code: 400 } });
          orEchoed ||= text.includes(MARKER);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(text);
          return;
        }
        const text = `upstream failed for request ${prompt}`;
        orEchoed ||= text.includes(MARKER);
        res.writeHead(orRequests === 1 ? 500 : 502, { "content-type": "text/plain" });
        res.end(text);
      });
    });
    await new Promise<void>((r) => orServer.listen(0, "127.0.0.1", () => r()));
    orBase = `http://127.0.0.1:${(orServer.address() as { port: number }).port}/api/v1`;
  });

  afterAll(() => orServer.close());

  it("generateChatTitle logs attempt, error name and status only", async () => {
    const settings = resolveEffectiveSettings({ kind: "chat", provider: "claude-code", meta: { provider: "claude-code" } }, {
      proxyMode: "local",
      openRouterApiKey: "sk-or-fake",
      openRouterBaseUrl: orBase,
      openRouterUtilityCompletions: true,
    } as AgentSettings);

    expect(await generateChatTitle(`Please help with ${MARKER}`, settings)).toBeNull();

    expect(orRequests).toBe(3);
    expect(orEchoed).toBe(true);
    const retries = lines.filter((l) => l.startsWith("warn OpenRouter completion attempt"));
    expect(retries).toEqual([
      expect.stringContaining("attempt 1 of 3 failed (OpenRouterHttpError HTTP 500)"),
      expect.stringContaining("attempt 2 of 3 failed (OpenRouterInBandError)"),
    ]);
    expect(lines.some((l) => l.startsWith("warn generateChatTitle failed: OpenRouterHttpError"))).toBe(true);
    for (const line of lines) expect(line).not.toContain(MARKER);
  });
});
