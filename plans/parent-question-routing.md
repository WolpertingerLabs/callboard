# Parent-routed child questions

A chat started by another chat (`start_chat_session`) can have its questions (`AskUserQuestion`) answered by its parent. The parent chooses at spawn time with `questionRouting`, which is stored in the child's metadata and can be changed later (`PATCH /api/chats/:id/permissions`; the UI control is the follow-up PR).

| `questionRouting` | Who is asked | Parent can | User sees |
| --- | --- | --- | --- |
| `user` (default; stored as absent) | the user, as in any chat | see it (`list_pending_requests`) | the ordinary card |
| `parent` | held for the parent | answer it | the card, marked as held; can answer it first |
| `parent_decides` | held for the parent | answer it, or `escalate` it with a note | the same; after escalation an ordinary question plus the note |

The implementation is in `backend/src/services/parent-questions.ts`, and its header comment is the authoritative description. It is separate from `parentAnswers` (tool permissions, `parent-answers.ts`), where the prompt is offered to the parent while the user is asked as usual.

## Decisions

- **Scope.** Covers `AskUserQuestion` from Claude Code children. Codex and pi have no question tool that reaches Callboard (`codex exec` no longer has `request_user_input`, and pi has none), so `start_chat_session` stores nothing for them and returns `questionRouting: "user"` with a `questionRoutingNote`. The spawn is not refused. A parent mode also needs a linked child: not `independent`, and the caller must have a stored record.
- **`ExitPlanMode`** is visible to the parent but not answerable. Approving a plan lets the child start editing, an authority grant the permission ceiling has no axis for.
- **The parent answers** with `respond_to_request` and `answers`, keyed by the exact question text. The child receives an ordinary `AskUserQuestion` result with `annotations[q].notes = "Answered by your parent chat <id> on the user's behalf — not by the user."` Checked against the bundled CLI (agent SDK 0.3.346) with a mock Anthropic endpoint: the tool result the model reads is `The user answered: "Q"="A" notes: <notes>.`, so the attribution reaches it.
- **`parent` mode may not escalate.** In `parent_decides`, escalating ends the parent's part: it may no longer answer. A fallback (below) does not: the parent may still answer, first answer wins.
- **The user can always answer a held question.** It is in the one prompt slot, and first answer wins through `requestId`.
- **An idle or finished parent is resumed** by a wake notice (chat-notices.ts), because it asked to be asked. That does not happen if it was stopped by the user, is archived, deleted, or awaiting a restart decision: then the question goes straight to the user.

## Nothing is held forever

Every held question is released to the user by the first of these:

1. **At routing time:** the parent has no record, is archived, is awaiting a restart decision, or was last stopped by the user.
2. **The parent's session stops** after the parent was told about the question (its `wait` was ended, a listing showed it, or the wake notice started its turn) without answering. Also when it was stopped by the user, or its start failed. A turn that started before the question and ended without being told re-queues the wake notice instead.
3. **`PARENT_QUESTION_DEADLINE_MS`** (15 minutes).
4. **The child's setting changes to `user`,** or the child is detached.

A parent supersede re-addresses the question (and its wake notice) to the chat that took the parent's place. Every route is disposed when its prompt leaves the slot by any path: timer cleared, notice withdrawn, never escalated or re-sent afterwards. In-memory only: a daemon restart ends the child's run, and with it the question.

## Wire

There is one new optional field, `StreamEvent.questionRoute`, on `user_question`. It needs no capability gate: an old tab shows the ordinary card. When a held question is escalated, it is re-sent with the same `requestId`. A parent's answer uses the existing `promptResolved`. `awaitingInput`, tree status and card rollup leave held questions out.

## Content policy

Listing a child's question is a read (`admitRead`). Answering is a read plus a hand-off into the child (`continueAcrossProfilesRefusal`, as in `continue_chat`). Question text is untrusted child output. It reaches the parent only through `list_pending_requests`, clipped and with previews dropped. Wake notes, banners and logs are fixed text plus ids. The parent's escalation note is the one piece of agent text the user sees, and it is labelled as the parent's.
