/**
 * Event translation: `@openai/codex-sdk` `ThreadEvent` → callboard
 * {@link AgentEvent}.
 *
 * The Codex SDK shells out to the `codex exec --experimental-json` CLI and
 * yields a JSONL stream of {@link ThreadEvent}s (one per line) over the
 * `runStreamed().events` async generator. This adapter projects that stream
 * onto the callboard-neutral {@link AgentEvent} union the frontend already
 * consumes (text / thinking / tool_use / tool_result / task_list / result).
 *
 * Shape decisions are pinned to the Step-1 spike capture
 * (`plans/codex-spike-findings.md` §4), which corrects the plan's guessed
 * mapping table in two load-bearing ways:
 *
 *  - **Event names are dotted-lowercase** (`thread.started`, `item.completed`),
 *    not the PascalCase `ThreadStarted` / `ItemUpdated` the plan sketched.
 *  - **No streaming text deltas.** `agent_message` (and `reasoning`) arrive as a
 *    single `item.completed` carrying the whole `text`; `item.updated` never
 *    fired in either captured run. So text/thinking are emitted once on
 *    `item.completed`. We still translate `item.updated` defensively in case a
 *    future SDK version streams deltas, but for agent_message/reasoning it is a
 *    no-op there to avoid double-emitting the full text.
 *
 * SDK 0.153.4's AgentMessageItem is { id, type: "agent_message", text }:
 * it is the ROOT assistant answer, not a durable rollout's agent_message
 * { author, recipient, content }. ThreadItem contains no native collaboration
 * tool/reply event. Those are restored by sessionParser on durable refresh
 * (including the UI's end-of-run refetch), not invented as live SDK events.
 *
 * Tool-shaped items (`command_execution`, `file_change`, `mcp_tool_call`,
 * `web_search`) fan their lifecycle across two events: `item.started` →
 * `tool_use`, `item.completed` → `tool_result`, paired by the stable `item.id`
 * as the callId. `file_change` is a **change list, not a unified diff** (spike
 * §4) — we summarise the `{path, kind}` entries rather than inventing diff text.
 *
 * `turn.completed` carries token `usage` but **no USD cost** in subscription
 * mode, so `TokenUsage.costUsd` is left undefined (the UI guards on it).
 *
 * @see plans/codex-adapter-job.md (event-mapping table)
 * @see plans/codex-spike-findings.md §4 (real event schema)
 */
import type {
  ThreadEvent,
  ThreadItem,
  AgentMessageItem,
  ReasoningItem,
  CommandExecutionItem,
  FileChangeItem,
  McpToolCallItem,
  TodoListItem,
  ErrorItem,
} from "@openai/codex-sdk";
import type { AgentEvent, TokenUsage } from "../../ports/events.js";
import { createLogger } from "../../../utils/logger.js";
import { codexModelNotFoundMessage, type CodexModelNotFoundContext } from "./modelNotFound.js";
import { formatProviderError, maskSecrets } from "shared/types/providerError.js";

const log = createLogger("codex-events");

/**
 * Drives the Codex run's event generator and yields translated callboard
 * {@link AgentEvent}s. Single-shot — call once per run. Mirrors the OR
 * adapter's `translateOpenRouterEvents`: per-event diagnostic logging plus a
 * try/catch that surfaces an aborted/failed stream with the running count.
 *
 * The caller passes the SDK's `runStreamed().events` generator directly — this
 * iterates the *real* event stream rather than poking SDK callbacks, so the
 * translation is exercised exactly as it runs in production.
 */
