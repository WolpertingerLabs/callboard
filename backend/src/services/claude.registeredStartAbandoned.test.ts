/**
 * A start that throws after `sessionRegistry.register` but before its run
 * launches (`abandonRegisteredStart` in claude.ts).
 *
 * Between the two, `runSendMessage` awaits the Claude binary lookup, the
 * spawner's folder preflight and the Codex / pi option builders, any of which
 * can throw. Such a start used to stay registered with no run behind it: the
 * chat read busy until the user pressed Stop, held messages and completion
 * callbacks waited for a `session_stopped` that never came, the run marker
 * stayed set, and a new chat's temp tracking id leaked for good.
 *
 * Real sendMessage, registry, held dispatcher and completion handler; the
 * engine is faked, and so are the three throw sites.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { AgentEvent } from "../agents/ports/events.js";
import type { AgentProvider, AgentQuery } from "../agents/ports/AgentProvider.js";
import type { StreamEvent } from "shared/types/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-registered-start-data-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
const workDir = mkdtempSync(join(tmpdir(), "callboard-registered-start-work-"));

/** Throw sites after `register`, armed per test. */
const fail = vi.hoisted(() => ({
  /** Awaited before the real lookup: rejecting fails the start there, resolving lets it go on. */
  binary: null as null | (() => Promise<void>),
  codexExtras: false,
  piExtras: false,
}));
vi.mock("./claude-binary.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./claude-binary.js")>();
  return {
    ...actual,
    getClaudeCodeExecutablePath: async () => {
      if (fail.binary) await fail.binary();
      return actual.getClaudeCodeExecutablePath();
    },
  };
});
vi.mock("./provider-session-options.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider-session-options.js")>();
  return {
    ...actual,
    buildCodexExtras: async (...args: Parameters<typeof actual.buildCodexExtras>) => {
      if (fail.codexExtras) throw new Error("codex options failed");
      return actual.buildCodexExtras(...args);
    },
    buildPiExtras: async (...args: Parameters<typeof actual.buildPiExtras>) => {
      if (fail.piExtras) throw new Error("pi options failed");
      return actual.buildPiExtras(...args);
    },
  };
});

const { sendMessage, stopSession, getActiveSession } = await import("./claude.js");
const { setAgentProviderForTesting } = await import("../agents/factory.js");
const { chatFileService } = await import("./chat-file-service.js");
const { sessionRegistry } = await import("./session-registry.js");
const { ClaudeSpawner } = await import("./claude-spawn-options.js");
const { initHeldMessageDispatcher } = await import("./held-message-dispatcher.js");
const { heldMessageService } = await import("./held-message-service.js");
const callbacks = await import("./session-callbacks.js");

initHeldMessageDispatcher();

/** A run that works until it is released (ends normally) or closed (AbortError). */
function parkedProvider(kind: string, runs: { finish: () => void }[] = []): AgentProvider {
  return {
    kind: kind as AgentProvider["kind"],
    query(opts: any): AgentQuery {
      let release: (() => void) | null = null;
      let aborted = false;
      runs.push({ finish: () => release?.() });
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "session_started", sessionId: opts.options?.resume ?? "s" } as AgentEvent;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          if (aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          yield { type: "result", status: "success" } as AgentEvent;
        },
        accountInfo: async () => null,
        supportedModels: async () => [],
        close: async () => {
          aborted = true;
          release?.();
        },
      };
    },
    buildToolServer: () => ({ mock: true }),
  };
}

/**
 * Registry lifecycle events for one id, each with whether the chat read as
 * starting at that moment. `session_started` always does: `register` emits it
 * before the start clears its mark in the same tick.
 */
