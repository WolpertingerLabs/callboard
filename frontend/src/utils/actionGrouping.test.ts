import { describe, expect, it } from "vitest";
import type { ParsedMessage } from "shared";
import { COMPRESSION_SUMMARY_HEADINGS } from "shared/types/rerun.js";
import { SPAN_BOUND_MAX_MS, groupAgentActions, groupKeysByIndex, isAlwaysVisible, liveGroupIndex, type ActionGroup, type TimelineItem } from "./actionGrouping";
import { CONTINUE_PROMPT } from "./continueAfterInterrupt";
import { groupToolMessages, type DisplayItem } from "./toolGrouping";
import { collectChatRenders } from "./chatRenders";
import { findLatestTaskListIndex } from "./taskListNav";
import { starKeysByIndex } from "./starredMessages";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

let n = 0;
function call(toolName: string, input: unknown, result: unknown | null, s = 0, extra: Partial<ParsedMessage> = {}): ParsedMessage[] {
  const id = `c${++n}`;
  const use: ParsedMessage = { type: "tool_use", role: "assistant", toolUseId: id, toolName, content: JSON.stringify(input), timestamp: at(s) };
  if (result === null) return [use];
  return [
    use,
    {
      type: "tool_result",
      role: "user",
      toolUseId: id,
      content: typeof result === "string" ? result : JSON.stringify(result),
      timestamp: at(s + 1),
      ...extra,
    },
  ];
}
const text = (content: string, role: "user" | "assistant" = "assistant", s = 0, extra: Partial<ParsedMessage> = {}): ParsedMessage => ({
  type: "text",
  role,
  content,
  timestamp: at(s),
  ...extra,
});
const thinking = (s = 0, content = ""): ParsedMessage => ({ type: "thinking", role: "assistant", content, timestamp: at(s) });
const system = (subtype: string, content = subtype): ParsedMessage => ({ type: "system", role: "system", subtype, content, timestamp: at(0) });

const agentReport = (kind: string, s = 0): ParsedMessage => ({
  type: "system",
  role: "system",
  subtype: "agent_message",
  content: "Done: assets built.",
  timestamp: at(s),
  collaboration: { kind, author: "/root/web_assets", recipient: "/root" },
});

const renderFile = {
  type: "render_file",
  file_path: "/tmp/out/shot.png",
  media_type: "image",
  mime_type: "image/png",
  display_mode: "inline",
  file_size: 10,
};
const todos = { todos: [{ content: "A", status: "in_progress", activeForm: "Doing A" }] };
const questions = { questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] };

const timeline = (messages: ParsedMessage[]) => groupAgentActions(groupToolMessages(messages));
const groups = (items: TimelineItem[]) => items.filter((i): i is ActionGroup => i.kind === "action_group");
/** Compact shape: "G<count>" for a group, the message type for anything else. */
const shape = (items: TimelineItem[]) =>
  items.map((i) => (i.kind === "action_group" ? `G${i.items.length}` : i.kind === "tool_group" ? `tool:${i.toolUse.toolName}` : i.message.type));