export async function* translateCodexEvents(events: AsyncIterable<ThreadEvent>, errorContext: CodexModelNotFoundContext = {}): AsyncIterable<AgentEvent> {
  log.debug("translateCodexEvents start");
  let eventCount = 0;
  // The raw message of the last fatal error already reported as a result. The
  // CLI reports one failure twice — an `error` event, then a `turn.failed`
  // carrying the same message — and then exits non-zero, which the SDK throws
  // as "Codex Exec exited with code 1: <stderr>". Only the first says anything.
  let reportedFatal: string | null = null;
  try {
    for await (const event of events) {
      eventCount++;
      // "Reconnecting... 2/5 (…)" — the CLI telling us it is retrying, on the
      // same `error` event type as a real failure. Not fatal: the turn may
      // still complete, and if the retries run out the CLI sends the final
      // failure as its own `error` + `turn.failed`, which is handled below.
      if (isReconnectNotice(event)) {
        // Logged formatted: masked, and without the HTML page a cause can carry.
        const notice = formatProviderError(event.message);
        log.warn(`event error (retrying) — ${notice}`);
        yield { type: "adapter_specific", adapter: "codex", payload: { kind: "reconnecting", message: notice } };
        continue;
      }
      const fatal = fatalMessage(event);
      if (fatal !== null && fatal === reportedFatal) {
        log.debug(`event ${event.type} — repeats the fatal error already reported; dropped`);
        continue;
      }
      logEvent(event);
      const translated = translateCodexEvent(event);
      if (fatal !== null) {
        reportedFatal = fatal;
        const actionable = codexModelNotFoundMessage(fatal, errorContext);
        if (actionable) {
          yield { type: "result", status: "error", reason: actionable };
          continue;
        }
      }
      if (Array.isArray(translated)) {
        yield* translated;
      } else if (translated) {
        yield translated;
      }
    }
  } catch (err) {
    // An aborted turn surfaces here as an AbortError thrown out of the
    // generator (the SDK wires our AbortSignal straight into the child
    // process spawn — see CodexAgentQuery.close). Re-throw so the service
    // layer's existing abort handling runs; lower-level abort detection
    // (signal.aborted) short-circuits before this in the query loop.
    const message = err instanceof Error ? err.message : String(err);
    const isAbort = err instanceof Error && err.name === "AbortError";
    if (!isAbort && isExecExit(message)) {
      // The CLI exiting non-zero *because* of a fatal error it already
      // reported is that error's echo, not a second failure — re-throwing it
      // would replace the real reason in the chat with "Reading prompt from
      // stdin...". Its stderr can still carry the only copy of a
      // model_not_found (no event before it), so check that first.
      const actionable = codexModelNotFoundMessage(message, errorContext);
      if (actionable && reportedFatal === null) {
        log.error(`Codex exited after ${eventCount} events with a model_not_found in stderr — ${message.trim()}`);
        yield { type: "result", status: "error", reason: actionable };
        return;
      }
      if (reportedFatal !== null) {
        log.warn(`Codex exited non-zero after its fatal error was reported (${eventCount} events): ${message.trim()}`);
        return;
      }
    }
    log.error(`Codex event stream threw after ${eventCount} events: ${err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err)}`);
    throw err;
  }
  log.debug(`translateCodexEvents end — eventCount=${eventCount}`);
}

/** The message of a stream-fatal event (`error` / `turn.failed`), else `null`. */
function fatalMessage(event: ThreadEvent): string | null {
  if (event.type === "error") return event.message;
  if (event.type === "turn.failed") return event.error.message;
  return null;
}

/**
 * The CLI's stream-retry notice. `codex exec` reports each reconnect attempt as
 * an `error` event whose message is `Reconnecting... <n>/<max> (<cause>)`, then
 * either carries on or, once the attempts are spent, sends the cause alone as
 * the turn's real `error` / `turn.failed`.
 */
const RECONNECT_NOTICE = /^Reconnecting\.{3}\s*\d+\s*\/\s*\d+\b/;

export function isReconnectNotice(event: ThreadEvent): event is ThreadEvent & { type: "error"; message: string } {
  return event.type === "error" && typeof event.message === "string" && RECONNECT_NOTICE.test(event.message.trim());
}

/** The SDK's throw when the `codex exec` child exits non-zero (`CodexExec.run`). */
function isExecExit(message: string): boolean {
  return message.startsWith("Codex Exec exited with ");
}

/**
 * Pure translation of a single {@link ThreadEvent} — exported for unit tests
 * that assert the mapping table without driving a full stream. Returns `null`
 * for variants that are dropped (`turn.started`), and an array for the
 * tool-item lifecycle events that translate to a single event each (no fan-out
 * here — the pair is split across the started/completed events themselves).
 */
/**
 * Item types the CLI records in the durable rollout but does NOT project onto
 * the public `--experimental-json` lane in 0.153.4, checked before the typed
 * switches below.
 *
 * They are absent from the SDK's eight-member `ThreadItem` union, so TypeScript
 * cannot express them as `case` arms — hence the widened lookup. Handling them
 * here is deliberately **inert against the current CLI**: nothing in this build
 * can produce one. It exists so that a later CLI which starts emitting them
 * degrades into the right behaviour instead of silently falling out of a
 * `switch` with no `default`.
 *
 *  - `context_compaction` — the compaction this adapter otherwise learns about
 *    only by tailing the rollout (see `rolloutTail.ts`). If the public lane ever
 *    carries it, it maps onto the same `compaction_boundary` the tail emits, and
 *    the tail's id-dedupe is what keeps the two from double-reporting.
 *  - `user_message` — the user's own turn echoed back. callboard already has it
 *    (it sent it), so the correct translation is to drop it rather than render
 *    the prompt a second time.
 *
 * @see plans/codex-spike-findings.md §4
 */
function translateRolloutOnlyItem(item: ThreadItem): AgentEvent | null | undefined {
  switch ((item as { type?: string }).type) {
    case "context_compaction":
      return { type: "compaction_boundary" };
    case "user_message":
      return null;
    default:
      // Not one of ours — `undefined` (distinct from the `null` that means
      // "recognised, deliberately dropped") tells the caller to keep going.
      return undefined;
  }
}

