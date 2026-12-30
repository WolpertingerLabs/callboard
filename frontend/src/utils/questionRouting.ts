/**
 * Who answers a child chat's `AskUserQuestion`s, and how a question card reads
 * the routing the daemon attached to it.
 *
 * TODO(parent-question-routing): `QuestionRouting` and `normalizeQuestionRouting`
 * move to `shared/types/permissions.ts` with the backend PR; once that lands,
 * re-export them from there and delete the local copies below.
 */

/** `metadata.questionRouting` on a child chat. Absent means `"user"`. */
export type QuestionRouting = "user" | "parent_decides" | "parent";

export const QUESTION_ROUTINGS: readonly QuestionRouting[] = ["user", "parent_decides", "parent"];

/** Anything but a known value reads as `"user"`: the human is always the safe answerer. */
export function normalizeQuestionRouting(value: unknown): QuestionRouting {
  return value === "parent_decides" || value === "parent" ? value : "user";
}

/**
 * `questionRoute` on a `user_question` event (and its `/pending` replay), as
 * far as the card trusts it. Read field by field: a daemon may send more, an
 * older one sends nothing.
 */
export interface QuestionRoute {
  parentChatId: string;
  mode: QuestionRouting;
  heldForParent: boolean;
  escalation?: {
    by: "parent" | "fallback";
    /** Fixed Callboard text. */
    reason: string;
    /** The parent's own words: shown as plain text, labelled as the parent's. */
    note?: string;
  };
}

/** The route a card renders, or `undefined` when there is none to render (or it is malformed). */
export function readQuestionRoute(value: unknown): QuestionRoute | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.parentChatId !== "string" || !raw.parentChatId) return undefined;
  let escalation: QuestionRoute["escalation"];
  const esc = raw.escalation as Record<string, unknown> | undefined;
  if (esc && typeof esc === "object" && !Array.isArray(esc) && (esc.by === "parent" || esc.by === "fallback")) {
    escalation = {
      by: esc.by,
      reason: typeof esc.reason === "string" ? esc.reason : "",
      ...(typeof esc.note === "string" && esc.note.trim() ? { note: esc.note } : {}),
    };
  }
  return {
    parentChatId: raw.parentChatId,
    mode: normalizeQuestionRouting(raw.mode),
    heldForParent: raw.heldForParent === true,
    ...(escalation ? { escalation } : {}),
  };
}
