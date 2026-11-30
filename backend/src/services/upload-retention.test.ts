/**
 * The orphan sweep removes uploads nothing ever used, past their grace
 * period — and nothing else: not a sent, drafted, held or chat-attached
 * upload, not a fresh one, not one stored before the ledger existed, not a
 * symlink or a directory named like one. It fails closed: a failure to read,
 * list or record anything it depends on stops it before it deletes a file.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-retention-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const IMAGES = join(DATA, "images");
mkdirSync(IMAGES, { recursive: true });

const retention = await import("./upload-retention.js");
const { ImageStorageService, loadImageBuffers } = await import("./image-storage.js");
const quota = await import("./upload-quota.js");
const { chatFileService } = await import("./chat-file-service.js");

const DAY = 24 * 60 * 60 * 1000;
const GRACE = 7 * DAY;
const now = Date.now();
const LEDGER = retention.REFERENCED_LEDGER;

function age(name: string, ms: number) {
  const t = new Date(now - ms);
  utimesSync(join(IMAGES, name), t, t);
}

async function store(name = "x.txt", type = "text/plain"): Promise<{ id: string; file: string }> {
  const r = await ImageStorageService.storeImage(Buffer.from(`bytes of ${randomUUID()}`), name, type);
  expect(r.success).toBe(true);
  return { id: r.image!.id, file: r.image!.storedAs! };
}

/** An upload stored, never used, and past the grace period. */
async function orphan(name = "orphan.txt"): Promise<{ id: string; file: string }> {
  const o = await store(name);
  age(o.file, GRACE + DAY);
  return o;
}

const sweep = (texts: string[] = []) => retention.sweepOrphanUploads({ now, graceMs: GRACE, referenceTexts: () => texts });
const fail =
  (code = "EIO") =>
  () => {
    throw Object.assign(new Error(`injected ${code}`), { code });
  };

function clearStore() {
  for (const name of readdirSync(IMAGES)) rmSync(join(IMAGES, name), { recursive: true, force: true });
  rmSync(LEDGER, { force: true });
  rmSync(join(DATA, "queue"), { recursive: true, force: true });
  rmSync(join(DATA, "held"), { recursive: true, force: true });
  retention.resetUploadLedgerForTests();
  quota.resetUploadAccountingForTests();
}

beforeEach(clearStore);
afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

