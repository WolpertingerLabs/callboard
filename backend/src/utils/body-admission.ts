import type { Server } from "node:http";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { createLogger } from "./logger.js";

/**
 * Request bodies are read only after a request has been admitted.
 *
 * The daemon used to mount one `express.json({ limit: "50mb" })` for the whole
 * app, ahead of the IP allowlist, the rate limiters and authentication. Any
 * client that could reach the port, off-list or unauthenticated, could make it
 * buffer and parse a 50 MB body per request, and the 401 at the end did not
 * give back the memory, the CPU or the stalled event loop.
 *
 * The order in `index.ts` is now:
 *
 * 1. {@link closeUnreadBodies}: a response sent before its request's body was
 *    read closes the connection, so a refusal never drains the rest.
 * 2. The allowlist and the public rate limiter. Neither reads a body.
 * 3. Login gets {@link loginJsonBody}: a few kilobytes, a short deadline.
 * 4. `requireAuth` (which also holds the same-origin rule) and the API limiter.
 * 5. {@link apiBody}: the parser for the authenticated routes, its limit and
 *    deadline picked per route from {@link API_BODY_ROUTES}.
 *
 * Nothing above step 3 or step 5 reads a byte of a body.
 */

const log = createLogger("body-admission");

const MB = 1024 * 1024;

/** Login's body is `{"password":"..."}`. 8 KB is far more than any password. */
export const LOGIN_JSON_LIMIT = 8 * 1024;
export const LOGIN_BODY_DEADLINE_MS = 10_000;

/** The limit for any authenticated JSON route not listed in {@link API_BODY_ROUTES}. */
export const DEFAULT_JSON_LIMIT = 1 * MB;
export const DEFAULT_BODY_DEADLINE_MS = 60_000;

/**
 * How long a multipart upload may take to arrive once admitted. Multer streams
 * and enforces its own per-route size limits (images and attachments 25 MB
 * each, voice 12 MB, agent import 50 MB, storage 25 MB). This only bounds how
 * long a slow upload can keep its connection.
 */
export const UPLOAD_BODY_DEADLINE_MS = 5 * 60_000;

/** Server-wide: the whole request, headers and body, must arrive within this. */
export const SERVER_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** Server-wide: the request headers must arrive within this. */
export const SERVER_HEADERS_TIMEOUT_MS = 20_000;

export interface BodyRoute {
  /** Matched against the request path at a `/` boundary. */
  prefix: string;
  /** JSON body limit in bytes. */
  jsonLimit: number;
  deadlineMs: number;
}

/**
 * The authenticated routes whose JSON bodies legitimately exceed
 * {@link DEFAULT_JSON_LIMIT}. Image and file attachments are not here: they
 * are multipart uploads to `/api/images` (or `/api/chats/:id/images`), and a
 * message refers to them by id.
 */
export const API_BODY_ROUTES: readonly BodyRoute[] = [
  // An item is at most 25 MB (STORAGE_MAX_ITEM_BYTES) and may arrive as
  // `content_base64` (×4/3) or as JSON-escaped text.
  { prefix: "/api/storage", jsonLimit: 50 * MB, deadlineMs: UPLOAD_BODY_DEADLINE_MS },
  // An artifact's source is at most 5 MB (ARTIFACT_MAX_SOURCE_BYTES), before JSON escaping.
  { prefix: "/api/artifacts", jsonLimit: 16 * MB, deadlineMs: 2 * 60_000 },
  // Prompts (long pastes), aside quotes, compression summaries and queued messages.
  { prefix: "/api/chats", jsonLimit: 10 * MB, deadlineMs: 2 * 60_000 },
  { prefix: "/api/queue", jsonLimit: 10 * MB, deadlineMs: 2 * 60_000 },
];

