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

  it("shows Claude Code's JSON body as the provider's message", () => {
    const message: ParsedMessage = {
      role: "assistant",
      type: "text",
      model: "<synthetic>",
      content: 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"},"request_id":"req_000"}',
      timestamp: TS,
    };
    render(<MessageBubble message={message} />);
    const block = screen.getByTestId("provider-error");
    expect(block.textContent).toContain("API Error: 500 Internal server error");
    expect(block.textContent).not.toContain("{");
  });

  it("makes URLs in the error tappable, opening safely in a new tab", () => {
    render(
      <MessageBubble
        message={{
          role: "system",
          type: "system",
          subtype: "session_error",
          content: "403 Key limit exceeded.\nRaise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
          timestamp: TS,
        }}
      />,
    );
    const link = screen.getByRole("link", { name: "https://openrouter.ai/settings/keys" });
    expect(link.getAttribute("href")).toBe("https://openrouter.ai/settings/keys");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getByTestId("provider-error").textContent).toContain(", or use a key without a limit.");
  });

  it("does not link a non-http scheme", () => {
    render(<MessageBubble message={{ role: "system", type: "system", subtype: "session_error", content: "see javascript:alert(1)", timestamp: TS }} />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("renders any other <synthetic> line as before", () => {
    const message: ParsedMessage = { role: "assistant", type: "text", model: "<synthetic>", content: "Some CLI note", timestamp: TS };
    render(<MessageBubble message={message} />);
    expect(screen.queryByTestId("provider-error")).toBeNull();
    expect(screen.getByText("Some CLI note")).toBeTruthy();
  });
});
