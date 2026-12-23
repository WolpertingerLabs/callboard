/**
 * Abstract base class for all ingestor types.
 *
 * Provides common functionality: ring buffer management, event counting,
 * status reporting, and a standard interface for start/stop lifecycle.
 *
 * Subclasses implement `start()` and `stop()` for their specific protocol
 * (WebSocket, webhook listener, HTTP poller, etc.) and call `pushEvent()`
 * whenever they receive data from the external service.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { IngestedEvent, IngestorState, IngestorStatus } from './types.js';
import { RingBuffer } from './ring-buffer.js';
import type { EventBytePool, PoolMember } from './event-pool.js';
import { DEFAULT_BUFFER_SIZE } from './types.js';
import { createLogger } from '../../shared/logger.js';
import {
  compileSecretScrubber,
  scrubSecrets,
  scrubSecretsDeep,
  type SecretScrubber,
} from '../../shared/config.js';

const log = createLogger('ingestor');

/** Maximum number of idempotency keys to track for deduplication.
 *  When exceeded, the oldest half is pruned. */
const MAX_SEEN_KEYS = 2000;

/**
 * Epoch-based event IDs that are monotonically increasing across restarts.
 * Format: `bootEpochSeconds * 1_000_000 + counter`.
 *
 * Uses seconds (not milliseconds) so the product stays within Number.MAX_SAFE_INTEGER.
 * This prevents clients with a stale `after_id` cursor from missing events
 * after a reboot — new IDs will always be higher than pre-reboot IDs
 * (assuming <1M events per instance and >1s between restarts).
 *
 * Uses a monotonically increasing module-level epoch so that in-process restarts
 * (e.g., LocalProxy.reinitialize()) also produce strictly increasing IDs.
 * Each new BaseIngestor instance claims the next available epoch.
 */
let nextEpoch = Math.floor(Date.now() / 1000);
const ID_MULTIPLIER = 1_000_000;

/**
 * Per-instance event budgets, set by IngestorManager from `listenerLimits`
 * (listener-limits.ts), all positive. An ingestor the manager didn't start
 * (a test's, say) has none.
 */
export interface EventBudget {
  /** Events buffered per fixed one-minute window; the rest are dropped. */
  maxEventsPerMinute: number;
  /** Largest payload (serialized bytes) buffered as is; a bigger one is
   *  replaced by a stub that says so. */
  maxEventBytes: number;
  /** Payload bytes the buffer may hold; the oldest events are evicted to stay under. */
  maxBufferBytes: number;
}

const RATE_WINDOW_MS = 60_000;

/**
 * A fixed one-minute rate window: when it began, events let through in it,
 * and events dropped. The manager keeps one per listener key and hands it to
 * each new ingestor for that key, so a restart doesn't reset the count.
 */
export interface RateWindow {
  start: number;
  count: number;
  dropped: number;
}

export abstract class BaseIngestor extends EventEmitter implements PoolMember {
  protected state: IngestorState = 'stopped';
  protected buffer: RingBuffer<IngestedEvent>;
  protected counter = 0;
  protected lastEventAt: string | null = null;
  protected errorMessage?: string;

  /** Caller alias that owns this ingestor. Set by IngestorManager after creation. */
  callerAlias = 'unknown';

  /** Per-instance epoch for event ID generation.
   *  Each instance claims a unique epoch so IDs never collide across restarts. */
  private readonly bootEpoch: number;

  /** Values of the connection's withheld secrets (name → value), scrubbed
   *  from every buffered event. Set by IngestorManager; see
   *  setWithheldSecrets(). */
  private withheldValues: Record<string, string> = {};
  /** withheldValues compiled once, reused for every event. Undefined when
   *  nothing is withheld. */
  private scrubWithheld?: SecretScrubber;

  /** Recently seen idempotency keys for deduplication. */
  private readonly seenKeys = new Set<string>();

  private budget?: EventBudget;
  private window: RateWindow = { start: 0, count: 0, dropped: 0 };
  /** The daemon-wide byte pool this ingestor's events count against, if any. */
  private pool?: EventBytePool;
  /** Serialized payload size of each buffered event, and their total. */
  private readonly eventBytes = new WeakMap<IngestedEvent, number>();
  private bufferedBytes = 0;

  constructor(
    /** The connection alias (e.g., 'discord-bot'). */
    protected readonly connectionAlias: string,
    /** The ingestor type (for status reporting). */
    protected readonly ingestorType: 'websocket' | 'webhook' | 'poll',
    /** Resolved secrets for the parent connection. */
    protected readonly secrets: Record<string, string>,
    /** Buffer capacity (defaults to DEFAULT_BUFFER_SIZE). */
    bufferSize: number = DEFAULT_BUFFER_SIZE,
    /** Optional instance identifier for multi-instance support.
     *  When set, this ingestor is one of N instances for the same connection
     *  (e.g., watching different Trello boards or Reddit subreddits). */
    protected readonly instanceId?: string,
  ) {
    super();
    this.buffer = new RingBuffer<IngestedEvent>(bufferSize);
    // Claim a unique epoch for this instance — ensures event IDs are strictly
    // increasing even when ingestors are restarted in-process.
    this.bootEpoch = nextEpoch++;
  }

