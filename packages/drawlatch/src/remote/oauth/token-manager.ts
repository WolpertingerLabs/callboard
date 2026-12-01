/**
 * Generic in-memory OAuth2 token manager (the daemon's token boundary).
 *
 * Owns access-token acquisition, caching, single-flight refresh, and
 * refresh-token rotation for any route carrying an {@link OAuth2Config}
 * declaration. Nothing here is provider-specific: behaviour is driven by the
 * declarative config.
 *
 * Ported from PR #26 (Card 2). Hardened for drawlatch's withheld-secret model:
 *
 *   - **Cache identity.** A token is cached under the full identity it was
 *     minted for (caller, connection, grant, token URL, client auth, a
 *     fingerprint of the credentials, the requested scopes), never just
 *     (connection, caller). Rotating a refresh token or changing scopes changes
 *     the key, so a stale token is never served.
 *   - **Rotation** is stored per (credential fingerprint, canonical token
 *     URL): a rotated refresh token is only ever sent back to the endpoint
 *     that issued it, and never outlives the configured one it replaced.
 *     Callers holding the same credential share it, since the provider
 *     treats them as one token family. The same key serializes refresh_token
 *     requests (see `credentialQueue`).
 *   - **Scopes** are sent on every grant. The granted `scope` must be a subset
 *     of what was requested, and must be present when `verifyGrantedScopes`
 *     (default: on whenever scopes are set). Anything else is refused and not
 *     cached: fail closed.
 *   - **Transport.** The token endpoint is called through safeFetch with no
 *     redirects, a fixed timeout (OAUTH2_TOKEN_TIMEOUT_MS) and a response-body
 *     cap (OAUTH2_TOKEN_RESPONSE_MAX_BYTES).
 *   - **Errors** carry only the connection alias, HTTP status, a recognised
 *     OAuth2 error code, and a fixed hint. Terminal failures are remembered
 *     for OAUTH2_TERMINAL_BACKOFF_MS per identity.
 *
 * Secret-boundary invariants (HARD, non-negotiable):
 *   - Access tokens, client secrets, and refresh tokens are NEVER logged.
 *   - They NEVER appear in thrown error messages.
 *   - They are NEVER serialized into any return value beyond the access token
 *     the caller explicitly asks for.
 *   - State is memory-only; nothing is persisted to disk. A rotated refresh
 *     token lives only for the lifetime of this process.
 */

import crypto from 'node:crypto';

import {
  DEFAULT_OAUTH2_REFRESH_SKEW_MS,
  MIN_SCRUBBED_SECRET_LENGTH,
  OAUTH2_MIN_REMINT_INTERVAL_MS,
  OAUTH2_ROTATED_TOKEN_IDLE_MS,
  OAUTH2_TERMINAL_BACKOFF_MS,
  OAUTH2_TOKEN_RESPONSE_MAX_BYTES,
  OAUTH2_TOKEN_TIMEOUT_MS,
  type OAuth2Config,
} from '../../shared/config.js';
import { createLogger } from '../../shared/logger.js';
import { findEgressBlocked, PUBLIC_ONLY, type EgressPolicy } from '../../shared/egress-policy.js';
import { readTextCapped, ResponseTooLargeError, safeFetch } from '../safe-fetch.js';
import {
  INVALID_SERVICE_ACCOUNT_KEY_MESSAGE,
  JWT_BEARER_GRANT_TYPE,
  parseServiceAccountKey,
  serviceAccountKeyFingerprint,
  signJwtAssertion,
  type ParsedServiceAccountKey,
} from './google-jwt.js';

const log = createLogger('oauth');

// ── Injected collaborators ──────────────────────────────────────────────────

/**
 * Resolve a secret *name* to its value, or `undefined` if unset. The request
 * path passes `(name) => route.secrets[name]`; the TokenManager never touches
 * process.env or the config loader itself.
 */
export type SecretResolver = (secretName: string) => string | undefined;

/** Injected `fetch`, for tests: replaces the egress-guarded fetch (see safeFetch). */
export type FetchFn = typeof fetch;

/** Injected clock returning epoch milliseconds (defaults to `Date.now`). */
export type ClockFn = () => number;

export interface TokenManagerOptions {
  /** HTTP client, for tests. Defaults to safeFetch's egress-guarded fetch. */
  fetchImpl?: FetchFn;
  /** Epoch-ms clock. Defaults to `Date.now`. */
  now?: ClockFn;
}

/** Who a token is for. Both fields are required: there is no shared slot. */
export interface TokenKey {
  /** Connection alias (e.g. "acme"). */
  connection: string;
  /** Caller alias the token is scoped to. */
  caller: string;
}

