/**
 * A stored chat's effective permissions — what its live session decides with.
 *
 * The session's getter (`getDefaultPermissions` in claude.ts) reads the same
 * record (`chatFileService.getChat`, by chat id or session id) and the same
 * field through the same function ({@link effectivePermissions}). Every
 * ceiling a chat inherits — a capped `start_chat_session` child, an aside, the
 * unattended defaults of agents, cron, triggers and job steps — is applied
 * once, when it is created, and stored there, so there is nothing else to
 * apply here.
 */
import type { DefaultPermissions } from "shared/types/index.js";
import { chatFileService } from "./chat-file-service.js";
import { permissionsOfRecord } from "./live-permissions.js";

/**
 * `undefined` when no readable record has this id; `null` when it has no
 * permissions (ask on every axis). Throws when the record named `chatId`, or
 * the metadata or permissions of the record found, cannot be read — the
 * session itself then decides with the fail-closed policy, and a caller that
 * cannot tell what the chat may do (the artifact bridge's ceiling) refuses
 * rather than guess.
 *
 * A by-id miss is "not found" even while some other record file is
 * unreadable (it might be this chat, refiled under a later session id). That
 * is safe for a reader: the bridge gives a chat it cannot find no access at
 * all. Paths that would CREATE a record refuse in that state instead
 * (`assertCreatable` in chat-file-service.ts).
 */
export function chatEffectivePermissions(chatId: string): DefaultPermissions | null | undefined {
  const chat = chatFileService.getChatBySessionIdChecked(chatId) ?? chatFileService.getChat(chatId);
  if (!chat) return undefined;
  const read = permissionsOfRecord(chat, chatId);
  if (!read.ok) throw new Error(`The permissions of chat ${chatId} could not be read: ${read.reason}`);
  return read.permissions;
}
