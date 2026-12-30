# Parent-routed child questions

A chat started by another chat (`start_chat_session`) can have its questions (`AskUserQuestion`) answered by its parent. The parent chooses at spawn time with `questionRouting`, which is stored in the child's metadata and can be changed later (`PATCH /api/chats/:id/permissions`; the UI control is the follow-up PR).

| `questionRouting` | Who is asked | Parent can | User sees |
| --- | --- | --- | --- |
| `user` (default; stored as absent) | the user, as in any chat | see it (`list_pending_requests`) | the ordinary card |
| `parent` | held for the parent | answer it | the card, marked as held; can answer it first |
| `parent_decides` | held for the parent | answer it, or `escalate` it with a note | the same; after escalation an ordinary question plus the note |

The implementation is in `backend/src/services/parent-questions.ts`, and its header comment is the authoritative description. It is separate from `parentAnswers` (tool permissions, `parent-answers.ts`), where the prompt is offered to the parent while the user is asked as usual.

## Decisions

- **Scope.** Covers `AskUserQuestion` from Claude Code children. Codex and pi have no question tool that reaches Callboard (`codex exec` no longer has `request_user_input`, and pi has none), so `start_chat_session` stores nothing for them and returns `questionRouting: "user"` with a `questionRoutingNote`. The spawn is not refused. A parent mode also needs a linked child: not `independent`, and the caller must have a stored record. `PATCH /permissions` applies the same rule: a Codex, pi or parentless chat stores `user`, and the response carries a `questionRoutingNote`.
- **`ExitPlanMode`** is visible to the parent but not answerable. Approving a plan lets the child start editing, an authority grant the permission ceiling has no axis for.
- **The parent answers** with `respond_to_request` and `answers`, keyed by the exact question text. The child receives an ordinary `AskUserQuestion` result with `annotations[q].notes = "Answered by your parent chat <id> on the user's behalf — not by the user"` (no final full stop: the CLI adds one, below) Checked against the bundled CLI (agent SDK 0.3.346) with a mock Anthropic endpoint: the tool result the model reads is `The user answered: "Q"="A" notes: <notes>.`, so the attribution reaches it.
- **`parent` mode may not escalate.** In `parent_decides`, escalating ends the parent's part: it may no longer answer. A fallback (below) does not: the parent may still answer, first answer wins.
- **The user can always answer a held question.** It is in the one prompt slot, and first answer wins through `requestId`.
- **An idle or finished parent is resumed** by a wake notice (chat-notices.ts), because it asked to be asked. That does not happen if it was stopped by the user, is archived, deleted, or awaiting a restart decision: then the question goes straight to the user.

## Nothing is held forever

Every held question is released to the user by the first of these:

1. **At routing time:** the parent has no record, is archived, is awaiting a restart decision, was last stopped by the user, or may not read the child or answer into it under contentPolicy (`parent_cannot_read`).
2. **The wake fails.** The completion handler reports a wake notice whose delivery turn failed to start (before registering, so no `session_stopped` follows), or that was dropped undelivered (parent archived or gone, attempt cap, queue full), through `onNoticeDeliveryFailure` in chat-notices.ts. The question goes to the user at once as `parent_unreachable`, unless the parent is running or starting anyway.
3. **The parent's session stops** after the parent was told about the question (its `wait` was ended, a listing showed it, or the wake notice started its turn) without answering. Also when it was stopped by the user, or its start failed. A turn that started before the question and ended without being told re-queues the wake notice instead. When the parent is already starting or registered again by the time the stop is decided (a send to a busy chat stops and restarts it), nothing happens: its next stop decides. If that new start is abandoned before registering (`start_abandoned`, with no `session_stopped`), the stop is decided again then.
4. **`PARENT_QUESTION_DEADLINE_MS`** (15 minutes).
5. **The child's setting changes to `user`,** or the child is detached. On detach, a question already with the user is re-sent without `questionRoute`, as any parentless chat's question is.

A fallback's text says the parent can still answer only when that is true at the time (its mode is still a parent mode and contentPolicy allows it).

A parent supersede re-addresses the question (and its wake notice) to the chat that took the parent's place. Every route is disposed when its prompt leaves the slot by any path: timer cleared, notice withdrawn, never escalated or re-sent afterwards. In-memory only: a daemon restart ends the child's run, and with it the question.

## Wire

There is one new optional field, `StreamEvent.questionRoute`, on `user_question`. It needs no capability gate: an old tab shows the ordinary card. When a held question is escalated, it is re-sent with the same `requestId`. A parent's answer uses the existing `promptResolved`. `awaitingInput`, tree status and card rollup leave held questions out, but never hide an open computer-control approval beside one. The `PATCH /permissions` response gains an optional `questionRoutingNote`.

## Content policy

Listing a child's question is a read (`admitRead`). Answering is a read plus a hand-off into the child (`continueAcrossProfilesRefusal`, as in `continue_chat`). The same two checks, without the taint a real read leaves, decide at spawn (`start_chat_session` degrades to `user` with a note) and at routing time (`parent_cannot_read`), so a parent that could never answer is never held for. Question text is untrusted child output. It reaches the parent only through `list_pending_requests`, clipped and with previews dropped. Wake notes, banners and logs are fixed text plus ids. The parent's escalation note is the one piece of agent text the user sees, and it is labelled as the parent's; the server strips control and bidi-override characters from it and caps it at 500 characters. Answers and annotations are built as null-prototype objects, and a child's own annotation that is not a plain object is ignored.
