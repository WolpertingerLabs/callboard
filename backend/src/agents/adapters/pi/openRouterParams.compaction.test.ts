/**
 * The user's OpenRouter request parameters reach EVERY request a real pi
 * session sends, on the wire: the agent loop, auto/manual compaction and
 * branch summaries.
 *
 * Compaction and branch summaries build their own request options and never
 * pass through pi's `before_provider_request` extension event (pi 1.6.1,
 * `compaction.js` `createSummarizationOptions`). An extension here tags every
 * payload it sees, as the positive control that proves those requests really
 * bypass it, while the params, applied by wrapping the runtime's
 * `streamSimple`, are on all of them. A real HTTP server captures the bodies.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const root = mkdtempSync(join(tmpdir(), "callboard-pi-or-compaction-"));
process.env.CALLBOARD_DATA_DIR = join(root, "data");
const savedOffline = process.env.PI_OFFLINE;
process.env.PI_OFFLINE = "1";

const { ModelRuntime, SessionManager, createAgentSessionServices, createAgentSessionFromServices } = await import("@earendil-works/pi-coding-agent");
const { applyPiOpenRouterParamsToRuntime } = await import("./openRouterParams.js");
const { buildPiServicesOptions } = await import("./optionsAdapter.js");

interface Captured {
  url: string;
  body: Record<string, unknown>;
}
const captured: Captured[] = [];
let server: http.Server;
let baseUrl = "";

/** An OpenAI-compatible streaming answer: a summary for summarization prompts, "ok" otherwise. */
function answer(res: http.ServerResponse, body: Record<string, unknown>): void {
  const summarizing = JSON.stringify(body.messages ?? "").includes("<conversation>");
  const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(chunk({ role: "assistant", content: summarizing ? "## Goal\nsummary" : "ok" }, null));
  res.write(chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }));
  res.end("data: [DONE]\n\n");
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        /* not JSON */
      }
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404);
        res.end("{}");
        return;
      }
      captured.push({ url: req.url, body });
      answer(res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
});

afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
});

const PARAMS = { "*": { provider: { zdr: true, data_collection: "deny" } } };
const isSummary = (c: Captured) => JSON.stringify(c.body.messages ?? "").includes("<conversation>");

async function session(params: typeof PARAMS | undefined) {
  const dir = mkdtempSync(join(root, "s-"));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), allowModelNetwork: false });
  runtime.registerProvider("openrouter", { baseUrl });
  await runtime.setRuntimeApiKey("openrouter", "sk-test");
  applyPiOpenRouterParamsToRuntime(runtime, params);
  const model = runtime.getModels("openrouter").find((m) => m.api === "openai-completions" && m.id.startsWith("google/"));
  expect(model, "a bundled openai-completions OpenRouter model").toBeDefined();
  // Callboard's own services options, with a marker extension standing in for the permission gate.
  const options = buildPiServicesOptions({
    cwd: dir,
    agentDir: join(dir, "agent"),
    skillPaths: [],
    extension: (api: ExtensionAPI) => {
      api.on("before_provider_request", (event) => ({ ...(event.payload as object), hook_marker: true }));
    },
  });
  const services = await createAgentSessionServices({ ...options, modelRuntime: runtime });
  // Keep nothing recent, so a two-turn session has something to compact.
  services.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 } });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.create(dir, join(dir, "sessions")), model });
  return session;
}

describe("pi: request parameters on every request of a real session", () => {
  it("the agent loop and compaction both carry them, though compaction bypasses the extension hook", async () => {
    captured.length = 0;
    const s = await session(PARAMS);
    try {
      await s.prompt("hello there");
      await s.waitForIdle();
      await s.prompt("second message");
      await s.waitForIdle();
      await s.compact();
    } finally {
      s.dispose();
    }
    const loop = captured.filter((c) => !isSummary(c) && c.body.hook_marker);
    const summaries = captured.filter(isSummary);
    expect(loop.length).toBeGreaterThanOrEqual(2);
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    // The positive control: compaction's requests never pass through before_provider_request.
    for (const c of summaries) expect(c.body.hook_marker).toBeUndefined();
    // Every request, compaction's included, carries the params.
    for (const c of captured) expect(c.body.provider).toEqual({ zdr: true, data_collection: "deny" });
  }, 60_000);

  it("a branch summary carries them too", async () => {
    captured.length = 0;
    const s = await session(PARAMS);
    try {
      await s.prompt("first branch");
      await s.waitForIdle();
      await s.prompt("more on the first branch");
      await s.waitForIdle();
      const firstUser = s.sessionManager.getEntries().find((e) => e.type === "message");
      expect(firstUser).toBeDefined();
      const before = captured.length;
      const result = await s.navigateTree(firstUser!.id, { summarize: true });
      expect(result.summaryEntry).toBeDefined();
      const summaryRequests = captured.slice(before);
      expect(summaryRequests.length).toBeGreaterThanOrEqual(1);
      for (const c of summaryRequests) {
        expect(c.body.hook_marker).toBeUndefined();
        expect(c.body.provider).toEqual({ zdr: true, data_collection: "deny" });
      }
    } finally {
      s.dispose();
    }
  }, 60_000);

  it("without params nothing is added (control)", async () => {
    captured.length = 0;
    const s = await session(undefined);
    try {
      await s.prompt("hello");
      await s.waitForIdle();
    } finally {
      s.dispose();
    }
    expect(captured.length).toBeGreaterThanOrEqual(1);
    for (const c of captured) expect(c.body).not.toHaveProperty("provider");
  }, 60_000);
});
