import { describe, expect, it } from "vitest";
import type { ParsedMessage } from "shared";
import { collectChatRenders, renderCountLabel } from "./chatRenders";
import { groupToolMessages } from "./toolGrouping";

let n = 0;
function call(toolName: string, payload: unknown): ParsedMessage[] {
  const id = `c${++n}`;
  return [
    { type: "tool_use", role: "assistant", toolUseId: id, toolName, content: "{}" },
    { type: "tool_result", role: "user", toolUseId: id, content: JSON.stringify(payload) },
  ];
}

const artifact = (over: Record<string, unknown> = {}) => ({
  type: "render_artifact",
  artifact_id: "notes",
  version: 2,
  name: "Notes",
  content_type: "markdown",
  storage_access: "none",
  ...over,
});
const file = (over: Record<string, unknown> = {}) => ({
  type: "render_file",
  file_path: "/tmp/out/report.pdf",
  media_type: "pdf",
  mime_type: "application/pdf",
  display_mode: "inline",
  file_size: 10,
  ...over,
});
const canvas = { type: "render_canvas", canvas_id: "board", version: 1, name: "Board", content_type: "html" };
const text = (content: string): ParsedMessage => ({ type: "text", role: "assistant", content });

describe("collectChatRenders", () => {
  it("lists artifacts, canvases and non-visual files in transcript order, at their row index", () => {
    const messages = [
      text("hi"),
      ...call("mcp__callboard-tools__render_artifact", artifact({ content_type: "html", name: "Deck", version: 3 })),
      ...call("mcp__callboard-tools__create_canvas", canvas),
      ...call("mcp__callboard-tools__render_file", file()),
      ...call("render_file", file({ file_path: "/tmp/voice.mp3", media_type: "audio", mime_type: "audio/mpeg" })),
      ...call("render_file", file({ file_path: undefined, url: "https://example.com/dl/data.bin", media_type: "file", mime_type: "application/octet-stream" })),
    ];
    expect(collectChatRenders(groupToolMessages(messages))).toEqual([
      { index: 1, kind: "artifact", label: "Deck", detail: "HTML · v3" },
      { index: 3, kind: "canvas", label: "Board", detail: "Canvas · HTML · v1" },
      { index: 5, kind: "file", label: "report.pdf", detail: "PDF" },
      { index: 7, kind: "file", label: "voice.mp3", detail: "Audio" },
      { index: 9, kind: "file", label: "data.bin", detail: "File" },
    ]);
  });

  it("leaves images and videos to the gallery, and skips other tools, failures and pending calls", () => {
    const messages = [
      ...call("render_file", file({ file_path: "/tmp/a.png", media_type: "image", mime_type: "image/png" })),
      ...call("render_file", file({ file_path: "/tmp/a.mp4", media_type: "video", mime_type: "video/mp4" })),
      ...call("Bash", { stdout: "ok" }),
      ...call("render_artifact", { isError: true }),
      { type: "tool_use", role: "assistant", toolUseId: "pending", toolName: "render_artifact", content: "{}" } as ParsedMessage,
    ];
    expect(collectChatRenders(groupToolMessages(messages))).toEqual([]);
  });

  it("counts in words", () => {
    expect(renderCountLabel(1)).toBe("1 artifact");
    expect(renderCountLabel(4)).toBe("4 artifacts");
  });
});
