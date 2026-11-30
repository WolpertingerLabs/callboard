/**
 * The orphan sweep removes uploads nothing ever used, past their grace
 * period — and nothing else: not a sent, drafted, held or chat-attached
 * upload, not a fresh one, not one stored before the ledger existed, not a
 * symlink or a directory named like one.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-retention-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const IMAGES = join(DATA, "images");
// One upload from before the ledger existed, written before anything loads.
mkdirSync(IMAGES, { recursive: true });
const LEGACY = `${randomUUID()}.png`;
writeFileSync(join(IMAGES, LEGACY), "legacy");

const retention = await import("./upload-retention.js");
const { ImageStorageService, loadImageBuffers } = await import("./image-storage.js");
const quota = await import("./upload-quota.js");

const DAY = 24 * 60 * 60 * 1000;
const GRACE = 7 * DAY;
const now = Date.now();

function age(name: string, ms: number) {
  const t = new Date(now - ms);
  utimesSync(join(IMAGES, name), t, t);
}

async function store(name = "x.txt", type = "text/plain"): Promise<{ id: string; file: string }> {
  const r = await ImageStorageService.storeImage(Buffer.from(`bytes of ${randomUUID()}`), name, type);
  expect(r.success).toBe(true);
  return { id: r.image!.id, file: r.image!.storedAs! };
}

const sweep = (texts: string[] = []) => retention.sweepOrphanUploads({ now, graceMs: GRACE, referenceTexts: () => texts });

beforeEach(() => quota.resetUploadAccountingForTests());
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

describe("sweepOrphanUploads", () => {
  it("seeds the ledger with everything stored before it existed, and never removes those", async () => {
    age(LEGACY, 365 * DAY);
    await sweep();
    expect(existsSync(join(IMAGES, LEGACY))).toBe(true);
    expect(readFileSync(retention.REFERENCED_LEDGER, "utf-8")).toContain(LEGACY.slice(0, 36));
  });

  it("removes an upload never used and older than the grace period, and frees its bytes", async () => {
    const { file } = await store("old.txt");
    age(file, GRACE + DAY);
    const before = quota.uploadStoreUsage().used;
    const r = await sweep();
    expect(r.removed).toEqual([file]);
    expect(existsSync(join(IMAGES, file))).toBe(false);
    expect(quota.uploadStoreUsage().used).toBeLessThan(before);
  });

  it("keeps a fresh upload nothing uses yet", async () => {
    const { file } = await store();
    age(file, GRACE - DAY);
    expect((await sweep()).removed).toEqual([]);
    expect(existsSync(join(IMAGES, file))).toBe(true);
  });

  it("keeps an upload that was sent (loaded for a message), however old", async () => {
    const { id, file } = await store("sent.png", "image/png");
    expect(loadImageBuffers([id])).toHaveLength(1);
    age(file, 100 * DAY);
    expect((await sweep()).removed).toEqual([]);
    expect(existsSync(join(IMAGES, file))).toBe(true);
  });

  it("keeps an upload a draft, held message or chat refers to, and records it", async () => {
    const { id, file } = await store("drafted.txt");
    age(file, 100 * DAY);
    const r = await sweep([JSON.stringify({ images: [{ id, name: "drafted.txt" }] })]);
    expect(r.removed).toEqual([]);
    expect(r.referenced).toEqual([id]);
    expect(retention.isUploadReferenced(id)).toBe(true);
    // Recorded: kept even once the draft no longer names it.
    expect((await sweep()).removed).toEqual([]);
  });

  it("finds references in the real queue and held directories", async () => {
    const queued = await store("q.txt");
    const held = await store("h.txt");
    age(queued.file, 100 * DAY);
    age(held.file, 100 * DAY);
    mkdirSync(join(DATA, "queue"), { recursive: true });
    mkdirSync(join(DATA, "held"), { recursive: true });
    writeFileSync(join(DATA, "queue", `${randomUUID()}.json`), JSON.stringify({ status: "draft", images: [{ id: queued.id }] }));
    writeFileSync(join(DATA, "held", "chat.json"), JSON.stringify([{ images: [{ id: held.id }] }]));
    const r = await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    expect(r.removed).toEqual([]);
    expect(r.referenced.sort()).toEqual([queued.id, held.id].sort());
  });

  it("never removes a symlink or a directory named like an upload, nor follows one", async () => {
    const outside = join(DATA, "precious.txt");
    writeFileSync(outside, "keep");
    const link = `${randomUUID()}_link.txt`;
    symlinkSync(outside, join(IMAGES, link));
    const dir = `${randomUUID()}.png`;
    mkdirSync(join(IMAGES, dir));
    writeFileSync(join(IMAGES, dir, "inner"), "keep");
    const r = await sweep();
    expect(r.removed).toEqual([]);
    expect(readFileSync(outside, "utf-8")).toBe("keep");
    expect(readdirSync(IMAGES)).toEqual(expect.arrayContaining([link, dir]));
    expect(existsSync(join(IMAGES, dir, "inner"))).toBe(true);
  });

  it("leaves files whose names are not uploads", async () => {
    writeFileSync(join(IMAGES, "README.txt"), "not an upload");
    age("README.txt", 100 * DAY);
    expect((await sweep()).removed).toEqual([]);
    expect(existsSync(join(IMAGES, "README.txt"))).toBe(true);
  });

  it("compacts the ledger to ids still stored", async () => {
    const { id } = await store("gone.png", "image/png");
    loadImageBuffers([id]);
    expect(ImageStorageService.deleteImage(id)).toBe(true);
    const orphan = await store("orphan.txt");
    age(orphan.file, 100 * DAY);
    await sweep();
    expect(readFileSync(retention.REFERENCED_LEDGER, "utf-8")).not.toContain(id);
  });
});