  /** Start the ingestor (connect WebSocket, begin polling, etc.). */
  abstract start(): Promise<void>;

  /** Stop the ingestor cleanly (close connections, clear timers).
   *  @param permanent  When true, indicates a permanent shutdown (server exit
   *                    or instance deletion). Webhook ingestors use this to
   *                    unregister webhooks from the external service. */
  abstract stop(permanent?: boolean): Promise<void>;

  /**
   * Scrub these secret values (name → value) from every event this ingestor
   * buffers, replacing them with `${NAME}`. The manager passes the
   * connection's withheld secrets: an event payload that echoes a header
   * token would otherwise hand it to the agent through poll_events,
   * wait_for_events, or a trigger.
   */
  setWithheldSecrets(values: Record<string, string>): void {
    this.withheldValues = values;
    this.scrubWithheld = Object.keys(values).length > 0 ? compileSecretScrubber(values) : undefined;
  }

  /** Everything to scrub from this listener's error text: all its secrets,
   *  and what setWithheldSecrets() added (a rotated secret's earlier values). */
  protected errorScrubValues(): Record<string, string> {
    return { ...this.withheldValues, ...this.secrets };
  }

  /**
   * Set this instance's event budgets (see EventBudget). `window`, when
   * given, is the rate window to count in, shared with this listener's
   * earlier ingestors.
   */
  setBudget(budget: EventBudget, window?: RateWindow): void {
    this.budget = { ...budget };
    if (window) this.window = window;
  }

  /**
   * Count this ingestor's buffered events against a daemon-wide pool. Call
   * after `callerAlias` is set, before any event. `releaseEvents()` undoes it.
   */
  attachEventPool(pool: EventBytePool): void {
    this.pool = pool;
    pool.join(this);
  }

  /**
   * Drop every buffered event and give their bytes back to the pool. For an
   * ingestor the manager no longer tracks: nothing can read its events.
   */
  releaseEvents(): void {
    if (this.pool) {
      this.pool.release(this, this.bufferedBytes);
      this.pool.leave(this);
      this.pool = undefined;
    }
    this.buffer.clear();
    this.bufferedBytes = 0;
  }

  /** PoolMember: when the oldest buffered event arrived. */
  oldestEventAt(): number | undefined {
    return this.buffer.oldest()?.receivedAtMs;
  }

  /** PoolMember: evict the oldest buffered event. */
  evictOldest(): void {
    this.forget(this.buffer.shift());
  }

  /** Whether the rate budget lets one more event through now; logs drops once per window. */
  private withinRate(now: number): boolean {
    if (!this.budget) return true;
    const max = this.budget.maxEventsPerMinute;
    const w = this.window;
    if (now - w.start >= RATE_WINDOW_MS || now < w.start) {
      if (w.dropped > 0) {
        log.warn(
          `${this.connectionAlias}${this.instanceId ? `:${this.instanceId}` : ''} dropped ` +
            `${w.dropped} event(s) over its budget of ${max} per minute`,
        );
      }
      w.start = now;
      w.count = 0;
      w.dropped = 0;
    }
    if (w.count >= max) {
      w.dropped++;
      return false;
    }
    w.count++;
    return true;
  }

  /** The largest payload buffered as is: none may exceed any budget it counts against. */
  private largestPayload(): number {
    let max = Infinity;
    if (this.budget) max = Math.min(this.budget.maxEventBytes, this.budget.maxBufferBytes);
    if (this.pool) max = Math.min(max, this.pool.largestReservation);
    return max;
  }

  /** Make room for an event of `bytes`: in this buffer, then in the pool. */
  private makeRoom(bytes: number): void {
    // The ring buffer evicts its oldest on a full push: account for it.
    if (this.buffer.full) this.forget(this.buffer.shift());
    const max = this.budget?.maxBufferBytes ?? Infinity;
    while (this.buffer.size > 0 && this.bufferedBytes + bytes > max) {
      this.forget(this.buffer.shift());
    }
    this.pool?.reserve(this, bytes);
  }

  private forget(event: IngestedEvent | undefined): void {
    if (!event) return;
    const bytes = this.eventBytes.get(event) ?? 0;
    this.bufferedBytes -= bytes;
    this.eventBytes.delete(event);
    this.pool?.release(this, bytes);
  }

  /**
   * Further values (name → value) to scrub from events, computed when each
   * event is pushed. For credentials an ingestor obtains at run time, such as
   * a poller's minted OAuth2 access token. Default: none.
   */
  protected extraScrubValues(): Record<string, string> {
    return {};
  }

  /** The withheld + extra scrubber, recompiled only when the extra values change. */
  private scrubWithExtra?: { key: string; scrub: SecretScrubber };

