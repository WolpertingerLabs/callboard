/**
 * `getAllChatsChecked`: every record, and whether the listing can be trusted
 * as complete — false as soon as one record cannot be read. Chat delete uses
 * it to rule out that another chat claims a session log before removing it.
 *
 * DATA_DIR is read when utils/paths.js first loads, so the env var is set
 * before the service is imported.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-chat-checked-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { chatFileService } = await import("./chat-file-service.js");

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

describe("getAllChatsChecked", () => {
  it("is complete when every record reads, and leaves out the excepted file", () => {
    chatFileService.upsertChat("a", "/srv/project", "a", {});
    chatFileService.upsertChat("b", "/srv/project", "b", {});

    const { chats, complete } = chatFileService.getAllChatsChecked("a.json");

    expect(complete).toBe(true);
    expect(chats.map((c) => c.id)).toEqual(["b"]);
  });

  it("is incomplete when any record cannot be parsed", () => {
    writeFileSync(join(tmpRoot, "chats", "broken.json"), "{ not json");

    const { chats, complete } = chatFileService.getAllChatsChecked();

    expect(complete).toBe(false);
    expect(chats.map((c) => c.id).sort()).toEqual(["a", "b"]);
  });

  it("does not count the excepted file even when it is the unreadable one", () => {
    expect(chatFileService.getAllChatsChecked("broken.json").complete).toBe(true);
  });
});

describe("getChatBySessionIdChecked / getChatChecked", () => {
  it("throw on a record file that exists but does not parse, where getChat reads it as absent", async () => {
    const { ChatRecordUnreadableError } = await import("./chat-file-service.js");
    expect(chatFileService.getChat("broken")).toBeNull();
    expect(() => chatFileService.getChatBySessionIdChecked("broken")).toThrow(ChatRecordUnreadableError);
    expect(() => chatFileService.getChatChecked("broken")).toThrow(ChatRecordUnreadableError);
  });

  it("throw on a by-id miss while any record is unreadable — it may have been the one", () => {
    expect(() => chatFileService.getChatChecked("no-such-chat")).toThrow(/could not be read/);
  });

  it("answer as getChat when every record reads", () => {
    rmSync(join(tmpRoot, "chats", "broken.json"));
    expect(chatFileService.getChatChecked("a")?.id).toBe("a");
    expect(chatFileService.getChatChecked("no-such-chat")).toBeNull();
    expect(chatFileService.getChatBySessionIdChecked("no-such-chat")).toBeNull();
  });

  it("a renamed record stays findable by id under its new session id", () => {
    chatFileService.upsertChat("r", "/srv/project", "r-1", {});
    chatFileService.upsertChat("r", "/srv/project", "r-2", {});
    expect(chatFileService.getChatBySessionIdChecked("r-1")).toBeNull();
    expect(chatFileService.getChatChecked("r")?.session_id).toBe("r-2");
  });
});