describe("isAlwaysVisible", () => {
  const items = (messages: ParsedMessage[]) => groupToolMessages(messages);
  const one = (messages: ParsedMessage[]): DisplayItem => items(messages)[0];

  it.each([
    ["user text", [text("hi", "user")]],
    ["assistant text", [text("hi")]],
    ["team text", [text("hi", "assistant", 0, { teamName: "red" })]],
    ["compaction summary", [text("summary", "user", 0, { isCompactSummary: true })]],
    ["interrupted", [system("interrupted")]],
    ["compact boundary", [system("compact_boundary")]],
    ["session error", [system("session_error")]],
    ["background task", [system("background_task")]],
    ["callboard notice", [system("callboard_notice")]],
    ["synthetic API error", [text("API Error: 500", "assistant", 0, { model: "<synthetic>" })]],
    ["render_file", call("mcp__callboard-tools__render_file", {}, renderFile)],
    ["render_file (codex name)", call("callboard-tools__render_file", {}, renderFile)],
    ["create_canvas", call("create_canvas", {}, { type: "render_canvas", canvas_id: "b", version: 1, name: "B", content_type: "html" })],
    ["TodoWrite, still open", call("TodoWrite", todos, null)],
    ["update_plan", call("update_plan", { plan: [{ step: "A", status: "pending" }] }, "ok")],
    ["AskUserQuestion, unanswered", call("AskUserQuestion", questions, null)],
    ["Read on a PNG", call("Read", { file_path: "/a.png" }, "image", 0, { imageIds: ["img1"] })],
    ["Read on a screenshot, still pending", call("Read", { file_path: "/tmp/shot.PNG" }, null)],
    ["Read on a JPEG, still pending", call("Read", { file_path: "/tmp/a.jpeg" }, null)],
    ["render_file, still pending", call("render_file", {}, null)],
    ["render_artifact (Claude MCP name), still pending", call("mcp__callboard-tools__render_artifact", {}, null)],
    ["create_canvas (Codex name), still pending", call("callboard-tools__create_canvas", {}, null)],
    ["update_canvas (native namespace), still pending", [{ ...call("update_canvas", {}, null)[0], toolNamespace: "mcp__callboard_ui" }]],
  ])("%s is visible", (_label, messages) => {
    expect(isAlwaysVisible(one(messages))).toBe(true);
  });

  it.each([
    ["Bash", call("Bash", { command: "ls" }, "out")],
    ["running Bash", call("Bash", { command: "ls" }, null)],
    ["Codex exec", call("exec", { cmd: "ls" }, "out")],
    ["MCP tool", call("mcp__github__list", {}, "[]")],
    ["Read of a source file, still pending", call("Read", { file_path: "/a.ts" }, null)],
    ["MCP tool named Read, still pending", call("mcp__other__Read", { file_path: "/a.png" }, null)],
    ["Read of a PNG that returned no image", call("Read", { file_path: "/a.png" }, "missing")],
    ["render_file from a foreign MCP server, still pending", call("mcp__other__render_file", {}, null)],
    ["render_file that failed", call("render_file", {}, { isError: true })],
    ["sub-agent report (agent_message)", [agentReport("FINAL_ANSWER")]],
    ["encrypted thinking", [thinking()]],
    ["readable thinking", [thinking(0, "hmm")]],
    ["orphan tool result", [{ type: "tool_result", role: "user", content: "x", toolUseId: "zz" } as ParsedMessage]],
  ])("%s folds", (_label, messages) => {
    expect(isAlwaysVisible(one(messages))).toBe(false);
  });

  it("keeps an orphan result with images visible", () => {
    expect(isAlwaysVisible(one([{ type: "tool_result", role: "user", content: "x", toolUseId: "zz", imageIds: ["i"] }]))).toBe(true);
  });
});