export interface GetAccessTokenOptions {
  /**
   * Mint a new token even if a cached one is still valid: the request path
   * and poller pass the token an API just answered 401 to. Single-flight-safe:
   * a forced refresh that finds one already in flight joins it.
   *
   * A 401 is agent-triggerable (any allowlisted URL that answers 401 will
   * do), so the force is skipped, and the cached token returned, when the
   * cached token is no longer `rejectedToken` (someone already re-minted) or
   * was minted less than OAUTH2_MIN_REMINT_INTERVAL_MS ago. The caller
   * compares the result with the token it sent to decide whether to resend.
   */
  forceRefresh?: boolean;
  /** The token that got the 401. See forceRefresh. */
  rejectedToken?: string;
  /**
   * How long this caller is willing to wait (ms). Capped at
   * OAUTH2_TOKEN_TIMEOUT_MS. Only this caller stops waiting when it runs out:
   * the shared token-endpoint request keeps running for anyone else joined
   * to it, under its own OAUTH2_TOKEN_TIMEOUT_MS ceiling.
   */
  timeoutMs?: number;
  /**
   * Which addresses the token endpoint may resolve to: the route's
   * egressPolicyFor(allowPrivateNetwork). Default: public only. The policy
   * of whichever request starts a refresh applies to it; every request for one
   * connection carries the same one.
   */
  egress?: EgressPolicy;
}

/** A minted token plus what the provider says it covers. */
export interface OAuth2Token {
  accessToken: string;
  /** Epoch-ms at which the token was minted. */
  mintedAt: number;
  /** Absolute epoch-ms at which the token hard-expires. */
  expiresAt: number;
  /** Scopes the token endpoint reported granting, sorted. Absent when it
   *  reported none (and verification was off). With no scopes requested,
   *  anything may be granted, so only scopes safe to name are listed (see
   *  reportableScope()). */
  grantedScopes?: string[];
  /** Requested scopes the provider did not grant (fewer is allowed). */
  missingScopes?: string[];
}

// ── Errors ────────────────────────────────────────────────────────────────

/**
 * OAuth2 error codes recognised in a token-endpoint error body. Only these are
 * ever reported: an unrecognised `error` value is provider-controlled text and
 * is not echoed. Each maps to a fixed hint. All are terminal: retrying the
 * same request with the same credentials will fail the same way.
 */
const TERMINAL_ERROR_HINTS: Record<string, string> = {
  invalid_grant: 'the refresh token or grant is expired, revoked, or invalid; re-authorize',
  invalid_scope: 'the requested scopes exceed what this credential was granted',
  invalid_client: 'the client ID or client secret is wrong, or client authentication failed',
  unauthorized_client: 'this client is not authorized to use this grant type',
  access_denied: 'the authorization server denied the request',
  admin_policy_enforced: 'an administrator policy blocks this client or scope',
  invalid_rapt: 'the account requires re-authentication (reauth proof token); re-authorize',
};

/** Hints that read differently for a service-account (`jwt_bearer`) grant. */
const JWT_BEARER_ERROR_HINTS: Record<string, string> = {
  invalid_grant:
    'the assertion was rejected: the key is revoked or deleted, the subject is not a user in ' +
    "the domain, or the daemon's clock is off",
  unauthorized_client:
    'the service account is not authorized for domain-wide delegation in the Admin console ' +
    '(or this grant needs a subject)',
  access_denied:
    'the requested scopes are not authorized for this client ID in the Admin console ' +
    '(domain-wide delegation)',
};

function errorHint(code: string, grant: OAuth2Config['grant']): string {
  // Own properties only: `toString` must not resolve to Object.prototype's.
  if (grant === 'jwt_bearer' && Object.hasOwn(JWT_BEARER_ERROR_HINTS, code)) {
    return JWT_BEARER_ERROR_HINTS[code];
  }
  return Object.hasOwn(TERMINAL_ERROR_HINTS, code)
    ? TERMINAL_ERROR_HINTS[code]
    : 'unrecognised error';
}

/** Base class for every token failure. Carries no secret material. */
export class OAuth2Error extends Error {
  /** Whether retrying with the same credentials can succeed. */
  readonly terminal: boolean;
  /** HTTP status from the token endpoint, when there was one. */
  readonly status?: number;
  /** A recognised OAuth2 error code (see TERMINAL_ERROR_HINTS), when present. */
  readonly oauth2Error?: string;
  constructor(
    message: string,
    opts: { terminal: boolean; status?: number; oauth2Error?: string } = { terminal: false },
  ) {
    super(message);
    this.name = 'OAuth2Error';
    this.terminal = opts.terminal;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.oauth2Error !== undefined) this.oauth2Error = opts.oauth2Error;
  }
}

