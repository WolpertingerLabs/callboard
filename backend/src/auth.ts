import type { CookieOptions, Request, Response, NextFunction } from "express";
import { getSession, createSession, deleteSession, extendSession, cleanupExpiredSessions, deleteAllSessionsExcept } from "./services/sessions.js";
import { verifyApiToken } from "./services/api-keys.js";
import { verifyPassword, hashPassword, generateSalt, validateNewPassword } from "./utils/password.js";
import { updateEnvFile } from "./utils/env-writer.js";
import { allowlistSubject, arrivedOverHttps, getClientBucket, getClientKey } from "./utils/client-ip.js";
import { isIpAllowed } from "./utils/ip-allowlist.js";
import { readAgentSettings } from "./services/agent-settings.js";
import { createLogger } from "./utils/logger.js";
import { isUnsafeMethod, sameOriginError } from "./utils/same-origin.js";
import { cookieValue } from "./utils/cookies.js";
import { AttemptStore } from "./utils/attempt-store.js";

const log = createLogger("auth");

// ── Password helpers ────────────────────────────────────────────────

/** True when a hashed password is configured. */
export function isPasswordConfigured(): boolean {
  return !!process.env.AUTH_PASSWORD_HASH;
}

/**
 * Verify a submitted password against the configured credential.
 * Uses AUTH_PASSWORD_HASH + AUTH_PASSWORD_SALT with scrypt.
 */
async function verifyConfiguredPassword(password: string): Promise<boolean> {
  const storedHash = process.env.AUTH_PASSWORD_HASH;
  if (!storedHash) return false;
  const salt = process.env.AUTH_PASSWORD_SALT || "";
  return verifyPassword(password, storedHash, salt);
}

// ── Session constants ───────────────────────────────────────────────

const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || "callboard_session";
/**
 * The cookie a session gets when it was established over https. A separate
 * name, not a `Secure` flag on the plain one, because cookies are per host and
 * not per scheme: once https had rolled `callboard_session` into a Secure
 * cookie, plain http on the same hostname could neither send it nor overwrite
 * it, so http login answered `{ok:true}` and stayed logged out for up to the
 * TTL. The `__Secure-` prefix makes the browser refuse this cookie unless it is
 * Secure and set from https.
 */
const SECURE_SESSION_COOKIE_NAME = `__Secure-${SESSION_COOKIE_NAME}`;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// ── Rate limiting ───────────────────────────────────────────────────

const MAX_ATTEMPTS = 3;
const WINDOW_MS = 60 * 1000; // 1 minute
/**
 * Bounded and expiring: an address's entry lives one window, and at the cap the
 * least recently used address is forgotten, never a new one refused, so a flood
 * of addresses cannot lock the operator out. See utils/attempt-store.ts.
 */
export const LOGIN_ATTEMPT_MAX_ENTRIES = 10_000;
const attempts = new AttemptStore({ maxAttempts: MAX_ATTEMPTS, windowMs: WINDOW_MS, maxEntries: LOGIN_ATTEMPT_MAX_ENTRIES });
attempts.startSweeping();

function getClientIp(req: Request): string {
  // Loopback-gated: trusts forwarding headers only from a local reverse proxy,
  // otherwise keys on the direct socket address (local/LAN). See utils/client-ip.ts.
  return getClientKey(req);
}

/**
 * Login's throttle is per client bucket (`addressBucket` in utils/client-ip.ts,
 * shared with the connection cap): a global IPv6 client by its /64, so it
 * cannot buy fresh attempts by rotating its interface id; IPv4, ULA (tailnet),
 * link-local and other local IPv6 per address, so one peer cannot lock out
 * the others on its network.
 */
function checkRateLimit(req: Request): boolean {
  return attempts.hit(getClientBucket(req));
}

/** For tests: how many addresses the login throttle is holding. */
export function loginAttemptEntryCount(): number {
  return attempts.size;
}

// ── Session helpers ─────────────────────────────────────────────────

/** A session cookie the request carried: which of the two names, and its raw value. */
interface SessionCookie {
  name: string;
  /** The raw cookie string; typed `unknown` because getSession, not the parser, validates it. */
  token: unknown;
  /** True for the `__Secure-` cookie: it is always written back Secure, the plain one never is. */
  secure: boolean;
}

