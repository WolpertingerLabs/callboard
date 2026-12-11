import { describe, expect, it } from "vitest";
import {
  parseToolName,
  getToolDisplayName,
  getToolSummary,
  getToolIntent,
  isCallboardTool,
  INTENT_DETAIL_MAX,
  INTENT_DETAIL_TITLE_MAX,
} from "./toolFormatting";

const j = (input: unknown) => JSON.stringify(input);

describe("parseToolName", () => {
  it("parses Claude MCP names (mcp__server__tool)", () => {
    expect(parseToolName("mcp__callboard-tools__create_canvas")).toEqual({
      server: "callboard-tools",
      tool: "create_canvas",
    });
  });

  it("parses Codex/OR-bridge MCP names (server__tool)", () => {
    expect(parseToolName("callboard-tools__render_file")).toEqual({
      server: "callboard-tools",
      tool: "render_file",
    });
  });

  it("keeps the full remainder as the tool when it contains further separators", () => {
    expect(parseToolName("mcp__plugin_file-search_file-search__semantic_search")).toEqual({
      server: "plugin_file-search_file-search",
      tool: "semantic_search",
    });
  });

  it("passes through bare names", () => {
    expect(parseToolName("Bash")).toEqual({ tool: "Bash" });
    expect(parseToolName("read_file")).toEqual({ tool: "read_file" });
  });
});

describe("getToolDisplayName", () => {
  it("collapses MCP names to the bare tool", () => {
    expect(getToolDisplayName("mcp__callboard-tools__set_chat_title")).toBe("set_chat_title");
    expect(getToolDisplayName("callboard-tools__notify_user")).toBe("notify_user");
  });

  it("renders native names verbatim", () => {
    expect(getToolDisplayName("Bash")).toBe("Bash");
    expect(getToolDisplayName("spawn_subagent")).toBe("spawn_subagent");
  });
});

describe("isCallboardTool", () => {
  it("matches all three provider conventions", () => {
    expect(isCallboardTool("mcp__callboard-tools__render_file", "render_file")).toBe(true); // Claude
    expect(isCallboardTool("callboard-tools__render_file", "render_file")).toBe(true); // Codex
    expect(isCallboardTool("render_file", "render_file")).toBe(true); // pi (bare)
  });

  it("rejects other servers and other tools", () => {
    expect(isCallboardTool("mcp__other-server__render_file", "render_file")).toBe(false);
    expect(isCallboardTool("mcp__callboard-tools__create_canvas", "render_file")).toBe(false);
  });
});

describe("getToolSummary — Claude Code tools (existing behavior preserved)", () => {
  it("summarizes Read/Write/Edit by basename", () => {
    expect(getToolSummary("Read", j({ file_path: "/a/b/package.json" }))).toBe(" - package.json");
    expect(getToolSummary("Write", j({ file_path: "/x/config.ts" }))).toBe(" - config.ts");
    expect(getToolSummary("Edit", j({ file_path: "/x/main.ts", old_string: "a", new_string: "b" }))).toBe(" - main.ts");
  });

  it("truncates Bash commands at 40 chars", () => {
    const cmd = "npm install --save react react-dom react-router-dom";
    expect(getToolSummary("Bash", j({ command: cmd }))).toBe(` - ${cmd.substring(0, 40)}...`);
    expect(getToolSummary("Bash", j({ command: "ls" }))).toBe(" - ls");
  });

  it("summarizes Grep/Glob patterns and WebFetch hostname", () => {
    expect(getToolSummary("Grep", j({ pattern: "export function" }))).toBe(" - 'export function'");
    expect(getToolSummary("Glob", j({ pattern: "**/*.ts" }))).toBe(" - **/*.ts");
    expect(getToolSummary("WebFetch", j({ url: "https://github.com/foo" }))).toBe(" - github.com");
  });

  it("summarizes WebSearch queries (Claude + Codex)", () => {
    expect(getToolSummary("WebSearch", j({ query: "latest node LTS" }))).toBe(" - 'latest node LTS'");
  });

  it("summarizes callboard MCP tools via the mcp__ prefix", () => {
    expect(getToolSummary("mcp__callboard-tools__create_canvas", j({ name: "Wireframe" }))).toBe(" - Wireframe");
    expect(getToolSummary("mcp__callboard-tools__update_canvas", j({ canvas_id: "cv_123" }))).toBe(" - cv_123");
    expect(getToolSummary("mcp__callboard-tools__render_file", j({ file_path: "/tmp/demo.html" }))).toBe(" - demo.html");
  });

  it("handles hosted web tools with lost input", () => {
    expect(getToolSummary("web_search", j({}))).toBe(" - web search");
    expect(getToolSummary("web_search", j({ query: "latest node" }))).toBe(" - 'latest node'");
    expect(getToolSummary("web_fetch", j({ url: "https://x.dev/a" }))).toBe(" - x.dev");
  });

  it("returns empty string on malformed JSON or non-object input", () => {
    expect(getToolSummary("Bash", "not json")).toBe("");
    expect(getToolSummary("Bash", j("just a string"))).toBe("");
    expect(getToolSummary("Bash", j(null))).toBe("");
  });
});

