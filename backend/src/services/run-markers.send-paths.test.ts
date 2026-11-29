/**
 * The run marker on real `sendMessage` runs: `runStartedAt` is on the record
 * while the run is going and gone once it ends — by completing, by an engine
 * error, or by the user's Stop — for an existing chat and for a new one
 * (whose record only exists once its session id arrives).
 *
 * Same harness as git-trail.send-paths.test.ts, which also pins that nothing
 * but `sendMessage` (and the CLI watcher) registers a session — so every send
 * path is covered by the registry seam the marker hangs off.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentQuery, AgentQueryRequest } from "../agents/ports/AgentProvider.js";
import type { StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-marker-send-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const folder = mkdtempSync(join(tmpdir(), "callboard-marker-send-"));

vi.mock("./quick-completion.js", () => ({
  generateChatTitle: async () => null,
  generateBranchName: async () => null,
  quickCompletion: async () => ({ text: "" }),
}));

const { sendMessage, stopSession } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { MockAgentProvider } = await import("../agents/adapters/mock/MockAgentProvider.js");
const { chatFileService } = await import("./chat-file-service.js");

afterEach(() => setAgentProviderForTesting(null));
afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

type Ending = "done" | "error" | "abort";

/** Emits its session id and some text, then waits to be released (or closed), then ends as told. */
class GatedProvider extends MockAgentProvider {
  release!: () => void;
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  constructor(
    private readonly sessionId: string,
    private readonly ending: Ending,
  ) {
    super();
  }
  override query(_req: AgentQueryRequest): AgentQuery {
    const { sessionId, ending, gate } = this;
    const release = () => this.release();
    let closed = false;
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        yield { type: "session_started", sessionId };
        yield { type: "text", content: "working" };
        await gate;
        if (closed) return;
        if (ending === "error") throw new Error("engine fell over");
        yield { type: "result", status: "success" };
      },
      accountInfo: async () => null,
      supportedModels: async () => [],
      close: async () => {
        closed = true;
        release();
      },
    };
  }
}

let counter = 0;

async function run(opts: Record<string, unknown>, ending: Ending): Promise<{ sessionId: string; whileRunning: string | undefined }> {
  const sessionId = `marker-sess-${++counter}`;
  const provider = new GatedProvider(sessionId, ending);
  setAgentProviderForTesting(provider);
  const emitter = await sendMessage({ prompt: "go", ...opts } as never);
  let whileRunning: string | undefined;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("session did not finish within 10s")), 10_000);
    emitter.on("event", (e: StreamEvent) => {
      if (e.type === "text" && whileRunning === undefined) {
        // The record exists (a new chat's is created as its session id arrives).
        whileRunning = chatFileService.getChat((opts.chatId as string) ?? sessionId)?.runStartedAt ?? "";
        if (ending === "abort") stopSession((opts.chatId as string) ?? sessionId);
        else provider.release();
      }
      if (e.type === "done" || e.type === "error") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  // Let the run's finally (which unregisters) land.
  await new Promise((r) => setTimeout(r, 20));
  return { sessionId, whileRunning };
}

const markerOf = (id: string) => chatFileService.getChat(id)?.runStartedAt;

describe("sendMessage leaves a run marker only while the run is going", () => {
  it.each<Ending>(["done", "error", "abort"])("new chat, ending %s", async (ending) => {
    const { sessionId, whileRunning } = await run({ folder }, ending);
    expect(whileRunning).toEqual(expect.stringMatching(/^\d{4}-/));
    expect(markerOf(sessionId)).toBeUndefined();
  });

  it.each<Ending>(["done", "error", "abort"])("existing chat, ending %s", async (ending) => {
    const { sessionId: first } = await run({ folder }, "done");
    const chatId = chatFileService.getChatBySessionId(first)!.id;
    const { whileRunning } = await run({ chatId }, ending);
    expect(whileRunning).toEqual(expect.stringMatching(/^\d{4}-/));
    expect(markerOf(chatId)).toBeUndefined();
  });
});
