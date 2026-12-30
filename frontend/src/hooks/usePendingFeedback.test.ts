/**
 * A question re-sent under the same requestId (a held question escalated to
 * the user) keeps its panel key, so the FeedbackPanel keyed on it re-renders
 * rather than remounts and the answers already typed survive.
 */
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { usePendingFeedback } from "./usePendingFeedback";

it("keeps the panel key when the same request is re-sent, and changes it for another", () => {
  const { result } = renderHook(() => usePendingFeedback("chat:c1"));
  act(() =>
    result.current.setPendingAction(
      { type: "user_question", requestId: "q1", questionRoute: { parentChatId: "p1", mode: "parent", heldForParent: true } },
      true,
    ),
  );
  const key = result.current.pendingKey;
  act(() =>
    result.current.setPendingAction(
      {
        type: "user_question",
        requestId: "q1",
        questionRoute: { parentChatId: "p1", mode: "parent", heldForParent: false, escalation: { by: "fallback", reason: "r" } },
      },
      true,
    ),
  );
  expect(result.current.pendingKey).toBe(key);
  expect(result.current.pendingAction?.questionRoute?.heldForParent).toBe(false);
  act(() => result.current.setPendingAction({ type: "user_question", requestId: "q2" }, true));
  expect(result.current.pendingKey).not.toBe(key);
});
