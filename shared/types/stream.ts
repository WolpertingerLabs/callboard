/**
 * The client/server wire.
 *
 * `StreamEvent` is a **published interface**, not an internal type. A callboard
 * browser tab can be running a bundle built weeks before the daemon it is
 * talking to — nobody hard-reloads a self-hosted tool on deploy — so an edit
 * here is an API change against clients already in the wild, and the rules
 * below are the terms of that contract. They are authoritative; the
 * "Wire compatibility" section in `.claude/CLAUDE.md` is a pointer back here.
 *
 * ## Append-only rules
 *
 * 1. **Fields are added, never removed, never renamed.**
 * 2. **Optional never becomes required.**
 * 3. **New `type` / enum values are gated behind a capability** —
 *    `session.supports(CLIENT_CAPS.someCapability)`, from
 *    `shared/types/protocol.ts`.
 * 4. **The semantics of an existing field never change.** New meaning → new
 *    field. Redefining a field is a rename that the compiler can't see and the
 *    snapshot test below can't catch, which makes it the most expensive break
 *    on this list.
 * 5. **Treat any edit to this file like an API change** — including the
 *    frontend consumers, which are the clients that predate your change.
 *
 * ## Why fields are free and enum values are not
 *
 * The asymmetry is what keeps these rules cheap to follow, and most changes
 * land on the free side:
 *
 * - **Adding an optional field needs no gate.** An old client ignores keys it
 *   doesn't know about. `costUsd` could ship to everyone tomorrow and the worst
 *   an old tab does is not render it.
 * - **Adding an enum value does need one.** An old client hits its `switch`
 *   default and *drops the event entirely* — the failure is silent and total,
 *   not partial. `budget`, `nudge`, and `auto_recovery` were all added this
 *   way; they worked because everyone happened to reload, not because the
 *   protocol allowed it.
 *
 * So: reach for a new optional field first. Only add a `type` value when the
 * event genuinely has no older equivalent, and gate it when you do.
 *
 * ## Enforcement
 *
 * `stream.test.ts` freezes a description of this file (and of `protocol.ts`)
 * into the committed `wire-surface.snapshot.json`. Removing a field, renaming
 * one, making an optional field required, changing a field's type, or adding a
 * `type` value all fail that test until the snapshot is regenerated — which
 * puts the wire change in the diff, in front of a reviewer, on purpose. Doc
 * comments are not part of the snapshot, so this block is free to grow.
 *
 * The capability mechanism itself (`protocol.ts`, `StreamSession`) is installed
 * and inert: it records what each client understands, but no emit site consults
 * it yet. See `plans/wire-capability-negotiation.md`.
 */
export interface StreamEvent {
  type:
    | "text"
    | "thinking"
    | "tool_use"
    | "tool_result"
    | "done"
    | "error"
    | "permission_request"
    | "user_question"
    | "plan_review"
    | "chat_created"
    | "compacting"
    | "cleared"
    | "budget"
    | "nudge"
    | "auto_recovery";
  content: string;
  /**
   * A computer-control card was resolved without this tab answering it:
   * `requestId` names the card to take down, `message` says why in one line.
   * Forwarded on message_update; old clients safely ignore it. First used for
   * the enable card's startup outcome; also sent when an open request — an
   * enable card or a GUI-action confirmation — is answered elsewhere, or
   * withdrawn (Stop, Revoke, a permission change, the session ending). Same
   * shape and meaning for existing clients: "this card is done".
   */
  controlRequestResult?: { requestId?: string; message: string };
  requestId?: string;
  humanOnly?: boolean;
  controlRequest?: boolean;
  /**
   * On a `permission_request`: nothing is suspended on this prompt. It is an
   * open computer-control approval (enable a target, or one GUI action under
   * Ask) that waits for the human with no timer, and the agent is told the
   * answer later in a chat message. A client shows it like any prompt but must
   * not treat the chat as running because of it, and should not hide the
   * composer for it. Absent means the ordinary, blocking kind.
   *
   * An older bundle that ignores the field — one with `human_prompt_identity`
   * but from before `nonBlocking` — shows it as a blocking prompt: its answer
   * still works, but it hides its composer while the card is up, until the
   * card is answered (or the tab reloads), and on an idle chat it may treat
   * the chat as running. Bundles without `human_prompt_identity` get the
   * existing reload notice instead of the card.
   */
  nonBlocking?: boolean;
  toolName?: string;
  /**
   * Where the tool executed — "openrouter_server" for OpenRouter server
   * tools (datetime / web_search / web_fetch), "local"/absent for tools run
   * by the agent process. Attached to "tool_use" / "tool_result" events.
   */
  toolSource?: "local" | "openrouter_server";

