/**
 * `getAllChatsChecked`: every record, and whether the listing can be trusted
 * as complete — false as soon as one record cannot be read. Chat delete uses
 * it to rule out that another chat claims a session log before removing it.
 *
 * DATA_DIR is read when utils/paths.js first loads, so the env var is set
 * before the service is imported.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

describe("creating a record never duplicates or overwrites one", () => {
  const chatsDir = () => join(tmpRoot, "chats");
  const recordsWithId = (id: string) =>
    readdirSync(chatsDir()).filter((f) => {
      try {
        return JSON.parse(readFileSync(join(chatsDir(), f), "utf8")).id === id;
      } catch {
        return false;
      }
    });

  it("upsertChat updates a record refiled under a later session id instead of creating a second", () => {
    chatFileService.upsertChat("orig", "/srv/project", "orig", {});
    chatFileService.upsertChat("orig", "/srv/project", "later", {});
    chatFileService.upsertChat("orig", "/srv/project", "orig", { metadata: "{}" });
    expect(recordsWithId("orig")).toHaveLength(1);
  });

  it("refuses to create while an unreadable file might be the record; a fresh id is not blocked", () => {
    writeFileSync(join(chatsDir(), "later2.json"), "{ not json");
    expect(() => chatFileService.upsertChat("orig2", "/srv/project", "orig2", {})).toThrow(/could not be read/);
    expect(() =>
      chatFileService.insertChat({ id: "orig2", folder: "/srv/project", session_id: "orig2", metadata: "{}", created_at: "", updated_at: "" }),
    ).toThrow(/could not be read/);
    expect(recordsWithId("orig2")).toEqual([]);
    // A just-minted id cannot be the unreadable record, so new chats still start.
    expect(chatFileService.upsertChat("fresh-1", "/srv/project", "fresh-1", {}, { freshId: true }).id).toBe("fresh-1");
    expect(chatFileService.createChat("/srv/project", "fresh-2").session_id).toBe("fresh-2");
    rmSync(join(chatsDir(), "later2.json"));
  });

  it("never writes over a file already at the target path", () => {
    chatFileService.upsertChat("owner", "/srv/project", "taken", {});
    expect(() => chatFileService.upsertChat("other", "/srv/project", "taken", {})).toThrow(/already stored/);
    expect(() => chatFileService.createChat("/srv/project", "taken")).toThrow(/already stored/);
    writeFileSync(join(chatsDir(), "broken-target.json"), "{ not json");
    expect(() => chatFileService.upsertChat("x", "/srv/project", "broken-target", {}, { freshId: true })).toThrow(/could not be read/);
    expect(readFileSync(join(chatsDir(), "broken-target.json"), "utf8")).toBe("{ not json");
    rmSync(join(chatsDir(), "broken-target.json"));
  });

  it("insertChat finds an existing record by id whatever its filename", () => {
    chatFileService.upsertChat("ins", "/srv/project", "ins", {});
    chatFileService.upsertChat("ins", "/srv/project", "ins-later", {});
    const { created } = chatFileService.insertChat({ id: "ins", folder: "/srv/project", session_id: "ins", metadata: "{}", created_at: "", updated_at: "" });
    expect(created).toBe(false);
    expect(recordsWithId("ins")).toEqual(["ins-later.json"]);
  });
});
