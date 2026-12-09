/**
 * The read filters' short-circuit (`readPolicyScope`): with no named harness
 * profile and no chat carrying a `contentOrigin`, nothing can be governed, so
 * search_chats and get_chat_tree skip their filter for zero-profile users. An
 * origin naming a profile that has since been deleted still governs, and
 * stays contained for good (a deleted profile allows nothing).
 */
import { afterAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "callboard-read-scope-"));
process.env.CALLBOARD_DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { readPolicyScope, readRefusal } = await import("./api-profile-choice.js");
const { chatFileService } = await import("./chat-file-service.js");
const { createApiProfile, deleteApiProfile } = await import("./api-profiles.js");

it("is off with no profiles and no lineage; on once either exists; a deleted origin still governs", () => {
  chatFileService.createChat(dataDir, "s-plain", JSON.stringify({ title: "plain" }));
  expect(readPolicyScope()).toBeUndefined();

  const gone = createApiProfile("claude-code", { name: "Gone soon" });
  expect(readPolicyScope()).toBeDefined();
  const bound = chatFileService.createChat(dataDir, "s-bound", JSON.stringify({ contentOrigin: { provider: "claude-code", id: gone.id } }));
  deleteApiProfile("claude-code", gone.id);

  // No named profile left, but a chat still carries an origin: the filter stays on.
  const lineageOf = readPolicyScope();
  expect(lineageOf).toBeDefined();
  expect(lineageOf!(bound.id).contentOrigin).toEqual({ provider: "claude-code", id: gone.id });
  expect(readRefusal({ provider: "claude-code", apiProfileId: "default" }, lineageOf!(bound.id))).toMatch(/can't be read from here/);
});
