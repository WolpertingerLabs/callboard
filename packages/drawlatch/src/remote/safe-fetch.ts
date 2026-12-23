/**
 * fetch() with redirects followed by hand, under a per-call policy.
 *
 * fetch()'s own `redirect: 'follow'` is unsafe for a request that carries
 * secrets. On a cross-origin hop it strips only `Authorization` and `Cookie`
 * (and `Proxy-Authorization`); every other header — `x-api-key`,
 * `Circle-Token`, `DD-API-KEY`, a caller header with a resolved `${SECRET}` —
 * goes to whatever host the `Location` names, and that host is never checked
 * against anything. An https → http hop goes out in cleartext.
 *
 * Here every hop is checked before it is sent:
 *
 *   - The target must parse, be http(s), and pass `isAllowed` (for proxied
 *     requests, the matched route's `allowedEndpoints`).
 *   - https → http is never followed, same host or not.
 *   - A cross-origin hop (scheme, host, or port differs from the previous
 *     URL) sends only `crossOriginHeaders`. Everything else is dropped. The
 *     one exception is a plain upgrade: same hostname, http on port 80 to
 *     https on port 443, which keeps its headers.
 *   - A cross-origin 307/308 is not followed when `bodyCarriesSecrets` is
 *     set, since it would resend the body as-is.
 *   - Method and body follow the fetch spec: 301/302 turn a POST into a GET,
 *     303 turns anything but GET/HEAD into a GET, and both drop the body and
 *     its content headers; 307/308 resend the method and body unchanged
 *     (bodies are typed to kinds that can be sent twice).
 *   - At most `maxRedirects` hops (default MAX_REDIRECTS).
 *
 * A hop that fails any of these is not an error: the 3xx itself is returned,
 * `Location` and all, and the caller decides what to do with it.
 *
 * Route-credentialed callers pass endpointPolicy() as `isAllowed`, so every
 * hop is checked against the route's allowlist, not just the first URL.
 *
 * Every hop also goes out through the egress guard (egress-guard.ts): the
 * host is resolved by drawlatch, every address it resolves to must be allowed
 * by `egress` (public addresses only, unless the connector opted in), and the
 * connection is pinned to the addresses checked. A refused connection rejects
 * with EgressBlockedError, whose message names no host or address.
 */

import { findEgressBlocked, guardedFetch, PUBLIC_ONLY, type EgressPolicy } from './egress-guard.js';
import { isEndpointAllowed, pathHasDotSegment } from './url-policy.js';

/**
 * Default hop limit. Lower than fetch()'s 20: the APIs drawlatch proxies
 * redirect once or twice (a moved endpoint, a pre-signed download), and each
 * extra hop is another chance to end up somewhere unexpected.
 */
export const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Headers describing the request body, dropped when a redirect drops the body. */
const BODY_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
]);

export interface SafeFetchOptions {
  method: string;
  headers: Record<string, string>;
  /**
   * Only kinds fetch() can send twice, so a 307/308 can always resend it. A
   * stream would be consumed by the first send.
   */
  body?: string | FormData | Uint8Array<ArrayBuffer>;
  signal?: AbortSignal;
  /** Whether a redirect target may be requested at all. Checked on every hop. */
  isAllowed: (url: URL) => boolean;
  /** The only headers sent on and after a cross-origin hop. Default: none. */
  crossOriginHeaders?: Record<string, string>;
  /**
   * The body has secrets substituted into it. A 307/308 to another origin
   * would resend it there, so such a redirect is returned instead.
   */
  bodyCarriesSecrets?: boolean;
  /** Hop limit. 0 never follows: every 3xx comes straight back. */
  maxRedirects?: number;
  /**
   * Which addresses the connection may reach (see egress-guard.ts). Default:
   * public addresses only. Pass the route's policy (egressPolicyFor) for a
   * route-credentialed request.
   */
  egress?: EgressPolicy;
  /**
   * fetch() to use, for tests only: it replaces the egress-guarded fetch, so
   * the egress policy is not applied. Defaults to guardedFetch.
   */
  fetchImpl?: typeof fetch;
  /**
   * Rethrow a fetch() rejection as a FetchFailedError, which describes the
   * failure without quoting the request's URL, headers or body. For callers that log or report the
   * error as-is (listeners, trigger dispatch). The proxy leaves this off: it
   * scrubs and classifies the original error itself.
   */
  redactErrors?: boolean;
}

export interface SafeFetchResult {
  response: Response;
  /** URL of the request that produced `response`. */
  url: string;
  /** Number of redirects followed to get there. */
  redirects: number;
}

/** Whether two URLs share scheme, host, and port. */
export function isSameOrigin(a: URL, b: URL): boolean {
  return a.origin === b.origin;
}

/**
 * Whether a hop from `from` to `to` may keep its headers: same origin, or the
 * same hostname upgraded from http on port 80 to https on port 443. `URL`
 * normalizes a default port to '', so explicit `:80` / `:443` count too. Any
 * other port change is cross-origin.
 */
