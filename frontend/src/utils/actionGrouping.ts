/**
 * Folding contiguous runs of agent actions (tool calls, thinking, orphan tool
 * results) into one summary row each — see `plans/collapse-agent-actions.md`.
 *
 * Pure: display items in, timeline out. An item is either *always visible*
 * (it ends the current run and renders as before) or *foldable* (it joins the
 * run). The visible-tool rules go through the very predicates `ToolCallBubble`
 * uses to decide what it renders — `parseUiToolResult`, `parseAskedQuestions`,
 * `parseTodoItems` — so a render, a question card or a task list can never land
 * inside a fold, and the two can never disagree.
 */
import { parseUiToolResult } from "../components/uiToolResult";
import { parseAskedQuestions } from "../components/askUserQuestions";
import { parseTodoItems } from "../components/MessageBubble";
import { getToolDisplayName, parseToolName } from "../components/toolFormatting";
import { callboardUiTool } from "shared/types/callboard-ui-tools.js";
import { isHandoffPreambleText, isLocalCommandText, isSummaryTurn } from "shared/types/rerun.js";
import { isSyntheticApiError } from "shared/types/providerError.js";
import type { ParsedMessage } from "../api";
import { isContinuePrompt } from "./continueAfterInterrupt";
import type { DisplayItem, ToolGroup } from "./toolGrouping";

export interface ActionGroupStats {
  /** Tool calls plus orphan tool results. */
  actions: number;
  thinking: number;
  /** Native sub-agent reports (`system` rows with subtype `agent_message`, e.g. Codex collaboration). */
  agentReports: number;
  /** Tool display names by count, most used first (ties: first used first). */
  byTool: [displayName: string, count: number][];
  /** Earliest parsable timestamp in the run, calls and results alike. */
  startMs: number | null;
  /** Latest parsable timestamp in the run. */
  lastMs: number | null;
  /** How many distinct parsable timestamps went into start/last. */
  timestamps: number;
  /**
   * When the run's work began: `startMs`, or earlier when the prompt or reply
   * just before the run bounds it — see {@link precedingBoundMs}. The live
   * clock and the settled duration both count from here, so they agree.
   */
  spanStartMs: number | null;
  /**
   * The settled duration, `spanEnd − spanStartMs`, where the end is `lastMs`
   * or later when the agent's next visible output bounds it — see
   * {@link followingBoundMs}. Null with fewer than two distinct points.
   */
  spanMs: number | null;
  /** The newest tool call that has no result yet. */
  running: ToolGroup | null;
  /** Results that launched a background task still pending (per `pendingBackgroundIds`). */
  backgroundPending: number;
}

export interface ActionGroup {
  kind: "action_group";
  /** Stable across appends, older messages loading above and reparses; see {@link groupKeyOf}. */
  key: string;
  /** The folded items, in order. */
  items: DisplayItem[];
  /** The first item's transcript index — the group wrapper's `data-message-index`. */
  firstIndex: number;
  /** Every transcript index the group covers (calls and their results). */
  indices: number[];
  /**
   * Set when this group continues a run that a visible *tool* row (an image,
   * a render, a question, a task list) split: the key of the group the run
   * started in. A tail without a remembered state of its own takes that
   * group's, so a group the user opened doesn't look as if it snapped shut
   * after every screenshot. Absent after text, a system row, or at the start.
   */
  inheritsFrom?: string;
  stats: ActionGroupStats;
}

export type TimelineItem = DisplayItem | ActionGroup;

/** The transcript index a display item's row carries as `data-message-index`. */
export function displayIndexOf(item: DisplayItem): number {
  return item.kind === "tool_group" ? item.originalIndices[0] : item.originalIndex;
}

/**
 * Whether an item stays on the main timeline rather than joining a fold:
 * everything the user reads (text from either side, system rows, errors) and
 * the tool rows that render as content rather than as a tool call — renders,
 * questions, task lists, and any result carrying images ("always show images").
 */