describe("groupAgentActions", () => {
  it("folds each run between visible items, including one-item runs", () => {
    const items = timeline([
      text("do it", "user"),
      thinking(1),
      ...call("Bash", { command: "ls" }, "out", 2),
      text("looked"),
      ...call("Read", { file_path: "/a" }, "a", 5),
      text("done"),
    ]);
    expect(shape(items)).toEqual(["text", "G2", "text", "G1", "text"]);
  });

  it("lets renders, questions and task lists split a run", () => {
    const items = timeline([
      ...call("Bash", {}, "x", 1),
      ...call("render_file", {}, renderFile, 2),
      ...call("Bash", {}, "x", 3),
      ...call("TodoWrite", todos, "ok", 4),
      ...call("Bash", {}, "x", 5),
      ...call("AskUserQuestion", questions, null, 6),
    ]);
    expect(shape(items)).toEqual(["G1", "tool:render_file", "G1", "tool:TodoWrite", "G1", "tool:AskUserQuestion"]);
  });

  it("summarises a Claude-shaped run: alternating encrypted thinking and tools", () => {
    const [group] = groups(
      timeline([
        text("go", "user"),
        thinking(0),
        ...call("Bash", { command: "a", description: "Inspect" }, "x", 1),
        thinking(2),
        ...call("Read", { file_path: "/a" }, "x", 3),
        thinking(4),
        ...call("Bash", { command: "b" }, "x", 5),
      ]),
    );
    expect(group.stats).toMatchObject({ actions: 3, thinking: 3, startMs: T0, lastMs: T0 + 6000, running: null, backgroundPending: 0 });
    expect(group.stats.byTool).toEqual([
      ["Bash", 2],
      ["Read", 1],
    ]);
  });

  it("summarises a Codex-shaped run: a long run of exec with no thinking", () => {
    const messages = [text("go", "user")];
    for (let i = 0; i < 9; i++) messages.push(...call("exec", { cmd: `ls ${i}` }, "x", i * 20));
    const [group] = groups(timeline(messages));
    expect(group.stats).toMatchObject({ actions: 9, thinking: 0, startMs: T0, lastMs: T0 + 161_000 });
    expect(group.stats.byTool).toEqual([["exec", 9]]);
  });

  it("keeps a Codex sub-agent's report inside the run, beside the collaboration call", () => {
    const items = timeline([
      text("build the site", "user", 0),
      ...call("exec", { cmd: "ls" }, "out", 1),
      ...call("collaboration.followup_task", { task_name: "web_assets" }, "queued", 3),
      agentReport("FINAL_ANSWER", 40),
      ...call("exec", { cmd: "npm run build" }, "built", 41),
      text("built", "assistant", 50),
    ]);
    expect(shape(items)).toEqual(["text", "G4", "text"]);
    const [group] = groups(items);
    expect(group.stats).toMatchObject({ actions: 3, thinking: 0, agentReports: 1, startMs: T0 + 1000, lastMs: T0 + 42_000 });
    expect(group.stats.byTool[0]).toEqual(["exec", 2]);
  });

  it("names the newest unanswered call as running", () => {
    const messages = [...call("Bash", {}, "x", 0), ...call("Read", {}, null, 2)];
    const [group] = groups(timeline(messages));
    expect(group.stats.running?.toolUse.toolName).toBe("Read");
  });

  it("skips unparsable timestamps rather than treating them as zero", () => {
    const messages = call("Bash", {}, "x", 10);
    messages[1] = { ...messages[1], timestamp: "not a date" };
    const [group] = groups(timeline([...messages, { ...thinking(), timestamp: undefined }]));
    expect(group.stats).toMatchObject({ startMs: T0 + 10_000, lastMs: T0 + 10_000, timestamps: 1 });
  });

  it("counts background tasks still pending", () => {
    const messages = [...call("Bash", { command: "x", run_in_background: true }, "started", 0, { backgroundTaskId: "bg1" })];
    const items = groupToolMessages(messages);
    expect(groups(groupAgentActions(items, new Set(["bg1"])))[0].stats.backgroundPending).toBe(1);
    expect(groups(groupAgentActions(items, null))[0].stats.backgroundPending).toBe(0);
  });

  it("keeps keys stable as the run grows and as older messages load above", () => {
    const head = [text("first", "user", 0), ...call("Bash", {}, "x", 1), text("mid", "assistant", 3)];
    const tail = [thinking(4), ...call("Read", {}, "x", 5)];
    const before = groups(timeline([...head, ...tail])).map((g) => g.key);
    const appended = groups(timeline([...head, ...tail, ...call("Grep", {}, "x", 7)])).map((g) => g.key);
    const prepended = groups(timeline([text("older", "user", -10), ...call("Bash", {}, "x", -9), ...head, ...tail])).map((g) => g.key);
    expect(appended).toEqual(before);
    expect(prepended.slice(1)).toEqual(before);
    // A thinking-led group is keyed by its stamp, a tool-led one by the call id.
    expect(before[0]).toMatch(/^t:c\d+$/);
    expect(before[1]).toBe(`${at(4)}#thinking`);
  });

  it("disambiguates two runs that would share a key", () => {
    const keys = groups(timeline([thinking(1), text("a"), thinking(1)])).map((g) => g.key);
    expect(new Set(keys).size).toBe(2);
  });

  it("falls back to the index for a first item with no id and no stamp", () => {
    const [group] = groups(timeline([text("a"), { type: "thinking", role: "assistant", content: "" }]));
    expect(group.key).toBe("i1");
    expect(group.firstIndex).toBe(1);
  });

  it("maps every folded index, call and result, to its group", () => {
    const items = timeline([text("a"), ...call("Bash", {}, "x", 1), thinking(2)]);
    const [group] = groups(items);
    expect([...groupKeysByIndex(items).entries()]).toEqual([
      [1, group.key],
      [2, group.key],
      [3, group.key],
    ]);
  });
});

