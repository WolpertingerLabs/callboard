/**
 * Request admission for the daemon's public surface: everything that runs
 * before a request body is read.
 *
 * The daemon can be reachable from the network (host-bound, or through the
 * Cloudflare Quick Tunnel), so no unauthenticated request may make it buffer
 * a body, hold a socket open, or grow an in-memory table without bound:
 *
 *   - {@link WindowCounterStore}: fixed-window hit counters with a TTL, an LRU
 *     cardinality cap and a periodic sweep. Backs every per-IP limiter,
 *     including the dashboard login limiter (as an express-rate-limit store).
 *   - {@link clientKey}: who a request counts against. The socket address,
 *     except for a request that the tunnel forwarded.
 *   - {@link ConcurrencyGate}: caps how many bodies are being read at once,
 *     overall and per key, and (optionally) how many bytes they may declare.
 *   - {@link readBody}: a streaming body reader that refuses an oversized
 *     declared length before reading, aborts the moment the stream goes over,
 *     and gives up on a body that arrives too slowly.
 *   - {@link refuseUnread}: answers a request without reading its body and
 *     closes the connection when the body could be large, so a refused sender
 *     can't keep streaming into the daemon.
 */

import type express from 'express';
import { ipKeyGenerator, type Store, type ClientRateLimitInfo } from 'express-rate-limit';

import { REQUEST_BODY_MAX_BYTES } from '../shared/config.js';
import { getTunnelUrl } from './tunnel-state.js';

export { REQUEST_BODY_MAX_BYTES };

// ── Limits ───────────────────────────────────────────────────────────────

/** Handshake messages are under 2 KB. */
export const HANDSHAKE_BODY_MAX_BYTES = 16 * 1024;
/** Webhook deliveries, per ingestor path. */
export const WEBHOOK_BODY_MAX_BYTES = 1024 * 1024;
/** Dashboard login / change-password bodies. */
export const AUTH_BODY_MAX_BYTES = 16 * 1024;

/** A body must finish arriving within this long of the request reaching its reader. */
export const BODY_DEADLINE_MS = 10_000;
/** `/request` bodies may be a large upload, so they get longer. */
export const REQUEST_BODY_DEADLINE_MS = 120_000;
/** Abort a body that sends nothing for this long, whatever its deadline. */
export const BODY_IDLE_MS = 10_000;

/** Bodies below this size are drained normally when refused (keeps keep-alive for small clients). */
const DRAIN_SMALL_BYTES = 64 * 1024;

// ── Bounded fixed-window counters ────────────────────────────────────────

interface WindowEntry {
  windowStart: number;
  count: number;
}

export interface WindowCounterOptions {
  windowMs: number;
  /** Most keys held at once; the least recently used is evicted beyond it. */
  maxKeys?: number;
  /** Sweep interval for expired windows. 0 disables the timer (tests). Default: windowMs. */
  sweepMs?: number;
  now?: () => number;
}

/**
 * Fixed-window hit counters keyed by client. Entries expire one window after
 * they started (dropped on access and by an unref'd sweep), and the map never
 * holds more than `maxKeys`: inserting past the cap evicts the least recently
 * used key. Eviction only ever forgets a count (that client starts a fresh
 * window); it never refuses a new client because the table is full.
 */
export class WindowCounterStore {
  readonly windowMs: number;
  readonly maxKeys: number;
  private readonly entries = new Map<string, WindowEntry>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;

  constructor(options: WindowCounterOptions) {
    this.windowMs = options.windowMs;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.now = options.now ?? Date.now;
    const sweepMs = options.sweepMs ?? options.windowMs;
    if (sweepMs > 0) {
      this.timer = setInterval(() => this.sweep(), sweepMs);
      this.timer.unref();
    }
  }

  get size(): number {
    return this.entries.size;
  }

  /** Count a hit for `key`; returns the window's count and when it resets. */
  hit(key: string): { count: number; resetAt: number } {
    const now = this.now();
    let entry = this.entries.get(key);
    if (entry && now - entry.windowStart >= this.windowMs) entry = undefined;
    if (entry) {
      // Re-insert so iteration order stays least-recently-used first.
      this.entries.delete(key);
    } else {
      entry = { windowStart: now, count: 0 };
    }
    entry.count++;
    this.entries.set(key, entry);
    this.evict();
    return { count: entry.count, resetAt: entry.windowStart + this.windowMs };
  }

  /** Current count without counting a hit (0 for an unknown or expired key). */
  peek(key: string): { count: number; resetAt: number } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.windowStart >= this.windowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return { count: entry.count, resetAt: entry.windowStart + this.windowMs };
  }

  decrement(key: string): void {
    const entry = this.entries.get(key);
    if (entry && entry.count > 0) entry.count--;
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Drop every expired window. */
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (now - entry.windowStart >= this.windowMs) this.entries.delete(key);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private evict(): void {
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done) return;
      this.entries.delete(oldest.value);
    }
  }
}

