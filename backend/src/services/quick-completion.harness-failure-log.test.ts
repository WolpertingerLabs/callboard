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

const { quickCompletion } = await import("./quick-completion.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");

const MARKER = "MARKER-7c1f-user-said-something-private";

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
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests++;
      const reply = ECHOES[shape](body);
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