describe("getToolSummary — snake_case harness tools", () => {
  it("summarizes file tools by path basename", () => {
    expect(getToolSummary("read_file", j({ path: "/a/b/index.ts" }))).toBe(" - index.ts");
    expect(getToolSummary("write_file", j({ path: "out.md", content: "x" }))).toBe(" - out.md");
    expect(getToolSummary("edit_file", j({ path: "/src/app.ts", old_string: "a", new_string: "b" }))).toBe(" - app.ts");
    expect(getToolSummary("edit_notebook", j({ path: "/nb/analysis.ipynb" }))).toBe(" - analysis.ipynb");
  });

  it("summarizes bash/monitor commands", () => {
    expect(getToolSummary("bash", j({ command: "npm test" }))).toBe(" - npm test");
    expect(getToolSummary("monitor", j({ command: "tail -f app.log" }))).toBe(" - tail -f app.log");
  });

  it("summarizes search/navigation tools", () => {
    expect(getToolSummary("grep_files", j({ pattern: "TODO", path: "." }))).toBe(" - 'TODO'");
    expect(getToolSummary("glob", j({ pattern: "src/**/*.test.ts" }))).toBe(" - src/**/*.test.ts");
    expect(getToolSummary("list_directory", j({ path: "src/components" }))).toBe(" - src/components");
  });

  it("summarizes subagents and tasks", () => {
    expect(getToolSummary("spawn_subagent", j({ description: "Review the diff" }))).toBe(" - Review the diff");
    expect(getToolSummary("spawn_subagents", j({ subagents: [{}, {}, {}] }))).toBe(" - 3 subagents");
    expect(getToolSummary("task_create", j({ content: "Run tests" }))).toBe(" - Run tests");
    expect(getToolSummary("task_update", j({ taskId: "1", state: "completed" }))).toBe(" - completed");
  });

  it("summarizes skill/tool_search/tool_load/ask_user_question", () => {
    expect(getToolSummary("skill", j({ name: "deep-research:investigate" }))).toBe(" - deep-research:investigate");
    expect(getToolSummary("tool_search", j({ query: "slack send" }))).toBe(" - 'slack send'");
    expect(getToolSummary("tool_load", j({ names: ["srv__a", "srv__b"] }))).toBe(" - srv__a, srv__b");
    expect(getToolSummary("ask_user_question", j({ question: "Deploy to prod?" }))).toBe(" - Deploy to prod?");
  });

  it("summarizes bare-named callboard tools (OR in-process bridge)", () => {
    expect(getToolSummary("create_canvas", j({ name: "Dashboard" }))).toBe(" - Dashboard");
    expect(getToolSummary("render_file", j({ file_path: "/tmp/chart.png" }))).toBe(" - chart.png");
  });

  it("summarizes storage and artifact tools", () => {
    expect(getToolSummary("mcp__callboard-tools__render_artifact", j({ id: "cramhouse", storage_key: "birds" }))).toBe(" - cramhouse (birds)");
    expect(getToolSummary("render_artifact", j({ id: "cramhouse" }))).toBe(" - cramhouse");
    expect(getToolSummary("save_artifact", j({ id: "cramhouse", content: "<html>" }))).toBe(" - cramhouse");
    expect(getToolSummary("read_artifact", j({ id: "cramhouse", version: 2 }))).toBe(" - cramhouse v2");
    expect(getToolSummary("callboard-tools__save_storage_item", j({ key: "birds", name: "deck.json" }))).toBe(" - birds/deck.json");
    expect(getToolSummary("create_storage_key", j({ key: "birds" }))).toBe(" - birds");
    expect(getToolSummary("delete_storage_key", j({ key: "birds", confirm: true }))).toBe(" - birds");
  });
});