export function isAlwaysVisible(item: DisplayItem): boolean {
  if (item.kind === "tool_group") {
    const { toolUse, toolResult } = item;
    if (parseTodoItems(toolUse)) return true;
    if (parseAskedQuestions(toolUse)) return true;
    // Still running: decided from the call alone, by what it will most likely
    // produce, so the row doesn't sit in the fold and then jump out of it (and
    // split the run) when its image or render lands. A call that then fails to
    // produce one folds afterwards — rarer, and less disruptive.
    if (toolResult === null) return willRender(toolUse);
    if (parseUiToolResult(toolUse, toolResult)) return true;
    return !!toolResult.imageIds?.length;
  }
  const { message } = item;
  if (message.type === "thinking") return false;
  // A sub-agent reporting back is part of the work, like the
  // `collaboration.*` call that asked for it; every other system row stays.
  if (isAgentReport(message)) return false;
  if (message.type === "tool_result") return !!message.imageIds?.length;
  // Text (user or assistant, including the Continue prompt and synthetic API
  // errors), system rows, and anything a newer daemon invents.
  return true;
}

/**
 * File types Claude Code's Read returns as image blocks, which the session
 * parser stores as a result's `imageIds`. Only that parser sets `imageIds`.
 */
const IMAGE_READ_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;

/** A pending call that will (most likely) render as content: a callboard UI render, or a Read of an image. */
function willRender(use: { toolName?: string; toolNamespace?: string; content: string }): boolean {
  const raw = use.toolName ?? "";
  if (callboardUiTool(raw, use.toolNamespace)) return true;
  const { server, tool } = parseToolName(raw);
  if (server !== undefined || tool !== "Read") return false;
  try {
    const input: unknown = JSON.parse(use.content);
    const path = input && typeof input === "object" ? (input as { file_path?: unknown }).file_path : undefined;
    return typeof path === "string" && IMAGE_READ_EXTENSIONS.test(path);
  } catch {
    return false;
  }
}

function isAgentReport(message: { type: string; subtype?: string }): boolean {
  return message.type === "system" && message.subtype === "agent_message";
}

