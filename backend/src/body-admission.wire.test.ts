/**
 * Bodies are read only after admission, over the wire, against a real server
 * mounted in `index.ts` order (the order itself is pinned by
 * `index.hardening-guard.test.ts`).
 *
 * The oversized cases declare a 50 MB Content-Length and then send only a
 * trickle. A server that parsed before refusing would wait for the other 49 MB,
 * which never come, and the test would time out. A response that arrives while
 * almost nothing has been sent, on a connection the server then closes, is the
 * proof that nothing was buffered.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { parseCookies } from "./utils/cookies.js";
import rateLimit from "express-rate-limit";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-body-admission-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

vi.mock("./services/agent-settings.js", () => ({
  getAgentSettings: () => ({}),
  readAgentSettings: () => ({ settings: {}, state: "ok" }),
}));

const { applyHttpHardening } = await import("./utils/security-headers.js");
const { loginHandler, logoutHandler, checkAuthHandler, requireAllowedIp, requireAuth } = await import("./auth.js");
const {
  apiBody,
  applyServerTimeouts,
  closeUnreadBodies,
  loginJsonBody,
  refuseUnmatched,
  DEFAULT_JSON_LIMIT,
  SERVER_HEADERS_TIMEOUT_MS,
  SERVER_REQUEST_TIMEOUT_MS,
} = await import("./utils/body-admission.js");
const { CLIENT_KEY_LIMITER_VALIDATE, getClientKey } = await import("./utils/client-ip.js");
const { imagesRouter } = await import("./routes/images.js");
const { storageRouter } = await import("./routes/storage.js");
const { serveSpa } = await import("./utils/spa.js");
const { generateSalt, hashPassword } = await import("./utils/password.js");

const PASSWORD = "correct horse battery staple";
const MB = 1024 * 1024;
/** Deadlines in the app under test are this fraction of the real ones (60 s → 300 ms). */
const DEADLINE_SCALE = 0.005;

let port: number;
let server: http.Server;
let session: string;
/** Body sizes the stand-in handlers saw, by route. */
const seen = new Map<string, number>();

function record(name: string) {
  return (req: Request, res: Response) => {
    const size = JSON.stringify(req.body ?? {}).length;
    seen.set(name, size);
    res.json({ ok: true, size });
  };
}

function buildApp(): Express {
  const app = express();
  applyHttpHardening(app);
  app.use(parseCookies);
  app.use(closeUnreadBodies);
  app.use("/api", requireAllowedIp);
  const publicLimiter = rateLimit({ windowMs: 60_000, max: 20, keyGenerator: getClientKey, validate: CLIENT_KEY_LIMITER_VALIDATE });
  app.use("/api/auth/login", publicLimiter);
  app.post("/api/auth/login", loginJsonBody({ deadlineMs: 300 }), loginHandler);
  app.post("/api/auth/logout", logoutHandler);
  app.get("/api/auth/check", checkAuthHandler);
  app.use("/api", requireAuth);
  app.use("/api", apiBody({ deadlineScale: DEADLINE_SCALE }));
  // Stand-ins: the limit is chosen by path, so these exercise the real table.
  app.post("/api/keywords", record("keywords"));
  app.post("/api/chats/:id/messages", record("message"));
  app.use("/api/storage", storageRouter);
  app.post("/api/artifacts", record("artifact"));
  app.use("/api/images", imagesRouter);
  const spa = join(tmpRoot, "spa");
  mkdirSync(spa, { recursive: true });
  writeFileSync(join(spa, "index.html"), "<title>callboard</title>");
  serveSpa(app, spa);
  app.use(refuseUnmatched);
  return app;
}

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: any;
}

