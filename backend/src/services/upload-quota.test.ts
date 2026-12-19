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
 * commitUpload's fs failures, injected: what the client is told never carries
 * an fs error's message (Node's put absolute data-dir paths in it), only an
 * errno code and a fixed sentence; and a copy across devices (rename's EXDEV)
 * that fails partway leaves nothing in `images/` for the accounting to miss.
 *
 * Driven directly (admission, the storage engine, the response's close, the
 * route's storeUpload), so the interleaving is deterministic.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { Request, Response } from "express";
import type { UploadedFile } from "./upload-quota.js";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-quota-unit-"));
process.env.CALLBOARD_DATA_DIR = DATA;

/** Per-test replacements for the fs calls commitUpload makes; unset means the real one. */
const fault = vi.hoisted(() => ({
  rename: undefined as ((src: string, dest: string) => void) | undefined,
  copy: undefined as ((src: string, dest: string) => void) | undefined,
  writeStream: undefined as (() => import("node:stream").Writable) | undefined,
  /** Every write stream the engine created, real or replaced. */
  made: [] as import("node:stream").Writable[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (src: string, dest: string) => (fault.rename ?? actual.renameSync)(src, dest);
  const copyFileSync = (src: string, dest: string) => (fault.copy ?? actual.copyFileSync)(src, dest);
  const createWriteStream = ((...args: Parameters<typeof actual.createWriteStream>) => {
    const stream = fault.writeStream ? fault.writeStream() : actual.createWriteStream(...args);
    fault.made.push(stream);
    return stream;
  }) as typeof actual.createWriteStream;
  const replaced = { renameSync, copyFileSync, createWriteStream };
  return { ...actual, ...replaced, default: { ...actual, ...replaced } };
});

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
const { addLogSinkForTests } = await import("../utils/logger.js");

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

/** An fs error as Node makes it: the paths are in the message. */
function fsError(code: string, syscall: string, src: string, dest: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated, ${syscall} '${src}' -> '${dest}'`), { code, errno: -1, syscall, path: src, dest });
}

let logLines: string[] = [];
let stopLog: () => void = () => {};

beforeEach(() => {
  unlinkFailure = "none";
  rmSync(IMAGES, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
  setDiskQuotasForTests();
  quota.resetUploadAccountingForTests();
  logLines = [];
  stopLog = addLogSinkForTests((line) => logLines.push(line));
});

afterEach(() => {
  unlinkFailure = "none";
  fault.rename = undefined;
  fault.copy = undefined;
  fault.writeStream = undefined;
  fault.made = [];
  stopLog();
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

describe("commitUpload's fs failures", () => {
  it("EXDEV, then a copy that fails partway: the partial file is removed and the client sees no path", async () => {
    // A file already in the store, so the count is not trivially zero.
    const seed = admit();
    expect(ImageStorageService.storeUpload(seed.req, await receive(seed, Buffer.alloc(9000, 7), "seed.txt")).success).toBe(true);
    seed.res.emit("close");
    const usedBefore = usage().used;
    const storeBefore = list(IMAGES);

    const bytes = Buffer.alloc(20_000, 0x61);
    const up = admit();
    const file = await receive(up, bytes, "notes.txt");
    expect(usage().reserved).toBe(bytes.length);
    fault.rename = (src, dest) => {
      throw fsError("EXDEV", "rename", src, dest);
    };
    let partial: string | undefined;
    fault.copy = (src, dest) => {
      partial = dest;
      writeFileSync(dest, bytes.subarray(0, 8192)); // what got written before the disk filled
      throw fsError("ENOSPC", "copyfile", src, dest);
    };

    const result = ImageStorageService.storeUpload(up.req, file);

    expect(result).toEqual({ success: false, error: "Could not store notes.txt (ENOSPC)." });
    expect(JSON.stringify(result)).not.toContain(DATA);
    // The copy did reach images/, and is gone again.
    expect(partial).toMatch(/\/images\/[0-9a-f-]{36}_notes\.txt$/);
    expect(existsSync(partial!)).toBe(false);
    expect(list(IMAGES)).toEqual(storeBefore);
    // The accounting never saw it, and a recount agrees.
    expect(usage().used).toBe(usedBefore);
    expect(quota.recountUploadStore()).toBe(true);
    expect(usage().used).toBe(usedBefore);
    // The detail, paths and all, is in the log instead.
    expect(logLines.some((l) => l.includes("ENOSPC") && l.includes(DATA))).toBe(true);

    // Still the request's until its response closes; then released.
    expect(usage().reserved).toBe(bytes.length);
    expect(list(TMP)).toEqual([file.tempName]);
    up.res.emit("close");
    expect(usage().reserved).toBe(0);
    expect(list(TMP)).toEqual([]);
  });

  it("a rename failing with the data dir in its message: the client gets the code only", async () => {
    const up = admit();
    const file = await receive(up, Buffer.from("hello"), "notes.txt");
    const usedBefore = usage().used;
    fault.rename = (src, dest) => {
      throw fsError("EACCES", "rename", src, dest);
    };

    const result = ImageStorageService.storeUpload(up.req, file);

    expect(result).toEqual({ success: false, error: "Could not store notes.txt (EACCES)." });
    expect(JSON.stringify(result)).not.toContain(DATA);
    expect(list(IMAGES)).toEqual([]);
    expect(usage().used).toBe(usedBefore);
    up.res.emit("close");
    expect(usage().reserved).toBe(0);
    expect(list(TMP)).toEqual([]);
  });

  it("a failure without an errno code is a fixed sentence", async () => {
    const up = admit();
    const file = await receive(up, Buffer.from("hello"), "notes.txt");
    fault.rename = () => {
      throw new Error(`something odd under ${DATA}`);
    };
    expect(ImageStorageService.storeUpload(up.req, file)).toEqual({ success: false, error: "Could not store notes.txt." });
    up.res.emit("close");
    expect(usage().reserved).toBe(0);
  });

  it("positive control: EXDEV with a copy that succeeds stores the file and removes the temporary one", async () => {
    const up = admit();
    const file = await receive(up, Buffer.from("crossing devices"), "notes.txt");
    fault.rename = (src, dest) => {
      throw fsError("EXDEV", "rename", src, dest);
    };

    const result = ImageStorageService.storeUpload(up.req, file);

    expect(result.success).toBe(true);
    expect(list(IMAGES)).toEqual([result.image!.storedAs]);
    expect(list(TMP)).toEqual([]);
    expect(usage().reserved).toBe(0);
    expect(quota.recountUploadStore()).toBe(true);
    expect(usage().used).toBe(4096);
  });
});

describe("receiving", () => {
  /** Descriptors this process holds open on files under the data dir (Linux), else undefined. */
  const openFds = (): string[] | undefined => {
    if (!existsSync("/proc/self/fd")) return undefined;
    return readdirSync("/proc/self/fd").flatMap((fd) => {
      try {
        const target = readlinkSync(`/proc/self/fd/${fd}`);
        return target.includes(DATA) ? [target] : [];
      } catch {
        return [];
      }
    });
  };

  /**
   * Start receiving a file from a stream the test drives; `calls` counts the
   * engine's callbacks. Resolves once the first chunk is in the temporary file.
   */
  async function receiving(originalname = "big.txt") {
    const up = admit();
    const source = new Readable({ read() {} });
    source.on("error", () => {}); // multer's listener, in the route
    const calls: unknown[] = [];
    const file = { fieldname: "images", originalname, encoding: "7bit", mimetype: "text/plain", stream: source } as unknown as Express.Multer.File;
    quota.uploadStorage._handleFile(up.req, file, (err) => calls.push(err ?? null));
    source.push(Buffer.alloc(KB, 1));
    await vi.waitFor(() => expect(list(TMP)).toHaveLength(1));
    await vi.waitFor(() => expect(usage().reserved).toBe(KB));
    return { up, source, calls };
  }

  const settleTicks = () => new Promise((r) => setTimeout(r, 50));

  it("a client stream that errors mid-file closes the temporary file and calls back once", async () => {
    const { up, source, calls } = await receiving();
    const aborted = new Error("aborted");
    source.destroy(aborted);

    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000 });
    await settleTicks();
    expect(calls).toEqual([aborted]); // not a system error: passed on as it is
    expect(fault.made).toHaveLength(1);
    expect(fault.made[0].closed).toBe(true);
    expect(openFds() ?? []).toEqual([]);
    expect(list(TMP)).toEqual([]);
    up.res.emit("close");
    expect(usage().reserved).toBe(0);
  });

  it("a client stream that closes before its end (no error) also closes the temporary file and calls back once", async () => {
    const { up, source, calls } = await receiving();
    source.destroy();

    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000 });
    await settleTicks();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ code: "ERR_STREAM_PREMATURE_CLOSE" });
    expect(fault.made[0].closed).toBe(true);
    expect(openFds() ?? []).toEqual([]);
    expect(list(TMP)).toEqual([]);
    up.res.emit("close");
    expect(usage().reserved).toBe(0);
  });

  it("positive control: a normal end writes the whole file, closes it and calls back once, with no error", async () => {
    const { up, source, calls } = await receiving();
    source.push(Buffer.alloc(KB, 2));
    source.push(null);

    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000 });
    await settleTicks();
    expect(calls).toEqual([null]);
    expect(fault.made[0].closed).toBe(true);
    expect(fault.made[0].destroyed).toBe(true); // autoDestroy after its finish, not a teardown
    expect(fault.made[0].writableFinished).toBe(true);
    expect(openFds() ?? []).toEqual([]);
    const [temp] = list(TMP);
    expect(readFileSync(join(TMP, temp))).toEqual(Buffer.concat([Buffer.alloc(KB, 1), Buffer.alloc(KB, 2)]));
    up.res.emit("close");
    expect(list(TMP)).toEqual([]);
  });

  it("positive control, slow disk: a normal end while bytes are still buffered loses none of them", async () => {
    // The client's stream ends while the temporary file is still behind; a
    // normal end must leave the meter to flush, never tear it down.
    const written: Buffer[] = [];
    fault.writeStream = () =>
      new Writable({
        highWaterMark: 1,
        write(chunk: Buffer, _enc, done) {
          written.push(chunk);
          setTimeout(done, 5);
        },
      });
    const up = admit();
    const source = new Readable({ read() {} });
    const calls: unknown[] = [];
    const file = { fieldname: "images", originalname: "slow.txt", encoding: "7bit", mimetype: "text/plain", stream: source } as unknown as Express.Multer.File;
    quota.uploadStorage._handleFile(up.req, file, (err) => calls.push(err ?? null));
    for (let i = 0; i < 8; i++) source.push(Buffer.alloc(KB, i));
    source.push(null);

    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000 });
    await settleTicks();
    expect(calls).toEqual([null]);
    expect(Buffer.concat(written).length).toBe(8 * KB);
    up.res.emit("close");
  });

  it("the client's file name is quoted in the receive-failure log: a newline in it cannot start a forged line", async () => {
    fault.writeStream = () =>
      new Writable({
        write(_chunk, _enc, done) {
          done(Object.assign(new Error(`ENOSPC: no space left on device, write '${join(TMP, "x.part")}'`), { code: "ENOSPC", syscall: "write" }));
        },
      });
    const name = "a\n[2026-01-01] [error] forged.txt";
    const up = admit();
    const err = await receive(up, Buffer.from("x"), name).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: "upload_receive_failed" });
    const line = logLines.find((l) => l.includes("Could not receive upload"));
    expect(line).toBeDefined();
    expect(line!.trimEnd()).not.toMatch(/[\r\n]/);
    expect(line).toContain(String.raw`"a\n[2026-01-01] [error] forged.txt"`);
  });

  it("a write error on the temporary file reaches multer only through the callback, made safe: the file stream never errors", async () => {
    const part = join(TMP, "00000000-0000-4000-8000-000000000000.part");
    fault.writeStream = () =>
      new Writable({
        write(_chunk, _enc, done) {
          done(Object.assign(new Error(`ENOSPC: no space left on device, write '${part}'`), { code: "ENOSPC", errno: -28, syscall: "write", path: part }));
        },
      });
    const up = admit();
    // multer listens for errors on the file stream and answers the first one
    // it sees as it is, so the raw fs error must never appear there.
    const source = new Readable({ read() {} });
    const sourceErrors: unknown[] = [];
    source.on("error", (e) => sourceErrors.push(e));
    const file = { fieldname: "images", originalname: "notes.txt", encoding: "7bit", mimetype: "text/plain", stream: source } as unknown as Express.Multer.File;
    const result = new Promise<unknown>((resolve) => quota.uploadStorage._handleFile(up.req, file, (err) => resolve(err)));
    // The first chunk fails the write while the client's stream is still open, as a
    // full disk does mid-upload; the rest arrives only afterwards.
    source.push(Buffer.alloc(KB, 1));
    const err = await result;
    await new Promise((r) => setTimeout(r, 20)); // any destroy() of the source would have emitted by now
    source.push(Buffer.alloc(KB, 2));
    source.push(null);
    await new Promise((r) => setTimeout(r, 20));
    expect(source.readableEnded).toBe(true); // the rest of the file was drained, not left stalled
    expect(err).toBeInstanceOf(quota.UploadRefusal);
    expect(err).toMatchObject({ status: 500, code: "upload_receive_failed", message: "Could not receive notes.txt (ENOSPC)." });
    expect(JSON.stringify({ message: (err as Error).message })).not.toContain(DATA);
    expect(sourceErrors).toEqual([]);
    expect(logLines.some((l) => l.includes("Could not receive upload") && l.includes(TMP))).toBe(true);
    // Its reservation goes with the request, as ever.
    up.res.emit("close");
    expect(usage().reserved).toBe(0);
    expect(list(TMP)).toEqual([]);
  });

  it("a temp directory that cannot be made is refused with its code, not its path", async () => {
    writeFileSync(TMP, "not a directory");
    try {
      const err = await receive(admit(), Buffer.from("x"), "notes.txt").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(quota.UploadRefusal);
      expect(err).toMatchObject({ status: 500, code: "upload_receive_failed", message: "Could not receive notes.txt (EEXIST)." });
      expect(logLines.some((l) => l.includes(DATA))).toBe(true);
    } finally {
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