function parseTimestamp(timestamp: string | undefined): number | null {
  if (!timestamp) return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * How far a neighbour may push a group's duration out, either side. Past
 * this, the neighbour is taken to be unrelated to the run and ignored.
 *
 * Transcripts stamp a message when it was *written*, which for the model's
 * output is when it finished: Claude Code writes each content block of a
 * response as its own entry, stamped as the block completes (blocks of one
 * response are 1.5s apart at the median, 27s at p99), and a prompt sent while
 * a turn runs is stamped when it is dequeued, not when it was typed. So the
 * gap between a run's neighbour and the run's own first or last stamp is the
 * time the model spent producing the run's first block, or the reply after
 * its last result. Over ~22k real groups (Claude and Codex, see the plan),
 * checked against the raw logs for a turn starting in between, that gap was
 * at most 268s within a turn (a long `Write` after "Writing X now."; p99 42s).
 * Ten minutes clears all of it with room to spare and is Claude Code's default
 * API request timeout, the most one response can take.
 *
 * The cap is not what finds turn boundaries: a reply that ended its turn is
 * refused outright (`stopReason: "end_turn"`, `endsTurn`; see
 * {@link precedingBoundMs}), however short the gap — idle time between two
 * turns is often only minutes. The cap is a sanity limit for what neither
 * marks: a transcript from an older parser or engine, a clock jump, a bound
 * from a different session stitched in (the scan found three Codex start
 * bounds about 14h out, all refused here). Refused, not clamped: clamping
 * would add up to ten phantom minutes.
 */
export const SPAN_BOUND_MAX_MS = 10 * 60_000;

/** Text the agent (not a sub-agent, not an error stand-in) wrote: what a run's ends are measured against. */
function isAgentText(message: ParsedMessage): boolean {
  return message.role === "assistant" && message.type === "text" && !message.teamName && !isSyntheticApiError(message);
}

/**
 * A prompt the user sent, slash commands included — not a row the CLI or
 * callboard wrote in the user's seat (a compaction summary, a local command's
 * output, a handoff preamble, the Continue prompt or a restart briefing),
 * whose stamp says nothing about when the model started on the run.
 */
function isUserPrompt(message: ParsedMessage): boolean {
  // A sub-agent's "user" text is its opening brief from the parent agent.
  if (message.role !== "user" || message.type !== "text" || message.teamName) return false;
  // `isCommandOutput` is redundant today (the Claude parser sets it only on
  // text `isLocalCommandText` matches) but kept: the parser's flag is the
  // statement of intent, and it stays right if the parser learns a shape the
  // text check doesn't.
  if (message.isCommandOutput || isSummaryTurn(message) || isContinuePrompt(message)) return false;
  const content = message.content ?? "";
  return !isLocalCommandText(content) && !isHandoffPreambleText(content);
}

/**
 * The start of a run's work, from the row just before it: a user prompt or
 * the agent's own text, written the moment before the model began producing
 * the run's first block. Anything else (a Continue or restart divider, an
 * error, a system row, a visible tool row, a compaction summary) gives
 * nothing, and the run starts at its own first stamp: those rows mark waiting,
 * not work. Ignored when unparseable, after the run's first stamp, or more
 * than {@link SPAN_BOUND_MAX_MS} before it.
 */
function precedingBoundMs(prev: TimelineItem | undefined, startMs: number): number | null {
  if (prev?.kind !== "single") return null;
  const { message } = prev;
  if (isAgentText(message)) {
    // A reply that ended its turn: the run belongs to a later turn whose
    // prompt the transcript doesn't show as a row (Claude drops `isMeta`
    // prompts, such as a scheduled wake-up; a Codex native child's next task
    // opens with a NEW_TASK report, which folds), so the gap is idle time.
    // Claude says so with `stopReason: "end_turn"` (within a turn, text before
    // a tool call stops for `tool_use`, in the same response); Codex has no
    // stop reason, and its parser marks the turn's last message `endsTurn`.
    if (message.stopReason === "end_turn" || message.endsTurn) return null;
  } else if (!isUserPrompt(message)) return null;
  return withinBound(parseTimestamp(message.timestamp), startMs, true);
}

/**
 * The end of a run's work, from the visible row just after it when that row
 * is the agent's output: its text, or a tool row shown as content (a render,
 * a question, a task list, an image). For a tool row that is its *call*'s
 * stamp, when the model finished writing it: the result is the row's own work
 * (a render's or a screenshot's, timed on that row) or, for a question, the
 * user's answer — waiting, not the run's. A user message or system row gives
 * nothing (the user interrupting, an error, a compaction), and the run ends
 * at its own last stamp. Ignored when unparseable, before the run's last
 * stamp, or more than {@link SPAN_BOUND_MAX_MS} after it.
 */
function followingBoundMs(next: DisplayItem | undefined, lastMs: number): number | null {
  if (!next) return null;
  if (next.kind === "tool_group") return withinBound(parseTimestamp(next.toolUse.timestamp), lastMs, false);
  if (!isAgentText(next.message)) return null;
  return withinBound(parseTimestamp(next.message.timestamp), lastMs, false);
}

/** `bound` when it extends the span outwards (`earlier` of `edge`, or later) by no more than the cap. */
function withinBound(bound: number | null, edge: number, earlier: boolean): number | null {
  if (bound === null) return null;
  const extension = earlier ? edge - bound : bound - edge;
  return extension >= 0 && extension <= SPAN_BOUND_MAX_MS ? bound : null;
}

/**
 * A group's identity: its first item's `toolUseId` where it has one, else its
 * timestamp and type, else (last resort) its index. Not the index alone —
 * older messages loading above, or a reparse, shift every index and would swap
 * the states remembered for different groups. A run only ever grows at its
 * tail, so its first item, and with it the key, never changes — unless a
 * visible row lands in the middle of it and splits it, in which case the tail
 * is a new group with a new key and carries {@link ActionGroup.inheritsFrom}.
 */
export function groupKeyOf(first: DisplayItem): string {
  const message = first.kind === "tool_group" ? first.toolUse : first.message;
  if (message.toolUseId) return `t:${message.toolUseId}`;
  if (message.timestamp) return `${message.timestamp}#${message.type}`;
  return `i${displayIndexOf(first)}`;
}

function buildGroup(
  items: DisplayItem[],
  pendingBackgroundIds: ReadonlySet<string> | null | undefined,
  prev: TimelineItem | undefined,
  next: DisplayItem | undefined,
): Omit<ActionGroup, "key"> {
  let actions = 0;
  let thinking = 0;
  let agentReports = 0;
  let startMs: number | null = null;
  let lastMs: number | null = null;
  const stamps = new Set<number>();
  let running: ToolGroup | null = null;
  let backgroundPending = 0;
  const counts = new Map<string, number>();
  const indices: number[] = [];

  const stamp = (timestamp: string | undefined) => {
    const ms = parseTimestamp(timestamp);
    if (ms === null) return;
    stamps.add(ms);
    if (startMs === null || ms < startMs) startMs = ms;
    if (lastMs === null || ms > lastMs) lastMs = ms;
  };
  const count = (toolName: string | undefined) => {
    const name = toolName ? getToolDisplayName(toolName) : "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  for (const item of items) {
    if (item.kind === "tool_group") {
      actions++;
      count(item.toolUse.toolName);
      stamp(item.toolUse.timestamp);
      stamp(item.toolResult?.timestamp);
      indices.push(item.originalIndices[0]);
      if (item.originalIndices[1] !== null) indices.push(item.originalIndices[1]);
      if (item.toolResult === null) running = item;
      const taskId = item.toolResult?.backgroundTaskId;
      if (taskId && pendingBackgroundIds?.has(taskId)) backgroundPending++;
      continue;
    }
    const { message } = item;
    indices.push(item.originalIndex);
    stamp(message.timestamp);
    if (message.type === "thinking") thinking++;
    else if (isAgentReport(message)) agentReports++;
    else if (message.type === "tool_result") {
      actions++;
      count(message.toolName);
    }
  }

  // Map preserves insertion order and Array.prototype.sort is stable, so ties
  // keep the order their tools were first used in.
  const byTool = [...counts.entries()].sort((a, b) => b[1] - a[1]);

  // Bounds only ever widen a span the run's own stamps anchor: a run with no
  // stamp of its own has no duration to widen.
  // (Re-read through a cast: TS narrows the closure-assigned `let`s to `null`.)
  const first = startMs as number | null;
  const last = lastMs as number | null;
  let spanStartMs = first;
  let spanMs: number | null = null;
  if (first !== null && last !== null) {
    const before = precedingBoundMs(prev, first);
    const after = followingBoundMs(next, last);
    const points = new Set(stamps);
    if (before !== null) points.add(before);
    if (after !== null) points.add(after);
    spanStartMs = before ?? first;
    if (points.size >= 2) spanMs = (after ?? last) - spanStartMs;
  }

  return {
    kind: "action_group",
    items,
    firstIndex: displayIndexOf(items[0]),
    indices,
    stats: { actions, thinking, agentReports, byTool, startMs, lastMs, timestamps: stamps.size, spanStartMs, spanMs, running, backgroundPending },
  };
}

/**
 * Fold every contiguous run of foldable items into an {@link ActionGroup}.
 * One-item runs fold too: otherwise a live turn's first action would appear as
 * a bare row and then jump into a summary when the second one arrived. O(n).
 *
 * `pendingBackgroundIds` is the set of background tasks launched and not yet
 * reported on (Chat's own `pendingBackgroundTaskIds`), for the summary badge.
 */
export function groupAgentActions(items: readonly DisplayItem[], pendingBackgroundIds?: ReadonlySet<string> | null): TimelineItem[] {
  const out: TimelineItem[] = [];
  const seen = new Map<string, number>();
  let run: DisplayItem[] = [];
  // The run the next group continues: the first group of a stretch that only
  // visible tool rows have interrupted. Text or a system row ends it.
  let runRoot: string | undefined;
  // `next` is the visible row that ends the run, if any; the row before it is
  // whatever the timeline holds last. Both bound the run's duration.
  const flush = (next?: DisplayItem) => {
    if (run.length === 0) return;
    const base = groupKeyOf(run[0]);
    // Two runs led by items with the same id or stamp would otherwise share one
    // remembered state. Rare, and numbered in transcript order.
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const key = n === 0 ? base : `${base}~${n}`;
    const group = buildGroup(run, pendingBackgroundIds, out[out.length - 1], next);
    out.push({ key, ...group, ...(runRoot !== undefined && { inheritsFrom: runRoot }) });
    runRoot ??= key;
    run = [];
  };
  for (const item of items) {
    if (isAlwaysVisible(item)) {
      flush(item);
      if (item.kind !== "tool_group") runRoot = undefined;
      out.push(item);
    } else {
      run.push(item);
    }
  }
  flush();
  return out;
}

/** Transcript index → key of the group folding it, for navigation into a fold. */
export function groupKeysByIndex(timeline: readonly TimelineItem[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const item of timeline) {
    if (item.kind !== "action_group") continue;
    for (const index of item.indices) map.set(index, item.key);
  }
  return map;
}

/**
 * The index of the live group, or -1: only the newest thing in a streaming
 * chat is live, and not while the user's just-sent message is still an
 * in-flight bubble below the timeline — until the refetch brings it in, the
 * previous turn's last group would otherwise read "Working" with hours on the
 * clock.
 */
export function liveGroupIndex(timeline: readonly TimelineItem[], streaming: boolean, inFlightCount: number): number {
  const last = timeline.length - 1;
  return streaming && inFlightCount === 0 && timeline[last]?.kind === "action_group" ? last : -1;
}
