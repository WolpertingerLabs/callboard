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