describe("getToolSummary — Codex tools", () => {
  it("summarizes Edit change-lists (single change)", () => {
    expect(getToolSummary("Edit", j({ changes: [{ path: "/a/hello.txt", kind: "add" }] }))).toBe(" - hello.txt");
  });

  it("summarizes Edit change-lists (multiple changes)", () => {
    const changes = [
      { path: "/a/hello.txt", kind: "add" },
      { path: "/b/world.txt", kind: "update" },
      { path: "/c/gone.txt", kind: "delete" },
    ];
    expect(getToolSummary("Edit", j({ changes }))).toBe(" - hello.txt +2 more");
  });

  it("returns empty for an Edit change-list with no usable paths", () => {
    expect(getToolSummary("Edit", j({ changes: [] }))).toBe("");
  });

  it("summarizes Codex MCP names (server__tool)", () => {
    expect(getToolSummary("callboard-tools__create_canvas", j({ name: "Sketch" }))).toBe(" - Sketch");
    expect(getToolSummary("callboard-tools__read_canvas", j({ canvas_id: "cv_9" }))).toBe(" - cv_9");
  });
});

describe("getToolSummary — lowercase tools with camelCase inputs", () => {
  // The shape the retired ACP harness's OpenCode used, kept as generic
  // coverage: lowercase tool names with camelCase inputs reach the fallback
  // rather than a dedicated case. Without `filePath` in the
  // path probe every file operation rendered as a bare "read" / "write" with no
  // indication of which file — the tool card told you nothing.
  it("names the file for camelCase file tools", () => {
    expect(getToolSummary("read", j({ filePath: "/repo/backend/src/index.ts" }))).toBe(" - index.ts");
    expect(getToolSummary("write", j({ filePath: "/repo/notes.md", content: "hi" }))).toBe(" - notes.md");
    expect(getToolSummary("edit", j({ filePath: "/repo/a.ts", oldString: "x", newString: "y" }))).toBe(" - a.ts");
  });

  it("describes a subagent call by what it was sent to do", () => {
    // The one tool with nothing to show while it runs: an agent may report no
    // update at all until the subagent finishes, so the description is the only
    // thing the card can say for its whole (often minutes-long) lifetime.
    expect(getToolSummary("task", j({ description: "Explore repo structure", subagent_type: "explore", prompt: "Explore..." }))).toBe(
      " - Explore repo structure",
    );
  });

  it("keeps working for the lowercase tools that already matched", () => {
    expect(getToolSummary("bash", j({ command: "npm test" }))).toBe(" - npm test");
    expect(getToolSummary("glob", j({ pattern: "**/*.ts" }))).toBe(" - **/*.ts");
    expect(getToolSummary("grep", j({ pattern: "TODO" }))).toBe(" - 'TODO'");
    expect(getToolSummary("webfetch", j({ url: "https://example.com/docs" }))).toBe(" - example.com");
  });
});