function pathOf(req: Request): string {
  const url = req.originalUrl || req.url || "";
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

/** The body rules for an authenticated request's path. */
export function bodyRouteFor(path: string): BodyRoute {
  for (const route of API_BODY_ROUTES) {
    if (path === route.prefix || path.startsWith(`${route.prefix}/`)) return route;
  }
  return { prefix: "/api", jsonLimit: DEFAULT_JSON_LIMIT, deadlineMs: DEFAULT_BODY_DEADLINE_MS };
}

/** True when the request declares a body: a non-zero Content-Length, or chunked. */
export function hasRequestBody(req: Request): boolean {
  const te = req.headers["transfer-encoding"];
  if (te !== undefined) return true;
  const cl = req.headers["content-length"];
  return cl !== undefined && cl !== "0";
}

function declaredLength(req: Request): number | undefined {
  const cl = req.headers["content-length"];
  if (cl === undefined || !/^\d+$/.test(cl)) return undefined;
  return Number(cl);
}

/** How long a closing connection keeps discarding input after its response, so the client can read it. */
export const CLOSE_LINGER_MS = 1_000;

const LINGERING = Symbol("callboard.lingeringClose");

/**
 * Close this connection after the response, without reading the rest of the
 * body, but give the response a chance to arrive first.
 *
 * `Connection: close` makes Node end the socket after the response instead of
 * draining the body to reuse the connection. Node ends it with
 * `socket.destroySoon()`, which destroys the socket as soon as the response is
 * written. A client still sending its body then has its next segment answered
 * with a TCP reset, and the reset can overtake the response: the client sees
 * ECONNRESET, not the 413 or 408. So this half-closes instead (FIN after the
 * response), discards whatever still arrives, and destroys the socket after
 * {@link CLOSE_LINGER_MS} or when the client closes, whichever is first.
 */
export function closeAfterResponse(res: Response): void {
  if (!res.headersSent) res.setHeader("Connection", "close");
  const socket = res.socket as (Response["socket"] & { [LINGERING]?: true }) | null;
  if (!socket || socket[LINGERING]) return;
  socket[LINGERING] = true;
  socket.destroySoon = function () {
    socket.end();
    socket.resume();
    const timer = setTimeout(() => socket.destroy(), CLOSE_LINGER_MS);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  };
}

/** Answer now and close the connection (see {@link closeAfterResponse}) without reading what is left of the body. */
function refuseUnread(res: Response, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  closeAfterResponse(res);
  res.status(status).json(body);
}

/**
 * Install first. A response written while its request's body is still unread
 * (a 401/403/429, a 413 on the declared length, a route that ignores its body)
 * is sent with `Connection: close`. Otherwise Node would read the rest of the
 * body, however large or slow, to keep the connection alive.
 */
export const closeUnreadBodies: RequestHandler = (req, res, next) => {
  if (!hasRequestBody(req)) return next();
  const writeHead = res.writeHead;
  res.writeHead = function (this: Response, ...args: unknown[]) {
    if (!req.complete && !req.readableDidRead && !this.headersSent) closeAfterResponse(this);
    return (writeHead as (...a: unknown[]) => ReturnType<Response["writeHead"]>).apply(this, args);
  } as Response["writeHead"];
  next();
};

/**
 * Bound how long this request's body may take to arrive from here on. A body
 * still incomplete at the deadline is answered 408 and its connection closed:
 * a trickled body cannot hold a connection (and a parser) open indefinitely.
 */
export function bodyDeadline(deadlineMs: number): RequestHandler {
  return (req, res, next) => {
    if (!hasRequestBody(req) || req.complete) return next();
    const timer = setTimeout(() => {
      if (req.complete) return;
      log.warn(`Request body for ${req.method} ${pathOf(req)} did not arrive within ${deadlineMs} ms; closing the connection`);
      // The parser waiting on this body gives up when the connection closes.
      refuseUnread(res, 408, { error: "Request body timed out", code: "body_timeout" });
    }, deadlineMs);
    timer.unref();
    const clear = () => clearTimeout(timer);
    req.once("end", clear);
    req.once("close", clear);
    res.once("finish", clear);
    res.once("close", clear);
    next();
  };
}

/**
 * `express.json()` with a limit, answered as JSON, and refusing a declared
 * Content-Length over the limit before reading anything. body-parser checks the
 * declared length too, but then reads the whole body off the socket before
 * answering; this answers at once and closes the connection.
 *
 * Like `jsonBody`, it leaves `req.body` an object whatever arrives.
 */
function limitedJson(limit: number, opts: { inflate?: boolean } = {}): RequestHandler {
  const parse = express.json({ limit, inflate: opts.inflate ?? true });
  const tooLarge = { error: `Request body too large; the limit for this route is ${formatBytes(limit)}`, code: "body_too_large" };
  return (req, res, next) => {
    const done = (err?: unknown) => {
      if (err) return answerParseError(err, req, res, next);
      req.body ??= {};
      next();
    };
    if (!hasRequestBody(req) || !req.is("application/json")) return done();
    const length = declaredLength(req);
    if (length !== undefined && length > limit) return refuseUnread(res, 413, tooLarge);
    if (length === undefined) {
      // Chunked: body-parser notices the overrun too, but then reads the rest
      // of the body before answering. Count the wire bytes here and answer as
      // soon as they pass the limit. Attached in the same tick as body-parser's
      // own listener, and first, so it sees every chunk.
      let received = 0;
      const onData = (chunk: Buffer) => {
        received += chunk.length;
        if (received <= limit) return;
        req.off("data", onData);
        refuseUnread(res, 413, tooLarge);
      };
      req.on("data", onData);
      req.once("end", () => req.off("data", onData));
    }
    parse(req, res, done);
  };
}

function answerParseError(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const e = err as { status?: number; type?: string; limit?: number; message?: string };
  if (res.headersSent) return; // the deadline already answered
  if (e.type === "entity.too.large") {
    refuseUnread(res, 413, { error: `Request body too large; the limit for this route is ${formatBytes(e.limit ?? 0)}`, code: "body_too_large" });
    return;
  }
  if (e.type === "request.aborted") {
    req.destroy();
    return;
  }
  if (typeof e.status === "number" && e.status >= 400 && e.status < 500) {
    res.status(e.status).json({ error: e.type === "entity.parse.failed" ? "Malformed JSON body" : (e.message ?? "Bad request body") });
    return;
  }
  next(err);
}

function formatBytes(n: number): string {
  return n >= MB ? `${Math.round(n / MB)} MB` : `${Math.round(n / 1024)} KB`;
}

/** Login's parser: {@link LOGIN_JSON_LIMIT} and {@link LOGIN_BODY_DEADLINE_MS}. Mount after the allowlist and the public limiter. */
export function loginJsonBody(opts: { deadlineMs?: number } = {}): RequestHandler[] {
  // No inflate: an unauthenticated client gets no zlib work done for it.
  return [bodyDeadline(opts.deadlineMs ?? LOGIN_BODY_DEADLINE_MS), limitedJson(LOGIN_JSON_LIMIT, { inflate: false })];
}

/**
 * The body parser for authenticated `/api` routes: mount after `requireAuth`.
 * JSON bodies get their route's limit ({@link bodyRouteFor}); multipart bodies
 * are left to the route's multer, under {@link UPLOAD_BODY_DEADLINE_MS}.
 *
 * `deadlineScale` exists for tests.
 */
export function apiBody(opts: { deadlineScale?: number } = {}): RequestHandler {
  const scale = opts.deadlineScale ?? 1;
  const parsers = new Map<BodyRoute, RequestHandler[]>();
  const defaultRoute = bodyRouteFor("/api");
  const chainFor = (route: BodyRoute): RequestHandler[] => {
    const key = API_BODY_ROUTES.includes(route) ? route : defaultRoute;
    let chain = parsers.get(key);
    if (!chain) {
      chain = [bodyDeadline(key.deadlineMs * scale), limitedJson(key.jsonLimit)];
      parsers.set(key, chain);
    }
    return chain;
  };
  const uploadDeadline = bodyDeadline(UPLOAD_BODY_DEADLINE_MS * scale);

  return (req, res, next) => {
    if (req.is("multipart/form-data")) {
      req.body ??= {};
      return uploadDeadline(req, res, next);
    }
    const [deadline, parse] = chainFor(bodyRouteFor(pathOf(req)));
    deadline(req, res, (err?: unknown) => (err ? next(err) : parse(req, res, next)));
  };
}

/**
 * Mount last, after the SPA. Express's own final handler waits for the whole
 * request body before it answers an unmatched request, so a POST to any path
 * nothing serves would be read to the end. This answers 404 at once and, when
 * the body is unread, closes the connection.
 */
export const refuseUnmatched: RequestHandler = (req, res) => {
  if (hasRequestBody(req) && !req.complete && !req.readableDidRead) return refuseUnread(res, 404, { error: "Not found" });
  res.status(404).json({ error: "Not found" });
};

/**
 * Server-wide time bounds. `headersTimeout` bounds a client trickling its
 * headers; `requestTimeout` bounds the whole request (Node answers 408 and
 * closes). The per-route {@link bodyDeadline}s are tighter than either.
 */
export function applyServerTimeouts(server: Server): void {
  server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;
}