describe("a pending image or render does not split the run when it lands", () => {
  it("keeps the row visible before and after its result, and every key in place", () => {
    const head = [text("go", "user", 0), ...call("Bash", {}, "x", 1)];
    const [use, result] = call("Read", { file_path: "/tmp/screenshot.png" }, "image", 3, { imageIds: ["img"] });
    const tail = call("Bash", {}, "x", 5);
    const pending = timeline([...head, use]);
    const landed = timeline([...head, use, result, ...tail]);
    expect(shape(pending)).toEqual(["text", "G1", "tool:Read"]);
    expect(shape(landed)).toEqual(["text", "G1", "tool:Read", "G1"]);
    expect(groups(landed)[0].key).toBe(groups(pending)[0].key);
  });

  it("marks the tail of a run split by visible tool rows as continuing the run's first group", () => {
    const items = timeline([
      text("go", "user", 0),
      ...call("Bash", {}, "x", 1),
      ...call("Read", { file_path: "/a.png" }, "img", 2, { imageIds: ["i1"] }),
      ...call("Bash", {}, "x", 3),
      ...call("render_file", {}, renderFile, 4),
      ...call("Bash", {}, "x", 5),
      text("look", "assistant", 6),
      ...call("Bash", {}, "x", 7),
    ]);
    const [a, b, c, d] = groups(items);
    expect(a.inheritsFrom).toBeUndefined();
    expect(b.inheritsFrom).toBe(a.key);
    expect(c.inheritsFrom).toBe(a.key);
    // Text ends the run: a new run starts fresh.
    expect(d.inheritsFrom).toBeUndefined();
  });
});

