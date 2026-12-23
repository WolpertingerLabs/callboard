/**
 * Canonical MCP tool implementations — the single source of truth.
 *
 * These handlers implement every proxy/management tool drawlatch exposes:
 *   http_request, list_routes, poll_events, wait_for_events, ingest_logs,
 *   ingestor_status,
 *   test_connection, test_ingestor, control_listener,
 *   list_listener_configs, resolve_listener_options,
 *   get/set_listener_params, list/delete_listener_instance,
 *   list_connection_templates, set_connection_enabled,
 *   set_secrets, get_secret_status.
 *
 * Consumed by:
 *   - The remote secure server's `/request` dispatch (src/remote/server.ts)
 *   - The password-gated admin API (src/remote/admin-mutations.ts)
 *
 * Pure in the sense that handlers take `routes` + `context` as input rather
 * than reading global session state. The only side effects are the outbound
 * fetch() and config/.env writes (which mirror what the live daemon does).
 */

import {
  callerMaySelfManage,
  loadRemoteConfig,
  saveRemoteConfig,
  resolvePlaceholders,
  scrubSecrets,
  scrubSecretsDeep,
  compileSecretScrubber,
  signerOnlySecretNames,
  isDaemonSignedRoute,
  previousSecretValues,
  substitutableSecrets,
  templateSecrets,
  withheldSecretValues,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  MAX_OUTBOUND_TIMEOUT_MS,
  OAUTH2_TOKEN_TIMEOUT_MS,
  resolveResponseLimit,
  type CallerConfig,
  type IngestorOverrides,
  type NamedTestConnection,
  type RemoteServerConfig,
  type ResolvedRoute,
  type Route,
} from '../shared/config.js';
import {
  callerOptionalSecrets,
  callerRequiredSecrets,
  listConnectionTemplates,
  loadConnection,
} from '../shared/connections.js';
import { googleCredentialRoutes, googleLevelScopes, googleScopeLabel } from '../shared/google.js';
import { assertSafeConnectionKey, assertSafeInstanceId, ownEntry } from '../shared/safe-keys.js';
import { isSecretSetForCaller, setCallerSecrets } from '../shared/env-utils.js';
import { connectionUnavailableMessage, isReferenceLike } from '../shared/op-reference.js';
import {
  SIGV4_RESERVED_HEADERS,
  SIGV4_RESERVED_QUERY_PARAMS,
  signProxyRequest,
} from './aws-sigv4.js';
import { ingestLogs } from './audit-log.js';
import {
  OAUTH2_ACCESS_TOKEN_PLACEHOLDER,
  OAUTH2_RESERVED_HEADERS,
  OAUTH2_RESERVED_QUERY_PARAMS,
  isOAuth2Route,
  oauth2Authorize,
  type OAuth2AuthResult,
  type OAuth2Route,
} from './oauth/authenticate.js';
import { OAuth2Error, OAuth2ScopeError } from './oauth/token-manager.js';
import type { IngestorManager } from './ingestors/index.js';
import { listenerDisabled } from './ingestors/listener-disabled.js';
import {
  instanceCeilingRefusal,
  invalidListenerParams,
  oversizedParams,
  resolveListenerLimits,
} from './ingestors/listener-limits.js';
import { shadowedParams } from './ingestors/listener-fields.js';
import { egressPolicyFor } from '../shared/egress-policy.js';
import { endpointPolicy, readTextCapped, safeFetch } from './safe-fetch.js';
import { assertNoControlChars, isEndpointAllowed, normalizeOutboundUrl } from './url-policy.js';
import { waitForEvents } from './wait-for-events.js';
import {
  projectListenerDefaults,
  projectListenerFields,
  projectListenerParams,
  withListenerSecretScrub,
  withoutRedactedMarkers,
} from './listener-redaction.js';
import {
  cancelRequest,
  createItem,
  deleteItem,
  listItems,
  listOwnRequests,
  requestAccess,
  revealItem,
  updateItem,
} from './vault/service.js';
import {
  assertVaultNotInOrigin,
  assertVaultUnchanged,
  emptyVaultResolution,
  hasVaultToken,
  recordCrossCallerUse,
  resolveVaultTokens,
  substitutePlaceholders,
  type VaultResolution,
  type VaultSource,
} from './vault/placeholders.js';

// ── Endpoint matching ────────────────────────────────────────────────────────

// The URL policy lives in url-policy.ts (the poll ingestor shares it).
export { isEndpointAllowed, normalizeOutboundUrl, pathHasDotSegment } from './url-policy.js';

/**
 * Find the first route whose allowedEndpoints match the given URL.
 * Routes with empty allowedEndpoints match nothing.
 */
export function matchRoute(url: string, routes: ResolvedRoute[]): ResolvedRoute | null {
  for (const route of routes) {
    if (route.allowedEndpoints.length > 0 && isEndpointAllowed(url, route.allowedEndpoints)) {
      return route;
    }
  }
  return null;
}

// ── Outbound timeouts ──────────────────────────────────────────────────────

/**
 * The outbound (remote → upstream) half of drawlatch's nested deadline chain.
 * The constants themselves live in shared/config.ts, which both sides of the
 * proxy import; see the block comment there for the ordering invariant.
 *
 * Re-exported here because this module is where callers reach when they reason
 * about the outbound leg.
 */
export { DEFAULT_OUTBOUND_TIMEOUT_MS, MAX_OUTBOUND_TIMEOUT_MS } from '../shared/config.js';

/** True only for a finite, strictly positive number (rejects 0, NaN, Infinity). */
function isUsableTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Resolve the connection's outbound ceiling in milliseconds — the deadline the
 * matched route permits, before the local proxy's own budget is applied.
 *
 * Precedence:
 *   1. `requested` — the caller's per-request `timeoutMs`, clamped to the
 *      route's `requestTimeoutMs` when the route sets one, otherwise to
 *      MAX_OUTBOUND_TIMEOUT_MS.
 *   2. `routeTimeout` — the connection's own default (itself clamped to
 *      MAX_OUTBOUND_TIMEOUT_MS).
 *   3. DEFAULT_OUTBOUND_TIMEOUT_MS.
 *
 * The two levels treat malformed input differently, on purpose:
 *
 *   - A malformed `requested` (0, negative, NaN, Infinity, non-number) means
 *     "not specified" and degrades to the next fallback.
 *   - A malformed `routeTimeout` fails **closed** to
 *     DEFAULT_OUTBOUND_TIMEOUT_MS. Route templates are hand-written JSON, so
 *     `"requestTimeoutMs": "45000"` is a plausible typo; treating it as absent
 *     would *remove* the connection's ceiling and jump straight to
 *     MAX_OUTBOUND_TIMEOUT_MS — silently widening the very bound the template
 *     author was trying to impose. Only `undefined` means "no ceiling set".
 */
export function resolveOutboundTimeout(requested: unknown, routeTimeout: unknown): number {
  let routeCeiling: number | undefined;
  if (routeTimeout === undefined) {
    routeCeiling = undefined;
  } else if (isUsableTimeout(routeTimeout)) {
    routeCeiling = Math.min(routeTimeout, MAX_OUTBOUND_TIMEOUT_MS);
  } else {
    routeCeiling = DEFAULT_OUTBOUND_TIMEOUT_MS;
  }

  if (!isUsableTimeout(requested)) {
    return routeCeiling ?? DEFAULT_OUTBOUND_TIMEOUT_MS;
  }

  return Math.min(requested, routeCeiling ?? MAX_OUTBOUND_TIMEOUT_MS);
}

/**
 * Apply the local proxy's outbound budget on top of the connection ceiling.
 *
 * `budgetMs` is the window the local proxy actually armed its own socket for,
 * minus its slack — see `outboundBudgetMs` on ProxyRequest. An **absent** or
 * malformed budget means "no clamp", never zero: two real callers arrive
 * without one (the password-gated admin API, and an older local proxy talking
 * to a newer remote). Guarded explicitly rather than with `??` because
 * `Math.min(ceiling, undefined - slack)` is silently NaN, which
 * `AbortSignal.timeout()` then rejects outright.
 */
export function applyOutboundBudget(ceiling: number, budgetMs: unknown): number {
  return isUsableTimeout(budgetMs) ? Math.min(ceiling, budgetMs) : ceiling;
}

/** Why an outbound fetch failed, when the failure was a deadline of some kind. */
type TimeoutKind =
  /** Our own AbortSignal fired — the deadline drawlatch armed. */
  | 'deadline'
  /** undici gave up before the upstream accepted the TCP/TLS connection. */
  | 'connect'
  /** undici's own headers/body timeout fired before ours did. */
  | 'upstream-stalled';

/**
 * Classify an abort/timeout rejection from fetch().
 *
 * Node surfaces our own `AbortSignal.timeout()` as a DOMException named
 * "TimeoutError" (or "AbortError"), sometimes re-wrapped in a TypeError whose
 * `cause` carries the original. undici's *internal* deadlines are different
 * animals: they arrive as a bare `TypeError: fetch failed` / `TypeError:
 * terminated` whose cause carries a `UND_ERR_*_TIMEOUT` code, and a plain
 * name check returns false for them, so they escape the timeout handler
 * entirely. undici's default `connectTimeout` is 10s — below our own 25s
 * default — so this is not a corner case.
 *
 * "The upstream never accepted our connection" is a different failure from
 * "our deadline fired", and the caller needs to tell them apart, so they get
 * distinct messages.
 */
function classifyTimeout(err: unknown): TimeoutKind | null {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) {
    const code: unknown = (e as { code?: unknown }).code;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'deadline';
    if (e.name === 'ConnectTimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'connect';
    if (
      e.name === 'HeadersTimeoutError' ||
      e.name === 'BodyTimeoutError' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'UND_ERR_BODY_TIMEOUT'
    ) {
      return 'upstream-stalled';
    }
  }
  return null;
}

// ── Secret hygiene in error messages ───────────────────────────────────────

/**
 * Whether any message in an error's `cause` chain carries a resolved secret.
 *
 * Checked separately from scrubbing because a clean top-level message can sit
 * above a leaking cause — `TypeError: fetch failed` is undici's usual wrapper.
 * Depth-capped and cycle-safe: `err.cause = err` is a legal construction.
 */
function leaksSecret(err: Error, secrets: Record<string, string>): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) {
    if (scrubSecrets(e.message, secrets) !== e.message) return true;
    if (e.cause === e) break;
  }
  return false;
}

/**
 * `err`, or a fresh Error with its message scrubbed when any message in its
 * cause chain carries one of `secrets`. A new Error rather than a mutation:
 * `message` is not writable on every error subclass Node throws. The chain
 * matters, not just the top level: undici reports `TypeError: fetch failed`
 * with the real reason on `cause`, so a clean top-level message can sit above
 * a leaking one. In-process hosts importing this module log the error object
 * directly, which prints `[cause]`. Rethrowing as a fresh Error drops the
 * chain, which is the point.
 */
function scrubbedError(err: unknown, secrets: Record<string, string>): unknown {
  if (!(err instanceof Error) || !leaksSecret(err, secrets)) return err;
  const message = scrubSecrets(err.message, secrets);
  if (err instanceof OAuth2Error) {
    // Same class and fields (`terminal`, `status`, `oauth2Error`, …), so
    // callers that branch on them still can; the message, stack and cause
    // are not carried over.
    const clone = Object.create(Object.getPrototypeOf(err) as object) as OAuth2Error;
    for (const [key, value] of Object.entries(err)) {
      if (key !== 'cause') Object.defineProperty(clone, key, { value, enumerable: true });
    }
    Object.defineProperty(clone, 'message', { value: message, writable: true });
    Object.defineProperty(clone, 'stack', { value: `${err.name}: ${message}`, writable: true });
    return clone;
  }
  return new Error(message);
}

/** Secret names a route withholds from caller-supplied strings, split by why. */
interface WithheldNames {
  /** Consumed by drawlatch's own auth machinery (AWS SigV4 signing keys,
   *  OAuth2 client credentials and refresh token). */
  signerOnly: Set<string>;
  /** Which auth mode owns `signerOnly`, for the error message. */
  signerMode?: 'sigv4' | 'oauth2';
  /** Every other withheld secret: ones the route's headers inject, the webhook
   *  `signatureSecret`, the route's `withheldSecrets`, and any secret whose
   *  value contains one of those. */
  withheld: Set<string>;
}

