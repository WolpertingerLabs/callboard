/**
 * Plumbing shared by every backend path that starts a session through
 * `sendMessage` on someone else's behalf — `start_chat_session` /
 * `continue_chat`, `talk_to_agent`, agent execution, job steps, completion
 * callbacks.
 */
import type { EventEmitter } from "events";
import type { DefaultPermissions } from "shared/types/index.js";

/** A single plain-text user turn, the shape `sendMessage` streams to the SDK. */
export interface UserPromptMessage {
  type: "user";
  message: { role: "user"; content: string };
}

/**
 * The text an iterable prompt was built from, when it was built by
 * {@link toPromptIterable} — so `sendMessage` can still tell a slash command
 * from a message without consuming the stream. Absent on any other iterable.
 */
export const PROMPT_SOURCE_TEXT = Symbol.for("callboard.promptSourceText");

/** The text behind a prompt: itself for a string, the tagged source for a {@link toPromptIterable} one, else undefined. */
export function promptSourceText(prompt: string | AsyncIterable<unknown>): string | undefined {
  if (typeof prompt === "string") return prompt;
  const tagged = (prompt as { [PROMPT_SOURCE_TEXT]?: unknown })[PROMPT_SOURCE_TEXT];
  return typeof tagged === "string" ? tagged : undefined;
}

/**
 * Wrap one text prompt as the async-iterable form `sendMessage` takes (required
 * when MCP servers are present). Tagged with its text ({@link PROMPT_SOURCE_TEXT}).
 */
export function toPromptIterable(content: string): AsyncIterable<UserPromptMessage> {
  const iterable = (async function* () {
    yield { type: "user" as const, message: { role: "user" as const, content } };
  })();
  return Object.assign(iterable, { [PROMPT_SOURCE_TEXT]: content });
}

/**
 * Permissions for a session no human is attending: every axis allowed except
 * computer control. A fresh object per call — it is stored on the chat record.
 */
export function unattendedPermissions(): DefaultPermissions {
  return {
    fileRead: "allow",
    fileWrite: "allow",
    codeExecution: "allow",
    webAccess: "allow",
    browserControl: "deny",
    computerControl: "deny",
    sandboxControl: "deny",
  };
}

export interface AwaitChatCreatedOptions {
  timeoutMs: number;
  /** Rejection message when no `chat_created` arrives within `timeoutMs`. */
  timeoutMessage: string;
  /** Rejection message for an `error` event that carries no `content`. */
  failMessage: string;
  /**
   * When set, a `done` event before `chat_created` rejects with this message —
   * the run ended without ever making a chat. Unset (the default), `done` is
   * ignored and only the timeout ends the wait.
   */
  doneMessage?: string;
  /**
   * Called with the chat id should `chat_created` still arrive after the
   * timeout — so a caller can stop the session it gave up on. The listener is
   * attached in the timeout callback itself, before the rejection is
   * delivered: however long the caller takes to handle the rejection (any
   * await in between, I/O included), a late `chat_created` is never missed.
   * Detaches on `chat_created`, `done` or `error`.
   */
  onLateChatCreated?: (chatId: string) => void;
}

/** The rejection when no `chat_created` arrives in time — distinguishable, so a caller can stop the run it gave up on. */
export class ChatCreatedTimeoutError extends Error {}

/**
 * Resolve with the chat id from the session's `chat_created` event; reject on an
 * `error` event or after `timeoutMs`.
 *
 * The listener is named and detached on all three exits. The emitter outlives
 * this promise by the whole length of the spawned run, so an anonymous handler
 * left attached would go on being called for every event of a session the
 * caller stopped caring about the moment it had the id — and one spawner that
 * starts many children accumulates one dead listener per child.
 */
export function awaitChatCreated(
  emitter: EventEmitter,
  { timeoutMs, timeoutMessage, failMessage, doneMessage, onLateChatCreated }: AwaitChatCreatedOptions,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const onEvent = (event: { type?: string; chatId?: string; content?: string }) => {
      if (event.type === "chat_created" && event.chatId) {
        clearTimeout(timeout);
        emitter.off("event", onEvent);
        resolve(event.chatId);
      } else if (event.type === "error") {
        clearTimeout(timeout);
        emitter.off("event", onEvent);
        reject(new Error(event.content || failMessage));
      } else if (event.type === "done" && doneMessage !== undefined) {
        clearTimeout(timeout);
        emitter.off("event", onEvent);
        reject(new Error(doneMessage));
      }
    };
    const timeout = setTimeout(() => {
      emitter.off("event", onEvent);
      if (onLateChatCreated) {
        const onLate = (event: { type?: string; chatId?: string }) => {
          if (event.type !== "chat_created" && event.type !== "done" && event.type !== "error") return;
          // Detach before the hook runs, so a hook that throws still leaves nothing attached.
          emitter.off("event", onLate);
          if (event.type === "chat_created" && event.chatId) onLateChatCreated(event.chatId);
        };
        emitter.on("event", onLate);
      }
      reject(new ChatCreatedTimeoutError(timeoutMessage));
    }, timeoutMs);
    emitter.on("event", onEvent);
  });
}
