/**
 * Polling ingestor — interval-based HTTP poller.
 *
 * Periodically hits an HTTP endpoint using the connection's resolved
 * secrets and headers, extracts individual items from the response,
 * deduplicates by a configurable field, and pushes new items into
 * the ring buffer.
 *
 * Unlike WebSocket ingestors (which maintain persistent connections)
 * or webhook ingestors (which are passive receivers), poll ingestors
 * are active requesters on a timer.
 *
 * Designed as a single concrete class — all service-specific behavior
 * (response shape, event type, deduplication field) is parameterized
 * via `PollIngestorConfig` rather than requiring subclasses.
 *
 * @see https://developers.notion.com/reference (Notion — first implementor)
 * @see https://developers.linear.app/docs/graphql/working-with-the-graphql-api (Linear — first implementor)
 */

import { BaseIngestor } from '../base-ingestor.js';
import type { PollIngestorConfig } from '../types.js';
import { registerIngestorFactory } from '../registry.js';
import {
  OAUTH2_TOKEN_TIMEOUT_MS,
  POLL_BODY_ALLOWANCE_MS,
  POLL_REQUEST_TIMEOUT_MS,
  POLL_RESPONSE_MAX_BYTES,
  resolvePollHeadersTimeout,
  scrubSecrets,
} from '../../../shared/config.js';
import { createLogger } from '../../../shared/logger.js';
import { endpointPolicy, readJsonCapped, safeFetch } from '../../safe-fetch.js';
import { oauth2Authorize, type OAuth2Route } from '../../oauth/authenticate.js';
import { normalizeOutboundUrl } from '../../url-policy.js';
import { PUBLIC_ONLY, type EgressPolicy } from '../../../shared/egress-policy.js';
import type { TokenManager } from '../../oauth/token-manager.js';

const log = createLogger('poll');

// ── Constants ─────────────────────────────────────────────────────────

/** Maximum number of seen IDs to track for deduplication.
 *  When exceeded, oldest entries are pruned. */
const MAX_SEEN_IDS = 10_000;

/** Minimum allowed poll interval (to prevent accidental API flooding). */
const MIN_INTERVAL_MS = 5_000; // 5 seconds

/** Maximum consecutive errors before transitioning to 'error' state. */
const MAX_CONSECUTIVE_ERRORS = 10;

/** Deadlines for one poll, overriding the config-derived ones. For tests.
 *  The connection itself has undici's 10s connect timeout (the egress
 *  dispatcher). */
export interface PollTimings {
  /** Headers must arrive within this (ms). Default: the poll config's
   *  `headersTimeoutMs` (resolvePollHeadersTimeout). */
  headersTimeoutMs?: number;
  /** The whole poll — token, request, headers and body — within this (ms).
   *  Default: POLL_REQUEST_TIMEOUT_MS, or the headers deadline plus
   *  POLL_BODY_ALLOWANCE_MS if that is longer. */
  requestTimeoutMs?: number;
}

/** Abort reason for a poll cancelled by stop(); never reported. */
const STOPPED = Symbol('poll stopped');

// ── Poll Ingestor ─────────────────────────────────────────────────────

export class PollIngestor extends BaseIngestor {
  /**
   * Polls are single-flight: at most one is in flight, and the next is
   * scheduled (setTimeout, not setInterval) only once it has settled, so a
   * slow upstream delays polls instead of stacking them up.
   */
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** The poll in flight, if any. A second request for a poll joins it. */
  private inFlight: Promise<void> | null = null;
  /** The run (generation) the in-flight poll belongs to. */
  private inFlightGeneration = -1;
  /** Aborts the poll in flight: by stop(), or by one of its deadlines. */
  private pollAbort: AbortController | null = null;
  /** Bumped by every start() and stop(). A poll or timer from an earlier run
   *  sees a different value and does nothing more. */
  private generation = 0;
  /** Set by stop(), cleared by start(): a stop during the initial poll must
   *  win over it, so nothing is scheduled afterwards. */
  private stopRequested = false;
  private readonly headersTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly seenIds = new Set<string>();
  private consecutiveErrors = 0;