/**
 * Reject `text` if it references a secret the route withholds from
 * substitution. Failing loudly beats sending the literal placeholder: the
 * caller learns why, and nothing leaves the daemon. The daemon log names the
 * connection too, so an operator whose custom connector relied on the old
 * behaviour can find it (and the `placeholderSecrets` escape hatch).
 */
function assertNoWithheldSecrets(
  text: string,
  names: WithheldNames,
  where: string,
  connection: string | undefined,
): void {
  if (names.signerOnly.size === 0 && names.withheld.size === 0) return;
  for (const match of text.matchAll(/\$\{(\w+)\}/g)) {
    const name = match[1];
    if (names.signerOnly.has(name)) {
      throw new Error(
        names.signerMode === 'oauth2'
          ? `${where} references \${${name}}, an OAuth2 credential of this route. ` +
              'drawlatch uses it only for OAuth2 token minting and never substitutes it ' +
              'into URLs, headers, or bodies; the minted access token is injected for you.'
          : `${where} references \${${name}}, a signing credential of this AWS SigV4 route. ` +
              'Signing credentials are only used to sign requests and are never substituted ' +
              'into URLs, headers, or bodies.',
      );
    }
    if (names.withheld.has(name)) {
      console.error(
        `[tool-dispatch] Rejected a request on connection "${connection ?? '?'}": ` +
          `it references withheld secret \${${name}}. If this connection's API needs it ` +
          "in the URL or body, list it in the connector's placeholderSecrets.",
      );
      throw new Error(
        `${where} references \${${name}}, a secret this connection withholds from requests. ` +
          'Withheld secrets (withheldSecretNames in list_routes) are used by the connection ' +
          'itself, for example injected through its own headers or used to verify webhooks, ' +
          'and are never substituted into request URLs, headers, or bodies, where an ' +
          'upstream could echo the value back. Remove the placeholder; if the connection ' +
          'injects it, the request is already authenticated.',
      );
    }
  }
}

/** Header values fetch() rejects — and echoes back in full when it does. */
const INVALID_HEADER_VALUE = /[\r\n\0]/;

// ── Proxy request execution ────────────────────────────────────────────────

/** A file attachment transmitted as base64 data through the encrypted channel. */
export interface FileAttachment {
  /** Form field name (e.g., "files[0]", "file", "attachment") */
  field: string;
  /** Base64-encoded file content */
  data: string;
  /** Filename for the upload */
  filename: string;
  /** MIME type (e.g., "image/png", "application/pdf") */
  contentType: string;
}

export interface ProxyRequestInput {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** File attachments — triggers multipart/form-data encoding */
  files?: FileAttachment[];
  /** Form field name for the JSON body part (default: "payload_json") */
  bodyFieldName?: string;
  /** Deadline (ms) for the outbound fetch to the upstream API. Clamped to the
   *  matched route's `requestTimeoutMs` when it sets one. Omitted = use the
   *  route's default, else DEFAULT_OUTBOUND_TIMEOUT_MS. */
  timeoutMs?: number;
}

export interface ProxyRequestResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: unknown;
  /** Final URL, present only when redirects were followed. */
  url?: string;
  /** Extra guidance from drawlatch, e.g. which OAuth2 scopes a 403'd token carries. */
  hint?: string;
}

/**
 * Headers that may follow a redirect to another origin. Content negotiation
 * only; credentials, connection identifiers (Twitch `Client-Id`), and every
 * other route or caller header stay behind. Listing what may go, rather than
 * what may not, means a new secret-bearing header name is safe by default.
 */
const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-language',
  'content-type',
  'user-agent',
]);

/**
 * The subset of outbound headers sent on a cross-origin redirect hop: names on
 * CROSS_ORIGIN_SAFE_HEADERS whose value contains none of the route's secret
 * values (a caller can write `Accept: ${TOKEN}`). Every secret is checked,
 * however short — dropping a harmless header beats sending a secret.
 */
function crossOriginSafeHeaders(
  headers: Record<string, string>,
  secrets: Record<string, string>,
): Record<string, string> {
  const values = Object.values(secrets).filter((v) => typeof v === 'string' && v.length > 0);
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([k, v]) =>
        CROSS_ORIGIN_SAFE_HEADERS.has(k.toLowerCase()) && !values.some((s) => v.includes(s)),
    ),
  );
}

/**
 * Core proxy request execution — route matching, secret injection, and fetch.
 *
 * Pure in the sense that it takes routes as input rather than reading global
 * state. The only side effect is the outbound fetch().
 *
 * `outboundBudgetMs` is the ceiling the *local proxy* can actually wait out,
 * forwarded on the ProxyRequest envelope. It clamps the connection's own
 * `requestTimeoutMs`, which is what keeps the deadline chain ordered even for
 * calls that carry no per-request `timeoutMs` — including handlers like
 * `test_connection` that expose no `timeoutMs` of their own. Omitted means
 * "no clamp": see applyOutboundBudget.
 */
export interface ProxyRequestOptions {
  /** The request comes from the connection's own template (testConnection,
   *  testIngestor, listenerConfig dynamicOptions), not from the agent. Pass
   *  only the owning route. Such a request may use withheld secrets (never
   *  signing credentials), and its headers override the route's headers of
   *  the same name instead of conflicting with them: Slack's testIngestor
   *  sends its app token in place of the bot token. The response is still
   *  scrubbed of withheld values. `${vault:…}` never resolves in one: it is
   *  sent as written, exactly as before vault placeholders existed. */
  templateAuthored?: boolean;
  /** Caller the request is made for. Required on an oauth2 route: it is part
   *  of the token identity. */
  caller?: string;
}

