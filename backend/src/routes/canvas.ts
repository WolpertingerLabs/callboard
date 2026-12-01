import { Router } from "express";
import { createReadStream, readFileSync, statSync } from "fs";
import { canvasStoreUsage, deleteCanvas, resolveSnapshot } from "../services/canvas-service.js";
import { SIZE_REPORTER_SCRIPT, injectBeforeBodyClose } from "../services/html-injection.js";
import { setSandboxedContentHeaders } from "../utils/served-content.js";

export const canvasRouter = Router();

const CANVAS_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

/**
 * HTML canvases are agent-written pages that are meant to run their own
 * script (dashboards, charts) inside `<iframe sandbox="allow-scripts">`
 * (CanvasRenderer). This repeats exactly that sandbox at the response level,
 * so the page keeps an opaque origin — no cookie, no same-origin API access,
 * no reach into `window.opener` — even when it is opened directly as a
 * top-level page, which the iframe attribute alone does not cover.
 *
 * Deliberately not the artifact CSP's `default-src 'none'`: canvases have
 * always been able to load CDN libraries and remote images, and an opaque
 * origin is what keeps them away from the user's session.
 */
export const CANVAS_HTML_CSP = "sandbox allow-scripts";

/**
 * Every canvas response — snapshots, usage, deletes and their errors — is
 * private, agent-written data behind auth, so nothing may keep a copy: not a
 * shared cache, and not the browser's own once the session ends.
 */
export const CANVAS_CACHE_CONTROL = "private, no-store";

canvasRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", CANVAS_CACHE_CONTROL);
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

/**
 * GET /api/canvas/:canvasId/:version
 *
 * Serves a canvas snapshot with the appropriate Content-Type.
 * HTML snapshots are served as full pages (for iframe rendering) with
 * a height-reporter script injected so the parent can auto-resize.
 */
canvasRouter.get("/:canvasId/:version", (req, res) => {
  const { canvasId, version: versionStr } = req.params;

  // Validate canvas ID (strict alphanumeric to prevent path traversal)
  if (!canvasId || !CANVAS_ID_REGEX.test(canvasId)) {
    return res.status(400).json({ error: "Invalid canvas ID" });
  }

  // Validate version is a positive integer
  const version = parseInt(versionStr, 10);
  if (!Number.isFinite(version) || version < 1) {
    return res.status(400).json({ error: "Invalid version number" });
  }

  const result = resolveSnapshot(canvasId, version);
  if (result.error) {
    return res.status(404).json({ error: result.error });
  }

  const { filePath, mimeType } = result;

  // For HTML content, inject the height reporter script
  if (mimeType!.startsWith("text/html")) {
    // Inject before </body> if present, otherwise append
    const html = injectBeforeBodyClose(readFileSync(filePath!, "utf-8"), SIZE_REPORTER_SCRIPT);

    const buf = Buffer.from(html, "utf-8");
    res.setHeader("Content-Type", mimeType!);
    res.setHeader("Content-Length", buf.length);
    res.setHeader("Content-Disposition", "inline");
    setSandboxedContentHeaders(res, CANVAS_HTML_CSP);
    return res.send(buf);
  }

  // Non-HTML (SVG and raster images, shown via <img>): nothing may execute if opened directly
  const stat = statSync(filePath!);
  res.setHeader("Content-Type", mimeType!);
  res.setHeader("Content-Length", stat.size);
  res.setHeader("Content-Disposition", "inline");
  setSandboxedContentHeaders(res);

  const stream = createReadStream(filePath!);
  stream.pipe(res);
  stream.on("error", () => {
    if (!res.headersSent) {
      // The snapshot's own headers describe an image that is not coming; the error is JSON.
      res.removeHeader("Content-Type");
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Disposition");
      res.status(500).json({ error: "Failed to read snapshot" });
    }
  });
});

/**
 * GET /api/canvas
 *
 * How much disk every canvas takes together, and the quota.
 */
canvasRouter.get("/", (_req, res) => {
  // #swagger.tags = ['Canvas']
  // #swagger.summary = 'Canvas storage usage'
  res.json(canvasStoreUsage());
});

/**
 * DELETE /api/canvas/:canvasId
 *
 * Deletes a canvas and every version it keeps, freeing their space toward the
 * canvas storage quota. Renders of it in chats show it as missing afterwards.
 */
canvasRouter.delete("/:canvasId", (req, res) => {
  // #swagger.tags = ['Canvas']
  // #swagger.summary = 'Delete a canvas'
  // #swagger.description = 'Delete a canvas and all its kept versions. Files the canvas service did not write are left in place and listed in leftovers.'
  /* #swagger.parameters['canvasId'] = { in: 'path', required: true, type: 'string', description: 'Canvas ID' } */
  const { canvasId } = req.params;
  if (!canvasId || !CANVAS_ID_REGEX.test(canvasId)) {
    return res.status(400).json({ error: "Invalid canvas ID" });
  }
  const result = deleteCanvas(canvasId);
  if (result.error) return res.status(404).json({ error: result.error });
  res.json({ success: true, ...result.result });
});
