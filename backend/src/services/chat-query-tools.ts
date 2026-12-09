import { z } from "zod";
import type { AnyToolDefinition } from "../agents/ports/tools.js";
import { defineTool } from "../agents/ports/tools.js";
import { searchChats, searchChatsSchema, ChatQueryError } from "./chat-query.js";
import { chatViews, type ChatViewBinding } from "./chat-view.js";
import { readPolicyScope, type ContentSource } from "./api-profile-choice.js";
/**
 * @param admitRead whether the calling chat may read a chat's content (the read
 * side of `contentPolicy`, plus the taint a shown row leaves on the caller):
 * rows it refuses are left out of `search_chats`, and counted in `withheld`.
 */
export function buildChatQueryTools(
  binding?: ChatViewBinding,
  getSpace?: () => string,
  admitRead?: (target: ContentSource) => string | undefined,
): AnyToolDefinition[] {
  return [
    defineTool(
      "search_chats",
      "Search individual chats with stable global pagination, across every engine (claude-code, codex, pi). Read-only; ignored directories are always excluded. Per-parameter details are on the schema fields — what follows is only what a caller cannot see there.\n" +
        "SCOPING: `folder` is one exact working directory. `repo` expands to a repo's worktrees and is the one to use when you mean 'this project': a worktree path is normalised up to the main checkout (see appliedFilters.repoRoot). `repo` reaches a REMOVED worktree only when a workspace record names it, or its directory was a direct sibling of the repo named <repo-name><.|-|_>...; one that lived elsewhere (~/worktrees/foo) is not found, so an empty result is 'not found here', not 'never existed'. `repoSource` on each row says which rule admitted it — `sibling-path` is an inference from a path that no longer exists, `descendant` means the folder is inside the repo and includes ordinary subdirectories, not just worktrees.\n" +
        "SEARCH: `query` matches stored metadata; `grep` reads transcripts and needs another filter alongside it. `matchKind` on each hit is one of transcript (claude-code: raw log, tool calls and results included), messages (pi and codex: conversational text only, no tool traffic), metadata (a codex native child matched only on its nickname/path), unknown. Grepping a file path or shell command therefore searches claude-code chats far more deeply than any other engine — absence of a pi/codex hit is not evidence.\n" +
        'SPACES: results are scoped to THIS chat\'s space unless you pass `space` ("all", or a space id); each row reports its spaceId and appliedFilters.space says which scope ran.\n' +
        "COMPLETENESS: check `partial`, `total` (null when coverage is not exact) and `warnings` before reading an empty `chats` array as 'no matches'. Transcript search can exhaust its time, memory or per-file budget and still return 200 with zero rows; the warnings say so and `total` goes null.\n" +
        "WITHHELD: chats whose content is kept on an API profile this chat isn't on (or allowed by) are left out of the page and counted in `withheld`. `total` and paging (`hasMore`, `nextOffset`) still count them, so a page can hold fewer than `limit` rows while more remain. Reading or listing a chat whose content is kept on a contained API profile (when this chat is allowed to) binds THIS chat to that profile's policy too (its contentOrigin): later hand-offs from here must satisfy it, and a chat bound elsewhere can't be read from here.",
      searchChatsSchema,
      async (args) => {
        try {
          const scoped = args.space === undefined && getSpace ? { ...args, space: getSpace() } : args;
          const result = await searchChats(scoped, binding);
          // One snapshot per call, and none at all when nothing can be governed.
          const lineageOf = readPolicyScope();
          const visible = lineageOf && admitRead ? result.chats.filter((row) => !admitRead(lineageOf(row.chatId))) : result.chats;
          const withheld = result.chats.length - visible.length;
          const out =
            withheld > 0
              ? {
                  ...result,
                  chats: visible,
                  withheld,
                  withheldNote:
                    "Chats whose content is kept on an API profile this chat isn't on were left out of this page; total and paging still count them.",
                }
              : result;
          return { content: [{ type: "text" as const, text: JSON.stringify(out) }] };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  code: error instanceof ChatQueryError ? error.code : error instanceof z.ZodError ? "INVALID_ARGUMENTS" : "CHAT_QUERY_FAILED",
                  error: String(error),
                }),
              },
            ],
          };
        }
      },
    ),
    defineTool(
      "get_chat_view",
      "Read the originating browser tab's live effective sidebar filters, submitted search, revision and freshness. Unavailable for old clients, automation or expired tabs; never falls back to another tab.",
      {},
      async () => ({
        content: [{ type: "text" as const, text: JSON.stringify(chatViews.read(binding)) }],
      }),
    ),
  ];
}