/** Every session cookie attribute except its lifetime. */
function sessionCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: "strict", secure, path: "/" };
}

/** The session cookies a request carries, the `__Secure-` one first. */
function presentedSessionCookies(req: Request): SessionCookie[] {
  const presented: SessionCookie[] = [];
  for (const [name, secure] of [
    [SECURE_SESSION_COOKIE_NAME, true],
    [SESSION_COOKIE_NAME, false],
  ] as const) {
    const token: unknown = cookieValue(req, name);
    if (token !== undefined && token !== "") presented.push({ name, token, secure });
  }
  return presented;
}

/**
 * The cookie that authenticates this request: the first presented one whose
 * session is live, so `__Secure-` wins when both are. A dead `__Secure-` cookie
 * falls through to a live plain one rather than shadowing it — that matters on
 * `http://localhost`, which browsers treat as a secure context and so send
 * both. getSession is the whole check (format, ownership, expiry); like it,
 * this throws when the session store cannot be read.
 */
function liveSessionCookie(req: Request): SessionCookie | undefined {
  return presentedSessionCookies(req).find((cookie) => getSession(cookie.token) !== undefined);
}

/**
 * Extend (roll) a session: reset both the server-side expiry and the browser
 * cookie. The cookie is rewritten under the name it arrived with and with that
 * name's `Secure` setting, so rolling never turns a plain cookie Secure (see
 * {@link SECURE_SESSION_COOKIE_NAME}). The store clamps the expiry to the
 * session's absolute lifetime, and the cookie follows the clamped value.
 */
function rollSession(cookie: SessionCookie, res: Response): void {
  const token = cookie.token as string; // live ⇒ a minted 64-hex string
  const now = Date.now();
  const expiresAt = extendSession(token, now + SESSION_TTL_MS);
  if (expiresAt === undefined) return;
  res.cookie(cookie.name, token, { ...sessionCookieOptions(cookie.secure), maxAge: Math.max(0, expiresAt - now) });
}

// Session cleanup on startup. Best-effort: the session store can throw (a
// sessions.json caught mid-write by an outside writer), and at module top level
// that would abort boot. Expired sessions are refused on use regardless.
try {
  cleanupExpiredSessions();
} catch (err) {
  log.warn(`Skipping startup session cleanup: ${(err as Error).message}`);
}

const SESSION_STORE_UNAVAILABLE = "The session store is temporarily unavailable. Try again in a moment.";

// ── Bearer token helpers ────────────────────────────────────────────

/**
 * Extract a `cbk_` API token from the Authorization header, if present.
 * Returns undefined when the header is absent or not a Bearer scheme.
 */
function getBearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return undefined;
  return token;
}

// ── Handlers ────────────────────────────────────────────────────────

export async function loginHandler(req: Request, res: Response) {
  if (!isPasswordConfigured()) {
    return res.status(503).json({ error: "Server misconfigured: no password is set." });
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(req)) {
    return res.status(429).json({ error: "Too many attempts. Try again in a minute." });
  }

  const { password } = req.body;
  // A missing or non-string password is a wrong one. Handed to scrypt it
  // would reject, and Express 5 would answer an HTML 500 (Express 4 never
  // answered at all).
  if (typeof password !== "string") {
    return res.status(401).json({ error: "Invalid password" });
  }
  const valid = await verifyConfiguredPassword(password);
  if (!valid) {
    return res.status(401).json({ error: "Invalid password" });
  }

  // A throw here would reach Express 5's default handler as an HTML 500;
  // answer the 503 the client knows how to show instead.
  let token: string;
  try {
    token = createSession(Date.now() + SESSION_TTL_MS, ip);
  } catch (err) {
    log.warn(`Login could not create a session: ${(err as Error).message}`);
    return res.status(503).json({ error: SESSION_STORE_UNAVAILABLE });
  }

  // Over https (a local TLS proxy — see `arrivedOverHttps`) the session gets the
  // `__Secure-` cookie; over plain http (localhost, LAN, the Vite dev proxy) the
  // plain one, which a browser on http can store.
  const secure = arrivedOverHttps(req);
  res.cookie(secure ? SECURE_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME, token, { ...sessionCookieOptions(secure), maxAge: SESSION_TTL_MS });
  res.json({ ok: true });
}