describe("duration bounds: the rows either side of a run", () => {
  // A run of one Bash call (stamps 10s and 11s) between `before` and `after`.
  const span = (before: ParsedMessage[], after: ParsedMessage[]) => {
    const [group] = groups(timeline([...before, ...call("Bash", {}, "x", 10), ...after]));
    return { start: group.stats.spanStartMs === null ? null : (group.stats.spanStartMs - T0) / 1000, ms: group.stats.spanMs };
  };
  const reply = (s: number, extra: Partial<ParsedMessage> = {}) => text("done", "assistant", s, extra);
  const CAP_S = SPAN_BOUND_MAX_MS / 1000;

  it("keeps the run's own span with no neighbours", () => {
    expect(span([], [])).toEqual({ start: 10, ms: 1000 });
  });

  describe("start", () => {
    it.each([
      ["a user prompt", text("go", "user", 4)],
      ["a slash command", text("/review", "user", 4, { isBuiltInCommand: true })],
      ["a user prompt with only images", text("", "user", 4, { imageIds: ["i"] })],
      ["the agent's text before a tool call", reply(4, { stopReason: "tool_use" })],
      ["the agent's text with no stop reason", reply(4)],
    ])("counts from %s", (_label, prev) => {
      expect(span([prev], [])).toEqual({ start: 4, ms: 7000 });
    });

    it.each([
      ["a compaction summary", text("summary", "user", 4, { isCompactSummary: true })],
      ["a compression summary", text(`${COMPRESSION_SUMMARY_HEADINGS.before}\n…`, "user", 4)],
      ["a local command's output (flagged)", text("<local-command-stdout>ok</local-command-stdout>", "user", 4, { isCommandOutput: true })],
      // The flag alone, on text the text check doesn't recognise: the parser's word is enough.
      ["a row the parser flagged as command output", text("(unprojected command envelope)", "user", 4, { isCommandOutput: true })],
      ["a sub-agent's opening brief", text("You are a research helper. Find …", "user", 4, { teamName: "red" })],
      ["a local command's output (by text)", text("<local-command-stdout>ok</local-command-stdout>", "user", 4)],
      ["a handoff preamble", text('<conversation_handoff from="claude">…</conversation_handoff>', "user", 4)],
      ["the Continue prompt", text(CONTINUE_PROMPT, "user", 4)],
      ["a reply that ended its turn (a hidden prompt follows)", reply(4, { stopReason: "end_turn" })],
      ["a reply that ended a Codex turn (no stop reason; the next task opens with a folded report)", reply(4, { endsTurn: true })],
      ["a sub-agent's text", reply(4, { teamName: "red" })],
      ["a synthetic API error", text("API Error: 500 overloaded", "assistant", 4, { model: "<synthetic>" })],
      ["a system row", { ...system("interrupted"), timestamp: at(4) }],
      ["a background task notice", { ...system("background_task"), timestamp: at(4) }],
      ["a visible tool row", call("TodoWrite", todos, "ok", 4)[0]],
    ])("ignores %s", (_label, prev) => {
      const before = prev.type === "tool_use" ? call("TodoWrite", todos, "ok", 4) : [prev];
      expect(span(before, [])).toEqual({ start: 10, ms: 1000 });
    });

    it("ignores a prompt stamped after the run began, or unparseably", () => {
      expect(span([text("go", "user", 12)], [])).toEqual({ start: 10, ms: 1000 });
      expect(span([{ ...text("go", "user"), timestamp: "nope" }], [])).toEqual({ start: 10, ms: 1000 });
      expect(span([{ ...text("go", "user"), timestamp: undefined }], [])).toEqual({ start: 10, ms: 1000 });
    });

    it("takes a prompt up to the cap before the run, and ignores one further away", () => {
      expect(span([text("go", "user", 10 - CAP_S)], [])).toEqual({ start: 10 - CAP_S, ms: (CAP_S + 1) * 1000 });
      expect(span([text("go", "user", 10 - CAP_S - 1)], [])).toEqual({ start: 10, ms: 1000 });
    });
  });

  describe("end", () => {
    it("ends at the agent's next text", () => {
      expect(span([], [reply(15)])).toEqual({ start: 10, ms: 5000 });
    });

    it("ends at a visible tool row's call, not its result", () => {
      expect(span([], call("render_file", {}, renderFile, 14))).toEqual({ start: 10, ms: 4000 });
      expect(span([], call("Read", { file_path: "/a.png" }, "img", 14, { imageIds: ["i"] }))).toEqual({ start: 10, ms: 4000 });
      // A question's result is the user's answer, which can come much later.
      const [ask, answer] = call("AskUserQuestion", questions, "A", 14);
      expect(span([], [ask, { ...answer, timestamp: at(3000) }])).toEqual({ start: 10, ms: 4000 });
    });

    it.each([
      ["a user message", text("stop", "user", 15)],
      ["a system row", { ...system("interrupted"), timestamp: at(15) }],
      ["a synthetic API error", text("API Error: 500 overloaded", "assistant", 15, { model: "<synthetic>" })],
      ["a sub-agent's text", reply(15, { teamName: "red" })],
    ])("ignores %s", (_label, next) => {
      expect(span([], [next])).toEqual({ start: 10, ms: 1000 });
    });

    it("ignores a reply stamped before the run's last stamp, or unparseably", () => {
      expect(span([], [reply(10.5)])).toEqual({ start: 10, ms: 1000 });
      expect(span([], [{ ...reply(0), timestamp: "nope" }])).toEqual({ start: 10, ms: 1000 });
    });

    it("takes a reply up to the cap after the run, and ignores one further away", () => {
      expect(span([], [reply(11 + CAP_S)])).toEqual({ start: 10, ms: (CAP_S + 1) * 1000 });
      expect(span([], [reply(12 + CAP_S)])).toEqual({ start: 10, ms: 1000 });
    });
  });

  it("does not count the idle time between a Codex native child's tasks", () => {
    // Task 1 ends with its reply and `task_complete` (endsTurn); task 2 opens
    // minutes later with a NEW_TASK report, which folds into task 2's run.
    const [group] = groups(timeline([reply(0, { endsTurn: true }), agentReport("NEW_TASK", 159), ...call("exec", { cmd: "ls" }, "x", 160), reply(170)]));
    expect(group.stats).toMatchObject({ spanStartMs: T0 + 159_000, spanMs: 11_000 });
  });

  it("widens both ends at once", () => {
    expect(span([text("go", "user", 2)], [reply(20)])).toEqual({ start: 2, ms: 18_000 });
  });

  it("gives a one-stamp run a duration once a bound joins it", () => {
    const one = (before: ParsedMessage[], after: ParsedMessage[]) => groups(timeline([...before, thinking(10), ...after]))[0].stats;
    expect(one([], [])).toMatchObject({ spanStartMs: T0 + 10_000, spanMs: null });
    expect(one([text("go", "user", 7)], [])).toMatchObject({ spanStartMs: T0 + 7000, spanMs: 3000 });
    expect(one([], [reply(12)])).toMatchObject({ spanStartMs: T0 + 10_000, spanMs: 2000 });
    // A bound on the run's own stamp adds no second point.
    expect(one([text("go", "user", 10)], [])).toMatchObject({ spanMs: null });
  });

  it("has no span for a run with no stamps of its own, whatever surrounds it", () => {
    const stats = groups(timeline([text("go", "user", 1), { type: "thinking", role: "assistant", content: "" }, reply(5)]))[0].stats;
    expect(stats).toMatchObject({ startMs: null, spanStartMs: null, spanMs: null });
  });

  it("starts a live run's clock at the prompt; it has no end bound yet", () => {
    const items = timeline([text("go", "user", 3), ...call("Bash", {}, "x", 10), ...call("Read", {}, null, 12)]);
    expect(liveGroupIndex(items, true, 0)).toBe(1);
    expect(groups(items)[0].stats).toMatchObject({ spanStartMs: T0 + 3000, spanMs: 9000, startMs: T0 + 10_000, lastMs: T0 + 12_000 });
  });

  it("bounds each run of a split turn by its own neighbours", () => {
    const [a, b] = groups(
      timeline([text("go", "user", 0), ...call("Bash", {}, "x", 2), ...call("render_file", {}, renderFile, 5), ...call("Bash", {}, "x", 8), reply(12)]),
    );
    // Before the render: the prompt to the render's call.
    expect(a.stats).toMatchObject({ spanStartMs: T0, spanMs: 5000 });
    // After it: a tool row gives no start, so from the run's own first stamp to the reply.
    expect(b.stats).toMatchObject({ spanStartMs: T0 + 8000, spanMs: 4000 });
  });
});

