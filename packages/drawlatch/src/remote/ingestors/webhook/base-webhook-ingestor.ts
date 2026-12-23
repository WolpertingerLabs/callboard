/**
 * Generic webhook ingestor base class.
 *
 * A passive ingestor that receives HTTP POST requests from webhook providers
 * and buffers them in the ring buffer for retrieval via `poll_events`.
 *
 * Unlike WebSocket ingestors (which maintain outbound connections), webhook
 * ingestors are receivers — the Express server dispatches incoming webhook
 * requests to matching ingestor instances via `handleWebhook()`.
 *
 * Subclasses implement service-specific signature verification and event
 * extraction by overriding `verifySignature()`, `extractEventType()`, and
 * `extractEventData()`.
 *
 * When a `lifecycle` config is present on the webhook config, this class
 * automatically manages webhook registration with the external service:
 * - On `start()`: lists existing webhooks, cleans up stale ones, registers new
 * - On `stop(permanent=true)`: unregisters the webhook (deletion/shutdown only)
 *
 * @see GitHubWebhookIngestor
 * @see StripeWebhookIngestor
 */

import { PUBLIC_ONLY, type EgressPolicy } from '../../../shared/egress-policy.js';
import { BaseIngestor } from '../base-ingestor.js';
import type { WebhookIngestorConfig, IngestorStatus } from '../types.js';
import type { WebhookRegistrationState } from './lifecycle-types.js';
import { LifecycleUrlError, WebhookLifecycleManager } from './webhook-lifecycle-manager.js';
import { resolvePlaceholders, scrubSecrets } from '../../../shared/config.js';
import { createLogger } from '../../../shared/logger.js';
import { ReplayStore, bodyHash } from './replay-store.js';

const log = createLogger('webhook');

// ── Abstract Webhook Ingestor ──────────────────────────────────────────

export abstract class WebhookIngestor extends BaseIngestor {
  /** The path segment this ingestor listens on (e.g., 'github' → /webhooks/github). */
  readonly webhookPath: string;

  /** The name of the secret key in the resolved secrets used for signature verification. */
  protected readonly signatureSecretName: string | undefined;

  /** The header name containing the webhook signature. */
  protected readonly signatureHeader: string | undefined;

  /** Event types to buffer (empty = all). From the template, or the caller's
   *  `eventFilter` override / listener param (IngestorManager.mergeIngestorConfig). */
  protected readonly eventFilter: string[];

  /** Delivery bindings of accepted signed deliveries (replay-store.ts). Memory
   *  only until the manager attaches its persistent store for this listener. */
  private replayStore: ReplayStore = new ReplayStore();

  /** Resolved callback URL (with ${VAR} placeholders replaced). */
  protected readonly resolvedCallbackUrl: string | undefined;

  /** Lifecycle manager for auto-registration (null if no lifecycle config). */
  private readonly lifecycleManager: WebhookLifecycleManager | null;

  /** Runtime state of the webhook registration. */
  protected registrationState: WebhookRegistrationState | null = null;

  /** A stop() since the last start(), and whether it was permanent. A stop
   *  that lands while start() is registering is honoured when it finishes. */
  private stopRequested: 'stop' | 'permanent' | undefined;

  constructor(
    connectionAlias: string,
    secrets: Record<string, string>,
    webhookConfig: WebhookIngestorConfig,
    bufferSize?: number,
    instanceId?: string,
  ) {
    super(connectionAlias, 'webhook', secrets, bufferSize, instanceId);
    this.webhookPath = webhookConfig.path;
    this.signatureHeader = webhookConfig.signatureHeader;
    this.signatureSecretName = webhookConfig.signatureSecret;
    this.eventFilter = Array.isArray(webhookConfig.eventFilter)
      ? webhookConfig.eventFilter.filter((t): t is string => typeof t === 'string')
      : [];

    // Resolve callbackUrl from secrets if it contains ${VAR} placeholders
    if (webhookConfig.callbackUrl) {
      this.resolvedCallbackUrl = resolvePlaceholders(webhookConfig.callbackUrl, secrets);
    }

    // Initialize lifecycle manager if lifecycle config is present
    if (webhookConfig.lifecycle) {
      this.lifecycleManager = new WebhookLifecycleManager(
        webhookConfig.lifecycle,
        secrets,
        // Attached by IngestorManager.attachWebhookAllowlist.
        (webhookConfig as { _allowedEndpoints?: string[] })._allowedEndpoints ?? [],
        (webhookConfig as { _egress?: EgressPolicy })._egress ?? PUBLIC_ONLY,
      );
    } else {
      this.lifecycleManager = null;
    }
  }

