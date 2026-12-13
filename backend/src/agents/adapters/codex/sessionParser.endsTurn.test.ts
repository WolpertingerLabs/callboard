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

  it("loads a native child whose inherited prefix closes a turn before any message of its own", () => {
    // A native child copies the parent's history in ahead of its own and
    // starts reading at `subagent_history_start_ordinal`. In real rollouts the
    // slice can open on the parent turn's `task_complete`: a turn end with no
    // message before it to mark. That must not throw (the chat would fail to
    // load) or reach back into the skipped prefix.
    const CHILD = "00000000-0000-7000-8000-0000000000c1";
    const ROOT = "00000000-0000-7000-8000-0000000000a1";
    const messages = parse([
      {
        type: "session_meta",
        payload: {
          id: CHILD,
          cwd: "/tmp/repo",
          cli_version: "0.177.3",
          parent_thread_id: ROOT,
          source: { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_path: "/root/mill", agent_nickname: "Pasteur" } } },
          thread_source: "subagent",
          subagent_history_start_ordinal: 3,
        },
      },
      { type: "session_meta", payload: { id: ROOT } },
      reply("The parent's reply, before the child's history starts.", 0), // copied in, skipped
      complete("t0", 0.002, "The parent's reply, before the child's history starts."), // ordinal 3: the slice opens here
      started("t1", 5),
      user("build the mill", 5),
      ...exec("c1", 6),
      reply("Completed the mill structure.", 30),
      complete("t1", 30.01, "Completed the mill structure."),
    ]);
    expect(messages.map((m) => m.content)).toEqual(["build the mill", '{"cmd":"ls"}', "ok", "Completed the mill structure."]);
    expect(messages.filter((m) => m.endsTurn).map((m) => m.content)).toEqual(["Completed the mill structure."]);
  });

  it("leaves an interrupted or replaced turn unflagged: only `task_complete` ends a turn here", () => {
    const aborted = (s: number, reason: string) => ({ type: "event_msg", timestamp: ts(s), payload: { type: "turn_aborted", reason } });
    const interrupted = parse([started("t1", 0), user("go", 0), reply("Looking.", 1), ...exec("c1", 2), aborted(4, "interrupted")]);
    // The interruption shows as its own system row, which never bounds a run anyway.
    expect(interrupted.at(-1)).toMatchObject({ type: "system", subtype: "interrupted" });
    expect(interrupted.some((m) => m.endsTurn)).toBe(false);
    const replaced = parse([started("t1", 0), user("go", 0), reply("Looking.", 1), aborted(2, "replaced"), user("actually, this", 3)]);
    expect(replaced.some((m) => m.endsTurn)).toBe(false);
  });

  it("does not touch the stop reason, which Codex never records", () => {
    const messages = parse([started("t1", 0), user("go", 0), reply("Done.", 1), complete("t1", 1.01, "Done.")]);
    expect(messages.at(-1)).toMatchObject({ content: "Done.", endsTurn: true });
    expect(messages.every((m) => m.stopReason === undefined)).toBe(true);
  });
});
