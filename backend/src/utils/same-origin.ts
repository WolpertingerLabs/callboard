/**
 * The same-origin rule for every state-changing request a browser session
 * makes. `requireAuth` applies it to each cookie-authenticated POST, PUT,
 * PATCH and DELETE under `/api`, and `logoutHandler` to logout.
 *
 * Why the session cookie's `SameSite=Strict` is not enough: SameSite is scoped
 * by *site* (scheme plus registrable domain), not by origin. Another port on
 * the same host, or a sibling subdomain, is same-site, so the browser attaches
 * the cookie to a form it submits here. No CORS grant is needed for that, and
 * the absence of one only stops the page *reading* the answer. A body-less
 * POST, or one with a `text/plain` or `multipart/form-data` body, is a "simple"
 * request and never preflights.
 *
 * The rule, all of which must hold:
 *
 * 1. `Sec-Fetch-Site`, when the browser sends it, is `same-origin` or `none`.
 *    The browser computes it from the full origin (scheme, host and port), and
 *    a page cannot set it, so on current browsers this alone is exact.
 *    `same-site` is refused: it is precisely the case SameSite lets through.
 * 2. The request names its origin: the `Origin` header, or, only when that is
 *    absent, the origin of `Referer` (the app sends `Referrer-Policy:
 *    same-origin`, so a same-origin Referer survives). An opaque `null`, a
 *    non-http(s) scheme, or neither header is refused.
 * 3. That origin is this server's own: its host and port equal `Host` (or, from
 *    a loopback socket only, the last `X-Forwarded-Host`), and its scheme is
 *    the scheme the request arrived over: https when `arrivedOverHttps` (a
 *    loopback terminator's `X-Forwarded-Proto`), otherwise http. One leniency:
 *    an https origin on a plain connection, which is what a TLS terminator
 *    that does not announce itself produces, is accepted when the browser sent
 *    `Sec-Fetch-Site: same-origin`, which it computes with the scheme. Without
 *    it (older browsers) the scheme must match. Or the origin is
 *    listed exactly in `CALLBOARD_TRUSTED_ORIGINS`.
 *
 * Bearer (`cbk_`) requests are not checked, deliberately. A bearer key is not
 * an ambient credential: a browser never attaches an `Authorization` header on
 * its own, and a cross-origin page can only set one through a CORS preflight,
 * which this server never grants. When the header is present `requireAuth`
 * authenticates by it alone, never falling back to the cookie, so a forged
 * request cannot borrow the session that way either.
 */
import type { Request } from "express";
import { arrivedOverHttps, isLoopback } from "./client-ip.js";
import { TRUSTED_ORIGINS_ENV } from "./paths.js";

/** Methods that never change state. Everything else is checked. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isUnsafeMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

export interface ParsedTrustedOrigins {
  /** Normalised (`URL.origin`) exact origins. */
  accepted: string[];
  /** Entries dropped, with why. */
  rejected: { entry: string; reason: string }[];
}

/**
 * Parse `CALLBOARD_TRUSTED_ORIGINS`: comma- or whitespace-separated exact
 * origins (`https://callboard.example.com`, `http://10.0.0.5:8080`). Scheme,
 * host and an optional port only: no wildcard, path, query, fragment or
 * credentials, and never `null`. A trailing `/` is tolerated, since it names
 * the same origin.
 */
export function parseTrustedOrigins(raw: string): ParsedTrustedOrigins {
  const accepted: string[] = [];
  const rejected: { entry: string; reason: string }[] = [];
  for (const entry of raw.split(/[\s,]+/).filter(Boolean)) {
    const reason = trustedOriginProblem(entry);
    if (reason) {
      rejected.push({ entry, reason });
      continue;
    }
    const origin = new URL(entry).origin;
    if (!accepted.includes(origin)) accepted.push(origin);
  }
  return { accepted, rejected };
}

