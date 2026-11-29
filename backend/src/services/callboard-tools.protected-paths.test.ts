/**
 * Callboard's own tools refuse protected control paths (protected-paths.ts) in
 * their path and folder arguments, server side, so every engine is covered,
 * and accept a workspace file.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../agents/ports/tools.js";

const ROOT = mkdtempSync(join(tmpdir(), "callboard-tools-protected-"));
const DATA = join(ROOT, "data");
const WORK = join(ROOT, "work");
for (const d of [join(DATA, "operator"), join(DATA, "chats"), WORK]) mkdirSync(d, { recursive: true });
process.env.CALLBOARD_DATA_DIR = DATA;
const SEAL = join(DATA, "operator", "seal.key");
writeFileSync(SEAL, "SEAL-KEY-SENTINEL");
const OK = join(WORK, "ok.svg");
writeFileSync(OK, "<svg xmlns='http://www.w3.org/2000/svg'/>");
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// See callboard-tools.wait.test.ts: importing the tool module directly trips the claude.ts cycle.
vi.mock("./claude.js", () => ({ getActiveSession: () => undefined }));
const callTool = vi.fn(async () => ({ ok: true }));
vi.mock("./proxy-singleton.js", () => ({ getProxy: () => ({ callTool }) }));

const { buildCallboardToolsSpec, setCallboardMessageSender } = await import("./callboard-tools.js");
const { buildStorageArtifactTools } = await import("./storage-artifact-tools.js");
const { buildWorkspaceTools } = await import("./workspace-tools.js");
const { buildProxyToolsSpec } = await import("./proxy-tools.js");

type Result = { content: Array<{ type: string; text?: string }> };
const text = (r: Result) => r.content.map((c) => c.text ?? "").join("\n");

function cbTool(name: string): ToolDefinition<any> {
  const spec = buildCallboardToolsSpec(() => "chat-under-test", undefined, { includeJobTools: false });
  return spec.tools.find((t) => t.name === name) as ToolDefinition<any>;
}
const run = async (tools: { name: string; handler: unknown }[], name: string, args: object) =>
  text(await (tools.find((t) => t.name === name)!.handler as (a: object) => Promise<Result>)(args));

const REFUSED = /protected control files/;

describe("Callboard tools: protected path arguments", () => {
  it("render_file", async () => {
    expect(text(await cbTool("render_file").handler({ file_path: SEAL }))).toMatch(REFUSED);
    expect(text(await cbTool("render_file").handler({ file_path: OK }))).toMatch(/"type":"render_file"/);
  });

  it("a custom skill file is readable for render_file (arguments are reads)", async () => {
    const skill = join(DATA, "custom-skills", "skills", "x", "SKILL.md");
    mkdirSync(join(DATA, "custom-skills", "skills", "x"), { recursive: true });
    writeFileSync(skill, "---\nname: x\n---\n");
    expect(text(await cbTool("render_file").handler({ file_path: skill }))).not.toMatch(REFUSED);
  });

  it("create_canvas / update_canvas", async () => {
    expect(text(await cbTool("create_canvas").handler({ name: "x", file_path: SEAL, content_type: "image" }))).toMatch(REFUSED);
    expect(text(await cbTool("update_canvas").handler({ canvas_id: "c", file_path: SEAL }))).toMatch(REFUSED);
    expect(text(await cbTool("create_canvas").handler({ name: "x", file_path: OK, content_type: "svg" }))).toMatch(/render_canvas/);
  });

  it("save_storage_item / save_artifact source_path", async () => {
    const tools = buildStorageArtifactTools();
    expect(await run(tools, "save_storage_item", { key: "k", name: "a", source_path: SEAL, create_key: true })).toMatch(REFUSED);
    expect(await run(tools, "save_artifact", { id: "a", name: "a", content_type: "svg", source_path: SEAL })).toMatch(REFUSED);
    expect(await run(tools, "save_storage_item", { key: "k", name: "a.svg", source_path: OK, create_key: true })).not.toMatch(REFUSED);
    expect(await run(tools, "save_artifact", { id: "a", name: "a", content_type: "svg", source_path: OK })).toMatch(/"created":true/);
  });

  it("secure_request files[].path, before anything is forwarded", async () => {
    const tools = buildProxyToolsSpec("default").tools;
    const files = (path: string) => [{ field: "f", path, filename: "a", contentType: "text/plain" }];
    expect(await run(tools, "secure_request", { method: "POST", url: "https://example.invalid", files: files(SEAL) })).toMatch(REFUSED);
    expect(callTool).not.toHaveBeenCalled();
    await run(tools, "secure_request", { method: "POST", url: "https://example.invalid", files: files(OK) });
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("start_chat_session refuses a folder inside a protected entry, before making anything", async () => {
    const sent = vi.fn();
    setCallboardMessageSender(sent as never);
    const r = JSON.parse(text(await cbTool("start_chat_session").handler({ prompt: "go", folder: join(DATA, "operator") })));
    expect(r).toMatchObject({ ok: false, error: "protected_folder" });
    expect(sent).not.toHaveBeenCalled();
  });

  it("create_workspace / adopt_worktrees refuse a directory inside a protected entry; the data dir itself is fine", async () => {
    const tools = buildWorkspaceTools();
    expect(await run(tools, "create_workspace", { cwd: join(DATA, "chats") })).toMatch(/protected control files/);
    expect(await run(tools, "adopt_worktrees", { paths: [join(DATA, "operator")] })).toMatch(/protected control files/);
    expect(await run(tools, "create_workspace", { cwd: DATA })).not.toMatch(/protected control files/);
  });
});
