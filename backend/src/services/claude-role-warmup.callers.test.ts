/**
 * The three places that run Claude Code with content (a chat turn, a utility
 * completion, a chat-model completion) wait for a cold per-key model list
 * before building the env. Each case starts cold: without the wait, the env
 * would carry the public list's newest Opus, which this key can't use.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProvider, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { StreamEvent } from "shared/types/index.js";
import { FakeGateway, json, loopbackOnlyFetch, rawModel, type GatewayRequest } from "./__fixtures__/openrouter-gateway.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-role-warmup-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const { sendMessage } = await import("./claude.js");
const { quickCompletion } = await import("./quick-completion.js");
const { runChatModelCompletion } = await import("./chat-model-completion.js");
const { resolveEffectiveSettings } = await import("./effective-settings.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { resetKeyListsForTesting } = await import("./openrouter-key-models.js");
const { refreshOpenRouterModelsCache, stopOpenRouterModelsRefresh } = await import("./openrouter-models.js");

const requests: GatewayRequest[] = [];
const gw = new FakeGateway("openrouter", requests);
const queries: AgentQueryRequest[] = [];

const provider: AgentProvider = {
  kind: "mock",
  query(req) {
    queries.push(req);
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "session_started" as const, sessionId: "s-1" };
        yield { type: "text" as const, content: "ok" };
        yield { type: "result" as const, status: "success" as const };
      },
      accountInfo: async () => null,
      supportedModels: async () => [],
      close: async () => {},
    };
  },
  buildToolServer: () => ({ mock: true }),
};

beforeAll(async () => {
  await gw.start();
  vi.stubGlobal("fetch", loopbackOnlyFetch(globalThis.fetch, []));
  writeFileSync(
    join(DATA, "agent-settings.json"),
    JSON.stringify({
      proxyMode: "local",
      openRouterBaseUrl: gw.v1,
      claudeCodeUseOpenRouter: true,
      claudeCodeOpenRouterApiKey: "k-turn",
      claudeCodeOpenRouterBaseUrl: `${gw.origin}/api`,
    }),
  );
  gw.publicModels = [rawModel("anthropic/claude-opus-5.6")];
  await refreshOpenRouterModelsCache();
});
beforeEach(() => {
  resetKeyListsForTesting();
  queries.length = requests.length = 0;
  setAgentProviderForTesting(provider, "claude-code");
  // Slow enough that an env built without waiting would miss it.
  gw.onUser = (_req, res) => void setTimeout(() => json(res, 200, { data: [rawModel("anthropic/claude-opus-5.5")] }), 100);
});
afterEach(() => setAgentProviderForTesting(null));
afterAll(() => {
  gw.stop();
  stopOpenRouterModelsRefresh();
  vi.unstubAllGlobals();
  rmSync(DATA, { recursive: true, force: true });
});

const settings = () => resolveEffectiveSettings({ kind: "background" });

it.each([
  ["quickCompletion", () => quickCompletion({ prompt: "title", settings: settings() })],
  ["runChatModelCompletion", () => runChatModelCompletion({ provider: "claude-code", prompt: "summarise", settings: settings() })],
  [
    "sendMessage",
    async () => {
      const emitter = await sendMessage({ prompt: "hello", folder: DATA, triggered: true } as never);
      await new Promise<void>((resolve) => emitter.on("event", (e: StreamEvent) => (e.type === "done" || e.type === "error") && resolve()));
    },
  ],
])("%s waits for the key's list on a cold start", async (_name, run) => {
  await run();
  expect((queries[0].options as { env?: Record<string, string> }).env?.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("anthropic/claude-opus-5.5");
  expect(requests).toEqual([{ host: "openrouter", path: "/api/v1/models/user", authorization: "Bearer k-turn" }]);
});
