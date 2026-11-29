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
import { effectivePermissions } from "shared/types/index.js";
import { chatFileService } from "./chat-file-service.js";
import { parseChatMetadataRecord } from "../utils/chat-metadata.js";

/** `undefined` when there is no such chat; `null` when it has no permissions (ask on every axis). */
export function chatEffectivePermissions(chatId: string): DefaultPermissions | null | undefined {
  const chat = chatFileService.getChat(chatId);
  if (!chat) return undefined;
  return effectivePermissions(parseChatMetadataRecord(chat.metadata).defaultPermissions);
}