function request(method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: { ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let json: unknown;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function requestRaw(method: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Stream `total` bytes of body as fast as the socket takes them, the way a
 * client uploading a file does, and report what came back. A server that
 * closed without letting its answer flush shows up here as a reset.
 */
function streamingPost(path: string, headers: Record<string, string>, total: number): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: "POST", path, agent: false, headers: { ...headers, "content-length": String(total) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            parsed = undefined;
          }
          resolve({ status: res.statusCode ?? 0, json: parsed });
        });
      },
    );
    req.on("error", reject);
    const chunk = Buffer.alloc(256 * 1024, 0x20);
    let sent = 0;
    const pump = () => {
      while (sent < total) {
        sent += chunk.length;
        if (!req.write(chunk)) return void req.once("drain", pump);
      }
      req.end();
    };
    pump();
  });
}

interface TrickleResult {
  status: number;
  /** Body bytes written before the status line came back. */
  sentBeforeResponse: number;
  /** The server closed the connection. */
  closed: boolean;
  raw: string;
}

/**
 * Declare `declared` bytes of body, then send `chunk` bytes every `everyMs`
 * until `stopAfter` bytes, the response, or the connection closing.
 */
function trickle(
  path: string,
  headers: Record<string, string>,
  opts: { declared: number; chunk: number; everyMs: number; stopAfter: number },
): Promise<TrickleResult> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let sent = 0;
    let sentBeforeResponse = -1;
    let raw = "";
    let timer: NodeJS.Timeout | undefined;
    const head = [
      `POST ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `Content-Length: ${opts.declared}`,
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      "",
      "",
    ].join("\r\n");
    const pump = () => {
      if (socket.destroyed || sentBeforeResponse >= 0 || sent >= opts.stopAfter) return;
      const n = Math.min(opts.chunk, opts.stopAfter - sent);
      socket.write(Buffer.alloc(n, 0x20));
      sent += n;
      timer = setTimeout(pump, opts.everyMs);
    };
    socket.on("connect", () => {
      socket.write(head);
      pump();
    });
    socket.on("data", (d) => {
      if (sentBeforeResponse < 0) sentBeforeResponse = sent;
      raw += d.toString("latin1");
    });
    // Writes after the server closes may fail; that is expected.
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0);
      if (!status) return reject(new Error(`no response (sent ${sent} bytes)`));
      resolve({ status, sentBeforeResponse, closed: true, raw });
    });
  });
}

const cookie = () => ({ cookie: `callboard_session=${session}` });
const own = () => ({ origin: `http://127.0.0.1:${port}` });
const json = { "content-type": "application/json" };
/** A JSON body of about `bytes` bytes. */
const jsonOf = (bytes: number) => JSON.stringify({ name: "k", body: "x".repeat(bytes) });

beforeAll(async () => {
  const salt = generateSalt();
  process.env.AUTH_PASSWORD_SALT = salt;
  process.env.AUTH_PASSWORD_HASH = await hashPassword(PASSWORD, salt);
  server = buildApp().listen(0, "127.0.0.1");
  applyServerTimeouts(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
  const login = await request("POST", "/api/auth/login", { ...json, "x-forwarded-for": "198.51.100.7" }, JSON.stringify({ password: PASSWORD }));
  expect(login.status).toBe(200);
  session = /callboard_session=([0-9a-f]{64})/.exec(String(login.headers["set-cookie"]))?.[1] ?? "";
  expect(session).toMatch(/^[0-9a-f]{64}$/);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

const FIFTY_MB = { declared: 50 * MB, chunk: 64 * 1024, everyMs: 20, stopAfter: 2 * MB };

describe("an unadmitted 50 MB body is refused without being read", () => {
  it("unauthenticated, to an authenticated route: 401 before the body, and the connection closes", async () => {
    const res = await trickle("/api/keywords", { ...json, ...own() }, FIFTY_MB);
    expect(res.status).toBe(401);
    expect(res.sentBeforeResponse).toBeLessThan(MB);
    expect(res.raw).toMatch(/\r\nconnection: close\r\n/i);
    expect(seen.has("keywords")).toBe(false);
  });

  it("unauthenticated, to the storage route (50 MB once authenticated): still 401 first", async () => {
    const res = await trickle("/api/storage/k/items/i", { ...json, ...own() }, FIFTY_MB);
    expect(res.status).toBe(401);
    expect(res.sentBeforeResponse).toBeLessThan(MB);
  });

  it("to login: 413 on the declared length, without reading", async () => {
    const res = await trickle("/api/auth/login", { ...json, "X-Forwarded-For": "198.51.100.20" }, FIFTY_MB);
    expect(res.status).toBe(413);
    expect(res.sentBeforeResponse).toBeLessThan(MB);
  });

  it("to login, chunked with no declared length: refused once it passes the login limit", async () => {
    const socket = net.connect(port, "127.0.0.1");
    const result = await new Promise<{ status: number; sent: number }>((resolve) => {
      let sent = 0;
      let raw = "";
      socket.on("connect", () => {
        socket.write(
          `POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nX-Forwarded-For: 198.51.100.21\r\nTransfer-Encoding: chunked\r\n\r\n`,
        );
        const pump = () => {
          if (socket.destroyed || raw || sent > 2 * MB) return;
          socket.write(`4000\r\n${" ".repeat(0x4000)}\r\n`);
          sent += 0x4000;
          setTimeout(pump, 5);
        };
        pump();
      });
      socket.on("data", (d) => (raw += d.toString()));
      socket.on("error", () => {});
      socket.on("close", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0), sent }));
    });
    expect(result.status).toBe(413);
    expect(result.sent).toBeLessThan(MB);
  });
});

describe("authenticated bodies get their route's limit", () => {
  it("a default route refuses more than 1 MB", async () => {
    const res = await request("POST", "/api/keywords", { ...cookie(), ...own(), ...json }, jsonOf(DEFAULT_JSON_LIMIT + 1));
    expect(res.status).toBe(413);
    expect(res.json).toMatchObject({ code: "body_too_large" });
  });

  it("a default route still takes an ordinary body", async () => {
    const res = await request("POST", "/api/keywords", { ...cookie(), ...own(), ...json }, jsonOf(200 * 1024));
    expect(res.status).toBe(200);
  });

  it("a declared 50 MB body to a default route is refused at once, unread", async () => {
    const res = await trickle("/api/keywords", { ...json, ...cookie(), ...own() }, FIFTY_MB);
    expect(res.status).toBe(413);
    expect(res.sentBeforeResponse).toBeLessThan(MB);
  });

  it("a chat message takes a long (5 MB) prompt", async () => {
    const res = await request(
      "POST",
      "/api/chats/c1/messages",
      { ...cookie(), ...own(), ...json },
      JSON.stringify({ prompt: "p".repeat(5 * MB), imageIds: ["img-1"] }),
    );
    expect(res.status).toBe(200);
    expect(seen.get("message")).toBeGreaterThan(5 * MB);
  });

  it("a chat message over 10 MB is refused", async () => {
    const res = await request("POST", "/api/chats/c1/messages", { ...cookie(), ...own(), ...json }, JSON.stringify({ prompt: "p".repeat(11 * MB) }));
    expect(res.status).toBe(413);
  });

  it("an artifact takes its 5 MB source, JSON-escaped", async () => {
    const res = await request("POST", "/api/artifacts", { ...cookie(), ...own(), ...json }, JSON.stringify({ content: '"<p>"\n'.repeat((5 * MB) / 6) }));
    expect(res.status).toBe(200);
  });

  it("storage saves a 25 MB item sent as base64, through the real route", async () => {
    const created = await request("POST", "/api/storage", { ...cookie(), ...own(), ...json }, JSON.stringify({ key: "admission-probe" }));
    expect(created.status).toBe(201);
    const bytes = Buffer.alloc(25 * MB);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 251;
    const res = await request(
      "PUT",
      "/api/storage/admission-probe/items/blob.bin",
      { ...cookie(), ...own(), ...json },
      JSON.stringify({ content_base64: bytes.toString("base64") }),
    );
    expect(res.status).toBe(200);
    expect(res.json.item).toMatchObject({ size: 25 * MB });
    const back = await requestRaw("GET", "/api/storage/admission-probe/items/blob.bin", cookie());
    expect(back.status).toBe(200);
    expect(back.body.equals(bytes)).toBe(true);
  });

  it("an attachment upload (multipart, 20 MB file) still works", async () => {
    const boundary = "----admission";
    const file = Buffer.alloc(20 * MB, 0x61);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await request("POST", "/api/images/upload", { ...cookie(), ...own(), "content-type": `multipart/form-data; boundary=${boundary}` }, body);
    expect(res.status).toBe(200);
    expect(res.json.images).toHaveLength(1);
  });

  it("the same-origin rule still runs first: a cross-port JSON write is refused", async () => {
    const res = await request("POST", "/api/keywords", { ...cookie(), origin: `http://127.0.0.1:${port + 1}`, ...json }, jsonOf(10));
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ code: "cross_origin" });
  });
});

