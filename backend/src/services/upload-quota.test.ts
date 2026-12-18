/**
 * The store quota's reservations are released once per file: either by the
 * commit that moves it into `images/`, or by the response closing (settle),
 * never both. A response that closes before the route commits (the client
 * dropped the connection after sending the whole body, while the last file
 * was still being written) leaves a request whose reservation is gone; if
 * settle's unlink of its temporary file failed, the commit must still refuse
 * it, or it would release another request's reservation and store bytes no
 * one reserved. Found by model-checking the accounting (TLA-ts).
 *
 * Driven directly (admission, the storage engine, the response's close, the
 * route's storeUpload), so the interleaving is deterministic.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Request, Response } from "express";
import type { UploadedFile } from "./upload-quota.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-quota-unit-"));
process.env.CALLBOARD_DATA_DIR = DATA;

/** How the next unlinks of a temporary upload fail, if they do. */
let unlinkFailure: "none" | "throw" | "refused" = "none";

vi.mock("../utils/safe-unlink.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/safe-unlink.js")>();
  return {
    ...actual,
    unlinkKnownFile: (...args: Parameters<typeof actual.unlinkKnownFile>) => {
      if (unlinkFailure === "throw") throw Object.assign(new Error("injected EBUSY"), { code: "EBUSY" });
      if (unlinkFailure === "refused") return "refused";
      return actual.unlinkKnownFile(...args);
    },
  };
});

const quota = await import("./upload-quota.js");
const { ImageStorageService } = await import("./image-storage.js");
const { setDiskQuotasForTests } = await import("../utils/disk-quotas.js");
const { diskBytes } = await import("../utils/safe-unlink.js");

const IMAGES = join(DATA, "images");
const TMP = join(DATA, "upload-tmp");
const KB = 1024;
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

interface Upload {
  req: Request;
  res: Response;
}

/** Every request admitted by the current test: closed after it, so a failing test leaks nothing into the next. */
const admitted: Upload[] = [];

/** An admitted upload request, its response a bare emitter whose `close` settles it. */
function admit(): Upload {
  const req = { headers: {} } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    status: () => res,
    json: () => res,
    setHeader: () => res,
  }) as unknown as Response;
  let passed = false;
  quota.admitUpload(req, res, () => (passed = true));
  expect(passed).toBe(true);
  admitted.push({ req, res });
  return { req, res };
}

/** Stream one file through the storage engine as multer would; resolves with what multer hands the route. */
function receive({ req }: Upload, bytes: Buffer, name = "a.txt"): Promise<UploadedFile> {
  const file = {
    fieldname: "images",
    originalname: name,
    encoding: "7bit",
    mimetype: "text/plain",
    stream: Readable.from([bytes]),
  } as unknown as Express.Multer.File;
  return new Promise((resolve, reject) =>
    quota.uploadStorage._handleFile(req, file, (err, info) => (err ? reject(err) : resolve({ ...file, ...info } as UploadedFile))),
  );
}

const usage = () => quota.uploadStoreUsage();