  private readonly url: string;
  /** The poll URL as the template wrote it, placeholders and all. This is
   *  what logs and errors show: the resolved URL can carry secrets
   *  (Telegram's bot token is a path segment). */
  private readonly shownUrl: string;
  /** The connection's allowlist; every redirect hop is checked against it. */
  private readonly allowedEndpoints: string[];
  /** Which addresses the poll URL may resolve to (the route's policy). */
  private readonly egress: EgressPolicy;
  private readonly intervalMs: number;
  private readonly method: string;
  private readonly body: unknown;
  private readonly deduplicateBy: string | undefined;
  private readonly responsePath: string | undefined;
  private readonly eventType: string;
  private readonly pollHeaders: Record<string, string>;
  private readonly useEtag: boolean;
  private lastEtag: string | null = null;

  /** Resolved headers from the parent connection route (injected by manager). */
  private readonly routeHeaders: Record<string, string>;

  /** OAuth2 wiring, when the connection mints its own tokens (injected by manager). */
  private readonly oauth2?: OAuth2PollOptions;
  /** Why the resolved poll URL was refused, if it was. Nothing is sent then. */
  private readonly urlError?: string;
  /** The token on the most recent poll. */
  private currentToken?: string;
  /** The last few tokens this poller has sent, for scrubbing error text. */
  private readonly recentTokens: string[] = [];

  constructor(
    connectionAlias: string,
    secrets: Record<string, string>,
    pollConfig: PollIngestorConfig,
    /** Pre-resolved headers from the connection's route. */
    routeHeaders: Record<string, string>,
    bufferSize?: number,
    instanceId?: string,
    /** Omitted for non-oauth2 routes, whose behaviour is unchanged. */
    oauth2?: OAuth2PollOptions,
    /** The connection's allowlist; the resolved poll URL must match it. */
    allowedEndpoints: string[] = [],
    egress: EgressPolicy = PUBLIC_ONLY,
    timings: PollTimings = {},
  ) {
    super(connectionAlias, 'poll', secrets, bufferSize, instanceId);
    this.egress = egress;
    this.headersTimeoutMs =
      timings.headersTimeoutMs ?? resolvePollHeadersTimeout(pollConfig.headersTimeoutMs);
    this.requestTimeoutMs =
      timings.requestTimeoutMs ??
      Math.max(POLL_REQUEST_TIMEOUT_MS, this.headersTimeoutMs + POLL_BODY_ALLOWANCE_MS);
    this.oauth2 = oauth2;

    // Resolve ${VAR} placeholders in URL
    // Listener params (agent-settable through set_listener_params) land in
    // `secrets` and so in the URL, unencoded. Apply the same checks as a
    // proxied request: no control characters or dot segments, and the
    // normalized URL must be allowlisted. `CAL_ID=../../drive/v3/files#`
    // would otherwise send the connection's token elsewhere on the host and
    // hand back the response as events.
    this.shownUrl = pollConfig.url;
    this.allowedEndpoints = allowedEndpoints;
    const resolvedUrl = PollIngestor.resolvePlaceholders(pollConfig.url, secrets);
    try {
      this.url = normalizeOutboundUrl(resolvedUrl, allowedEndpoints, pollConfig.url);
    } catch (err) {
      this.url = resolvedUrl;
      this.urlError =
        `${(err as Error).message} (after listener params were substituted). ` +
        'Fix the listener params; the listener will not poll.';
    }
    this.intervalMs = Math.max(pollConfig.intervalMs, MIN_INTERVAL_MS);
    this.method = (pollConfig.method ?? 'GET').toUpperCase();
    this.body = pollConfig.body;
    this.deduplicateBy = pollConfig.deduplicateBy;
    this.responsePath = pollConfig.responsePath;
    this.eventType = pollConfig.eventType ?? 'poll';
    this.useEtag = pollConfig.etag ?? false;
    this.routeHeaders = routeHeaders;

    // Resolve ${VAR} placeholders in poll-specific headers
    this.pollHeaders = {};
    if (pollConfig.headers) {
      for (const [k, v] of Object.entries(pollConfig.headers)) {
        this.pollHeaders[k] = PollIngestor.resolvePlaceholders(v, secrets);
      }
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.urlError) {
      this.state = 'error';
      this.errorMessage = this.urlError;
      log.error(`${this.connectionAlias}: ${this.urlError}`);
      return;
    }
    this.stopRequested = false;
    const generation = ++this.generation;
    this.state = 'starting';
    // Never the resolved URL: it can carry secrets. The template is scrubbed
    // too, in case a template author wrote a literal secret into it.
    log.info(
      `Starting poll ingestor for ${this.connectionAlias} ` +
        `(${this.method} ${this.scrub(this.shownUrl)}, every ${this.intervalMs}ms)`,
    );

    // Do an initial poll immediately
    await this.runPoll(generation);

    // Stopped during the initial poll: stay stopped, with nothing scheduled.
    if (this.stoppedSinceStart() || generation !== this.generation) {
      this.state = 'stopped';
      return;
    }

    // Then poll again intervalMs after each poll settles.
    // If the initial poll succeeded, state is already 'connected'.
    // If it failed, state is 'reconnecting' — the next poll retries.
    this.scheduleNext(generation);
  }

