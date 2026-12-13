// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ParsedMessage } from "shared";
import ActionGroupRow from "./ActionGroupRow";
import { groupAgentActions, type ActionGroup } from "../utils/actionGrouping";
import { groupToolMessages, type DisplayItem } from "../utils/toolGrouping";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

let n = 0;
function call(toolName: string, input: unknown, s: number, resultAt: number | null = s + 1): ParsedMessage[] {
  const id = `c${++n}`;
  const use: ParsedMessage = { type: "tool_use", role: "assistant", toolUseId: id, toolName, content: JSON.stringify(input), timestamp: at(s) };
  if (resultAt === null) return [use];
  return [use, { type: "tool_result", role: "user", toolUseId: id, content: "ok", timestamp: at(resultAt) }];
}
const thinking = (s: number): ParsedMessage => ({ type: "thinking", role: "assistant", content: "", timestamp: at(s) });
const text = (role: "user" | "assistant", s: number): ParsedMessage => ({ type: "text", role, content: role === "user" ? "go" : "done", timestamp: at(s) });

function groupOf(messages: ParsedMessage[], pending?: Set<string>): ActionGroup {
  const group = groupAgentActions(groupToolMessages(messages), pending).find((item) => item.kind === "action_group");
  if (!group) throw new Error("not a group");
  return group;
}

const renderItem = (item: DisplayItem) => (
  <div key={item.kind === "tool_group" ? item.originalIndices[0] : item.originalIndex} data-testid="child">
    child
  </div>
);

function show(group: ActionGroup, { open = false, live = false, onToggle = vi.fn() } = {}) {
  return render(<ActionGroupRow group={group} open={open} live={live} onToggle={onToggle} renderItem={renderItem} />);
}