describe("getToolSummary — generic fallback for unknown tools", () => {
  it("probes common fields in priority order", () => {
    expect(getToolSummary("some_unknown_tool", j({ path: "/x/y/z.rs" }))).toBe(" - z.rs");
    expect(getToolSummary("some_unknown_tool", j({ url: "https://api.example.com/v1" }))).toBe(" - api.example.com");
    expect(getToolSummary("some_unknown_tool", j({ query: "find me" }))).toBe(" - 'find me'");
    expect(getToolSummary("some_unknown_tool", j({ command: "make build" }))).toBe(" - make build");
    expect(getToolSummary("some_unknown_tool", j({ name: "thing" }))).toBe(" - thing");
    expect(getToolSummary("mcp__callboard-tools__set_chat_title", j({ title: "My chat" }))).toBe(" - My chat");
  });

  it("returns empty when nothing is recognizable", () => {
    expect(getToolSummary("some_unknown_tool", j({ flag: true, count: 3 }))).toBe("");
  });
});

describe("getToolSummary — pi built-ins", () => {
  // Keys read off pi's shipped typebox schemas, not guessed:
  // read {path, offset, limit} · bash {command, timeout} ·
  // edit {path, edits[{oldText,newText}]} · write {path, content} ·
  // grep {pattern, path, glob, …} · find {pattern, path, limit} · ls {path, limit}
  it("names the file for read", () => {
    expect(getToolSummary("read", JSON.stringify({ path: "src/index.ts", offset: 0, limit: 200 }))).toBe(" - index.ts");
  });

  it("names the file for write", () => {
    expect(getToolSummary("write", JSON.stringify({ path: "/repo/notes.md", content: "hi" }))).toBe(" - notes.md");
  });

  it("names the directory for ls", () => {
    expect(getToolSummary("ls", JSON.stringify({ path: "src/components", limit: 50 }))).toBe(" - components");
  });

  it("shows the command for bash", () => {
    expect(getToolSummary("bash", JSON.stringify({ command: "npm install", timeout: 120 }))).toBe(" - npm install");
  });

  it("quotes the pattern for grep", () => {
    expect(getToolSummary("grep", JSON.stringify({ pattern: "TODO", path: "src" }))).toBe(" - 'TODO'");
  });

  it("shows the pattern for find", () => {
    expect(getToolSummary("find", JSON.stringify({ pattern: "*.test.ts", path: "src" }))).toBe(" - *.test.ts");
  });

  // The one case with no honest fallback: `edit` carries a change LIST, so the
  // file alone would hide whether this was a one-line tweak or a rewrite.
  it("counts the edits for a multi-edit", () => {
    const input = {
      path: "src/app.ts",
      edits: [
        { oldText: "a", newText: "b" },
        { oldText: "c", newText: "d" },
      ],
    };
    expect(getToolSummary("edit", JSON.stringify(input))).toBe(" - app.ts (2 edits)");
  });

  it("does not say '(1 edits)' for a single edit", () => {
    const input = { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] };
    expect(getToolSummary("edit", JSON.stringify(input))).toBe(" - app.ts");
  });

  it("still says something when edit carries no path", () => {
    expect(getToolSummary("edit", JSON.stringify({ edits: [{ oldText: "a", newText: "b" }] }))).toBe(" - 1 edit");
  });

  it("returns empty rather than undefined for an input it cannot read", () => {
    expect(getToolSummary("read", JSON.stringify({}))).toBe("");
    expect(getToolSummary("edit", JSON.stringify({}))).toBe("");
  });
});

