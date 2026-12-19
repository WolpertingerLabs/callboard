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
import type { AddressInfo } from "node:net";

const DATA = mkdtempSync(join(tmpdir(), "callboard-upload-errors-"));
process.env.CALLBOARD_DATA_DIR = DATA;

const fault = vi.hoisted(() => ({
  rename: undefined as ((src: string, dest: string) => void) | undefined,
  metadata: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (src: string, dest: string) => (fault.rename ?? actual.renameSync)(src, dest);
  return { ...actual, renameSync, default: { ...actual, renameSync } };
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
