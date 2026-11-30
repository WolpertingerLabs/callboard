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
import zlib from 'node:zlib';
import { ipKeyGenerator, type Store, type ClientRateLimitInfo } from 'express-rate-limit';

import { BUSY_HEADER, REQUEST_BODY_MAX_BYTES } from '../shared/config.js';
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
/** Abort a body that sends nothing for this long, whatever its deadline. */
export const BODY_IDLE_MS = 10_000;
/** Small pre-auth bodies (handshake, login: 16 KiB) and webhooks (1 MiB) arrive in a few seconds. */
export const SMALL_BODY_DEADLINE_MS = 5_000;
export const SMALL_BODY_IDLE_MS = 2_000;
/** `/request` bodies may be a large upload, so they get longer… */
export const REQUEST_BODY_DEADLINE_MS = 180_000;
/** …but must keep moving: idle at most this long… */
export const REQUEST_BODY_IDLE_MS = 5_000;
/** …and average at least this after the first 5 s (a 36 MiB body at this rate takes 2.4 minutes). */
export const REQUEST_BODY_MIN_BYTES_PER_SEC = 256 * 1024;
/** Request bodies at most this size reserve nothing against the byte budgets. */
export const SMALL_REQUEST_BYTES = 1024 * 1024;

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
  /** Most admitted at once overall. Default: no overall cap. */
  max?: number;
  /** Most admitted at once for one key. Default: no per-key cap. */
  maxPerKey?: number;
  /** Total reserved body bytes admitted at once. */
  maxBytes?: number;
  /** Reserved body bytes admitted at once for one key, so one key can't take the whole budget. */
  maxBytesPerKey?: number;
  /** Bytes a body with no declared length reserves. */
  bodyLimit?: number;
  /**
   * A body declaring at most this many bytes reserves nothing against the
   * byte budgets (only the counts apply), so small requests are admitted
   * however many large uploads are in flight. Default 0.
   */
  smallBytes?: number;
}

/**
 * Counts in-flight work and refuses past its caps. Callers acquire before
 * reading a body and release (exactly once) when the body has been read or
 * the request has ended; {@link admit} wires that to the response.
 */
export class ConcurrencyGate {
  private active = 0;
  private bytes = 0;
  private readonly perKey = new Map<string, { count: number; bytes: number }>();

  constructor(private readonly options: ConcurrencyGateOptions) {}

  get inFlight(): number {
    return this.active;
  }

  get reservedBytes(): number {
    return this.bytes;
  }

  get keys(): number {
    return this.perKey.size;
  }

  /** Reserve a slot, or return null when a cap is reached. */
  tryAcquire(key: string, declaredBytes?: number): (() => void) | null {
    const { max, maxPerKey, maxBytes, maxBytesPerKey, bodyLimit, smallBytes = 0 } = this.options;
    if (max !== undefined && this.active >= max) return null;
    const forKey = this.perKey.get(key) ?? { count: 0, bytes: 0 };
    if (maxPerKey !== undefined && forKey.count >= maxPerKey) return null;

    const countsBytes = maxBytes !== undefined || maxBytesPerKey !== undefined;
    const size = declaredBytes ?? bodyLimit ?? 0;
    const reserve =
      countsBytes && !(declaredBytes !== undefined && declaredBytes <= smallBytes) ? size : 0;
    if (maxBytes !== undefined && this.bytes + reserve > maxBytes) return null;
    if (maxBytesPerKey !== undefined && forKey.bytes + reserve > maxBytesPerKey) return null;

    this.active++;
    this.bytes += reserve;
    this.perKey.set(key, { count: forKey.count + 1, bytes: forKey.bytes + reserve });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.bytes -= reserve;
      const entry = this.perKey.get(key);
      if (!entry) return;
      entry.count--;
      entry.bytes -= reserve;
      if (entry.count <= 0) this.perKey.delete(key);
    };
  }
}

/** One gate and how a request is keyed in it, for {@link admit}. */
export type GateAndKey = [ConcurrencyGate, (req: express.Request) => string];

export interface AdmitOptions {
  /** Requests this returns true for skip the gates (still read by {@link readBody}). */
  skip?: (req: express.Request) => boolean;
}

/**
 * Middleware: hold a slot in every given gate (all or none) from here until
 * the body has been read ({@link readBody} releases them) or the response
 * closes, whichever is first. Refuses with 503 and `Retry-After` when any
 * gate is full.
 */
export function admit(
  gates: ConcurrencyGate | GateAndKey[],
  keyOf: (req: express.Request) => string = (req) => clientKey(req),
  options: AdmitOptions = {},
): express.RequestHandler {
  const list: GateAndKey[] = Array.isArray(gates) ? gates : [[gates, keyOf]];
  return (req, res, next) => {
    if (options.skip?.(req)) {
      next();
      return;
    }
    const declared = declaredLength(req);
    const held: (() => void)[] = [];
    for (const [gate, key] of list) {
      const release = gate.tryAcquire(key(req), declared);
      if (!release) {
        for (const r of held) r();
        res.setHeader('Retry-After', '1');
        // Marks a refusal that read nothing, so a client may resend as is.
        res.setHeader(BUSY_HEADER, '1');
        refuseUnread(req, res, 503, { error: 'Server busy' });
        return;
      }
      held.push(release);
    }
    const releaseAll = (): void => {
      for (const r of held) r();
    };
    res.locals.releaseAdmission = releaseAll;
    res.once('close', releaseAll);
    next();
  };
}

