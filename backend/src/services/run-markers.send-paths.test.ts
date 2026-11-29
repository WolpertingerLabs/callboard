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
import { spawn, type ChildProcess } from "node:child_process";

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
const { RUN_MARKER_ENV, processTrackingAvailable } = await import("./provider-process.js");
const interruptedState = await import("./interrupted-runs-state.js");

afterEach(() => setAgentProviderForTesting(null));
afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

type Ending = "done" | "error" | "abort";

/** Emits its session id and some text, then waits to be released (or closed), then ends as told. */
class GatedProvider extends MockAgentProvider {
  release!: () => void;
  /** The env each query was handed — what the CLI would be spawned with. */
  readonly envs: Record<string, string | undefined>[] = [];
  /** When set, each query spawns a real process with that env, standing in for the CLI. */
  spawnStandIn = false;
  readonly standIns: ChildProcess[] = [];
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  constructor(
    private readonly sessionId: string,
    private readonly ending: Ending,
  ) {
    super();
  }
  override query(req: AgentQueryRequest): AgentQuery {
    const env = ((req.options as Record<string, unknown>).env ?? {}) as Record<string, string | undefined>;
    this.envs.push(env);
    if (this.spawnStandIn)
      this.standIns.push(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: env as NodeJS.ProcessEnv, stdio: "ignore" }));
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

describe("the provider process a run spawns", () => {
  it("each spawn carries a fresh run marker in its env", async () => {
    const sessionId = `marker-sess-${++counter}`;
    const provider = new GatedProvider(sessionId, "done");
    setAgentProviderForTesting(provider);
    const emitter = await sendMessage({ prompt: "go", folder } as never);
    await new Promise<void>((resolve) => {
      emitter.on("event", (e: StreamEvent) => {
        if (e.type === "text") provider.release();
        if (e.type === "done" || e.type === "error") resolve();
      });
    });
    expect(provider.envs[0][RUN_MARKER_ENV]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.skipIf(!processTrackingAvailable())("is recorded on the chat while the run goes, and cleared when it ends", async () => {
    const sessionId = `marker-sess-${++counter}`;
    const provider = new GatedProvider(sessionId, "done");
    provider.spawnStandIn = true;
    setAgentProviderForTesting(provider);
    const emitter = await sendMessage({ prompt: "go", folder } as never);
    const done = new Promise<void>((resolve) => emitter.on("event", (e: StreamEvent) => (e.type === "done" || e.type === "error") && resolve()));
    try {
      // Found by its marker, then written once the new chat's record exists.
      const deadline = Date.now() + 10_000;
      while (!chatFileService.getChat(sessionId)?.runProcess && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      const rec = chatFileService.getChat(sessionId)!.runProcess!;
      expect(rec.pid).toBe(provider.standIns[0].pid);
      expect(rec.marker).toBe(provider.envs[0][RUN_MARKER_ENV]);
      provider.release();
      await done;
      await new Promise((r) => setTimeout(r, 20));
      expect(chatFileService.getChat(sessionId)!.runProcess).toBeUndefined();
    } finally {
      for (const c of provider.standIns) c.kill("SIGKILL");
    }
  });
});

describe("a chat whose previous-daemon process is still being stopped", () => {
  it("cannot be resumed through sendMessage — every send path's gate", async () => {
    const { sessionId } = await run({ folder }, "done");
    const chatId = chatFileService.getChatBySessionId(sessionId)!.id;
    interruptedState.orphanedRuns.add(chatId);
    try {
      setAgentProviderForTesting(new GatedProvider(`marker-sess-${++counter}`, "done"));
      await expect(sendMessage({ prompt: "go", chatId } as never)).rejects.toBeInstanceOf(interruptedState.PreviousRunAliveError);
    } finally {
      interruptedState.orphanedRuns.clear();
    }
  });
});