describe("a trickled body times out", () => {
  it("authenticated: 408 at the route's deadline, and the connection closes", async () => {
    const started = Date.now();
    const res = await trickle("/api/keywords", { ...json, ...cookie(), ...own() }, { declared: 1000, chunk: 1, everyMs: 50, stopAfter: 999 });
    expect(res.status).toBe(408);
    expect(res.raw).toMatch(/\r\nconnection: close\r\n/i);
    // 60 s × DEADLINE_SCALE = 300 ms; well short of what 999 bytes at 1 per 50 ms would take.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("login: 408 at its deadline", async () => {
    const res = await trickle("/api/auth/login", { ...json, "X-Forwarded-For": "198.51.100.22" }, { declared: 100, chunk: 1, everyMs: 50, stopAfter: 99 });
    expect(res.status).toBe(408);
  });

  it("the server bounds headers and whole requests", () => {
    expect(server.headersTimeout).toBe(SERVER_HEADERS_TIMEOUT_MS);
    expect(server.requestTimeout).toBe(SERVER_REQUEST_TIMEOUT_MS);
  });
});

describe("an unmatched request outside /api", () => {
  it("with a declared 50 MB body: 404 at once, unread, and the connection closes", async () => {
    const res = await trickle("/no/such/route", json, FIFTY_MB);
    expect(res.status).toBe(404);
    expect(res.sentBeforeResponse).toBeLessThan(MB);
    expect(res.raw).toMatch(/\r\nconnection: close\r\n/i);
  });

  it("with a chunked body: 404 at once", async () => {
    const socket = net.connect(port, "127.0.0.1");
    const result = await new Promise<{ status: number; sent: number }>((resolve) => {
      let sent = 0;
      let raw = "";
      socket.on("connect", () => {
        socket.write(`PUT /no/such/route HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const pump = () => {
          if (socket.destroyed || raw || sent > 2 * MB) return;
          socket.write(`4000\r\n${" ".repeat(0x4000)}\r\n`);
          sent += 0x4000;
          setTimeout(pump, 5);
        };
        pump();
      });
      socket.on("data", (d) => (raw += d.toString()));
      socket.on("error", () => {});
      socket.on("close", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0), sent }));
    });
    expect(result.status).toBe(404);
    expect(result.sent).toBeLessThan(MB);
  });

  it("a GET still gets the SPA", async () => {
    const res = await requestRaw("GET", "/some/deep/link");
    expect(res.status).toBe(200);
    expect(res.body.toString()).toContain("<title>callboard</title>");
  });
});

/**
 * Send headers declaring `declared` bytes, then keep writing for `forMs` with
 * reading paused, so any response sits unread in this socket's receive buffer.
 * If the server destroys its end while body bytes are still arriving, its
 * kernel answers them with a reset, and a reset makes ours discard that unread
 * response. Then read whatever survived.
 */
function sendWithoutReading(path: string, headers: Record<string, string>, declared: number, forMs: number): Promise<{ status: number; error?: string }> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let raw = "";
    let error: string | undefined;
    socket.pause();
    socket.on("error", (e: NodeJS.ErrnoException) => (error ??= e.code));
    socket.on("data", (d) => (raw += d.toString("latin1")));
    socket.on("close", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0), error }));
    socket.on("connect", () => {
      socket.write(
        [
          `POST ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          `Content-Length: ${declared}`,
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ].join("\r\n"),
      );
      const until = Date.now() + forMs;
      const pump = () => {
        if (socket.destroyed) return;
        if (Date.now() >= until) return void socket.resume();
        socket.write(Buffer.alloc(16 * 1024, 0x20));
        setTimeout(pump, 10);
      };
      pump();
    });
  });
}

describe("refusals reach a client that is still sending", () => {
  it("a 413 on the declared length survives the client sending on for a while", async () => {
    const res = await sendWithoutReading("/api/keywords", { ...json, ...cookie(), ...own() }, 50 * MB, 300);
    expect(res).toMatchObject({ status: 413 });
  });

  it("a 401 survives the same", async () => {
    const res = await sendWithoutReading("/api/keywords", { ...json, ...own() }, 50 * MB, 300);
    expect(res).toMatchObject({ status: 401 });
  });

  it("a 413 is readable while the client streams an oversized body", async () => {
    const res = await streamingPost("/api/keywords", { ...cookie(), ...own(), ...json }, 16 * MB);
    expect(res.status).toBe(413);
    expect(res.json).toMatchObject({ code: "body_too_large" });
  });

  it("a 401 is readable while an unauthenticated client streams a large body", async () => {
    const res = await streamingPost("/api/keywords", { ...own(), ...json }, 16 * MB);
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: "Not authenticated" });
  });
});

