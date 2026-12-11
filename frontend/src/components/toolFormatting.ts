import { callboardUiTool, isCallboardUiTool } from "shared/types/callboard-ui-tools.js";
/**
 * Provider-agnostic tool-call formatting for the chat UI.
 *
 * Tool names arrive in different shapes depending on the session provider:
 *
 * - **Claude Code** — native PascalCase tools (`Read`, `Bash`, `Edit`, …) and
 *   MCP tools as `mcp__<server>__<tool>` (e.g. `mcp__callboard-tools__create_canvas`).
 * - **OpenRouter** — removed as a harness, but its snake_case names (`bash`,
 *   `read_file`, `edit_file`, `grep_files`, …) are kept in the table below: they
 *   are not OR-specific spellings, and other agents reach several of the same
 *   cases. Bare-named in-process callboard tools (`render_file`,
 *   `create_canvas`, …) are still produced by pi.
 * - **Codex** — normalized `Bash` / `Edit` / `WebSearch` names (but `Edit`
 *   carries a change-list input, not `{file_path, old_string, new_string}`),
 *   and MCP tools as `<server>__<tool>` (e.g. `callboard-tools__render_file`).
 * - **camelCase inputs** — the retired ACP harness (OpenCode) sent lowercase
 *   names (`read`, `glob`, `task`, `bash`) with **camelCase** input keys
 *   (`filePath`, not `file_path`). Its transcripts are no longer reachable from
 *   a live harness, but the `filePath` / `oldString` probes stay as generic
 *   coverage: the fallback only works if it probes the keys real agents send.
 * - **pi** — seven lowercase built-ins (`read`, `bash`, `edit`, `write`,
 *   `grep`, `find`, `ls`) with plain `path` / `command` / `pattern` inputs, plus
 *   bare-named in-process callboard tools. Its keys read off the shipped
 *   typebox schemas, not guessed: `read {path, offset, limit}`,
 *   `bash {command, timeout}`, `edit {path, edits[{oldText,newText}]}`,
 *   `write {path, content}`, `grep {pattern, path, glob, …}`,
 *   `find {pattern, path, limit}`, `ls {path, limit}`.
 *
 *   Most of those would land on `fallbackSummary` and come out roughly right by
 *   accident. They get dedicated cases anyway — that accident is exactly what
 *   #318 found broken for OpenCode (since retired), and `edit` in particular has no fallback
 *   that can say how many edits it made.
 *
 * This module parses every one of those conventions down to a bare tool name,
 * renders a short display name, and produces the one-line contextual summary
 * shown in the tool-call header (" - package.json", " - 'npm test'", …).
 */

export interface ParsedToolName {
  /** MCP server name, when the raw name follows an MCP naming convention. */
  server?: string;
  /** Bare tool name (last segment). */
  tool: string;
}

/** Split a raw tool name into `{server?, tool}` across provider conventions. */
export function parseToolName(raw: string): ParsedToolName {
  // Claude Code convention: mcp__<server>__<tool>
  if (raw.startsWith("mcp__")) {
    const rest = raw.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep > 0) return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
    return { tool: rest };
  }
  // Codex / bare external-MCP convention: <server>__<tool>
  const sep = raw.indexOf("__");
  if (sep > 0) return { server: raw.slice(0, sep), tool: raw.slice(sep + 2) };
  return { tool: raw };
}

/**
 * Short display name for the tool-call header. MCP-prefixed names collapse to
 * the bare tool (`mcp__callboard-tools__create_canvas` → `create_canvas`);
 * everything else renders verbatim. Pair with `title={rawName}` so the full
 * name stays one hover away.
 */
export function getToolDisplayName(raw: string): string {
  return parseToolName(raw).tool;
}

/**
 * True when `raw` refers to the given callboard-tools tool under any provider
 * convention: `mcp__callboard-tools__<tool>` (Claude), `callboard-tools__<tool>`
 * (Codex), or bare `<tool>` (pi's in-process tools carry no server prefix).
 */
