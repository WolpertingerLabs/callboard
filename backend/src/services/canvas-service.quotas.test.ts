/**
 * M-14: canvases keep a bounded number of versions and bytes, every write is
 * checked against a per-canvas and a global quota before anything is
 * written, and deleting a canvas frees its versions — removing only files the
 * service wrote, by exact name, never through a symlink.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-canvas-quota-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

const { createCanvas, updateCanvas, readCanvas, resolveSnapshot, deleteCanvas, canvasStoreUsage, resetCanvasUsageForTests } =
  await import("./canvas-service.js");
const { setDiskQuotasForTests } = await import("../utils/disk-quotas.js");

const canvasRoot = join(tmpRoot, "canvas");
const snapshots = (id: string) => readdirSync(join(canvasRoot, id, "snapshots")).sort();
const meta = (id: string) => JSON.parse(readFileSync(join(canvasRoot, id, "meta.json"), "utf-8"));
const KB = 1024;

function create(content = "<p>v1</p>"): string {
  const r = createCanvas({ name: "c", content, content_type: "html" });
  expect(r.error).toBeUndefined();
  return r.result!.canvas_id;
}

beforeEach(() => {
  rmSync(canvasRoot, { recursive: true, force: true });
  mkdirSync(canvasRoot, { recursive: true });
  resetCanvasUsageForTests();
  setDiskQuotasForTests();
});

afterAll(() => {
  setDiskQuotasForTests();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("positive controls", () => {
  it("creates, updates and reads canvases as before", () => {
    const id = create("<p>one</p>");
    const u = updateCanvas({ canvas_id: id, content: "<p>two</p>", description: "second" });
    expect(u.result).toMatchObject({ canvas_id: id, version: 2, description: "second" });
    expect(readCanvas(id).result?.content).toBe("<p>two</p>");
    expect(readCanvas(id, 1).result?.content).toBe("<p>one</p>");
    expect(resolveSnapshot(id, 2).filePath).toBe(join(canvasRoot, id, "snapshots", "2.html"));
  });

  it("snapshots a file by path", () => {
    const src = join(tmpRoot, "pic.png");
    writeFileSync(src, Buffer.alloc(3000, 1));
    const r = createCanvas({ name: "img", file_path: src, content_type: "image" });
    expect(r.error).toBeUndefined();
    expect(readCanvas(r.result!.canvas_id).result?.file_size).toBe(3000);
  });
});

describe("version cap", () => {
  it("keeps only the last N versions, pruning the oldest files", () => {
    setDiskQuotasForTests({ canvasMaxVersions: 5 });
    const id = create();
    for (let v = 2; v <= 20; v++) expect(updateCanvas({ canvas_id: id, content: `<p>v${v}</p>` }).error).toBeUndefined();

    expect(snapshots(id)).toEqual(["16.html", "17.html", "18.html", "19.html", "20.html"]);
    expect(meta(id).versions.map((v: { version: number }) => v.version)).toEqual([16, 17, 18, 19, 20]);
    expect(meta(id).currentVersion).toBe(20);
    expect(readCanvas(id).result?.content).toBe("<p>v20</p>");
    expect(readCanvas(id, 3).error).toMatch(/keeps its last 5 versions/);
    expect(resolveSnapshot(id, 3).error).toMatch(/keeps its last 5 versions/);
  });

  it("an old canvas over the cap is brought under it by its next write", () => {
    setDiskQuotasForTests({ canvasMaxVersions: 50 });
    const id = create();
    for (let v = 2; v <= 12; v++) updateCanvas({ canvas_id: id, content: `<p>v${v}</p>` });
    setDiskQuotasForTests({ canvasMaxVersions: 3 });
    updateCanvas({ canvas_id: id, content: "<p>v13</p>" });
    expect(snapshots(id)).toEqual(["11.html", "12.html", "13.html"]);
  });

  it("metadata and accounting stay bounded however many versions are written", () => {
    setDiskQuotasForTests({ canvasMaxVersions: 10 });
    const id = create();
    const sizeAt: Record<number, number> = {};
    for (let v = 2; v <= 300; v++) {
      updateCanvas({ canvas_id: id, content: `<p>${v}</p>`, description: "an edit" });
      if (v === 20 || v === 300) sizeAt[v] = statSync(join(canvasRoot, id, "meta.json")).size;
    }
    // Ten entries either way; only the digits of the version numbers grow.
    expect(sizeAt[300]).toBeLessThanOrEqual(sizeAt[20] + 64);
    expect(meta(id).versions).toHaveLength(10);
    expect(snapshots(id)).toHaveLength(10);
    // The accounting is the same as a fresh walk of the directory.
    const live = canvasStoreUsage().used;
    resetCanvasUsageForTests();
    expect(canvasStoreUsage().used).toBe(live);
  });
});

describe("per-canvas byte quota", () => {
  it("prunes the oldest versions to make room for a new one", () => {
    setDiskQuotasForTests({ canvasMaxBytes: 20 * KB });
    const id = create("x".repeat(8 * KB));
    for (let v = 2; v <= 6; v++) expect(updateCanvas({ canvas_id: id, content: String(v).repeat(8 * KB) }).error).toBeUndefined();
    // 8 KB each: two fit in 20 KB.
    expect(snapshots(id)).toEqual(["5.html", "6.html"]);
  });

  it("refuses a version larger than one canvas may hold, writing nothing", () => {
    setDiskQuotasForTests({ canvasMaxBytes: 16 * KB });
    const id = create();
    const before = snapshots(id);
    const r = updateCanvas({ canvas_id: id, content: "y".repeat(20 * KB) });
    expect(r.error).toMatch(/larger than one canvas may hold.*Nothing was written/);
    expect(snapshots(id)).toEqual(before);
    expect(meta(id).currentVersion).toBe(1);
    expect(readCanvas(id).result?.content).toBe("<p>v1</p>");
  });
});

describe("global quota", () => {
  it("refuses the write that would pass it, with no partial canvas, and a delete frees room", () => {
    // Each canvas: one 4 KiB-block snapshot + its meta.json = 8 KiB.
    setDiskQuotasForTests({ canvasTotalBytes: 24 * KB });
    const a = create();
    create();
    create();
    const dirsBefore = readdirSync(canvasRoot).sort();

    const refused = createCanvas({ name: "d", content: "<p>d</p>", content_type: "html" });
    expect(refused.error).toMatch(/Canvas storage is full.*Nothing was written/);
    expect(readdirSync(canvasRoot).sort()).toEqual(dirsBefore);

    const upd = updateCanvas({ canvas_id: a, content: "<p>more</p>" });
    expect(upd.error).toMatch(/Canvas storage is full/);
    expect(snapshots(a)).toEqual(["1.html"]);
    expect(meta(a).currentVersion).toBe(1);

    expect(deleteCanvas(a).result).toMatchObject({ canvas_id: a, removedVersions: 1, leftovers: [] });
    expect(existsSync(join(canvasRoot, a))).toBe(false);
    expect(createCanvas({ name: "d", content: "<p>d</p>", content_type: "html" }).error).toBeUndefined();
  });

  it("an update that prunes frees what it prunes before the check", () => {
    setDiskQuotasForTests({ canvasTotalBytes: 16 * KB, canvasMaxVersions: 1 });
    const id = create();
    // Full (8 KiB of 16 used, plus the new version would be 12), but the update replaces v1.
    for (let v = 2; v <= 5; v++) expect(updateCanvas({ canvas_id: id, content: `<p>${v}</p>` }).error).toBeUndefined();
    expect(snapshots(id)).toEqual(["5.html"]);
  });
});

describe("deleteCanvas", () => {
  it("removes every kept version and the canvas directory", () => {
    const id = create();
    for (let v = 2; v <= 4; v++) updateCanvas({ canvas_id: id, content: `<p>${v}</p>` });
    const before = canvasStoreUsage().used;
    expect(deleteCanvas(id).result).toMatchObject({ removedVersions: 4, leftovers: [] });
    expect(existsSync(join(canvasRoot, id))).toBe(false);
    expect(canvasStoreUsage().used).toBeLessThan(before);
    expect(readCanvas(id).error).toMatch(/Canvas not found/);
  });

  it("never follows a symlink: one in snapshots is left, and its target is untouched", () => {
    const id = create();
    const outside = join(tmpRoot, "precious.html");
    writeFileSync(outside, "keep me");
    symlinkSync(outside, join(canvasRoot, id, "snapshots", "99.html"));
    const r = deleteCanvas(id).result!;
    expect(r.leftovers).toContain("snapshots/99.html");
    expect(readFileSync(outside, "utf-8")).toBe("keep me");
    expect(existsSync(join(canvasRoot, id, "snapshots", "1.html"))).toBe(false);
  });

  it("refuses to work through a symlinked snapshots directory", () => {
    const id = create();
    const elsewhere = join(tmpRoot, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "1.html"), "not the canvas's");
    rmSync(join(canvasRoot, id, "snapshots"), { recursive: true });
    symlinkSync(elsewhere, join(canvasRoot, id, "snapshots"));
    const r = deleteCanvas(id).result!;
    expect(r.leftovers).toContain("snapshots");
    expect(readFileSync(join(elsewhere, "1.html"), "utf-8")).toBe("not the canvas's");
  });

  it("leaves files it did not write, and the directories holding them", () => {
    const id = create();
    writeFileSync(join(canvasRoot, id, "snapshots", "notes.txt"), "someone else's");
    const r = deleteCanvas(id).result!;
    expect(r.leftovers).toContain("snapshots/notes.txt");
    expect(readFileSync(join(canvasRoot, id, "snapshots", "notes.txt"), "utf-8")).toBe("someone else's");
    expect(existsSync(join(canvasRoot, id, "snapshots", "1.html"))).toBe(false);
  });

  it("rejects ids that are not canvas ids", () => {
    expect(deleteCanvas("../x").error).toMatch(/Invalid canvas_id/);
    expect(deleteCanvas("nope").error).toMatch(/Canvas not found/);
  });
});

describe("HTTP: DELETE /api/canvas/:id and GET /api/canvas", () => {
  it("deletes a canvas and reports usage", async () => {
    const express = (await import("express")).default;
    const { canvasRouter } = await import("../routes/canvas.js");
    const app = express();
    app.use("/api/canvas", canvasRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/canvas`;
    try {
      const id = create();
      const usage = (await (await fetch(base)).json()) as { used: number; quota: number };
      expect(usage.used).toBeGreaterThan(0);
      const del = await fetch(`${base}/${id}`, { method: "DELETE" });
      expect(del.status).toBe(200);
      expect(await del.json()).toMatchObject({ success: true, canvas_id: id, removedVersions: 1 });
      expect((await fetch(`${base}/${id}/1`)).status).toBe(404);
      expect((await fetch(`${base}/${id}`, { method: "DELETE" })).status).toBe(404);
      expect((await fetch(`${base}/bad.id`, { method: "DELETE" })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
