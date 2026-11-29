/**
 * A pi turn that failed at the provider shows its error on reload, not just
 * live.
 *
 * pi has no error event: the failure is an assistant entry with
 * `stopReason: "error"`, empty `content` and the provider's `errorMessage`.
 * The entries below are shaped like a real OpenRouter key-limit refusal, with
 * every identifier replaced by a fake.
 */
import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-pi-provider-error-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { CURRENT_SESSION_VERSION } = await import("@earendil-works/pi-coding-agent");
const { parsePiSession } = await import("./sessionParser.js");
const { resolvePiSessionsRoot, piSessionFileName } = await import("./paths.js");
const { buildTerminalResult, recordTerminalSignal } = await import("./messageAdapter.js");
const { piAiVersions } = await import("./__fixtures__/piAiVersion.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
beforeEach(() => rmSync(resolvePiSessionsRoot(), { recursive: true, force: true }));

const TS = "2026-11-28T23:25:20.638Z";
const MS = Date.parse(TS);
const FAKE_KEY_HASH = "f".repeat(64);

const KEY_LIMIT_ERROR =
  "403: " +
  JSON.stringify({
    message: `Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} $50.30 of $50.00 used; resets 2026-11-29T00:00:00.000Z.`,
    code: 403,
    metadata: {
      limit_source: "openrouter_key_limit",
      remedy_hint: "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
      scope: "key_limit",
    },
  });

const KEY_LIMIT_DISPLAY =
  `403 Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} $50.30 of $50.00 used; resets 2026-11-29T00:00:00.000Z.\n` +
  "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.";

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function user(id: string, parentId: string | null, text: string) {
  return { type: "message", id, parentId, timestamp: TS, message: { role: "user", content: [{ type: "text", text }], timestamp: MS } };
}

function failed(id: string, parentId: string, errorMessage = KEY_LIMIT_ERROR) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "openrouter",
      model: "example/model-a",
      usage: ZERO_USAGE,
      stopReason: "error",
      timestamp: MS,
      errorMessage,
    },
  };
}

function reply(id: string, parentId: string, text: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-completions",
      provider: "openrouter",
      model: "example/model-a",
      usage: { ...ZERO_USAGE, input: 10, output: 5, totalTokens: 15 },
      stopReason: "stop",
      timestamp: MS,
    },
  };
}

/** What pi writes for an attempt it is about to retry (`_omitRecoveryAttempt`). */
function omit(id: string, parentId: string, targetId: string) {
  return { type: "context_edit", id, parentId, timestamp: TS, targetId, replacement: null };
}

function writeSession(sessionId: string, entries: Array<Record<string, unknown>>): string {
  const dir = resolvePiSessionsRoot();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, piSessionFileName(sessionId, new Date(TS)));
  const header = { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp: TS, cwd: "/tmp/repo" };
  writeFileSync(path, [header, ...entries].map((o) => `${JSON.stringify(o)}\n`).join(""), "utf8");
  return path;
}

const errorRows = (path: string) => parsePiSession(path).filter((m) => m.subtype === "session_error");