export function logoutHandler(req: Request, res: Response) {
  // Registered ahead of `requireAuth`, so it applies the same-origin rule
  // itself: otherwise any same-site page could sign the user out.
  const reason = sameOriginError(req);
  if (reason) return refuseCrossOrigin(req, res, reason);
  for (const { token } of presentedSessionCookies(req)) {
    if (typeof token === "string") deleteSession(token);
  }
  // Clear both names. A browser on plain http ignores the Secure clear, but it
  // also never sent (and so is not logged in with) the `__Secure-` cookie.
  res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(false));
  res.clearCookie(SECURE_SESSION_COOKIE_NAME, sessionCookieOptions(true));
  res.json({ ok: true });
}

export function checkAuthHandler(req: Request, res: Response) {
  if (!isPasswordConfigured()) {
    return res.json({ authenticated: false, error: "Server misconfigured: no password is set." });
  }
  // Bearer API keys can validate themselves here too (e.g. a "test
  // connection" button in an external integration).
  const bearerToken = getBearerToken(req);
  if (bearerToken) {
    const apiKey = verifyApiToken(bearerToken);
    return res.json({ authenticated: !!apiKey });
  }

  const cookie = liveSessionCookie(req);
  if (!cookie) return res.json({ authenticated: false });

  // Auto-extend the session when actively checking auth status
  rollSession(cookie, res);

  res.json({ authenticated: true });
}

/**
 * Logged-in sessions only, and checked here rather than by a middleware at the
 * mount so the handler cannot be wired up without it. Bearer keys are refused
 * because this answers "is X the password?" — it is a login, and the
 * `currentPassword` check draws on login's per-client budget for the same
 * reason.
 */
export async function changePasswordHandler(req: Request, res: Response) {
  if (res.locals.authMethod !== "session") return requireSessionAuth(req, res, () => {});

  const { currentPassword, newPassword } = req.body;

  if (typeof currentPassword !== "string" || typeof newPassword !== "string" || !currentPassword || !newPassword) {
    return res.status(400).json({ error: "Both currentPassword and newPassword are required." });
  }

  const strength = validateNewPassword(newPassword);
  if (!strength.valid) {
    return res.status(400).json({ error: strength.error });
  }

  if (!checkRateLimit(req)) {
    return res.status(429).json({ error: "Too many attempts. Try again in a minute." });
  }

  // Verify current password
  const valid = await verifyConfiguredPassword(currentPassword);
  if (!valid) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }

  // Read the session store before committing anything: if it cannot be read
  // now, the other sessions could not be invalidated afterwards either, and
  // refusing here leaves the password unchanged rather than half-applied.
  let currentToken: string | undefined;
  try {
    // getSession loads the store before looking at the token, so this throws
    // when sessions.json is unreadable whatever cookies the request carries.
    getSession("");
    const current = liveSessionCookie(req) ?? presentedSessionCookies(req)[0];
    if (typeof current?.token === "string") currentToken = current.token;
  } catch (err) {
    log.warn(`Password change refused, session store unreadable: ${(err as Error).message}`);
    return res.status(503).json({ error: `${SESSION_STORE_UNAVAILABLE} Your password was not changed.` });
  }

  // Hash the new password
  const salt = generateSalt();
  const hash = await hashPassword(newPassword, salt);

  // Write to .env
  updateEnvFile({
    AUTH_PASSWORD_HASH: hash,
    AUTH_PASSWORD_SALT: salt,
  });

  // Update process.env so the running server uses the new credentials immediately
  process.env.AUTH_PASSWORD_HASH = hash;
  process.env.AUTH_PASSWORD_SALT = salt;

  // Invalidate all sessions except the current one. The store was readable a
  // moment ago; if it fails now the password is already changed, so say exactly
  // that instead of leaving the request unanswered.
  try {
    deleteAllSessionsExcept(currentToken);
  } catch (err) {
    log.error(`Password changed, but other sessions were not invalidated: ${(err as Error).message}`);
    return res.status(500).json({
      error: "Your password was changed, but other sessions could not be signed out. Change it again to sign them out.",
      passwordChanged: true,
    });
  }

  res.json({ ok: true });
}