  private scrubEventData(data: unknown): unknown {
    const extra = this.extraScrubValues();
    if (Object.keys(extra).length === 0) {
      return this.scrubWithheld ? scrubSecretsDeep(data, this.scrubWithheld) : data;
    }
    const key = JSON.stringify(extra);
    if (this.scrubWithExtra?.key !== key) {
      this.scrubWithExtra = {
        key,
        scrub: compileSecretScrubber({ ...this.withheldValues, ...extra }),
      };
    }
    return scrubSecretsDeep(data, this.scrubWithExtra.scrub);
  }

  /**
   * Push a new event into the ring buffer.
   * Called by subclasses when they receive data from an external service.
   *
   * @param eventType  The event type/name (e.g., 'push', 'MESSAGE_CREATE').
   * @param data       The raw event payload from the external service.
   * @param idempotencyKey  Optional service-specific unique key for deduplication.
   *                        When provided, duplicate events with the same key are silently dropped.
   *                        When omitted, a fallback key is generated from `${source}:${uuid-v4}`.
   * @returns What became of it: `buffered` (and emitted), `duplicate` (its key
   *          was recently seen), or `dropped` (over the rate budget).
   */
  protected pushEvent(
    eventType: string,
    data: unknown,
    idempotencyKey?: string,
  ): 'buffered' | 'duplicate' | 'dropped' {
    // When an explicit key is provided, reject duplicates
    if (idempotencyKey && this.seenKeys.has(idempotencyKey)) {
      log.debug(`${this.connectionAlias} duplicate event skipped (key: ${idempotencyKey})`);
      return 'duplicate';
    }

    const now = new Date();
    if (!this.withinRate(now.getTime())) return 'dropped';

    let payload = this.scrubEventData(data);
    let bytes = serializedBytes(payload);
    const limit = this.largestPayload();
    if (bytes > limit) {
      log.warn(
        `${this.connectionAlias} event ${eventType} of ${bytes} bytes replaced by a stub: ` +
          `over the per-event limit of ${limit}`,
      );
      payload = {
        _drawlatch: {
          dropped: 'payload over the per-event size limit',
          bytes,
          limit,
        },
      };
      bytes = serializedBytes(payload);
    }

    const id = this.bootEpoch * ID_MULTIPLIER + this.counter++;
    const key = idempotencyKey ?? `${this.connectionAlias}:${crypto.randomUUID()}`;

    const event: IngestedEvent = {
      id,
      idempotencyKey: key,
      receivedAt: now.toISOString(),
      receivedAtMs: now.getTime(),
      callerAlias: this.callerAlias,
      source: this.connectionAlias,
      ...(this.instanceId !== undefined && { instanceId: this.instanceId }),
      eventType,
      data: payload,
    };
    this.makeRoom(bytes);
    this.buffer.push(event);
    this.eventBytes.set(event, bytes);
    this.bufferedBytes += bytes;
    this.lastEventAt = event.receivedAt;

    // Track the key for future dedup checks
    this.seenKeys.add(key);
    if (this.seenKeys.size > MAX_SEEN_KEYS) {
      this.pruneSeenKeys();
    }

    log.info(`${this.connectionAlias} event #${event.id}: ${eventType}`);
    log.debug(`${this.connectionAlias} event #${event.id} payload size:`, bytes);
    this.emit('event', event);
    return 'buffered';
  }

  /**
   * Prune the seen-keys set to prevent unbounded memory growth.
   * Removes the oldest half of entries (Set preserves insertion order).
   */
  private pruneSeenKeys(): void {
    const pruneCount = Math.floor(this.seenKeys.size / 2);
    let removed = 0;
    for (const key of this.seenKeys) {
      if (removed >= pruneCount) break;
      this.seenKeys.delete(key);
      removed++;
    }
  }

  /**
   * Retrieve events since a cursor.
   * @param afterId  Return events with id > afterId. Pass -1 (or omit) for all buffered events.
   */
  getEvents(afterId = -1): IngestedEvent[] {
    if (afterId < 0) return this.buffer.toArray();
    return this.buffer.since(afterId);
  }

  /** Return the current status of this ingestor. */
  getStatus(): IngestorStatus {
    return {
      connection: this.connectionAlias,
      ...(this.instanceId !== undefined && { instanceId: this.instanceId }),
      type: this.ingestorType,
      state: this.state,
      bufferedEvents: this.buffer.size,
      totalEventsReceived: this.counter,
      lastEventAt: this.lastEventAt,
      // Error text can quote an upstream response or a resolved URL; it reaches
      // the agent through ingestor_status, so scrub every secret from it.
      ...(this.errorMessage && { error: scrubSecrets(this.errorMessage, this.errorScrubValues()) }),
    };
  }
}

/** UTF-8 size of a payload's JSON, or 0 if it doesn't serialize. */
function serializedBytes(value: unknown): number {
  try {
    // undefined for undefined, a function or a symbol, despite the declared type.
    const json = JSON.stringify(value) as string | undefined;
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return 0;
  }
}