/** Text with the separators' non-breaking spaces read as spaces. */
const textOf = (testId: string) => screen.getByTestId(testId).textContent?.replace(/\u00a0/g, " ");
const summary = () => textOf("action-group-summary");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ActionGroupRow", () => {
  it("summarises a settled run: counts, took-time, top tools and when", () => {
    vi.setSystemTime(T0 + 3_600_000);
    const group = groupOf([
      thinking(0),
      ...call("Bash", { command: "a" }, 1),
      thinking(3),
      ...call("Bash", { command: "b" }, 4),
      ...call("Read", { file_path: "/x" }, 10),
      ...call("Edit", { file_path: "/x" }, 20),
      ...call("Grep", { pattern: "x" }, 30, 133),
    ]);
    show(group);
    expect(summary()).toBe("5 actions · 2 thinking · 2m 13s");
    expect(textOf("action-group-tools")).toBe("Bash 2 · Read 1 · Edit 1");
    expect(screen.getByText("57 minutes ago")).toBeTruthy();
    expect(screen.queryByTestId("action-group-spinner")).toBeNull();
    expect(screen.queryByTestId("action-group-running")).toBeNull();
  });

  it("counts sub-agent reports", () => {
    const report = (s: number): ParsedMessage => ({
      type: "system",
      role: "system",
      subtype: "agent_message",
      content: "done",
      timestamp: at(s),
      collaboration: { kind: "MESSAGE", author: "/root/a", recipient: "/root" },
    });
    vi.setSystemTime(T0 + 3_600_000);
    show(
      groupOf([
        ...call("exec", { cmd: "ls" }, 0),
        ...call("collaboration.followup_task", { task_name: "a" }, 2),
        report(30),
        ...call("exec", { cmd: "x" }, 31),
      ]),
    );
    expect(summary()).toBe("3 actions · 1 agent report · 32s");
    cleanup();
    show(groupOf([report(0), report(5)]));
    expect(summary()).toBe("0 actions · 2 agent reports · 5s");
  });

  it("uses the singular and hides the duration with fewer than two stamps", () => {
    const messages = call("exec", { cmd: "ls" }, 0, null);
    vi.setSystemTime(T0 + 5_000);
    show(groupOf(messages));
    expect(summary()).toBe("1 action");
  });

  it("is a button reporting its state, toggling by key, mounting children only when open", () => {
    const onToggle = vi.fn();
    const group = groupOf([...call("Bash", {}, 0), ...call("Bash", {}, 2)]);
    const { rerender } = show(group, { onToggle });
    const button = screen.getByRole("button");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("child")).toHaveLength(0);
    expect(button.getAttribute("data-message-index")).toBe("0");
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledWith(group, expect.any(Number));
    rerender(<ActionGroupRow group={group} open live={false} onToggle={onToggle} renderItem={renderItem} />);
    expect(screen.getAllByRole("button")[0].getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryAllByTestId("child")).toHaveLength(2);
    // Open, the children carry the indices; the header steps aside.
    const [openHeader] = screen.getAllByRole("button");
    expect(openHeader.hasAttribute("data-message-index")).toBe(false);
  });

  it("ticks while live: elapsed, last action age, and the running action", () => {
    vi.setSystemTime(T0 + 30_000);
    const group = groupOf([
      thinking(0),
      ...call("Bash", { command: "ls", description: "Inspect the adapter" }, 2, 3),
      ...call("Bash", { command: "npm test", description: "Run the tests" }, 18, null),
    ]);
    show(group, { live: true });
    expect(summary()).toBe("Working · 2 actions · 1 thinking · 30s · last action 12s ago");
    expect(screen.getByTestId("action-group-spinner")).toBeTruthy();
    const running = screen.getByTestId("action-group-running");
    expect(running.textContent).toBe("Bash – Run the tests12s");
    act(() => vi.advanceTimersByTime(5_000));
    expect(summary()).toBe("Working · 2 actions · 1 thinking · 35s · last action 17s ago");
    expect(screen.getByTestId("action-group-running").textContent).toBe("Bash – Run the tests17s");
    // Live rows don't name top tools or a past time.
    expect(screen.queryByTestId("action-group-tools")).toBeNull();
  });

  it("falls back to the tool summary for a running call with no intent (Codex exec)", () => {
    vi.setSystemTime(T0 + 10_000);
    show(groupOf(call("Bash", { command: "cargo build" }, 0, null)), { live: true });
    expect(screen.getByTestId("action-group-running").textContent).toBe("Bash – cargo build10s");
  });

  it("closes from a Hide row at the end of an open group", () => {
    const onToggle = vi.fn();
    const group = groupOf([...call("Bash", {}, 0), thinking(1), ...call("Bash", {}, 2)]);
    show(group, { onToggle, open: true });
    const hide = screen.getByTestId("action-group-hide");
    expect(hide.textContent).toBe("Hide 2 actions");
    // After the rows, not before them.
    const children = screen.getAllByTestId("child");
    expect(children[children.length - 1].compareDocumentPosition(hide) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(hide);
    expect(onToggle).toHaveBeenCalledWith(group, expect.any(Number));
  });

  it("hands focus to the header when the focused Hide row closes the group", () => {
    const group = groupOf([...call("Bash", {}, 0), ...call("Bash", {}, 2)]);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const onToggle = vi.fn();
    const { rerender } = show(group, { onToggle, open: true });
    const hide = screen.getByTestId("action-group-hide");
    hide.focus(); // keyboard users reach it by Tab, then Enter/Space clicks it
    focus.mockClear();
    fireEvent.click(hide);
    rerender(<ActionGroupRow group={group} open={false} live={false} onToggle={onToggle} renderItem={renderItem} />);
    const header = screen.getByRole("button");
    expect(document.activeElement).toBe(header);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it("leaves focus alone when the Hide row was clicked without having focus", () => {
    const group = groupOf([...call("Bash", {}, 0), ...call("Bash", {}, 2)]);
    const onToggle = vi.fn();
    const { rerender } = show(group, { onToggle, open: true });
    fireEvent.click(screen.getByTestId("action-group-hide"));
    rerender(<ActionGroupRow group={group} open={false} live={false} onToggle={onToggle} renderItem={renderItem} />);
    expect(document.activeElement).toBe(document.body);
  });

  it("has no Hide row while collapsed", () => {
    show(groupOf(call("Bash", {}, 0)));
    expect(screen.queryByTestId("action-group-hide")).toBeNull();
  });

  it("does not rebuild an open body on the header's own ticks", () => {
    vi.setSystemTime(T0 + 10_000);
    const spy = vi.fn(renderItem);
    const group = groupOf(call("Bash", { command: "x" }, 0, null));
    render(<ActionGroupRow group={group} open live onToggle={vi.fn()} renderItem={spy} />);
    const calls = spy.mock.calls.length;
    act(() => vi.advanceTimersByTime(3_000));
    expect(spy.mock.calls.length).toBe(calls);
  });

  it("runs no ticking timer once settled", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    vi.setSystemTime(T0 + 3_600_000 * 48);
    show(groupOf([...call("Bash", {}, 0), ...call("Bash", {}, 5)]));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("drops the running line while open (the row itself shows it)", () => {
    vi.setSystemTime(T0 + 10_000);
    show(groupOf(call("Bash", { command: "x" }, 0, null)), { live: true, open: true });
    expect(screen.queryByTestId("action-group-running")).toBeNull();
  });

  it("badges background tasks still running", () => {
    const messages = call("Bash", { command: "x", run_in_background: true }, 0);
    messages[1] = { ...messages[1], backgroundTaskId: "bg" };
    show(groupOf(messages, new Set(["bg"])));
    expect(screen.getByTestId("action-group-background").textContent).toBe("1 background task running");
  });
  describe("duration bounded by the prompt and the reply", () => {
    it("counts a settled run from the prompt before it to the reply after it; 'ago' stays the run's own", () => {
      vi.setSystemTime(T0 + 3_600_000);
      show(groupOf([text("user", 0), thinking(20), ...call("Bash", {}, 21), text("assistant", 40)]));
      // The run's own stamps span 2s (20s → 22s); its work ran from 0s to 40s.
      expect(summary()).toBe("1 action · 1 thinking · 40s");
      expect(screen.getByText("59 minutes ago")).toBeTruthy();
    });

    it("shows a duration for a one-stamp run once the prompt bounds it", () => {
      vi.setSystemTime(T0 + 60_000);
      show(groupOf([text("user", 0), ...call("exec", { cmd: "ls" }, 8, null)]));
      expect(summary()).toBe("1 action · 8s");
    });

    it("falls back to the run's own stamps when neither neighbour bounds it", () => {
      vi.setSystemTime(T0 + 3_600_000);
      const interrupted: ParsedMessage = { type: "system", role: "system", subtype: "interrupted", content: "", timestamp: at(30) };
      show(groupOf([{ ...text("assistant", 0), stopReason: "end_turn" }, ...call("Bash", {}, 20), interrupted]));
      expect(summary()).toBe("1 action · 1s");
    });

    it("ticks a live run from the prompt, and the settled figure continues that clock", () => {
      vi.setSystemTime(T0 + 30_000);
      const head = [text("user", 0), thinking(10), ...call("Bash", { command: "npm test" }, 12, null)];
      const { unmount } = show(groupOf(head), { live: true });
      // Counted from the prompt (0s), not the first thinking block (10s); "last action" is the run's own.
      expect(summary()).toBe("Working · 1 action · 1 thinking · 30s · last action 18s ago");
      unmount();
      const [use] = head.slice(-1);
      const settled = [
        ...head.slice(0, -1),
        use,
        { type: "tool_result", role: "user", toolUseId: use.toolUseId, content: "ok", timestamp: at(31) } as ParsedMessage,
      ];
      show(groupOf([...settled, text("assistant", 33)]));
      expect(summary()).toBe("1 action · 1 thinking · 33s");
    });
  });
});