  /** Read through a call: stop() can set it while start() awaits. */
  private stoppedSinceStart(): boolean {
    return this.stopRequested;
  }

  stop(_permanent?: boolean): Promise<void> {
    this.stopRequested = true;
    this.generation++;
    this.state = 'stopped';
    this.clearTimer();
    // Cancel the poll in flight: its request, headers wait and body read. It
    // settles without touching state or the buffer (see pollOnce()).
    this.pollAbort?.abort(STOPPED);
    return Promise.resolve();
  }

  private clearTimer(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Arm the next poll, unless this run was stopped or gave up. The delay is
   *  the fixed interval, after errors too: a failing upstream is retried at
   *  the normal rate until MAX_CONSECUTIVE_ERRORS, never faster. */
  private scheduleNext(generation: number): void {
    if (generation !== this.generation || this.stopRequested || this.state === 'error') return;
    this.clearTimer();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runPoll(generation).then(() => this.scheduleNext(generation));
    }, this.intervalMs);
  }

  /** Run a poll, or join the one in flight. */
  private runPoll(generation: number): Promise<void> {
    if (this.inFlight) {
      if (this.inFlightGeneration === generation) return this.inFlight;
      // A poll from before a stop is still settling (it was aborted): let it
      // finish, then poll for this run. Still one request at a time.
      return this.inFlight.then(() =>
        generation === this.generation ? this.runPoll(generation) : undefined,
      );
    }
    const controller = new AbortController();
    this.pollAbort = controller;
    const deadline = Date.now() + this.requestTimeoutMs;
    const overall = setTimeout(() => {
      controller.abort(new Error(`poll timed out after ${this.requestTimeoutMs}ms`));
    }, this.requestTimeoutMs);
    const run = this.pollOnce(generation, controller, deadline).finally(() => {
      clearTimeout(overall);
      if (this.pollAbort === controller) this.pollAbort = null;
      this.inFlight = null;
    });
    this.inFlight = run;
    this.inFlightGeneration = generation;
    return run;
  }

  // ── Core poll logic ──────────────────────────────────────────────

  /** Whether this poll was cancelled by stop() (or a restart since). */
  private cancelled(generation: number, controller: AbortController): boolean {
    return generation !== this.generation || controller.signal.reason === STOPPED;
  }

  /** One poll for the current run, single-flight like a scheduled one. */
  private poll(): Promise<void> {
    return this.runPoll(this.generation);
  }

  private async pollOnce(
    generation: number,
    controller: AbortController,
    /** The overall deadline (epoch ms); the token request must fit in it. */
    deadline: number,
  ): Promise<void> {
    const { signal } = controller;
    try {
      // Build headers: route headers (from connection template) merged with poll-specific headers
      const headers: Record<string, string> = {
        ...this.routeHeaders,
        ...this.pollHeaders,
      };

      // Add ETag conditional request header if enabled and we have a cached ETag
      if (this.useEtag && this.lastEtag) {
        headers['If-None-Match'] = this.lastEtag;
      }

      // Build request options
      const fetchOptions: { method: string; headers: Record<string, string>; body?: string } = {
        method: this.method,
        headers,
      };

      // Add body for POST/PUT/PATCH
      if (this.body !== undefined && this.method !== 'GET' && this.method !== 'HEAD') {
        if (typeof this.body === 'string') {
          fetchOptions.body = PollIngestor.resolvePlaceholders(this.body, this.secrets);
        } else {
          const serialized = JSON.stringify(this.body);
          fetchOptions.body = PollIngestor.resolvePlaceholders(serialized, this.secrets);
          // Ensure Content-Type is set for JSON bodies
          if (!headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = 'application/json';
          }
        }
      }

      // OAuth2 routes: put a managed token on the request. The route itself
      // can't set Authorization (validation), but a template's poll headers
      // could; the minted token wins.
      if (this.oauth2) await this.applyToken(headers, false, signal, deadline);
      signal.throwIfAborted();

      // Route headers carry the connection's credentials, so a redirect is
      // only followed to a URL on the poll URL's own origin that the
      // connection's allowlist also accepts (the same per-hop check as a
      // proxied request); any other 3xx comes back unfollowed and is an
      // error. Fetch failures are redacted: their text can quote the URL.
      // The signal covers connect, headers and body; headers have their own,
      // shorter deadline on top.
      const send = async () => {
        const headersTimer = setTimeout(() => {
          controller.abort(
            new Error(
              `poll timed out waiting for response headers after ${this.headersTimeoutMs}ms`,
            ),
          );
        }, this.headersTimeoutMs);
        try {
          return await safeFetch(this.url, {
            ...fetchOptions,
            signal,
            isAllowed: endpointPolicy(this.allowedEndpoints, { sameOriginAs: this.url }),
            egress: this.egress,
            redactErrors: true,
          });
        } finally {
          clearTimeout(headersTimer);
        }
      };
      let { response } = await send();

      // A 401 on an oauth2 route: mint a fresh token and poll again, once. A
      // second 401 falls through to the normal error handling below.
      // Skipped when the token manager declines to re-mint (token too new).
      if (
        this.oauth2 &&
        response.status === 401 &&
        (await this.applyToken(headers, true, signal, deadline))
      ) {
        await response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
        ({ response } = await send());
      }
      // Stopped (or past a deadline) just as the headers came in.
      signal.throwIfAborted();

      // Handle ETag 304 Not Modified — no new data, not an error
      if (this.useEtag && response.status === 304) {
        this.consecutiveErrors = 0;
        if (this.state !== 'connected') this.state = 'connected';
        log.debug(`${this.connectionAlias}: 304 Not Modified (ETag cache hit)`);
        return;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status >= 300 && response.status < 400) {
          throw new Error(
            `HTTP ${response.status} redirect not followed` +
              this.shownLocation(response.headers.get('location')) +
              ": polls only follow redirects on the poll URL's own origin to URLs the " +
              "connection's allowlist accepts",
          );
        }
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      // Store ETag for subsequent conditional requests
      if (this.useEtag) {
        const etag = response.headers.get('etag');
        if (etag) this.lastEtag = etag;
      }

      // Capped, counted after decompression; the overall deadline still runs.
      const responseBody = await readJsonCapped(response, POLL_RESPONSE_MAX_BYTES);
      // Stopped while the body was read: push nothing.
      signal.throwIfAborted();

      // Extract items array from response using responsePath
      const items = this.extractItems(responseBody);

      if (!Array.isArray(items)) {
        throw new Error(
          `Expected array at responsePath "${this.responsePath ?? '(root)'}", got ${typeof items}`,
        );
      }

      // Process each item
      let newItemCount = 0;
      for (const item of items) {
        if (this.shouldPush(item)) {
          const idempotencyKey = this.extractItemIdempotencyKey(item);
          this.pushEvent(this.eventType, item, idempotencyKey);
          newItemCount++;
        }
      }

      // Success — reset error state
      this.consecutiveErrors = 0;
      if (this.state !== 'connected') {
        this.state = 'connected';
      }

      if (newItemCount > 0) {
        log.info(`${this.connectionAlias}: ${newItemCount} new item(s) from ${items.length} total`);
      }
      log.debug(
        `${this.connectionAlias}: poll complete — ${items.length} items, ${newItemCount} new`,
      );
    } catch (err) {
      // Cancelled by stop(): not an error, and nothing more to do.
      if (this.cancelled(generation, controller)) return;
      this.consecutiveErrors++;
      // A deadline's own reason says which one fired; fetch's wrapping of it
      // would not.
      const reason: unknown = signal.aborted ? signal.reason : undefined;
      const cause = reason instanceof Error ? reason : err;
      const raw = cause instanceof Error ? cause.message : String(cause);
      const message = this.scrub(raw);
      this.errorMessage = message;
      // A terminal OAuth2 failure (invalid_grant, refused scopes…) will fail
      // the same way on every poll: stop now rather than spin.
      const terminal = (err as { terminal?: unknown } | null)?.terminal === true;

      if (terminal || this.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        this.state = 'error';
        log.error(
          terminal
            ? `${this.connectionAlias}: OAuth2 token failure, giving up: ${message}`
            : `${this.connectionAlias}: ${MAX_CONSECUTIVE_ERRORS} consecutive errors, giving up: ${message}`,
        );
        // Nothing more is scheduled (scheduleNext checks the state).
        this.clearTimer();
      } else {
        this.state = 'reconnecting';
        log.warn(
          `${this.connectionAlias}: poll failed (attempt ${this.consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}): ${message}`,
        );
      }
    }
  }

  // ── Response parsing ──────────────────────────────────────────────

  /**
   * Extract items from the response using the configured responsePath.
   * E.g., "results" extracts response.results,
   * "data.issues.nodes" extracts response.data.issues.nodes.
   * If no responsePath, returns the response itself (expects a top-level array).
   */
  private extractItems(responseBody: unknown): unknown {
    if (!this.responsePath) return responseBody;

    const parts = this.responsePath.split('.');
    let current: unknown = responseBody;

    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }

    return current;
  }

  // ── Deduplication ──────────────────────────────────────────────────

  /**
   * Resolve a dot-separated path on an object.
   * E.g., "data.name" on { data: { name: "t3_abc" } } → "t3_abc".
   * Single-segment paths (e.g., "id") resolve as a simple property lookup.
   */
  private static resolveNestedPath(obj: unknown, dotPath: string): unknown {
    if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;

    const parts = dotPath.split('.');
    let current: unknown = obj;

    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }

    return current;
  }

  /**
   * Check if an item should be pushed into the buffer (dedup check).
   * Returns true if the item is new (not previously seen).
   * Supports dot-separated paths in `deduplicateBy` (e.g., "data.name").
   */
  private shouldPush(item: unknown): boolean {
    if (!this.deduplicateBy) return true;

    const idValue = PollIngestor.resolveNestedPath(item, this.deduplicateBy);
    if (idValue === undefined || idValue === null) return true;

    // Ensure safe stringification: only accept primitives for dedup IDs
    const id =
      typeof idValue === 'string' || typeof idValue === 'number' || typeof idValue === 'boolean'
        ? String(idValue)
        : JSON.stringify(idValue);

    if (this.seenIds.has(id)) return false;

    // Add to seen set, prune if over limit
    this.seenIds.add(id);
    if (this.seenIds.size > MAX_SEEN_IDS) {
      this.pruneSeenIds();
    }

    return true;
  }

  /**
   * Prune the seen IDs set to prevent unbounded memory growth.
   * Removes the oldest half of entries. Since Set preserves insertion order,
   * we can iterate and delete the first N entries.
   */
  private pruneSeenIds(): void {
    const pruneCount = Math.floor(this.seenIds.size / 2);
    let removed = 0;
    for (const id of this.seenIds) {
      if (removed >= pruneCount) break;
      this.seenIds.delete(id);
      removed++;
    }
    log.debug(
      `${this.connectionAlias}: pruned ${removed} seen IDs (${this.seenIds.size} remaining)`,
    );
  }

  // ── Idempotency ─────────────────────────────────────────────────

  /**
   * Extract an idempotency key from a poll item using the `deduplicateBy` field.
   * Supports dot-separated paths (e.g., "data.name").
   * Returns `undefined` if no dedup field is configured or the field is absent.
   */
  private extractItemIdempotencyKey(item: unknown): string | undefined {
    if (!this.deduplicateBy) return undefined;

    const idValue = PollIngestor.resolveNestedPath(item, this.deduplicateBy);
    if (idValue === undefined || idValue === null) return undefined;

    const id =
      typeof idValue === 'string' || typeof idValue === 'number' || typeof idValue === 'boolean'
        ? String(idValue)
        : JSON.stringify(idValue);

    return `poll:${this.connectionAlias}:${id}`;
  }

  // ── OAuth2 ─────────────────────────────────────────────────────────

  /** The minted tokens are withheld like any header secret: scrub them from
   *  events (an upstream may echo the request) and from error text. */
  protected override extraScrubValues(): Record<string, string> {
    return Object.fromEntries(this.recentTokens.map((t, i) => [`OAUTH2_ACCESS_TOKEN_${i}`, t]));
  }

  /** ` (Location: origin/path)` for an error message, or ''. The query is
   *  dropped and the rest scrubbed: an upstream can echo request secrets. */
  private shownLocation(location: string | null): string {
    if (!location || !URL.canParse(location, this.url)) return '';
    const target = new URL(location, this.url);
    return ` (Location: ${this.scrub(target.origin + target.pathname)})`;
  }

  /** Replace every secret and recent token in `text` with its placeholder. */
  private scrub(text: string): string {
    return scrubSecrets(text, { ...this.errorScrubValues(), ...this.extraScrubValues() });
  }

  /**
   * Mint (or reuse) the token and set it; returns whether it changed. The
   * token request is part of the poll: its timeout is what is left of the
   * poll's deadline (at most OAUTH2_TOKEN_TIMEOUT_MS), and an abort (stop, or
   * a deadline) ends the wait at once. A mint already sent still completes in
   * the token manager and is cached for the next poll.
   */
  private async applyToken(
    headers: Record<string, string>,
    forceRefresh: boolean,
    signal: AbortSignal,
    deadline: number,
  ): Promise<boolean> {
    const opts = this.oauth2!;
    const previous = this.currentToken;
    signal.throwIfAborted();
    const minting = oauth2Authorize(opts.route, opts.caller, {
      timeoutMs: Math.max(1, Math.min(OAUTH2_TOKEN_TIMEOUT_MS, deadline - Date.now())),
      forceRefresh,
      ...(forceRefresh && previous !== undefined && { rejectedToken: previous }),
      ...(opts.tokenManager && { tokenManager: opts.tokenManager }),
    });
    const auth = await untilAborted(minting, signal);
    this.currentToken = auth.accessToken;
    for (const token of Object.values(auth.scrub)) {
      if (this.recentTokens.includes(token)) continue;
      this.recentTokens.push(token);
      if (this.recentTokens.length > 4) this.recentTokens.shift();
    }
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'authorization') Reflect.deleteProperty(headers, k);
    }
    headers.Authorization = auth.authorization;
    return auth.accessToken !== previous;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  /**
   * Resolve ${VAR} placeholders in a string using a secrets map.
   */
  static resolvePlaceholders(str: string, secrets: Record<string, string>): string {
    return str.replace(/\$\{(\w+)\}/g, (match, name: string) => {
      if (name in secrets) return secrets[name];
      return match;
    });
  }
}