// ── Streaming body reader ────────────────────────────────────────────────

export interface ReadBodyOptions {
  /** Largest body accepted, in bytes (as sent, and after decompression). */
  limit: number;
  /** The whole body must arrive within this long. */
  deadlineMs?: number;
  /** Abort if no data arrives for this long. */
  idleMs?: number;
  /**
   * Abort a body arriving slower than this on average, once `graceMs` has
   * passed, so a trickle can't hold its slot until the deadline.
   */
  minBytesPerSec?: number;
  /** See `minBytesPerSec`. Default 5 s. */
  graceMs?: number;
  /** Required media type (`type/subtype`, parameters ignored). Omit to accept any. */
  type?: string;
  /** Parse as JSON into `req.body` (an empty body becomes `{}`). Default: raw Buffer. */
  json?: boolean;
  /**
   * Accept `Content-Encoding: gzip`, `deflate` or `br` and decode it, still
   * capped at `limit` decoded bytes and at `maxRatio` decoded bytes per byte
   * sent. Without it, an encoded body is refused with 415.
   */
  decompress?: boolean;
  /** Decoded-to-sent ratio allowed when decompressing. Default 100 (JSON often compresses 10–30×). */
  maxRatio?: number;
}

/** Decoded size below which the ratio cap doesn't apply (small JSON compresses well). */
const RATIO_FLOOR_BYTES = 64 * 1024;

function mediaType(req: express.Request): string {
  return (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
}

function contentCoding(req: express.Request): string {
  return (req.headers['content-encoding'] ?? '').trim().toLowerCase();
}

function decoderFor(coding: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  switch (coding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

/**
 * Read the request body into `req.body` with a size cap and a deadline.
 *
 * A declared `Content-Length` over the limit is refused before a byte is read.
 * A body that grows past the limit while streaming (or, decompressed, past the
 * limit or the ratio), stalls for `idleMs`, arrives slower than
 * `minBytesPerSec`, or isn't complete within `deadlineMs` is aborted: the
 * response is a 413 or 408 and the connection is closed so the client can't
 * keep sending. Releases the slots taken by {@link admit} as soon as the body
 * is in.
 */
export function readBody(options: ReadBodyOptions): express.RequestHandler {
  const {
    limit,
    deadlineMs = BODY_DEADLINE_MS,
    idleMs = BODY_IDLE_MS,
    minBytesPerSec,
    graceMs = 5_000,
    type,
    json = false,
    decompress = false,
    maxRatio = 100,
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
    const coding = contentCoding(req);
    const decoder = coding === '' || coding === 'identity' ? null : decoderFor(coding);
    if (coding !== '' && coding !== 'identity' && (!decompress || !decoder)) {
      release();
      refuseUnread(req, res, 415, { error: 'Unsupported Content-Encoding' });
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
    let decoded = 0;
    let done = false;
    const started = Date.now();

    const finish = (err?: { status: number; message: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(idle);
      clearInterval(pace);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      decoder?.removeAllListeners('data');
      release();
      if (!err) return;
      chunks.length = 0;
      decoder?.destroy();
      req.pause();
      if (res.headersSent || res.writableEnded) {
        req.socket.destroy();
        return;
      }
      res.setHeader('Connection', 'close');
      res.once('finish', () => setImmediate(() => req.socket.destroy()));
      res.status(err.status).json({ error: err.message });
    };
    const tooLarge = (): void => finish({ status: 413, message: 'Request body too large' });
    const tooSlow = (): void =>
      finish({ status: 408, message: 'Request body not received in time' });

    const complete = (): void => {
      if (done) return;
      const raw = Buffer.concat(chunks, decoder ? decoded : received);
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

    if (decoder) {
      decoder.on('data', (chunk: Buffer) => {
        if (done) return;
        decoded += chunk.length;
        if (decoded > limit || (decoded > RATIO_FLOOR_BYTES && decoded > received * maxRatio)) {
          tooLarge();
          return;
        }
        chunks.push(chunk);
      });
      decoder.on('end', complete);
      decoder.on('error', () =>
        finish({ status: 400, message: 'Request body could not be decoded' }),
      );
    }

    const onData = (chunk: Buffer): void => {
      received += chunk.length;
      if (received > limit) {
        tooLarge();
        return;
      }
      if (decoder) decoder.write(chunk);
      else chunks.push(chunk);
      armIdle();
    };
    const onEnd = (): void => {
      if (done) return;
      if (decoder) decoder.end();
      else complete();
    };
    const onError = (): void => {
      finish({ status: 400, message: 'Request body could not be read' });
    };
    const onClose = (): void => {
      if (done || req.readableEnded) return;
      finish();
      req.socket.destroy();
    };

    const deadline = setTimeout(tooSlow, deadlineMs);
    let idle: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(tooSlow, idleMs);
    };
    armIdle();
    const pace =
      minBytesPerSec === undefined
        ? undefined
        : setInterval(() => {
            const elapsed = Date.now() - started;
            if (elapsed > graceMs && received < ((elapsed - graceMs) / 1000) * minBytesPerSec) {
              tooSlow();
            }
          }, 1_000);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  };
}
