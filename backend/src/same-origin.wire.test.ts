/**
 * Cookie-session writes must come from this server's own origin, over the
 * wire, against a real listening server mounted in `index.ts` order.
 *
 * The session cookie is `SameSite=Strict`, but a site ignores the port and the
 * subdomain: a page on another port of this host is same-site, so its browser
 * attaches the cookie to a form it submits here. These requests are the shapes
 * such a form produces (no body, `text/plain`, `multipart/form-data`, none of
 * which preflight), and every one must be refused before its handler runs —
 * the absence of CORS only stops the page reading the answer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type Express } from "express";
import { parseCookies } from "./utils/cookies.js";
import { apiBody, closeUnreadBodies, loginJsonBody } from "./utils/body-admission.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "callboard-same-origin-"));
process.env.CALLBOARD_DATA_DIR = tmpRoot;

vi.mock("./services/agent-settings.js", () => ({
  getAgentSettings: () => ({}),
  readAgentSettings: () => ({ settings: {}, state: "ok" }),
}));

const { applyHttpHardening } = await import("./utils/security-headers.js");
const { loginHandler, logoutHandler, checkAuthHandler, requireAllowedIp, requireAuth, requireSessionAuth } = await import("./auth.js");
const { keywordsRouter } = await import("./routes/keywords.js");
const { imagesRouter } = await import("./routes/images.js");
const { createApiKey } = await import("./services/api-keys.js");
const { generateSalt, hashPassword } = await import("./utils/password.js");

const PASSWORD = "correct horse battery staple";

interface Res {
  status: number;
  setCookie: string[];
  json: any;
}

let port: number;
let server: http.Server;
let session: string;
let bearer: string;
/** Handler runs, by route: a refusal must leave these untouched. */
const hits = new Map<string, number>();
const hit = (name: string) => (_req: express.Request, res: express.Response) => {
  hits.set(name, (hits.get(name) ?? 0) + 1);
  res.json({ ok: true, ran: name });
};

function buildApp(): Express {
  const app = express();
  applyHttpHardening(app);
  app.use(parseCookies);
  app.use(closeUnreadBodies);
  app.use("/api", requireAllowedIp);
  app.post("/api/auth/login", loginJsonBody(), loginHandler);
  app.post("/api/auth/logout", logoutHandler);
  app.get("/api/auth/check", checkAuthHandler);
  app.use("/api", requireAuth);
  app.use("/api", apiBody());
  // As index.ts mounts restart: session-only, no body.
  app.post("/api/restart", requireSessionAuth, hit("restart"));
  // Stand-ins for body-less run controls (cancel/pause/resume/retry) and an install.
  app.post("/api/jobs/runs/:runId/cancel", hit("cancel"));
  app.post("/api/engines/:id/install", requireSessionAuth, hit("install"));
  app.get("/api/read", hit("read"));
  app.use("/api/keywords", keywordsRouter);
  app.use("/api/images", imagesRouter);
  return app;
}

