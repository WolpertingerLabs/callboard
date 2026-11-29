/**
 * `/api/files/serve?url=…&as=image`: the proxy a Markdown image loads through
 * once the user clicks "Load image". Over a real socket, against an upstream
 * fixture on 127.0.0.2 (::1 where that can't be bound) admitted through the
 * router's `isAllowedAddress` seam, as in files.range.http.test.ts.
 *
 * What is pinned: raster types only (SVG refused, by extension and by upstream
 * type), the served type is ours and never upstream's string, the smaller
 * image cap applies, no Range is forwarded, and the SSRF guard still covers
 * every redirect hop.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenRaw, type RawResponse, type RawServer } from "./__fixtures__/raw-http.js";

process.env.CALLBOARD_DATA_DIR = mkdtempSync(join(tmpdir(), "callboard-files-image-http-"));

const { createFilesRouter, MAX_PROXY_IMAGE_BYTES, MAX_PROXY_BYTES } = await import("./files.js");
const { isPublicAddress } = await import("../utils/public-url-fetch.js");

const SANDBOX_CSP = "default-src 'none'; sandbox";
const IMAGE_CAP = 1024;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 7)]);

async function pickUpstreamIp(): Promise<string> {
  const server = http.createServer();
  const bindable = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, "127.0.0.2", () => resolve(true));
  });
  if (bindable) await new Promise<void>((resolve) => server.close(() => resolve()));
  return bindable ? "127.0.0.2" : "::1";
}
const UPSTREAM_IP = await pickUpstreamIp();

const typed =
  (type: string, body: Buffer = PNG) =>
  (_req: http.IncomingMessage, res: http.ServerResponse) =>
    res.writeHead(200, { "Content-Type": type, "Content-Length": body.length }).end(body);

const routes: Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void> = {
  "/attachments/abc": typed("image/png"),
  "/badge": typed("image/jpg; charset=binary"),
  "/icon": typed("image/x-icon"),
  "/page": typed("text/html"),
  "/vector": typed("image/svg+xml"),
  "/untyped": (_req, res) => res.writeHead(200, { "Content-Length": PNG.length }).end(PNG),
  "/pic.svg": typed("image/svg+xml"),
  "/photo.png": typed("text/html"), // the extension decides, as for any media
  "/clip.mp4": typed("image/webp"), // a non-image extension leaves it to upstream
  "/declared-big": typed("image/png", Buffer.alloc(IMAGE_CAP + 1)),
  "/streamed-big": (_req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.alloc(IMAGE_CAP * 4));
  },
  "/hop": (_req, res) => res.writeHead(302, { Location: "/attachments/abc" }).end(),
  "/hop-private": (_req, res) => res.writeHead(302, { Location: "http://10.1.2.3/x" }).end(),
};

let upstream: http.Server;
let origin: string;
let app: RawServer;
const hits: Array<{ path: string; range: string | undefined }> = [];

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    hits.push({ path: pathname, range: req.headers.range });
    const handler = routes[pathname];
    if (handler) handler(req, res);
    else res.writeHead(404).end();
  });
  upstream.listen(0, UPSTREAM_IP);
  await new Promise<void>((resolve) => upstream.once("listening", resolve));
  const { port } = upstream.address() as AddressInfo;
  origin = `http://${UPSTREAM_IP.includes(":") ? `[${UPSTREAM_IP}]` : UPSTREAM_IP}:${port}`;

  const fixture = express();
  fixture.use(
    "/api/files",
    createFilesRouter({
      isAllowedAddress: (address) => address === UPSTREAM_IP || isPublicAddress(address),
      maxProxyImageBytes: IMAGE_CAP,
    }),
  );
  app = await listenRaw(fixture);
});

afterAll(async () => {
  await Promise.all([app.close(), new Promise<void>((resolve) => upstream.close(() => resolve()))]);
});

const image = (path: string, headers: Record<string, string> = {}) =>
  app.request("GET", `/api/files/serve?url=${encodeURIComponent(`${origin}${path}`)}&as=image`, undefined, headers);

function expectImage(res: RawResponse, mime: string) {
  expect(res.status).toBe(200);
  expect(res.headers["content-type"]).toBe(mime);
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.headers["content-security-policy"]).toBe(SANDBOX_CSP);
  expect(res.headers["content-disposition"]).toBe("inline");
}

function expectRefused(res: RawResponse, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/json/);
  expect(res.headers["content-security-policy"]).toBe(SANDBOX_CSP);
}

describe("as=image: types", () => {
  it("serves an extensionless URL by its upstream raster type", async () => {
    const res = await image("/attachments/abc");
    expectImage(res, "image/png");
    expect(res.body.equals(PNG)).toBe(true);
  });

  it("serves our canonical name for an aliased upstream type, never upstream's string", async () => {
    expectImage(await image("/badge"), "image/jpeg");
    expectImage(await image("/icon"), "image/vnd.microsoft.icon");
  });

  it.each(["/page", "/vector", "/untyped"])("refuses %s, which is not a raster image", async (path) => {
    expectRefused(await image(path), 415);
  });

  it("refuses an .svg URL without fetching it", async () => {
    const before = hits.length;
    expectRefused(await image("/pic.svg"), 415);
    expect(hits.length).toBe(before);
  });

  it("lets a raster extension decide, and a non-image extension defer to upstream", async () => {
    expectImage(await image("/photo.png"), "image/png");
    expectImage(await image("/clip.mp4"), "image/webp");
  });
});

describe("as=image: limits", () => {
  it("is capped tighter than media", () => {
    expect(MAX_PROXY_IMAGE_BYTES).toBeLessThan(MAX_PROXY_BYTES);
  });

  it("refuses a declared body over the image cap", async () => {
    expectRefused(await image("/declared-big"), 413);
  });

  it("cuts off an undeclared body at the image cap", async () => {
    const res = await image("/streamed-big").catch((err: Error) => err);
    // Either the socket is dropped mid-body, or what arrived is no more than the cap.
    if (!(res instanceof Error)) expect(res.body.length).toBeLessThanOrEqual(IMAGE_CAP);
  });

  it("does not forward the client's Range", async () => {
    await image("/attachments/abc", { Range: "bytes=0-9" });
    expect(hits[hits.length - 1]).toEqual({ path: "/attachments/abc", range: undefined });
  });
});

describe("as=image: the SSRF guard still applies", () => {
  it("follows a redirect to an allowed destination", async () => {
    expectImage(await image("/hop"), "image/png");
  });

  it("refuses a redirect to a private address", async () => {
    const res = await image("/hop-private");
    expectRefused(res, 403);
    expect(JSON.parse(res.body.toString())).toEqual({ error: "Destination not allowed" });
  });

  it("refuses a private address outright", async () => {
    const res = await app.request("GET", `/api/files/serve?url=${encodeURIComponent("http://10.1.2.3/a.png")}&as=image`);
    expectRefused(res, 403);
  });
});

describe("as= parameter", () => {
  it("accepts only image", async () => {
    expectRefused(await app.request("GET", `/api/files/serve?url=${encodeURIComponent(`${origin}/attachments/abc`)}&as=video`), 400);
  });

  it("applies only to url", async () => {
    expectRefused(await app.request("GET", `/api/files/serve?path=${encodeURIComponent("/tmp/a.png")}&as=image`), 400);
  });
});