describe("liveGroupIndex", () => {
  const items = timeline([text("go", "user", 0), ...call("Bash", {}, null, 1)]);
  it("is the trailing group while streaming", () => {
    expect(liveGroupIndex(items, true, 0)).toBe(1);
  });
  it("is none when not streaming, when text is last, or while the user's new message is in flight", () => {
    expect(liveGroupIndex(items, false, 0)).toBe(-1);
    expect(liveGroupIndex(timeline([...call("Bash", {}, "x", 0), text("done", "assistant", 1)]), true, 0)).toBe(-1);
    expect(liveGroupIndex(items, true, 1)).toBe(-1);
  });
});

describe("jump targets never land inside a fold", () => {
  // Every navigation target the transcript offers must be a visible row, so a
  // future target that points into a fold fails here rather than silently
  // scrolling nowhere.
  const messages: ParsedMessage[] = [
    text("start", "user", 0),
    thinking(1),
    ...call("Bash", {}, "x", 2),
    ...call(
      "mcp__callboard-tools__render_artifact",
      {},
      { type: "render_artifact", artifact_id: "a", version: 1, name: "A", content_type: "html", storage_access: "none" },
      3,
    ),
    ...call("render_file", {}, { ...renderFile, media_type: "pdf", mime_type: "application/pdf", file_path: "/a.pdf" }, 4),
    ...call("TodoWrite", todos, "ok", 5),
    ...call("Read", {}, "x", 6),
    text("reply", "assistant", 7),
    text("more", "user", 8),
  ];
  const items = timeline(messages);
  const folded = groupKeysByIndex(items);

  it("covers user messages, stars, renders and the latest task list", () => {
    const targets = [
      ...messages.flatMap((m, i) => (m.role === "user" && m.type === "text" ? [i] : [])),
      ...starKeysByIndex(messages).keys(),
      ...collectChatRenders(groupToolMessages(messages)).map((r) => r.index),
      findLatestTaskListIndex(messages),
    ];
    expect(targets.length).toBeGreaterThan(5);
    for (const index of targets) expect(folded.has(index), `index ${index}`).toBe(false);
  });
});