beforeEach(() => {
  unlinkFailure = "none";
  rmSync(IMAGES, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
  setDiskQuotasForTests();
  quota.resetUploadAccountingForTests();
});

afterEach(() => {
  unlinkFailure = "none";
  for (const { res } of admitted.splice(0)) res.emit("close");
});

afterAll(() => {
  setDiskQuotasForTests();
  rmSync(DATA, { recursive: true, force: true });
});

describe("commit after the response closed", () => {
  it.each(["throw", "refused"] as const)(
    "with settle's unlink failing (%s): refused, nothing stored, and another request's reservation untouched",
    async (failure) => {
      const a = admit();
      const b = admit();
      const fileA = await receive(a, Buffer.alloc(KB, 1));
      const fileB = await receive(b, Buffer.alloc(KB, 2));
      expect(usage().reserved).toBe(2 * KB);
      const usedBefore = usage().used;

      // a's client goes away before the route runs, and the temp's unlink fails.
      unlinkFailure = failure;
      a.res.emit("close");
      expect(usage().reserved).toBe(KB);
      expect(existsSync(fileA.path)).toBe(true);

      // The route handler then commits a's file.
      const result = ImageStorageService.storeUpload(a.req, fileA);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/closed/);
      expect(usage().reserved).toBe(KB); // b's byte is still reserved
      expect(usage().used).toBe(usedBefore); // nothing added to the store
      expect(list(IMAGES)).toEqual([]);

      // Once unlinks work again, b's commit is the ordinary one.
      unlinkFailure = "none";
      const ok = ImageStorageService.storeUpload(b.req, fileB);
      expect(ok.success).toBe(true);
      expect(usage().reserved).toBe(0);
      expect(usage().used).toBe(usedBefore + diskBytes(KB));
      b.res.emit("close");
      expect(usage().reserved).toBe(0);
      expect(quota.activeUploadRequests()).toBe(0);
    },
  );

  it("refusing removes the temporary file when the unlink works", async () => {
    const a = admit();
    const fileA = await receive(a, Buffer.alloc(KB, 1));
    unlinkFailure = "throw";
    a.res.emit("close");
    unlinkFailure = "none";
    expect(existsSync(fileA.path)).toBe(true);
    expect(ImageStorageService.storeUpload(a.req, fileA).success).toBe(false);
    expect(existsSync(fileA.path)).toBe(false);
    expect(list(IMAGES)).toEqual([]);
  });

  it("with settle's unlink succeeding: refused, and nothing released twice", async () => {
    const a = admit();
    const b = admit();
    const fileA = await receive(a, Buffer.alloc(KB, 1));
    await receive(b, Buffer.alloc(KB, 2));
    const usedBefore = usage().used;
    a.res.emit("close");
    expect(existsSync(fileA.path)).toBe(false);
    expect(ImageStorageService.storeUpload(a.req, fileA).success).toBe(false);
    expect(usage().reserved).toBe(KB);
    expect(usage().used).toBe(usedBefore);
    b.res.emit("close");
    expect(usage().reserved).toBe(0);
  });
});

describe("commit for a request that was never admitted", () => {
  it("is refused, its temporary file removed, and another request's reservation untouched", async () => {
    const b = admit();
    await receive(b, Buffer.alloc(KB, 2));
    const usedBefore = usage().used;
    expect(usage().reserved).toBe(KB);

    // A temporary file handed to commitUpload with a request admitUpload never saw.
    mkdirSync(TMP, { recursive: true });
    const tempName = `${randomUUID()}.part`;
    const path = join(TMP, tempName);
    writeFileSync(path, Buffer.alloc(KB, 3));
    const stray = {
      fieldname: "images",
      originalname: "stray.txt",
      encoding: "7bit",
      mimetype: "text/plain",
      path,
      size: KB,
      sha256: "0".repeat(64),
      tempName,
    } as unknown as UploadedFile;

    const result = ImageStorageService.storeUpload({ headers: {} } as unknown as Request, stray);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not admitted/);
    expect(result.error).not.toContain(DATA);
    expect(usage().reserved).toBe(KB); // b's reservation is still whole
    expect(usage().used).toBe(usedBefore);
    expect(list(IMAGES)).toEqual([]);
    expect(existsSync(path)).toBe(false);

    b.res.emit("close");
    expect(usage().reserved).toBe(0);
  });
});

describe("positive control: the ordinary commit", () => {
  it("moves the file into the store, turns its reservation into stored bytes, and the close releases nothing more", async () => {
    const a = admit();
    const b = admit();
    const fileA = await receive(a, Buffer.alloc(3 * KB, 1));
    await receive(b, Buffer.alloc(KB, 2));
    const usedBefore = usage().used;
    expect(usage().reserved).toBe(4 * KB);

    const result = ImageStorageService.storeUpload(a.req, fileA);
    expect(result.success).toBe(true);
    expect(existsSync(result.image!.storagePath!)).toBe(true);
    expect(existsSync(fileA.path)).toBe(false);
    expect(usage().reserved).toBe(KB);
    expect(usage().used).toBe(usedBefore + diskBytes(3 * KB));

    a.res.emit("close");
    expect(usage().reserved).toBe(KB);
    b.res.emit("close");
    expect(usage().reserved).toBe(0);
    expect(list(TMP)).toEqual([]);
    expect(quota.activeUploadRequests()).toBe(0);
  });
});
