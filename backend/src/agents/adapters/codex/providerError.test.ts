/**
 * A Codex turn that failed at the provider shows one error — live and on
 * reload — and a reconnect the CLI recovered from shows none.
 *
 * Shapes are the real ones (`codex exec --experimental-json` events, and the
 * rollout's closing `task_complete`), with every identifier replaced by a fake.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ThreadEvent } from "@openai/codex-sdk";
import { isReconnectNotice, translateCodexEvents } from "./messageAdapter.js";
import { parseCodexRollout } from "./sessionParser.js";
import { CODEX_MODEL_NOT_FOUND_HEADLINE } from "./modelNotFound.js";
import type { AgentEvent } from "../../ports/events.js";
import { isStreamErrorPersisted } from "shared/types/providerError.js";

const THREAD_ID = "00000000-0000-7000-8000-000000000001";
const CAUSE =
  "unexpected status 403 Forbidden: body{font-family:Arial,Helvetica,sans-serif}.container{align-items:center;display:flex;flex-direction:column;height:100%;justify-content:center;width:100%}@keyframes enlarge-appear{0%{opacity:0;trans…, url: https://openrouter.ai/api/v1/responses, cf-ray: 0000000000000000-XXX";
const CAUSE_DISPLAY = "unexpected status 403 Forbidden: (HTML error page omitted), url: https://openrouter.ai/api/v1/responses, cf-ray: 0000000000000000-XXX";
const MODEL_NOT_FOUND = JSON.stringify({
  type: "error",
  status: 400,
  error: {
    type: "invalid_request_error",
    message: "The 'example-model-9' model is not supported when using Codex with a ChatGPT account.",
    code: "model_not_found",
    subreason: "model_not_in_accessible_catalog",
  },
});

const reconnect = (n: number): ThreadEvent => ({ type: "error", message: `Reconnecting... ${n}/5 (${CAUSE})` });

async function collect(events: ThreadEvent[], ctx = {}): Promise<AgentEvent[]> {
  async function* gen(): AsyncGenerator<ThreadEvent> {
    for (const e of events) yield e;
  }
  const out: AgentEvent[] = [];
  for await (const ev of translateCodexEvents(gen(), ctx)) out.push(ev);
  return out;
}

const results = (events: AgentEvent[]) => events.filter((e): e is AgentEvent & { type: "result" } => e.type === "result");

describe("Codex live: reconnect notices", () => {
  it("recognises the CLI's retry notice and nothing else", () => {
    expect(isReconnectNotice(reconnect(1))).toBe(true);
    expect(isReconnectNotice({ type: "error", message: CAUSE })).toBe(false);
    expect(isReconnectNotice({ type: "error", message: "Reconnecting is not possible" })).toBe(false);
    expect(isReconnectNotice({ type: "turn.failed", error: { message: "Reconnecting... 1/5" } })).toBe(false);
  });

  it("a recovered reconnect ends the turn as a success, with no error", async () => {
    const events = await collect([
      { type: "thread.started", thread_id: THREAD_ID },
      { type: "turn.started" },
      reconnect(1),
      reconnect(2),
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "Done." } },
      { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } } as ThreadEvent,
    ]);
    expect(results(events)).toEqual([expect.objectContaining({ status: "success" })]);
    // Each notice still rides along, non-terminally, with the markup dropped.
    const notices = events.filter((e) => e.type === "adapter_specific" && (e.payload as { kind?: string }).kind === "reconnecting");
    expect(notices).toHaveLength(2);
    expect((notices[0] as { payload: { message: string } }).payload.message).toBe(`Reconnecting... 1/5 (${CAUSE_DISPLAY})`);
  });

  it("exhausted reconnects end the turn with exactly one error, the final cause", async () => {
    const events = await collect([
      { type: "thread.started", thread_id: THREAD_ID },
      { type: "turn.started" },
      reconnect(1),
      reconnect(2),
      reconnect(3),
      reconnect(4),
      reconnect(5),
      { type: "error", message: CAUSE },
      { type: "turn.failed", error: { message: CAUSE } },
    ]);
    expect(results(events)).toEqual([{ type: "result", status: "error", reason: CAUSE_DISPLAY }]);
  });

  it("keeps the model-not-found guidance as the one error", async () => {
    const events = await collect(
      [
        { type: "error", message: MODEL_NOT_FOUND },
        { type: "turn.failed", error: { message: MODEL_NOT_FOUND } },
      ],
      { requestedModel: "example-model-9" },
    );
    const only = results(events);
    expect(only).toHaveLength(1);
    expect(only[0].reason).toMatch(new RegExp(`^${CODEX_MODEL_NOT_FOUND_HEADLINE}`));
  });
});

describe("Codex reload: task_complete.error", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codex-provider-error-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(lines: unknown[]): string {
    const p = join(dir, `rollout-2026-11-28T03-00-01-${THREAD_ID}.jsonl`);
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
    return p;
  }

  const userLine = (text: string, ts: string) => ({
    type: "response_item",
    timestamp: ts,
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
  const taskComplete = (ts: string, error: unknown, lastAgentMessage: string | null = null) => ({
    type: "event_msg",
    timestamp: ts,
    payload: { type: "task_complete", turn_id: "t1", last_agent_message: lastAgentMessage, error },
  });

  it("projects a failed turn's error as one session_error row, worded like the live error", async () => {
    const p = write([
      { type: "turn_context", payload: { turn_id: "t1", model: "example-model-1" } },
      userLine("consolidate memory", "2026-11-28T08:00:01.000Z"),
      taskComplete("2026-11-28T08:00:09.000Z", { message: CAUSE }),
    ]);
    const messages = parseCodexRollout(p);
    expect(messages).toEqual([
      { role: "user", type: "text", content: "consolidate memory", timestamp: "2026-11-28T08:00:01.000Z" },
      // The turn's last message, so it carries the turn end (sessionParser.endsTurn.test.ts).
      { role: "system", type: "system", subtype: "session_error", content: CAUSE_DISPLAY, timestamp: "2026-11-28T08:00:09.000Z", endsTurn: true },
    ]);
    // Same text the live run reported for the same failure.
    const live = results(await collect([{ type: "error", message: CAUSE }]));
    expect(live[0].reason).toBe(messages[1].content);
  });

  it("adds nothing for a turn that completed", () => {
    const p = write([
      userLine("hi", "2026-11-28T08:00:01.000Z"),
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello" }] } },
      taskComplete("2026-11-28T08:00:02.000Z", null, "Hello"),
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t2", last_agent_message: "x" } },
    ]);
    expect(parseCodexRollout(p).some((m) => m.subtype === "session_error")).toBe(false);
  });

  it("gives the guidance when the CLI classified the failure but recorded OpenAI's plain message", () => {
    const p = write([
      { type: "turn_context", payload: { turn_id: "t1", model: "example-model-9" } },
      userLine("hi", "2026-11-28T08:00:01.000Z"),
      taskComplete("2026-11-28T08:00:02.000Z", {
        message: "The 'example-model-9' model is not supported when using Codex with a ChatGPT account.",
        codex_error_info: "model_not_found",
      }),
    ]);
    const [row] = parseCodexRollout(p).filter((m) => m.subtype === "session_error");
    expect(row.content).toMatch(new RegExp(`^${CODEX_MODEL_NOT_FOUND_HEADLINE}: \`example-model-9\``));
  });

  it("keeps an unclassified plain message as it is", () => {
    const p = write([
      userLine("hi", "2026-11-28T08:00:01.000Z"),
      taskComplete("2026-11-28T08:00:02.000Z", { message: "stream disconnected", codex_error_info: "other" }),
    ]);
    expect(
      parseCodexRollout(p)
        .filter((m) => m.subtype === "session_error")
        .map((m) => m.content),
    ).toEqual(["stream disconnected"]);
  });

  it("turns a model-not-found failure into the actionable guidance, naming the turn's model", () => {
    const p = write([
      { type: "turn_context", payload: { turn_id: "t1", model: "example-model-9" } },
      userLine("hi", "2026-11-28T08:00:01.000Z"),
      taskComplete("2026-11-28T08:00:02.000Z", { message: MODEL_NOT_FOUND }),
    ]);
    const [row] = parseCodexRollout(p).filter((m) => m.subtype === "session_error");
    expect(row.content).toMatch(new RegExp(`^${CODEX_MODEL_NOT_FOUND_HEADLINE}: \`example-model-9\``));
    expect(row.content).toContain("OpenAI said: The 'example-model-9' model is not supported");
  });
});

describe("Codex model-not-found: one error, live and on reload (S1)", () => {
  // The CLI classifies the failure itself and reports only OpenAI's sentence —
  // on the live events and in the rollout. Only the rollout carries
  // `codex_error_info`, so both sides must work from the sentence.
  const PLAIN = "The 'example-model-9' model is not supported when using Codex with a ChatGPT account.";
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codex-s1-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function liveReason(ctx: Record<string, unknown>, message = PLAIN): Promise<string> {
    const events = await collect(
      [
        { type: "error", message },
        { type: "turn.failed", error: { message } },
      ],
      ctx,
    );
    const only = results(events);
    expect(only).toHaveLength(1);
    return only[0].reason!;
  }

  function reloadedRows(message = PLAIN) {
    const p = join(dir, `rollout-2026-11-28T03-00-01-${THREAD_ID}.jsonl`);
    const lines = [
      { type: "turn_context", payload: { turn_id: "t1", model: "example-model-9" } },
      {
        type: "response_item",
        timestamp: "2026-11-28T08:00:01.000Z",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      },
      {
        type: "event_msg",
        timestamp: "2026-11-28T08:00:02.000Z",
        payload: { type: "task_complete", turn_id: "t1", last_agent_message: null, error: { message, codex_error_info: "model_not_found" } },
      },
    ];
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
    return parseCodexRollout(p);
  }

  it("gives the live run and the reload the same guidance from the plain sentence", async () => {
    const live = await liveReason({ requestedModel: "example-model-9" });
    const rows = reloadedRows();
    const row = rows.find((m) => m.subtype === "session_error")!;
    expect(live).toMatch(new RegExp(`^${CODEX_MODEL_NOT_FOUND_HEADLINE}: \`example-model-9\` is not in the model catalog`));
    // Same context on both sides → identical text.
    expect(row.content).toBe(live);
    expect(isStreamErrorPersisted(rows, live)).toBe(true);
  });

  it("is still one error when the live run knew more context than the reload (CLI version, no model set)", async () => {
    const live = await liveReason({ codexVersion: "1.2.3" });
    const rows = reloadedRows();
    expect(rows.find((m) => m.subtype === "session_error")!.content).not.toBe(live);
    // The page sees the persisted row as this run's error and adds no second bubble.
    expect(isStreamErrorPersisted(rows, live)).toBe(true);
  });

  it("keeps the not-found advice when the body has an explicit bare model_not_found code", async () => {
    // 31 real rollouts: OpenAI's JSON with `code: "model_not_found"` and no
    // subreason, whose message is the same sentence. The code decides — check
    // the name and the account's access — not the sentence.
    const coded = JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: PLAIN, code: "model_not_found" } });
    const live = await liveReason({ requestedModel: "example-model-9" }, coded);
    const rows = reloadedRows(coded);
    const row = rows.find((m) => m.subtype === "session_error")!;
    expect(live).toContain("was not found, or this account can't use it");
    expect(live).toContain("Check the model name for typos, and that this account or API key has access to this model.");
    expect(live).not.toContain("Update Callboard");
    expect(row.content).toBe(live);
    expect(isStreamErrorPersisted(rows, live)).toBe(true);
  });

  it("keeps the catalog advice when the body names the catalog subreason", async () => {
    const coded = JSON.stringify({
      type: "error",
      status: 400,
      error: { type: "invalid_request_error", message: PLAIN, code: "model_not_found", subreason: "model_not_in_accessible_catalog" },
    });
    const live = await liveReason({ requestedModel: "example-model-9" }, coded);
    const row = reloadedRows(coded).find((m) => m.subtype === "session_error")!;
    expect(live).toContain("Update Callboard");
    expect(row.content).toBe(live);
  });
});
