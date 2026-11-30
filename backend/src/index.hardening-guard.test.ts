/**
 * Source guards for what `http-hardening.wire.test.ts` cannot see. That suite
 * assembles its own app from `applyHttpHardening` and the real routers, so it
 * would stay green if `index.ts` re-added `cors()` or mounted something ahead
 * of the hardening middleware. These two checks pin the daemon's own wiring:
 *
 * - nothing under backend/src imports the `cors` package (a reflective
 *   `cors({ origin: true, credentials: true })` let any other port on this host
 *   read every authenticated response — see utils/security-headers.ts);
 * - `applyHttpHardening(app)` is the first thing done to the app in index.ts,
 *   so every response, including the auth routes' and early refusals, gets the
 *   headers.
 *
 * Comments are stripped first, so prose about CORS doesn't count.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));

/** Drop block and line comments. `://` (URLs in strings) is not a comment. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

describe("no CORS", () => {
  it("nothing under backend/src imports the cors package", () => {
    const importsCors = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']cors["']/m;
    const offenders = sourceFiles(SRC)
      .filter((file) => importsCors.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});

describe("index.ts", () => {
  const index = stripComments(readFileSync(join(SRC, "index.ts"), "utf8"));

  it("applies the hardening before anything else is mounted on the app", () => {
    const created = index.indexOf("const app = express()");
    const hardened = index.indexOf("applyHttpHardening(app)");
    expect(created).toBeGreaterThan(-1);
    expect(hardened).toBeGreaterThan(created);
    // Anything that registers middleware or a route, or changes app settings.
    const between = index.slice(created + "const app = express()".length, hardened);
    expect(between).not.toMatch(/\bapp\s*\.\s*(use|get|post|put|patch|delete|all|options|head|route|set|enable|disable|engine|param)\s*\(/);
  });
});

/**
 * The same-origin check on cookie-session writes lives inside `requireAuth`
 * (see utils/same-origin.ts), so it covers exactly what is mounted under
 * `/api` after it. These pin the wiring that keeps that true:
 *
 * - ahead of `requireAuth`, nothing is mounted but the known middleware and
 *   the two auth routes that may write (login carries no ambient credential;
 *   logout checks for itself): no `app.use` of a router, no `app.route`;
 * - no write route, router mount or `app.route` outside `/api`, which
 *   `requireAuth` never sees;
 * - the app is handed only to the two helpers that are known to add nothing
 *   that writes, and they are checked too;
 * - no body parser for the form encodings a cross-origin page can send without
 *   a preflight. The check refuses those requests regardless, but nothing
 *   needs to parse them, and an endpoint that did would give such a form a
 *   body to act on.
 */