function request(method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: { ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}), ...headers } },
      (res) => {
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
          resolve({ status: res.statusCode ?? 0, setCookie: res.headers["set-cookie"] ?? [], json });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const own = () => `http://127.0.0.1:${port}`;
const crossPort = () => `http://127.0.0.1:${port + 1}`;
const cookie = () => ({ cookie: `callboard_session=${session}` });

/** What a browser on another port sends when its page auto-submits a form here. */
const fromCrossPortForm = () => ({ ...cookie(), origin: crossPort(), "sec-fetch-site": "same-site", "content-type": "text/plain" });

beforeAll(async () => {
  const salt = generateSalt();
  process.env.AUTH_PASSWORD_SALT = salt;
  process.env.AUTH_PASSWORD_HASH = await hashPassword(PASSWORD, salt);
  server = buildApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
  const login = await request(
    "POST",
    "/api/auth/login",
    { "content-type": "application/json", "x-forwarded-for": "198.51.100.7" },
    JSON.stringify({ password: PASSWORD }),
  );
  expect(login.status).toBe(200);
  // No Origin here: login carries no ambient credential, and scripts log in without one.
  session = /callboard_session=([0-9a-f]{64})/.exec(login.setCookie.join("; "))?.[1] ?? "";
  expect(session).toMatch(/^[0-9a-f]{64}$/);
  bearer = createApiKey("same-origin probe", "", null).token;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("a form on another port of this host", () => {
  it.each([
    ["restart", "POST", "/api/restart"],
    ["a job-run control", "POST", "/api/jobs/runs/run-1/cancel"],
    ["an engine install", "POST", "/api/engines/claude-code/install"],
  ])("cannot trigger %s", async (_label, method, path) => {
    const before = new Map(hits);
    const res = await request(method, path, fromCrossPortForm(), "ignored=1");
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ code: "cross_origin" });
    expect(hits).toEqual(before);
  });

  it("is refused on Origin alone, from a browser that sends no Fetch Metadata", async () => {
    const before = new Map(hits);
    const res = await request("POST", "/api/restart", { ...cookie(), origin: crossPort() });
    expect(res.status).toBe(403);
    expect(hits).toEqual(before);
  });

  it("cannot upload a multipart body", async () => {
    const boundary = "----probe";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNG\r\n--${boundary}--\r\n`;
    const res = await request(
      "POST",
      "/api/images/upload",
      { ...cookie(), origin: crossPort(), "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
    );
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ code: "cross_origin" });
  });

  it.each(["PUT", "DELETE"])("cannot %s", async (method) => {
    const res = await request(method, "/api/keywords/anything", { ...cookie(), origin: crossPort() });
    expect(res.status).toBe(403);
  });

  it("cannot sign the user out", async () => {
    const res = await request("POST", "/api/auth/logout", fromCrossPortForm());
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ code: "cross_origin" });
    expect((await request("GET", "/api/auth/check", cookie())).json).toEqual({ authenticated: true });
  });

  it("still gets an authenticated GET answered (it can't read it: no CORS)", async () => {
    const res = await request("GET", "/api/read", { ...cookie(), origin: crossPort(), "sec-fetch-site": "same-site" });
    expect(res.status).toBe(200);
  });
});

describe("cookie-session writes that are refused regardless of origin", () => {
  it.each([
    ["no Origin and no Referer", {}],
    ["an opaque origin", { origin: "null" }],
    ["Sec-Fetch-Site: cross-site with a matching Origin", { origin: "OWN", "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site with a matching Origin", { origin: "OWN", "sec-fetch-site": "same-site" }],
  ])("%s", async (_label, extra: Record<string, string>) => {
    const headers = Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, v === "OWN" ? own() : v]));
    const before = new Map(hits);
    const res = await request("POST", "/api/restart", { ...cookie(), ...headers });
    expect(res.status).toBe(403);
    expect(hits).toEqual(before);
  });
});

describe("what still works", () => {
  it("this server's own page", async () => {
    const res = await request("POST", "/api/restart", { ...cookie(), origin: own(), "sec-fetch-site": "same-origin" });
    expect(res.json).toEqual({ ok: true, ran: "restart" });
  });

  it("a same-origin Referer when the browser sent no Origin", async () => {
    const res = await request("POST", "/api/jobs/runs/run-1/cancel", { ...cookie(), referer: `${own()}/jobs/run-1` });
    expect(res.json).toEqual({ ok: true, ran: "cancel" });
  });

  it("a bearer API key with no Origin at all: it is not an ambient credential", async () => {
    const res = await request("POST", "/api/jobs/runs/run-1/cancel", { authorization: `Bearer ${bearer}` });
    expect(res.json).toEqual({ ok: true, ran: "cancel" });
  });

  it("a bearer key does not lend its exemption to a cookie riding alongside a bad one", async () => {
    const res = await request("POST", "/api/jobs/runs/run-1/cancel", { ...cookie(), authorization: "Bearer cbk_" + "0".repeat(40), origin: crossPort() });
    expect(res.status).toBe(401);
  });

  it("logout from this server's own page", async () => {
    const res = await request("POST", "/api/auth/logout", { ...cookie(), origin: own() });
    expect(res.json).toEqual({ ok: true });
    expect((await request("GET", "/api/auth/check", cookie())).json).toEqual({ authenticated: false });
  });
});
