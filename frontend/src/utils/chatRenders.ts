/**
 * The renders in a chat's transcript that the chat header's artifacts list
 * offers: every `render_artifact` result, every canvas (`create_canvas` /
 * `update_canvas`, whose result is a `render_canvas`), and every
 * `render_file` that is not an image or a video (those belong to the header's
 * gallery button, which opens the chat-wide image viewer instead).
 *
 * Derived from the display items the transcript itself renders, through the
 * same `parseUiToolResult` the tool bubbles use, so the list and the
 * transcript always agree on what is a render. There is no backend index:
 * the list covers exactly the messages the page has loaded. Should the
 * transcript ever load older messages lazily, renders in the unloaded part
 * will be absent here until they load, just as the scroll target would be.
 */
import { parseUiToolResult } from "../components/uiToolResult";
import type { DisplayItem } from "./toolGrouping";

export type ChatRenderKind = "artifact" | "canvas" | "file";

export interface ChatRender {
  /** The `data-message-index` of its row in the transcript — the scroll target. */
  index: number;
  kind: ChatRenderKind;
  /** What the row is called: the artifact's or canvas's name, or the file's name. */
  label: string;
  /** A short second line, e.g. "HTML · v3" or "PDF". */
  detail: string;
}

const CONTENT_TYPE_LABEL: Record<string, string> = { html: "HTML", svg: "SVG", markdown: "Markdown", image: "Image" };
const MEDIA_TYPE_LABEL: Record<string, string> = { pdf: "PDF", audio: "Audio", file: "File" };

function lastSegment(text: string): string {
  return text.split("/").filter(Boolean).pop() || text;
}

function fileLabel(filePath: string | undefined, url: string | undefined): string {
  if (filePath) return lastSegment(filePath);
  if (!url) return "File";
  try {
    return lastSegment(new URL(url).pathname) || url;
  } catch {
    return url;
  }
}

/** The chat's renders in transcript order. */
export function collectChatRenders(items: readonly DisplayItem[]): ChatRender[] {
  const out: ChatRender[] = [];
  for (const item of items) {
    if (item.kind !== "tool_group" || !item.toolResult) continue;
    const data = parseUiToolResult(item.toolUse, item.toolResult);
    if (!data) continue;
    const index = item.originalIndices[0];
    if (data.type === "render_artifact") {
      out.push({ index, kind: "artifact", label: data.name, detail: `${CONTENT_TYPE_LABEL[data.content_type] ?? data.content_type} · v${data.version}` });
    } else if (data.type === "render_canvas") {
      out.push({
        index,
        kind: "canvas",
        label: data.name,
        detail: `Canvas · ${CONTENT_TYPE_LABEL[data.content_type] ?? data.content_type} · v${data.version}`,
      });
    } else if (data.media_type !== "image" && data.media_type !== "video") {
      out.push({ index, kind: "file", label: fileLabel(data.file_path, data.url), detail: MEDIA_TYPE_LABEL[data.media_type] ?? data.media_type });
    }
  }
  return out;
}

/** "1 artifact", "3 artifacts". */
export function renderCountLabel(n: number): string {
  return `${n} ${n === 1 ? "artifact" : "artifacts"}`;
}
