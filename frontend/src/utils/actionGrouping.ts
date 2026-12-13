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
import { getToolDisplayName } from "../components/toolFormatting";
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
    if (parseUiToolResult(toolUse, toolResult)) return true;
    return !!toolResult?.imageIds?.length;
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

function isAgentReport(message: { type: string; subtype?: string }): boolean {
  return message.type === "system" && message.subtype === "agent_message";
}

function parseTimestamp(timestamp: string | undefined): number | null {
  if (!timestamp) return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A group's identity: its first item's `toolUseId` where it has one, else its
 * timestamp and type, else (last resort) its index. Not the index alone —
 * older messages loading above, or a reparse, shift every index and would swap
 * the states remembered for different groups. A run only ever grows at its
 * tail, so its first item, and with it the key, never changes.
 */
export function groupKeyOf(first: DisplayItem): string {
  const message = first.kind === "tool_group" ? first.toolUse : first.message;
  if (message.toolUseId) return `t:${message.toolUseId}`;
  if (message.timestamp) return `${message.timestamp}#${message.type}`;
  return `i${displayIndexOf(first)}`;
}

function buildGroup(items: DisplayItem[], pendingBackgroundIds: ReadonlySet<string> | null | undefined): Omit<ActionGroup, "key"> {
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
  return {
    kind: "action_group",
    items,
    firstIndex: displayIndexOf(items[0]),
    indices,
    stats: { actions, thinking, agentReports, byTool, startMs, lastMs, timestamps: stamps.size, running, backgroundPending },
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
  const flush = () => {
    if (run.length === 0) return;
    const base = groupKeyOf(run[0]);
    // Two runs led by items with the same id or stamp would otherwise share one
    // remembered state. Rare, and numbered in transcript order.
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.push({ key: n === 0 ? base : `${base}~${n}`, ...buildGroup(run, pendingBackgroundIds) });
    run = [];
  };
  for (const item of items) {
    if (isAlwaysVisible(item)) {
      flush();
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
