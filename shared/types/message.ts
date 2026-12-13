export interface ParsedMessage {
  role: "user" | "assistant" | "system";
  type: "text" | "thinking" | "tool_use" | "tool_result" | "system";
  content: string;
  toolName?: string;
  /** Native namespace, separate from the legacy bare tool name. */
  toolNamespace?: string;
  /** Native inter-agent record, never a root assistant generation. */
  collaboration?: {
    id?: string;
    author?: string;
    recipient?: string;
    /** CLI envelope kind (MESSAGE, FINAL_ANSWER, or a future value). */
    kind?: string;
    encrypted?: boolean;
  };
  toolUseId?: string;
  /**
   * Where the tool executed: "local" for tools run by the agent process (Claude
   * Code tools, MCP tools, a harness's own function calls), "openrouter_server"
   * for tools executed on the provider's servers. Absent ⇒ local.
   *
   * Nothing writes the second value today — the OpenRouter harness that did was
   * removed. It stays because the paired field in `shared/types/stream.ts` is a
   * published interface, and because transcripts written before the removal
   * still carry it.
   */
  toolSource?: "local" | "openrouter_server";
  isBuiltInCommand?: boolean;
  /**
   * On a user-role text message the user did not type: the summary a
   * compaction carries the earlier conversation in (the CLI's `/compact` and
   * auto-compact, or callboard's "Compress earlier messages"). Set by parsers
   * that can tell; seeded harnesses carry the summary as plain text, which
   * {@link isCompressionSummaryText} recognises. Absent ⇒ an ordinary message.
   */
  isCompactSummary?: boolean;
  /**
   * On a user-role text message the CLI wrote for a local slash command — its
   * `<local-command-stdout>` / `-stderr>` output, or an envelope the parser
   * could not project — not anything the user typed. Set by the Claude parser; {@link isLocalCommandText} recognises the
   * same rows elsewhere. Absent ⇒ an ordinary message.
   */
  isCommandOutput?: boolean;
  timestamp?: string;
  teamName?: string;
  /**
   * Present on system messages: `compact_boundary`, `clear_boundary`,
   * `interrupted`, `session_error` (a provider/API failure that ended a turn —
   * written by the pi and Codex parsers, worded by the backend's
   * `formatProviderError`; never part of model history), `background_task`, `agent_message`,
   * `callboard_notice` (a ride-along notice block split off the front of a
   * user message — see `splitRideAlongMessages` in rideAlong.ts; a client that
   * does not know the value renders it as a plain system divider).
   */
  subtype?: string;
  /**
   * Outcome a `background_task` marker is reporting — `completed`, `failed`,
   * `stopped`, … Taken verbatim from the CLI's notification rather than
   * narrowed to a union, since the CLI owns the vocabulary and a value this
   * build hasn't seen should still render. Absent when the notice declares no
   * status.
   */
  backgroundTaskStatus?: string;
  /**
   * The engine's background-task id, on both ends of a background task:
   *
   * - on the **`tool_result`** that launched one (a Bash call with
   *   `run_in_background`), where it means "this call started work that
   *   outlives the turn";
   * - on the **`background_task`** system marker that later reports the
   *   outcome, where it means "this is the task that ended".
   *
   * Pairing the two is how the UI tells a background task that is still
   * running from one that has finished — a launching result with no marker
   * bearing its id is, by definition, still going. Taken from the transcript's
   * own `toolUseResult.backgroundTaskId` and `<task-id>` fields rather than
   * parsed out of the "Command running in background with ID: …" prose, which
   * is written for the model to read, not for us.
   *
   * Absent on the launching side for transcripts written before callboard
   * recorded it; a pre-existing chat therefore shows no pending state rather
   * than a wrong one.
   */
  backgroundTaskId?: string;
  /**
   * On a `background_task` marker: every task the notice accounts for, however
   * many. On the launching side it is never set — one `tool_result` starts one
   * task.
   *
   * Separate from `backgroundTaskId` because the two answer different
   * questions, and one field cannot answer both. *Attribution* ("which call
   * does this outcome belong to?") demands exactly one id and must stay silent
   * when a notice covers several. *Settling* ("has this task been accounted
   * for?") just needs membership, and is right to accept all of them. The
   * resume-time orphan notice is where they diverge: it names one id per
   * orphaned task, so collapsing the two fields left every task from a
   * multi-task notice looking like it was still running, forever.
   */
  backgroundTaskIds?: string[];
  /** Model name from the API response, e.g. "claude-opus-4-6" */
  model?: string;
  /** Git branch at the time this message was recorded */
  gitBranch?: string;
  /**
   * Token usage from the API response.
   *
   * **This field is the responses debug panel's row filter** — an assistant
   * message without it produces no row at all — so a parser that drops it makes
   * the panel blank for that engine rather than sparse.
   *
   * A sub-field is `undefined` when the engine does not report it and `0` when
   * it reported none; the two are not interchangeable, and no parser may
   * default one into the other. Cache-write availability, for instance:
   *
   *   claude-code  cache read ✓  cache write ✓
   *   codex        cache read ✓  cache write ✗ — OpenAI bills no cache writes
   *                                             and reports no such metric
   *   pi           cache read ✓  cache write ✓
   *
   * ## What an *existing* chat shows
   *
   * Populating these fields per engine is a **parser** change, so it reaches a
   * chat already on disk only if the number is still on disk. It was for pi and
   * it was not for the retired ACP harness, and the difference is where each
   * engine's transcript sits relative to translation:
   *
   * - **pi** — retroactive. A pi session file is pi's own format, and it has
   *   always recorded `usage`, `stopReason`, `responseId` and the `cost`
   *   breakdown. The parser was simply not reading them, so existing pi chats
   *   light up on reparse with no migration.
   * - **acp** (retired) — was forward-only. Its transcripts stored callboard's own
   *   already-normalized `AgentEvent`s, so whatever the *writer* dropped was
   *   gone before the file was written — the general lesson for any engine
   *   whose transcript callboard writes itself.
   *
   * Worth knowing before reading a blank column as a bug in the fix.
   */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    /** Reasoning-trace tokens billed as output, when the adapter reports them. */
    reasoning_tokens?: number;
  };
  /**
   * USD cost for this response, when the adapter exposes it.
   *
   * Reported by **pi** (from `usage.cost.total`), taken per-turn so a row shows
   * its own spend rather than the chat's. (The retired ACP harness also
   * reported one.)
   *
   * Never populated for **claude-code** or **codex**, and not for want of
   * trying: the Agent SDK's JSONL records no cost field anywhere (surveyed
   * across the local session logs), and a Codex rollout has none either —
   * subscription runs are not priced per call. Deriving one from token counts
   * and a price table would be a guess wearing a cost's clothing, so the column
   * stays blank for those two.
   */
  costUsd?: number;
  /** End-to-end duration of the assistant turn that produced this message, in ms, when the transcript records it. */
  durationMs?: number;
  /** API service tier, e.g. "standard" */
  serviceTier?: string;
  /**
   * Image IDs attached to this message — user-sent images on user messages,
   * or images the agent read (e.g. Read tool on an image file) on tool_result
   * messages. Served from GET /api/images/:id.
   */
  imageIds?: string[];

  // ── Debug / metrics fields ──

  /**
   * Why the model stopped: "end_turn", "tool_use", "max_tokens", or null for
   * streaming partials.
   *
   * Not narrowed to a union, because the vocabulary is per-engine and a value
   * this build has not seen must still render. Parsers translate into the three
   * names above **only** when the engine reports the same closed concept under a
   * different spelling — pi's `stop`/`length`/`toolUse` do, and are renamed.
   * Everything else passes through verbatim (the retired ACP harness, for
   * instance, sent `refusal` and `cancelled` alongside these names).
   *
   * A vocabulary that describes something other than why the *model* stopped
   * is namespaced, not translated. The retired Cline harness reported why its
   * agent *loop* finished and sent `loop:completed`, `loop:max_iterations`, … —
   * the prefix was the statement that the value describes the loop, so it could
   * share this column with pi's model-level `error` without colliding. Follow
   * the same rule for the next engine that needs it.
   *
   * Absent for **codex**: a rollout carries no stop reason in any line type —
   * confirmed by a census over every `event_msg` and `response_item` in the 361
   * rollouts on the development machine. The turn-level `task_complete` says a
   * turn ended, not why the model yielded, and inferring one from "this
   * generation was followed by a tool call" would be callboard's inference
   * printed in an engine's column.
   */
  stopReason?: string | null;
  /**
   * On the last message of an engine turn: the engine's own transcript says
   * the turn ended here. Set by a parser only from an explicit turn-end
   * record, never inferred from what follows:
   *
   *   codex        the turn's closing `task_complete` event
   *   claude-code  not set; `stopReason: "end_turn"` already says it
   *
   * Separate from {@link stopReason}, which is the engine's own vocabulary for
   * why the *model* stopped, shown verbatim in the debug panel (and absent for
   * Codex, see above). This is a structural fact about the transcript, "a new
   * turn starts after this", which the action-group duration uses so the idle
   * time between two turns never counts as work. Absent ⇒ unknown, not "the
   * turn goes on".
   */
  endsTurn?: true;
  /**
   * Speed mode: "standard" or "fast". Anthropic-only — it comes off
   * `usage.speed` in the Claude Code JSONL, and no other engine has the
   * concept, let alone the field.
   */
  speed?: string;
  /** Inference geography hint from the API. Anthropic-only, as {@link speed}. */
  inferenceGeo?: string;
  /**
   * The **engine's own** request/response id, for support escalation. Claude
   * Code takes it from the JSONL line, Codex from the rollout's `turn_id`, pi
   * from the provider's `responseId`.
   *
   * Never synthesized. An engine that mints no request id (the retired ACP
   * harness was one) leaves this unset, and the panel's Req ID column shows a dash — an id
   * callboard invented would look like one a user could quote to a vendor.
   * Row *grouping* is a separate concern and uses {@link generationKey}.
   */
  requestId?: string;
  /**
   * Unique key identifying a single model generation within the responses
   * debug table. For Claude Code this equals `requestId` (every API call
   * already has its own id). A harness that reuses one `requestId` across all
   * intra-cycle turns needs its transcript parser to synthesise `generationKey`
   * as `"<requestId>/<turnNumber>"` instead, giving each generation a distinct
   * identity the debug panel can group on. Falls back to `requestId` when
   * absent.
   *
   * An **identity, not a datum**. Codex uses `"<turnId>/<genIndex>"` and pi
   * `"pi:<sessionId>/<entryId>"` (its session entries *are* generations), both
   * namespaced by session id because a chat's messages are the concatenation of
   * several session files and a bare index would merge entry 0 of one with entry
   * 0 of the next into a single row.
   *
   * The retired ACP and Cline harnesses minted **none**. A positional turn key
   * was added for them and then removed: the panel's `__ungrouped_N` fallback
   * already numbers rows per message, and the parser annotates exactly one
   * message per turn, so the key
   * changed the row count from N to N. Only mint one where an engine really does
   * emit several messages for a single generation.
   */
  generationKey?: string;
  /** Server-side tool usage counts */
  serverToolUse?: { webSearchRequests?: number; webFetchRequests?: number };
  /** Ephemeral cache tier breakdown */
  cacheCreation?: { ephemeral5m?: number; ephemeral1h?: number };
  /** Milliseconds since the previous message in the conversation */
  deltaMs?: number;
  /** Milliseconds per output token (deltaMs / output_tokens), when output_tokens > 0 */
  msPerOutputToken?: number;
}
