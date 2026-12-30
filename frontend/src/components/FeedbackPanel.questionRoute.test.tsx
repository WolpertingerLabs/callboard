/**
 * A child chat's question card under parent question routing (`questionRoute`):
 * what it says while the question is held for the parent, after escalation,
 * and when it goes to the user — and that an older daemon's card is unchanged.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import FeedbackPanel from "./FeedbackPanel";
import type { PendingAction } from "../api";
import { usePendingFeedback } from "../hooks/usePendingFeedback";

afterEach(cleanup);

const question = (questionRoute?: unknown): PendingAction => ({
  type: "user_question",
  requestId: "q1",
  questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }],
  ...(questionRoute !== undefined && { questionRoute: questionRoute as PendingAction["questionRoute"] }),
});

it("without a route (an older daemon), the card is today's: no routing text at all", () => {
  render(<FeedbackPanel action={question()} onRespond={() => {}} />);
  expect(screen.getByText("Which colour?")).toBeTruthy();
  expect(screen.queryByText(/parent chat/i)).toBeNull();
});

it("a malformed route is ignored rather than crashing the card", () => {
  for (const bad of [null, "parent", [], { mode: "parent", heldForParent: true }]) {
    const { unmount } = render(<FeedbackPanel action={question(bad)} onRespond={() => {}} />);
    expect(screen.getByText("Which colour?")).toBeTruthy();
    expect(screen.queryByText(/parent chat/i)).toBeNull();
    unmount();
  }
});

it("mode user: today's card plus a muted line that the parent can see it", () => {
  render(<FeedbackPanel action={question({ parentChatId: "p1", mode: "user", heldForParent: false })} onRespond={() => {}} />);
  expect(screen.getByTestId("question-route-visible").textContent).toContain("Your parent chat can see this question.");
  expect(screen.queryByTestId("question-route-held")).toBeNull();
});

it("an unknown mode reads as user", () => {
  render(<FeedbackPanel action={question({ parentChatId: "p1", mode: "robots", heldForParent: false })} onRespond={() => {}} />);
  expect(screen.getByTestId("question-route-visible")).toBeTruthy();
});

it("parent_decides while held: the held banner, and the user can still answer", () => {
  const onRespond = vi.fn();
  render(<FeedbackPanel action={question({ parentChatId: "p1", mode: "parent_decides", heldForParent: true })} onRespond={onRespond} />);
  expect(screen.getByTestId("question-route-held").textContent).toContain(
    "Held for the parent chat — it will answer or pass it to you. You can answer now instead.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Red" }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  expect(onRespond).toHaveBeenCalledWith(true, { answers: { "Which colour?": "Red" } });
});

it("parent while held: the routed banner", () => {
  render(<FeedbackPanel action={question({ parentChatId: "p1", mode: "parent", heldForParent: true })} onRespond={() => {}} />);
  expect(screen.getByTestId("question-route-held").textContent).toContain(
    "Routed to the parent chat, which answers this chat's questions. You can answer now instead.",
  );
});

it("after a fallback escalation: the normal question with Callboard's reason", () => {
  render(
    <FeedbackPanel
      action={question({
        parentChatId: "p1",
        mode: "parent",
        heldForParent: false,
        escalation: { by: "fallback", reason: "The parent chat did not answer in time." },
      })}
      onRespond={() => {}}
    />,
  );
  expect(screen.queryByTestId("question-route-held")).toBeNull();
  expect(screen.getByTestId("question-route-escalated").textContent).toContain("The parent chat did not answer in time.");
  expect(screen.queryByTestId("question-route-parent-note")).toBeNull();
});

it("after the parent passes it on: its note is shown as plain text, labelled as the parent's", () => {
  const note = "**Not sure** — <b>you</b> decide.";
  render(
    <FeedbackPanel
      action={question({
        parentChatId: "p1",
        mode: "parent_decides",
        heldForParent: false,
        escalation: { by: "parent", reason: "The parent chat passed this to you.", note },
      })}
      onRespond={() => {}}
    />,
  );
  const shown = screen.getByTestId("question-route-parent-note");
  expect(shown.textContent).toBe(`Note from the parent chat: ${note}`);
  // Plain text: no markup is rendered from the parent's words.
  expect(shown.querySelector("b, strong:not(:first-child)")).toBeNull();
  expect(screen.getByTestId("question-route-escalated").textContent).toContain("The parent chat passed this to you.");
});

it("a fallback escalation never shows a note, even if one is sent", () => {
  render(
    <FeedbackPanel
      action={question({ parentChatId: "p1", mode: "parent", heldForParent: false, escalation: { by: "fallback", reason: "Timed out.", note: "x" } })}
      onRespond={() => {}}
    />,
  );
  expect(screen.queryByTestId("question-route-parent-note")).toBeNull();
});

it("links to the parent chat when the page can open one", () => {
  const onOpenChat = vi.fn();
  render(<FeedbackPanel action={question({ parentChatId: "p1", mode: "parent", heldForParent: true })} onRespond={() => {}} onOpenChat={onOpenChat} />);
  fireEvent.click(screen.getByTestId("question-route-parent-link"));
  expect(onOpenChat).toHaveBeenCalledWith("p1");
});

/**
 * Hosts the panel the way the Chat page does: keyed by `usePendingFeedback`'s
 * `pendingKey`, so the test never chooses the key itself.
 */
function Host({ onRespond, showRef }: { onRespond: Props["onRespond"]; showRef: { current?: (action: PendingAction) => void } }) {
  const { pendingAction, pendingKey, setPendingAction } = usePendingFeedback("chat:c1");
  useLayoutEffect(() => {
    showRef.current = (action) => setPendingAction(action, true);
  }, [showRef, setPendingAction]);
  return pendingAction ? <FeedbackPanel key={pendingKey} action={pendingAction} onRespond={onRespond} /> : null;
}
type Props = Parameters<typeof FeedbackPanel>[0];

it("keeps the answers already typed when the same request is re-sent escalated, and starts clean for another request", () => {
  const onRespond = vi.fn();
  const show: { current?: (action: PendingAction) => void } = {};
  render(<Host onRespond={onRespond} showRef={show} />);
  act(() => show.current!(question({ parentChatId: "p1", mode: "parent_decides", heldForParent: true })));
  fireEvent.change(screen.getByPlaceholderText("Other..."), { target: { value: "Green" } });
  const live = screen.getByTestId("question-route-status");
  expect(live.getAttribute("role")).toBe("status");
  expect(live.textContent).toContain("Held for the parent chat");
  act(() =>
    show.current!(question({ parentChatId: "p1", mode: "parent_decides", heldForParent: false, escalation: { by: "parent", reason: "Passed to you." } })),
  );
  // The same live region, now saying what changed, so a screen reader announces it.
  expect(screen.getByTestId("question-route-status")).toBe(live);
  expect(live.textContent).toContain("Passed to you.");
  expect(screen.queryByTestId("question-route-held")).toBeNull();
  expect(screen.getByTestId("question-route-escalated")).toBeTruthy();
  expect((screen.getByPlaceholderText("Other...") as HTMLInputElement).value).toBe("Green");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  expect(onRespond).toHaveBeenCalledWith(true, { answers: { "Which colour?": "Green" } });
  // Another request is another question: nothing typed for the first carries over.
  act(() => show.current!({ ...question({ parentChatId: "p1", mode: "user", heldForParent: false }), requestId: "q2" }));
  expect((screen.getByPlaceholderText("Other...") as HTMLInputElement).value).toBe("");
});
