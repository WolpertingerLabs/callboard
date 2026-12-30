import { expect, it } from "vitest";
import { normalizeQuestionRouting } from "shared/types/permissions.js";
import { readQuestionRoute } from "./questionRouting";

it("normalizes routing: only the two parent values survive, anything else is the user", () => {
  expect(normalizeQuestionRouting("parent")).toBe("parent");
  expect(normalizeQuestionRouting("parent_decides")).toBe("parent_decides");
  for (const value of ["user", undefined, null, "PARENT", 1, {}]) expect(normalizeQuestionRouting(value)).toBe("user");
});

it("reads a route field by field", () => {
  expect(readQuestionRoute({ parentChatId: "p", mode: "parent_decides", heldForParent: true, extra: 1 })).toEqual({
    parentChatId: "p",
    mode: "parent_decides",
    heldForParent: true,
  });
  expect(readQuestionRoute({ parentChatId: "p", mode: "new-mode", heldForParent: "yes" })).toEqual({ parentChatId: "p", mode: "user", heldForParent: false });
  expect(
    readQuestionRoute({ parentChatId: "p", mode: "parent", heldForParent: false, escalation: { by: "parent", reason: "r", note: "n" } })?.escalation,
  ).toEqual({
    by: "parent",
    reason: "r",
    note: "n",
  });
  // An escalation with an unknown `by` is dropped; a blank note is no note.
  expect(
    readQuestionRoute({ parentChatId: "p", mode: "parent", heldForParent: false, escalation: { by: "someone", reason: "r" } })?.escalation,
  ).toBeUndefined();
  expect(
    readQuestionRoute({ parentChatId: "p", mode: "parent", heldForParent: false, escalation: { by: "parent", reason: "r", note: "  " } })?.escalation,
  ).toEqual({
    by: "parent",
    reason: "r",
  });
  for (const bad of [undefined, null, "x", [], {}, { parentChatId: "" }]) expect(readQuestionRoute(bad)).toBeUndefined();
});