export function translateCodexEvent(event: ThreadEvent): AgentEvent | AgentEvent[] | null {
  switch (event.type) {
    case "thread.started":
      return { type: "session_started", sessionId: event.thread_id };
    case "turn.started":
      // Turn boundaries carry no user-visible payload; their information rolls
      // up into the eventual turn.completed result.
      return null;
    case "turn.completed":
      return { type: "result", status: "success", usage: buildUsage(event.usage) };
    case "turn.failed":
      return { type: "result", status: "error", reason: formatProviderError(event.error.message) };
    case "error":
      // Fatal, stream-terminating error (distinct from the per-item ErrorItem,
      // which rides inside item.* events). Project onto a result-error so the
      // service layer ends the run the same way it does for other providers.
      // Formatted the way the transcript parser formats the rollout's
      // `task_complete.error`, so live and reload show one wording.
      return { type: "result", status: "error", reason: formatProviderError(event.message) };
    case "item.started":
      return translateItemStarted(event.item);
    case "item.updated":
      return translateItemUpdated(event.item);
    case "item.completed":
      return translateItemCompleted(event.item);
  }
}

/**
 * `item.started` opens a tool-shaped item → emit the `tool_use`. Text/thinking
 * items (`agent_message`, `reasoning`) and terminal-only items carry nothing
 * actionable at start, so they drop here and surface at completion.
 *
 * `todo_list` is the exception among the non-tool items: a plan arrives
 * *complete* on `item.started` — captured from `codex exec --json`, the very
 * first thing a `todo_list` item says is all of its rows — so waiting for
 * completion would mean showing the user the plan only once the agent had
 * finished working through it. See {@link todoEvent}.
 */
function translateItemStarted(item: ThreadItem): AgentEvent | null {
  const rolloutOnly = translateRolloutOnlyItem(item);
  // A compaction/user-message item says nothing at *start* — it is only
  // meaningful once complete, so both drop here even when recognised.
  if (rolloutOnly !== undefined) return null;

  switch (item.type) {
    case "command_execution":
      return toolUse("Bash", item.id, { command: item.command });
    case "file_change":
      return toolUse("Edit", item.id, { changes: item.changes });
    case "mcp_tool_call":
      return toolUse(mcpToolName(item), item.id, item.arguments);
    case "web_search":
      return toolUse("WebSearch", item.id, { query: item.query });
    case "todo_list":
      return todoEvent(item);
    case "agent_message":
    case "reasoning":
    case "error":
      return null;
  }
}

/**
 * `item.updated` re-emits whatever the item can currently say in full.
 *
 * Tool items re-emit their `tool_use` (idempotent on the same callId), and
 * `todo_list` re-emits its whole list — that is where a plan's *progress*
 * arrives, one `item.updated` per step ticked off, so dropping it would leave
 * the initial plan frozen on screen for the length of the turn.
 *
 * Partial `agent_message` / `reasoning` text is still dropped here, and that is
 * not the same call: text is a delta that would double-count against the whole
 * message arriving again at `item.completed`. A `task_list` is defined as a
 * replace-not-merge snapshot, so re-emitting one is idempotent by construction —
 * there is nothing to double-count.
 */
function translateItemUpdated(item: ThreadItem): AgentEvent | null {
  // Same reasoning as `item.started`: neither has a mid-flight update worth
  // rendering, and re-emitting a compaction here would double-count it.
  const rolloutOnly = translateRolloutOnlyItem(item);
  if (rolloutOnly !== undefined) return null;

  switch (item.type) {
    case "command_execution":
      return toolUse("Bash", item.id, { command: item.command });
    case "file_change":
      return toolUse("Edit", item.id, { changes: item.changes });
    case "mcp_tool_call":
      return toolUse(mcpToolName(item), item.id, item.arguments);
    case "web_search":
      return toolUse("WebSearch", item.id, { query: item.query });
    case "todo_list":
      return todoEvent(item);
    case "agent_message":
    case "reasoning":
    case "error":
      return null;
  }
}

/**
 * `item.completed` is the terminal state. Text/thinking items emit their whole
 * content here; tool items emit their `tool_result`.
 */
function translateItemCompleted(item: ThreadItem): AgentEvent | null {
  const rolloutOnly = translateRolloutOnlyItem(item);
  if (rolloutOnly !== undefined) return rolloutOnly;

  switch (item.type) {
    case "agent_message":
      return { type: "text", content: (item as AgentMessageItem).text };
    case "reasoning":
      return { type: "thinking", content: (item as ReasoningItem).text };
    case "command_execution":
      return commandResult(item);
    case "file_change":
      return fileChangeResult(item);
    case "mcp_tool_call":
      return mcpResult(item);
    case "web_search":
      return toolResult(item.id, item.query, false);
    case "todo_list":
      return todoEvent(item);
    case "error":
      // Non-fatal item-level error. Surface as adapter_specific rather than a
      // result-error: the turn continues, and turn.completed/turn.failed is
      // the authoritative run terminator.
      return {
        type: "adapter_specific",
        adapter: "codex",
        payload: { kind: "item_error", message: (item as ErrorItem).message },
      };
  }
}