/**
 * Terminal failure: the token endpoint rejected the grant with a recognised
 * error code (`invalid_grant`, `invalid_client`, …), or granted scopes this
 * connection may not hold. Do not retry; an admin has to act. Remembered for
 * OAUTH2_TERMINAL_BACKOFF_MS so callers don't hammer the endpoint.
 */
export class OAuth2TerminalError extends OAuth2Error {
  constructor(message: string, opts: { status?: number; oauth2Error?: string } = {}) {
    super(message, { ...opts, terminal: true });
    this.name = 'OAuth2TerminalError';
  }
}

/** Terminal `invalid_grant`: the refresh token is dead (revoked, expired, rotated away). */
export class OAuth2InvalidGrantError extends OAuth2TerminalError {
  constructor(connection: string, status = 400, hint = TERMINAL_ERROR_HINTS.invalid_grant) {
    super(`OAuth2 token request failed for connection "${connection}": invalid_grant (${hint})`, {
      status,
      oauth2Error: 'invalid_grant',
    });
    this.name = 'OAuth2InvalidGrantError';
  }
}

/** The token endpoint granted scopes outside the requested set, or none at all. */
export class OAuth2ScopeError extends OAuth2TerminalError {
  /** Granted scopes outside the requested set that are safe to name, when
   *  that is the reason (see reportableScope()). Scope names only. */
  readonly extraScopes?: string[];
  /** How many more granted scopes outside the requested set were left
   *  unnamed because they could not be shown to be plain scope names. */
  readonly hiddenExtraScopes?: number;

  constructor(message: string, extraScopes?: string[], hiddenExtraScopes?: number) {
    super(message);
    this.name = 'OAuth2ScopeError';
    if (extraScopes !== undefined) this.extraScopes = extraScopes;
    if (hiddenExtraScopes) this.hiddenExtraScopes = hiddenExtraScopes;
  }
}

/** What a granted scope may look like to be named in an error. Wide enough
 *  for every real scope format (`repo`, `read:user`, `channels:history`,
 *  `https://www.googleapis.com/auth/drive.readonly`), and short. */
const REPORTABLE_SCOPE = /^[A-Za-z0-9._:/-]{1,128}$/;

/** Whether `a` and `b` share any run of MIN_SCRUBBED_SECRET_LENGTH characters. */
function sharesRun(a: string, b: string): boolean {
  const k = MIN_SCRUBBED_SECRET_LENGTH;
  if (a.length < k || b.length < k) return false;
  for (let i = 0; i + k <= a.length; i++) {
    if (b.includes(a.slice(i, i + k))) return true;
  }
  return false;
}

/**
 * Whether a granted scope the endpoint wasn't asked for may be named in an
 * error. The `scope` field is provider-controlled text, and errors reach the
 * agent and the logs, so a token endpoint (malicious, or one that echoes its
 * input) could otherwise hand back the client secret or refresh token it was
 * sent. A scope is named only when it matches REPORTABLE_SCOPE and shares no
 * run of characters with any credential sent in the request; the others are
 * only counted.
 */
function reportableScope(scope: string, sent: readonly string[]): boolean {
  return REPORTABLE_SCOPE.test(scope) && !sent.some((secret) => sharesRun(scope, secret));
}

/**
 * Transient failure: a non-2xx without a recognised error code, a network
 * error, a timeout, a malformed response, or a missing secret. No internal
 * retry loop.
 */
export class OAuth2RefreshError extends OAuth2Error {
  constructor(connection: string, status?: number, reason?: string) {
    super(
      `OAuth2 token request failed for connection "${connection}"` +
        (status !== undefined ? ` (HTTP ${status})` : '') +
        (reason ? `: ${reason}` : status === undefined ? ' (network error)' : ''),
      { terminal: false, ...(status !== undefined && { status }) },
    );
    this.name = 'OAuth2RefreshError';
  }
}

// ── Internal state ──────────────────────────────────────────────────────────

interface CacheEntry {
  token: OAuth2Token;
}

interface TerminalEntry {
  until: number;
  error: OAuth2TerminalError;
}