export function isCallboardTool(raw: string, tool: string, namespace?: string): boolean {
  if (isCallboardUiTool(tool)) return callboardUiTool(raw, namespace) === tool;
  const parsed = parseToolName(raw);
  return parsed.tool === tool && (parsed.server === undefined || parsed.server === "callboard-tools");
}

const SUMMARY_MAX = 40;

function truncate(text: string, max = SUMMARY_MAX): string {
  return text.length > max ? text.substring(0, max) + "..." : text;
}

function basename(path: string): string {
  return path.split("/").pop() || path;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Codex `Edit` input: a change list instead of a single-file diff. */
interface CodexFileChange {
  path?: string;
  kind?: string;
}

function summarizeCodexChanges(changes: CodexFileChange[]): string {
  const named = changes.filter((c) => typeof c?.path === "string" && c.path);
  if (named.length === 0) return "";
  if (named.length === 1) return ` - ${basename(named[0].path!)}`;
  return ` - ${basename(named[0].path!)} +${named.length - 1} more`;
}

/**
 * pi's `edit` takes `{ path, edits: [{ oldText, newText }] }` — a change *list*,
 * like Codex's `Edit`, but keyed differently and scoped to one file.
 *
 * The file alone is what the path probe would give; the count is the part that
 * says whether this was a one-line tweak or a rewrite. An `edit` with no list
 * belongs to some other harness and gets the plain path.
 */
function summarizePiEdits(input: Record<string, unknown>): string {
  const count = Array.isArray(input.edits) ? input.edits.length : 0;
  // No edit list ⇒ not pi's shape (a camelCase `{ filePath, … }` edit, say). Defer to the shared
  // path probe rather than inventing a count.
  if (count === 0) return path2(input);
  const suffix = path2(input);
  if (!suffix) return ` - ${count} edit${count === 1 ? "" : "s"}`;
  return count > 1 ? `${suffix} (${count} edits)` : suffix;
}

/**
 * Last-resort summary for tools without a dedicated case (unknown MCP tools,
 * future harness tools): probe common input fields in priority order.
 */
function fallbackSummary(input: Record<string, unknown>): string {
  const path = input.file_path ?? input.filePath ?? input.path ?? input.notebook_path;
  if (typeof path === "string" && path) return ` - ${basename(path)}`;
  if (typeof input.url === "string" && input.url) return ` - ${hostnameOf(input.url)}`;
  for (const key of ["query", "pattern"] as const) {
    const val = input[key];
    if (typeof val === "string" && val) return ` - '${truncate(val)}'`;
  }
  if (typeof input.command === "string" && input.command) return ` - ${truncate(input.command)}`;
  for (const key of ["name", "title", "description", "question", "message", "status", "content"] as const) {
    const val = input[key];
    if (typeof val === "string" && val) return ` - ${truncate(val)}`;
  }
  return "";
}

/**
 * One-line contextual summary appended to the tool name in the chat UI.
 * `content` is the JSON-stringified tool input. Returns "" when nothing
 * useful can be extracted (header then shows just the tool name).
 */
export function getToolSummary(toolName: string, content: string): string {
  try {
    const input = JSON.parse(content);
    if (!input || typeof input !== "object") return "";
    if (toolName.startsWith("collaboration.")) {
      const target = input.task_name ?? input.target;
      return typeof target === "string" ? ` - ${truncate(target)}` : "";
    }
    const { tool } = parseToolName(toolName);

    switch (tool) {
      // ---- Server-side / hosted tools --------------------------------------
      // `web_search` is Codex's and Cursor's; `web_fetch` is a common agent name.
      // The model's input usually isn't preserved (content is "{}"), so fall
      // back to a generic label when the recoverable fields are absent.
      case "web_search":
        return input.query ? ` - '${input.query}'` : " - web search";
      case "web_fetch":
        if (input.url) return ` - ${hostnameOf(input.url)}`;
        return input.title ? ` - ${input.title}` : " - web fetch";

      // ---- File reads/writes (Claude PascalCase + snake_case harnesses) ---
      case "Read":
      case "read_file":
      case "Write":
      case "write_file":
        return path2(input);
      case "Edit":
        // Codex emits Edit with a change-list input rather than Claude's
        // {file_path, old_string, new_string}.
        if (Array.isArray(input.changes)) return summarizeCodexChanges(input.changes);
        return path2(input);
      case "MultiEdit":
      case "edit_file":
        return path2(input);
      case "NotebookEdit":
      case "edit_notebook":
        return input.notebook_path ? ` - ${basename(input.notebook_path)}` : path2(input);

      // ---- Shell -----------------------------------------------------------
      case "Bash":
      case "bash":
      case "monitor":
        return input.command ? ` - ${truncate(input.command)}` : "";
      case "exec_command": {
        // Codex's shell tool, as reloaded from a rollout. `cmd` is a string in
        // every rollout seen; an argv array is joined in case one is not.
        const cmd = Array.isArray(input.cmd) ? input.cmd.filter((p: unknown) => typeof p === "string").join(" ") : input.cmd;
        return typeof cmd === "string" && cmd ? ` - ${truncate(cmd)}` : "";
      }

      // ---- Lowercase file tools: pi and camelCase-input agents --------------
      // These names collide. pi's inputs are `path`; others send `filePath`.
      // `path2` probes both (plus Claude's `file_path`), so one case serves
      // every harness that names its tools this way — which is the point of
      // having a shared formatter rather than a per-provider one.
      case "read":
      case "write":
      case "ls":
        return path2(input);
      case "edit":
        // pi sends `{ path, edits: [...] }`; the camelCase shape is
        // `{ filePath, oldString, newString }`. Only the first has a count
        // worth showing, and `summarizePiEdits` falls through to the shared
        // path probe when there is no edit list.
        return summarizePiEdits(input);
      case "find":
        return input.pattern ? ` - ${truncate(String(input.pattern))}` : path2(input);

      // ---- Search / navigation ----------------------------------------------
      // pi's is the bare `grep`, with the same `pattern` key as the other two.
      case "Grep":
      case "grep_files":
      case "grep":
        return input.pattern ? ` - '${input.pattern}'` : "";
      case "Glob":
      case "glob":
        return input.pattern ? ` - ${input.pattern}` : "";
      case "list_directory":
        return input.path ? ` - ${input.path}` : "";
      case "WebFetch":
        return input.url ? ` - ${hostnameOf(input.url)}` : "";
      case "WebSearch":
        return input.query ? ` - '${input.query}'` : "";

      // ---- Agents / tasks (Claude Task + snake_case equivalents) ------------
      case "Task":
      case "spawn_subagent":
        return input.description ? ` - ${truncate(input.description)}` : "";
      case "spawn_subagents":
        return Array.isArray(input.subagents) ? ` - ${input.subagents.length} subagents` : "";
      case "task_create":
        return input.content ? ` - ${truncate(input.content)}` : "";
      case "task_update":
        return input.state ? ` - ${input.state}` : "";
      case "skill":
        return input.name ? ` - ${input.name}` : "";
      case "tool_search":
        return input.query ? ` - '${truncate(input.query)}'` : "";
      case "tool_load":
        return Array.isArray(input.names) ? ` - ${truncate(input.names.join(", "))}` : "";
      case "ask_user_question":
        return input.question ? ` - ${truncate(input.question)}` : "";

      // ---- Plural-input built-ins (from the retired Cline harness) ----------
      // These tools are plural where the others are singular — they read N
      // files, run N commands and fetch N urls per call — so the summaries
      // name the first item and count the rest rather than dropping to the
      // generic fallback. Shapes were verified against Cline's own zod schemas.
      // Cline is gone, but the names are generic enough (`apply_patch`,
      // `editor`, …) that another engine may emit them, and a summary is
      // harmless where it is not reached — the same call made for OpenRouter's
      // snake_case names above.
      case "read_files":
        return listSummary(input.files, (f) => basename(field(f, "path")));
      case "search_codebase":
        return listSummary(input.queries, (q) => `'${String(q)}'`);
      case "run_commands":
        // Each entry is either a bare string or `{ command, args }`.
        return listSummary(input.commands, (c) => truncate(typeof c === "string" ? c : field(c, "command")));
      case "fetch_web_content":
        return listSummary(input.requests, (r) => hostnameOf(field(r, "url")));
      case "editor":
        return input.path ? ` - ${basename(String(input.path))}` : "";
      case "apply_patch":
        // The patch body is the only field; its first `*** …File: <path>` marker
        // is the useful part, and the whole diff is far too long to inline.
        return patchSummary(input.input);
      case "skills":
        return input.skill ? ` - ${String(input.skill)}` : "";
      case "ask_question":
        return input.question ? ` - ${truncate(String(input.question))}` : "";
      case "submit_and_exit":
        return input.summary ? ` - ${truncate(String(input.summary))}` : "";

      // ---- callboard-tools (matched by bare name for all providers) ---------
      case "render_file":
        if (input.file_path) return ` - ${basename(input.file_path)}`;
        if (input.url) {
          try {
            const urlName = new URL(input.url).pathname.split("/").pop();
            return urlName ? ` - ${urlName}` : ` - ${input.url}`;
          } catch {
            return ` - ${input.url}`;
          }
        }
        return "";
      case "create_canvas":
        return input.name ? ` - ${input.name}` : "";
      case "update_canvas":
      case "read_canvas":
        return input.canvas_id ? ` - ${input.canvas_id}` : "";
      case "create_storage_key":
      case "list_storage_items":
      case "delete_storage_key":
        return input.key ? ` - ${String(input.key)}` : "";
      case "read_storage_item":
      case "save_storage_item":
      case "delete_storage_item":
        return input.key && input.name ? ` - ${String(input.key)}/${String(input.name)}` : input.key ? ` - ${String(input.key)}` : "";
      case "read_artifact":
      case "save_artifact":
      case "delete_artifact":
        return input.id ? ` - ${String(input.id)}${input.version ? ` v${String(input.version)}` : ""}` : "";
      case "render_artifact":
        return input.id ? ` - ${String(input.id)}${input.storage_key ? ` (${String(input.storage_key)})` : ""}` : "";

      // ---- long-running / delegating callboard tools -----------------------
      // These are the calls that leave something running (or the agent
      // blocked), so the summary names the thing being waited on rather than
      // the parameters — it is the header a user scans when asking "what is
      // this chat stuck on?".
      case "wait":
        // The condition outranks the flavour text: "waiting for CI" is the
        // answer to that question; "Contemplating semicolons" is decoration.
        if (input.require_condition) return ` - ${truncate(String(input.require_condition))}`;
        if (input.seconds) return ` - ${String(input.seconds)}s${input.flavor ? `, ${truncate(String(input.flavor))}` : ""}`;
        return input.flavor ? ` - ${truncate(String(input.flavor))}` : "";
      case "wait_condition_met":
        return input.satisfied === false ? " - abandoned" : " - condition met";
      case "start_chat_session":
        return input.prompt ? ` - ${truncate(String(input.prompt))}` : input.folder ? ` - ${basename(String(input.folder))}` : "";
      case "continue_chat":
        return input.chatId ? ` - ${String(input.chatId)}` : "";
      case "talk_to_agent":
      case "deploy_agent":
        return input.targetAlias ? ` - @${String(input.targetAlias)}` : "";
      case "spawn_job":
        return input.jobId ? ` - ${String(input.jobId)}` : "";

      default:
        return fallbackSummary(input);
    }
  } catch {
    return "";
  }
}

/**
 * The "why" behind a shell call, for the two-line tool-call header: the model's
 * own reason as the headline, the command it ran underneath.
 */
export interface ToolIntent {
  /** The reason, collapsed to one line. Never empty. */
  description: string;
  /** The command collapsed to one line and capped at `INTENT_DETAIL_MAX`, or null when there is none. */
  detail: string | null;
  /** The command as sent (trimmed, capped at `INTENT_DETAIL_TITLE_MAX`), for the tooltip. Null exactly when `detail` is. */
  detailFull: string | null;
}

/**
 * Shell tools whose input carries a reason alongside the command: Claude `Bash`
 * and `Monitor`, and the lowercase `bash` / `monitor` other harnesses (pi, …)
 * send, all as `{ command, description }`. Deliberately a short allow-list.
 *
 * Codex is not here. Its live calls arrive as `Bash { command }` (the SDK's
 * `command_execution` item keeps no reason), and the `justification` a reloaded
 * `exec_command` may carry is rare, reload-only and phrased as an approval
 * question rather than an intent.
 *
 * `Task` / `spawn_subagent` already lead with their description in
 * `getToolSummary`, and an arbitrary MCP tool's `description` is usually data
 * (a job description, an issue body), not intent — so neither is here, and an
 * MCP-prefixed name never matches even when its bare tool is `bash`.
 */
const INTENT_TOOLS = new Set(["Bash", "bash", "Monitor", "monitor"]);

/**
 * Display caps for the command line. Commands with descriptions run to tens of
 * thousands of characters (heredocs); the header shows a line's worth and the
 * tooltip a screenful. The expanded input view still has all of it.
 */
export const INTENT_DETAIL_MAX = 300;
export const INTENT_DETAIL_TITLE_MAX = 2000;

/** Collapse every run of whitespace (newlines included) to one space, and trim. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function capWithEllipsis(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}

/**
 * The reason a shell call gives for itself, plus its command, or null when the
 * call has no usable reason (then the header stays `getToolSummary`'s).
 * `content` is the JSON-stringified tool input.
 */
export function getToolIntent(toolName: string, content: string): ToolIntent | null {
  const parsed = parseToolName(toolName);
  if (parsed.server !== undefined || !INTENT_TOOLS.has(parsed.tool)) return null;
  let input: unknown;
  try {
    input = JSON.parse(content);
  } catch {
    return null;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { description: reason, command } = input as Record<string, unknown>;
  const description = typeof reason === "string" ? oneLine(reason) : "";
  if (!description) return null;
  const full = typeof command === "string" ? command.trim() : "";
  if (!full) return { description, detail: null, detailFull: null };
  return {
    description,
    detail: capWithEllipsis(oneLine(full), INTENT_DETAIL_MAX),
    detailFull: capWithEllipsis(full, INTENT_DETAIL_TITLE_MAX),
  };
}

/** One string field off an unknown object, or "" when it is not there. */
function field(item: unknown, key: string): string {
  if (!item || typeof item !== "object") return "";
  const value = (item as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/**
 * ` - <first>` for a one-item list, ` - <first> +N more` beyond that.
 *
 * Some tools (originally Cline's) take arrays, and a call that reads eight files should say so
 * rather than either naming one (misleading) or listing all eight (unreadable in
 * a one-line summary).
 */
function listSummary(value: unknown, describe: (item: unknown) => string): string {
  if (!Array.isArray(value) || value.length === 0) return "";
  const first = describe(value[0]);
  if (!first) return "";
  return value.length === 1 ? ` - ${first}` : ` - ${first} +${value.length - 1} more`;
}

/**
 * ` - <path>` from the first file marker in an apply_patch body, else a count of
 * how large the patch is.
 *
 * The whole point is that the diff itself must not be inlined — it is routinely
 * hundreds of lines — but "apply_patch" alone says nothing about what is being
 * changed.
 */
function patchSummary(patch: unknown): string {
  if (typeof patch !== "string" || !patch) return "";
  const marker = patch.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m);
  if (marker?.[1]) return ` - ${basename(marker[1].trim())}`;
  return ` - ${patch.split("\n").length} line patch`;
}

/**
 * ` - <basename>` from `file_path` (Claude), `filePath` (camelCase agents, e.g.
 * the retired ACP harness) or `path` (pi, the OR harness), else "".
 */
function path2(input: { file_path?: unknown; filePath?: unknown; path?: unknown }): string {
  const p = input.file_path ?? input.filePath ?? input.path;
  return typeof p === "string" && p ? ` - ${basename(p)}` : "";
}