/** Adapts a {@link WindowCounterStore} to express-rate-limit's `Store` interface. */
export class BoundedRateLimitStore implements Store {
  readonly localKeys = true;

  constructor(private readonly counters: WindowCounterStore) {}

  get(key: string): ClientRateLimitInfo | undefined {
    const entry = this.counters.peek(key);
    return entry ? { totalHits: entry.count, resetTime: new Date(entry.resetAt) } : undefined;
  }

  increment(key: string): ClientRateLimitInfo {
    const { count, resetAt } = this.counters.hit(key);
    return { totalHits: count, resetTime: new Date(resetAt) };
  }

  decrement(key: string): void {
    this.counters.decrement(key);
  }

  resetKey(key: string): void {
    this.counters.reset(key);
  }

  resetAll(): void {
    this.counters.clear();
  }

  shutdown(): void {
    this.counters.stop();
  }
}

// ── Client identity ──────────────────────────────────────────────────────

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * The key a request's per-client limits count against.
 *
 * Normally the socket's peer address. The exception is the Quick Tunnel:
 * cloudflared connects from loopback, so every tunnelled client would share one
 * bucket (and one abusive sender could exhaust everyone's allowance). While a
 * tunnel is active, a request from a loopback socket carrying `CF-Connecting-IP`
 * counts against that address instead. Cloudflare's edge sets the header and
 * overwrites any value the client sent, so it can't be spoofed through the
 * tunnel; off the tunnel it's ignored, since only a loopback socket is
 * believed and a local process could already do worse than lie about it.
 *
 * IPv6 addresses are grouped by /56 (express-rate-limit's default), so a host
 * with a routed prefix can't mint a fresh bucket per address.
 */
export function clientKey(
  req: Pick<express.Request, 'headers' | 'socket'>,
  tunnelActive: boolean = getTunnelUrl() !== null,
): string {
  const socketAddr = req.socket.remoteAddress ?? 'unknown';
  if (tunnelActive && isLoopbackAddress(socketAddr)) {
    const header = req.headers['cf-connecting-ip'];
    const value = (Array.isArray(header) ? header[0] : header)?.trim();
    if (value && /^[0-9a-fA-F:.]{2,45}$/.test(value)) {
      return `tunnel:${ipKeyGenerator(value)}`;
    }
  }
  return socketAddr === 'unknown' ? socketAddr : ipKeyGenerator(socketAddr);
}

// ── Refusing without reading ─────────────────────────────────────────────

function declaredLength(req: express.Request): number | undefined {
  const raw = req.headers['content-length'];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function hasBody(req: express.Request): boolean {
  const len = declaredLength(req);
  if (len !== undefined) return len > 0;
  return req.headers['transfer-encoding'] !== undefined;
}

/**
 * Close the connection once the response is out, unless the request has no
 * body or only a small declared one (which Node drains on its own, keeping the
 * connection alive). Without this, Node reads and discards whatever the client
 * keeps sending after a refusal.
 */
export function closeAfterResponse(req: express.Request, res: express.Response): void {
  if (!hasBody(req) || req.readableEnded) return;
  const len = declaredLength(req);
  if (len !== undefined && len <= DRAIN_SMALL_BYTES) return;
  if (!res.headersSent) res.setHeader('Connection', 'close');
  res.once('finish', () => {
    setImmediate(() => req.socket.destroy());
  });
}

/** Send a refusal without reading the request body (see {@link closeAfterResponse}). */
export function refuseUnread(
  req: express.Request,
  res: express.Response,
  status: number,
  body: string | Record<string, unknown>,
): void {
  closeAfterResponse(req, res);
  if (typeof body === 'string') res.status(status).send(body);
  else res.status(status).json(body);
}

// ── Per-IP limiter middleware ────────────────────────────────────────────

export function ipRateLimiter(
  counters: WindowCounterStore,
  max: number,
  keyOf: (req: express.Request) => string = (req) => clientKey(req),
): express.RequestHandler {
  return (req, res, next) => {
    const { count, resetAt } = counters.hit(keyOf(req));
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - count));
    if (count > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
      refuseUnread(req, res, 429, { error: 'Too many requests' });
      return;
    }
    next();
  };
}

// ── Concurrency ──────────────────────────────────────────────────────────

export interface ConcurrencyGateOptions {
  /** Most admitted at once overall. */
  max: number;
  /** Most admitted at once for one key. Default: no per-key cap. */
  maxPerKey?: number;
  /** Total declared body bytes admitted at once. A body with no length counts as `bodyLimit`. */
  maxBytes?: number;
  /** Bytes a lengthless body reserves against `maxBytes`. */
  bodyLimit?: number;
}

/**
 * Counts in-flight work and refuses past its caps. Callers acquire before
 * reading a body and release (exactly once) when the body has been read or
 * the request has ended; {@link admit} wires that to the response.
 */
export class ConcurrencyGate {
  private active = 0;
  private bytes = 0;
  private readonly perKey = new Map<string, number>();

  constructor(private readonly options: ConcurrencyGateOptions) {}

  get inFlight(): number {
    return this.active;
  }

  get keys(): number {
    return this.perKey.size;
  }

  /** Reserve a slot, or return null when a cap is reached. */
  tryAcquire(key: string, declaredBytes?: number): (() => void) | null {
    const { max, maxPerKey, maxBytes, bodyLimit } = this.options;
    if (this.active >= max) return null;
    const forKey = this.perKey.get(key) ?? 0;
    if (maxPerKey !== undefined && forKey >= maxPerKey) return null;
    const reserve = maxBytes === undefined ? 0 : (declaredBytes ?? bodyLimit ?? 0);
    if (maxBytes !== undefined && this.bytes + reserve > maxBytes) return null;

    this.active++;
    this.bytes += reserve;
    this.perKey.set(key, forKey + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.bytes -= reserve;
      const n = (this.perKey.get(key) ?? 1) - 1;
      if (n <= 0) this.perKey.delete(key);
      else this.perKey.set(key, n);
    };
  }
}

/**
 * Middleware: hold a {@link ConcurrencyGate} slot from here until the body has
 * been read ({@link readBody} releases it) or the response closes, whichever
 * is first. Refuses with 503 when the gate is full.
 */
export function admit(
  gate: ConcurrencyGate,
  keyOf: (req: express.Request) => string = (req) => clientKey(req),
): express.RequestHandler {
  return (req, res, next) => {
    const release = gate.tryAcquire(keyOf(req), declaredLength(req));
    if (!release) {
      res.setHeader('Retry-After', '1');
      refuseUnread(req, res, 503, { error: 'Server busy' });
      return;
    }
    res.locals.releaseAdmission = release;
    res.once('close', release);
    next();
  };
}

// ── Streaming body reader ────────────────────────────────────────────────

export interface ReadBodyOptions {
  /** Largest body accepted, in bytes. */
  limit: number;
  /** The whole body must arrive within this long. */
  deadlineMs?: number;
  /** Abort if no data arrives for this long. */
  idleMs?: number;
  /** Required media type (`type/subtype`, parameters ignored). Omit to accept any. */
  type?: string;
  /** Parse as JSON into `req.body` (an empty body becomes `{}`). Default: raw Buffer. */
  json?: boolean;
}

function mediaType(req: express.Request): string {
  return (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
}

/**
 * Read the request body into `req.body` with a size cap and a deadline.
 *
 * A declared `Content-Length` over the limit is refused before a byte is read.
 * A body that grows past the limit while streaming, stalls for `idleMs`, or
 * isn't complete within `deadlineMs` is aborted: the response is a 413 or 408
 * and the connection is closed so the client can't keep sending. Releases the
 * slot taken by {@link admit} as soon as the body is in.
 */
export function readBody(options: ReadBodyOptions): express.RequestHandler {
  const {
    limit,
    deadlineMs = BODY_DEADLINE_MS,
    idleMs = BODY_IDLE_MS,
    type,
    json = false,
  } = options;

  return (req, res, next) => {
    const release = (res.locals.releaseAdmission as (() => void) | undefined) ?? (() => undefined);

    if (!hasBody(req) || req.readableEnded) {
      release();
      req.body = json ? {} : Buffer.alloc(0);
      next();
      return;
    }
    if (type !== undefined && mediaType(req) !== type) {
      release();
      refuseUnread(req, res, 415, { error: `Content-Type must be ${type}` });
      return;
    }
    const declared = declaredLength(req);
    if (declared !== undefined && declared > limit) {
      release();
      refuseUnread(req, res, 413, { error: 'Request body too large' });
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let done = false;

    const finish = (err?: { status: number; message: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(idle);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      release();
      if (!err) return;
      req.pause();
      if (res.headersSent || res.writableEnded) {
        req.socket.destroy();
        return;
      }
      res.setHeader('Connection', 'close');
      res.once('finish', () => setImmediate(() => req.socket.destroy()));
      res.status(err.status).json({ error: err.message });
    };

    const onData = (chunk: Buffer): void => {
      received += chunk.length;
      if (received > limit) {
        finish({ status: 413, message: 'Request body too large' });
        return;
      }
      chunks.push(chunk);
      armIdle();
    };
    const onEnd = (): void => {
      if (done) return;
      const raw = Buffer.concat(chunks, received);
      finish();
      if (json) {
        if (raw.length === 0) {
          req.body = {};
        } else {
          try {
            req.body = JSON.parse(raw.toString('utf-8')) as unknown;
          } catch {
            res.status(400).json({ error: 'Invalid JSON body' });
            return;
          }
        }
      } else {
        req.body = raw;
      }
      next();
    };
    const onError = (): void => {
      finish({ status: 400, message: 'Request body could not be read' });
    };
    const onClose = (): void => {
      if (done) return;
      finish();
      req.socket.destroy();
    };

    const deadline = setTimeout(() => {
      finish({ status: 408, message: 'Request body not received in time' });
    }, deadlineMs);
    let idle: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        finish({ status: 408, message: 'Request body not received in time' });
      }, idleMs);
    };
    armIdle();

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  };
}