/** Everything a token request needs, with secrets already looked up. */
interface PreparedRequest {
  cacheKey: string;
  /**
   * Keys rotation state and the refresh queue: the credential and the
   * canonical token URL. Caller, connection and scopes are deliberately left
   * out: everything that shares a refresh token at one endpoint shares its
   * rotation, or a rotating provider would see the spent token reused and
   * revoke the family.
   */
  rotationKey: string;
  /** refresh_token / client_credentials only. */
  clientId?: string;
  clientSecret?: string;
  /** The refresh token as configured (before any rotation). */
  configuredRefreshToken?: string;
  /** jwt_bearer only: the parsed service-account key. */
  serviceAccount?: ParsedServiceAccountKey;
  requestedScopes: string[];
  verifyScopes: boolean;
  /** Configured refresh skew (ms), before the per-token clamp. */
  skewMs: number;
}

/** A rotated refresh token and when it was last used. */
interface RotatedEntry {
  refreshToken: string;
  usedAt: number;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * The token endpoint as an identity: scheme and host lower-cased, default
 * port dropped, dot segments resolved, fragment dropped (WHATWG URL
 * serialization). The query stays: it is part of what the request is sent to.
 * An unparseable URL (config validation should prevent one) is kept verbatim.
 */
export function canonicalTokenUrl(tokenUrl: string): string {
  try {
    const u = new URL(tokenUrl);
    return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
  } catch {
    return tokenUrl;
  }
}

/** Sorted, de-duplicated scope list. */
export function normalizeScopes(scopes: readonly string[] | undefined): string[] {
  return [...new Set(scopes ?? [])].sort();
}

// ── TokenManager ────────────────────────────────────────────────────────────

export class TokenManager {
  private readonly fetchImpl: FetchFn | undefined;
  private readonly now: ClockFn;

  /** Cached tokens keyed by full identity (see prepare()). */
  private readonly cache = new Map<string, CacheEntry>();
  /** In-flight refresh promises keyed identically — the single-flight latch. */
  private readonly inFlight = new Map<string, Promise<OAuth2Token>>();
  /** Rotated refresh tokens keyed by rotationKey (credential, token URL). */
  private readonly rotated = new Map<string, RotatedEntry>();
  /**
   * Tail of the queue of refresh_token requests per rotationKey.
   * Single-flight is per full identity, but several identities (two callers,
   * two connections, two scope sets at one endpoint) can share one refresh
   * token. With a provider that rotates, two concurrent requests would
   * both send the same refresh token and the loser would get invalid_grant
   * (or, with reuse detection, revoke the whole token family). So
   * refresh_token requests for one rotationKey go one at a time, each reading
   * the latest rotation. Different endpoints never wait on each other, and
   * never see each other's rotation.
   */
  private readonly credentialQueue = new Map<string, Promise<void>>();
  /** Recent terminal failures keyed by full identity. */
  private readonly terminal = new Map<string, TerminalEntry>();
  /** Parsed service-account keys keyed by a hash of the secret value, so a
   *  key is imported once rather than on every request. */
  private readonly parsedKeys = new Map<string, ParsedServiceAccountKey>();

