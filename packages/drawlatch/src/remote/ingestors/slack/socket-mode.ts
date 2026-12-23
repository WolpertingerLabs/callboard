/**
 * Slack Socket Mode ingestor.
 *
 * Connects to Slack via Socket Mode WebSocket and streams real-time events
 * (messages, slash commands, interactions, etc.) into the ring buffer.
 *
 * Implements the Socket Mode lifecycle:
 *   1. POST apps.connections.open (app-level token) → get WebSocket URL
 *   2. Connect to WebSocket → receive `hello`
 *   3. Receive envelopes → acknowledge → buffer events
 *   4. Handle `disconnect` messages → reconnect
 *
 * Both the apps.connections.open call and the WebSocket go through the egress
 * guard (egress-guard.ts) under the connection's egress policy. The socket URL
 * comes from Slack's response, so it is used only when it is a `wss:` URL on
 * the configured endpoint's own domain (ws-url.ts).
 *
 * @see https://docs.slack.dev/apis/events-api/using-socket-mode
 */

import { BaseIngestor } from '../base-ingestor.js';
import type { WebSocketIngestorConfig } from '../types.js';
import { registerIngestorFactory } from '../registry.js';
import {
  extractSlackEventType,
  extractSlackChannelId,
  extractSlackUserId,
  type SlackEnvelope,
  type SlackHello,
  type SlackDisconnect,
  type SlackConnectionsOpenResponse,
} from './types.js';
import {
  LISTENER_CONTROL_TIMEOUT_MS,
  SLACK_CONNECT_RESPONSE_MAX_BYTES,
  scrubSecrets,
} from '../../../shared/config.js';
import { createLogger } from '../../../shared/logger.js';
import { describeFetchError, endpointPolicy, readJsonCapped, safeFetch } from '../../safe-fetch.js';
import { egressRefusal, guardedWebSocket, messageTooLarge } from '../../egress-guard.js';
import { PUBLIC_ONLY, type EgressPolicy } from '../../../shared/egress-policy.js';
import { isServiceWebSocketUrl } from '../ws-url.js';

const log = createLogger('slack-sm');

// ── Slack Socket Mode ingestor ──────────────────────────────────────────

export class SlackSocketModeIngestor extends BaseIngestor {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private readonly maxReconnectAttempts = 10;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** The URL for the apps.connections.open endpoint. */
  private readonly connectUrl: string;
  /** The connection's allowlist; apps.connections.open redirects must match it. */
  private readonly allowedEndpoints: string[];
  private readonly eventFilter: string[];
  private readonly channelIds: Set<string>;
  private readonly userIds: Set<string>;
  /** Which addresses Slack's hosts may resolve to (the route's policy). */
  private readonly egress: EgressPolicy;

  constructor(
    connectionAlias: string,
    secrets: Record<string, string>,
    wsConfig: WebSocketIngestorConfig,
    bufferSize?: number,
    instanceId?: string,
    allowedEndpoints: string[] = [],
    egress: EgressPolicy = PUBLIC_ONLY,
  ) {
    super(connectionAlias, 'websocket', secrets, bufferSize, instanceId);
    this.connectUrl = wsConfig.gatewayUrl;
    this.allowedEndpoints = allowedEndpoints;
    this.egress = egress;
    this.eventFilter = wsConfig.eventFilter ?? [];
    this.channelIds = new Set(wsConfig.channelIds ?? []);
    this.userIds = new Set(wsConfig.userIds ?? []);
  }

  async start(): Promise<void> {
    this.state = 'starting';
    await this.openConnection();
  }

