import { EventEmitter } from "events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitChatCreated, ChatCreatedTimeoutError, toPromptIterable, unattendedPermissions } from "./session-spawn.js";

const opts = { timeoutMs: 1000, timeoutMessage: "timed out", failMessage: "failed to start" };

afterEach(() => {
  vi.useRealTimers();
});

describe("awaitChatCreated", () => {
  it("resolves with the chat id and detaches its listener", async () => {
    const emitter = new EventEmitter();
    const pending = awaitChatCreated(emitter, opts);
    emitter.emit("event", { type: "text", content: "noise" });
    emitter.emit("event", { type: "chat_created", chatId: "chat-1" });
    await expect(pending).resolves.toBe("chat-1");
    expect(emitter.listenerCount("event")).toBe(0);
  });

  it("ignores a chat_created with no id", async () => {
    const emitter = new EventEmitter();
    const pending = awaitChatCreated(emitter, opts);
    emitter.emit("event", { type: "chat_created" });
    emitter.emit("event", { type: "chat_created", chatId: "chat-2" });
    await expect(pending).resolves.toBe("chat-2");
  });

  it("rejects with the error event's content, else the fallback message, and detaches", async () => {
    const a = new EventEmitter();
    const withContent = awaitChatCreated(a, opts);
    a.emit("event", { type: "error", content: "boom" });
    await expect(withContent).rejects.toThrow("boom");
    expect(a.listenerCount("event")).toBe(0);

    const b = new EventEmitter();
    const without = awaitChatCreated(b, opts);
    b.emit("event", { type: "error" });
    await expect(without).rejects.toThrow("failed to start");
  });

  it("rejects with the timeout message after timeoutMs and detaches", async () => {
    vi.useFakeTimers();
    const emitter = new EventEmitter();
    const pending = awaitChatCreated(emitter, opts);
    const assertion = expect(pending).rejects.toThrow("timed out");
    vi.advanceTimersByTime(1000);
    await assertion;
    await expect(pending).rejects.toBeInstanceOf(ChatCreatedTimeoutError);
    expect(emitter.listenerCount("event")).toBe(0);
  });

  it("ignores done by default; with doneMessage, a done before chat_created rejects and detaches", async () => {
    const a = new EventEmitter();
    const ignoring = awaitChatCreated(a, opts);
    a.emit("event", { type: "done" });
    a.emit("event", { type: "chat_created", chatId: "late" });
    await expect(ignoring).resolves.toBe("late");

    const b = new EventEmitter();
    const strict = awaitChatCreated(b, { ...opts, doneMessage: "ended early" });
    b.emit("event", { type: "done" });
    await expect(strict).rejects.toThrow("ended early");
    expect(b.listenerCount("event")).toBe(0);
  });

  describe("onLateChatCreated", () => {
    it("hears a chat_created that lands while the caller is still awaiting I/O before handling the timeout", async () => {
      const emitter = new EventEmitter();
      const late: string[] = [];
      const pending = awaitChatCreated(emitter, { ...opts, timeoutMs: 5, onLateChatCreated: (id) => late.push(id) });
      // A caller that does real asynchronous work before it gets to its catch.
      const handled = pending.catch(async (err) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await new Promise((resolve) => setImmediate(resolve));
        return err;
      });
      // Emitted after the timeout, inside that gap.
      setTimeout(() => emitter.emit("event", { type: "chat_created", chatId: "late-chat" }), 10);
      expect(await handled).toBeInstanceOf(ChatCreatedTimeoutError);
      expect(late).toEqual(["late-chat"]);
      expect(emitter.listenerCount("event")).toBe(0);
    });

    it("is listening from the timeout itself: a chat_created in the same tick is heard", async () => {
      vi.useFakeTimers();
      const emitter = new EventEmitter();
      const late: string[] = [];
      const pending = awaitChatCreated(emitter, { ...opts, onLateChatCreated: (id) => late.push(id) });
      const assertion = expect(pending).rejects.toBeInstanceOf(ChatCreatedTimeoutError);
      vi.advanceTimersByTime(1000);
      emitter.emit("event", { type: "chat_created", chatId: "same-tick" });
      await assertion;
      expect(late).toEqual(["same-tick"]);
    });

    it("detaches on done or error without calling back, and is never attached unless the wait times out", async () => {
      vi.useFakeTimers();
      for (const end of [{ type: "done" }, { type: "error", content: "x" }]) {
        const emitter = new EventEmitter();
        const late: string[] = [];
        const pending = awaitChatCreated(emitter, { ...opts, onLateChatCreated: (id) => late.push(id) });
        const assertion = expect(pending).rejects.toBeInstanceOf(ChatCreatedTimeoutError);
        vi.advanceTimersByTime(1000);
        await assertion;
        expect(emitter.listenerCount("event")).toBe(1);
        emitter.emit("event", end);
        emitter.emit("event", { type: "chat_created", chatId: "after-end" });
        expect(late).toEqual([]);
        expect(emitter.listenerCount("event")).toBe(0);
      }

      const resolved = new EventEmitter();
      const late: string[] = [];
      const ok = awaitChatCreated(resolved, { ...opts, onLateChatCreated: (id) => late.push(id) });
      resolved.emit("event", { type: "chat_created", chatId: "on-time" });
      await expect(ok).resolves.toBe("on-time");
      resolved.emit("event", { type: "chat_created", chatId: "again" });
      expect(late).toEqual([]);
      expect(resolved.listenerCount("event")).toBe(0);
    });
  });
});

describe("toPromptIterable", () => {
  it("yields exactly one plain-text user message", async () => {
    const out: unknown[] = [];
    for await (const m of toPromptIterable("hello")) out.push(m);
    expect(out).toEqual([{ type: "user", message: { role: "user", content: "hello" } }]);
  });
});

describe("unattendedPermissions", () => {
  it("allows every axis but computer control, as a fresh object each call", () => {
    const p = unattendedPermissions();
    expect(p).toEqual({
      fileRead: "allow",
      fileWrite: "allow",
      codeExecution: "allow",
      webAccess: "allow",
      browserControl: "deny",
      computerControl: "deny",
      sandboxControl: "deny",
    });
    expect(unattendedPermissions()).not.toBe(p);
  });
});