function commandResult(item: CommandExecutionItem): AgentEvent {
  const isError = item.status === "failed" || (item.exit_code !== undefined && item.exit_code !== 0);
  return toolResult(item.id, item.aggregated_output, isError);
}

function fileChangeResult(item: FileChangeItem): AgentEvent {
  // The SDK reports a change LIST ({path, kind}), not diff text — summarise it
  // (the full diff lives in the session rollout if a consumer ever needs it).
  const summary = item.changes.map((c) => `${c.kind}: ${c.path}`).join("\n");
  return toolResult(item.id, summary, item.status === "failed");
}

function mcpResult(item: McpToolCallItem): AgentEvent {
  if (item.error) return toolResult(item.id, item.error.message, true);
  const content = mcpContentText(item.result?.content);
  return toolResult(item.id, content, item.status === "failed");
}

/**
 * The running to-do list → {@link AgentEvent} `task_list`.
 *
 * **The SDK's shape is lossier than Codex's own.** `TodoItem` is
 * `{text, completed}` — a boolean — while the `update_plan` call Codex writes
 * into its rollout carries a three-valued `status` (`pending` / `in_progress` /
 * `completed`, all three observed in real rollouts). The step Codex is working
 * on right now is therefore reachable from the transcript but not from this
 * stream, so `completed: false` widens to `pending` and nothing here invents an
 * in-progress row; that is the SDK's information, not ours to guess at.
 *
 * The loss is not one a user can see, though, and the reason is worth writing
 * down so nobody spends effort recovering it: this event's payload never reaches
 * a browser. `services/claude.ts` projects it onto a `tool_use` that the SSE
 * layer collapses into a bare `message_update`, and the browser answers that by
 * refetching the transcript — which for Codex is the rollout, with the
 * three-valued `status`. The event's job is to say *when* to look, not what to
 * show. Which is exactly why it has to fire at `item.started` and `item.updated`
 * as well as at completion.
 */
function todoEvent(item: TodoListItem): AgentEvent {
  return {
    type: "task_list",
    items: item.items.map((todo) => ({ content: todo.text, status: todo.completed ? "completed" : "pending" })),
  };
}

/** MCP servers expose tools as `<server>__<tool>` to keep parity with the bridge naming. */
function mcpToolName(item: McpToolCallItem): string {
  return `${item.server}__${item.tool}`;
}

/**
 * Flatten an MCP result `content` array (ContentBlock[]) to plain text. Text
 * blocks contribute their `text`; non-text blocks (images, resources) are
 * JSON-stringified so nothing is silently dropped.
 */
function mcpContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
        return String((block as { text?: unknown }).text ?? "");
      }
      return safeStringify(block);
    })
    .join("\n");
}

function buildUsage(usage: { input_tokens: number; output_tokens: number } | null | undefined): TokenUsage {
  // Subscription mode reports token counts but no USD cost — leave costUsd
  // undefined (the UI already guards `costUsd != null`).
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
  };
}

function toolUse(toolName: string, callId: string, input: unknown): AgentEvent {
  return { type: "tool_use", toolName, input, callId };
}

function toolResult(callId: string, content: string, isError: boolean): AgentEvent {
  return { type: "tool_result", callId, content, isError };
}

function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/**
 * Per-event diagnostic logging. Verbose by design (debug level), mirroring the
 * OR adapter — item errors and stream-fatal errors also surface at warn/error
 * so they aren't lost at info level.
 */
function logEvent(event: ThreadEvent): void {
  switch (event.type) {
    case "thread.started":
      log.debug(`event thread.started — threadId=${event.thread_id}`);
      break;
    case "turn.started":
      log.debug("event turn.started");
      break;
    case "turn.completed":
      log.debug(`event turn.completed — inputTokens=${event.usage?.input_tokens ?? "n/a"}, outputTokens=${event.usage?.output_tokens ?? "n/a"}`);
      break;
    case "turn.failed":
      log.error(`event turn.failed — ${maskSecrets(event.error.message)}`);
      break;
    case "error":
      log.error(`event error (fatal) — ${maskSecrets(event.message)}`);
      break;
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const item = event.item;
      if (item.type === "error") {
        log.warn(`event ${event.type} — item error: ${item.message}`);
      } else {
        log.debug(`event ${event.type} — item ${item.type} (id=${item.id})`);
      }
      break;
    }
  }
}