  /**
   * Start the webhook ingestor.
   *
   * If a lifecycle config is present, attempts to auto-register the webhook
   * with the external service before setting state to 'connected'.
   * Registration failures are logged but never prevent the ingestor from starting
   * (graceful degradation).
   */
  async start(): Promise<void> {
    this.stopRequested = undefined;
    // Attempt lifecycle registration if configured
    if (this.lifecycleManager && this.resolvedCallbackUrl) {
      try {
        this.registrationState = await this.lifecycleManager.ensureRegistered(
          this.resolvedCallbackUrl,
          this.getModelId(),
        );
        if (this.registrationState.registered) {
          log.info(
            `Webhook auto-registered for ${this.connectionAlias} ` +
              `(ID: ${this.registrationState.webhookId})`,
          );
        } else if (this.registrationState.error) {
          log.warn(
            `Webhook auto-registration failed for ${this.connectionAlias}: ` +
              this.registrationState.error,
          );
        }
      } catch (err) {
        // A lifecycle URL that fails the URL policy is a configuration error
        // (usually a listener param): nothing was sent, and the listener
        // stays down rather than silently running unregistered.
        if (err instanceof LifecycleUrlError) {
          this.state = 'error';
          this.errorMessage = err.message;
          log.error(`${this.connectionAlias}: ${err.message}`);
          return;
        }
        const error = scrubSecrets(
          err instanceof Error ? err.message : String(err),
          this.errorScrubValues(),
        );
        log.warn(`Webhook lifecycle error for ${this.connectionAlias}: ${error}`);
        this.registrationState = {
          registered: false,
          error,
          lastAttempt: new Date().toISOString(),
        };
      }
    }

    // Stopped while registering: stay stopped, and if that stop was permanent
    // (the instance was deleted), undo a registration that finished after it.
    const pendingStop = this.stopSinceStart();
    if (pendingStop) {
      const permanent = pendingStop === 'permanent';
      this.stopRequested = undefined;
      await this.stop(permanent);
      return;
    }

    // Always proceed to connected state (graceful degradation)
    this.state = 'connected';
    log.info(
      `Webhook ingestor ready for ${this.connectionAlias} ` +
        `(path: /webhooks/${this.webhookPath})`,
    );
  }

  /**
   * Stop the webhook ingestor.
   *
   * When `permanent` is true (server shutdown or instance deletion), unregisters
   * the webhook from the external service if one was registered.
   * Regular stops (pause/restart) leave the webhook intact.
   */
  /** Read through a call: stop() can set it while start() awaits. */
  private stopSinceStart(): 'stop' | 'permanent' | undefined {
    return this.stopRequested;
  }

  async stop(permanent?: boolean): Promise<void> {
    // Seen by a start() still registering; a permanent stop isn't downgraded.
    if (this.stopRequested !== 'permanent') {
      this.stopRequested = permanent ? 'permanent' : 'stop';
    }
    // Unregister webhook on permanent stop if we have a registered webhook
    if (
      permanent &&
      this.lifecycleManager &&
      this.registrationState?.registered &&
      this.registrationState.webhookId
    ) {
      try {
        await this.lifecycleManager.unregister(this.registrationState.webhookId);
        log.info(`Webhook unregistered for ${this.connectionAlias}`);
      } catch (err) {
        log.warn(
          `Webhook unregistration failed for ${this.connectionAlias}: ` +
            scrubSecrets(err instanceof Error ? err.message : String(err), this.errorScrubValues()),
        );
      }
    }

    this.state = 'stopped';
  }

  // ── Lifecycle hooks for subclasses ───────────────────────────────────

  /**
   * Return the model/resource ID for multi-instance webhook registration.
   *
   * Override in subclasses that support multi-instance webhooks (e.g., Trello
   * board ID, GitHub repo name). Used by the lifecycle manager to match
   * existing webhooks and clean up stale registrations.
   *
   * Default: undefined (single-instance).
   */
  protected getModelId(): string | undefined {
    return undefined;
  }

  // ── Status ─────────────────────────────────────────────────────────────

  /** Return status including webhook registration state. */
  override getStatus(): IngestorStatus {
    const status = super.getStatus();

    if (this.registrationState) {
      status.webhookRegistration = {
        registered: this.registrationState.registered,
        ...(this.registrationState.webhookId && { webhookId: this.registrationState.webhookId }),
        // Scrubbed here as well as in the lifecycle manager: this is the one
        // place every registration error passes on its way to ingestor_status.
        ...(this.registrationState.error && {
          error: scrubSecrets(this.registrationState.error, this.errorScrubValues()),
        }),
      };
    }

    return status;
  }

  // ── Pre-body header check ─────────────────────────────────────────────

