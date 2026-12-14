/**
 * `/api/instance-name` over the wire against a real listening server with a
 * real login session, a real `cbk_` API key and a real `.env` in a temporary
 * CALLBOARD_DATA_DIR.
 *
 * The name lives in the `.env` the daemon reads at startup, so changing it is
 * operator-only: a logged-in session making a same-origin request. API keys
 * may read it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { parseCookies } from "../utils/cookies.js";
import dotenv from "dotenv";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-instance-name-wire-"));
const savedDataDir = process.env.CALLBOARD_DATA_DIR;
process.env.CALLBOARD_DATA_DIR = tmpRoot;
const ENV = join(tmpRoot, ".env");
const savedInstanceName = process.env.INSTANCE_NAME;

const { loginHandler, requireAuth } = await import("../auth.js");
const { instanceNameRouter } = await import("./instance-name.js");
const { createApiKey } = await import("../services/api-keys.js");
const { generateSalt, hashPassword } = await import("../utils/password.js");

const PASSWORD = "correct horse battery staple";
const SEED = "AUTH_PASSWORD_HASH=seedhash\nAUTH_PASSWORD_SALT=seedsalt\nINSTANCE_NAME=seed-name\n";

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: any;
}

let port: number;
let server: http.Server;
let session: string;
let bearer: string;

function request(method: string, path: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Res> {
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const headers = {
      ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
      ...opts.headers,
    };
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const sameOrigin = () => ({ origin: `http://127.0.0.1:${port}` });
const asSession = (extra: Record<string, string> = {}) => ({ cookie: `callboard_session=${session}`, ...sameOrigin(), ...extra });
const asBearer = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${bearer}`, ...sameOrigin(), ...extra });
const read = () => readFileSync(ENV, "utf-8");

beforeAll(async () => {
  const salt = generateSalt();
  process.env.AUTH_PASSWORD_SALT = salt;
  process.env.AUTH_PASSWORD_HASH = await hashPassword(PASSWORD, salt);

  const app = express();
  app.use(parseCookies);
  app.use(express.json());
  app.post("/api/auth/login", loginHandler);
  app.use("/api", requireAuth);
  app.use("/api/instance-name", instanceNameRouter);

  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;

  const res = await request("POST", "/api/auth/login", { body: { password: PASSWORD } });
  expect(res.status).toBe(200);
  session = /callboard_session=([^;]+)/.exec((res.headers["set-cookie"] ?? []).join(";"))?.[1] ?? "";
  expect(session).not.toBe("");
  bearer = createApiKey("wire-test", "", null).token;
});

beforeEach(() => {
  writeFileSync(ENV, SEED, { mode: 0o600 });
  process.env.INSTANCE_NAME = "seed-name";
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
  if (savedDataDir === undefined) delete process.env.CALLBOARD_DATA_DIR;
  else process.env.CALLBOARD_DATA_DIR = savedDataDir;
  if (savedInstanceName === undefined) delete process.env.INSTANCE_NAME;
  else process.env.INSTANCE_NAME = savedInstanceName;
});

describe("a bearer API key", () => {
  it("can read the name", async () => {
    const res = await request("GET", "/api/instance-name", { headers: asBearer() });
    expect(res.status).toBe(200);
    expect(res.json.name).toBe("seed-name");
  });

  it.each([
    ["PUT", "/api/instance-name", { name: "renamed" }],
    ["PUT", "/api/instance-name", { name: "display\nAUTH_PASSWORD_HASH=injected" }],
    ["POST", "/api/instance-name/randomize", undefined],
  ])("is refused %s %s %j with 403 and the file is untouched", async (method, path, body) => {
    const res = await request(method, path, { headers: asBearer(), body });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/logged-in session/);
    expect(read()).toBe(SEED);
    expect(process.env.INSTANCE_NAME).toBe("seed-name");
  });
});

describe("a logged-in session", () => {
  it("can rename (positive control)", async () => {
    const res = await request("PUT", "/api/instance-name", { headers: asSession(), body: { name: "  renamed box  " } });
    expect(res.status).toBe(200);
    expect(res.json.name).toBe("renamed box");
    expect(dotenv.parse(read())).toEqual({ AUTH_PASSWORD_HASH: "seedhash", AUTH_PASSWORD_SALT: "seedsalt", INSTANCE_NAME: "renamed box" });
    expect((await request("GET", "/api/instance-name", { headers: asSession() })).json.name).toBe("renamed box");
  });

  it("can randomize", async () => {
    const res = await request("POST", "/api/instance-name/randomize", { headers: asSession() });
    expect(res.status).toBe(200);
    expect(dotenv.parse(read()).INSTANCE_NAME).toBe(res.json.name);
  });

  it("round-trips spaces and unicode", async () => {
    const name = "Café 東京 — 👩‍💻 box";
    const res = await request("PUT", "/api/instance-name", { headers: asSession(), body: { name } });
    expect(res.status).toBe(200);
    expect(dotenv.parse(read()).INSTANCE_NAME).toBe(name);
  });

  it.each([
    ["LF", "display\nAUTH_PASSWORD_HASH=injected\nAUTH_PASSWORD_SALT=injected"],
    ["CR", "display\rAUTH_PASSWORD_HASH=injected"],
    ["NUL", "display\u0000AUTH_PASSWORD_HASH=injected"],
    ["embedded tab", "a\tb"],
    ["too long", "x".repeat(65)],
  ])("is refused a %s name with 400 and the file is untouched", async (_label, name) => {
    const res = await request("PUT", "/api/instance-name", { headers: asSession(), body: { name } });
    expect(res.status).toBe(400);
    expect(read()).toBe(SEED);
  });

  it.each([`display' AUTH_PASSWORD_HASH=injected`, `display" AUTH_PASSWORD_HASH=injected`, "display` AUTH_PASSWORD_HASH=injected"])(
    "stores a quote-bearing name %j as one escaped value",
    async (name) => {
      const res = await request("PUT", "/api/instance-name", { headers: asSession(), body: { name } });
      expect(res.status).toBe(200);
      const parsed = dotenv.parse(read());
      expect(parsed.INSTANCE_NAME).toBe(name);
      expect(parsed.AUTH_PASSWORD_HASH).toBe("seedhash");
    },
  );

  it.each([
    ["no Origin", {}],
    ["a cross-origin Origin", { origin: "http://127.0.0.1:1" }],
    ["Sec-Fetch-Site cross-site", { "sec-fetch-site": "cross-site" }],
  ])("is refused with %s", async (_label, extra) => {
    const headers: Record<string, string> = { cookie: `callboard_session=${session}`, ...sameOrigin(), ...extra };
    if (_label === "no Origin") delete headers.origin;
    const res = await request("PUT", "/api/instance-name", { headers, body: { name: "renamed" } });
    expect(res.status).toBe(403);
    expect(read()).toBe(SEED);
  });
});
