// @vitest-environment jsdom
/**
 * The two-line header for shell calls that say why they run: the description
 * as the headline, the command underneath. Calls without one keep the
 * one-line `Name - summary` header.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ToolCallBubble from "./ToolCallBubble";
import type { ParsedMessage } from "../api";

function call(toolName: string, input: Record<string, unknown>): ParsedMessage {
  return {
    role: "assistant",
    type: "tool_use",
    toolName,
    toolUseId: "toolu_1",
    content: JSON.stringify(input),
    timestamp: new Date().toISOString(),
  };
}

afterEach(() => cleanup());

describe("ToolCallBubble intent header", () => {
  it("leads with the description and puts the command on a second line", () => {
    const command = "npx vitest run backend/src/services/theme-contrast.stylesheet.test.ts\n  --reporter=dot";
    const { container } = render(
      <ToolCallBubble toolUse={call("Bash", { command, description: "Run the contrast tests" })} toolResult={null} isRunning={false} />,
    );

    const description = screen.getByTestId("tool-intent");
    expect(description.textContent).toBe("Run the contrast tests");
    expect(description.getAttribute("title")).toBe("Run the contrast tests");
    expect(description.parentElement?.textContent).toBe("Bash - Run the contrast tests");

    const commandLine = screen.getByTestId("tool-intent-command");
    expect(commandLine.textContent).toBe("$ npx vitest run backend/src/services/theme-contrast.stylesheet.test.ts --reporter=dot");
    expect(commandLine.getAttribute("title")).toBe(command);
    // The command is not repeated on the first line.
    expect(container.textContent?.match(/npx vitest/g)).toHaveLength(1);
  });

  it("toggles the input JSON from either header line", () => {
    render(<ToolCallBubble toolUse={call("Bash", { command: "ls -la", description: "List files" })} toolResult={null} isRunning={false} />);
    // The command appears in the expanded JSON too, so count occurrences.
    const lsCount = () => screen.queryAllByText(/ls -la/).length;
    expect(lsCount()).toBe(1);
    fireEvent.click(screen.getByTestId("tool-intent-command"));
    expect(lsCount()).toBe(2);
    fireEvent.click(screen.getByTestId("tool-intent"));
    expect(lsCount()).toBe(1);
  });

  it("keeps the background badge, elapsed time and spinner on the first line", () => {
    const toolUse = {
      ...call("Bash", { command: "npm run dev > /tmp/dev.log 2>&1", description: "Start the dev server" }),
      timestamp: new Date(Date.now() - 72_000).toISOString(),
    };
    const result: ParsedMessage = { role: "assistant", type: "tool_result", toolUseId: "toolu_1", content: "started", backgroundTaskId: "b1" };
    render(<ToolCallBubble toolUse={toolUse} toolResult={result} isRunning={false} backgroundPending />);

    const firstLine = screen.getByTestId("tool-intent").parentElement!.parentElement!;
    expect(firstLine.textContent).toContain("background");
    expect(firstLine.textContent).toMatch(/1m 1[23]s/);
    expect(firstLine.querySelector('svg[class*="rotate-cw"]')).toBeTruthy();
    expect(screen.getByTestId("tool-intent-command").textContent).toBe("$ npm run dev > /tmp/dev.log 2>&1");
  });

  it("shows the running clock on the first line for Monitor", () => {
    const toolUse = {
      ...call("Monitor", { command: "until grep -q ready log; do sleep 1; done", description: "Wait for the build" }),
      timestamp: new Date(Date.now() - 30_000).toISOString(),
    };
    render(<ToolCallBubble toolUse={toolUse} toolResult={null} isRunning />);
    expect(screen.getByTestId("tool-intent").textContent).toBe("Wait for the build");
    expect(screen.getByText("30s")).toBeTruthy();
  });

  it("shows a reloaded Codex exec_command as a one-line command header, justification or not", () => {
    render(
      <ToolCallBubble toolUse={call("exec_command", { cmd: "npm install", justification: "Install needs the network" })} toolResult={null} isRunning={false} />,
    );
    expect(screen.queryByTestId("tool-intent")).toBeNull();
    expect(screen.queryByTestId("tool-intent-command")).toBeNull();
    expect(screen.getByTitle("exec_command").textContent).toBe("exec_command - npm install");
  });

  it("caps a huge command on the second line and in its tooltip, but not in the expanded input", () => {
    const body = Array.from({ length: 5000 }, (_, i) => `print(${i})`).join("\n");
    const command = `python3 - <<'EOF'\n${body}\nEOF`;
    render(<ToolCallBubble toolUse={call("Bash", { command, description: "Run a long script" })} toolResult={null} isRunning={false} />);
    const line = screen.getByTestId("tool-intent-command");
    expect(line.textContent!.length).toBeLessThanOrEqual(2 + 301);
    expect(line.textContent!.endsWith("…")).toBe(true);
    expect(line.getAttribute("title")!.length).toBe(2001);
    fireEvent.click(line);
    // The expanded input still has all of it (pretty view; the tree view abbreviates long strings on its own).
    fireEvent.click(screen.getByTitle(/Key-value tree/));
    expect(document.body.textContent).toContain("print(4999)");
  });

  it("keeps today's one-line header without a description", () => {
    const { container } = render(<ToolCallBubble toolUse={call("Bash", { command: "npm test" })} toolResult={null} isRunning={false} />);
    expect(screen.queryByTestId("tool-intent")).toBeNull();
    expect(screen.queryByTestId("tool-intent-command")).toBeNull();
    expect(screen.getByTitle("Bash").textContent).toBe("Bash - npm test");
    expect(container.textContent).not.toContain("$ ");
  });

  it("leaves non-shell tools unchanged, even with a description field", () => {
    render(<ToolCallBubble toolUse={call("Read", { file_path: "/repo/package.json" })} toolResult={null} isRunning={false} />);
    expect(screen.getByTitle("Read").textContent).toBe("Read - package.json");
    cleanup();
    render(<ToolCallBubble toolUse={call("Task", { description: "Explore repo", prompt: "…" })} toolResult={null} isRunning={false} />);
    expect(screen.getByTitle("Task").textContent).toBe("Task - Explore repo");
    expect(screen.queryByTestId("tool-intent-command")).toBeNull();
    cleanup();
    render(<ToolCallBubble toolUse={call("mcp__jobs__create_job", { description: "Senior engineer role" })} toolResult={null} isRunning={false} />);
    expect(screen.queryByTestId("tool-intent")).toBeNull();
  });

  it("shows the description alone when there is no command", () => {
    render(<ToolCallBubble toolUse={call("Bash", { description: "Do the thing" })} toolResult={null} isRunning={false} />);
    expect(screen.getByTestId("tool-intent").textContent).toBe("Do the thing");
    expect(screen.queryByTestId("tool-intent-command")).toBeNull();
  });
});