describe("getToolSummary — long-running / delegating callboard tools", () => {
  // These summaries answer "what is this chat stuck on?", so the thing being
  // waited on has to outrank the decorative parameters.
  it("prefers the condition over the flavour text for a polling wait", () => {
    const input = { seconds: 180, flavor: "Contemplating semicolons", require_condition: "CI on PR #340 finishes" };
    expect(getToolSummary("wait", JSON.stringify(input))).toBe(" - CI on PR #340 finishes");
  });

  it("falls back to duration and flavour for a plain wait", () => {
    const input = { seconds: 30, flavor: "Contemplating semicolons" };
    expect(getToolSummary("wait", JSON.stringify(input))).toBe(" - 30s, Contemplating semicolons");
  });

  it("summarises a wait with only flavour", () => {
    expect(getToolSummary("wait", JSON.stringify({ flavor: "Counting sheep" }))).toBe(" - Counting sheep");
  });

  it("distinguishes a met condition from an abandoned one", () => {
    expect(getToolSummary("wait_condition_met", JSON.stringify({ satisfied: true }))).toBe(" - condition met");
    expect(getToolSummary("wait_condition_met", JSON.stringify({ satisfied: false }))).toBe(" - abandoned");
  });

  it("names the target for agent-directed tools", () => {
    expect(getToolSummary("talk_to_agent", JSON.stringify({ targetAlias: "reviewer" }))).toBe(" - @reviewer");
    expect(getToolSummary("deploy_agent", JSON.stringify({ targetAlias: "builder" }))).toBe(" - @builder");
  });

  it("summarises session and job spawns", () => {
    expect(getToolSummary("start_chat_session", JSON.stringify({ prompt: "Fix the flaky test", folder: "/repo" }))).toBe(" - Fix the flaky test");
    expect(getToolSummary("start_chat_session", JSON.stringify({ folder: "/home/me/repo" }))).toBe(" - repo");
    expect(getToolSummary("continue_chat", JSON.stringify({ chatId: "abc123" }))).toBe(" - abc123");
    expect(getToolSummary("spawn_job", JSON.stringify({ jobId: "deploy-prod" }))).toBe(" - deploy-prod");
  });

  it("resolves through the MCP name conventions too", () => {
    const input = JSON.stringify({ require_condition: "deploy goes green" });
    expect(getToolSummary("mcp__callboard-tools__wait", input)).toBe(" - deploy goes green");
    expect(getToolSummary("callboard-tools__wait", input)).toBe(" - deploy goes green");
  });

  it("returns empty rather than undefined for inputs it cannot read", () => {
    expect(getToolSummary("wait", JSON.stringify({}))).toBe("");
    expect(getToolSummary("talk_to_agent", JSON.stringify({}))).toBe("");
  });
});