  constructor(options: TokenManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Return a valid token for this identity, minting one if needed.
   *
   * Valid means `now + skew < expiresAt`, where skew is `refreshSkewMs`
   * clamped to half the token's lifetime. On a miss (cold, expired, or a
   * `forceRefresh` that isn't skipped) one token-endpoint request is made;
   * concurrent callers for the same identity share it.
   *
   * @throws OAuth2TerminalError (incl. OAuth2InvalidGrantError,
   *   OAuth2ScopeError) — do not retry.
   * @throws OAuth2RefreshError on transient failures.
   */
  async getToken(
    key: TokenKey,
    oauth2: OAuth2Config,
    resolveSecret: SecretResolver,
    options: GetAccessTokenOptions = {},
  ): Promise<OAuth2Token> {
    if (!key.connection || !key.caller) {
      // Two unidentified callers must never share a slot.
      throw new OAuth2RefreshError(key.connection || '(unnamed)', undefined, 'no caller identity');
    }
    const prepared = this.prepare(key, oauth2, resolveSecret);
    const { cacheKey } = prepared;
    this.sweep();

    const blocked = this.terminal.get(cacheKey);
    if (blocked) throw blocked.error;

    const cached = this.cache.get(cacheKey);
    if (cached && this.isValid(cached, prepared)) {
      if (!options.forceRefresh) return cached.token;
      const alreadyReplaced =
        options.rejectedToken !== undefined && cached.token.accessToken !== options.rejectedToken;
      const tooRecent = this.now() - cached.token.mintedAt < OAUTH2_MIN_REMINT_INTERVAL_MS;
      if (alreadyReplaced || tooRecent) return cached.token;
    }

    let flight = this.inFlight.get(cacheKey);
    if (!flight) {
      flight = this.refreshAndCache(key, oauth2, prepared, options.egress ?? PUBLIC_ONLY)
        .catch((err: unknown) => {
          // Anything that isn't one of ours is unexpected; its message could
          // carry the request, so it is replaced, never passed through.
          if (err instanceof OAuth2Error) throw err;
          throw new OAuth2RefreshError(key.connection, undefined, 'unexpected error');
        })
        .finally(() => {
          this.inFlight.delete(cacheKey);
        });
      // Every waiter may give up on its own deadline; keep an abandoned
      // flight's rejection from surfacing as unhandled.
      flight.catch(() => undefined);
      this.inFlight.set(cacheKey, flight);
    }

    const wait = Math.min(options.timeoutMs ?? OAUTH2_TOKEN_TIMEOUT_MS, OAUTH2_TOKEN_TIMEOUT_MS);
    return this.raceDeadline(flight, wait, key.connection);
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * Whether a cached token is still usable. The skew is clamped to half the
   * token's lifetime: a provider issuing 5-minute tokens against the default
   * 5-minute skew would otherwise make every request mint.
   */
  private isValid(entry: CacheEntry, p: PreparedRequest): boolean {
    const lifetime = entry.token.expiresAt - entry.token.mintedAt;
    const skew = Math.min(p.skewMs, lifetime / 2);
    return this.now() + skew < entry.token.expiresAt;
  }

  /** Drop expired tokens, lapsed terminal backoffs, and idle rotated tokens. */
  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.cache) if (v.token.expiresAt <= now) this.cache.delete(k);
    for (const [k, v] of this.terminal) if (v.until <= now) this.terminal.delete(k);
    for (const [k, v] of this.rotated) {
      if (now - v.usedAt > OAUTH2_ROTATED_TOKEN_IDLE_MS) this.rotated.delete(k);
    }
  }

  /** Per-(caller, connection) prefix of every cache key. */
  private static ownerPrefix(key: TokenKey): string {
    return `${sha256(JSON.stringify([key.caller, key.connection]))}:`;
  }