export function keepsHeaders(from: URL, to: URL): boolean {
  if (isSameOrigin(from, to)) return true;
  return (
    from.protocol === 'http:' &&
    to.protocol === 'https:' &&
    from.hostname === to.hostname &&
    from.port === '' &&
    to.port === ''
  );
}

/** An `isAllowed` policy for fixed, non-caller URLs: stay on the first URL's origin. */
export function sameOriginAs(url: string): (target: URL) => boolean {
  const origin = new URL(url);
  return (target) => isSameOrigin(origin, target);
}

/**
 * The redirect policy for a request on a connection route: every hop must
 * pass the checks the first URL had to (normalizeOutboundUrl). Its path may
 * have no dot segment in any form pathHasDotSegment counts: URL parsing
 * resolves a literal `..` or `%2e%2e`, but `..%2F` and `..%5C` survive it and
 * an upstream that decodes them would route elsewhere. And it must match the
 * route's `allowedEndpoints`, inclusions and `!` exclusions alike. With
 * `sameOriginAs`, every hop must also stay on that URL's origin.
 *
 * One policy for every route-credentialed request — the proxy
 * (executeProxyRequest), polls, webhook lifecycle requests, and Slack's
 * apps.connections.open — so a same-origin redirect can't reach a path the
 * route excludes. A hop the policy refuses is never sent: safeFetch returns
 * the 3xx instead, so no credential goes to it.
 */
export function endpointPolicy(
  allowedEndpoints: string[],
  opts: { sameOriginAs?: string } = {},
): (target: URL) => boolean {
  const origin = opts.sameOriginAs !== undefined ? new URL(opts.sameOriginAs) : undefined;
  return (target) =>
    (origin === undefined || isSameOrigin(origin, target)) &&
    !pathHasDotSegment(target.href) &&
    isEndpointAllowed(target.href, allowedEndpoints);
}

/**
 * A fetch() rejection with nothing request-derived in it.
 *
 * undici's messages can quote the request: `Failed to parse URL from <url>`,
 * an invalid header *value*, and the like, and the real reason often sits on
 * `cause`. The URL, headers and body are the resolved forms, so they can
 * carry secrets. The message here keeps each error's name and message down
 * the cause chain (`TypeError: fetch failed ← Error: connect ECONNREFUSED
 * 127.0.0.1:443`), with the request URL, every http(s) URL, and every request
 * header value and string body cut out, and drops the chain itself. `name`
 * is the top-level error's, so `TimeoutError` / `AbortError` checks still
 * work.
 */
export class FetchFailedError extends Error {
  constructor(err: unknown, request: RequestParts) {
    super(`request failed: ${describeFetchError(err, request)}`);
    this.name = err instanceof Error ? err.name : 'FetchFailedError';
  }
}

/** The parts of a request a fetch error message may quote. */
export interface RequestParts {
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

const REDACTED = '[redacted]';
/** Longest message kept per error, after redaction. */
const MAX_ERROR_PART = 300;

/** Each error in the cause chain as `name: message`, request parts cut out. */
export function describeFetchError(err: unknown, request: RequestParts): string {
  // Longest first, so a value that contains another is cut whole.
  const literals = [
    request.url,
    ...Object.values(request.headers),
    // `Bearer <token>`: the credential alone, too.
    ...Object.values(request.headers).map((v) => v.slice(v.lastIndexOf(' ') + 1)),
    ...(typeof request.body === 'string' ? [request.body] : []),
  ]
    .filter((v) => v.length >= 4)
    .sort((a, b) => b.length - a.length);
  const redact = (text: string): string => {
    let out = text;
    for (const literal of literals) out = out.split(literal).join(REDACTED);
    out = out.replace(/\bhttps?:\/\/[^\s"'<>]*/gi, '[url]');
    return out.length > MAX_ERROR_PART ? `${out.slice(0, MAX_ERROR_PART)}…` : out;
  };

  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let e: unknown = err, depth = 0; depth < 4 && !seen.has(e); depth++) {
    seen.add(e);
    if (!(e instanceof Error)) {
      if (depth === 0) parts.push(redact(String(e)));
      break;
    }
    const name = /^[A-Za-z]{1,64}$/.test(e.name) ? e.name : 'Error';
    parts.push(e.message ? `${name}: ${redact(e.message)}` : name);
    e = e.cause;
  }
  return parts.join(' ← ');
}

/**
 * Where a redirect response may be followed to, or null when it must be
 * returned as-is: no or unparseable `Location`, a non-http(s) target, an
 * https → http downgrade, or a target `isAllowed` rejects.
 */
export function redirectTarget(
  location: string | null,
  current: URL,
  isAllowed: (url: URL) => boolean,
): URL | null {
  if (!location) return null;
  let target: URL;
  try {
    target = new URL(location, current);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
  if (current.protocol === 'https:' && target.protocol === 'http:') return null;
  return isAllowed(target) ? target : null;
}

// ── Capped body reads ───────────────────────────────────────────────────────

/**
 * A response body passed its byte limit. The read was stopped and the stream
 * cancelled, which closes the upstream connection. Fixed text: it names the
 * limit only, never the URL or anything from the body.
 */
export class ResponseTooLargeError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`response too large: the upstream body exceeds the ${limit}-byte limit`);
    this.name = 'ResponseTooLargeError';
    this.limit = limit;
  }
}