describe("same-origin writes", () => {
  const index = stripComments(readFileSync(join(SRC, "index.ts"), "utf8"));
  const gate = index.indexOf('app.use("/api", requireAuth)');
  /** Every `app.<method>(` call: its method and its argument text up to the first top-level comma or close. */
  const calls = (source: string) =>
    [...source.matchAll(/\bapp\s*\.\s*(use|route|get|post|put|patch|delete|all)\s*\(\s*([^,)]*)/g)].map((m) => ({ method: m[1], first: m[2].trim() }));
  const pathOf = (first: string) => /^["'`]([^"'`]+)["'`]$/.exec(first)?.[1];

  it("finds the gate", () => {
    expect(gate).toBeGreaterThan(-1);
  });

  it("mounts nothing ahead of requireAuth but known middleware, login and logout", () => {
    const before = calls(index.slice(0, gate)).map(({ method, first }) => `${method} ${first}`);
    expect(before).toEqual([
      "use cookieParser(",
      "use closeUnreadBodies",
      'use "/api"',
      'use "/api/auth/login"',
      'use "/api/auth/logout"',
      'use "/api/auth/check"',
      'post "/api/auth/login"',
      'post "/api/auth/logout"',
      'get "/api/auth/check"',
    ]);
    // ...and those `use` mounts are the allowlist and the limiters, not routers.
    expect(index.slice(0, gate)).toMatch(/app\.use\("\/api", requireAllowedIp\);/);
    for (const p of ["login", "logout", "check"]) expect(index.slice(0, gate)).toContain(`app.use("/api/auth/${p}", publicLimiter);`);
  });

  it("registers no write route, router mount or app.route outside /api", () => {
    // `refuseUnmatched` is the final 404 (utils/body-admission.ts): it only refuses.
    const after = calls(index.slice(gate)).filter(({ method, first }) => method !== "get" && !(method === "use" && first === "refuseUnmatched"));
    const offenders = after
      .filter(({ method, first }) => method === "route" || !pathOf(first)?.startsWith("/api"))
      .map(({ method, first }) => `${method} ${first}`);
    expect(offenders).toEqual([]);
  });

  it("hands the app only to applyHttpHardening and serveSpa, which add nothing that writes", () => {
    const helpers = [...index.matchAll(/\b(\w+)\s*\(\s*app\s*[,)]/g)].map((m) => m[1]);
    expect(helpers.sort()).toEqual(["applyHttpHardening", "serveSpa"]);
    for (const file of ["utils/spa.ts", "utils/security-headers.ts"]) {
      const source = stripComments(readFileSync(join(SRC, file), "utf8"));
      expect(source, file).not.toMatch(/\bapp\s*\.\s*(post|put|patch|delete|all|route)\s*\(/);
      expect(
        calls(source)
          .filter(({ method }) => method === "use")
          .map(({ first }) => first),
        file,
      ).toEqual(file === "utils/spa.ts" ? ["express.static(dir"] : ["securityHeaders"]);
    }
  });

  it("nothing under backend/src parses urlencoded or text/plain bodies", () => {
    const parser = /\b(?:express|bodyParser)\s*\.\s*(?:urlencoded|text)\s*\(/;
    const offenders = sourceFiles(SRC)
      .filter((file) => !/\.test\.ts$/.test(file))
      .filter((file) => parser.test(stripComments(readFileSync(file, "utf8"))))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});

/**
 * No body is read before admission (see utils/body-admission.ts). The wire
 * behaviour is in `body-admission.wire.test.ts`, against an app assembled in
 * this order; these pin that `index.ts` really is in that order.
 */
describe("body admission", () => {
  const index = stripComments(readFileSync(join(SRC, "index.ts"), "utf8"));
  const at = (needle: string) => {
    const i = index.indexOf(needle);
    expect(i, needle).toBeGreaterThan(-1);
    return i;
  };

  it("mounts no app-wide body parser", () => {
    expect(index).not.toMatch(/\b(?:jsonBody|express\s*\.\s*(?:json|raw)|bodyParser\s*\.\s*\w+)\s*\(/);
  });

  it("closes unread bodies before any gate, and parses only after the gates", () => {
    const close = at("app.use(closeUnreadBodies)");
    const allowlist = at('app.use("/api", requireAllowedIp)');
    const loginLimiter = at('app.use("/api/auth/login", publicLimiter)');
    const auth = at('app.use("/api", requireAuth)');
    const apiLimiter = at('app.use("/api", apiLimiter)');
    const body = at('app.use("/api", apiBody())');
    expect(close).toBeLessThan(allowlist);
    expect(allowlist).toBeLessThan(loginLimiter);
    expect(auth).toBeLessThan(apiLimiter);
    expect(apiLimiter).toBeLessThan(body);
    // Nothing between the gates and apiBody that could read a body.
    expect(index.slice(auth, body)).not.toMatch(/app\s*\.\s*(post|put|patch|delete|all)\s*\(/);
  });

  it("gives login, and only login, a parser before requireAuth", () => {
    const auth = at('app.use("/api", requireAuth)');
    const login = index.indexOf('app.post(\n  "/api/auth/login"');
    expect(login).toBeGreaterThan(at('app.use("/api/auth/login", publicLimiter)'));
    expect(login).toBeLessThan(auth);
    expect(index.slice(0, auth).match(/loginJsonBody\(\)/g)).toHaveLength(1);
    expect(index.slice(login, auth).indexOf("loginJsonBody()")).toBeLessThan(index.slice(login, auth).indexOf("loginHandler"));
  });

  it("ends with refuseUnmatched, after the SPA, so Express's draining final handler is never reached", () => {
    const spa = at("serveSpa(app, frontendDist)");
    const last = at("app.use(refuseUnmatched)");
    expect(last).toBeGreaterThan(spa);
    expect(index.slice(last + 1)).not.toMatch(/\bapp\s*\.\s*(use|get|post|put|patch|delete|all|route)\s*\(/);
  });

  it("caps connections per remote client", () => {
    expect(index.indexOf("limitConnectionsPerClient(server)")).toBeGreaterThan(at("const server = app.listen(PORT)"));
  });

  it("bounds the server's header and request time", () => {
    expect(index.indexOf("applyServerTimeouts(server)")).toBeGreaterThan(at("const server = app.listen(PORT)"));
  });
});