  stop(_permanent?: boolean): Promise<void> {
    this.state = 'stopped';
    this.clearReconnectTimer();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      // Wait for the WebSocket to fully close before resolving.
      // This prevents a race where the old connection is still alive when a new
      // ingestor starts, causing Slack to distribute events to the dying
      // connection (where nobody processes them).
      return new Promise<void>((resolve) => {
        const onClose = () => {
          ws.removeEventListener('close', onClose);
          resolve();
        };
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
        } else {
          ws.addEventListener('close', onClose);
          ws.close(1000, 'Shutting down');
          // Safety timeout — don't block forever if close event never fires
          setTimeout(() => {
            ws.removeEventListener('close', onClose);
            resolve();
          }, 5000);
        }
      });
    }
    return Promise.resolve();
  }

  // ── Connection establishment ────────────────────────────────────────

  /**
   * Call apps.connections.open to get a dynamic WebSocket URL, then connect.
   */
  private async openConnection(): Promise<void> {
    const appToken = this.secrets.SLACK_APP_TOKEN;
    if (!appToken) {
      this.state = 'error';
      this.errorMessage = 'SLACK_APP_TOKEN not found in resolved secrets';
      log.error(`${this.errorMessage} (${this.connectionAlias})`);
      return;
    }

    let wsUrl: string;
    try {
      const { response } = await safeFetch(this.connectUrl, {
        isAllowed: endpointPolicy(this.allowedEndpoints, { sameOriginAs: this.connectUrl }),
        egress: this.egress,
        // The app token is a header; undici can quote a bad header value.
        redactErrors: true,
        // One deadline for the call and its (capped) body.
        signal: AbortSignal.timeout(LISTENER_CONTROL_TIMEOUT_MS),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        this.state = 'error';
        this.errorMessage =
          response.status >= 300 && response.status < 400
            ? `apps.connections.open returned HTTP ${response.status}: redirect not followed (only same-origin, allowlisted redirects are)`
            : `apps.connections.open failed: HTTP ${response.status} ${response.statusText}`;
        log.error(`${this.errorMessage} (${this.connectionAlias})`);
        return;
      }

      const body = (await readJsonCapped(
        response,
        SLACK_CONNECT_RESPONSE_MAX_BYTES,
      )) as SlackConnectionsOpenResponse;

      if (!body.ok || !body.url) {
        this.state = 'error';
        this.errorMessage = `apps.connections.open failed: ${body.error ?? 'no URL returned'}`;
        log.error(`${this.errorMessage} (${this.connectionAlias})`);
        return;
      }

      if (!isServiceWebSocketUrl(this.connectUrl, body.url)) {
        this.state = 'error';
        this.errorMessage =
          "apps.connections.open returned a socket URL that is not wss: on the endpoint's own domain; not connecting";
        log.error(`${this.errorMessage} (${this.connectionAlias})`);
        return;
      }
      wsUrl = body.url;
    } catch (err) {
      if (this.state === 'stopped') return;
      this.state = 'error';
      this.errorMessage = scrubSecrets(
        `Failed to call apps.connections.open: ${err instanceof Error ? err.message : String(err)}`,
        this.errorScrubValues(),
      );
      log.error(`${this.errorMessage} (${this.connectionAlias})`);
      return;
    }

    // Stopped while apps.connections.open was in flight (at start or on a
    // reconnect): don't open a socket nobody will close.
    if (this.state === 'stopped') return;
    this.connectWebSocket(wsUrl);
  }

  // ── WebSocket connection ────────────────────────────────────────────

  private connectWebSocket(url: string): void {
    try {
      this.ws = guardedWebSocket(url, this.egress);
    } catch (err) {
      this.state = 'error';
      // The URL Slack hands back carries a connection ticket: keep it out.
      this.errorMessage = `Failed to create WebSocket: ${describeFetchError(err, { url, headers: {} })}`;
      log.error(`${this.errorMessage} (${this.connectionAlias})`);
      return;
    }

    this.ws.addEventListener('open', () => {
      log.info(`WebSocket connected for ${this.connectionAlias}`);
    });

    this.ws.addEventListener('message', (event: MessageEvent) => {
      try {
        const data = typeof event.data === 'string' ? event.data : String(event.data);
        const envelope = JSON.parse(data) as SlackEnvelope;
        this.handleEnvelope(envelope);
      } catch (err) {
        log.error(`Failed to parse Socket Mode message:`, err);
      }
    });

    this.ws.addEventListener('close', (event: CloseEvent) => {
      log.info(`Connection closed for ${this.connectionAlias}: ${event.code} ${event.reason}`);
      if (this.state !== 'stopped') {
        this.scheduleReconnect();
      }
    });

    const ws = this.ws;
    ws.addEventListener('error', () => {
      // The 'close' event always follows 'error', so we handle reconnection there.
      // A refusal by the egress guard says why (category only, no host or address).
      const refused = egressRefusal(ws);
      if (refused) {
        this.errorMessage = refused.message;
        log.error(`WebSocket for ${this.connectionAlias} refused: ${refused.message}`);
      } else if (messageTooLarge(ws) !== undefined) {
        // undici reports this as a bare 1006; say what happened. Reconnects.
        this.errorMessage =
          `message too large: a WebSocket message exceeded the ${messageTooLarge(ws)}-byte ` +
          'limit; the socket was closed and will reconnect';
        log.warn(`WebSocket for ${this.connectionAlias}: ${this.errorMessage}`);
      } else {
        log.error(`WebSocket error for ${this.connectionAlias}`);
      }
    });
  }

  // ── Envelope dispatch ──────────────────────────────────────────────

  private handleEnvelope(envelope: SlackEnvelope): void {
    switch (envelope.type) {
      case 'hello':
        this.handleHello(envelope as SlackHello);
        break;

      case 'disconnect':
        this.handleDisconnect(envelope as SlackDisconnect);
        break;

      case 'events_api':
      case 'slash_commands':
      case 'interactive':
        this.handleEvent(envelope);
        break;

      default:
        log.warn(`Unknown message type "${String(envelope.type)}" for ${this.connectionAlias}`);
        // Still acknowledge if there's an envelope_id
        if (envelope.envelope_id) {
          this.acknowledge(envelope.envelope_id);
        }
        break;
    }
  }

  // ── Hello ─────────────────────────────────────────────────────────

  private handleHello(hello: SlackHello): void {
    this.state = 'connected';
    this.reconnectAttempts = 0;
    log.info(
      `Connected for ${this.connectionAlias} ` +
        `(app: ${hello.connection_info.app_id}, connections: ${hello.num_connections}, ` +
        `refresh in ~${hello.debug_info.approximate_connection_time}s)`,
    );
  }

  // ── Disconnect ────────────────────────────────────────────────────

  private handleDisconnect(disconnect: SlackDisconnect): void {
    log.info(
      `Disconnect for ${this.connectionAlias}: ${disconnect.reason} ` +
        `(host: ${disconnect.debug_info.host})`,
    );

    switch (disconnect.reason) {
      case 'refresh_requested':
      case 'warning':
        // Normal refresh — reconnect immediately
        this.initiateReconnect();
        break;

      case 'link_disabled':
        // Socket Mode was disabled for the app — stop permanently
        this.state = 'error';
        this.errorMessage = 'Socket Mode was disabled for this app (link_disabled)';
        log.error(`${this.errorMessage} (${this.connectionAlias})`);
        if (this.ws) {
          this.ws.close(1000, 'Link disabled');
          this.ws = null;
        }
        break;
    }
  }

  // ── Event handling ────────────────────────────────────────────────

  private handleEvent(envelope: SlackEnvelope): void {
    // Always acknowledge first — Slack expects prompt acks
    if (envelope.envelope_id) {
      this.acknowledge(envelope.envelope_id);
    }

    // Determine the specific event type for filtering and buffering
    const eventType = extractSlackEventType(envelope);

    // Apply event type filter (empty filter = capture all)
    if (this.eventFilter.length > 0 && !this.eventFilter.includes(eventType)) {
      log.debug(`${this.connectionAlias} event filtered out by eventFilter: ${eventType}`);
      return;
    }

    // Apply payload-level filters.
    // Events without the filtered field pass through (same convention as Discord).
    if (this.channelIds.size > 0) {
      const channelId = extractSlackChannelId(envelope);
      if (channelId && !this.channelIds.has(channelId)) return;
    }

    if (this.userIds.size > 0) {
      const userId = extractSlackUserId(envelope);
      if (userId && !this.userIds.has(userId)) return;
    }

    // Buffer the event (use envelope_id as idempotency key for retry dedup)
    const idempotencyKey = envelope.envelope_id ? `slack:${envelope.envelope_id}` : undefined;
    log.debug(
      `${this.connectionAlias} dispatching event: ${eventType} (envelope: ${envelope.type})`,
    );
    this.pushEvent(eventType, envelope.payload, idempotencyKey);
  }

  // ── Acknowledgment ────────────────────────────────────────────────

  private acknowledge(envelopeId: string): void {
    this.send({ envelope_id: envelopeId });
  }

  // ── Reconnection ──────────────────────────────────────────────────

  private initiateReconnect(): void {
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close(1000, 'Reconnecting');
      this.ws = null;
    }
    // Reset attempts for intentional refreshes (Slack-initiated)
    this.reconnectAttempts = 0;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.state === 'stopped') return;

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.state = 'error';
      this.errorMessage = `Max reconnect attempts (${this.maxReconnectAttempts}) exceeded`;
      log.error(`${this.errorMessage} (${this.connectionAlias})`);
      return;
    }

    this.state = 'reconnecting';
    this.reconnectAttempts++;
    const backoff = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30_000);
    log.info(
      `Reconnecting ${this.connectionAlias} in ${backoff}ms ` +
        `(attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Must re-fetch a new WebSocket URL each time — Slack URLs are single-use
      void this.openConnection();
    }, backoff);
  }

  // ── Helpers ───────────────────────────────────────────────────────

  private send(data: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

// ── Self-registration ────────────────────────────────────────────────────

registerIngestorFactory(
  'websocket:slack',
  (connectionAlias, config, secrets, bufferSize, instanceId) => {
    if (!config.websocket) {
      log.error(`Missing websocket config for ${connectionAlias}`);
      return null;
    }
    return new SlackSocketModeIngestor(
      connectionAlias,
      secrets,
      config.websocket,
      bufferSize,
      instanceId,
      // Attached by the manager (IngestorManager.attachAllowlist).
      (config as { _allowedEndpoints?: string[] })._allowedEndpoints ?? [],
      (config as { _egress?: EgressPolicy })._egress ?? PUBLIC_ONLY,
    );
  },
);