// ── Middleware ───────────────────────────────────────────────────────

/**
 * The remote-access IP allowlist, as its own middleware — and mounted **before**
 * the login route, which is the whole reason it is separate.
 *
 * It used to be the first block inside {@link requireAuth}, whose comment said
 * it "applies to ALL /api routes (including login), so a non-allowlisted remote
 * client can't even reach the login endpoint". That was false twice over, and
 * neither half was checked by anything:
 *
 * - `app.use("/api", requireAuth)` is registered **after**
 *   `/api/auth/login`, `/api/auth/logout` and `/api/auth/check`, so the
 *   middleware never ran for them at all. Measured against a settings file
 *   allowlisting one address that was not the caller's: `/api/system-info`
 *   returned 403, `/api/auth/login` returned **401** — it had reached the
 *   password check — and `/api/auth/check` returned **200**.
 * - Even had it run, the pass-through below it compared `req.path` against
 *   `"/api/auth/login"`. Under `app.use("/api", …)` Express rewrites the url to
 *   the mount-relative `"/auth/login"`, so that comparison could never match
 *   either.
 *
 * Login is the endpoint an allowlist most exists to protect: it is the one an
 * off-list client can attack without a credential. Per-IP login throttling is
 * not a substitute — behind a loopback proxy every request arrives from
 * loopback and a forwarding header picks the bucket, and a throttle only slows
 * a guesser it does not refuse. That is correct for rate limiting (see
 * `utils/client-ip.ts`) and it is exactly why the address gate has to come
 * first.
 *
 * Loopback and private/LAN clients are never gated, and an empty or absent
 * allowlist means no restriction. See `utils/ip-allowlist.ts`.
 */
export function requireAllowedIp(req: Request, res: Response, next: NextFunction) {
  // `allowlistSubject`, not `getClientKey`, and the difference is a bypass.
  // `getClientKey` takes the HEAD of `X-Forwarded-For`, which a client writes:
  // measured against this gate with an allowlist configured, `X-Forwarded-For:
  // 127.0.0.1, 8.8.8.8` skipped it entirely and `POST /api/auth/login` returned
  // `{"ok":true}` — a session issued to an address the operator had excluded.
  // That header handling is correct for rate-limit buckets and wrong here; see
  // `utils/client-ip.ts` for the rule this uses instead.
  const { address: clientIp, exempt } = allowlistSubject(req);
  if (exempt) return next();

  // `readAgentSettings`, not `getAgentSettings`, and the distinction is the
  // whole of this branch.
  //
  // `getAgentSettings` folds "no file" and "file exists and did not parse"
  // into the same `{ proxyMode: "local" }` — a valid object with
  // `remoteAccessIpAllowlist` absent, which `?? []` turns into the empty
  // list, which `isIpAllowed` reads as **no restriction**. It swallows the
  // error internally, so there was nothing here to catch: a truncated write
  // or a `chmod 000` silently removed an operator's IP restriction. Measured:
  // a request from an off-list public address got 200 against a corrupt
  // settings file that listed a single allowlist entry.
  //
  // A setting whose absence means "allowed" cannot be read through a channel
  // that returns absence on failure. This reads the state explicitly and
  // refuses on `unreadable`, while still treating a genuinely missing file as
  // the documented default of no restriction.
  //
  // The cost is real and is accepted: an operator who reaches this daemon
  // only from off the LAN is locked out until the file is repaired. It is
  // the right way round — the alternative silently drops the restriction —
  // and it is survivable because loopback and LAN clients are never gated at
  // all, so a shell or a browser on the same network still gets in.
  const { settings, state, error } = readAgentSettings();
  if (state === "unreadable") {
    log.error(
      `Refusing remote client ${clientIp}: agent-settings.json exists but could not be read (${error ?? "unknown error"}), so the IP allowlist is unknown`,
    );
    return res.status(403).json({
      error: `Access denied: Callboard's settings file exists but could not be read (${error ?? "unknown error"}), so it cannot tell whether your address is on the allowlist — and it will not assume it is. Fix or remove agent-settings.json from a local or LAN client, which is never gated.`,
    });
  }
  if (!isIpAllowed(clientIp, settings.remoteAccessIpAllowlist ?? [])) {
    return res.status(403).json({ error: "Access denied: your IP is not on the allowlist." });
  }
  next();
}

