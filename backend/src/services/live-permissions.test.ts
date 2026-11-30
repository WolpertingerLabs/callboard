import { describe, expect, it, vi } from "vitest";
import type { Chat, DefaultPermissions } from "shared/types/index.js";

const logged = vi.hoisted(() => ({ error: [] as string[], warn: [] as string[] }));
vi.mock("../utils/logger.js", () => ({
  createLogger: () => ({
    info: () => {},
    debug: () => {},
    verbose: () => {},
    warn: (m: unknown) => logged.warn.push(String(m)),
    error: (m: unknown) => logged.error.push(String(m)),
  }),
}));

const { livePermissionsReader, permissionsOfRecord } = await import("./live-permissions.js");
const { ChatRecordUnreadableError } = await import("./chat-file-service.js");

const ALLOW: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};
const ASK_ALL = {
  fileRead: "ask",
  fileWrite: "ask",
  codeExecution: "ask",
  webAccess: "ask",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};
const DENY_ALL = {
  fileRead: "deny",
  fileWrite: "deny",
  codeExecution: "deny",
  webAccess: "deny",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};

function storeOf(read: () => Chat | null) {
  return { getChatChecked: vi.fn((_id: string) => read()) };
}
const record = (metadata: string) => ({ id: "c", folder: "/x", session_id: "c", session_log_path: null, metadata, created_at: "", updated_at: "" }) as Chat;

describe("livePermissionsReader", () => {
  it("uses the creation permissions only while a new chat has no record", () => {
    let trackingId = "new-1";
    const store = storeOf(() => record(JSON.stringify({ defaultPermissions: { ...ALLOW, codeExecution: "deny" } })));
    const read = livePermissionsReader({
      isNewChat: true,
      getTrackingId: () => trackingId,
      hasRecord: () => !trackingId.startsWith("new-"),
      creationPermissions: ALLOW,
      unattended: false,
      store,
    });
    expect(read()).toEqual(ALLOW);
    expect(store.getChatChecked).not.toHaveBeenCalled();
    trackingId = "sess-1";
    expect(read()?.codeExecution).toBe("deny");
    expect(store.getChatChecked).toHaveBeenCalledWith("sess-1");
  });

  it('keys "has a record" on hasRecord, not the tracking id\'s prefix (a client-supplied id has none)', () => {
    let recorded = false;
    const store = storeOf(() => null);
    const read = livePermissionsReader({
      isNewChat: true,
      getTrackingId: () => "client-track-1",
      hasRecord: () => recorded,
      creationPermissions: ALLOW,
      unattended: true,
      store,
    });
    expect(read()).toEqual(ALLOW);
    recorded = true;
    expect(read()).toEqual(DENY_ALL); // recorded but now missing: fails closed
  });

  it("reads a chat with no stored permissions as null (ask on every axis)", () => {
    const read = livePermissionsReader({
      isNewChat: false,
      hasRecord: () => true,
      getTrackingId: () => "c",
      chatId: "c",
      unattended: true,
      store: storeOf(() => record("{}")),
    });
    expect(read()).toBeNull();
    expect(read.failure()).toBeUndefined();
  });

  it.each([
    [
      "an unreadable record",
      () =>
        storeOf(() => {
          throw new ChatRecordUnreadableError("c", "bad json");
        }),
    ],
    ["a missing record", () => storeOf(() => null)],
    ["unparseable metadata", () => storeOf(() => record("{ nope"))],
    ["non-object metadata", () => storeOf(() => record("[1]"))],
    ["a non-object defaultPermissions", () => storeOf(() => record(JSON.stringify({ defaultPermissions: "allow" })))],
  ])("fails closed on %s: ask when attended, deny when unattended", (_label, makeStore) => {
    const attended = livePermissionsReader({
      isNewChat: false,
      hasRecord: () => true,
      getTrackingId: () => "c",
      chatId: "c",
      unattended: false,
      store: makeStore(),
    });
    expect(attended()).toEqual(ASK_ALL);
    expect(attended.failure()).toBeTruthy();
    const unattended = livePermissionsReader({
      isNewChat: false,
      hasRecord: () => true,
      getTrackingId: () => "c",
      chatId: "c",
      unattended: true,
      store: makeStore(),
    });
    expect(unattended()).toEqual(DENY_ALL);
  });

  it("logs a failure once, not per call, and recovers when the record is readable again", () => {
    logged.error.length = 0;
    logged.warn.length = 0;
    let broken = true;
    const store = storeOf(() => (broken ? record("{ nope") : record(JSON.stringify({ defaultPermissions: ALLOW }))));
    const read = livePermissionsReader({ isNewChat: false, hasRecord: () => true, getTrackingId: () => "c", chatId: "c", unattended: false, store });
    read();
    read();
    read();
    expect(logged.error).toHaveLength(1);
    broken = false;
    expect(read()).toEqual(ALLOW);
    expect(read.failure()).toBeUndefined();
    expect(logged.warn).toHaveLength(1);
  });
});

describe("permissionsOfRecord", () => {
  it("normalizes a stored object and rejects what is not one", () => {
    expect(permissionsOfRecord({ metadata: JSON.stringify({ defaultPermissions: { fileRead: "allow" } }) }, "c")).toEqual({
      ok: true,
      permissions: { ...ASK_ALL, fileRead: "allow" },
    });
    expect(permissionsOfRecord({ metadata: JSON.stringify({ defaultPermissions: ["allow"] }) }, "c").ok).toBe(false);
    expect(permissionsOfRecord({ metadata: "nope" }, "c").ok).toBe(false);
  });
});
