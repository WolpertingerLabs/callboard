/**
 * commitUpload's failure paths, with the fs failures injected:
 *
 * - What the client is told never carries an fs error's message (Node's put
 *   absolute data-dir paths in it): an errno code and a fixed sentence.
 * - A copy across devices (rename's EXDEV) that fails partway leaves nothing
 *   in `images/` for the accounting to miss.
 * - Either way the temporary file and its reservation go when the response
 *   closes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Request, Response } from "express";
import type { UploadedFile } from "./upload-quota.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-commit-"));
process.env.CALLBOARD_DATA_DIR = DATA;

/** Per-test replacements for the fs calls commitUpload makes; unset means the real one. */
const fault = vi.hoisted(() => ({
  rename: undefined as ((src: string, dest: string) => void) | undefined,
  copy: undefined as ((src: string, dest: string) => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (src: string, dest: string) => (fault.rename ?? actual.renameSync)(src, dest);
  const copyFileSync = (src: string, dest: string) => (fault.copy ?? actual.copyFileSync)(src, dest);
  return { ...actual, renameSync, copyFileSync, default: { ...actual, renameSync, copyFileSync } };
});

const quota = await import("./upload-quota.js");
const { ImageStorageService } = await import("./image-storage.js");
const { addLogSinkForTests } = await import("../utils/logger.js");

const IMAGES = join(DATA, "images");
const TMP = join(DATA, "upload-tmp");
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

/** An fs error as Node makes it: the paths are in the message. */
function fsError(code: string, syscall: string, src: string, dest: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated, ${syscall} '${src}' -> '${dest}'`), { code, errno: -1, syscall, path: src, dest });
}

/** Admit a request, as the upload route does. */
function admit(): { req: Request; res: Response } {
  const req = { headers: {} } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    setHeader: () => res,
    status: () => res,
    json: () => res,
  }) as unknown as Response;
  let admitted = false;
  quota.admitUpload(req, res, () => (admitted = true));
  expect(admitted).toBe(true);
  return { req, res };
}

/** Receive one file into a temporary file through the storage engine. */
function receive(req: Request, bytes: Buffer, originalname: string): Promise<UploadedFile> {
  return new Promise((resolve, reject) =>
    quota.uploadStorage._handleFile(
      req,
      { stream: Readable.from([bytes]), originalname, mimetype: "text/plain" } as unknown as Express.Multer.File,
      (err, info) => (err ? reject(err) : resolve({ ...info, originalname, mimetype: "text/plain", fieldname: "images" } as UploadedFile)),
    ),
  );
}

async function received(bytes: Buffer, originalname = "notes.txt") {
  const { req, res } = admit();
  return { req, res, file: await receive(req, bytes, originalname) };
}

let logLines: string[] = [];
let stopLog: () => void;

beforeEach(() => {
  rmSync(IMAGES, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
  quota.resetUploadAccountingForTests();
  logLines = [];
  stopLog = addLogSinkForTests((line) => logLines.push(line));
});

afterEach(() => {
  fault.rename = undefined;
  fault.copy = undefined;
  stopLog();
});

afterAll(() => {
  rmSync(DATA, { recursive: true, force: true });
});

describe("commitUpload failures", () => {
  it("EXDEV, then a copy that fails partway: the partial file is removed and the client sees no path", async () => {
    // A file already in the store, so the count is not trivially zero.
    const seed = await received(Buffer.alloc(9000, 7), "seed.txt");
    expect(ImageStorageService.storeUpload(seed.req, seed.file).success).toBe(true);
    seed.res.emit("close");
    const usedBefore = quota.uploadStoreUsage().used;
    const storeBefore = list(IMAGES);

    const bytes = Buffer.alloc(20_000, 0x61);
    const { req, res, file } = await received(bytes);
    expect(quota.uploadStoreUsage().reserved).toBe(bytes.length);
    fault.rename = (src, dest) => {
      throw fsError("EXDEV", "rename", src, dest);
    };
    let partial: string | undefined;
    fault.copy = (src, dest) => {
      partial = dest;
      writeFileSync(dest, bytes.subarray(0, 8192)); // what got written before the disk filled
      throw fsError("ENOSPC", "copyfile", src, dest);
    };

    const result = ImageStorageService.storeUpload(req, file);

    expect(result).toEqual({ success: false, error: "Could not store notes.txt (ENOSPC)." });
    expect(JSON.stringify(result)).not.toContain(DATA);
    // The copy did reach images/, and is gone again.
    expect(partial).toMatch(/^.*\/images\/[0-9a-f-]{36}_notes\.txt$/);
    expect(existsSync(partial!)).toBe(false);
    expect(list(IMAGES)).toEqual(storeBefore);
    // The accounting never saw it, and a recount agrees.
    expect(quota.uploadStoreUsage().used).toBe(usedBefore);
    expect(quota.recountUploadStore()).toBe(true);
    expect(quota.uploadStoreUsage().used).toBe(usedBefore);
    // The detail, paths and all, is in the log instead.
    expect(logLines.some((l) => l.includes("ENOSPC") && l.includes(DATA))).toBe(true);

    // Still the request's until its response closes; then released.
    expect(quota.uploadStoreUsage().reserved).toBe(bytes.length);
    expect(list(TMP)).toEqual([file.tempName]);
    res.emit("close");
    expect(quota.uploadStoreUsage().reserved).toBe(0);
    expect(list(TMP)).toEqual([]);
  });

  it("a rename failing with the data dir in its message: the client gets the code only", async () => {
    const { req, res, file } = await received(Buffer.from("hello"));
    const usedBefore = quota.uploadStoreUsage().used;
    fault.rename = (src, dest) => {
      throw fsError("EACCES", "rename", src, dest);
    };

    const result = ImageStorageService.storeUpload(req, file);

    expect(result).toEqual({ success: false, error: "Could not store notes.txt (EACCES)." });
    expect(JSON.stringify(result)).not.toContain(DATA);
    expect(list(IMAGES)).toEqual([]);
    expect(quota.uploadStoreUsage().used).toBe(usedBefore);
    res.emit("close");
    expect(quota.uploadStoreUsage().reserved).toBe(0);
    expect(list(TMP)).toEqual([]);
  });

  it("a failure without an errno code is a fixed sentence", async () => {
    const { req, res, file } = await received(Buffer.from("hello"));
    fault.rename = () => {
      throw new Error(`something odd under ${DATA}`);
    };
    expect(ImageStorageService.storeUpload(req, file)).toEqual({ success: false, error: "Could not store notes.txt." });
    res.emit("close");
    expect(quota.uploadStoreUsage().reserved).toBe(0);
  });

  it("positive control: EXDEV with a copy that succeeds stores the file and removes the temporary one", async () => {
    const bytes = Buffer.from("crossing devices");
    const { req, res, file } = await received(bytes);
    fault.rename = (src, dest) => {
      throw fsError("EXDEV", "rename", src, dest);
    };

    const result = ImageStorageService.storeUpload(req, file);

    expect(result.success).toBe(true);
    expect(list(IMAGES)).toEqual([result.image!.storedAs]);
    expect(list(TMP)).toEqual([]);
    expect(quota.uploadStoreUsage().reserved).toBe(0);
    expect(quota.recountUploadStore()).toBe(true);
    expect(quota.uploadStoreUsage().used).toBe(4096);
    res.emit("close");
  });
});

describe("receiving", () => {
  it("a temp directory that cannot be made is refused with its code, not its path", async () => {
    writeFileSync(TMP, "not a directory");
    const { req, res } = admit();
    try {
      const err = await receive(req, Buffer.from("x"), "notes.txt").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(quota.UploadRefusal);
      expect(err).toMatchObject({ status: 500, code: "upload_receive_failed", message: "Could not receive notes.txt (EEXIST)." });
      expect(logLines.some((l) => l.includes(DATA))).toBe(true);
    } finally {
      res.emit("close");
      rmSync(TMP, { force: true });
    }
  });
});

describe("fsErrorCode", () => {
  it("takes errno codes only", () => {
    expect(quota.fsErrorCode(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe("ENOSPC");
    expect(quota.fsErrorCode(Object.assign(new Error("x"), { code: "ERR_STREAM_PREMATURE_CLOSE" }))).toBeUndefined();
    expect(quota.fsErrorCode(Object.assign(new Error("x"), { code: "E/../x" }))).toBeUndefined();
    expect(quota.fsErrorCode(new Error("x"))).toBeUndefined();
    expect(quota.fsErrorCode(null)).toBeUndefined();
  });
});