/** Content codings fetch() decodes. A declared length is the encoded size. */
function isEncoded(response: Response): boolean {
  const coding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();
  return coding !== '' && coding !== 'identity';
}

/**
 * Read a response body, at most `maxBytes` of it.
 *
 * The one reader for every upstream body drawlatch reads (proxy, polls,
 * webhook lifecycle, Slack connect, OAuth2 token endpoints, trigger errors).
 * fetch() hands over the body already decoded, so what is counted is the
 * decoded size: a small gzip or brotli body that inflates past the limit is
 * stopped at the limit, and the decoder never runs ahead of this reader by
 * more than its own buffer. An unencoded `Content-Length` over the limit is
 * refused before anything is read.
 *
 * On overflow the stream is cancelled, which makes undici destroy the
 * socket, and ResponseTooLargeError is thrown. A read error (the request's
 * signal firing mid-body, a reset) propagates as it is, so callers that
 * classify timeouts keep working.
 */
export async function readBodyCapped(response: Response, maxBytes: number): Promise<Buffer> {
  if (!isEncoded(response)) {
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ResponseTooLargeError(maxBytes);
    }
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Drop what was read before waiting on the cancel.
        chunks.length = 0;
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** readBodyCapped(), decoded as `text()` decodes: UTF-8, a leading BOM
 *  dropped, invalid sequences as U+FFFD. */
export async function readTextCapped(response: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBodyCapped(response, maxBytes));
}

/** readTextCapped(), parsed as JSON. Throws a SyntaxError as `json()` does,
 *  but without quoting the body: listener errors reach logs and agents. */
export async function readJsonCapped(response: Response, maxBytes: number): Promise<unknown> {
  const text = await readTextCapped(response, maxBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SyntaxError('The response body is not valid JSON');
  }
}

/**
 * Error-body text for a log line: capped at `maxBytes`, and never throws (an
 * oversized or unreadable body gives a fixed placeholder).
 */
export async function readErrorText(response: Response, maxBytes: number): Promise<string> {
  try {
    return await readTextCapped(response, maxBytes);
  } catch (err) {
    return err instanceof ResponseTooLargeError ? '(body too large to show)' : '';
  }
}

export async function safeFetch(url: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  // An unparseable URL still goes to fetch(), which rejects it with its own
  // error — callers already handle (and scrub) that one.
  let current = URL.canParse(url) ? new URL(url) : null;
  let currentHref = url;
  let method = options.method;
  let headers = options.headers;
  let body = options.body;
  let redirects = 0;
  const egress = options.egress ?? PUBLIC_ONLY;
  const doFetch: (url: string, init: RequestInit) => Promise<Response> =
    options.fetchImpl ?? ((input, init) => guardedFetch(input, init, egress));

  for (;;) {
    let response: Response;
    try {
      response = await doFetch(currentHref, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: options.signal,
      });
    } catch (err) {
      // A refused address: its own message names no host, address, or secret.
      const blocked = findEgressBlocked(err);
      if (blocked) throw blocked;
      if (options.redactErrors) {
        throw new FetchFailedError(err, { url: currentHref, headers, body });
      }
      throw err;
    }

    if (!current || !REDIRECT_STATUSES.has(response.status) || redirects >= maxRedirects) {
      return { response, url: currentHref, redirects };
    }

    const target = redirectTarget(response.headers.get('location'), current, options.isAllowed);
    if (!target) return { response, url: currentHref, redirects };

    // Per fetch: 303 makes anything but GET/HEAD a GET; 301/302 do the same to POST.
    const upper = method.toUpperCase();
    const toGet =
      (response.status === 303 && upper !== 'GET' && upper !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && upper === 'POST');
    const sameSite = keepsHeaders(current, target);
    if (!toGet && !sameSite && options.bodyCarriesSecrets && body !== undefined) {
      return { response, url: currentHref, redirects };
    }
    let nextHeaders = sameSite ? headers : (options.crossOriginHeaders ?? {});
    if (toGet) {
      method = 'GET';
      body = undefined;
      nextHeaders = Object.fromEntries(
        Object.entries(nextHeaders).filter(([k]) => !BODY_HEADERS.has(k.toLowerCase())),
      );
    }

    // Free the connection; the redirect's own body is never read.
    await response.body?.cancel().catch(() => undefined);

    headers = nextHeaders;
    current = target;
    currentHref = target.href;
    redirects++;
  }
}