describe("pi provider errors on reload", () => {
  it("classifies retries with the pi-ai pi itself runs", () => {
    // The parser imports pi-ai's retry/overflow classifiers directly. Callboard
    // pins pi-ai to the version pi-coding-agent depends on; a bump of one
    // without the other fails here.
    const { resolved, expected } = piAiVersions();
    expect(resolved).toBe(expected);
  });

  it("turns a failed turn into one session_error row, worded like the live error", () => {
    const path = writeSession("s1", [user("u1", null, "please continue"), failed("a1", "u1")]);
    const messages = parsePiSession(path);
    expect(messages).toEqual([
      expect.objectContaining({ role: "user", type: "text", content: "please continue" }),
      { role: "system", type: "system", subtype: "session_error", content: KEY_LIMIT_DISPLAY, timestamp: TS },
    ]);

    // The live run reports the same text, so the frontend sees one error.
    const acc = recordTerminalSignal({}, { type: "message_end", message: failed("a1", "u1").message } as unknown as AgentSessionEvent);
    expect(buildTerminalResult(acc)).toMatchObject({ status: "error", reason: KEY_LIMIT_DISPLAY });
  });

  it("keeps the error of every failed turn, each after its own prompt", () => {
    const path = writeSession("s2", [user("u1", null, "first"), failed("a1", "u1"), user("u2", "a1", "again"), failed("a2", "u2")]);
    const messages = parsePiSession(path);
    expect(messages.map((m) => m.subtype ?? m.content)).toEqual(["first", "session_error", "again", "session_error"]);
  });

  it("shows nothing for an attempt pi retried and recovered from", () => {
    const path = writeSession("s3", [user("u1", null, "hi"), failed("a1", "u1", "503: overloaded"), omit("c1", "a1", "a1"), reply("a2", "c1", "Hello!")]);
    expect(errorRows(path)).toEqual([]);
    expect(parsePiSession(path).map((m) => m.content)).toEqual(["hi", "Hello!"]);
  });

  it("shows only the final failure when every retry failed", () => {
    // Attempts 1 and 2 were retried (omitted); attempt 3 was the last.
    const path = writeSession("s4", [
      user("u1", null, "hi"),
      failed("a1", "u1", "503: overloaded"),
      omit("c1", "a1", "a1"),
      failed("a2", "c1", "503: overloaded"),
      omit("c2", "a2", "a2"),
      failed("a3", "c2"),
    ]);
    expect(errorRows(path).map((m) => m.content)).toEqual([KEY_LIMIT_DISPLAY]);
  });

  it("shows a context overflow whose recovery compaction failed", () => {
    // pi omits the overflowing attempt *before* compacting
    // (`_omitRecoveryAttempt`, then `_runAutoCompaction("overflow")`). The
    // compaction threw, so nothing follows — the turn ended on this error,
    // which the live run reported.
    const overflow =
      "400: " +
      JSON.stringify({ error: { message: "This endpoint's maximum context length is 131072 tokens. However, you requested about 200000 tokens.", code: 400 } });
    const path = writeSession("s9", [user("u1", null, "hi"), failed("a1", "u1", overflow), omit("c1", "a1", "a1")]);
    expect(errorRows(path).map((m) => m.content)).toEqual([
      "400 This endpoint's maximum context length is 131072 tokens. However, you requested about 200000 tokens.",
    ]);
  });

  it("shows nothing for an overflow pi compacted and retried successfully", () => {
    const overflow = "400: " + JSON.stringify({ error: { message: "maximum context length is 131072 tokens", code: 400 } });
    const path = writeSession("s10", [
      user("u1", null, "hi"),
      failed("a1", "u1", overflow),
      omit("c1", "a1", "a1"),
      { type: "compaction", id: "k1", parentId: "c1", timestamp: TS, summary: "earlier work", firstKeptEntryId: "u1", tokensBefore: 200000 },
      reply("a2", "k1", "Done after compacting."),
    ]);
    expect(errorRows(path)).toEqual([]);
  });

  it("stays silent for a run stopped during pi's retry backoff", () => {
    // `_prepareRetry` omits the attempt, then sleeps; a stop during the sleep
    // writes nothing more. The live run clears the error of a stopped run.
    const path = writeSession("s11", [user("u1", null, "hi"), failed("a1", "u1", "503: overloaded"), omit("c1", "a1", "a1")]);
    expect(errorRows(path)).toEqual([]);
  });

  it("shows nothing for an error a later assistant entry superseded, even without an omission", () => {
    const path = writeSession("s5", [user("u1", null, "hi"), failed("a1", "u1"), reply("a2", "a1", "recovered")]);
    expect(errorRows(path)).toEqual([]);
  });

  it("keeps an aborted turn's Interrupted marker and adds no error for it", () => {
    const aborted = failed("a1", "u1", "Request aborted");
    (aborted.message as { stopReason: string }).stopReason = "aborted";
    const path = writeSession("s6", [user("u1", null, "hi"), aborted]);
    expect(parsePiSession(path).map((m) => m.subtype ?? m.content)).toEqual(["hi", "interrupted"]);
  });

  it("falls back to a generic message when pi recorded no errorMessage", () => {
    const entry = failed("a1", "u1");
    delete (entry.message as { errorMessage?: string }).errorMessage;
    const path = writeSession("s7", [user("u1", null, "hi"), entry]);
    expect(errorRows(path).map((m) => m.content)).toEqual(["The model provider returned an error response."]);
  });

  it("puts the row after whatever the failed generation wrote, and carries no usage", () => {
    const entry = failed("a1", "u1", "500: stream broke");
    (entry.message as { content: unknown[] }).content = [{ type: "text", text: "Partial ans" }];
    const path = writeSession("s8", [user("u1", null, "hi"), entry]);
    const messages = parsePiSession(path);
    expect(messages.map((m) => m.subtype ?? m.content)).toEqual(["hi", "Partial ans", "session_error"]);
    // Usage stays on the assistant block — the debug panel's row filter.
    expect(messages[2].usage).toBeUndefined();
    expect(messages[1].stopReason).toBe("error");
  });
});

describe("pi live result across an auto-retry", () => {
  const end = (message: unknown) => ({ type: "message_end", message }) as unknown as AgentSessionEvent;

  it("reports success when a retried attempt recovered", () => {
    // pi emits the failed attempt's message_end before it retries (AgentSession._prepareRetry).
    const acc = {};
    recordTerminalSignal(acc, end(failed("a1", "u1", "503: overloaded").message));
    recordTerminalSignal(acc, { type: "agent_end", willRetry: true, messages: [] } as unknown as AgentSessionEvent);
    recordTerminalSignal(acc, end(reply("a2", "a1", "Hello!").message));
    const result = buildTerminalResult(acc);
    expect(result.status).toBe("success");
    expect(result.reason).toBeUndefined();
  });

  it("reports the final attempt's error when the retries ran out", () => {
    const acc = {};
    recordTerminalSignal(acc, end(failed("a1", "u1", "503: overloaded").message));
    recordTerminalSignal(acc, end(failed("a2", "a1").message));
    expect(buildTerminalResult(acc)).toMatchObject({ status: "error", reason: KEY_LIMIT_DISPLAY });
  });
});
