import type { ParsedMessage } from "shared";
import { callboardUiTool, RENDER_FILE_MEDIA_TYPES } from "shared/types/callboard-ui-tools.js";
import type { RenderFileData } from "./MediaRenderer";
import type { RenderCanvasData } from "./CanvasRenderer";
import { ARTIFACT_ID_PATTERN, isValidStorageKey, type RenderArtifactToolResult } from "../api";

/** UI identity AND a complete renderer contract are required. Arbitrary JSON,
 * failed envelopes, partial payloads and foreign namespaces remain generic. */
export function parseUiToolResult(use: ParsedMessage, result?: ParsedMessage | null): RenderFileData | RenderCanvasData | RenderArtifactToolResult | null {
  const tool = callboardUiTool(use.toolName ?? "", use.toolNamespace);
  if (use.type !== "tool_use" || !tool || !result || result.type !== "tool_result" || (use.toolUseId && result.toolUseId && use.toolUseId !== result.toolUseId))
    return null;
  try {
    const p = JSON.parse(result.content);
    if (!p || typeof p !== "object" || Array.isArray(p) || p.isError || p.is_error) return null;
    for (const key of ["caption", "description", "untrusted_reason"]) {
      if (p[key] !== undefined && typeof p[key] !== "string") return null;
    }
    if (tool === "render_file") {
      const path = typeof p.file_path === "string" && p.file_path.length > 0;
      const url = typeof p.url === "string" && ["http:", "https:"].includes(new URL(p.url).protocol);
      if (
        p.type !== "render_file" ||
        (p.file_path !== undefined) === (p.url !== undefined) ||
        (p.file_path !== undefined && !path) ||
        (p.url !== undefined && !url) ||
        // An unknown value (from a newer daemon) stays a generic tool bubble.
        !(RENDER_FILE_MEDIA_TYPES as readonly unknown[]).includes(p.media_type) ||
        typeof p.mime_type !== "string" ||
        !p.mime_type ||
        !["inline", "fullscreen"].includes(p.display_mode) ||
        !Number.isFinite(p.file_size) ||
        p.file_size < 0 ||
        (p.untrusted !== undefined && typeof p.untrusted !== "boolean")
      )
        return null;
      return p as RenderFileData;
    }
    if (tool === "render_artifact") {
      if (
        p.type !== "render_artifact" ||
        typeof p.artifact_id !== "string" ||
        !ARTIFACT_ID_PATTERN.test(p.artifact_id) ||
        !Number.isSafeInteger(p.version) ||
        p.version < 1 ||
        (p.sha256 !== undefined && (typeof p.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.sha256))) ||
        typeof p.name !== "string" ||
        !p.name ||
        !["html", "svg", "markdown"].includes(p.content_type) ||
        !["none", "read", "readwrite"].includes(p.storage_access) ||
        (p.storage_key !== undefined && !isValidStorageKey(p.storage_key)) ||
        // A grant with nothing to grant it on is a malformed result, not "none".
        (p.storage_key === undefined && p.storage_access !== "none") ||
        // The File Write marker is only ever written beside a readwrite grant.
        (p.storage_write_approved !== undefined && typeof p.storage_write_approved !== "boolean") ||
        (p.storage_write_approved === true && p.storage_access !== "readwrite") ||
        (p.display_mode !== undefined && !["inline", "fullscreen"].includes(p.display_mode))
      )
        return null;
      return p as RenderArtifactToolResult;
    }
    if (
      p.type !== "render_canvas" ||
      typeof p.canvas_id !== "string" ||
      !p.canvas_id ||
      !Number.isSafeInteger(p.version) ||
      p.version < 1 ||
      typeof p.name !== "string" ||
      !["html", "svg", "image"].includes(p.content_type)
    )
      return null;
    return p as RenderCanvasData;
  } catch {
    return null;
  }
}