describe("login throttle", () => {
  it("still locks an address out after three wrong passwords, and not its neighbour", async () => {
    const from = (ip: string) => ({ ...json, "x-forwarded-for": ip });
    const wrong = JSON.stringify({ password: "nope" });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await request("POST", "/api/auth/login", from("198.51.100.40"), wrong)).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
    expect((await request("POST", "/api/auth/login", from("198.51.100.41"), JSON.stringify({ password: PASSWORD }))).status).toBe(200);
  });

  it("keys IPv6 clients by /64: rotating the interface id buys no attempts, the next /64 is separate", async () => {
    const from = (ip: string) => ({ ...json, "x-forwarded-for": ip });
    const wrong = JSON.stringify({ password: "nope" });
    const statuses = [];
    for (const addr of ["2001:db8:77:1::1", "2001:db8:77:1::2", "2001:db8:77:1:abcd:1234:5678:9abc", "2001:db8:77:1:ffff:ffff:ffff:ffff"]) {
      statuses.push((await request("POST", "/api/auth/login", from(addr), wrong)).status);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
    expect((await request("POST", "/api/auth/login", from("2001:db8:77:2::1"), JSON.stringify({ password: PASSWORD }))).status).toBe(200);
  });

  it("keeps tailnet (ULA) peers apart: one node's lockout does not reach another in the same /64", async () => {
    const from = (ip: string) => ({ ...json, "x-forwarded-for": ip });
    const wrong = JSON.stringify({ password: "nope" });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await request("POST", "/api/auth/login", from("fd7a:115c:a1e0::10"), wrong)).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
    expect((await request("POST", "/api/auth/login", from("fd7a:115c:a1e0::11"), JSON.stringify({ password: PASSWORD }))).status).toBe(200);
  });
});

describe("logout and auth-check need no parser", () => {
  it("logout with a JSON body still answers", async () => {
    const res = await request("POST", "/api/auth/logout", { ...own(), ...json }, "{}");
    expect(res.status).toBe(200);
  });
});