function trustedOriginProblem(entry: string): string | undefined {
  if (entry.toLowerCase() === "null") return "an opaque origin can never be trusted";
  if (entry.includes("*")) return "wildcards are not supported; list each origin exactly";
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "only http and https origins are supported";
  if (url.username || url.password) return "an origin has no credentials";
  // `URL.origin` drops a path, query or fragment silently; refuse them so an
  // entry means exactly what it says.
  if (url.pathname !== "/" || url.search || url.hash || /[?#]/.test(entry)) return "an origin has no path, query or fragment";
  return undefined;
}

const parsedFromEnv = parseTrustedOrigins(TRUSTED_ORIGINS_ENV);

/** The trusted origins the daemon started with. Never re-read. */
export const TRUSTED_ORIGINS: ReadonlySet<string> = new Set(parsedFromEnv.accepted);

/** Say at boot what `CALLBOARD_TRUSTED_ORIGINS` was taken to mean. */
export function reportTrustedOrigins(log: { info: (msg: string) => void; warn: (msg: string) => void }): void {
  for (const { entry, reason } of parsedFromEnv.rejected) {
    log.warn(`CALLBOARD_TRUSTED_ORIGINS: ignoring ${JSON.stringify(entry)}: ${reason}`);
  }
  if (parsedFromEnv.accepted.length > 0) {
    log.info(`CALLBOARD_TRUSTED_ORIGINS: browser writes are also accepted from ${parsedFromEnv.accepted.join(", ")}`);
  }
}

/** The last entry of a comma-separated header: the one the nearest proxy appended. */
function lastEntry(value: string | undefined): string | undefined {
  const entries = (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return entries[entries.length - 1];
}

/** The origin the browser says the request came from: Origin, else Referer's. */
function claimedOrigin(req: Request): { origin?: URL; error?: string } {
  const origin = req.get("origin");
  const source = origin ?? req.get("referer");
  if (source === undefined || source === "") return { error: "it carried neither an Origin nor a Referer header" };
  if (source === "null") return { error: "it came from an opaque (null) origin" };
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return { error: `its ${origin === undefined ? "Referer" : "Origin"} header is not a valid URL` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { error: `its origin has the unsupported scheme ${url.protocol}` };
  return { origin: url };
}

/** `host[:port]` as a URL with `protocol` would normalise it, or undefined if it cannot be one. */
function normaliseHost(protocol: string, host: string | undefined): string | undefined {
  if (!host) return undefined;
  try {
    const url = new URL(`${protocol}//${host}`);
    // A Host header is an authority, nothing more.
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return undefined;
    return url.host;
  } catch {
    return undefined;
  }
}

/**
 * Why this request is not a same-origin browser request, or undefined when it
 * is. Pure apart from reading the request; see the module comment for the rule.
 */
export function sameOriginError(req: Request, trusted: ReadonlySet<string> = TRUSTED_ORIGINS): string | undefined {
  const site = req.get("sec-fetch-site");
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    // A fixed label, never the header's own bytes, in the log and the reply.
    const label = site === "same-site" || site === "cross-site" ? site : "unrecognised";
    return `the browser reported it as sent from another origin (Sec-Fetch-Site: ${label})`;
  }

  const { origin, error } = claimedOrigin(req);
  if (!origin) return error;
  if (trusted.has(origin.origin)) return undefined;

  const hosts = [normaliseHost(origin.protocol, req.get("host"))];
  if (isLoopback(req.socket?.remoteAddress)) hosts.push(normaliseHost(origin.protocol, lastEntry(req.get("x-forwarded-host"))));
  if (!hosts.includes(origin.host)) return `its origin ${origin.origin} is not this server's`;

  if (arrivedOverHttps(req)) {
    if (origin.protocol !== "https:") return `its origin ${origin.origin} is plain http, but this request arrived over https`;
  } else if (origin.protocol === "https:" && site !== "same-origin") {
    // A plain connection: an https page reaches it only through a TLS
    // terminator that did not say so. Accepted only when the browser's own
    // `Sec-Fetch-Site: same-origin` (exact on scheme) vouches for it; without
    // that (an older browser, or `none`) the scheme has to match what this
    // daemon saw.
    return `its origin ${origin.origin} is https, but this request arrived over plain http (a TLS proxy in front should send X-Forwarded-Proto: https)`;
  }
  return undefined;
}