describe("sweepOrphanUploads", () => {
  it("positive control: removes an upload never used and older than the grace period, and frees its bytes", async () => {
    await retention.sweepOrphanUploads({ now, graceMs: GRACE }); // seeds the empty store
    const { file } = await orphan("old.txt");
    const before = quota.uploadStoreUsage().used;
    const r = await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    expect(r.aborted).toBeUndefined();
    expect(r.removed).toEqual([file]);
    expect(existsSync(join(IMAGES, file))).toBe(false);
    expect(quota.uploadStoreUsage().used).toBeLessThan(before);
  });

  it("seeds the ledger with everything stored before it existed, and never removes those", async () => {
    const legacy = await orphan("legacy.txt");
    await sweep();
    expect(existsSync(join(IMAGES, legacy.file))).toBe(true);
    const text = readFileSync(LEDGER, "utf-8");
    expect(text).toContain(legacy.id);
    expect(text).toMatch(/^# seeded/m);
  });

  it("keeps a fresh upload nothing uses yet", async () => {
    await sweep();
    const { file } = await store();
    age(file, GRACE - DAY);
    expect((await sweep()).removed).toEqual([]);
    expect(existsSync(join(IMAGES, file))).toBe(true);
  });

  it("keeps an upload that was sent (loaded for a message), however old", async () => {
    await sweep();
    const { id, file } = await store("sent.png", "image/png");
    expect(loadImageBuffers([id])).toHaveLength(1);
    age(file, 100 * DAY);
    expect((await sweep()).removed).toEqual([]);
    expect(existsSync(join(IMAGES, file))).toBe(true);
  });

  it("keeps an upload a draft, held message or chat refers to, and records it", async () => {
    await sweep();
    const { id, file } = await orphan("drafted.txt");
    const r = await sweep([JSON.stringify({ images: [{ id: id.toUpperCase(), name: "drafted.txt" }] })]);
    expect(r.removed).toEqual([]);
    expect(r.referenced).toEqual([id]);
    expect(retention.isUploadReferenced(id)).toBe(true);
    expect(existsSync(join(IMAGES, file))).toBe(true);
    // Recorded: kept even once the draft no longer names it.
    expect((await sweep()).removed).toEqual([]);
  });

  it("finds references in the real queue and held directories", async () => {
    await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    const queued = await orphan("q.txt");
    const held = await orphan("h.txt");
    mkdirSync(join(DATA, "queue"), { recursive: true });
    mkdirSync(join(DATA, "held"), { recursive: true });
    writeFileSync(join(DATA, "queue", `${randomUUID()}.json`), JSON.stringify({ status: "draft", images: [{ id: queued.id }] }));
    writeFileSync(join(DATA, "held", "chat.json"), JSON.stringify([{ images: [{ id: held.id }] }]));
    const r = await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    expect(r.removed).toEqual([]);
    expect(r.referenced.sort()).toEqual([queued.id, held.id].sort());
  });

  it("never removes a symlink or a directory named like an upload, nor follows one", async () => {
    await sweep();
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
    await sweep();
    writeFileSync(join(IMAGES, "README.txt"), "not an upload");
    age("README.txt", 100 * DAY);
    expect((await sweep()).removed).toEqual([]);
    expect(existsSync(join(IMAGES, "README.txt"))).toBe(true);
  });
});

describe("fails closed: an injected failure deletes nothing", () => {
  it("a store listing that fails at seeding writes no ledger, and a later complete listing seeds it", async () => {
    const legacy = await orphan("legacy.txt");
    retention.retentionIo.listImages = fail();
    const r = await sweep();
    expect(r.aborted).toMatch(/ledger is not usable/);
    expect(existsSync(LEDGER)).toBe(false);
    expect(existsSync(join(IMAGES, legacy.file))).toBe(true);

    // Recovered: the retry seeds with the upload, which is then kept.
    retention.resetUploadLedgerForTests();
    const ok = await sweep();
    expect(ok.aborted).toBeUndefined();
    expect(readFileSync(LEDGER, "utf-8")).toContain(legacy.id);
    expect(existsSync(join(IMAGES, legacy.file))).toBe(true);
  });

  it("an unseeded ledger (an older build's) is re-seeded as a superset, never trusted as is", async () => {
    const recorded = randomUUID();
    const legacy = await orphan("legacy.txt");
    writeFileSync(LEDGER, `# Callboard: uploads that were used.\n${recorded}\n`);
    await sweep();
    const text = readFileSync(LEDGER, "utf-8");
    expect(text).toContain(recorded);
    expect(text).toContain(legacy.id);
    expect(existsSync(join(IMAGES, legacy.file))).toBe(true);
  });

  it("an unreadable ledger stops the sweep and is never rewritten", async () => {
    await sweep();
    const o = await orphan();
    const before = readFileSync(LEDGER, "utf-8");
    retention.resetUploadLedgerForTests();
    retention.retentionIo.readLedger = fail("EACCES");
    const write = vi.fn();
    retention.retentionIo.writeLedger = write;
    const r = await sweep();
    expect(r.aborted).toMatch(/ledger is not usable/);
    expect(write).not.toHaveBeenCalled();
    expect(readFileSync(LEDGER, "utf-8")).toBe(before);
    expect(existsSync(join(IMAGES, o.file))).toBe(true);
  });

  it("a failed seed write leaves the old ledger and stops the sweep", async () => {
    const legacy = await orphan("legacy.txt");
    retention.retentionIo.writeLedger = fail("ENOSPC");
    const r = await sweep();
    expect(r.aborted).toMatch(/ledger is not usable/);
    expect(existsSync(join(IMAGES, legacy.file))).toBe(true);
  });

  it("a failed append keeps the id pending: no sweep until it is recorded, and its file looks fresh", async () => {
    await sweep();
    const sent = await orphan("sent.png");
    const other = await orphan("other.txt");
    retention.retentionIo.appendLedger = fail("ENOSPC");
    loadImageBuffers([sent.id]);
    expect(retention.isUploadReferenced(sent.id)).toBe(true);
    expect(now - statSync(join(IMAGES, sent.file)).mtimeMs).toBeLessThan(GRACE);
    age(sent.file, GRACE + DAY);

    const r = await sweep();
    expect(r.aborted).toMatch(/not recorded yet/);
    expect(existsSync(join(IMAGES, sent.file))).toBe(true);
    expect(existsSync(join(IMAGES, other.file))).toBe(true);

    // The append works again: the next sweep records it first, then removes only the true orphan.
    retention.retentionIo.appendLedger = (path, data) => {
      writeFileSync(path, readFileSync(path, "utf-8") + data);
    };
    const ok = await sweep();
    expect(ok.aborted).toBeUndefined();
    expect(readFileSync(LEDGER, "utf-8")).toContain(sent.id);
    expect(ok.removed).toEqual([other.file]);
    expect(existsSync(join(IMAGES, sent.file))).toBe(true);
  });

  it("a store listing that fails at sweep time stops it", async () => {
    await sweep();
    const o = await orphan();
    retention.retentionIo.listImages = fail();
    expect((await sweep()).aborted).toMatch(/cannot list the upload store/);
    expect(existsSync(join(IMAGES, o.file))).toBe(true);
  });

  it("an incomplete chat listing stops it", async () => {
    await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    const o = await orphan();
    vi.spyOn(chatFileService, "getAllChatsChecked").mockReturnValue({ chats: [], complete: false });
    const r = await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    expect(r.aborted).toMatch(/not every chat record could be read/);
    expect(existsSync(join(IMAGES, o.file))).toBe(true);
  });

  it.each(["queue", "held"])("an unlistable %s directory stops it", async (dir) => {
    await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    const o = await orphan();
    mkdirSync(join(DATA, dir), { recursive: true });
    retention.retentionIo.readDir = (path) => {
      if (path === join(DATA, dir)) fail("EACCES")();
      return readdirSync(path);
    };
    const r = await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    expect(r.aborted).toMatch(new RegExp(`cannot list .*${dir}`));
    expect(existsSync(join(IMAGES, o.file))).toBe(true);
  });

  it.each(["queue", "held"])("an unreadable %s file stops it", async (dir) => {
    await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    const o = await orphan();
    mkdirSync(join(DATA, dir), { recursive: true });
    writeFileSync(join(DATA, dir, "x.json"), "{}");
    retention.retentionIo.readFile = (path) => (path.startsWith(join(DATA, dir)) ? fail("EIO")() : readFileSync(path, "utf-8"));
    const r = await retention.sweepOrphanUploads({ now, graceMs: GRACE });
    expect(r.aborted).toMatch(/cannot read/);
    expect(existsSync(join(IMAGES, o.file))).toBe(true);
  });

  it("a reference search that throws stops it", async () => {
    await sweep();
    const o = await orphan();
    const r = await retention.sweepOrphanUploads({
      now,
      graceMs: GRACE,
      referenceTexts: () => {
        throw new Error("boom");
      },
    });
    expect(r.aborted).toMatch(/boom/);
    expect(existsSync(join(IMAGES, o.file))).toBe(true);
  });
});

describe("drift probe: 20k planted names", () => {
  it("stays linear, caps what one sweep removes, and keeps the event loop responsive", async () => {
    await sweep();
    const old = new Date(now - GRACE - DAY);
    const planted: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      // Half look like uploads (unrecorded, old), half are noise.
      const name = i % 2 ? `${randomUUID()}_${i}.txt` : `noise-${i}.bin`;
      writeFileSync(join(IMAGES, name), "");
      utimesSync(join(IMAGES, name), old, old);
      planted.push(name);
    }
    // A reference text naming every planted id, so matching cost is visible.
    const ids = planted.filter((n) => n.startsWith("noise") === false).map((n) => n.slice(0, 36));
    const keep = new Set(ids.slice(0, 5000));
    const texts = [JSON.stringify([...keep])];

    let maxGap = 0;
    let last = Date.now();
    const tick = setInterval(() => {
      const t = Date.now();
      maxGap = Math.max(maxGap, t - last);
      last = t;
    }, 5);
    const started = Date.now();
    const r = await sweep(texts);
    clearInterval(tick);

    expect(r.aborted).toBeUndefined();
    expect(r.removed.length + r.referenced.length).toBeLessThanOrEqual(retention.MAX_CANDIDATES);
    for (const name of r.removed) expect(keep.has(name.slice(0, 36))).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
    // Yields between batches: no single stretch blocks the loop for long.
    expect(maxGap).toBeLessThan(1_000);
  }, 60_000);
});

it("extractUploadIds finds every id in one pass, case-insensitively", () => {
  const a = randomUUID();
  const b = randomUUID().toUpperCase();
  expect([...retention.extractUploadIds([`x${a}y`, `{"id":"${b}"}`, "none"])].sort()).toEqual([a, b.toLowerCase()].sort());
});