export async function executeProxyRequest(
  input: ProxyRequestInput,
  routes: ResolvedRoute[],
  outboundBudgetMs?: number,
  options: ProxyRequestOptions = {},
): Promise<ProxyRequestResult> {
  const { caller } = options;
  const { method, url, headers = {}, body, files, bodyFieldName, timeoutMs } = input;
  const templateAuthored = options.templateAuthored === true;
  /** What this request may substitute on a given route. */
  const usable = (route: ResolvedRoute) =>
    templateAuthored ? templateSecrets(route) : substitutableSecrets(route);

  // Step 0: refuse control characters before anything else looks at the URL
  // (Step 6 checks the resolved form again).
  assertNoControlChars(url, url);
  // A vault value may never choose the scheme, host, or port. Route matching
  // below sees vault tokens literally (`*` matches them within a segment).
  if (!templateAuthored) assertVaultNotInOrigin(url);

  // Step 1: Find matching route — try raw URL first
  let matched: ResolvedRoute | null = matchRoute(url, routes);
  let resolvedUrl = url;
  // A URL with a vault token is resolved again, in one pass, at Step 1b: the
  // resolution here only matches, so it doesn't repeat that one's warnings.
  const urlHasVault = !templateAuthored && hasVaultToken(url);
  const warn = !urlHasVault;

  if (matched) {
    // Resolve URL placeholders using matched route's secrets
    resolvedUrl = resolvePlaceholders(url, usable(matched), { warn });
  } else {
    // Try resolving URL with each route's secrets to find a match
    for (const route of routes) {
      if (route.allowedEndpoints.length === 0) continue;
      const candidateUrl = resolvePlaceholders(url, usable(route), { warn });
      if (isEndpointAllowed(candidateUrl, route.allowedEndpoints)) {
        matched = route;
        resolvedUrl = candidateUrl;
        break;
      }
    }
  }

  if (!matched) {
    // A URL naming a secret that isn't loaded can't be matched; say that
    // rather than blame the URL.
    const missing = routes.find((r) => r.unavailableSecrets?.some((n) => url.includes(`\${${n}}`)));
    if (missing) throw new Error(connectionUnavailableMessage(missing.alias));
    throw new Error(`Endpoint not allowed: ${url}`);
  }
  // A 1Password reference without a value: nothing is sent on the connection.
  if (matched.unavailableSecrets) throw new Error(connectionUnavailableMessage(matched.alias));

  // Secrets this route may substitute, and the ones it withholds (signing
  // credentials, header-only secrets). A reference to a withheld one anywhere
  // it would otherwise be resolved is rejected outright.
  const secrets = usable(matched);
  const signerOnly = signerOnlySecretNames(matched);
  const signerMode = matched.oauth2 ? 'oauth2' : 'sigv4';
  const noneWithheld: WithheldNames = { signerOnly, signerMode, withheld: new Set() };
  const withheld: WithheldNames = templateAuthored
    ? noneWithheld
    : { signerOnly, signerMode, withheld: new Set(Object.keys(withheldSecretValues(matched))) };
  for (const name of signerOnly) withheld.withheld.delete(name);
  const connection = matched.alias;
  assertNoWithheldSecrets(url, withheld, 'The request URL', connection);
  // Route headers were resolved with everything but the signer-only secrets,
  // so a placeholder left in one can only name a signing credential.
  for (const [k, v] of Object.entries(matched.headers)) {
    assertNoWithheldSecrets(v, noneWithheld, `Connection header "${k}"`, connection);
  }

  // Step 1b: Vault placeholders, in a caller's own request only (never a
  // template's): the URL, its headers, and the body where the route resolves
  // secrets in it. Every token is resolved and authorized here, before
  // anything is sent; one that can't be used fails the request.
  let vault: VaultResolution = emptyVaultResolution();
  let vaultSources: VaultSource[] = [];
  if (!templateAuthored) {
    const sources: VaultSource[] = [{ where: 'The request URL', text: url, url: true }];
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') sources.push({ where: `Header "${k}"`, text: v });
    }
    // Serialized here only when the body can resolve placeholders at all.
    if (matched.resolveSecretsInBody && body !== null && body !== undefined) {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      sources.push({ where: 'The request body', text });
    }
    vault = resolveVaultTokens({ caller, connection, sources });
    vaultSources = sources;
  }
  /** Substitute a caller string's placeholders: `${VAR}` and `${vault:…}` in
   *  one pass over the original, so neither kind of value is expanded again.
   *  `jsonEscape` escapes vault values inside a body drawlatch serialized. */
  const resolve = (text: string, jsonEscape = false): string =>
    templateAuthored
      ? resolvePlaceholders(text, secrets)
      : substitutePlaceholders(text, secrets, vault.values, { jsonEscape });
  if (urlHasVault) resolvedUrl = resolve(url);

  // Step 2: Resolve client headers using matched route's secrets
  const resolvedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    assertNoWithheldSecrets(v, withheld, `Header "${k}"`, connection);
    resolvedHeaders[k] = resolve(v);
  }

  // Step 3: Check for header conflicts — reject if client provides a header
  // that conflicts with a route-level header (case-insensitive). A template's
  // own request overrides the route header instead (see ProxyRequestOptions).
  const routeHeaderKeys = new Set(Object.keys(matched.headers).map((k) => k.toLowerCase()));
  const clientHeaderKeys = new Set(Object.keys(resolvedHeaders).map((k) => k.toLowerCase()));
  for (const clientKey of templateAuthored ? [] : Object.keys(resolvedHeaders)) {
    if (routeHeaderKeys.has(clientKey.toLowerCase())) {
      throw new Error(
        `Header conflict: client-provided header "${clientKey}" conflicts with a route-level header. Remove it from the request.`,
      );
    }
  }

  // Step 3b: On a SigV4 route the signer owns the auth headers. Letting a
  // caller set them would let it choose what gets signed.
  if (matched.awsSigV4) {
    for (const clientKey of Object.keys(resolvedHeaders)) {
      if (SIGV4_RESERVED_HEADERS.has(clientKey.toLowerCase())) {
        throw new Error(
          `Header conflict: "${clientKey}" is set by drawlatch's AWS SigV4 signer on this route. Remove it from the request.`,
        );
      }
    }
    let params: URLSearchParams | undefined;
    try {
      params = new URL(resolvedUrl).searchParams;
    } catch {
      // Unparseable URLs fail at fetch() / signing with their own error.
    }
    for (const key of params?.keys() ?? []) {
      if (SIGV4_RESERVED_QUERY_PARAMS.has(key.toLowerCase())) {
        throw new Error(
          `Query parameter "${key}" is not allowed on an AWS SigV4 route: drawlatch signs the request itself.`,
        );
      }
    }
  }

  // Step 3c: On an oauth2 route drawlatch owns the credential. A caller-sent
  // Authorization header or access_token parameter would replace or shadow
  // the minted token with one of the caller's choosing.
  if (matched.oauth2) {
    for (const clientKey of Object.keys(resolvedHeaders)) {
      if (OAUTH2_RESERVED_HEADERS.has(clientKey.toLowerCase())) {
        throw new Error(
          `Header conflict: "${clientKey}" is set by drawlatch on this OAuth2 route (it mints the access token itself). Remove it from the request.`,
        );
      }
    }
    let params: URLSearchParams | undefined;
    try {
      params = new URL(resolvedUrl).searchParams;
    } catch {
      // Unparseable URLs fail at fetch() with their own error.
    }
    for (const key of params?.keys() ?? []) {
      if (OAUTH2_RESERVED_QUERY_PARAMS.has(key.toLowerCase())) {
        throw new Error(
          `Query parameter "${key}" is not allowed on an OAuth2 route: drawlatch supplies the access token itself.`,
        );
      }
    }
  }

  // Step 4: Merge route-level headers (they take effect after conflict check)
  for (const [k, v] of Object.entries(matched.headers)) {
    if (templateAuthored && clientHeaderKeys.has(k.toLowerCase())) continue;
    resolvedHeaders[k] = v;
  }

  // Step 4b: Reject header values fetch() would reject anyway. Done here, by
  // name only, because fetch()'s own rejection echoes the offending *value* in
  // full — and these values carry resolved secrets. A token pasted with a
  // trailing newline is enough to trigger it.
  for (const [k, v] of Object.entries(resolvedHeaders)) {
    if (INVALID_HEADER_VALUE.test(v)) {
      throw new Error(
        `Invalid value for header "${k}": it contains a carriage return, newline, or NUL. ` +
          'Check the resolved secret for stray whitespace or line breaks. ' +
          '(The value itself is withheld because it may be a credential.)',
      );
    }
  }

  // Step 5: Resolve body placeholders using matched route's secrets.
  // Only when the route explicitly opts in via resolveSecretsInBody — prevents
  // exfiltration of secrets by writing placeholder strings into API resources
  // and reading them back.
  let fetchBody: string | FormData | undefined;
  // Whether substitution changed the body, i.e. it now carries secrets. Such a
  // body must not be resent to another origin by a 307/308.
  let bodyCarriesSecrets = false;

  if (files?.length) {
    // ── Multipart mode: build FormData with file attachments ──
    const form = new FormData();

    // Add the JSON body as a named part (default: "payload_json" for Discord-style APIs)
    if (body !== null && body !== undefined) {
      const serialized = typeof body === 'string' ? body : JSON.stringify(body);
      if (matched.resolveSecretsInBody) {
        assertNoWithheldSecrets(serialized, withheld, 'The request body', connection);
      }
      const resolvedPayload = matched.resolveSecretsInBody
        ? resolve(serialized, typeof body !== 'string')
        : serialized;
      bodyCarriesSecrets = resolvedPayload !== serialized;
      form.append(bodyFieldName ?? 'payload_json', resolvedPayload);
    }

    // Attach each file from base64 data
    for (const file of files) {
      const buffer = Buffer.from(file.data, 'base64');
      const blob = new Blob([buffer], { type: file.contentType });
      form.append(file.field, blob, file.filename);
    }

    fetchBody = form;
    // Let fetch auto-set Content-Type with the correct multipart boundary —
    // remove any Content-Type that may have been set by route headers
    delete resolvedHeaders['Content-Type'];
    delete resolvedHeaders['content-type'];
  } else {
    // ── Standard JSON/string body ──
    if (typeof body === 'string') {
      if (matched.resolveSecretsInBody) {
        assertNoWithheldSecrets(body, withheld, 'The request body', connection);
      }
      fetchBody = matched.resolveSecretsInBody ? resolve(body) : body;
      bodyCarriesSecrets = fetchBody !== body;
    } else if (body !== null && body !== undefined) {
      const serialized = JSON.stringify(body);
      if (matched.resolveSecretsInBody) {
        assertNoWithheldSecrets(serialized, withheld, 'The request body', connection);
      }
      fetchBody = matched.resolveSecretsInBody ? resolve(serialized, true) : serialized;
      bodyCarriesSecrets = fetchBody !== serialized;
      if (!resolvedHeaders['content-type'] && !resolvedHeaders['Content-Type']) {
        resolvedHeaders['Content-Type'] = 'application/json';
      }
    }
  }

  // Step 6: Final endpoint check on the fully resolved URL, after parsing it
  // the way fetch() will. From here on `resolvedUrl` is the normalized href:
  // the string the allowlist accepted is exactly the string sent.
  resolvedUrl = normalizeOutboundUrl(resolvedUrl, matched.allowedEndpoints, url);

  // Step 6a: Overlapping connections. Normally the first match wins, but when
  // an OAuth2 connection is among the matches, which token (and which
  // scopes) a request carries would silently depend on list order. Refuse.
  // Checked on the normalized href, so `https://WWW.host/…`, an explicit
  // port, or a percent-encoded host can't dodge it. Best-effort: a path
  // written differently (`/%63alendar/`) still matches only as written.
  const overlapping = routes.filter(
    (route) =>
      route !== matched &&
      route.allowedEndpoints.length > 0 &&
      (isEndpointAllowed(url, route.allowedEndpoints) ||
        isEndpointAllowed(resolvedUrl, route.allowedEndpoints)),
  );
  if (overlapping.length > 0 && [matched, ...overlapping].some((route) => route.oauth2)) {
    const names = [matched, ...overlapping].map((route) => `"${route.alias ?? '(unnamed)'}"`);
    throw new Error(
      `Ambiguous endpoint: ${url} matches the allowlists of connections ${names.join(', ')}, ` +
        'and at least one of them uses OAuth2, so which credential the request carries would ' +
        'depend on their order. Ask the operator to narrow the allowlists or remove one of ' +
        'the connections for this caller.',
    );
  }

  // Step 6b: AWS SigV4. Last, so the signature covers the final URL, headers,
  // and body bytes exactly as sent.
  let outboundHeaders = resolvedHeaders;
  let outboundBody: string | FormData | Uint8Array<ArrayBuffer> | undefined = fetchBody;
  if (matched.awsSigV4) {
    const signed = await signProxyRequest({
      method,
      url: resolvedUrl,
      headers: resolvedHeaders,
      body: fetchBody,
      config: matched.awsSigV4,
      secrets: matched.secrets,
    });
    outboundHeaders = signed.headers;
    outboundBody = signed.body;
  }

  // Step 7: Make the actual HTTP request.
  // Always pass a signal — a bare fetch() would inherit undici's 300s headers
  // timeout, which is larger than every outer ceiling in the chain and so
  // would leave the upstream call running after the caller gave up.
  const connectionCeiling = resolveOutboundTimeout(timeoutMs, matched.requestTimeoutMs);
  const effectiveTimeout = applyOutboundBudget(connectionCeiling, outboundBudgetMs);
  // One deadline for the whole call: token minting (and a 401 re-mint) spend
  // the same budget as the API request itself.
  const deadline = Date.now() + effectiveTimeout;
  const remainingMs = () => Math.max(1, deadline - Date.now());

  // Step 6c: OAuth2. After every check, so a rejected request never mints.
  // The minted token is scrubbed from everything returned, like a withheld
  // secret: `tokenScrub` holds every token this request has sent.
  const oauth2Route: OAuth2Route | undefined = isOAuth2Route(matched) ? matched : undefined;
  const tokenScrub: Record<string, string> = {};
  let auth: OAuth2AuthResult | undefined;
  /** Mint (or reuse) a token; after a 401, returns whether it is a new one. */
  const mint = async (forceRefresh: boolean): Promise<boolean> => {
    if (!oauth2Route) return false;
    if (!caller) {
      throw new Error(
        `Connection "${oauth2Route.alias ?? '(unnamed)'}" uses OAuth2, which needs the caller's identity; this request path did not supply one.`,
      );
    }
    const previous = auth?.accessToken;
    if (previous !== undefined) {
      tokenScrub[`${OAUTH2_ACCESS_TOKEN_PLACEHOLDER}_PREVIOUS`] = previous;
    }
    auth = await oauth2Authorize(oauth2Route, caller, {
      timeoutMs: Math.min(OAUTH2_TOKEN_TIMEOUT_MS, remainingMs()),
      forceRefresh,
      ...(previous !== undefined && { rejectedToken: previous }),
    });
    Object.assign(tokenScrub, auth.scrub);
    outboundHeaders = { ...outboundHeaders, Authorization: auth.authorization };
    return auth.accessToken !== previous;
  };
  /** Everything scrubbed from headers, URLs, and errors: every route secret
   *  (and, after a 1Password rotation, its earlier values),
   *  the minted token(s), and every vault value this request substituted. */
  const allSecrets = () => ({
    ...previousSecretValues(matched, 'all'),
    ...matched.secrets,
    ...tokenScrub,
    ...vault.scrub,
  });
  // A token error can carry token-endpoint text (a granted scope), so it is
  // scrubbed like any other error before it reaches the agent or the logs.
  try {
    await mint(false);
  } catch (err) {
    throw scrubbedError(err, allSecrets());
  }
  // A cross-caller vault use is recorded in the owner's audit log before
  // anything is sent (fail-closed). `send` checks the vault again, with no
  // await before the fetch, so a revoke that lands meanwhile is honoured.
  if (caller !== undefined) await recordCrossCallerUse(vault, caller, connection);

  try {
    // The signal is one wall-clock budget spanning connect, headers, *and*
    // body. The body read therefore has to sit inside this try: when an
    // upstream dribbles out its response, the deadline fires on `resp.json()`,
    // and outside the try that surfaces as a bare DOMException — exactly the
    // opaque error the drawlatch deadline exists to replace.
    // Redirects are followed by safeFetch, not fetch(): only to URLs this
    // route's allowlist accepts, never https → http, and cross-origin with
    // nothing but content-negotiation headers that carry no secret (and no
    // 307/308 resend of a body with substituted secrets). Anything else comes
    // back to the caller as the 3xx itself.
    const routeAllowlist = matched.allowedEndpoints;
    const send = () => {
      assertVaultUnchanged(vault, { caller, connection, sources: vaultSources });
      return safeFetch(resolvedUrl, {
        method,
        headers: outboundHeaders,
        body: outboundBody,
        // Non-oauth2 routes arm exactly the effective timeout; nothing else
        // has spent any of it.
        signal: AbortSignal.timeout(oauth2Route ? remainingMs() : effectiveTimeout),
        isAllowed: endpointPolicy(routeAllowlist),
        // Every hop's addresses are checked: public only, unless the operator
        // opened this connector to the private network.
        egress: egressPolicyFor(matched.allowPrivateNetwork),
        crossOriginHeaders: crossOriginSafeHeaders(outboundHeaders, allSecrets()),
        bodyCarriesSecrets,
        // A signed request is never replayed, even same-origin: the signature
        // covers the original path, so a re-sent copy would need re-signing.
        ...(matched.awsSigV4 && { maxRedirects: 0 }),
      });
    };
    let { response: resp, url: finalUrl, redirects } = await send();

    // A 401 on an oauth2 route usually means the cached token was revoked or
    // expired early: mint a fresh one and resend, exactly once. The body is a
    // string or FormData (SigV4, the only Uint8Array producer, can't combine
    // with oauth2), so it can be sent again.
    // The token manager skips the re-mint when the token is very new (a 401
    // an agent provoked on purpose), and then there is nothing to resend.
    if (oauth2Route && resp.status === 401 && deadline - Date.now() > 0 && (await mint(true))) {
      await resp.body?.cancel().catch(() => undefined);
      ({ response: resp, url: finalUrl, redirects } = await send());
    }

    // `application/json` and structured-syntax `+json` types
    // (`application/problem+json`, `application/vnd.api+json`) are parsed,
    // which also decodes `\uXXXX` escapes so the scrub below sees the real
    // characters. A `+json` body that doesn't parse comes back as text, as it
    // did before; invalid `application/json` still throws, as resp.json() did.
    // The body is read with a byte limit (the route's `maxResponseBytes`, or
    // DEFAULT_RESPONSE_MAX_BYTES), counted after decompression. Past it the
    // stream is cancelled and the call fails with ResponseTooLargeError.
    const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
    const mediaType = contentType.split(';')[0].trim();
    const text = await readTextCapped(resp, resolveResponseLimit(matched.maxResponseBytes));
    let rawBody: unknown;
    if (contentType.includes('application/json')) {
      try {
        rawBody = JSON.parse(text);
      } catch {
        // Not the parser's message: it quotes the body, perhaps cutting a
        // secret the upstream echoed, and a part of one isn't scrubbed.
        throw new Error(
          `Upstream answered HTTP ${resp.status} with a body that is not valid JSON, although ` +
            'its Content-Type says it is.',
        );
      }
    } else if (mediaType.endsWith('+json')) {
      try {
        rawBody = JSON.parse(text);
      } catch {
        rawBody = text;
      }
    } else {
      rawBody = text;
    }
    // Withheld secrets only. The substitutable ones are the caller's to use by
    // design (Trello's `?token=`, Telegram's bot token, a resolveSecretsInBody
    // write the caller reads back), and many are plain config values
    // (REDDIT_SUBREDDIT, TWITCH_USER_ID) that legitimately appear in
    // responses; scrubbing those would corrupt data and protect nothing.
    // The minted OAuth2 token counts as withheld too, and so does every vault
    // value substituted into this request (reveal items included).
    const withheldValues = {
      ...previousSecretValues(matched, 'withheld'),
      ...withheldSecretValues(matched),
      ...tokenScrub,
      ...vault.scrub,
    };
    const responseBody =
      Object.keys(withheldValues).length > 0 ? scrubSecretsDeep(rawBody, withheldValues) : rawBody;
    // Every route secret plus the minted token(s), compiled once for all the
    // strings below.
    const scrubAll = compileSecretScrubber(allSecrets());

    return {
      status: resp.status,
      // A reason phrase is upstream-controlled text like any other.
      statusText: scrubAll(resp.statusText),
      // A refused redirect's `Location` can carry a substituted secret back
      // (`?key=sk-…`), and so can any header an upstream echoes. The body is
      // scrubbed above, of withheld secrets only.
      headers: Object.fromEntries([...resp.headers.entries()].map(([k, v]) => [k, scrubAll(v)])),
      body: responseBody,
      // A same-origin `Location` can echo the original query back, and that
      // can carry substituted secrets.
      ...(redirects > 0 && { url: scrubAll(finalUrl) }),
      // A 403 is not retried: a fresh token has the same scopes.
      ...(oauth2Route &&
        resp.status === 403 && {
          hint:
            `This OAuth2 connection's token is limited to the scopes ` +
            `[${oauth2Route.oauth2.effectiveScopes.join(', ') || 'none requested'}]. A 403 may ` +
            "mean the request needs a scope this connection doesn't grant; ask the operator.",
        }),
    };
  } catch (err) {
    // Every message below reports the caller's own URL, never `resolvedUrl` —
    // the resolved form can carry secrets (e.g. Trello's key/token query
    // params).
    const kind = classifyTimeout(err);

    if (kind === 'connect') {
      throw new Error(
        `Upstream never accepted the connection: ${method} ${url}. ` +
          "The TCP/TLS handshake timed out before drawlatch's own deadline fired — " +
          'the upstream host is unreachable or refusing connections, which is a different ' +
          'failure from your request being too slow. Raising timeoutMs will not help.',
      );
    }

    if (kind === 'deadline' || kind === 'upstream-stalled') {
      const budgetBound = effectiveTimeout < connectionCeiling;
      throw new Error(
        `Upstream request timed out after ${effectiveTimeout}ms: ${method} ${url}. ` +
          'The upstream call was cancelled. ' +
          (budgetBound
            ? `This connection allows ${connectionCeiling}ms, but the local proxy's requestTimeout capped this call at ${effectiveTimeout}ms — raise requestTimeout in proxy.config.json to use the full ceiling. `
            : "Raise timeoutMs (up to this connection's requestTimeoutMs), or use the API's async job pattern. "),
      );
    }

    // Anything else: fetch() echoes hostile input verbatim, and the input it
    // sees is the secret-resolved form. Scrub before it reaches the console,
    // the client, and the model.
    throw scrubbedError(err, allSecrets());
  }
}