  /**
   * Whether a delivery with these headers could pass {@link verifySignature}.
   * Checked before the body is read, so a sender without a signature can't
   * make the daemon read its body: when verification is configured, the
   * signature header must be present and plausible (printable ASCII, at most
   * 4 KiB). Nothing is verified here; the HMAC is checked once the body is in.
   */
  mayHaveValidSignature(headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.signatureSecretName || !this.signatureHeader) return true;
    const raw = headers[this.signatureHeaderName()];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 4096 &&
      /^[\x20-\x7e]+$/.test(value)
    );
  }

  /** The (lower-case) header {@link verifySignature} reads the signature from. */
  protected signatureHeaderName(): string {
    return (this.signatureHeader ?? '').toLowerCase();
  }

  // ── Abstract methods for subclasses ───────────────────────────────────

  /**
   * Verify the webhook signature.
   *
   * Called before any body parsing. Subclasses implement service-specific
   * signature verification logic (e.g., HMAC-SHA256 for GitHub, timestamp
   * + HMAC for Stripe).
   *
   * @param headers - The raw HTTP request headers.
   * @param rawBody - The raw request body as a Buffer.
   * @returns An object with `valid: true` if verification passed or was skipped,
   *          or `valid: false` with a `reason` string if verification failed.
   */
  protected abstract verifySignature(
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): { valid: boolean; reason?: string };

  /**
   * Extract the event type from the webhook request.
   *
   * Some providers encode the event type in a header (GitHub: `X-GitHub-Event`),
   * others in the JSON body (Stripe: `body.type`).
   *
   * @param headers - The raw HTTP request headers.
   * @param body - The parsed JSON body.
   * @returns The event type string (e.g., 'push', 'payment_intent.succeeded').
   */
  protected abstract extractEventType(
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): string;

  /**
   * Extract the event data to push into the ring buffer.
   *
   * Subclasses determine the shape of the data stored for each event.
   * For example, GitHub stores `{ deliveryId, event, payload }` while
   * Stripe stores `{ eventId, type, payload }`.
   *
   * @param headers - The raw HTTP request headers.
   * @param body - The parsed JSON body.
   * @returns The data object to store in the ring buffer.
   */
  protected abstract extractEventData(
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): unknown;

  /**
   * Instance-level content filter for multi-instance webhook discrimination.
   *
   * Called after signature verification and body parsing. Override in subclasses
   * to filter webhooks by resource (e.g., Trello board ID, GitHub repo name).
   * Return false to silently skip the webhook for this instance.
   *
   * Default: accept all webhooks.
   */
  protected shouldAcceptPayload(_body: unknown): boolean {
    return true;
  }

  /**
   * Extract a service-specific idempotency key from the webhook request.
   *
   * Subclasses override this to return a unique key for deduplication
   * (e.g., GitHub's `X-GitHub-Delivery` header, Stripe's `body.id`).
   *
   * When a key is returned, duplicate events with the same key are silently
   * dropped by the base ingestor's ring buffer.
   *
   * @param headers - The raw HTTP request headers.
   * @param body - The parsed JSON body.
   * @returns A unique idempotency key string, or `undefined` to use a fallback.
   */
  protected extractIdempotencyKey(
    _headers: Record<string, string | string[] | undefined>,
    _body: unknown,
  ): string | undefined {
    return undefined;
  }

  /**
   * The delivery's identity for replay protection, read once the signature
   * has been verified and the body parsed:
   *  - `{ id }`: the provider's delivery or event ID, bound to the body hash;
   *  - `{ refuse }`: refuse the delivery (e.g. a required ID is missing);
   *  - `undefined`: no natural ID, so the body hash alone is the identity.
   *
   * Only consulted when signature verification is configured: an unsigned
   * endpoint accepts forged bodies anyway, and providers without signatures
   * may legitimately send identical bodies.
   */
  protected deliveryIdentity(
    _headers: Record<string, string | string[] | undefined>,
    _body: unknown,
  ): { id: string } | { refuse: string } | undefined {
    return undefined;
  }

  /**
   * Why a signed delivery is too old (or too far in the future) to accept,
   * judged from a timestamp the signature covers; undefined if it is fresh
   * or the provider signs no timestamp. Default: undefined.
   */
  protected staleReason(
    _headers: Record<string, string | string[] | undefined>,
    _body: unknown,
  ): string | undefined {
    return undefined;
  }

  /**
   * Whether the delivery ID is inside the signed body (Stripe's event ID,
   * Trello's action ID). Then only the provider can produce the same ID with
   * a different body (a re-serialised retry), so such a conflict is
   * acknowledged and dropped rather than refused: repeated 4xx answers can
   * get an endpoint disabled. GitHub's ID is an unsigned header, so a
   * conflict there is a replay and is refused. Default: false.
   */
  protected readonly deliveryIdIsSigned: boolean = false;

  /** Whether deliveries are signature-verified, so replay protection applies. */
  protected get verifiesSignatures(): boolean {
    return Boolean(this.signatureSecretName && this.signatureHeader);
  }

  /**
   * Use this store for replay bindings. The manager passes one per listener
   * key, persisted under the config directory and kept across restarts.
   */
  attachReplayStore(store: ReplayStore): void {
    this.replayStore = store;
  }

  /** How long a replay binding is kept, for subclasses' staleness windows. */
  protected get replayRetentionMs(): number {
    return this.replayStore.retentionMs;
  }

  // ── Webhook handling ──────────────────────────────────────────────────

  /**
   * Handle an incoming webhook request.
   *
   * Called by the Express route handler when a POST arrives at
   * `/webhooks/:path` that matches this ingestor's `webhookPath`.
   *
   * Orchestrates the full pipeline: verify → parse → replay check → filter →
   * extract → buffer. A delivery refused or filtered at any step is neither
   * buffered nor emitted (so no trigger sees it).
   *
   * @param headers - The raw HTTP request headers.
   * @param rawBody - The raw request body as a Buffer (needed for signature verification).
   * @returns An object indicating whether the webhook was accepted or rejected.
   */
  handleWebhook(
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): { accepted: boolean; reason?: string } {
    log.debug(`${this.connectionAlias} received webhook (${rawBody.length} bytes)`);

    // 1. Signature verification (delegated to subclass)
    const verification = this.verifySignature(headers, rawBody);
    if (!verification.valid) {
      log.debug(`${this.connectionAlias} webhook rejected: ${verification.reason}`);
      return { accepted: false, reason: verification.reason };
    }

    // 2. Parse body
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf-8'));
    } catch {
      return { accepted: false, reason: 'Invalid JSON body' };
    }

    // 3. Replay protection, for signed deliveries: a stale signed timestamp,
    //    a missing required ID, or a body/ID pair that contradicts an earlier
    //    delivery is refused; an exact repeat is acknowledged and dropped.
    let replay: { id: string; hash: string } | undefined;
    if (this.verifiesSignatures) {
      const stale = this.staleReason(headers, body);
      if (stale) {
        log.warn(`${this.connectionAlias} webhook refused: ${stale}`);
        return { accepted: false, reason: stale };
      }
      const identity = this.deliveryIdentity(headers, body);
      if (identity && 'refuse' in identity) {
        log.warn(`${this.connectionAlias} webhook refused: ${identity.refuse}`);
        return { accepted: false, reason: identity.refuse };
      }
      const hash = bodyHash(rawBody);
      const id = identity?.id ?? `body:${hash}`;
      const verdict = this.replayStore.check(id, hash);
      if (verdict === 'duplicate') {
        log.debug(`${this.connectionAlias} duplicate delivery dropped`);
        return { accepted: true, reason: 'Duplicate delivery' };
      }
      if (verdict === 'conflict' && this.deliveryIdIsSigned) {
        log.warn(
          `${this.connectionAlias} delivery dropped: its signed ID was already seen with ` +
            'a different body',
        );
        return { accepted: true, reason: 'Conflicting delivery dropped' };
      }
      if (verdict === 'conflict') {
        log.warn(
          `${this.connectionAlias} webhook refused: its body or delivery ID was already ` +
            'seen with a different counterpart (a replay)',
        );
        return { accepted: false, reason: 'Replayed delivery' };
      }
      replay = { id, hash };
    }

    // 4. Instance-level content filter (for multi-instance discrimination)
    if (!this.shouldAcceptPayload(body)) {
      if (replay) this.replayStore.record(replay.id, replay.hash);
      return { accepted: true, reason: 'Not for this instance' };
    }

    // 5. Determine event type (delegated to subclass)
    const eventType = this.extractEventType(headers, body);

    // 6. Event filter: an excluded type is never buffered or emitted.
    if (this.eventFilter.length > 0 && !this.eventFilter.includes(eventType)) {
      if (replay) this.replayStore.record(replay.id, replay.hash);
      return { accepted: true, reason: 'Filtered out' };
    }

    // 7. Extract event data (delegated to subclass)
    const data = this.extractEventData(headers, body);

    // 8. Extract idempotency key (delegated to subclass, fallback in pushEvent)
    const idempotencyKey = this.extractIdempotencyKey(headers, body);

    // 9. Push event into ring buffer (dedup handled by base class)
    log.debug(`${this.connectionAlias} dispatching webhook event: ${eventType}`);
    const outcome = this.pushEvent(eventType, data, idempotencyKey);

    // Bound only once the event is in (or already was): one dropped over the
    // rate budget stays unbound, so a manual redelivery of it is accepted.
    if (replay && outcome !== 'dropped') this.replayStore.record(replay.id, replay.hash);
    if (outcome === 'dropped') return { accepted: true, reason: 'Dropped over the rate budget' };

    return { accepted: true };
  }
}