describe("getToolIntent", () => {
  it("pairs a Claude Bash description with its command", () => {
    expect(getToolIntent("Bash", j({ command: "npm test", description: "Run the unit tests" }))).toEqual({
      description: "Run the unit tests",
      detail: "npm test",
      detailFull: "npm test",
    });
  });

  it("covers Monitor and the lowercase shell tools", () => {
    const input = j({ command: "until grep -q ready log; do sleep 1; done", description: "Wait for the build" });
    for (const name of ["Monitor", "monitor", "bash"]) {
      expect(getToolIntent(name, input)?.description).toBe("Wait for the build");
      expect(getToolIntent(name, input)?.detail).toBe("until grep -q ready log; do sleep 1; done");
    }
  });

  it("ignores Codex exec_command, justification or not", () => {
    expect(getToolIntent("exec_command", j({ cmd: "npm install", justification: "Install needs network access" }))).toBeNull();
    expect(getToolIntent("exec_command", j({ cmd: "ls" }))).toBeNull();
  });

  it("caps the command line and its tooltip for very long commands", () => {
    const body = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const command = `python3 - <<'EOF'\n${body}\nEOF`;
    const intent = getToolIntent("Bash", j({ command, description: "Run a long script" }))!;
    expect(intent.detail).toHaveLength(INTENT_DETAIL_MAX + 1);
    expect(intent.detail!.endsWith("…")).toBe(true);
    expect(intent.detail!.startsWith("python3 - <<'EOF' line 0 line 1")).toBe(true);
    expect(intent.detailFull).toHaveLength(INTENT_DETAIL_TITLE_MAX + 1);
    expect(intent.detailFull!.endsWith("…")).toBe(true);
    expect(intent.detailFull!.startsWith("python3 - <<'EOF'\nline 0\nline 1")).toBe(true);
  });

  it("does not cap a command at exactly the limit", () => {
    const command = "x".repeat(INTENT_DETAIL_MAX);
    const intent = getToolIntent("Bash", j({ command, description: "d" }))!;
    expect(intent.detail).toBe(command);
    expect(intent.detailFull).toBe(command);
  });

  it("returns null when there is no usable description", () => {
    expect(getToolIntent("Bash", j({ command: "ls" }))).toBeNull();
    expect(getToolIntent("Bash", j({ command: "ls", description: "   \n\t " }))).toBeNull();
    expect(getToolIntent("Bash", j({ command: "ls", description: 42 }))).toBeNull();
    expect(getToolIntent("Bash", j({ command: "ls", description: ["list"] }))).toBeNull();
    expect(getToolIntent("Bash", "not json")).toBeNull();
    expect(getToolIntent("Bash", j(null))).toBeNull();
    expect(getToolIntent("Bash", j(["description"]))).toBeNull();
  });

  it("collapses multi-line descriptions and commands to one line, keeping the raw command for the tooltip", () => {
    const command = "cd frontend &&\n  npx vitest run \\\n    --reporter=dot\n";
    expect(getToolIntent("Bash", j({ command, description: "  Run the\nfrontend   tests  " }))).toEqual({
      description: "Run the frontend tests",
      detail: "cd frontend && npx vitest run \\ --reporter=dot",
      detailFull: "cd frontend &&\n  npx vitest run \\\n    --reporter=dot",
    });
  });

  it("keeps the description when the command is missing or not a string", () => {
    expect(getToolIntent("Bash", j({ description: "Check something" }))).toEqual({ description: "Check something", detail: null, detailFull: null });
    expect(getToolIntent("Bash", j({ command: ["ls", "-la"], description: "List" }))).toEqual({ description: "List", detail: null, detailFull: null });
    expect(getToolIntent("Bash", j({ command: "  ", description: "List" }))).toEqual({ description: "List", detail: null, detailFull: null });
  });

  it("leaves subagent, file and MCP tools alone", () => {
    const input = j({ description: "A job description", command: "x" });
    expect(getToolIntent("Task", input)).toBeNull();
    expect(getToolIntent("Agent", input)).toBeNull();
    expect(getToolIntent("spawn_subagent", input)).toBeNull();
    expect(getToolIntent("Read", j({ file_path: "/a", description: "why" }))).toBeNull();
    expect(getToolIntent("mcp__jobs__create_job", input)).toBeNull();
    // Even an MCP tool whose bare name is a shell tool: its fields are the server's, not the harness's.
    expect(getToolIntent("mcp__remote__bash", input)).toBeNull();
    expect(getToolIntent("remote__Bash", input)).toBeNull();
    // Codex's justification is not a description, on any tool.
    expect(getToolIntent("Bash", j({ command: "ls", justification: "why" }))).toBeNull();
  });

  it("does not change getToolSummary for the same calls", () => {
    expect(getToolSummary("Bash", j({ command: "npm test", description: "Run the unit tests" }))).toBe(" - npm test");
  });
});

describe("getToolSummary — Codex exec_command", () => {
  it("shows cmd, truncated like Bash", () => {
    expect(getToolSummary("exec_command", j({ cmd: "git status --short", yield_time_ms: 10000 }))).toBe(" - git status --short");
    expect(getToolSummary("exec_command", j({ cmd: "a".repeat(50) }))).toBe(` - ${"a".repeat(40)}...`);
    // The justification does not change it.
    expect(getToolSummary("exec_command", j({ cmd: "npm install", justification: "Allow network?" }))).toBe(" - npm install");
  });

  it("joins an argv array with spaces", () => {
    expect(getToolSummary("exec_command", j({ cmd: ["bash", "-lc", "ls -la"] }))).toBe(" - bash -lc ls -la");
  });

  it("returns empty without a usable cmd", () => {
    expect(getToolSummary("exec_command", j({}))).toBe("");
    expect(getToolSummary("exec_command", j({ cmd: "" }))).toBe("");
    expect(getToolSummary("exec_command", j({ cmd: [] }))).toBe("");
    expect(getToolSummary("exec_command", j({ cmd: 42 }))).toBe("");
  });
});
