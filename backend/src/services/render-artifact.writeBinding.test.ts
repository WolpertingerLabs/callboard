/**
 * `render_artifact` cannot hand a chat that may only read files a storage
 * binding that writes.
 *
 * Driven at the production seam: the real `buildStorageArtifactTools` handlers,
 * wrapped by the real `guardSpecByPolicy` with the gate context every session
 * builds (`artifactStorageAccess: artifactStorageAccessOf`, claude.ts) — the
 * backstop every engine runs, Codex's own ask included. The browser bridge's
 * per-write check against the chat's live policy is covered in
 * frontend/src/components/ArtifactRenderer.test.tsx.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultPermissions } from "shared/types/index.js";
import type { ToolCallResult, ToolServerSpec } from "../agents/ports/tools.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-render-wb-"));
process.env.CALLBOARD_DATA_DIR = DATA;

// callboard-tools ⇄ claude are mutually recursive; nothing here needs a session.
vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));

const { buildStorageArtifactTools, artifactStorageAccessOf } = await import("./storage-artifact-tools.js");
const { guardSpecByPolicy } = await import("./permission-ceiling.js");
const { STORAGE_ROOT, getStorageItem } = await import("./storage-service.js");
const { ARTIFACTS_ROOT } = await import("./artifact-service.js");
type PolicyAskMode = Parameters<typeof guardSpecByPolicy>[2]["onAsk"];

const ALLOW_ALL: DefaultPermissions = {
  fileRead: "allow",
  fileWrite: "allow",
  codeExecution: "allow",
  webAccess: "allow",
  browserControl: "deny",
  computerControl: "deny",
  sandboxControl: "deny",
};
const FILE_READ_ONLY: DefaultPermissions = { ...ALLOW_ALL, fileWrite: "deny", codeExecution: "deny", webAccess: "deny" };

function guarded(perms: DefaultPermissions | null, onAsk: PolicyAskMode = "harness"): ToolServerSpec {
  const spec: ToolServerSpec = { name: "callboard-tools", version: "1", tools: buildStorageArtifactTools() };
  return guardSpecByPolicy(spec, "callboard-tools", { getPermissions: () => perms, onAsk, gateContext: { artifactStorageAccess: artifactStorageAccessOf } });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(spec: ToolServerSpec, name: string, args: Record<string, unknown>): Promise<any> {
  const tool = spec.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no such tool: ${name}`);
  const result = (await tool.handler(args)) as ToolCallResult;
  const first = result.content[0];
  return JSON.parse(first.type === "text" ? first.text : "null");
}

const itemBytes = (key: string, name: string): string => readFileSync(getStorageItem(key, name).filePath, "utf8");

beforeEach(async () => {
  rmSync(STORAGE_ROOT, { recursive: true, force: true });
  rmSync(ARTIFACTS_ROOT, { recursive: true, force: true });
  // Set up as the operator (allow-all), not through the chat under test.
  const owner = guarded(ALLOW_ALL);
  await call(owner, "save_artifact", { id: "editor", name: "Editor", content_type: "html", content: "<p>x</p>", storage_access: "readwrite" });
  await call(owner, "save_artifact", { id: "viewer", name: "Viewer", content_type: "html", content: "<p>y</p>", storage_access: "read" });
  await call(owner, "create_storage_key", { key: "victim" });
  await call(owner, "save_storage_item", { key: "victim", name: "notes.txt", content: "original" });
});

describe("render_artifact under File Read only (File Write deny)", () => {
  it("binding a readwrite artifact is refused on fileWrite: no render result, storage untouched", async () => {
    const result = await call(guarded(FILE_READ_ONLY), "render_artifact", { id: "editor", storage_key: "victim" });
    expect(result).toMatchObject({ ok: false, error: "permission_policy", tool: "render_artifact", category: "fileWrite" });
    expect(result.message).toMatch(/fileWrite/);
    // It tells the model the read-only retry.
    expect(result.message).toContain('storage_access: "read"');
    expect(result).not.toHaveProperty("type");
    expect(result).not.toHaveProperty("storage_access");
    expect(itemBytes("victim", "notes.txt")).toBe("original");
  });

  it("asking for storage_access read binds read-only, with no write marker", async () => {
    const result = await call(guarded(FILE_READ_ONLY), "render_artifact", { id: "editor", storage_key: "victim", storage_access: "read" });
    expect(result).toMatchObject({ type: "render_artifact", artifact_id: "editor", storage_key: "victim", storage_access: "read" });
    expect(result).not.toHaveProperty("storage_write_approved");
  });

  it("asking for readwrite explicitly is refused too", async () => {
    const result = await call(guarded(FILE_READ_ONLY), "render_artifact", { id: "viewer", storage_key: "victim", storage_access: "readwrite" });
    expect(result).toMatchObject({ error: "permission_policy", category: "fileWrite" });
  });

  it("a read-only artifact still binds by default, and an unbound render still works", async () => {
    expect(await call(guarded(FILE_READ_ONLY), "render_artifact", { id: "viewer", storage_key: "victim" })).toMatchObject({ storage_access: "read" });
    const unbound = await call(guarded(FILE_READ_ONLY), "render_artifact", { id: "editor" });
    expect(unbound).toMatchObject({ type: "render_artifact", storage_access: "none" });
    expect(unbound).not.toHaveProperty("storage_key");
  });

  it("an artifact that cannot be looked up is gated strictly (File Write), before the handler's own not-found", async () => {
    expect(await call(guarded(FILE_READ_ONLY), "render_artifact", { id: "ghost", storage_key: "victim" })).toMatchObject({ category: "fileWrite" });
  });
});

describe("render_artifact where File Write is allowed", () => {
  it("allow-all: readwrite with the marker; every other field as before", async () => {
    const { getArtifact } = await import("./artifact-service.js");
    const result = await call(guarded(ALLOW_ALL), "render_artifact", { id: "editor", storage_key: "victim", caption: "c" });
    expect(result).toEqual({
      type: "render_artifact",
      artifact_id: "editor",
      version: 1,
      sha256: getArtifact("editor").versions[0].sha256,
      name: "Editor",
      content_type: "html",
      storage_key: "victim",
      storage_access: "readwrite",
      storage_write_approved: true,
      caption: "c",
    });
  });
});

describe("render_artifact on Codex (the guard asks itself)", () => {
  const ASK_WRITE: DefaultPermissions = { ...ALLOW_ALL, fileWrite: "ask" };

  it("rejected → not_approved, nothing rendered; the prompt was for fileWrite", async () => {
    const onAsk = vi.fn(async () => ({ behavior: "deny" as const, message: "no" }));
    const result = await call(guarded(ASK_WRITE, onAsk), "render_artifact", { id: "editor", storage_key: "victim" });
    expect(result).toMatchObject({ ok: false, error: "permission_policy", category: "fileWrite" });
    expect(result.message).toMatch(/not approved/);
    expect(result.message).toContain('storage_access: "read"');
    expect(onAsk).toHaveBeenCalledWith("mcp__callboard-tools__render_artifact", expect.anything(), expect.objectContaining({ category: "fileWrite" }));
  });

  it("approved → readwrite with the marker", async () => {
    const onAsk = vi.fn(async () => ({ behavior: "allow" as const }));
    const result = await call(guarded(ASK_WRITE, onAsk), "render_artifact", { id: "editor", storage_key: "victim" });
    expect(result).toMatchObject({ storage_access: "readwrite", storage_write_approved: true });
  });

  it("a read-only request never prompts", async () => {
    const onAsk = vi.fn(async () => ({ behavior: "deny" as const }));
    const result = await call(guarded(ASK_WRITE, onAsk), "render_artifact", { id: "editor", storage_key: "victim", storage_access: "read" });
    expect(result).toMatchObject({ storage_access: "read" });
    expect(onAsk).not.toHaveBeenCalled();
  });
});
