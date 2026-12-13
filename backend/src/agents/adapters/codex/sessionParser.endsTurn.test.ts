/**
 * `ParsedMessage.endsTurn` from a Codex rollout: set on the last message of a
 * turn, from the turn's own closing `task_complete`, and never otherwise.
 *
 * The frontend's action-group duration refuses a preceding reply that ended
 * its turn as the start of the next run, so the idle time between two tasks
 * (a native child's tasks especially, whose next task opens with a folded
 * NEW_TASK report rather than a prompt) never counts as work. Codex writes no
 * stop reason, so this is the only place that boundary survives the parse.
 * Shapes are the real rollout lines, with identifiers replaced by fakes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCodexRollout } from "./sessionParser.js";

const THREAD_ID = "00000000-0000-7000-8000-0000000000e7";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-ends-turn-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function parse(lines: unknown[]) {
  const p = join(dir, `rollout-2026-12-12T22-45-27-${THREAD_ID}.jsonl`);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
  return parseCodexRollout(p);
}

const ts = (s: number) => new Date(Date.parse("2026-12-13T03:50:00.000Z") + s * 1000).toISOString();
const user = (text: string, s: number) => ({
  type: "response_item",
  timestamp: ts(s),
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});
const reply = (text: string, s: number) => ({
  type: "response_item",
  timestamp: ts(s),
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});
const exec = (id: string, s: number) => [
  { type: "response_item", timestamp: ts(s), payload: { type: "function_call", name: "exec_command", arguments: '{"cmd":"ls"}', call_id: id } },
  { type: "response_item", timestamp: ts(s + 1), payload: { type: "function_call_output", call_id: id, output: "ok" } },
];
const started = (turn: string, s: number) => ({ type: "event_msg", timestamp: ts(s), payload: { type: "task_started", turn_id: turn } });
const complete = (turn: string, s: number, last: string | null) => ({
  type: "event_msg",
  timestamp: ts(s),
  payload: { type: "task_complete", turn_id: turn, last_agent_message: last, error: null },
});

describe("Codex rollout: endsTurn", () => {
  it("marks each turn's last message, and only that one", () => {
    const messages = parse([
      { type: "turn_context", payload: { turn_id: "t1", model: "example-model-1" } },
      started("t1", 0),
      user("build the mill", 0),
      reply("Starting on the structure.", 2),
      ...exec("c1", 3),
      reply("Completed the mill structure.", 120),
      complete("t1", 120.01, "Completed the mill structure."),
      // The next task, minutes later.
      { type: "turn_context", payload: { turn_id: "t2", model: "example-model-1" } },
      started("t2", 279),
      user("now the yard", 279),
      ...exec("c2", 285),
      reply("Polished the yard.", 300),
      complete("t2", 300.01, "Polished the yard."),
    ]);
    const marked = messages.filter((m) => m.endsTurn).map((m) => m.content);
    expect(marked).toEqual(["Completed the mill structure.", "Polished the yard."]);
    // Mid-turn text before a tool call is not marked.
    expect(messages.find((m) => m.content === "Starting on the structure.")?.endsTurn).toBeUndefined();
  });

  it("marks nothing in a turn still running (no task_complete yet)", () => {
    const messages = parse([started("t1", 0), user("go", 0), reply("Looking.", 1), ...exec("c1", 2)]);
    expect(messages.some((m) => m.endsTurn)).toBe(false);
  });

  it("does not touch the stop reason, which Codex never records", () => {
    const messages = parse([started("t1", 0), user("go", 0), reply("Done.", 1), complete("t1", 1.01, "Done.")]);
    expect(messages.at(-1)).toMatchObject({ content: "Done.", endsTurn: true });
    expect(messages.every((m) => m.stopReason === undefined)).toBe(true);
  });
});
