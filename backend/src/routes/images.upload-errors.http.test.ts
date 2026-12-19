/**
 * What an upload's failures tell the client, over a real socket: never an
 * error's message (an fs error's carries absolute data-dir paths), only an
 * errno code and a fixed sentence; the detail goes to the log.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-errors-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const fault = vi.hoisted(() => ({
  rename: undefined as ((src: string, dest: string) => void) | undefined,
  metadata: undefined as (() => void) | undefined,
  writeStream: undefined as (() => Writable) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (src: string, dest: string) => (fault.rename ?? actual.renameSync)(src, dest);
  const createWriteStream = ((...args: Parameters<typeof actual.createWriteStream>) =>
    fault.writeStream ? fault.writeStream() : actual.createWriteStream(...args)) as typeof actual.createWriteStream;
  const replaced = { renameSync, createWriteStream };
  return { ...actual, ...replaced, default: { ...actual, ...replaced } };
});

vi.mock("../services/image-metadata.js", () => ({
  updateChatWithImages: async () => fault.metadata?.(),
}));

const { imagesRouter } = await import("./images.js");
const quota = await import("../services/upload-quota.js");
const { addLogSinkForTests } = await import("../utils/logger.js");

const TMP = join(DATA, "upload-tmp");
const IMAGES = join(DATA, "images");
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

let server: http.Server;
let port: number;
let logLines: string[] = [];
let stopLog: () => void;

beforeAll(async () => {
  const app = express();
  app.use("/api/images", imagesRouter);
  app.use("/api/chats", imagesRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(DATA, { recursive: true, force: true });
});

beforeEach(() => {
  quota.resetUploadAccountingForTests();
  logLines = [];
  stopLog = addLogSinkForTests((line) => logLines.push(line));
});

afterEach(() => {
  fault.rename = undefined;
  fault.metadata = undefined;
  fault.writeStream = undefined;
  stopLog();
});

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const settled = () => waitFor(() => quota.activeUploadRequests() === 0 && quota.uploadStoreUsage().reserved === 0 && list(TMP).length === 0);

async function upload(path: string) {
  const form = new FormData();
  form.append("images", new Blob([new Uint8Array(Buffer.from("hello attachment"))], { type: "text/plain" }), "notes.txt");
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: form });
  return { status: res.status, text: await res.text() };
}

function fsError(code: string, syscall: string, src: string, dest: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated, ${syscall} '${src}' -> '${dest}'`), { code, errno: -1, syscall, path: src, dest });
}

describe("upload error hygiene", () => {
  for (const path of ["/api/images/upload", "/api/chats/c1/images"]) {
    it(`${path}: a store failure lists the code, not the path`, async () => {
      fault.rename = (src, dest) => {
        throw fsError("ENOSPC", "rename", src, dest);
      };
      const res = await upload(path);
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(DATA);
      expect(JSON.parse(res.text)).toEqual({ success: true, images: [], errors: ["Could not store notes.txt (ENOSPC)."] });
      expect(list(IMAGES)).toEqual([]);
      expect(logLines.some((l) => l.includes(DATA))).toBe(true);
      await settled();
    });
  }

  for (const path of ["/api/images/upload", "/api/chats/c1/images"]) {
    it(`${path}: a write error on the temporary file is a 500 with the code, not the upload-tmp path`, async () => {
      // As a full disk fails the write: Node's message names the .part file.
      fault.writeStream = () =>
        new Writable({
          write(_chunk, _enc, done) {
            const part = join(TMP, "00000000-0000-4000-8000-000000000000.part");
            done(Object.assign(new Error(`ENOSPC: no space left on device, write '${part}'`), { code: "ENOSPC", errno: -28, syscall: "write", path: part }));
          },
        });
      const res = await upload(path);
      expect(res.status).toBe(500);
      expect(res.text).not.toContain(DATA);
      expect(res.text).not.toContain("upload-tmp");
      expect(JSON.parse(res.text)).toEqual({ error: "Could not receive notes.txt (ENOSPC).", code: "upload_receive_failed" });
      expect(logLines.some((l) => l.includes("Could not receive upload") && l.includes(TMP))).toBe(true);
      expect(list(IMAGES)).toEqual([]);
      await settled();
    });
  }

  it("the client's file name is quoted in the log: a newline in it cannot start a forged line", async () => {
    fault.rename = (src, dest) => {
      throw fsError("ENOSPC", "rename", src, dest);
    };
    // RFC 5987 filename*, which busboy decodes, so the name carries a real newline.
    const boundary = "XBOUNDARY";
    const body =
      `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename*=UTF-8''a%0A%5B2026-01-01%5D%20%5Berror%5D%20forged.txt\r\n` +
      `Content-Type: text/plain\r\n\r\nhello\r\n--${boundary}--\r\n`;
    const res = await fetch(`http://127.0.0.1:${port}/api/images/upload`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(res.status).toBe(200);
    const line = logLines.find((l) => l.includes("Could not store upload"));
    expect(line).toBeDefined();
    // One line (its own line ending only), with the name JSON-escaped in it.
    expect(line!.trimEnd()).not.toMatch(/[\r\n]/);
    expect(line).toContain(String.raw`"a\n[2026-01-01] [error] forged.txt"`);
    await settled();
  });

  it("a failure after storing is a 500 with the code as details, not the message", async () => {
    fault.metadata = () => {
      throw fsError("EACCES", "open", join(DATA, "chats", "c1.json"), "");
    };
    const res = await upload("/api/chats/c1/images");
    expect(res.status).toBe(500);
    expect(res.text).not.toContain(DATA);
    expect(JSON.parse(res.text)).toEqual({ error: "Failed to upload images", details: "EACCES" });
    expect(logLines.some((l) => l.includes("Image upload error") && l.includes(DATA))).toBe(true);
    await settled();
  });

  it("a failure with no errno code is details: internal_error", async () => {
    fault.metadata = () => {
      throw new SyntaxError(`Unexpected token in ${DATA}/chats/c1.json`);
    };
    const res = await upload("/api/chats/c1/images");
    expect(res.status).toBe(500);
    expect(JSON.parse(res.text)).toEqual({ error: "Failed to upload images", details: "internal_error" });
    await settled();
  });
});
