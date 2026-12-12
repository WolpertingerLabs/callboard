/**
 * The user's OpenRouter request parameters through the REAL pi construction
 * path: `getAgentProvider("pi").query` → `PiAdapter` → `PiAgentQuery`, which
 * builds the turn's runtime and wraps its `streamSimple`. Nothing here calls
 * the wrapper directly, so dropping it from `PiAgentQuery.buildRuntime` fails.
 *
 * A real HTTP server answers OpenRouter's chat-completions API and reports a
 * prompt far larger than the model's context, so pi's own auto-compaction runs
 * at the end of the turn (with `keepRecentTokens: 1` in pi's settings file
 * under Callboard's pi agent dir, so even one exchange is enough to compact).
 * The compaction request builds its own options and never passes through pi's
 * `before_provider_request` hook; it must carry the params all the same.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "callboard-pi-adapter-or-params-"));
const dataDir = join(root, "data");
process.env.CALLBOARD_DATA_DIR = dataDir;
const savedOffline = process.env.PI_OFFLINE;
process.env.PI_OFFLINE = "1";
mkdirSync(join(dataDir, "pi-agent"), { recursive: true });
writeFileSync(join(dataDir, "pi-agent", "settings.json"), JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 16384 } }));

const { getAgentProvider } = await import("../../factory.js");

const SUMMARY_MARKER = "context summarization assistant";
const bodies: Record<string, unknown>[] = [];
let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404);
        res.end("{}");
        return;
      }
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      bodies.push(body);
      const summarizing = JSON.stringify(body.messages ?? "").includes(SUMMARY_MARKER);
      const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk({ role: "assistant", content: summarizing ? "## Goal\nsummary" : "ok" }, null));
      // A loop answer reports a prompt far over any context window: pi auto-compacts after the turn.
      res.write(chunk({}, "stop", { prompt_tokens: summarizing ? 10 : 5_000_000, completion_tokens: 2, total_tokens: 12 }));
      res.end("data: [DONE]\n\n");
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

const DENY = {
  fileRead: "deny",
  fileWrite: "deny",
  codeExecution: "deny",
  webAccess: "deny",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
} as const;

async function runTurn(openRouterRequestParams: Record<string, Record<string, unknown>> | undefined): Promise<string[]> {
  const cwd = mkdtempSync(join(root, "cwd-"));
  const types: string[] = [];
  const conversation = getAgentProvider("pi").query({
    prompt: "hello",
    options: {
      cwd,
      maxTurns: 1,
      abortController: new AbortController(),
      canUseTool: async () => ({ behavior: "deny", message: "no tools" }),
      pi: {
        providerId: "openrouter",
        apiKey: "sk-test",
        baseUrl,
        model: "google/gemini-2.5-flash",
        getPermissions: () => DENY,
        ...(openRouterRequestParams && { openRouterRequestParams }),
      },
    },
  } as never);
  for await (const event of conversation as AsyncIterable<{ type: string }>) types.push(event.type);
  return types;
}

const isSummary = (b: Record<string, unknown>) => JSON.stringify(b.messages ?? "").includes(SUMMARY_MARKER);

describe("pi request parameters through PiAdapter → PiAgentQuery", () => {
  it("the loop request and pi's own auto-compaction request both carry them", async () => {
    bodies.length = 0;
    const events = await runTurn({ "*": { provider: { zdr: true, data_collection: "deny" } } });
    expect(events).toContain("compaction_boundary");
    const loop = bodies.filter((b) => !isSummary(b));
    const summaries = bodies.filter(isSummary);
    expect(loop.length).toBeGreaterThanOrEqual(1);
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) expect(b.provider).toEqual({ zdr: true, data_collection: "deny" });
  }, 60_000);

  it("without params, neither carries a provider object (control)", async () => {
    bodies.length = 0;
    const events = await runTurn(undefined);
    expect(events).toContain("compaction_boundary");
    expect(bodies.filter(isSummary).length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) expect(b).not.toHaveProperty("provider");
  }, 60_000);
});