/** `promise`, or a rejection with the signal's reason as soon as it aborts.
 *  A rejection of `promise` after the abort is swallowed. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    if (signal.aborted) {
      promise.catch(() => undefined);
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- passes the original rejection through
        reject(err);
      },
    );
  });
}

/** What a poller on an oauth2 route needs to mint tokens. */
export interface OAuth2PollOptions {
  /** The resolved route (full secrets: the oauth2 credentials are signer-only
   *  and absent from the listener's own secret map). */
  route: OAuth2Route;
  /** Caller the token is minted for. */
  caller: string;
  /** Defaults to the shared manager. */
  tokenManager?: TokenManager;
}

// ── Self-registration ──────────────────────────────────────────────────

registerIngestorFactory('poll', (connectionAlias, config, secrets, bufferSize, instanceId) => {
  if (!config.poll) {
    log.error(`Missing poll config for ${connectionAlias}`);
    return null;
  }

  // OAuth2 wiring the manager attached (see IngestorManager.attachOAuth2).
  const { _oauth2Route: oauth2Route, _caller: caller } = config as {
    _oauth2Route?: OAuth2Route;
    _caller?: string;
  };
  if (oauth2Route?.oauth2 && !caller) {
    // Never mint without an identity, and never poll an oauth2 route unauthenticated.
    log.error(`Poll ingestor for ${connectionAlias}: oauth2 route without a caller; not started`);
    return null;
  }

  return new PollIngestor(
    connectionAlias,
    secrets,
    config.poll,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unnecessary-condition -- route headers injected by manager via private property; may be absent
    ((config as any)._resolvedRouteHeaders as Record<string, string>) ?? {},
    bufferSize,
    instanceId,
    oauth2Route?.oauth2 && caller ? { route: oauth2Route, caller } : undefined,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- attached by the manager
    ((config as any)._allowedEndpoints as string[] | undefined) ?? [],
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- attached by the manager
    ((config as any)._egress as EgressPolicy | undefined) ?? PUBLIC_ONLY,
  );
});
