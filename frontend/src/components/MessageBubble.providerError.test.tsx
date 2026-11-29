// @vitest-environment jsdom
/**
 * A provider/API failure renders the same way whichever engine recorded it:
 * pi and Codex as a `session_error` row, Claude Code as a `<synthetic>` API
 * error line. Any other `<synthetic>` line still renders as ordinary text.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ParsedMessage } from "../api";
import MessageBubble from "./MessageBubble";

vi.mock("../api", () => ({}));

afterEach(cleanup);

const TS = "2026-11-28T23:25:20.638Z";

describe("MessageBubble provider errors", () => {
  it("renders a session_error row as the provider error block", () => {
    render(<MessageBubble message={{ role: "system", type: "system", subtype: "session_error", content: "403 Key limit exceeded", timestamp: TS }} />);
    expect(screen.getByTestId("provider-error").textContent).toContain("Model provider error");
    expect(screen.getByTestId("provider-error").textContent).toContain("403 Key limit exceeded");
  });

  it("renders a Claude Code <synthetic> API error the same way", () => {
    const message: ParsedMessage = {
      role: "assistant",
      type: "text",
      model: "<synthetic>",
      content: "Failed to authenticate. API Error: 403 Key limit exceeded (daily limit).",
      timestamp: TS,
    };
    render(<MessageBubble message={message} />);
    expect(screen.getByTestId("provider-error").textContent).toContain("API Error: 403 Key limit exceeded");
  });

  it("renders any other <synthetic> line as before", () => {
    const message: ParsedMessage = { role: "assistant", type: "text", model: "<synthetic>", content: "Some CLI note", timestamp: TS };
    render(<MessageBubble message={message} />);
    expect(screen.queryByTestId("provider-error")).toBeNull();
    expect(screen.getByText("Some CLI note")).toBeTruthy();
  });
});
