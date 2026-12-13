# Collapse agent actions behind a summary row

Status: implemented (see "Changes made while implementing" at the end). Frontend only: no backend, wire or `shared/types` change.

## Problem

A working turn renders every tool call, tool result and thinking block as its own
row: a `ToolCallBubble` (call plus "Result") or a thinking row, each followed by a
metadata line. A Codex turn becomes dozens of identical `exec / Result / 11 hours ago`
blocks, and a Claude turn alternates `🔒 Thinking (encrypted)` with `Bash – …`. What
the user cares about gets buried in that run: the agent's text, the renders, the
questions and their own replies. It also scrolls the live view, since each new
action adds about 170px.

## Goal

Fold each **contiguous run of agent actions** into one expandable row that is
collapsed by default and summarises the run:

```
▸ ⟳ Working · 7 actions · 3 thinking · 1m 42s · last action 4s ago
     Bash – Inspect codex adapter interrupt handling            12s
```

```
▸ 12 actions · 4 thinking · 2m 13s          Bash 7 · Read 3 · Edit 2
```

Expanding it shows exactly today's rows. Each chat remembers whether each group is
open or closed in this browser. A General setting chooses the default:
**Collapsed** (new default) or **Expanded** (today's look).

## What stays visible and what gets folded

Grouping runs over the existing `DisplayItem[]` (`utils/toolGrouping.ts`), after
tool pairing. An item is either **visible**, in which case it ends the current run
and renders as it does today, or **foldable**, in which case it joins the run.

| Item | Treatment | Why |
| --- | --- | --- |
| User text (typed, slash command, compaction summary) | visible | user responses |
| Assistant text, including team/subagent text (`teamName`) | visible | agent responses; fork/star/read-aloud anchors live here |
| `system` rows (interrupted, compact/clear boundary, `session_error`, `background_task`, `callboard_notice`) and the Continue divider | visible | state changes and errors the user must see |
| Synthetic API error (`isSyntheticApiError`) | visible | it is an error |
| `tool_group` whose `parseUiToolResult` is `render_file`, `render_canvas` or `render_artifact` | visible | artifacts, images, video (screenshot 4) |
| `tool_group` matched by `parseAskedQuestions` (AskUserQuestion → `QuestionsCard`) | visible | agent questions and the answer |
| `tool_group` matched by `parseTodoItems` (TodoWrite / `update_plan`) | visible | progress view; `findLatestTaskListIndex` jumps to it |
| `tool_group` whose result carries `imageIds` (e.g. Read on a PNG) | visible | "always show images" |
| Any other `tool_group` (Bash/exec, Read, Edit, Grep, MCP tools, …), still running or not | **foldable** | |
| `thinking` (readable or encrypted) | **foldable** | thinking stays inside the chain |
| `system` row with subtype `agent_message` (a native sub-agent's report, e.g. Codex collaboration: "Agent final result · /root/web_assets → /root") | **foldable** | part of the work, beside the `collaboration.*` call that asked for it (which folds as an ordinary tool) |
| Orphan `tool_result` single | **foldable** (visible if it has `imageIds`) | |

The visible-tool predicates must be the same functions `ToolCallBubble` uses
(`parseUiToolResult`, `parseAskedQuestions`, `parseTodoItems`), not copies, so a
render can never land inside a fold. `collectChatRenders` already goes through
`parseUiToolResult` in the same way.

**One-item runs still fold.** During a live turn the first action would otherwise
appear as a bare row and then jump into a summary when the second arrives. A
single-action summary row is the same height as the action row it replaces.

A turn that interleaves text with actions (`text → tools → text → tools`) produces
several groups, one per run. That is intended: the text sits between them in
order.

## Data model: `utils/actionGrouping.ts` (new, pure)

```ts
export interface ActionGroup {
  kind: "action_group";
  /** Stable across refetch and reload; see "Group identity". */
  key: string;
  items: DisplayItem[];             // the folded items, in order
  firstIndex: number;               // originalIndex of the first item (wrapper data-message-index)
  stats: ActionGroupStats;
}
export interface ActionGroupStats {
  actions: number;                  // tool_group + orphan tool_result count
  thinking: number;
  agentReports: number;             // system rows with subtype agent_message
  byTool: [displayName: string, count: number][]; // top tools, getToolDisplayName, sorted desc
  startMs: number | null;           // earliest parsable timestamp in the run (call and result)
  lastMs: number | null;            // latest parsable timestamp in the run
  running: ToolGroup | null;        // newest tool_group with toolResult === null
  backgroundPending: number;        // results with a still-pending backgroundTaskId (passed in)
}
export type TimelineItem = DisplayItem | ActionGroup;

export function isAlwaysVisible(item: DisplayItem): boolean;
export function groupAgentActions(items: readonly DisplayItem[]): TimelineItem[];
```

- O(n), one pass. Called in `Chat.tsx` as
  `useMemo(() => groupAgentActions(displayItems), [displayItems])`.
- **Group identity.** The key is the first item's `toolUseId` where it has one,
  otherwise `${timestamp}#${type}`, otherwise `i${originalIndex}` as a last resort.
  It is not the index alone: older messages loading above, or a refetch that
  reparses, would shift every index and swap the remembered states. The first item
  of a run never changes once the run exists, because runs only grow at the tail.
  A rewrite or compaction that produces new messages produces new keys, and those
  groups take the default, which is correct.
- **Live group.** A group is live when `streaming` is true and it is the last
  `TimelineItem`. Only the last item is live, because any visible item after a run
  ends it. `ToolCallBubble`'s `isRunning` stays as it is
  (`toolResult === null && streaming`).

## Summary row: `components/ActionGroupRow.tsx` (new)

Header (always rendered, one line on mobile, wraps gracefully):

- chevron, and a spinner while live
- `N action(s)`, plus `· M thinking` when M > 0 and `· K agent report(s)` when K > 0
- **duration** (superseded by "Duration bounds" under the changes below):
  - live: `now − startMs`, ticking each second
  - settled: `lastMs − startMs`. This is a "took" figure measured from the first to
    the last action timestamp. It is not turn wall-clock, so it leaves out the
    model's think-time before the first action. If the first item is a thinking
    row with `durationMs`, subtract that from `startMs` to cover it.
  - hidden when there are fewer than two parsable timestamps
- live only: `· last action Xs ago` (`now − lastMs`). This separates "working"
  from "wedged", the same reasoning as `useRunningElapsed`.
- live and collapsed: a second line naming the running action, built with
  `getToolDisplayName`, `getToolIntent` and `getToolSummary`, the same header text
  the bubble uses, plus its elapsed time.
- settled: top-3 `byTool` chips (`Bash 7 · Read 3 · Edit 2`) and a
  `1 background task running` badge when `backgroundPending > 0`.
- trailing: relative time of `lastMs`, matching the existing metadata line style.

Timer: one `setInterval(1000)` only while the group is live, so a settled
transcript runs no timers. Reuse `formatElapsed` from `ToolCallBubble`, moved to
`utils/` if both files need it.

Body: when expanded, render `items` through a `renderItem(item)` callback that
`Chat.tsx` passes in. `Chat.tsx` keeps building `ToolCallBubble` and `MessageBubble`
with their current props, so nothing about fork, star, background tails or
`ownerChatId` moves. Collapsed groups do not mount their children at all, which
also saves work on long transcripts.

Style: left rule in `var(--accent)`, the same as the tool rows, with muted text and
the existing variables only. No new colours, so no `index.css` or theme-palette
change is needed. Header is a `<button aria-expanded>` for keyboard and screen
readers.

## Remembering state, per chat, per browser

New store in `utils/localStorage.ts`. It gets its own key and is not added to the
settings blob, because a click should not re-serialise every preference (the same
reasoning as the composer drafts and `CHAT_TREE_COLLAPSED_KEY`):

```ts
const ACTION_GROUPS_KEY = "callboard-action-groups";
// { [chatId]: { at: number; open: Record<groupKey, boolean> } }
export function getActionGroupStates(chatId: string): Record<string, boolean>;
export function saveActionGroupState(chatId: string, groupKey: string, open: boolean, now?: number): void;
```

- Only **explicit toggles** are stored, as `true` or `false`. An unstored group
  follows the current default. Changing the default therefore re-flows every group
  the user never touched and leaves the ones they did alone.
- Bounded like the other per-chat records: at most 100 chats, ordered by `at`, and
  at most 500 keys per chat with the oldest dropped. Malformed entries are
  filtered on read, since the store is shared with other bundles.
- Keyed by **chat id**. Expansion is owned view state, so by the CLAUDE.md
  workspace rule it must not key on `cwd`. A chat id is finer than a workspace and
  is what "for that chat" means.
- Hook `useActionGroupExpansion(chatId, defaultOpen)` returns `isOpen(key)` and
  `toggle(key)`. It re-reads when `chatId` changes and listens to `storage` events
  so a second tab stays in step (optional and cheap).

Scroll interplay: expanding a group above the viewport moves content. The
auto-scroll latch only pins to the bottom, so a user click on a row they can see
needs nothing. Don't auto-expand on stream events.

## General setting

`LocalStorageData.agentActionsDisplay?: "collapsed" | "expanded"`. Absent means
`"collapsed"`, the new default. Accessors `getAgentActionsDisplay()` and
`saveAgentActionsDisplay()`, plus an `AGENT_ACTIONS_DISPLAY_CHANGE_EVENT` that a
mounted `Chat` (split view or aside) listens for, following the pattern of
`ARTIFACT_WRITE_GRANT_CHANGE_EVENT`.

It is per browser, next to the theme mode, and not a server setting. It is a
display preference, and a phone and a desktop may reasonably want different
answers. If it should follow the user across devices, it can move to the
server-backed settings later in the same way `unpinChatsOnArchive` did.

UI: in `pages/settings/GeneralSettings.tsx`, a two-option control labelled **Agent
actions** (*Collapsed into a summary* / *Expanded*) with the hint "Tool calls and
thinking between messages. Each chat remembers groups you open or close."

**Expanded** keeps the summary header as a slim row above the open items. That is
today's look with one extra line, and it is what lets you collapse a group in
that mode. (Decided: keep the header. Skipping grouping in Expanded mode would be
pixel-identical to the old look but leave nothing to collapse.)

Optional follow-up: **Expand all / Collapse all** in the chat's `…` menu. It would
write every currently loaded group key for that chat.

## Things to check that must keep working

- **`data-message-index`.** The group wrapper carries `firstIndex`, and expanded
  children keep their own wrappers. Every current jump target (prev/next user
  message, starred messages, `chatRenders`, latest task list) is a visible item by
  the table above. A test should assert that, so a future target that lands inside
  a fold fails loudly. For robustness, `flashMessage` can take a fallback: if
  there is no row for the index, open the group containing it and retry on the
  next frame. Group lookup is `index → groupKey`, from the grouping pass.
- **Text selection and quotes, and aside highlights.** These read
  `[data-message-index]` rows. Folded rows only lose quotability while collapsed,
  and tool rows were rarely quoted anyway.
- **Fork markers.** `hasMarkerSlot` holds only for text messages, so a marker can
  never land on a folded item.
- **Memoisation.** `Chat` re-renders on every stream event. `ActionGroupRow` is
  `memo` with primitive or stable props: `group` identity changes only when its
  items do, `open` is a boolean, and `renderItem` and `onToggle` are stable
  callbacks.
- **Embedded/aside transcripts and the new-chat view** use the same render loop and
  get the same behaviour.

## Codex vs Claude specifics

- Codex: a long run of `exec` items, often with no thinking. Summary text is
  `9 actions · 3m 05s · exec 9`. `exec` carries no intent, so the live second line
  falls back to `getToolSummary` (the command).
- Claude: alternating encrypted thinking and tools, as in screenshot 2. That
  becomes `5 actions · 5 thinking · 6.2s`, and the thinking `durationMs` values
  feed the start adjustment.
- Both write timestamps on calls and results, so durations work for each.
  Messages with an unparseable timestamp are skipped, not treated as zero.

## Work breakdown

1. `utils/actionGrouping.ts` and tests. Cover boundaries for every row in the
   table, plus Claude-shaped and Codex-shaped fixtures that mirror the
   screenshots. Check that keys stay stable when items append and when messages
   prepend, that only the last group is live, and that the stats and the
   `durationMs` start adjustment are right.
2. `localStorage.ts`: the action-group store, the `agentActionsDisplay` accessors
   and the change event, with tests for bounds, malformed input, and "explicit
   only" semantics.
3. `ActionGroupRow.tsx` and tests. Cover the summary strings, ticking under fake
   timers only while live, the running-action line, the toggle, and
   `aria-expanded`.
4. `Chat.tsx`: build the timeline, add `renderItem` (extracted from the current
   `displayItems.map` body), and wire `useActionGroupExpansion`. Add
   `Chat.actionGroups.test.tsx`: a collapsed default, a toggle that survives a
   remount (a refresh), and the Expanded setting.
5. `GeneralSettings.tsx` control and test.
6. Manual check on the dev server (background `npm run dev`) with a live Codex
   turn and a Claude turn, on a phone-width viewport.
7. `npm run lint:all`, then vitest from the root.

## Out of scope

- Server-side persistence of expansion state.
- Changing how individual tool rows look once expanded, such as Codex `exec`
  showing its command in the header. That is worth a separate small change: the
  screenshots show `exec` with no summary, which is a `getToolSummary` gap for
  Codex.

## Changes made while implementing

- **No `durationMs` start adjustment.** No parser sets `durationMs` on a
  thinking message, and the field means "end-to-end duration of the assistant
  turn", not thinking time. The settled figure is `lastMs − startMs` only.
- **`data-message-index` sits on the collapsed header, not on a wrapper.** A
  wrapper around open children would nest one `[data-message-index]` inside
  another (the first child has the same index), which `asideHighlights` and the
  selection code don't expect. Collapsed, the header carries `firstIndex`; open,
  the children carry their own and the header carries none.
- **Signature.** `groupAgentActions(items, pendingBackgroundIds?)` takes the
  pending set for the badge. Stats also carry `timestamps` (distinct parsable
  stamps, for the "fewer than two" rule) and the group carries `indices` (every
  folded transcript index), which `groupKeysByIndex` uses for the jump fallback.
- **A pending render or image Read is visible** (review round 1). While a call
  has no result, visibility is predicted from the call: a callboard UI render
  (`callboardUiTool`, any alias or namespace) or Claude's `Read` of a
  `.png/.jpg/.jpeg/.gif/.webp` file. Otherwise it would sit in the fold and pop
  out when its result landed, splitting the run. A call whose result then
  carries no image or render folds afterwards (rarer).
- **Jump fallback.** `flashMessage` asks a per-container revealer (registered
  by `Chat`) to open the group holding the index, then retries for a few frames.
  The reveal is not remembered: only the user's own clicks are stored.
- **Memoisation.** `onToggle` is stable per chat. `renderItem` changes when the
  inputs of a row change (streaming, stars, fork markers, …), and the groups are
  rebuilt when the messages change, so on those renders an open group re-runs
  `renderItem`; its children are the same memoised bubbles with the same props,
  so they skip. Collapsed groups mount no children.
- **Sub-agent reports fold** (requirement change after the first review).
  `agent_message` system rows (Codex native sub-agents reporting back) join
  the run instead of ending it, and the header counts them as
  `· N agent report(s)`. Nothing else treats them as top-level: stars, fork
  markers and user-message navigation only target `text` rows; the card has no
  `data-quote-content` (asides) and no read-aloud control; the debug panel
  reads `messages`, not the DOM.
- **Review round 1.**
  - A run split by visible *tool* rows marks each tail group with
    `inheritsFrom` (the run's first group). A tail with no remembered state of
    its own takes that group's, so an opened live group doesn't look as if it
    snapped shut after a screenshot. Text or a system row starts a fresh run.
  - A user toggle releases the bottom pin (`unlatch()`) and keeps the clicked
    control's spot: the header stays where it was, and the new "Hide N
    actions" row at the end of an open group brings the header to where that
    row was. The jump fallback does not do this (it scrolls on its own).
  - A group is live only if no in-flight (just-sent) message follows it
    (`liveGroupIndex`).
  - Not done: a `· N failed` count. `ParsedMessage` has no error flag on tool
    results, and the plan doesn't invent one.
  - Storage caps tightened to 40 chats × 80 keys (under ~200KB with long keys).
  - A jump's reveal is held apart from the stored states and ranked above
    them, so a cross-tab re-read can't close it; the user's own toggle clears it.
  - The open body is memoised on `[group.items, renderItem]`, so the header's
    own ticks don't rebuild it.
  - The setting uses native radio inputs (one name), for arrow keys and one tab stop.
- **Duration bounds** (follow-up: users found the times short). Transcripts
  stamp a message when it was written, which for model output is when it
  *finished*: Claude Code writes each block of a response as its own entry as
  the block completes, and stamps a prompt sent mid-turn when it is dequeued.
  So `lastMs − startMs` left out the generation of the run's first block and
  the reply after its last result. The group's stats now also carry
  `spanStartMs` and `spanMs`, widened by the rows either side
  (`precedingBoundMs` / `followingBoundMs` in `actionGrouping.ts`):
  - **Start**: the row just before the run, if it is a user prompt (slash
    commands included; not a compaction/compression summary, local-command
    output, handoff preamble, Continue prompt or restart briefing) or the
    agent's own text (not a sub-agent's, not a synthetic API error, and not a
    reply that ended its turn: a run after that belongs to a turn whose prompt
    the transcript doesn't show as a row, e.g. Claude's dropped `isMeta`
    wake-up prompts, or a Codex native child's next task, which opens with a
    folded NEW_TASK report). Claude says a turn ended with `stopReason:
    "end_turn"`. Codex records no stop reason, and inventing one would put
    callboard's inference in the engine's debug-panel column, so the Codex
    parser sets a new optional `ParsedMessage.endsTurn` on a turn's last
    message from the turn's own `task_complete`. The live view gets the
    previous turn's text from the end-of-run refetch through that same parser,
    so live and reload agree. Anything else (dividers, errors, system rows, visible tool rows)
    gives nothing: the run starts at its own first stamp.
  - **End**: the row just after the run, if it is the agent's text or a
    visible tool row (render, question, task list, image). For a tool row,
    its *call*'s stamp: the result is the row's own work, or for a question
    the user's answer. User messages and system rows give nothing.
  - **Guards**: a bound is ignored when unparseable, on the wrong side of the
    run's own first/last stamp, or more than `SPAN_BOUND_MAX_MS` (10 min) away.
    A run with no stamp of its own gets no span; `spanMs` is null with fewer
    than two distinct points (run stamps plus accepted bounds), so a one-call
    run after a prompt now shows a duration.
  - **Live**: the clock ticks from `spanStartMs`, so live and settled agree;
    "last action Xs ago" and the trailing relative time stay on `lastMs`.
  - **Data** (read-only scan of 2,946 local transcripts, 21,975 groups: 21,903
    Claude, 72 Codex, through `parseMessages` / `parseCodexRollout`,
    `splitRideAlongMessages` and `groupAgentActions`). Gap from neighbour to
    run, checked against the raw JSONL for a turn starting in between:
    prompt → run median 3.1s, p99 29s, max 126s; agent text → run median
    1.8s, p99 42s, max 268s (a long `Write` after "Writing X now."); run →
    reply median 0.0s, p99 16s, max 160s; run → visible tool call max 8s.
    Within a turn, 99.9% of Claude texts before a run say `tool_use` and share
    the run's request id. Turn boundaries hidden behind a run's preceding text
    are refused by the turn-end check, not by the cap, because their gaps are
    often short: Claude's one case was 382s (a scheduled wake-up, `end_turn`),
    and Codex native children had seven (0.3s, 42s, 61s, 74s, 122s, 123s, 159s;
    every one with `task_complete, task_started` in between, found in review).
    Ten minutes clears every within-turn gap and is Claude Code's default API
    request timeout. It is only a sanity limit for what no marker covers (older
    transcripts, clock jumps, three Codex bounds about 14h out). A bound past
    it is refused, not clamped.
    Effect: settled durations median 15.3s → 22.0s, p90 1m30s → 1m34s (Claude
    median 15.2s → 21.9s); 99% of groups widen, by a median 3.5s, p90 15.6s,
    max 4m27s; 1,082 one-stamp groups gain a duration. Codex, rescanned with the
    turn-end check (79 groups): own span median 1m12s, the first rule 1m33s,
    now 1m23s (p90 7m30s → 7m34s); the turn-end check changes exactly those
    seven Codex groups and no Claude group.
