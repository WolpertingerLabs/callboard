/**
 * M-15: uploads stream to bounded temporary files, never into memory, under a
 * per-request total, a concurrency limit and a store quota; whatever a
 * request leaves behind (a refusal, a client abort, the body deadline) is
 * removed when it ends. Over a real socket, with the daemon's body admission
 * in front, as index.ts mounts it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-quota-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const { imagesRouter } = await import("./images.js");
const { apiBody, closeUnreadBodies } = await import("../utils/body-admission.js");
const quota = await import("../services/upload-quota.js");
const { setDiskQuotasForTests } = await import("../utils/disk-quotas.js");

const IMAGES = join(DATA, "images");
const TMP = join(DATA, "upload-tmp");
const KB = 1024;

let server: http.Server;
let port: number;

beforeAll(async () => {
  const app = express();
  app.use(closeUnreadBodies);
  // Deadlines scaled so the 5-minute upload deadline is 600 ms here.
  app.use("/api", apiBody({ deadlineScale: 0.002 }));
  app.use("/api/images", imagesRouter);
  app.use("/api/chats", imagesRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  setDiskQuotasForTests();
  rmSync(DATA, { recursive: true, force: true });
});

beforeEach(() => {
  setDiskQuotasForTests();
  quota.resetUploadAccountingForTests();
});

const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const settled = () => waitFor(() => quota.activeUploadRequests() === 0 && quota.uploadStoreUsage().reserved === 0 && list(TMP).length === 0);

async function upload(files: { name: string; type: string; bytes: Buffer }[], path = "/api/images/upload") {
  const form = new FormData();
  for (const f of files) form.append("images", new Blob([new Uint8Array(f.bytes)], { type: f.type }), f.name);
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: form });
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as { error?: string; code?: string; images?: { storagePath: string; sha256: string }[] },
  };
}

/** Open a raw multipart upload, send its head and `firstBytes` of one file, and leave it hanging. */
async function hangingUpload(firstBytes: number, declared = 1024 * KB): Promise<{ socket: net.Socket; response: Promise<string> }> {
  const boundary = "----callboardtest";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="big.txt"\r\nContent-Type: text/plain\r\n\r\n`);
  const socket = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.write(
    `POST /api/images/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${declared}\r\n\r\n`,
  );
  socket.write(head);
  socket.write(Buffer.alloc(firstBytes, 0x61));
  const response = new Promise<string>((resolve) => {
    let data = "";
    socket.on("data", (c) => (data += c.toString()));
    socket.on("close", () => resolve(data));
    socket.on("error", () => resolve(data));
  });
  return { socket, response };
}

describe("positive controls", () => {
  it("stores normal uploads, byte for byte, and leaves nothing behind", async () => {
    const img = Buffer.alloc(5 * KB, 0x89);
    const txt = Buffer.from("hello attachment");
    const res = await upload([
      { name: "a.png", type: "image/png", bytes: img },
      { name: "notes.txt", type: "text/plain", bytes: txt },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.images).toHaveLength(2);
    const [a, b] = res.body.images!;
    expect(readFileSync(a.storagePath)).toEqual(img);
    expect(a.sha256).toBe(createHash("sha256").update(img).digest("hex"));
    expect(readFileSync(b.storagePath, "utf-8")).toBe("hello attachment");
    await settled();
    expect(quota.uploadStoreUsage().used).toBeGreaterThan(0);
  });

  it("uploads to a chat as before", async () => {
    const res = await upload([{ name: "a.png", type: "image/png", bytes: Buffer.alloc(100, 1) }], "/api/chats/c1/images");
    expect(res.status).toBe(200);
    expect(res.body.images).toHaveLength(1);
    await settled();
  });
});

describe("per-request total", () => {
  it("a declared length over the total is refused before the body is read", async () => {
    setDiskQuotasForTests({ uploadRequestBytes: 32 * KB });
    const before = list(IMAGES).length;
    const res = await upload([{ name: "x.txt", type: "text/plain", bytes: Buffer.alloc(600 * KB, 1) }]);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe("upload_request_too_large");
    expect(res.body.error).toMatch(/at most 32 KB in total/);
    expect(list(IMAGES).length).toBe(before);
    await settled();
  });

  it("files that together pass the total (within the declared slack) are refused as they stream, and nothing is stored", async () => {
    setDiskQuotasForTests({ uploadRequestBytes: 64 * KB });
    const before = list(IMAGES).length;
    const res = await upload([
      { name: "1.txt", type: "text/plain", bytes: Buffer.alloc(40 * KB, 1) },
      { name: "2.txt", type: "text/plain", bytes: Buffer.alloc(40 * KB, 2) },
    ]);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe("upload_request_too_large");
    expect(list(IMAGES).length).toBe(before);
    await settled();
  });
});

describe("store quota", () => {
  it("refuses an upload once the store is full, with a message naming the quota", async () => {
    await upload([{ name: "seed.txt", type: "text/plain", bytes: Buffer.alloc(8 * KB, 1) }]);
    quota.resetUploadAccountingForTests();
    const used = quota.uploadStoreUsage().used;
    setDiskQuotasForTests({ uploadsTotalBytes: used + 12 * KB });
    const before = list(IMAGES).length;

    const res = await upload([{ name: "big.txt", type: "text/plain", bytes: Buffer.alloc(16 * KB, 2) }]);
    expect(res.status).toBe(507);
    expect(res.body.code).toBe("upload_store_full");
    expect(res.body.error).toMatch(/Attachment storage is full.*CALLBOARD_UPLOADS_TOTAL_MB/);
    expect(list(IMAGES).length).toBe(before);
    await settled();

    // What still fits is stored.
    const ok = await upload([{ name: "small.txt", type: "text/plain", bytes: Buffer.alloc(KB, 3) }]);
    expect(ok.status).toBe(200);
    await settled();
  });

  it("refuses at admission when the store is already full", async () => {
    quota.resetUploadAccountingForTests();
    setDiskQuotasForTests({ uploadsTotalBytes: quota.uploadStoreUsage().used });
    const res = await upload([{ name: "a.txt", type: "text/plain", bytes: Buffer.from("x") }]);
    expect(res.status).toBe(507);
    await settled();
  });
});

describe("concurrency, abort and deadline", () => {
  it("a client abort mid-file removes its temporary file and releases its reservation", async () => {
    setDiskQuotasForTests({ uploadConcurrency: 4 });
    const { socket } = await hangingUpload(64 * KB);
    await waitFor(() => list(TMP).length === 1 && quota.uploadStoreUsage().reserved > 0);
    socket.destroy();
    await settled();
  });

  it("more uploads at once than the limit are answered 429, and the slot frees when one ends", async () => {
    setDiskQuotasForTests({ uploadConcurrency: 1 });
    const first = await hangingUpload(8 * KB);
    await waitFor(() => quota.activeUploadRequests() === 1);
    const second = await upload([{ name: "a.txt", type: "text/plain", bytes: Buffer.from("x") }]);
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("upload_busy");
    first.socket.destroy();
    await settled();
    expect((await upload([{ name: "a.txt", type: "text/plain", bytes: Buffer.from("x") }])).status).toBe(200);
    await settled();
  });

  it("an upload that misses the body deadline is answered 408 and its temporary file removed", async () => {
    const { response } = await hangingUpload(16 * KB);
    const raw = await response;
    expect(raw).toMatch(/^HTTP\/1\.1 408/);
    await settled();
  });

  it("an image over its per-type limit is a 413 and its temporary file goes", async () => {
    const res = await upload([{ name: "huge.png", type: "image/png", bytes: Buffer.alloc(10 * 1024 * KB + 1, 1) }]);
    expect(res.status).toBe(413);
    await settled();
  });
});

describe("sweepUploadTemp", () => {
  it("removes leftover <uuid>.part files only", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(TMP, { recursive: true });
    writeFileSync(join(TMP, "0b5f3f9e-5d2a-4c8b-9f43-1a2b3c4d5e6f.part"), "x");
    writeFileSync(join(TMP, "keep.me"), "x");
    expect(quota.sweepUploadTemp()).toBe(1);
    expect(list(TMP)).toEqual(["keep.me"]);
    rmSync(join(TMP, "keep.me"));
  });
});
