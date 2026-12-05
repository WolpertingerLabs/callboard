// @vitest-environment jsdom
/**
 * Guards the fork affordance's CSS contract with index.css.
 *
 * The hover-reveal rules are keyed on a DIRECT child of `.msg-bubble`:
 *
 *     .msg-bubble > .fork-affordance          { opacity: 0 }
 *     .msg-bubble:hover > .fork-affordance,
 *     .msg-bubble > .fork-affordance.is-open  { opacity: 1 }
 *
 * That coupling is invisible to TypeScript, and it has already broken once:
 * wrapping the button in a positioning div pushed the hover-reveal class one
 * level too deep, so the rule stopped matching and the button was permanently
 * visible on every message. jsdom applies no stylesheet, so these tests assert
 * the structure the selectors depend on rather than computed opacity — the
 * visual behaviour is verified in a real browser.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ParsedMessage } from "../api";
import MessageBubble from "./MessageBubble";

vi.mock("../api", () => ({}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const message: ParsedMessage = {
  role: "assistant",
  type: "text",
  content: "a reply worth forking from",
  timestamp: "2026-01-01T00:00:00.000Z",
} as ParsedMessage;

function renderBubble(onFork = vi.fn()) {
  const { container } = render(<MessageBubble message={message} onFork={onFork} forkCurrentProvider="claude-code" />);
  const bubble = container.querySelector(".msg-bubble");
  return { container, bubble, onFork };
}

describe("MessageBubble fork affordance", () => {
  it("puts the hover-reveal class on a direct child of .msg-bubble", () => {
    const { bubble } = renderBubble();
    expect(bubble).not.toBeNull();
    // `:scope >` is the selector index.css relies on. A descendant match here
    // would pass while the real stylesheet rule silently misses.
    expect(bubble!.querySelector(":scope > .fork-affordance")).not.toBeNull();
  });

  it("marks the affordance is-open only while the menu is open", () => {
    const { bubble } = renderBubble();
    const wrap = bubble!.querySelector(":scope > .fork-affordance")!;
    expect(wrap.classList.contains("is-open")).toBe(false);

    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    // Without this the menu would fade out as soon as the pointer left the
    // bubble to reach it.
    expect(wrap.classList.contains("is-open")).toBe(true);

    fireEvent.click(screen.getByText("Fork here"));
    expect(wrap.classList.contains("is-open")).toBe(false);
  });

  it("renders no affordance at all when forking is unavailable", () => {
    const { container } = render(<MessageBubble message={message} />);
    expect(container.querySelector(".fork-affordance")).toBeNull();
  });

  it("offers the other harnesses and omits the current one", () => {
    renderBubble();
    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    expect(screen.getByText("Fork here")).toBeTruthy();
    expect(screen.getByText("Codex")).toBeTruthy();
    expect(screen.queryByText("Claude Code")).toBeNull();
    // The OpenRouter harness was removed outright, so it is not a menu entry
    // (backend mirror: it is absent from ROUTABLE_PROVIDER_KINDS and the fork
    // route 400s on a chat stamped with it).
    expect(screen.queryByText("OpenRouter")).toBeNull();
  });

  // Menu text in document order: header and item labels only.
  const menuEntries = () =>
    Array.from(document.querySelectorAll(".fork-affordance > div > *"))
      .map((el) => el.textContent ?? "")
      .filter(Boolean);

  it("leads with a This chat section holding Fork here, before Continue in", () => {
    renderBubble();
    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    // No onRewrite/onRerun: the section is still there, with Fork here alone.
    expect(menuEntries()).toEqual(["This chat", "Fork here", "Continue in", "Codex", "pi"]);
    expect(screen.getByText("Fork here").title).toBe("Branch a new chat from this message beside this one; this chat is unchanged");
  });

  it("puts rerun and the rewrite actions after Fork here, inside This chat", () => {
    render(<MessageBubble message={message} onFork={vi.fn()} forkCurrentProvider="codex" onRerun={vi.fn()} onRewrite={vi.fn()} />);
    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    expect(menuEntries()).toEqual([
      "This chat",
      "Fork here",
      "Rerun from here",
      "Continue from here",
      "Compress earlier messages",
      "Compress later messages",
      "Continue in",
      "Claude Code",
      "pi",
    ]);
  });

  it("forks in place with no argument, and hands off with a target", () => {
    const { onFork } = renderBubble();

    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    fireEvent.click(screen.getByText("Fork here"));
    // No argument => same-harness fork, which the backend serves from the
    // high-fidelity native-log path.
    expect(onFork).toHaveBeenCalledWith(message.timestamp, undefined);

    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    fireEvent.click(screen.getByText("Codex"));
    expect(onFork).toHaveBeenLastCalledWith(message.timestamp, "codex");
  });

  // Chat hands every bubble the same stable callback (so the memo holds); the
  // bubble is what supplies the fork point.
  it("forks at the timestamp of the message it renders, not a shared one", () => {
    const onFork = vi.fn();
    const later = { ...message, content: "a later reply", timestamp: "2026-01-01T00:05:00.000Z" } as ParsedMessage;
    render(
      <>
        <MessageBubble message={message} onFork={onFork} forkCurrentProvider="claude-code" />
        <MessageBubble message={later} onFork={onFork} forkCurrentProvider="claude-code" />
      </>,
    );

    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[1]);
    fireEvent.click(screen.getByText("Fork here"));
    expect(onFork).toHaveBeenCalledWith(later.timestamp, undefined);

    fireEvent.click(screen.getAllByTitle("Fork conversation from here")[0]);
    fireEvent.click(screen.getByText("Codex"));
    expect(onFork).toHaveBeenLastCalledWith(message.timestamp, "codex");
  });

  it("renders no affordance for a message without a timestamp", () => {
    const { container } = render(<MessageBubble message={{ ...message, timestamp: undefined } as ParsedMessage} onFork={vi.fn()} />);
    expect(container.querySelector(".fork-affordance")).toBeNull();
  });

  it("closes the menu on an outside click", () => {
    const { bubble } = renderBubble();
    fireEvent.click(screen.getByTitle("Fork conversation from here"));
    expect(screen.queryByText("Fork here")).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByText("Fork here")).toBeNull();
    expect(bubble!.querySelector(":scope > .fork-affordance")!.classList.contains("is-open")).toBe(false);
  });
});
