/**
 * How a question card reads the routing the daemon attached to a child chat's
 * question. `QuestionRouting` itself (who answers a child chat's
 * `AskUserQuestion`s) lives in `shared/types/permissions.ts`.
 */
import { normalizeQuestionRouting } from "shared/types/permissions.js";
import type { StreamEvent } from "shared/types/stream.js";

/**
 * `questionRoute` on a `user_question` event (and its `/pending` replay), as
 * far as the card trusts it. Read field by field with {@link readQuestionRoute}:
 * a daemon may send more, an older one sends nothing, and `mode` may be a value
 * this bundle predates.
 */
export type QuestionRoute = NonNullable<StreamEvent["questionRoute"]>;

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
