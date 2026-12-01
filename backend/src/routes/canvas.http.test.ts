/**
 * Every canvas response is private agent-written data: `private, no-store`
 * and `nosniff` on success and error alike, for every route on the router.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenRaw, type RawResponse, type RawServer } from "./__fixtures__/raw-http.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-canvas-http-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const { canvasRouter, CANVAS_CACHE_CONTROL } = await import("./canvas.js");
const { createCanvas, updateCanvas, resolveSnapshot } = await import("../services/canvas-service.js");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/58BAAMBAQAY3Y2wAAAAAElFTkSuQmCC", "base64");

let app: RawServer;

beforeAll(async () => {
  const server = express();
  server.use("/api/canvas", canvasRouter);
  app = await listenRaw(server);
});

afterAll(async () => {
  await app.close();
});

function expectPrivate(res: RawResponse, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers["cache-control"]).toBe("private, no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
}

describe("canvas responses are never cached", () => {
  it("uses private, no-store", () => {
    expect(CANVAS_CACHE_CONTROL).toBe("private, no-store");
  });

  it("html snapshot", async () => {
    const { result } = createCanvas({ name: "h", content_type: "html", content: "<p>secret</p>" });
    expectPrivate(await app.request("GET", `/api/canvas/${result!.canvas_id}/1`), 200);
  });

  it("svg snapshot", async () => {
    const { result } = createCanvas({ name: "s", content_type: "svg", content: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    expectPrivate(await app.request("GET", `/api/canvas/${result!.canvas_id}/1`), 200);
  });

  it("raster snapshot", async () => {
    const file = join(DATA, "pixel.png");
    writeFileSync(file, PNG);
    const { result, error } = createCanvas({ name: "p", content_type: "image", file_path: file });
    expect(error).toBeUndefined();
    const res = await app.request("GET", `/api/canvas/${result!.canvas_id}/1`);
    expectPrivate(res, 200);
    expect(res.headers["content-type"]).toBe("image/png");
  });

  it("a later version", async () => {
    const { result } = createCanvas({ name: "v", content_type: "html", content: "<p>1</p>" });
    expect(updateCanvas({ canvas_id: result!.canvas_id, content: "<p>2</p>" }).error).toBeUndefined();
    expectPrivate(await app.request("GET", `/api/canvas/${result!.canvas_id}/2`), 200);
  });

  it("HEAD of a snapshot", async () => {
    const { result } = createCanvas({ name: "head", content_type: "svg", content: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    expectPrivate(await app.request("HEAD", `/api/canvas/${result!.canvas_id}/1`), 200);
  });

  it("an unmatched sub-path", async () => {
    expectPrivate(await app.request("GET", "/api/canvas/abc/1/extra"), 404);
  });

  // Unreadable once stat has passed: only a non-root user is refused by the mode.
  it.skipIf(process.getuid?.() === 0)("a snapshot that cannot be read is a JSON 500, not the image's type", async () => {
    const file = join(DATA, "unreadable.png");
    writeFileSync(file, PNG);
    const { result } = createCanvas({ name: "u", content_type: "image", file_path: file });
    const snapshot = resolveSnapshot(result!.canvas_id, 1).filePath!;
    chmodSync(snapshot, 0o000);
    try {
      const res = await app.request("GET", `/api/canvas/${result!.canvas_id}/1`);
      expectPrivate(res, 500);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
      expect(res.headers["content-disposition"]).toBeUndefined();
      expect(JSON.parse(res.body.toString())).toEqual({ error: "Failed to read snapshot" });
    } finally {
      chmodSync(snapshot, 0o600);
    }
  });

  it("storage usage listing", async () => {
    expectPrivate(await app.request("GET", "/api/canvas"), 200);
  });

  it.each([
    ["invalid canvas id", "/api/canvas/bad.id/1", 400],
    ["invalid version", "/api/canvas/abc/0", 400],
    ["missing canvas", "/api/canvas/nope/1", 404],
  ])("error: %s", async (_label, path, status) => {
    expectPrivate(await app.request("GET", path), status);
  });

  it("delete, and deleting what is already gone", async () => {
    const { result } = createCanvas({ name: "d", content_type: "html", content: "<p>x</p>" });
    expectPrivate(await app.request("DELETE", `/api/canvas/${result!.canvas_id}`), 200);
    expectPrivate(await app.request("DELETE", `/api/canvas/${result!.canvas_id}`), 404);
    expectPrivate(await app.request("DELETE", "/api/canvas/bad.id"), 400);
  });
});