// ── Tool handlers ──────────────────────────────────────────────────────────

/**
 * Validate the agent-supplied keys a listener tool uses to index caller config
 * maps. Returns an error message, or undefined when they're safe. An absent,
 * null, or empty `instanceId` means "no instance", as the handlers treat it.
 * See shared/safe-keys.ts for why `__proto__` matters here.
 */
function invalidListenerKeys(
  connection: unknown,
  instanceId: unknown,
  requireInstance = false,
): string | undefined {
  try {
    assertSafeConnectionKey(connection);
    if (requireInstance || (instanceId !== undefined && instanceId !== null && instanceId !== '')) {
      assertSafeInstanceId(instanceId);
    }
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Refuse a self-management tool (set_connection_enabled, set_secrets) on the
 * agent path when the caller has `selfManage: false`. Without this, an agent
 * could enable any connection template for itself, and because secrets
 * resolve per caller *by name*, a newly enabled connection sharing a secret
 * name with an existing one (a custom connector reading GITHUB_TOKEN next to
 * `github`) would come up with the existing token already attached.
 */
function assertMaySelfManage(
  tool: string,
  caller: CallerConfig | undefined,
  context: ToolContext,
): void {
  if (context.origin === 'admin' || callerMaySelfManage(caller)) return;
  throw new Error(
    `${tool} is not available to this agent: caller "${context.callerAlias}" has ` +
      'selfManage disabled, so its connections and secrets can only be changed by the ' +
      'operator (drawlatch dashboard or remote.config.json).',
  );
}

/**
 * Daemon-signed connections (OAuth2 and AWS SigV4, built-in or custom; every
 * DAEMON_SIGNERS entry in shared/config.ts) are operator-only for enabling on
 * the agent path, whatever `selfManage` says. Their credentials are shared by
 * name (every caller's `google` connection reads GOOGLE_OAUTH_REFRESH_TOKEN,
 * `aws` reads AWS_ACCESS_KEY_ID, and a custom connector may read the same
 * names), so an agent that could enable one more such connection would
 * inherit the caller's credentials on that connection's allowlist and scopes,
 * not the narrower ones the operator configured them for.
 *
 * A composed base template (`google`) has no `oauth2` block of its own: its
 * route is composed per caller at resolve time. It counts as daemon-signed
 * here, in either auth mode, whatever the caller has selected (invariant 2 in
 * plans/google-unified.md).
 */
function daemonSignedConnection(config: RemoteServerConfig, alias: string): Route | undefined {
  const custom = (config.connectors ?? []).find((c) => c.alias === alias);
  if (custom) return isDaemonSignedRoute(custom) ? custom : undefined;
  try {
    // isDaemonSignedRoute counts any composed base without composing
    // anything: nothing that could throw here may turn the refusal into an
    // allow. (An alias that fails to load was already refused as unknown.)
    const route = loadConnection(alias);
    return isDaemonSignedRoute(route) ? route : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Names an agent may not set: for every daemon-signed connection (a
 * DAEMON_SIGNERS entry in shared/config.ts: OAuth2, AWS SigV4), built-in or
 * custom, each
 * signer-only secret key plus every `${VAR}` its value refers to. The second
 * part matters for a custom connector whose key and variable differ
 * (`secrets: { RT: "${ACME_REFRESH}" }`): set_secrets writes variables, so
 * `ACME_REFRESH` is what an agent would set to replace `RT`. A literal value
 * refers to nothing settable.
 */
function signingCredentialNames(config: RemoteServerConfig): Set<string> {
  const names = new Set<string>();
  const routes: Route[] = [...(config.connectors ?? [])];
  for (const t of listConnectionTemplates()) {
    let route: Route;
    try {
      route = loadConnection(t.alias);
    } catch {
      continue; // listConnectionTemplates() already loaded it; nothing to add
    }
    if (isDaemonSignedRoute(route)) routes.push(route);
    // A composed base: both auth modes' credentials, for every caller
    // (invariant 2). Outside the try: if composing failed, refusing every
    // set_secrets is the safe outcome, not dropping these names.
    if (route.composed === 'google') routes.push(...googleCredentialRoutes(route));
  }
  for (const route of routes) {
    for (const name of signerOnlySecretNames(route)) {
      names.add(name);
      const value = route.secrets?.[name];
      if (typeof value !== 'string') continue;
      for (const m of value.matchAll(/\$\{(\w+)\}/g)) names.add(m[1]);
    }
  }
  return names;
}

function assertAgentMayEnable(
  config: RemoteServerConfig,
  connection: string,
  context: ToolContext,
) {
  if (context.origin === 'admin') return;
  // A connector that may reach internal addresses is the operator's to hand
  // out: an agent that could enable one for itself would widen its own
  // network reach. Own-property check, like the template refusal.
  const custom = (config.connectors ?? []).find((c) => c.alias === connection);
  if (
    custom &&
    Object.hasOwn(custom, 'allowPrivateNetwork') &&
    custom.allowPrivateNetwork !== false
  ) {
    throw new Error(
      `set_connection_enabled cannot enable "${connection}" from the agent: the connector ` +
        'may reach private network addresses (allowPrivateNetwork). Ask the operator to ' +
        'enable it (drawlatch dashboard or remote.config.json). Disabling is allowed.',
    );
  }
  if (!daemonSignedConnection(config, connection)) return;
  throw new Error(
    `set_connection_enabled cannot enable "${connection}" from the agent: it is a ` +
      'daemon-signed connection (OAuth2 or AWS SigV4) that drawlatch authenticates with ' +
      'operator-held credentials. Ask the operator to enable it (drawlatch dashboard or ' +
      'remote.config.json). Disabling is allowed.',
  );
}

function assertAgentMaySetSecrets(
  config: RemoteServerConfig,
  secrets: Record<string, string>,
  context: ToolContext,
): void {
  if (context.origin === 'admin') return;
  const names = Object.keys(secrets);
  // A reference reads whatever the service account can see. Only the operator
  // chooses what that is, whatever `selfManage` says.
  const references = names.filter((name) => isReferenceLike(secrets[name]));
  if (references.length > 0) {
    throw new Error(
      `set_secrets cannot set ${references.join(', ')} to a 1Password reference (op://…) from ` +
        'the agent: only the operator can add one (drawlatch dashboard or .env). Nothing was ' +
        'changed.',
    );
  }
  const credentials = signingCredentialNames(config);
  const refused = names.filter((name) => credentials.has(name));
  if (refused.length === 0) return;
  throw new Error(
    `set_secrets cannot set or delete ${refused.join(', ')} from the agent: OAuth2 and ` +
      'AWS signing credentials are operator-only. Ask the operator to set them (drawlatch ' +
      'dashboard or .env).',
  );
}

// ── test_connection with several tests (testConnections) ─────────────────

/**
 * `consentScopes` and, when the scope mismatch is known, a `hint`. Missing
 * scopes are requested ones, from config, so each is mapped to its Google
 * service and level; extra scopes are the token endpoint's text, so they are
 * only counted. Never a token, a credential, or the service account's subject.
 */
function consentReport(
  route: ResolvedRoute,
  mismatch: { extraScopeCount?: number; missingScopes?: string[] },
): { consentScopes?: string; hint?: string } {
  if (!route.oauth2) return {};
  const consentScopes = route.oauth2.effectiveScopes.join(' ');
  const serviceAccount = route.oauth2.grant === 'jwt_bearer';
  const labels = (scopes: string[]) => scopes.map(googleScopeLabel).join(', ');
  let hint: string | undefined;
  const extra = mismatch.extraScopeCount ?? 0;
  if (extra > 0) {
    // Lead with the remedy that keeps the agent's access as configured;
    // selecting more services widens it, so it comes second, with that said.
    hint =
      `The token was granted ${extra} scope${extra === 1 ? '' : 's'} this selection does ` +
      'not include. ' +
      (serviceAccount
        ? 'drawlatch asked only for the scopes in consentScopes; check the service ' +
          "account's domain-wide delegation (Admin console)."
        : 'Re-consent the refresh token with exactly the scopes in consentScopes. (Selecting ' +
          'those services instead also works, but widens what the agent can reach.)');
  } else if (mismatch.missingScopes?.length) {
    hint =
      `The token was not granted ${labels(mismatch.missingScopes)}. ` +
      (serviceAccount
        ? // The assertion asks only for the selection, so a wider delegation
          // list still works: it must include these, not equal them.
          "Make sure the service account's domain-wide delegation (Admin console) includes " +
          'the scopes in consentScopes.'
        : 'Re-consent the refresh token with exactly the scopes in consentScopes.');
  }
  return { consentScopes, ...(hint !== undefined && { hint }) };
}

/**
 * Run every entry of a route's `testConnections` in parallel, sharing the
 * remaining budget, and report each under its name. `success` is true only
 * when every test passes. On an OAuth2 route the token is already minted.
 */
async function runTestConnections(
  route: ResolvedRoute,
  tests: NamedTestConnection[],
  context: ToolContext,
  budgetMs: number | undefined,
  minted: { oauth2Report?: Record<string, unknown>; missingScopes?: string[] },
): Promise<Record<string, unknown>> {
  const missing = new Set(minted.missingScopes ?? []);
  const entries = await Promise.all(
    tests.map(async (test): Promise<[string, Record<string, unknown>]> => {
      const expectedStatus = test.expectedStatus ?? [200];
      const levelScopes =
        test.level !== undefined ? googleLevelScopes(test.name, test.level) : undefined;
      const notConsented = levelScopes?.some((s) => missing.has(s)) === true;
      const base = {
        ...(test.level !== undefined && { level: test.level }),
      };
      try {
        const result = await executeProxyRequest(
          { method: test.method ?? 'GET', url: test.url, headers: test.headers, body: test.body },
          // The template's own request: its route only (see ProxyRequestOptions).
          [route],
          budgetMs,
          { templateAuthored: true, caller: context.callerAlias },
        );
        const ok = expectedStatus.includes(result.status);
        return [
          test.name,
          {
            ...base,
            success: ok,
            status: result.status,
            statusText: result.statusText,
            ...(notConsented && { notConsented: true }),
            ...(test.description !== undefined && { description: test.description }),
            ...(!ok && {
              error: `Unexpected status ${result.status} (expected ${expectedStatus.join(' or ')})`,
            }),
          },
        ];
      } catch (err) {
        return [
          test.name,
          {
            ...base,
            success: false,
            ...(notConsented && { notConsented: true }),
            ...(test.description !== undefined && { description: test.description }),
            error: err instanceof Error ? err.message : String(err),
          },
        ];
      }
    }),
  );
  const services = Object.fromEntries(entries);
  return {
    success: entries.every(([, r]) => r.success === true),
    connection: route.alias,
    ...(minted.oauth2Report && { oauth2: minted.oauth2Report }),
    services,
    ...(route.oauth2 && consentReport(route, { missingScopes: minted.missingScopes })),
  };
}

/** Context passed to every tool handler, providing caller identity and shared services. */
export interface ToolContext {
  /** The caller alias for the session making this request. */
  callerAlias: string;
  /** Which door the call came through:
   *   - 'agent' — the encrypted `/request` path, i.e. the caller's own agent.
   *   - 'admin' — the password-gated admin API (dashboard), acting for the
   *     operator on this caller's behalf.
   *  Absent is treated as 'agent', so a context built without it gets the
   *  more restricted behaviour. Gates set_connection_enabled / set_secrets
   *  when the caller has `selfManage: false`. */
  origin?: 'agent' | 'admin';
  /** The shared ingestor manager (for poll_events / ingestor_status). */
  ingestorManager: IngestorManager;
  /** Re-resolve routes for all sessions belonging to this caller.
   *  Call after secrets or connection list changes. */
  refreshRoutes: () => void;
  /** How long (ms) the caller's own socket will actually wait, minus its slack
   *  — forwarded on the ProxyRequest envelope by the local proxy. Clamps every
   *  outbound fetch this request makes, so handlers that expose no `timeoutMs`
   *  of their own (test_connection, test_ingestor, resolve_listener_options)
   *  still stay inside the caller's deadline.
   *
   *  Absent means **no clamp**, never zero: the admin API and older local
   *  proxies both arrive without one. */
  outboundBudgetMs?: number;
  /** The encrypted session making this request. Scopes per-session limits
   *  (e.g. concurrent `wait_for_events` holds). Absent on the admin API. */
  sessionId?: string;
  /** Aborts when the client goes away (the HTTP request closes), so
   *  long-held handlers like `wait_for_events` can release early. */
  signal?: AbortSignal;
}

export type ToolHandler = (
  input: Record<string, unknown>,
  routes: ResolvedRoute[],
  context: ToolContext,
) => Promise<unknown> | object;

export const toolHandlers: Record<string, ToolHandler> = {
  /**
   * Proxied HTTP request with route-scoped secret injection.
   * Delegates to the extracted executeProxyRequest() function.
   */
  async http_request(input, routes, context) {
    return executeProxyRequest(
      input as unknown as ProxyRequestInput,
      routes,
      context.outboundBudgetMs,
      { caller: context.callerAlias },
    );
  },

  /**
   * List available routes with metadata, endpoint patterns, and secret names (not values).
   * Provides full disclosure of available routes for the local agent.
   */
  list_routes(_input, routes, context) {
    const routeList = routes.map((route, index) => {
      const info: Record<string, unknown> = { index };

      if (route.alias) info.alias = route.alias;
      if (route.name) info.name = route.name;
      if (route.description) info.description = route.description;
      if (route.docsUrl) info.docsUrl = route.docsUrl;
      if (route.openApiUrl) info.openApiUrl = route.openApiUrl;
      if (route.stability) info.stability = route.stability;
      if (route.category) info.category = route.category;

      info.allowedEndpoints = route.allowedEndpoints;
      info.secretNames = Object.keys(route.secrets);
      info.autoHeaders = Object.keys(route.headers);
      // Secrets the connection injects itself (or uses to sign / verify) and
      // that a request may therefore not reference as ${NAME}.
      const withheldNames = Object.keys(withheldSecretValues(route));
      if (withheldNames.length > 0) info.withheldSecretNames = withheldNames;
      if (route.awsSigV4) info.awsSigV4 = route.awsSigV4;
      // Names only: never a token, expiry, or credential fingerprint.
      if (route.oauth2) {
        info.auth = {
          type: 'oauth2',
          grant: route.oauth2.grant,
          scopes: route.oauth2.effectiveScopes,
          // Whether it acts as a delegated user; never who.
          ...(route.oauth2.subject !== undefined && { delegated: true }),
        };
      }

      // Timeouts. The budget clamp is otherwise silent, so report what a call
      // would actually get *right now* rather than only the connection's
      // nominal ceiling — an agent can then pick a workable `timeoutMs`
      // instead of discovering the clamp by timing out.
      if (route.requestTimeoutMs !== undefined) info.requestTimeoutMs = route.requestTimeoutMs;
      info.defaultTimeoutMs = applyOutboundBudget(
        resolveOutboundTimeout(undefined, route.requestTimeoutMs),
        context.outboundBudgetMs,
      );
      info.maxTimeoutMs = applyOutboundBudget(
        resolveOutboundTimeout(MAX_OUTBOUND_TIMEOUT_MS, route.requestTimeoutMs),
        context.outboundBudgetMs,
      );

      // Ingestor & testing metadata
      info.hasTestConnection =
        route.testConnection !== undefined || route.testConnections !== undefined;
      info.hasIngestor = route.ingestorConfig !== undefined;
      if (route.ingestorConfig) {
        info.ingestorType = route.ingestorConfig.type;
        info.hasTestIngestor = route.testIngestor !== undefined && route.testIngestor !== null;
        info.hasListenerConfig = route.listenerConfig !== undefined;
        if (route.listenerConfig) {
          info.listenerParamKeys = route.listenerConfig.fields.map((f) => f.key);
          info.supportsMultiInstance = route.listenerConfig.supportsMultiInstance ?? false;
        }
      }

      return info;
    });

    return Promise.resolve(routeList);
  },

  /**
   * Poll for new events from ingestors (Discord Gateway, webhooks, pollers).
   * Returns events since a cursor, optionally filtered by connection.
   */
  poll_events(input, _routes, context) {
    const { connection, after_id, instance_id } = input as {
      connection?: string;
      after_id?: number;
      instance_id?: string;
    };
    const afterId = after_id ?? -1;

    if (connection) {
      return Promise.resolve(
        context.ingestorManager.getEvents(context.callerAlias, connection, afterId, instance_id),
      );
    }
    return Promise.resolve(context.ingestorManager.getAllEvents(context.callerAlias, afterId));
  },

  /**
   * Long-poll across every ingestor stream this caller owns. Returns as soon
   * as any stream has events past its cursor, else holds until one does or
   * the timeout fires. See wait-for-events.ts for the wire contract.
   */
  wait_for_events(input, _routes, context) {
    return waitForEvents(input, context);
  },

  /**
   * Append OTLP-shaped log records to this caller's audit log. Write-only:
   * there is no tool that reads, lists, or changes what is stored. The caller
   * stamped on each line is the authenticated one, never the payload's. See
   * audit-log.ts for the wire contract and limits.
   */
  ingest_logs(input, _routes, context) {
    return ingestLogs(input, context.callerAlias);
  },

  /**
   * Get the status of all active ingestors for this caller.
   */
  ingestor_status(_input, _routes, context) {
    return Promise.resolve(context.ingestorManager.getStatuses(context.callerAlias));
  },

  /**
   * Test a connection's API credentials by executing a pre-configured,
   * non-destructive read-only request. Returns success/failure with status details.
   */
  async test_connection(input, routes, context) {
    const { connection } = input as { connection: string };

    // Find the route matching this connection alias
    const route = routes.find((r) => r.alias === connection);
    if (!route) {
      return { success: false, connection, error: `Unknown connection: ${connection}` };
    }

    if (route.unavailableSecrets) {
      return { success: false, connection, error: connectionUnavailableMessage(connection) };
    }

    // OAuth2: always mint first, so a credential problem is reported as one
    // rather than as a failed API call. Scope names only.
    let oauth2Report: Record<string, unknown> | undefined;
    // Minting spends part of the caller's budget; the test request gets the rest.
    const startedAt = Date.now();
    const remainingBudget = (): number | undefined =>
      context.outboundBudgetMs === undefined
        ? undefined
        : Math.max(1, context.outboundBudgetMs - (Date.now() - startedAt));
    if (isOAuth2Route(route)) {
      try {
        const auth = await oauth2Authorize(route, context.callerAlias, {
          timeoutMs: applyOutboundBudget(OAUTH2_TOKEN_TIMEOUT_MS, context.outboundBudgetMs),
        });
        oauth2Report = {
          tokenMinted: true,
          requestedScopes: route.oauth2.effectiveScopes,
          ...(auth.grantedScopes && { grantedScopes: auth.grantedScopes }),
          ...(auth.grantedScopeCount !== undefined && {
            grantedScopeCount: auth.grantedScopeCount,
          }),
          ...(auth.missingScopes && { missingScopes: auth.missingScopes }),
        };
      } catch (err) {
        // Defense in depth: the token manager never echoes the endpoint's
        // text, and the route's secrets include the signer-only credentials.
        const scrub = compileSecretScrubber(route.secrets);
        const report = route.testConnections
          ? consentReport(route, {
              extraScopeCount: err instanceof OAuth2ScopeError ? err.extraScopeCount : undefined,
            })
          : undefined;
        return {
          success: false,
          connection,
          oauth2: { tokenMinted: false, requestedScopes: route.oauth2.effectiveScopes },
          ...(route.testConnections && {
            services: Object.fromEntries(
              route.testConnections.map((t) => [
                t.name,
                {
                  ...(t.level !== undefined && { level: t.level }),
                  success: false,
                  skipped: 'no token',
                },
              ]),
            ),
          }),
          error: scrub(err instanceof Error ? err.message : String(err)),
          ...(report && {
            ...report,
            ...(report.hint !== undefined && { hint: scrub(report.hint) }),
          }),
        };
      }
      if (route.testConnections) {
        return runTestConnections(route, route.testConnections, context, remainingBudget(), {
          oauth2Report,
          missingScopes: (oauth2Report.missingScopes as string[] | undefined) ?? undefined,
        });
      }
      if (!route.testConnection) {
        return {
          success: true,
          connection,
          oauth2: oauth2Report,
          description: 'Minted an OAuth2 access token (this connection has no test request).',
        };
      }
    }

    if (route.testConnections) {
      return runTestConnections(route, route.testConnections, context, remainingBudget(), {});
    }

    if (!route.testConnection) {
      return {
        success: false,
        connection,
        supported: false,
        error: 'This connection does not have a test configuration.',
      };
    }

    const testConfig = route.testConnection;
    const method = testConfig.method ?? 'GET';
    const expectedStatus = testConfig.expectedStatus ?? [200];

    try {
      const result = await executeProxyRequest(
        {
          method,
          url: testConfig.url,
          headers: testConfig.headers,
          body: testConfig.body,
        },
        // The template's own request: its route only, and it may use withheld
        // secrets (see ProxyRequestOptions).
        [route],
        remainingBudget(),
        { templateAuthored: true, caller: context.callerAlias },
      );

      const isSuccess = expectedStatus.includes(result.status);
      return {
        success: isSuccess,
        connection,
        status: result.status,
        statusText: result.statusText,
        description: testConfig.description,
        ...(oauth2Report && { oauth2: oauth2Report }),
        ...(isSuccess
          ? {}
          : {
              error: `Unexpected status ${result.status} (expected ${expectedStatus.join(' or ')})`,
            }),
      };
    } catch (err) {
      return {
        success: false,
        connection,
        description: testConfig.description,
        ...(oauth2Report && { oauth2: oauth2Report }),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },

  /**
   * Test an event listener / ingestor's configuration by running a lightweight
   * verification appropriate to its type (auth check, secret check, poll check).
   */
  async test_ingestor(input, routes, context) {
    const { connection } = input as { connection: string };

    const route = routes.find((r) => r.alias === connection);
    if (!route) {
      return { success: false, connection, error: `Unknown connection: ${connection}` };
    }

    if (!route.ingestorConfig) {
      return {
        success: false,
        connection,
        supported: false,
        error: 'This connection does not have an event listener.',
      };
    }

    // testIngestor is explicitly null = not testable
    if (route.testIngestor === null) {
      return {
        success: false,
        connection,
        supported: false,
        error: 'This event listener does not support testing.',
      };
    }

    if (!route.testIngestor) {
      return {
        success: false,
        connection,
        supported: false,
        error: 'This event listener does not have a test configuration.',
      };
    }

    if (route.unavailableSecrets) {
      return { success: false, connection, error: connectionUnavailableMessage(connection) };
    }

    const testConfig = route.testIngestor;

    try {
      switch (testConfig.strategy) {
        case 'webhook_verify': {
          // Verify that all required secrets are present and non-empty
          const missing: string[] = [];
          for (const secretName of testConfig.requireSecrets ?? []) {
            if (!route.secrets[secretName]) {
              missing.push(secretName);
            }
          }
          if (missing.length > 0) {
            return {
              success: false,
              connection,
              strategy: testConfig.strategy,
              description: testConfig.description,
              error: `Missing required secrets: ${missing.join(', ')}`,
            };
          }
          return {
            success: true,
            connection,
            strategy: testConfig.strategy,
            description: testConfig.description,
            message: 'All required webhook secrets are configured.',
          };
        }

        case 'websocket_auth':
        case 'http_request':
        case 'poll_once': {
          // Execute the test HTTP request
          if (!testConfig.request) {
            return {
              success: false,
              connection,
              strategy: testConfig.strategy,
              description: testConfig.description,
              error: 'Test configuration missing request details.',
            };
          }

          const method = testConfig.request.method ?? 'GET';
          const expectedStatus = testConfig.request.expectedStatus ?? [200];

          const result = await executeProxyRequest(
            {
              method,
              url: testConfig.request.url,
              headers: testConfig.request.headers,
              body: testConfig.request.body,
            },
            [route],
            context.outboundBudgetMs,
            { templateAuthored: true, caller: context.callerAlias },
          );

          const isSuccess = expectedStatus.includes(result.status);
          return {
            success: isSuccess,
            connection,
            strategy: testConfig.strategy,
            status: result.status,
            statusText: result.statusText,
            description: testConfig.description,
            ...(isSuccess
              ? { message: 'Listener test passed.' }
              : { error: `Unexpected status ${result.status}` }),
          };
        }

        default:
          return {
            success: false,
            connection,
            error: `Unknown test strategy: ${String(testConfig.strategy)}`,
          };
      }
    } catch (err) {
      return {
        success: false,
        connection,
        strategy: testConfig.strategy,
        description: testConfig.description,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },

  /**
   * List listener configuration schemas for all connections that have configurable
   * event listeners. Returns the schema fields, current values, and metadata.
   */
  list_listener_configs(_input, routes, _context) {
    const configs = routes
      .filter((r) => r.listenerConfig)
      .map((r) => ({
        connection: r.alias,
        name: r.listenerConfig!.name,
        description: r.listenerConfig!.description,
        fields: projectListenerFields(r.listenerConfig!.fields),
        ingestorType: r.ingestorConfig?.type,
        supportsMultiInstance: r.listenerConfig!.supportsMultiInstance ?? false,
        instanceKeyField: r.listenerConfig!.fields.find((f) => f.instanceKey)?.key,
      }));
    return Promise.resolve(configs);
  },

  /**
   * Resolve dynamic options for a listener configuration field.
   * Fetches options from the external API (e.g., list of Trello boards).
   */
  async resolve_listener_options(input, routes, context) {
    const { connection, paramKey } = input as { connection: string; paramKey: string };

    const route = routes.find((r) => r.alias === connection);
    if (!route?.listenerConfig) {
      return { success: false, error: `No listener config for connection: ${connection}` };
    }

    const field = route.listenerConfig.fields.find((f) => f.key === paramKey);
    if (!field?.dynamicOptions) {
      return { success: false, error: `No dynamic options for field: ${paramKey}` };
    }

    const {
      url,
      method = 'GET',
      body,
      responsePath,
      labelField,
      valueField,
    } = field.dynamicOptions;

    try {
      const result = await executeProxyRequest(
        { method, url, headers: {}, body },
        // The template's own request: its route only, and it may use withheld
        // secrets (see ProxyRequestOptions).
        [route],
        context.outboundBudgetMs,
        { templateAuthored: true, caller: context.callerAlias },
      );

      // Navigate to the response path to find the items array
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- navigating unknown response shape
      let items: any = result.body;
      if (responsePath) {
        for (const segment of responsePath.split('.')) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
          items = items?.[segment as keyof typeof items];
        }
      }

      if (!Array.isArray(items)) {
        return { success: false, error: 'Response did not contain an array at the expected path.' };
      }

      const options = items.map((item) => ({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
        value: item[valueField],
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
        label: item[labelField],
      }));

      return { success: true, connection, paramKey, options };
    } catch (err) {
      return {
        success: false,
        connection,
        paramKey,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },

  /**
   * Start, stop, or restart an event listener for a specific connection.
   */
  async control_listener(input, _routes, context) {
    const { connection, action, instance_id } = input as {
      connection: string;
      action: 'start' | 'stop' | 'restart';
      instance_id?: string;
    };

    const keyError = invalidListenerKeys(connection, instance_id);
    if (keyError) return { success: false, connection, action, error: keyError };

    const mgr = context.ingestorManager;
    // An agent may start or restart only a configured, enabled listener; the
    // operator (the dashboard) may also start a disabled or unlisted one.
    const lifecycle = { operator: context.origin === 'admin' };

    try {
      switch (action) {
        case 'start':
          return await mgr.startOne(context.callerAlias, connection, instance_id, lifecycle);
        case 'stop':
          return await mgr.stopOne(context.callerAlias, connection, instance_id);
        case 'restart':
          return await mgr.restartOne(context.callerAlias, connection, instance_id, lifecycle);
        default:
          return { success: false, error: `Unknown action: ${String(action)}` };
      }
    } catch (err) {
      return {
        success: false,
        connection,
        action,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },

  /**
   * Read current listener parameter overrides for a connection.
   * Returns current param values and schema defaults for form population.
   */
  get_listener_params(input, routes, context) {
    const { connection, instance_id } = input as {
      connection: string;
      instance_id?: string;
    };
    const keyError = invalidListenerKeys(connection, instance_id);
    if (keyError) return Promise.resolve({ success: false, connection, error: keyError });

    // Find the route for this connection
    const route = routes.find((r) => r.alias === connection);
    if (!route) {
      return Promise.resolve({
        success: false,
        connection,
        error: `Unknown connection: ${connection}`,
      });
    }

    if (!route.listenerConfig) {
      return Promise.resolve({
        success: false,
        connection,
        error: 'This connection does not have a listener configuration.',
      });
    }

    // Defaults from schema fields. Secret-typed defaults and params are
    // write-only: see listener-redaction.ts.
    const defaults = projectListenerDefaults(route.listenerConfig.fields);

    // Load config to read current overrides
    const config = loadRemoteConfig();
    const callerConfig = config.callers[context.callerAlias] as CallerConfig | undefined;
    if (!callerConfig) {
      return Promise.resolve({
        success: false,
        connection,
        error: `Caller not found: ${context.callerAlias}`,
      });
    }

    let params: Record<string, unknown> = {};

    if (instance_id) {
      // Multi-instance: read from listenerInstances
      const instanceOverrides = ownEntry(
        ownEntry(callerConfig.listenerInstances, connection),
        instance_id,
      );
      if (!instanceOverrides) {
        return Promise.resolve({
          success: false,
          connection,
          instance_id,
          error: `Instance not found: ${instance_id}`,
        });
      }
      params = instanceOverrides.params ?? {};
    } else {
      // Single-instance: read from ingestorOverrides
      const overrides = ownEntry(callerConfig.ingestorOverrides, connection);
      params = overrides?.params ?? {};
    }

    // When no instance_id is given on a multi-instance connection, include
    // the list of configured instance IDs so callers can discover them
    // without needing a separate list_listener_instances call.
    let instances: string[] | undefined;
    if (!instance_id && route.listenerConfig.supportsMultiInstance) {
      const instanceMap = ownEntry(callerConfig.listenerInstances, connection) ?? {};
      instances = Object.keys(instanceMap);
    }

    return Promise.resolve({
      success: true,
      connection,
      ...(instance_id && { instance_id }),
      params: projectListenerParams(params, route.listenerConfig.fields),
      defaults,
      ...(instances !== undefined && { instances }),
    });
  },

  /**
   * Add or edit listener parameter overrides for a connection.
   * Merges params into existing config. For multi-instance, set create_instance
   * to true to create a new instance if it doesn't exist.
   * After saving, restarts the affected ingestor so new params take effect immediately.
   */
  async set_listener_params(input, routes, context) {
    const { connection, instance_id, params, create_instance } = input as {
      connection: string;
      instance_id?: string;
      params: Record<string, unknown>;
      create_instance?: boolean;
    };
    const keyError = invalidListenerKeys(connection, instance_id);
    if (keyError) return { success: false, connection, error: keyError };
    // Runtime check: `params` is untrusted input despite its declared type.
    if (
      (params as unknown) === null ||
      typeof (params as unknown) !== 'object' ||
      Array.isArray(params)
    ) {
      return { success: false, connection, error: 'params must be an object.' };
    }

    // Find the route for this connection
    const route = routes.find((r) => r.alias === connection);
    if (!route) {
      return { success: false, connection, error: `Unknown connection: ${connection}` };
    }

    if (!route.listenerConfig) {
      return {
        success: false,
        connection,
        error: 'This connection does not have a listener configuration.',
      };
    }

    // Validate param keys against schema
    const validKeys = new Set(route.listenerConfig.fields.map((f) => f.key));
    const unknownKeys = Object.keys(params).filter((k) => !validKeys.has(k));
    if (unknownKeys.length > 0) {
      return {
        success: false,
        connection,
        error: `Unknown parameter keys: ${unknownKeys.join(', ')}. Valid keys: ${Array.from(validKeys).join(', ')}`,
      };
    }

    // A secret read back as the redaction marker and written back unchanged
    // keeps the stored value rather than becoming the marker. Omitted keys
    // keep theirs too (the merge below); clearing takes an explicit null or ''.
    const prepared = withoutRedactedMarkers(params, route.listenerConfig.fields);
    if ('error' in prepared) return { success: false, connection, error: prepared.error };
    const incoming = prepared.params;

    // Listener params are plain values. A reference would be sent as text by
    // the operator's mistake, or be an agent's attempt to have one read.
    const referenced = Object.entries(incoming)
      .filter(([, v]) => (Array.isArray(v) ? v.some(isReferenceLike) : isReferenceLike(v)))
      .map(([key]) => key);
    if (referenced.length > 0) {
      return {
        success: false,
        connection,
        ...(instance_id && { instance_id }),
        error:
          `1Password references (op://…) are not supported in listener params: ` +
          `${referenced.join(', ')}. Use one in a connection secret instead.`,
      };
    }

    // Load config, modify, save
    const config = loadRemoteConfig();
    const callerConfig = config.callers[context.callerAlias] as CallerConfig | undefined;
    if (!callerConfig) {
      return {
        success: false,
        connection,
        error: `Caller not found: ${context.callerAlias}`,
      };
    }

    // Typed values and sizes, for the operator too: they are the schema's.
    const limits = resolveListenerLimits(config);
    const paramError = invalidListenerParams(incoming, route.listenerConfig.fields, limits);
    if (paramError) {
      return { success: false, connection, ...(instance_id && { instance_id }), error: paramError };
    }

    let mergedParams: Record<string, unknown>;
    /** The overrides entry the params are saved into. */
    let savedInto: IngestorOverrides;

    if (instance_id) {
      // Multi-instance: write to listenerInstances
      // Own-property lookups throughout: see shared/safe-keys.ts.
      callerConfig.listenerInstances ??= {};
      const connInstances =
        ownEntry(callerConfig.listenerInstances, connection) ??
        (callerConfig.listenerInstances[connection] = {});

      const existing: IngestorOverrides | undefined = ownEntry(connInstances, instance_id);

      if (!existing && !create_instance) {
        return {
          success: false,
          connection,
          instance_id,
          error: `Instance "${instance_id}" does not exist. Set create_instance to true to create it.`,
        };
      }

      if (!existing) {
        // Instances exist only on a listener that supports several.
        if (!route.listenerConfig.supportsMultiInstance) {
          return {
            success: false,
            connection,
            instance_id,
            error: `Connection "${connection}" does not support multi-instance listeners.`,
          };
        }
        // A new instance would be a way round the operator's disable of the
        // connection's listener (which covers every instance).
        if (
          context.origin !== 'admin' &&
          listenerDisabled(
            ownEntry(callerConfig.ingestorOverrides, connection)?.disabled,
            `${context.callerAlias}:${connection}`,
          )
        ) {
          return {
            success: false,
            connection,
            instance_id,
            error:
              `The listener for connection "${connection}" is disabled by the operator. ` +
              'Instances can be created only once the operator enables it.',
          };
        }
        // The manager keys the single-instance listener as `_default`.
        if (instance_id === '_default') {
          return {
            success: false,
            connection,
            error: 'instance_id "_default" is reserved. Choose another.',
          };
        }
        if (instance_id.length > limits.maxInstanceIdLength) {
          return {
            success: false,
            connection,
            error: `instance_id is ${instance_id.length} characters, the limit is ${limits.maxInstanceIdLength}.`,
          };
        }
        // Ceilings before anything is written (listener-limits.ts). The
        // operator may exceed the per-connection and per-caller ones, not
        // the global one.
        const ceiling = instanceCeilingRefusal(
          config,
          context.callerAlias,
          connection,
          context.origin === 'admin',
          limits,
        );
        if (ceiling) return { success: false, connection, instance_id, error: ceiling };
      }

      if (existing) {
        existing.params = { ...(existing.params ?? {}), ...incoming };
        mergedParams = existing.params;
        savedInto = existing;
      } else {
        savedInto = connInstances[instance_id] = { params: incoming };
        mergedParams = incoming;
      }
    } else {
      // Single-instance: write to ingestorOverrides
      callerConfig.ingestorOverrides ??= {};
      const overrides =
        ownEntry(callerConfig.ingestorOverrides, connection) ??
        (callerConfig.ingestorOverrides[connection] = {});
      overrides.params = { ...(overrides.params ?? {}), ...incoming };
      mergedParams = overrides.params;
      savedInto = overrides;
    }

    // A param whose typed override the operator also set at the top level is
    // saved but has no effect (the operator's value wins): say so.
    const shadowed = route.ingestorConfig
      ? shadowedParams(
          savedInto,
          route.listenerConfig.fields,
          route.ingestorConfig.type,
          Object.keys(incoming),
        )
      : [];
    const shadowWarning =
      shadowed.length > 0
        ? `Saved, but ${shadowed.join(', ')} ha${shadowed.length === 1 ? 's' : 've'} no effect: ` +
          'the operator set the same override directly in ingestorOverrides/listenerInstances, ' +
          'which takes precedence.'
        : undefined;

    // The merge is in memory only: refusing here leaves the file untouched.
    const sizeError = oversizedParams(mergedParams, limits);
    if (sizeError) {
      return { success: false, connection, ...(instance_id && { instance_id }), error: sizeError };
    }

    saveRemoteConfig(config);

    // Restart the affected ingestor so new params take effect immediately.
    // This matches callboard's local-proxy behavior (which calls reinitialize()).
    const mgr = context.ingestorManager;
    if (mgr.has(context.callerAlias, connection, instance_id)) {
      try {
        // Agent rules even from the dashboard: saving params never starts a
        // listener the operator disabled.
        const restarted = await mgr.restartOne(context.callerAlias, connection, instance_id);
        const failed = (Array.isArray(restarted) ? restarted : [restarted]).filter(
          (r) => !r.success,
        );
        if (failed.length > 0) {
          const reasons = failed
            .map((r) => (r.instanceId ? `${r.instanceId}: ` : '') + (r.error ?? 'unknown error'))
            .join('; ');
          return {
            success: true,
            connection,
            ...(instance_id && { instance_id }),
            params: projectListenerParams(mergedParams, route.listenerConfig.fields),
            warning:
              `Params saved but the listener was not restarted: ${reasons}` +
              (shadowWarning ? ` ${shadowWarning}` : ''),
          };
        }
      } catch (err) {
        // Config was saved successfully — log the restart failure but don't fail the operation
        console.error(
          `[remote] Warning: params saved but failed to restart ingestor ${context.callerAlias}:${connection}${instance_id ? `:${instance_id}` : ''}:`,
          err,
        );
        return {
          success: true,
          connection,
          ...(instance_id && { instance_id }),
          params: projectListenerParams(mergedParams, route.listenerConfig.fields),
          warning:
            'Params saved but ingestor restart failed. Use control_listener to restart manually.',
        };
      }
    }

    return {
      success: true,
      connection,
      ...(instance_id && { instance_id }),
      params: projectListenerParams(mergedParams, route.listenerConfig.fields),
      ...(shadowWarning && { warning: shadowWarning }),
    };
  },

  /**
   * List all configured listener instances for a multi-instance connection.
   * Returns every instance from config (including stopped/disabled ones),
   * unlike ingestor_status which only shows running instances.
   */
  list_listener_instances(input, routes, context) {
    const { connection } = input as { connection: string };
    const keyError = invalidListenerKeys(connection, undefined);
    if (keyError) return Promise.resolve({ success: false, connection, error: keyError });

    // Find the route for this connection
    const route = routes.find((r) => r.alias === connection);
    if (!route) {
      return Promise.resolve({
        success: false,
        connection,
        error: `Unknown connection: ${connection}`,
      });
    }

    if (!route.listenerConfig?.supportsMultiInstance) {
      return Promise.resolve({
        success: false,
        connection,
        error: 'This connection does not support multi-instance listeners.',
      });
    }

    // Read from config
    const config = loadRemoteConfig();
    const callerConfig = config.callers[context.callerAlias] as CallerConfig | undefined;
    if (!callerConfig) {
      return Promise.resolve({
        success: false,
        connection,
        error: `Caller not found: ${context.callerAlias}`,
      });
    }

    const instanceMap = ownEntry(callerConfig.listenerInstances, connection) ?? {};
    const instances = Object.entries(instanceMap).map(([instanceId, overrides]) => {
      // Why it isn't running, when the manager declined to start it.
      const notStarted = context.ingestorManager.notStartedReason(
        context.callerAlias,
        connection,
        instanceId,
      );
      return {
        instanceId,
        disabled: listenerDisabled(
          overrides.disabled,
          `${context.callerAlias}:${connection}:${instanceId}`,
        ),
        params: projectListenerParams(overrides.params, route.listenerConfig!.fields),
        ...(notStarted && { notStarted }),
      };
    });

    return Promise.resolve({
      success: true,
      connection,
      instances,
    });
  },

  /**
   * Delete a multi-instance listener instance.
   * Removes from config and stops the running ingestor if active.
   */
  async delete_listener_instance(input, _routes, context) {
    const { connection, instance_id } = input as {
      connection: string;
      instance_id: string;
    };
    const keyError = invalidListenerKeys(connection, instance_id, true);
    if (keyError) return { success: false, connection, instance_id, error: keyError };

    // Load config
    const config = loadRemoteConfig();
    const callerConfig = config.callers[context.callerAlias] as CallerConfig | undefined;
    if (!callerConfig) {
      return {
        success: false,
        connection,
        instance_id,
        error: `Caller not found: ${context.callerAlias}`,
      };
    }

    const instances = ownEntry(callerConfig.listenerInstances, connection);
    if (!instances || !Object.hasOwn(instances, instance_id)) {
      return {
        success: false,
        connection,
        instance_id,
        error: `Instance "${instance_id}" not found for connection "${connection}".`,
      };
    }

    // An agent may not delete what the operator disabled, the instance or the
    // connection's whole listener: deleting it would discard the operator's
    // configuration of it.
    if (context.origin !== 'admin') {
      const disabledBy = listenerDisabled(
        ownEntry(callerConfig.ingestorOverrides, connection)?.disabled,
        `${context.callerAlias}:${connection}`,
      )
        ? `the listener for connection "${connection}"`
        : listenerDisabled(
              ownEntry(instances, instance_id)?.disabled,
              `${context.callerAlias}:${connection}:${instance_id}`,
            )
          ? `instance "${instance_id}"`
          : undefined;
      if (disabledBy) {
        return {
          success: false,
          connection,
          instance_id,
          error:
            `Listener instance "${instance_id}" can't be deleted: ${disabledBy} is disabled ` +
            'by the operator. Only the operator can delete it.',
        };
      }
    }

    // Stop the running ingestor if active
    const mgr = context.ingestorManager;
    if (mgr.has(context.callerAlias, connection, instance_id)) {
      try {
        await mgr.stopOne(context.callerAlias, connection, instance_id, { permanent: true });
      } catch (err) {
        // Log but don't fail the delete
        console.error(
          `[remote] Warning: failed to stop ingestor ${context.callerAlias}:${connection}:${instance_id}:`,
          err,
        );
      }
    }

    // Re-load after the await: another writer (the dashboard's Google
    // selection, say) may have saved meanwhile, and saving the copy loaded
    // above would undo it.
    const fresh = loadRemoteConfig();
    const freshCaller = Object.hasOwn(fresh.callers, context.callerAlias)
      ? fresh.callers[context.callerAlias]
      : undefined;
    if (!freshCaller) {
      return {
        success: false,
        connection,
        instance_id,
        error: `Caller not found: ${context.callerAlias}`,
      };
    }
    const freshInstances = ownEntry(freshCaller.listenerInstances, connection);
    if (freshInstances && Object.hasOwn(freshInstances, instance_id)) {
      // Remove from config
      const { [instance_id]: _removed, ...remainingInstances } = freshInstances;

      // Clean up empty maps
      if (Object.keys(remainingInstances).length === 0) {
        if (freshCaller.listenerInstances) {
          const { [connection]: _removedConn, ...remainingConns } = freshCaller.listenerInstances;
          if (Object.keys(remainingConns).length === 0) {
            delete freshCaller.listenerInstances;
          } else {
            freshCaller.listenerInstances = remainingConns;
          }
        }
      } else {
        freshCaller.listenerInstances![connection] = remainingInstances;
      }

      saveRemoteConfig(fresh);
    }
    // Already removed meanwhile: nothing to save.

    return { success: true, connection, instance_id };
  },

  // ── Config management tools ─────────────────────────────────────────────

  /**
   * List all available connection templates with caller-specific status.
   * Returns template metadata, which ones the caller has enabled,
   * and which secrets are configured.
   */
  list_connection_templates: (
    _input: Record<string, unknown>,
    _routes: ResolvedRoute[],
    context: ToolContext,
  ) => {
    const config = loadRemoteConfig();
    const caller = config.callers[context.callerAlias];
    const enabledSet = new Set(caller.connections);
    const selfManageable = context.origin === 'admin' || callerMaySelfManage(caller);

    const templates = listConnectionTemplates();

    return templates.map((t) => {
      const callerEnv = caller.env;
      const requiredSecretsSet: Record<string, boolean> = {};
      for (const s of t.requiredSecrets) {
        requiredSecretsSet[s] = isSecretSetForCaller(s, context.callerAlias, callerEnv);
      }
      const optionalSecretsSet: Record<string, boolean> = {};
      for (const s of t.optionalSecrets) {
        optionalSecretsSet[s] = isSecretSetForCaller(s, context.callerAlias, callerEnv);
      }

      return {
        alias: t.alias,
        name: t.name,
        ...(t.description !== undefined && { description: t.description }),
        ...(t.docsUrl !== undefined && { docsUrl: t.docsUrl }),
        ...(t.openApiUrl !== undefined && { openApiUrl: t.openApiUrl }),
        stability: t.stability,
        category: t.category,
        requiredSecrets: t.requiredSecrets,
        optionalSecrets: t.optionalSecrets,
        hasIngestor: t.hasIngestor,
        ...(t.ingestorType !== undefined && { ingestorType: t.ingestorType }),
        allowedEndpoints: t.allowedEndpoints,
        // OAuth2 (names only).
        ...(t.auth !== undefined && { auth: t.auth }),
        // Composed per caller by the operator (`google`).
        ...(t.composed !== undefined && { composed: t.composed }),
        // Daemon-signed (OAuth2, AWS SigV4, or a composed base): the agent can't
        // enable it itself, whatever selfManageable says (assertAgentMayEnable).
        operatorOnly: daemonSignedConnection(config, t.alias) !== undefined,
        enabled: enabledSet.has(t.alias),
        requiredSecretsSet,
        optionalSecretsSet,
        // Whether set_connection_enabled / set_secrets will work for this caller.
        selfManageable,
      };
    });
  },

  /**
   * Enable or disable a connection for the authenticated caller.
   */
  set_connection_enabled: async (
    input: Record<string, unknown>,
    _routes: ResolvedRoute[],
    context: ToolContext,
  ) => {
    const connection = input.connection as string;
    const enabled = input.enabled as boolean;

    if (!connection || typeof enabled !== 'boolean') {
      throw new Error('Required: connection (string) and enabled (boolean)');
    }

    const config = loadRemoteConfig();
    const caller = config.callers[context.callerAlias];
    assertMaySelfManage('set_connection_enabled', caller, context);

    // Verify the connection template exists (built-in or custom connector)
    const connectorAliases = new Set((config.connectors ?? []).map((c) => c.alias).filter(Boolean));
    const templateAliases = new Set(listConnectionTemplates().map((t) => t.alias));
    if (!connectorAliases.has(connection) && !templateAliases.has(connection)) {
      throw new Error(`Unknown connection: ${connection}`);
    }
    if (enabled) assertAgentMayEnable(config, connection, context);

    if (!enabled) {
      // Stop any running ingestors for this connection
      const ingestorManager = context.ingestorManager;
      try {
        await ingestorManager.stopOne(context.callerAlias, connection);
      } catch {
        // Ingestor may not be running — that's fine
      }
    }

    // Re-load after the await: another writer (the dashboard's Google
    // selection, say) may have saved meanwhile, and saving the copy loaded
    // above would undo it. The checks above don't depend on what can change.
    const fresh = loadRemoteConfig();
    const freshCaller = Object.hasOwn(fresh.callers, context.callerAlias)
      ? fresh.callers[context.callerAlias]
      : undefined;
    if (!freshCaller) throw new Error(`Unknown caller: ${context.callerAlias}`);
    const connectionSet = new Set(freshCaller.connections);
    if (enabled) connectionSet.add(connection);
    else connectionSet.delete(connection);
    freshCaller.connections = [...connectionSet];
    saveRemoteConfig(fresh);

    // Invalidate cached resolved routes so connection changes take effect immediately
    context.refreshRoutes();

    return { success: true, connection, enabled };
  },

  /**
   * Set or delete secrets for the authenticated caller.
   * Uses prefixed env vars to prevent cross-caller collisions.
   */
  set_secrets: (input: Record<string, unknown>, _routes: ResolvedRoute[], context: ToolContext) => {
    const secrets = input.secrets as Record<string, string> | undefined;

    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
      throw new Error('Required: secrets (Record<string, string>)');
    }
    for (const [name, value] of Object.entries(secrets as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        throw new Error(`secrets.${name} must be a string (empty string deletes it)`);
      }
    }

    const config = loadRemoteConfig();
    assertMaySelfManage('set_secrets', config.callers[context.callerAlias], context);
    assertAgentMaySetSecrets(config, secrets, context);

    const { config: updatedConfig, status } = setCallerSecrets(
      secrets,
      context.callerAlias,
      config,
    );

    saveRemoteConfig(updatedConfig);

    // Invalidate cached resolved routes so new secrets take effect immediately
    context.refreshRoutes();
    const result = { success: true, secretsSet: status };
    // The operator may be cutting off access: listeners that use a 1Password
    // reference get the change too. Not for an agent, which has
    // control_listener, and may not start what the operator disabled.
    if (context.origin !== 'admin') return result;
    return context.ingestorManager.secretsEdited(context.callerAlias).then(
      () => result,
      (err: unknown) => ({
        ...result,
        warning:
          'Saved, but the listeners could not be updated; restart drawlatch: ' +
          (err instanceof Error ? err.message : String(err)),
      }),
    );
  },

  // ── Vault (see src/remote/vault/) ──────────────────────────────────────
  //
  // Each acts on the authenticated caller's own namespace, always with
  // agent rules (tighten only). No handler returns a value except
  // vault_get for an item the caller may reveal; none returns ciphertext or
  // key material. The operator's door is the admin API, not these handlers.
  //
  // INVARIANT 6: no handler here grants, denies or revokes access. Every
  // toolHandlers entry is reachable by name by any authenticated caller over
  // /request, so those live only on the admin router (admin-vault.ts). The
  // vault canary sweep checks this by name and by behaviour.

  /** The caller's items as metadata, plus the items shared with it (never values). */
  vault_list(input, _routes, context) {
    return Promise.resolve(listItems(context.callerAlias, { tag: input.tag }));
  },

  /** Save a new item. Returns its metadata. */
  async vault_create(input, _routes, context) {
    const item = await createItem(context.callerAlias, input, 'agent');
    return { success: true, item };
  },

  /** Change an item. Agents may only tighten exposure and narrow connections. */
  async vault_update(input, _routes, context) {
    const item = await updateItem(context.callerAlias, input, 'agent');
    return { success: true, item };
  },

  /** Delete an item; its grants are revoked and pending requests withdrawn. */
  vault_delete(input, _routes, context) {
    return deleteItem(context.callerAlias, input, 'agent');
  },

  /** Values of an item the caller may reveal, audit-logged before they are returned. */
  vault_get(input, _routes, context) {
    return revealItem(context.callerAlias, {
      name: input.name,
      owner: input.owner,
      field: input.field,
      purpose: input.purpose,
    });
  },

  /** Ask the operator for access to another caller's item. Grants nothing. */
  vault_request_access(input, _routes, context) {
    return requestAccess(context.callerAlias, {
      owner: input.owner,
      name: input.name,
      reason: input.reason,
      mode: input.mode,
    });
  },

  /** The caller's own access requests (as requester). */
  vault_list_requests(_input, _routes, context) {
    return Promise.resolve(listOwnRequests(context.callerAlias));
  },

  /** Cancel one of the caller's own pending requests. */
  vault_cancel_request(input, _routes, context) {
    return cancelRequest(context.callerAlias, { requestId: input.requestId });
  },

  /**
   * Check which secrets are set for the authenticated caller (never returns values).
   */
  get_secret_status: (
    input: Record<string, unknown>,
    _routes: ResolvedRoute[],
    context: ToolContext,
  ) => {
    const connection = input.connection as string;

    if (!connection) {
      throw new Error('Required: connection (string)');
    }

    // Find the connection template
    const templates = listConnectionTemplates();
    const template = templates.find((t) => t.alias === connection);
    if (!template) {
      throw new Error(`Unknown connection: ${connection}`);
    }

    const config = loadRemoteConfig();
    const caller = config.callers[context.callerAlias];
    const callerEnv = caller.env;

    // Per caller: `google` needs the credentials of the mode it selects.
    const requiredSecretsSet: Record<string, boolean> = {};
    for (const s of callerRequiredSecrets(template, caller)) {
      requiredSecretsSet[s] = isSecretSetForCaller(s, context.callerAlias, callerEnv);
    }

    const optionalSecretsSet: Record<string, boolean> = {};
    for (const s of callerOptionalSecrets(template, caller)) {
      optionalSecretsSet[s] = isSecretSetForCaller(s, context.callerAlias, callerEnv);
    }

    return {
      success: true,
      connection,
      requiredSecretsSet,
      optionalSecretsSet,
    };
  },
};

/**
 * Tools whose output (results and errors) can carry listener state: stored
 * params, ingestor errors, upstream events. Each is wrapped so no stored
 * write-only listener value leaves in it, whichever door the call came
 * through (both the encrypted path and dispatchTool index toolHandlers).
 */
export const LISTENER_SCRUBBED_TOOLS = [
  'poll_events',
  'wait_for_events',
  'ingestor_status',
  'test_ingestor',
  'list_listener_configs',
  'resolve_listener_options',
  'control_listener',
  'get_listener_params',
  'set_listener_params',
  'list_listener_instances',
  'delete_listener_instance',
] as const;

for (const name of LISTENER_SCRUBBED_TOOLS) {
  toolHandlers[name] = withListenerSecretScrub(toolHandlers[name]);
}

/**
 * Dispatch a single tool call by name. Throws on unknown tool.
 *
 * The canonical entry point for the admin API, which invokes tools without
 * going through the encrypted `/request` path.
 */
export async function dispatchTool(
  toolName: string,
  input: Record<string, unknown>,
  routes: ResolvedRoute[],
  context: ToolContext,
): Promise<unknown> {
  const handler = toolHandlers[toolName];
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime validation for untrusted input
  if (!handler) {
    throw new Error(`Unknown tool: ${toolName}`);
  }
  return handler(input, routes, context);
}