/**
 * Session / bearer-key authentication for every `/api` route registered after
 * it — which deliberately does not include login, logout or auth-check.
 *
 * Those three are registered earlier in `index.ts` and so never reach this. The
 * pass-through that used to sit here for them was doubly dead (unreachable, and
 * comparing a path that could not match under the mount) and is gone with the
 * allowlist it followed; {@link requireAllowedIp} is what now runs ahead of
 * them.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!isPasswordConfigured()) {
    return res.status(503).json({ error: "Server misconfigured: no password is set." });
  }

  // Bearer API keys are accepted alongside session cookies. When an
  // Authorization header is present it takes precedence — no fallthrough to
  // the cookie, so an invalid/expired key fails loudly instead of silently
  // riding a browser session.
  const bearerToken = getBearerToken(req);
  if (bearerToken) {
    const apiKey = verifyApiToken(bearerToken);
    if (!apiKey) {
      return res.status(401).json({ error: "Invalid or expired API key" });
    }
    res.locals.authMethod = "bearer";
    res.locals.apiKeyId = apiKey.id;
    return next();
  }

  if (presentedSessionCookies(req).length === 0) return res.status(401).json({ error: "Not authenticated" });

  // getSession (inside liveSessionCookie) is the whole check: format, ownership and expiry.
  const cookie = liveSessionCookie(req);
  if (!cookie) return res.status(401).json({ error: "Session expired" });

  // Every state-changing request a cookie session makes must come from this
  // server's own origin; SameSite=Strict only scopes the cookie by site. Here,
  // not as a separate middleware, so no router mounted after `requireAuth` can
  // be wired up without it. Bearer requests returned above, deliberately: see
  // utils/same-origin.ts for why a bearer key is not an ambient credential.
  if (isUnsafeMethod(req.method)) {
    const reason = sameOriginError(req);
    if (reason) return refuseCrossOrigin(req, res, reason);
  }

  // Auto-extend the session on every authenticated request (rolling session)
  rollSession(cookie, res);
  res.locals.authMethod = "session";
  res.locals.chatViewOwner = cookie.token;

  next();
}

/**
 * Guard for routes that manage credentials (e.g. the API-key CRUD routes):
 * only a cookie session — someone who logged in with the password — may use
 * them. A bearer key minting more bearer keys would defeat expiry/revocation.
 */
export function requireSessionAuth(req: Request, res: Response, next: NextFunction) {
  if (res.locals.authMethod !== "session") {
    return res.status(403).json({ error: "This endpoint requires a logged-in session, not an API key." });
  }
  next();
}

/**
 * The same-origin rule the computer-control plane enforces on every mutation,
 * as a pure check so the two places that need it cannot drift: the
 * `requireControlOrigin` middleware on `/api/computer-use/*`, and the
 * computer-control confirmation inside `POST /api/chats/:id/respond`.
 *
 * Returns the refusal message, or undefined when the request is same-origin.
 */
export function controlOriginError(req: Request): string | undefined {
  // The same rule `requireAuth` now applies to every cookie-session mutation
  // (see utils/same-origin.ts). These routes keep their own call because they
  // also run it inside handlers whose decision depends on it.
  return sameOriginError(req) ? "Computer control requires a same-origin browser session." : undefined;
}

/**
 * The 403 a cookie-authenticated mutation gets when it is not same-origin.
 * Logged with the reason (never a cookie) so a reverse proxy that rewrites
 * `Host` is easy to diagnose; see CALLBOARD_TRUSTED_ORIGINS in the README.
 */
function refuseCrossOrigin(req: Request, res: Response, reason: string) {
  log.warn(`Refused ${req.method} ${req.originalUrl.split("?")[0]} from a browser session: ${reason}`);
  return res.status(403).json({
    error: `Refused: this change must come from a Callboard page on this server's own origin, and ${reason}. If Callboard is behind a reverse proxy, see CALLBOARD_TRUSTED_ORIGINS in the README.`,
    code: "cross_origin",
  });
}