  input?: Record<string, unknown>;
  questions?: unknown[];
  suggestions?: unknown[];
  chatId?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  chat?: any;
  /**
   * Reason the session ended (e.g. "max_turns", "aborted") — attached to
   * "done" events. Also carries the attempt counter on "nudge"
   * ("nudge_1_of_3") and "auto_recovery" ("stream_recovery_1_of_3") events.
   */
  reason?: string;
  /**
   * Cumulative USD spent in the run so far, when the adapter reports one.
   * Attached to `done` events (forwarded as `message_complete` over SSE) so
   * the chat UI can show a final spend total, and to mid-run `budget` events
   * (one per turn boundary, cumulative — not the turn's increment) so spend
   * tracking advances while the agent works. Populated by whichever adapters
   * report a run cost. Today that is pi, on `done` only (the sum of its
   * per-turn `usage.cost`). No adapter currently emits mid-run `budget`
   * events; the retired ACP harness was the last one that did. Claude Code
   * chats report per-message rather than per-run costs and may surface 0 for
   * subscription-authenticated sessions.
   */
  costUsd?: number;
  /**
   * Active per-session spend cap in USD when one applies, attached to `done` and
   * `budget` events so a client can render "$0.42 of $5.00" and quote the cap in
   * its max_budget end-of-session message.
   *
   * No adapter in this build sets it — the only harness with a callboard-managed
   * spend cap was OpenRouter's, and it was removed. The field stays because this
   * file is a published interface (see the rules at the top): a tab running an
   * older bundle against this daemon, or a new bundle against an older daemon,
   * must keep agreeing on what the key means.
   */
  maxBudgetUsd?: number;
  /**
   * Whether the session's explicit-completion requirement was satisfied
   * (the objective_complete / complete_job_step tool was called). Attached
   * to "done" events only when the session was started with
   * requireExplicitCompletion. A "nudge" event is emitted each time the
   * stream ends without the call and the session is re-prompted.
   */
  objectiveComplete?: boolean;
  /**
   * Background tasks still outstanding when the run ended, attached to "done"
   * and to "error".
   *
   * Both, because an error ends the run *instead of* a `done` rather than
   * before one — and a provider error and a user stop are the two endings
   * likeliest to leave shells running, so the unusual paths are the ones this
   * matters most on.
   *
   * These are shells that died with the CLI subprocess — the hold gave up
   * waiting, or the run was stopped or errored out from under them. They are
   * named because the alternative is drawing a failure as a success: the only
   * UI signal for a background task is a spinner gated on the chat streaming,
   * so at `done` the spinner on a task that was just *killed* vanishes exactly
   * as it does for one that completed. The CLI's own `<task-notification
   * status="stopped">` does eventually arrive, but at the top of the *next*
   * run — in production, an 08:48 kill reported at 14:10, long detached from
   * anything that would explain it.
   *
   * An optional field rather than a new event `type`, which is the cheap side
   * of the asymmetry at the top of this file: an old client ignores a key it
   * does not know and goes on rendering exactly as it does today.
   */
  abandonedBackgroundTaskIds?: string[];
  /**
   * The model reviewer's reasoning, attached to a `permission_request` it
   * escalated rather than decided (the chat has model safety review on). Shown
   * with the prompt so the human — and a parent chat answering it — see what
   * the reviewer was unsure about. Absent when no reviewer ran.
   */
  reviewerNotes?: string;
  /**
   * The reviewer verdict that sent this `permission_request` to a person:
   * "escalate" (unsure — a parent or the human decides) or "kill" (a hard
   * stop — suspected prompt injection or a self-destructive act). A "kill"
   * prompt is also `humanOnly`: never answerable by a parent chat or an API
   * key. Rendered distinctly; an old client shows it as an ordinary prompt.
   */
  reviewerVerdict?: "escalate" | "kill";
  /**
   * Chat id of the parent chat this `permission_request` was also offered to
   * (the chat has "parent can answer" on). The human prompt is raised as
   * usual; the parent may answer it too, and whichever answer lands first
   * wins. Absent when the prompt is for the human only.
   */
  offeredToParent?: string;
  /**
   * A prompt was answered by someone other than this tab's human, or taken
   * back: the parent chat answering through `respond_to_request`, or callboard
   * withdrawing a Codex Callboard-tool prompt (its deadline passed, Codex
   * cancelled the call, or the run stopped — `allowed: false`). Forwarded on
   * `message_update` so an open tab can drop the now-stale panel for
   * `requestId` and say who answered. An optional field rather than a new
   * event type: an old tab ignores it and finds out on its next answer (409).
   */
  promptResolved?: { requestId: string; allowed: boolean; message: string };
  /**
   * On a `user_question` raised in a child chat: how the question is routed
   * between the child's parent chat and the human (the child's
   * `questionRouting` setting). Absent when the chat has no parent.
   *
   * - `parentChatId` — the parent chat that can see the question.
   * - `mode` — `"user"` (the human answers; the parent only sees it),
   *   `"parent"` (the parent answers) or `"parent_decides"` (the parent
   *   answers or passes it to the human). A client must read any other value
   *   as `"user"`.
   * - `heldForParent` — the question is waiting for the parent and the human
   *   is not being asked yet. The human may still answer it, which overrides
   *   the parent; whoever answers first wins.
   * - `escalation` — why a question that was held is now the human's:
   *   `by: "parent"` (the parent passed it on, with an optional `note` in its
   *   own words — agent text, show it as plain text) or `by: "fallback"` (the
   *   parent could not answer in time, or is gone or stopped). `reason` is
   *   fixed, human-facing text written by Callboard.
   *
   * When the routing changes (held → the human's), the same `user_question`
   * is sent again with the same `requestId` and the new value. An optional
   * field, so no capability: an old client ignores it and shows the ordinary
   * question card, and answering it works as before.
   */
  questionRoute?: {
    parentChatId: string;
    mode: "user" | "parent" | "parent_decides";
    heldForParent: boolean;
    escalation?: { by: "parent" | "fallback"; reason: string; note?: string };
  };
}