function recordEvents(id: string) {
  const events: string[] = [];
  const onChange = (e: { event: string; chatId: string }) => {
    if (e.chatId === id && (e.event === "session_started" || e.event === "session_stopped")) {
      events.push(`${e.event}${sessionRegistry.isStarting(id) ? "(starting)" : ""}`);
    }
  };
  const onAbandoned = (chatId: string) => {
    if (chatId === id) events.push("start_abandoned");
  };
  sessionRegistry.on("change", onChange);
  sessionRegistry.on("start_abandoned", onAbandoned);
  return {
    events,
    stop: () => {
      sessionRegistry.off("change", onChange);
      sessionRegistry.off("start_abandoned", onAbandoned);
    },
  };
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

let seq = 0;
function makeChat(provider?: string) {
  return chatFileService.createChat(workDir, `rsa-${++seq}`, JSON.stringify(provider ? { provider } : {}));
}

type Site = { name: string; provider?: "codex" | "pi"; error: string; arm: () => void };
const SITES: Site[] = [
  {
    name: "getClaudeCodeExecutablePath",
    error: "claude binary not found",
    arm: () => {
      fail.binary = async () => {
        throw new Error("claude binary not found");
      };
    },
  },
  {
    name: "spawner.check()",
    error: "Refusing to start a session in this folder",
    arm: () => {
      vi.spyOn(ClaudeSpawner.prototype, "check").mockRejectedValue(new Error("Refusing to start a session in this folder"));
    },
  },
  { name: "buildCodexExtras", provider: "codex", error: "codex options failed", arm: () => (fail.codexExtras = true) },
  { name: "buildPiExtras", provider: "pi", error: "pi options failed", arm: () => (fail.piExtras = true) },
];

function useProvider(site: Site, runs?: { finish: () => void }[]) {
  setAgentProviderForTesting(parkedProvider(site.provider ?? "claude-code", runs), site.provider);
}

afterEach(() => {
  fail.binary = null;
  fail.codexExtras = false;
  fail.piExtras = false;
  vi.restoreAllMocks();
  setAgentProviderForTesting(null);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

describe("an existing chat's start that throws after registering", () => {
  for (const site of SITES) {
    it(`is unregistered: stopped while starting, then abandoned — ${site.name}`, async () => {
      const chat = makeChat(site.provider);
      chatFileService.markStoppedByUser(chat.id);
      useProvider(site);
      site.arm();
      const dispose = vi.spyOn(ClaudeSpawner.prototype, "dispose");
      const rec = recordEvents(chat.id);

      await expect(sendMessage({ prompt: "hello", chatId: chat.id })).rejects.toThrow(site.error);
      rec.stop();

      expect(sessionRegistry.has(chat.id)).toBe(false);
      expect(getActiveSession(chat.id)).toBeUndefined();
      expect(sessionRegistry.isStarting(chat.id)).toBe(false);
      // Paired for browsers / run markers / git trail, deferred for idle work,
      // then released once through start_abandoned.
      expect(rec.events).toEqual(["session_started(starting)", "session_stopped(starting)", "start_abandoned"]);
      // The run marker the session_started set is cleared again.
      expect(chatFileService.getChat(chat.id)?.runStartedAt).toBeUndefined();
      // Nothing ran: the human's Stop (and with it Continue) stays.
      expect(chatFileService.getChat(chat.id)?.stoppedByUserAt).toBeDefined();
      // The spawner, once built, is disposed with the setup.
      if (site.name !== "getClaudeCodeExecutablePath") expect(dispose).toHaveBeenCalled();
    });
  }
});

describe("a new chat's start that throws after registering", () => {
  for (const site of SITES) {
    it(`does not leak its temp tracking id — ${site.name}`, async () => {
      useProvider(site);
      site.arm();
      const trackingId = `new-job-rsa-${++seq}`;
      const rec = recordEvents(trackingId);

      await expect(sendMessage({ prompt: "hello", folder: workDir, provider: site.provider, clientTrackingId: trackingId })).rejects.toThrow(site.error);
      rec.stop();

      expect(sessionRegistry.has(trackingId)).toBe(false);
      expect(Object.keys(sessionRegistry.getAll()).filter((id) => id.startsWith("new-job-rsa-"))).toEqual([]);
      // No starting mark exists for a new chat: no start_abandoned.
      expect(rec.events).toEqual(["session_started", "session_stopped"]);
    });
  }
});

describe("a Stop pressed during the setup", () => {
  it("adds no events when the setup then throws", async () => {
    const chat = makeChat();
    useProvider(SITES[0]);
    let reject!: (err: Error) => void;
    let reached!: () => void;
    const atBinary = new Promise<void>((resolve) => (reached = resolve));
    fail.binary = () =>
      new Promise<never>((_, rej) => {
        reject = rej;
        reached();
      });
    const rec = recordEvents(chat.id);

    const sending = sendMessage({ prompt: "hello", chatId: chat.id });
    await atBinary;
    expect(sessionRegistry.has(chat.id)).toBe(true);
    expect(stopSession(chat.id)).toBe(true);
    reject(new Error("claude binary not found"));
    await expect(sending).rejects.toThrow("claude binary not found");
    rec.stop();

    // The Stop's own session_stopped (the chat no longer starting), and nothing after it.
    expect(rec.events).toEqual(["session_started(starting)", "session_stopped"]);
    expect(sessionRegistry.has(chat.id)).toBe(false);
    expect(sessionRegistry.isStarting(chat.id)).toBe(false);
  });

  it("keeps the Stop on record when the setup then succeeds", async () => {
    // The user sends, then presses Stop while the start is still in its setup
    // (here the binary lookup; ensureCallerEnrolled can wait far longer).
    // The setup finishing must not wipe the Stop the user just pressed.
    const chat = makeChat();
    useProvider(SITES[0]);
    let resume!: () => void;
    let reached!: () => void;
    const atBinary = new Promise<void>((resolve) => (reached = resolve));
    fail.binary = () =>
      new Promise<void>((resolve) => {
        resume = resolve;
        reached();
      });

    const sending = sendMessage({ prompt: "hello", chatId: chat.id });
    await atBinary;
    // What POST /:id/stop does.
    expect(stopSession(chat.id)).toBe(true);
    expect(chatFileService.markStoppedByUser(chat.id)).toBe(true);
    resume();
    await sending;
    await settle();

    expect(chatFileService.getChat(chat.id)?.stoppedByUserAt).toBeDefined();
    expect(sessionRegistry.has(chat.id)).toBe(false);
  });
});

describe("a deterministic failure with a held message waiting", () => {
  it("fails the held delivery and leaves the chat idle, not stuck busy", async () => {
    const chat = makeChat();
    const runs: { finish: () => void }[] = [];
    useProvider(SITES[0], runs);
    const running = await sendMessage({ prompt: "first turn", chatId: chat.id });
    const ended = new Promise<void>((resolve) =>
      running.on("event", (e: StreamEvent) => {
        if (e.type === "done" || e.type === "error") resolve();
      }),
    );
    await settle();
    expect(runs).toHaveLength(1);
    heldMessageService.add(chat.id, { text: "held until the turn ends" });

    // Every start from now on fails after registering (say the binary went missing).
    SITES[0].arm();
    runs[0].finish();
    await ended;
    await settle();

    expect(heldMessageService.list(chat.id).map((m) => m.state)).toEqual(["failed"]);
    expect(sessionRegistry.has(chat.id)).toBe(false);
    expect(sessionRegistry.isStarting(chat.id)).toBe(false);
    expect(runs).toHaveLength(1);

    // And a later send, once the failure is gone, starts normally.
    fail.binary = null;
    const next = await sendMessage({ prompt: "again", chatId: chat.id });
    await settle();
    expect(sessionRegistry.get(chat.id)?.emitter).toBe(next);
    stopSession(chat.id);
    await settle(50);
  });
});

describe("a parent waiting on the chat whose start failed", () => {
  /** A provider that records the text of each turn it is asked to run, and parks it. */
  function recordingProvider(texts: string[]): AgentProvider {
    const parked = parkedProvider("claude-code");
    return {
      ...parked,
      query(opts: any) {
        if (typeof opts.prompt === "string") texts.push(opts.prompt);
        else
          void (async () => {
            for await (const message of opts.prompt as AsyncIterable<unknown>) {
              texts.push(JSON.stringify(message));
              break;
            }
          })();
        return parked.query(opts);
      },
    };
  }

  it("is told the turn never ran, not that it completed (an existing chat, e.g. continue_chat)", async () => {
    const parent = makeChat();
    const child = makeChat();
    const texts: string[] = [];
    setAgentProviderForTesting(recordingProvider(texts));
    const reg = callbacks.registerCompletionCallback({ childChatId: child.id, parentChatId: parent.id, ceiling: { permissions: null }, kind: "continued" });
    expect(reg.registered).toBe(true);

    // The child's next start fails after registering; the parent's delivery then starts normally.
    fail.binary = async () => {
      fail.binary = null;
      throw new Error("claude binary not found");
    };
    await expect(sendMessage({ prompt: "child work", chatId: child.id })).rejects.toThrow("claude binary not found");
    await settle(600);

    const toParent = texts.join("\n");
    expect(toParent).toContain(`Session \\"${child.id}\\" did not run: its turn failed to start`);
    expect(toParent).not.toContain("has completed");
    expect(callbacks.listPendingForParent(parent.id)).toEqual([]);
  });

  it("is never told anything for a new chat whose start failed (start_chat_session / talk_to_agent)", async () => {
    // Those tools register the callback on `chat_created`, which a start that
    // fails before its run launches never reaches: no callback, no notice.
    const parent = makeChat();
    const texts: string[] = [];
    setAgentProviderForTesting(recordingProvider(texts));
    SITES[0].arm();
    const before = callbacks.listReadyCallbacks().length + callbacks.listWaitingCallbacks().length;
    await expect(sendMessage({ prompt: "spawned work", folder: workDir, clientTrackingId: `new-rsa-cb-${++seq}`, parentChatId: parent.id })).rejects.toThrow();
    await settle();
    expect(callbacks.listReadyCallbacks().length + callbacks.listWaitingCallbacks().length).toBe(before);
    expect(texts).toEqual([]);
  });
});

describe("runSendMessage's shape", () => {
  // The fix relies on three properties of claude.ts the compiler can't check.
  const src = readFileSync(new URL("./claude.ts", import.meta.url), "utf-8").split("\n");
  const code = (from: number, to: number) =>
    src
      .slice(from, to)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("//"));
  const registerAt = src.findIndex((l) => l.includes("sessionRegistry.register(trackingId, {"));
  const launchedAt = src.findIndex((l) => l.trim() === "setup.launched = true;");

  it("records the session in the setup right before registering it", () => {
    expect(registerAt).toBeGreaterThan(0);
    expect(code(registerAt - 6, registerAt).slice(-2)).toEqual(["setup.trackingId = trackingId;", "setup.emitter = emitter;"]);
  });

  it("marks the run launched immediately before launching it, with nothing after but the return", () => {
    expect(launchedAt).toBeGreaterThan(registerAt);
    const after = code(launchedAt + 1, src.length);
    expect(after[0]).toBe("(async () => {");
    const iifeEnd = src.findIndex((l, i) => i > launchedAt && l === "  })();");
    expect(code(iifeEnd + 1, src.length)[0]).toBe("return emitter;");
  });

  it("never returns between registering and launching", () => {
    // An early return would hand back an emitter with no run and no cleanup.
    // `runSendMessage` can only return its emitter, in any form (`return
    // emitter;`, `if (x) return emitter;`, inside a block); and no top-level
    // statement of the span may return anything.
    const between = src
      .slice(registerAt, launchedAt)
      .filter((l) => !l.trim().startsWith("//"))
      .filter((l) => /\breturn emitter\b/.test(l) || /^ {2}\S.*\breturn\b/.test(l));
    expect(between).toEqual([]);
  });
});