  /** Run `fn` after every earlier queued call for `queueKey` has settled. */
  private async queued<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.credentialQueue.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    this.credentialQueue.set(queueKey, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.credentialQueue.get(queueKey) === tail) this.credentialQueue.delete(queueKey);
    }
  }

  /** Look up secrets and compute the cache identity. */
  private prepare(
    key: TokenKey,
    oauth2: OAuth2Config,
    resolveSecret: SecretResolver,
  ): PreparedRequest {
    let clientId: string | undefined;
    let clientSecret: string | undefined;
    let configuredRefreshToken: string | undefined;
    let serviceAccount: ParsedServiceAccountKey | undefined;
    let credential: string;
    if (oauth2.grant === 'jwt_bearer') {
      serviceAccount = this.serviceAccountKey(
        resolveSecret,
        oauth2.secretRefs.serviceAccountKey,
        key.connection,
      );
      credential = serviceAccountKeyFingerprint(serviceAccount);
    } else {
      clientId = this.requireSecret(resolveSecret, oauth2.secretRefs.clientId, key.connection);
      clientSecret = this.requireSecret(
        resolveSecret,
        oauth2.secretRefs.clientSecret,
        key.connection,
      );
      if (oauth2.grant === 'refresh_token') {
        configuredRefreshToken = this.requireSecret(
          resolveSecret,
          oauth2.secretRefs.refreshToken,
          key.connection,
        );
      }
      credential = sha256(
        oauth2.grant === 'refresh_token'
          ? `refresh_token\0${clientId}\0${configuredRefreshToken}\0${clientSecret}`
          : `client_credentials\0${clientId}\0${clientSecret}`,
      );
    }
    const requestedScopes = normalizeScopes(oauth2.scopes);
    // jwt_bearer: the scopes are bound by the signed assertion, and the
    // response may omit them. Reported scopes are still checked, and an extra
    // one is refused.
    const verifyScopes =
      oauth2.verifyGrantedScopes ?? (oauth2.grant !== 'jwt_bearer' && requestedScopes.length > 0);
    const skewMs = oauth2.refreshSkewMs ?? DEFAULT_OAUTH2_REFRESH_SKEW_MS;
    // Everything that changes which token is acceptable is part of the key,
    // so changing it never serves a token minted under the old settings.
    const identity = JSON.stringify([
      oauth2.grant,
      oauth2.tokenUrl,
      oauth2.clientAuth,
      credential,
      requestedScopes.join(' '),
      verifyScopes,
      skewMs,
      oauth2.subject ?? null,
    ]);
    return {
      cacheKey: TokenManager.ownerPrefix(key) + sha256(identity),
      rotationKey: sha256(
        JSON.stringify([oauth2.grant, credential, canonicalTokenUrl(oauth2.tokenUrl)]),
      ),
      ...(clientId !== undefined && { clientId }),
      ...(clientSecret !== undefined && { clientSecret }),
      ...(configuredRefreshToken !== undefined && { configuredRefreshToken }),
      ...(serviceAccount !== undefined && { serviceAccount }),
      requestedScopes,
      verifyScopes,
      skewMs,
    };
  }

  /** Resolve with `flight`, or reject once this caller's own wait runs out. */
  private raceDeadline<T>(flight: Promise<T>, waitMs: number, connection: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new OAuth2RefreshError(
            connection,
            undefined,
            `the token endpoint did not answer within ${waitMs}ms`,
          ),
        );
      }, waitMs);
      flight.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          // The cast is what satisfies prefer-promise-reject-errors; typescript-eslint >= 8.61
          // calls it unnecessary because reject() takes `any`.
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
          reject(e as Error);
        },
      );
    });
  }

  private async refreshAndCache(
    key: TokenKey,
    oauth2: OAuth2Config,
    p: PreparedRequest,
    egress: EgressPolicy,
  ): Promise<OAuth2Token> {
    if (oauth2.grant !== 'refresh_token') return this.requestToken(key, oauth2, p, egress);
    // Read the rotation only once the queue reaches this request, after any
    // earlier request for this rotation key has stored its result. (Queueing
    // makes "the rotation changed during the call" impossible within this
    // process, so there is no retry-on-invalid_grant path.)
    return this.queued(p.rotationKey, () =>
      this.requestToken(key, oauth2, p, egress, this.currentRefreshToken(p)),
    );
  }

  /** The refresh token to send: the latest rotation, else the configured one. */
  private currentRefreshToken(p: PreparedRequest): string {
    const entry = this.rotated.get(p.rotationKey);
    if (entry) {
      entry.usedAt = this.now();
      return entry.refreshToken;
    }
    return p.configuredRefreshToken!;
  }

  /** One token-endpoint request. */
  private async requestToken(
    key: TokenKey,
    oauth2: OAuth2Config,
    p: PreparedRequest,
    egress: EgressPolicy,
    refreshToken?: string,
  ): Promise<OAuth2Token> {
    const body = new URLSearchParams();
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    if (oauth2.grant === 'jwt_bearer') {
      // The scopes and subject ride in the signed assertion; `aud` is the
      // route's tokenUrl, never the key file's token_uri.
      body.set('grant_type', JWT_BEARER_GRANT_TYPE);
      body.set(
        'assertion',
        signJwtAssertion(p.serviceAccount!, {
          scope: p.requestedScopes.join(' '),
          aud: oauth2.tokenUrl,
          ...(oauth2.subject !== undefined && { sub: oauth2.subject }),
          nowSec: this.now() / 1000,
        }),
      );
    } else {
      body.set('grant_type', oauth2.grant);
      if (oauth2.grant === 'refresh_token') body.set('refresh_token', refreshToken!);
      if (p.requestedScopes.length > 0) body.set('scope', p.requestedScopes.join(' '));
    }

    if (oauth2.grant === 'jwt_bearer') {
      // No client authentication beyond the assertion.
    } else if (oauth2.clientAuth === 'basic') {
      // Raw `id:secret`, as most clients send it. (RFC 6749 §2.3.1 asks for
      // form-encoding each part first, which many providers don't decode.)
      const basic = Buffer.from(`${p.clientId!}:${p.clientSecret!}`).toString('base64');
      headers.Authorization = `Basic ${basic}`;
    } else {
      body.set('client_id', p.clientId!);
      body.set('client_secret', p.clientSecret!);
    }

    // Every credential value this request carries, so a scope echoing one
    // is never named in an error (see reportableScope()).
    const sent = [
      ...[...body.entries()]
        .filter(([name]) => name !== 'grant_type' && name !== 'scope')
        .map(([, value]) => value),
      ...(Object.hasOwn(headers, 'Authorization') ? [headers.Authorization] : []),
      ...(p.clientSecret !== undefined ? [p.clientSecret] : []),
    ];

    log.debug(`Requesting access token for ${key.connection} (caller ${key.caller})`);

    let resp: Response;
    try {
      ({ response: resp } = await safeFetch(oauth2.tokenUrl, {
        method: 'POST',
        headers,
        body: body.toString(),
        signal: AbortSignal.timeout(OAUTH2_TOKEN_TIMEOUT_MS),
        // A token endpoint that redirects is not followed: the request carries
        // client credentials, and the token URL is fixed admin config.
        isAllowed: () => false,
        maxRedirects: 0,
        egress,
        ...(this.fetchImpl && { fetchImpl: this.fetchImpl }),
      }));
    } catch (err) {
      // Never surface the underlying error: it may carry the request.
      const timedOut =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      // EgressBlockedError's message is fixed text, naming no host or address.
      const blocked = findEgressBlocked(err);
      throw new OAuth2RefreshError(
        key.connection,
        undefined,
        blocked
          ? blocked.message
          : timedOut
            ? `the token endpoint did not answer within ${OAUTH2_TOKEN_TIMEOUT_MS}ms`
            : '',
      );
    }

    const text = await this.readCapped(resp, key.connection);

    if (!resp.ok) {
      const error = this.classifyErrorResponse(resp.status, text, key.connection, oauth2.grant);
      if (error.terminal) {
        this.terminal.set(p.cacheKey, {
          until: this.now() + OAUTH2_TERMINAL_BACKOFF_MS,
          error: error,
        });
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new OAuth2RefreshError(key.connection, resp.status, 'response is not JSON');
    }

    let token: OAuth2Token;
    try {
      token = this.buildToken(parsed, p, key.connection, resp.status, sent);
    } catch (err) {
      if (err instanceof OAuth2TerminalError) {
        this.terminal.set(p.cacheKey, {
          until: this.now() + OAUTH2_TERMINAL_BACKOFF_MS,
          error: err,
        });
      }
      throw err;
    }

    // Rotation: keep a returned refresh token for this credential and
    // endpoint only.
    if (oauth2.grant === 'refresh_token') {
      const returned = (parsed as Record<string, unknown>).refresh_token;
      if (typeof returned === 'string' && returned.length > 0) {
        this.rotated.set(p.rotationKey, { refreshToken: returned, usedAt: this.now() });
      }
    }

    this.cache.set(p.cacheKey, { token });
    return token;
  }

  /** Read at most OAUTH2_TOKEN_RESPONSE_MAX_BYTES of the body as text. */
  private async readCapped(resp: Response, connection: string): Promise<string> {
    const max = OAUTH2_TOKEN_RESPONSE_MAX_BYTES;
    try {
      return await readTextCapped(resp, max);
    } catch (err) {
      if (err instanceof ResponseTooLargeError) {
        throw new OAuth2RefreshError(connection, resp.status, `response exceeds ${max} bytes`);
      }
      throw new OAuth2RefreshError(connection, resp.status, 'response body could not be read');
    }
  }

  /**
   * Map a non-2xx token response to an error. Reads the body only for a
   * recognised `error` code (or Google's `error_subtype: invalid_rapt`); the
   * body itself is never included — it can echo submitted credentials.
   */
  private classifyErrorResponse(
    status: number,
    text: string,
    connection: string,
    grant: OAuth2Config['grant'],
  ): OAuth2Error {
    let code: string | undefined;
    try {
      const data = JSON.parse(text) as { error?: unknown; error_subtype?: unknown };
      if (data.error_subtype === 'invalid_rapt') code = 'invalid_rapt';
      // Own properties only: `in` would accept inherited keys such as
      // `toString`, and put a native function's source into the message.
      else if (typeof data.error === 'string' && Object.hasOwn(TERMINAL_ERROR_HINTS, data.error)) {
        code = data.error;
      }
    } catch {
      code = undefined;
    }
    if (code === 'invalid_grant') {
      return new OAuth2InvalidGrantError(connection, status, errorHint(code, grant));
    }
    if (code) {
      return new OAuth2TerminalError(
        `OAuth2 token request failed for connection "${connection}" (HTTP ${status}): ${code} ` +
          `(${errorHint(code, grant)})`,
        { status, oauth2Error: code },
      );
    }
    return new OAuth2RefreshError(connection, status);
  }

  /** Validate a successful token response, including the granted scopes. */
  private buildToken(
    parsed: unknown,
    p: PreparedRequest,
    connection: string,
    status: number,
    sent: readonly string[],
  ): OAuth2Token {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new OAuth2RefreshError(connection, status, 'response is not a JSON object');
    }
    const data = parsed as Record<string, unknown>;

    const accessToken = data.access_token;
    if (typeof accessToken !== 'string' || accessToken.length === 0) {
      throw new OAuth2RefreshError(connection, status, 'response has no access_token');
    }
    // The token goes into a header; a CR/LF/NUL would be rejected by fetch()
    // with the value echoed in the error.
    if (/[\r\n\0]/.test(accessToken)) {
      throw new OAuth2RefreshError(connection, status, 'access_token is not a valid header value');
    }
    const tokenType = data.token_type;
    if (
      tokenType !== undefined &&
      (typeof tokenType !== 'string' || !/^bearer$/i.test(tokenType))
    ) {
      throw new OAuth2RefreshError(connection, status, 'token_type is not Bearer');
    }
    const expiresIn =
      typeof data.expires_in === 'string' ? Number(data.expires_in) : data.expires_in;
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new OAuth2RefreshError(connection, status, 'response has no usable expires_in');
    }

    // Scope check. RFC 6749 §5.1 lets a server omit `scope` when it equals
    // the request, but that is exactly the case we cannot tell apart from
    // "ignored the scope parameter and returned the full grant", so with
    // verification on, a missing scope is refused.
    let granted: string[] | undefined;
    if (typeof data.scope === 'string') {
      granted = normalizeScopes(data.scope.split(/\s+/).filter(Boolean));
    } else if (Array.isArray(data.scope) && data.scope.every((s) => typeof s === 'string')) {
      granted = normalizeScopes(data.scope);
    }

    let missingScopes: string[] | undefined;
    if (p.verifyScopes && !granted) {
      throw new OAuth2ScopeError(
        `OAuth2 token for connection "${connection}" refused: the token endpoint did not ` +
          'report which scopes it granted, so they cannot be verified',
      );
    }
    // A granted scope outside the request is refused whether or not
    // verification is on: verifyGrantedScopes only tolerates a missing field.
    if (granted && p.requestedScopes.length > 0) {
      const requested = new Set(p.requestedScopes);
      const extra = granted.filter((s) => !requested.has(s));
      if (extra.length > 0) {
        const shown = extra.filter((s) => reportableScope(s, sent));
        const hidden = extra.length - shown.length;
        const listed = [...shown, ...(hidden > 0 ? [`${hidden} not shown`] : [])].join(', ');
        throw new OAuth2ScopeError(
          `OAuth2 token for connection "${connection}" refused: the token endpoint granted ` +
            `scopes broader than this connection allows (${listed}). Mint a ` +
            "dedicated refresh token with exactly the connection's scopes.",
          shown,
          hidden,
        );
      }
      const grantedSet = new Set(granted);
      const missing = p.requestedScopes.filter((s) => !grantedSet.has(s));
      if (missing.length > 0) missingScopes = missing;
    }

    const mintedAt = this.now();
    return {
      accessToken,
      mintedAt,
      expiresAt: mintedAt + expiresIn * 1000,
      ...(granted && {
        grantedScopes: granted.filter(
          (s) => p.requestedScopes.includes(s) || reportableScope(s, sent),
        ),
      }),
      ...(missingScopes && { missingScopes }),
    };
  }

  /**
   * Resolve and parse a service-account key secret. A malformed key is a
   * fixed-message error naming only the secret; parsed keys are memoized by
   * a hash of the value.
   */
  private serviceAccountKey(
    resolveSecret: SecretResolver,
    name: string | undefined,
    connection: string,
  ): ParsedServiceAccountKey {
    const raw = this.requireSecret(resolveSecret, name, connection);
    const memoKey = sha256(raw);
    const memo = this.parsedKeys.get(memoKey);
    if (memo) return memo;
    let parsed: ParsedServiceAccountKey;
    try {
      parsed = parseServiceAccountKey(raw);
    } catch {
      throw new OAuth2RefreshError(
        connection,
        undefined,
        `secret ${name ?? '(unnamed)'} is ${INVALID_SERVICE_ACCOUNT_KEY_MESSAGE}`,
      );
    }
    // A handful of keys per daemon at most; bound it anyway.
    if (this.parsedKeys.size >= 64) this.parsedKeys.clear();
    this.parsedKeys.set(memoKey, parsed);
    return parsed;
  }

  /** Resolve a required secret by name; a transient (misconfiguration) error if missing. */
  private requireSecret(
    resolveSecret: SecretResolver,
    name: string | undefined,
    connection: string,
  ): string {
    const value = name ? resolveSecret(name) : undefined;
    if (value === undefined || value === '') {
      // The secret *name* is config, not a value, so it is safe to report.
      throw new OAuth2RefreshError(
        connection,
        undefined,
        `secret ${name ?? '(unnamed)'} is not set for this caller`,
      );
    }
    return value;
  }
}
