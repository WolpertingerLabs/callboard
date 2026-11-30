/**
 * Unit tests for PollIngestor.
 *
 * Tests lifecycle management, HTTP request construction, response parsing
 * via responsePath, deduplication, error handling, and factory registration.
 *
 * Uses vi.stubGlobal('fetch', ...) to mock HTTP and vi.useFakeTimers()
 * for interval control.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PollIngestor } from './poll-ingestor.js';
import { createIngestor } from '../registry.js';
import type { PollIngestorConfig, IngestorConfig } from '../types.js';
import type { OAuth2Route } from '../../oauth/authenticate.js';
import {
  MAX_POLL_HEADERS_TIMEOUT_MS,
  POLL_BODY_ALLOWANCE_MS,
  POLL_HEADERS_TIMEOUT_MS,
  POLL_REQUEST_TIMEOUT_MS,
  resolvePollHeadersTimeout,
} from '../../../shared/config.js';
import {
  OAuth2InvalidGrantError,
  OAuth2RefreshError,
  type TokenManager,
} from '../../oauth/token-manager.js';

// This file stubs the global fetch/WebSocket; route the egress guard to them.
vi.mock('../../egress-guard.js', async (importOriginal) =>
  (await import('../../__fixtures__/stubbable-egress.js')).stubbable(await importOriginal()),
);

// ── Helpers ──────────────────────────────────────────────────────────

/** Create a mock Response for fetch. */
function mockResponse(body: unknown, status = 200): Response {
  // Bodies are read through the capped stream reader, so the mock needs a
  // real stream: a fresh one per access, since a mock may be reused.
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers({ 'content-type': 'application/json' }),
    get body() {
      return new Response(text).body;
    },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(text),
  } as unknown as Response;
}

/** Default poll config for tests. */
function defaultConfig(overrides: Partial<PollIngestorConfig> = {}): PollIngestorConfig {
  return {
    url: 'https://api.example.com/items',
    intervalMs: 10_000,
    ...overrides,
  };
}

/** Default route headers. */
const defaultRouteHeaders: Record<string, string> = {
  Authorization: 'Bearer test-token',
  'Content-Type': 'application/json',
};

/** Default secrets. */
const defaultSecrets: Record<string, string> = {
  API_KEY: 'secret-key-123',
};

// ── Tests ────────────────────────────────────────────────────────────

describe('PollIngestor', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn().mockResolvedValue(mockResponse([]));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ── Lifecycle ────────────────────────────────────────────────────

  describe('lifecycle', () => {
    it('should set state to connected after successful first poll', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: '1', name: 'Item 1' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );

      await ingestor.start();
      expect(ingestor.getStatus().state).toBe('connected');

      await ingestor.stop();
    });

    it('should set state to stopped on stop', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );

      await ingestor.start();
      await ingestor.stop();
      expect(ingestor.getStatus().state).toBe('stopped');
    });

    it('should report type as poll in status', () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      expect(ingestor.getStatus().type).toBe('poll');
    });

    it('should report connection alias in status', () => {
      const ingestor = new PollIngestor(
        'my-notion',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      expect(ingestor.getStatus().connection).toBe('my-notion');
    });

    it('should clear interval timer on stop', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );

      await ingestor.start();
      await ingestor.stop();

      // Advance time well past the interval — no more fetch calls should happen
      const callCountAtStop = fetchMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock.mock.calls.length).toBe(callCountAtStop);
    });

    it('should fire initial poll immediately on start', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      await ingestor.stop();
    });

    it('should fire subsequent polls on interval', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ intervalMs: 10_000 }),
        defaultRouteHeaders,
      );
      await ingestor.start();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Advance past one interval
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // And another
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      await ingestor.stop();
    });

    it('should enforce minimum interval of 5 seconds', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ intervalMs: 100 }),
        defaultRouteHeaders,
      );
      await ingestor.start();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // At 100ms (configured), should NOT have polled again
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // At 5000ms (enforced minimum), should poll
      await vi.advanceTimersByTimeAsync(4_900);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await ingestor.stop();
    });
  });

  // ── HTTP request construction ────────────────────────────────────

  describe('polling', () => {
    it('should make a GET request by default', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.example.com/items',
        expect.objectContaining({ method: 'GET' }),
      );
      await ingestor.stop();
    });

    it('should use configured HTTP method', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ method: 'POST' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ method: 'POST' }),
      );
      await ingestor.stop();
    });

    it('should include route headers in request', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const callArgs = fetchMock.mock.calls[0];
      const fetchOptions = callArgs[1] as RequestInit;
      const headers = fetchOptions.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer test-token');
      await ingestor.stop();
    });

    it('should include poll-specific headers, merged with route headers', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ headers: { 'X-Custom': 'value' } }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const callArgs = fetchMock.mock.calls[0];
      const fetchOptions = callArgs[1] as RequestInit;
      const headers = fetchOptions.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer test-token');
      expect(headers['X-Custom']).toBe('value');
      await ingestor.stop();
    });

    it('should send configured body for POST requests', async () => {
      const body = { query: 'test' };
      fetchMock.mockResolvedValue(mockResponse({ data: [] }));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ method: 'POST', body, responsePath: 'data' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const callArgs = fetchMock.mock.calls[0];
      const fetchOptions = callArgs[1] as RequestInit;
      expect(fetchOptions.body).toBe(JSON.stringify(body));
      await ingestor.stop();
    });

    it('should not send body for GET requests even if configured', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ method: 'GET', body: { query: 'test' } }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const callArgs = fetchMock.mock.calls[0];
      const fetchOptions = callArgs[1] as RequestInit;
      expect(fetchOptions.body).toBeUndefined();
      await ingestor.stop();
    });

    it('should resolve ${VAR} placeholders in URL', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ url: 'https://api.example.com/${API_KEY}/items' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.example.com/secret-key-123/items',
        expect.any(Object),
      );
      await ingestor.stop();
    });

    it('should resolve ${VAR} placeholders in body', async () => {
      fetchMock.mockResolvedValue(mockResponse([]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ method: 'POST', body: 'key=${API_KEY}' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const callArgs = fetchMock.mock.calls[0];
      const fetchOptions = callArgs[1] as RequestInit;
      expect(fetchOptions.body).toBe('key=secret-key-123');
      await ingestor.stop();
    });

    it('should resolve ${VAR} placeholders in poll-specific headers', async () => {
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ headers: { 'X-Key': '${API_KEY}' } }),
        {},
      );
      await ingestor.start();

      const callArgs = fetchMock.mock.calls[0];
      const fetchOptions = callArgs[1] as RequestInit;
      const headers = fetchOptions.headers as Record<string, string>;
      expect(headers['X-Key']).toBe('secret-key-123');
      await ingestor.stop();
    });
  });

  // ── Response parsing ──────────────────────────────────────────────

  describe('response parsing', () => {
    it('should extract items from top-level array (no responsePath)', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: '1' }, { id: '2' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const events = ingestor.getEvents();
      expect(events).toHaveLength(2);
      await ingestor.stop();
    });

    it('should extract items via single-level responsePath', async () => {
      fetchMock.mockResolvedValue(
        mockResponse({ results: [{ id: '1' }, { id: '2' }, { id: '3' }] }),
      );
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ responsePath: 'results', deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const events = ingestor.getEvents();
      expect(events).toHaveLength(3);
      await ingestor.stop();
    });

    it('should extract items via multi-level responsePath', async () => {
      fetchMock.mockResolvedValue(
        mockResponse({
          data: {
            issues: {
              nodes: [{ id: 'a' }, { id: 'b' }],
            },
          },
        }),
      );
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ responsePath: 'data.issues.nodes', deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const events = ingestor.getEvents();
      expect(events).toHaveLength(2);
      await ingestor.stop();
    });

    it('should treat missing responsePath result as error', async () => {
      fetchMock.mockResolvedValue(mockResponse({ other: 'data' }));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ responsePath: 'results' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      // Should be in reconnecting state due to error
      expect(ingestor.getStatus().state).toBe('reconnecting');
      expect(ingestor.getEvents()).toHaveLength(0);
      await ingestor.stop();
    });

    it('should treat non-array at responsePath as error', async () => {
      fetchMock.mockResolvedValue(mockResponse({ results: 'not-an-array' }));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ responsePath: 'results' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(ingestor.getStatus().state).toBe('reconnecting');
      await ingestor.stop();
    });

    it('should assign configured eventType to all events', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: '1' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ eventType: 'page_updated', deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const events = ingestor.getEvents();
      expect(events[0].eventType).toBe('page_updated');
      await ingestor.stop();
    });

    it('should default eventType to "poll"', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: '1' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const events = ingestor.getEvents();
      expect(events[0].eventType).toBe('poll');
      await ingestor.stop();
    });
  });

  // ── Deduplication ──────────────────────────────────────────────────

  describe('deduplication', () => {
    it('should push new items and skip duplicates based on deduplicateBy', async () => {
      const items = [{ id: '1' }, { id: '2' }, { id: '3' }];
      fetchMock.mockResolvedValue(mockResponse(items));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );

      // First poll: all 3 items are new
      await ingestor.start();
      expect(ingestor.getEvents()).toHaveLength(3);

      // Second poll: same items → no new events
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ingestor.getEvents()).toHaveLength(3); // Still 3, no duplicates

      await ingestor.stop();
    });

    it('should push all items when deduplicateBy is not configured', async () => {
      const items = [{ id: '1' }, { id: '2' }];
      fetchMock.mockResolvedValue(mockResponse(items));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );

      // First poll
      await ingestor.start();
      expect(ingestor.getEvents()).toHaveLength(2);

      // Second poll: same items pushed again (no dedup)
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ingestor.getEvents()).toHaveLength(4);

      await ingestor.stop();
    });

    it('should handle items without the deduplicateBy field (push them)', async () => {
      const items = [{ name: 'no-id' }, { id: '1' }, { name: 'also-no-id' }];
      fetchMock.mockResolvedValue(mockResponse(items));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );

      await ingestor.start();
      // Items without 'id' field should be pushed (fail-open)
      expect(ingestor.getEvents()).toHaveLength(3);

      // Second poll: item with id='1' is skipped, items without id are pushed again
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ingestor.getEvents()).toHaveLength(5); // 3 + 2 (no-id items re-pushed)

      await ingestor.stop();
    });

    it('should handle numeric deduplicateBy values (stringify)', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: 42 }, { id: 43 }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );

      await ingestor.start();
      expect(ingestor.getEvents()).toHaveLength(2);

      // Same numeric IDs should be deduplicated
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ingestor.getEvents()).toHaveLength(2);

      await ingestor.stop();
    });

    it('should detect new items in subsequent polls', async () => {
      const poll1 = [{ id: '1' }, { id: '2' }];
      const poll2 = [{ id: '2' }, { id: '3' }]; // '2' is dup, '3' is new

      fetchMock
        .mockResolvedValueOnce(mockResponse(poll1))
        .mockResolvedValueOnce(mockResponse(poll2));

      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );

      await ingestor.start();
      expect(ingestor.getEvents()).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(ingestor.getEvents()).toHaveLength(3); // 2 original + 1 new

      await ingestor.stop();
    });
  });

  // ── Error handling ──────────────────────────────────────────────────

  describe('error handling', () => {
    it('should follow a same-origin redirect with route headers', async () => {
      fetchMock
        .mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { location: '/items/v2' } }),
        )
        .mockResolvedValueOnce(mockResponse([{ id: '1' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
      expect(fetchMock.mock.calls[1][0]).toBe('https://api.example.com/items/v2');
      expect(fetchMock.mock.calls[1][1]).toMatchObject({ headers: defaultRouteHeaders });
      expect(ingestor.getStatus().state).toBe('connected');
      await ingestor.stop();
    });

    it('should not follow a cross-origin redirect, and treat it as an error', async () => {
      fetchMock.mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/?k=secret-key-123' },
        }),
      );
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(ingestor.getStatus().state).toBe('reconnecting');
      const error = ingestor.getStatus().error ?? '';
      expect(error).toContain('redirect not followed');
      // Origin and path only: the query (here an echoed secret) is dropped.
      expect(error).toContain('(Location: https://evil.example/)');
      expect(error).not.toContain('secret-key-123');
      await ingestor.stop();
    });

    it('should set state to reconnecting on transient HTTP error', async () => {
      fetchMock.mockResolvedValue(mockResponse({}, 500));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(ingestor.getStatus().state).toBe('reconnecting');
      await ingestor.stop();
    });

    it('should continue polling after transient error', async () => {
      fetchMock
        .mockResolvedValueOnce(mockResponse({}, 500))
        .mockResolvedValueOnce(mockResponse([{ id: '1' }]));

      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(ingestor.getStatus().state).toBe('reconnecting');

      // Next poll succeeds
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ingestor.getStatus().state).toBe('connected');
      expect(ingestor.getEvents()).toHaveLength(1);

      await ingestor.stop();
    });

    it('should set state to error after MAX_CONSECUTIVE_ERRORS', async () => {
      fetchMock.mockResolvedValue(mockResponse({}, 500));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ intervalMs: 10_000 }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      // Initial poll + 9 more = 10 total consecutive errors
      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
      }

      expect(ingestor.getStatus().state).toBe('error');
      expect(ingestor.getStatus().error).toBeDefined();

      await ingestor.stop();
    });

    it('should stop timer after MAX_CONSECUTIVE_ERRORS', async () => {
      fetchMock.mockResolvedValue(mockResponse({}, 500));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ intervalMs: 10_000 }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      // Trigger 9 more errors (10 total including initial)
      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
      }

      expect(ingestor.getStatus().state).toBe('error');
      const callCount = fetchMock.mock.calls.length;

      // No more polls should happen
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock.mock.calls.length).toBe(callCount);

      await ingestor.stop();
    });

    it('should reset consecutive errors on successful poll', async () => {
      fetchMock
        .mockResolvedValueOnce(mockResponse({}, 500)) // error 1
        .mockResolvedValueOnce(mockResponse({}, 500)) // error 2
        .mockResolvedValueOnce(mockResponse([])) // success
        .mockResolvedValueOnce(mockResponse({}, 500)); // error 1 (reset)

      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ intervalMs: 10_000 }),
        defaultRouteHeaders,
      );
      await ingestor.start(); // error 1

      await vi.advanceTimersByTimeAsync(10_000); // error 2
      expect(ingestor.getStatus().state).toBe('reconnecting');

      await vi.advanceTimersByTimeAsync(10_000); // success
      expect(ingestor.getStatus().state).toBe('connected');

      await vi.advanceTimersByTimeAsync(10_000); // error 1 again (not 3)
      expect(ingestor.getStatus().state).toBe('reconnecting');
      // Should NOT be in 'error' state since counter was reset

      await ingestor.stop();
    });

    it('should handle network errors (fetch throws)', async () => {
      fetchMock.mockRejectedValue(new Error('Network error'));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(ingestor.getStatus().state).toBe('reconnecting');
      expect(ingestor.getStatus().error).toBe('request failed: Error: Network error');
      await ingestor.stop();
    });

    it('should handle invalid JSON response', async () => {
      fetchMock.mockResolvedValue(new Response('{not json', { status: 200 }));

      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig(),
        defaultRouteHeaders,
      );
      await ingestor.start();

      expect(ingestor.getStatus().state).toBe('reconnecting');
      await ingestor.stop();
    });
  });

  // ── Cursor-based retrieval ────────────────────────────────────────

  describe('cursor-based retrieval', () => {
    it('should support getEvents(afterId) for cursor-based polling', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: '1' }, { id: '2' }, { id: '3' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const allEvents = ingestor.getEvents();
      expect(allEvents).toHaveLength(3);

      // Get only events after the first one
      const afterFirst = ingestor.getEvents(allEvents[0].id);
      expect(afterFirst).toHaveLength(2);

      await ingestor.stop();
    });

    it('should report totalEventsReceived and bufferedEvents in status', async () => {
      fetchMock.mockResolvedValue(mockResponse([{ id: '1' }, { id: '2' }]));
      const ingestor = new PollIngestor(
        'test',
        defaultSecrets,
        defaultConfig({ deduplicateBy: 'id' }),
        defaultRouteHeaders,
      );
      await ingestor.start();

      const status = ingestor.getStatus();
      expect(status.totalEventsReceived).toBe(2);
      expect(status.bufferedEvents).toBe(2);
      expect(status.lastEventAt).not.toBeNull();

      await ingestor.stop();
    });
  });
});

// ── Static method tests ─────────────────────────────────────────────

describe('PollIngestor.resolvePlaceholders', () => {
  it('should replace known placeholders', () => {
    const result = PollIngestor.resolvePlaceholders('Bearer ${TOKEN}', { TOKEN: 'abc123' });
    expect(result).toBe('Bearer abc123');
  });

  it('should leave unknown placeholders unchanged', () => {
    const result = PollIngestor.resolvePlaceholders('${KNOWN} and ${UNKNOWN}', { KNOWN: 'found' });
    expect(result).toBe('found and ${UNKNOWN}');
  });

  it('should handle multiple placeholders', () => {
    const result = PollIngestor.resolvePlaceholders('${A}/${B}/${A}', { A: 'x', B: 'y' });
    expect(result).toBe('x/y/x');
  });

  it('should handle strings with no placeholders', () => {
    const result = PollIngestor.resolvePlaceholders('no placeholders here', { TOKEN: 'abc' });
    expect(result).toBe('no placeholders here');
  });
});

// ── Factory registration ────────────────────────────────────────────

describe('Poll factory registration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResponse([])));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should create a PollIngestor via createIngestor with type poll', () => {
    const config: IngestorConfig = {
      type: 'poll',
      poll: {
        url: 'https://api.example.com/items',
        intervalMs: 60_000,
      },
    };
    const ingestor = createIngestor('test-poll', config, { API_KEY: 'test' });
    expect(ingestor).toBeInstanceOf(PollIngestor);
  });

  it('should return null when poll config is missing', () => {
    const config: IngestorConfig = {
      type: 'poll',
      // poll field intentionally omitted
    };
    const ingestor = createIngestor('test-poll', config, {});
    expect(ingestor).toBeNull();
  });
});

// ── OAuth2 token injection (ported from PR #26, Card 3) ──────────────

describe('PollIngestor — OAuth2 token injection', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const SECRETS = { ID: 'id-val-123', SECRET: 'secret-val-456', RT: 'rt-val-789' };

  const ROUTE: OAuth2Route = {
    alias: 'fixture',
    headers: {},
    secrets: SECRETS,
    withheldSecrets: ['ID', 'SECRET', 'RT'],
    allowedEndpoints: ['https://api.fixture.com/**'],
    resolveSecretsInBody: false,
    oauth2: {
      tokenUrl: 'https://accounts.fixture.com/token',
      grant: 'refresh_token',
      clientAuth: 'basic',
      secretRefs: { clientId: 'ID', clientSecret: 'SECRET', refreshToken: 'RT' },
      scopes: ['items.read'],
      effectiveScopes: ['items.read'],
    },
  };

  /** Fake TokenManager handing out queued tokens (or errors), recording calls. */
  function fakeTokenManager(tokens: (string | Error)[]) {
    const calls: { key: unknown; forceRefresh: boolean; scopes: unknown }[] = [];
    let i = 0;
    const getToken = vi.fn(
      (
        key: unknown,
        oauth2: { scopes?: string[] },
        resolve: (n: string) => string | undefined,
        opts?: { forceRefresh?: boolean },
      ) => {
        calls.push({ key, forceRefresh: opts?.forceRefresh ?? false, scopes: oauth2.scopes });
        // The poller resolves credentials from the full route secrets.
        expect(resolve('SECRET')).toBe(SECRETS.SECRET);
        const t = tokens[Math.min(i, tokens.length - 1)];
        i++;
        return t instanceof Error
          ? Promise.reject(t)
          : Promise.resolve({ accessToken: t, expiresAt: Date.now() + 3_600_000 });
      },
    );
    return { manager: { getToken } as unknown as TokenManager, getToken, calls };
  }

  function makeIngestor(tokens: (string | Error)[], pollHeaders?: Record<string, string>) {
    const { manager, getToken, calls } = fakeTokenManager(tokens);
    const ingestor = new PollIngestor(
      'fixture',
      {}, // listener secrets: the oauth2 credentials are signer-only, not here
      defaultConfig({
        url: 'https://api.fixture.com/items',
        deduplicateBy: 'id',
        ...(pollHeaders && { headers: pollHeaders }),
      }),
      {},
      undefined,
      undefined,
      { route: ROUTE, caller: 'alice', tokenManager: manager },
    );
    return { ingestor, getToken, calls };
  }

  const authOf = (call: unknown[]) =>
    ((call[1] as RequestInit).headers as Record<string, string>).Authorization;

  it('injects Authorization: Bearer <token> before polling', async () => {
    fetchMock.mockResolvedValue(mockResponse([{ id: 'a' }]));
    const { ingestor, calls } = makeIngestor(['poll-token']);

    await ingestor.start();
    await ingestor.stop();

    expect(calls[0]).toMatchObject({ forceRefresh: false, scopes: ['items.read'] });
    expect(authOf(fetchMock.mock.calls[0])).toBe('Bearer poll-token');
  });

  it('overrides an Authorization header from the poll config', async () => {
    fetchMock.mockResolvedValue(mockResponse([]));
    const { ingestor } = makeIngestor(['managed'], { authorization: 'Bearer static' });
    await ingestor.start();
    await ingestor.stop();
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    expect(headers.Authorization).toBe('Bearer managed');
  });

  it('keys the token to (connection, caller)', async () => {
    fetchMock.mockResolvedValue(mockResponse([]));
    const { ingestor, calls } = makeIngestor(['t']);
    await ingestor.start();
    await ingestor.stop();
    expect(calls[0].key).toEqual({ connection: 'fixture', caller: 'alice' });
  });

  it('on a 401 poll, force-refreshes once and retries the poll once', async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ error: 'unauthorized' }, 401))
      .mockResolvedValueOnce(mockResponse([{ id: 'a' }], 200));
    const { ingestor, calls } = makeIngestor(['stale', 'fresh']);

    await ingestor.start();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.forceRefresh)).toEqual([false, true]);
    expect(authOf(fetchMock.mock.calls[1])).toBe('Bearer fresh');
    expect(ingestor.getStatus().state).toBe('connected');

    await ingestor.stop();
  });

  it('does not poll again when the re-mint is skipped (token too new)', async () => {
    fetchMock.mockResolvedValue(mockResponse({ error: 'unauthorized' }, 401));
    // The manager hands back the same token: it declined to re-mint.
    const { ingestor, calls } = makeIngestor(['same', 'same']);
    await ingestor.start();
    expect(calls.map((c) => c.forceRefresh)).toEqual([false, true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ingestor.getStatus().state).toBe('reconnecting');
    await ingestor.stop();
  });

  it('a persistent 401 retries only once and surfaces as a single poll error', async () => {
    fetchMock.mockResolvedValue(mockResponse({ error: 'unauthorized' }, 401));
    const { ingestor, calls } = makeIngestor(['t1', 't2']);

    await ingestor.start();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.forceRefresh)).toEqual([false, true]);
    expect(ingestor.getStatus().state).toBe('reconnecting');

    await ingestor.stop();
  });

  it('a terminal token error stops the poller in the error state', async () => {
    const terminal = new OAuth2InvalidGrantError('fixture');
    const { ingestor } = makeIngestor([terminal]);

    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('error');
    expect(ingestor.getStatus().error).toContain('invalid_grant');
    expect(fetchMock).not.toHaveBeenCalled();

    // The timer is gone: no further polls.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    await ingestor.stop();
  });

  it('a transient token error keeps retrying', async () => {
    const { ingestor } = makeIngestor([new OAuth2RefreshError('fixture', 503), 'ok']);
    fetchMock.mockResolvedValue(mockResponse([]));

    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ingestor.getStatus().state).toBe('connected');
    await ingestor.stop();
  });

  it('scrubs the token from a logged error', async () => {
    fetchMock.mockRejectedValue(new Error('socket hang up sending Bearer leaky-token-value'));
    const { ingestor } = makeIngestor(['leaky-token-value']);
    await ingestor.start();
    const error = ingestor.getStatus().error ?? '';
    expect(error).not.toContain('leaky-token-value');
    // Cut out as a request header value before the secret scrub sees it.
    expect(error).toContain('socket hang up sending [redacted]');
    await ingestor.stop();
  });

  it('scrubs the token from buffered events that echo it', async () => {
    fetchMock.mockResolvedValue(
      mockResponse([
        { id: 'a', echo: 'Bearer echoed-token-value', nested: ['echoed-token-value'] },
      ]),
    );
    const { ingestor } = makeIngestor(['echoed-token-value']);
    await ingestor.start();
    const events = JSON.stringify(ingestor.getEvents());
    expect(events).not.toContain('echoed-token-value');
    expect(events).toContain('Bearer ${OAUTH2_ACCESS_TOKEN_0}');
    await ingestor.stop();
  });

  it('does not mint for a non-oauth2 poll route', async () => {
    fetchMock.mockResolvedValue(mockResponse([]));
    const ingestor = new PollIngestor('plain', {}, defaultConfig(), {
      Authorization: 'Bearer static',
    });
    await ingestor.start();
    await ingestor.stop();
    expect(authOf(fetchMock.mock.calls[0])).toBe('Bearer static');
  });

  it('the factory wires the route and caller the manager attached', () => {
    const config = {
      type: 'poll',
      poll: defaultConfig(),
      _oauth2Route: ROUTE,
      _caller: 'alice',
    } as unknown as IngestorConfig;
    expect(createIngestor('fixture', config, {})).toBeInstanceOf(PollIngestor);
  });

  it('the factory refuses an oauth2 route without a caller', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const config = {
      type: 'poll',
      poll: defaultConfig(),
      _oauth2Route: ROUTE,
    } as unknown as IngestorConfig;
    expect(createIngestor('fixture', config, {})).toBeNull();
    errSpy.mockRestore();
  });

  /** A poller whose token manager never answers. */
  function hangingTokenIngestor(requestTimeoutMs: number) {
    const getToken = vi.fn(() => new Promise<never>(() => undefined));
    const ingestor = new PollIngestor(
      'fixture',
      {},
      defaultConfig({ url: 'https://api.fixture.com/items' }),
      {},
      undefined,
      undefined,
      { route: ROUTE, caller: 'alice', tokenManager: { getToken } as unknown as TokenManager },
      ['https://api.fixture.com/**'],
      undefined,
      { requestTimeoutMs },
    );
    return { ingestor, getToken };
  }

  it("a hanging token request is cut off by the poll's overall deadline", async () => {
    const { ingestor, getToken } = hangingTokenIngestor(3_000);
    const started = ingestor.start();
    await vi.advanceTimersByTimeAsync(3_000);
    await started;
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(ingestor.getStatus().state).toBe('reconnecting');
    expect(ingestor.getStatus().error).toBe('poll timed out after 3000ms');
    await ingestor.stop();
  });

  it('stop() ends a poll waiting on its token at once', async () => {
    const { ingestor } = hangingTokenIngestor(30_000);
    const started = ingestor.start();
    await vi.advanceTimersByTimeAsync(0);
    await ingestor.stop();
    await started;
    expect(ingestor.getStatus().state).toBe('stopped');
    expect(ingestor.getStatus().error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── Resolved poll URL checks ─────────────────────────────────────────

describe('PollIngestor — resolved URL checks', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn().mockResolvedValue(mockResponse([]));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const allowlist = ['https://www.example.com/calendar/v3/**'];

  function make(calId: string) {
    return new PollIngestor(
      'cal',
      { CAL_ID: calId },
      defaultConfig({ url: 'https://www.example.com/calendar/v3/calendars/${CAL_ID}/events' }),
      {},
      undefined,
      undefined,
      undefined,
      allowlist,
    );
  }

  it.each([
    ['dot segments', '../../../drive/v3/files#'],
    ['encoded dot segments', '%2e%2e/%2e%2e/%2e%2e/drive/v3/files#'],
    ['a tab trick', '.\t./.\t./.\t./drive/v3/files#'],
    ['a newline', 'primary\n'],
  ])('refuses %s from a listener param and never polls', async (_label, calId) => {
    const ingestor = make(calId);
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('error');
    expect(ingestor.getStatus().error).toMatch(/listener params/);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a URL outside the allowlist', async () => {
    const ingestor = new PollIngestor(
      'cal',
      { HOST: 'evil.example' },
      defaultConfig({ url: 'https://${HOST}/calendar/v3/x' }),
      {},
      undefined,
      undefined,
      undefined,
      allowlist,
    );
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('error');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('polls a normal param value, sending the normalized URL', async () => {
    const ingestor = make('primary calendar');
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('connected');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://www.example.com/calendar/v3/calendars/primary%20calendar/events',
    );
    await ingestor.stop();
  });
});

describe('PollIngestor — a stop during the initial poll', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('wins: no interval is installed and the state stays stopped', async () => {
    vi.useFakeTimers();
    let release!: (r: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((r) => {
          release = r;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ingestor = new PollIngestor(
      'test',
      defaultSecrets,
      defaultConfig({ intervalMs: 1000 }),
      defaultRouteHeaders,
    );

    const started = ingestor.start();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await ingestor.stop();
    release(mockResponse([]));
    await started;

    expect(ingestor.getStatus().state).toBe('stopped');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a start after the stop polls again (positive control)', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(() => Promise.resolve(mockResponse([])));
    vi.stubGlobal('fetch', fetchMock);
    const ingestor = new PollIngestor(
      'test',
      defaultSecrets,
      defaultConfig({ intervalMs: 1000 }),
      defaultRouteHeaders,
    );
    await ingestor.start();
    await ingestor.stop();
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('connected');
    // Intervals are clamped to a minimum: wait well past it.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    await ingestor.stop();
  });
});

describe('PollIngestor — single-flight scheduling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a slow poll delays the next one instead of overlapping it; the deadline ends it', async () => {
    vi.useFakeTimers();
    let call = 0;
    // The first poll answers; every later one hangs until its signal aborts.
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      call++;
      if (call === 1) return Promise.resolve(mockResponse([]));
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const ingestor = new PollIngestor(
      'test',
      defaultSecrets,
      defaultConfig({ intervalMs: 10_000 }),
      defaultRouteHeaders,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      { headersTimeoutMs: 60_000, requestTimeoutMs: 30_000 },
    );
    await ingestor.start();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Poll 2 starts at 10s and hangs. Two more intervals pass: no new request.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Its 30s deadline fires at 40s; the next poll is one interval after that.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ingestor.getStatus().state).toBe('reconnecting');
    expect(ingestor.getStatus().error).toBe('poll timed out after 30000ms');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await ingestor.stop();
  });

  it('stop() aborts the hanging poll and nothing runs after it', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init.signal ?? undefined;
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ingestor = new PollIngestor(
      'test',
      defaultSecrets,
      defaultConfig({ intervalMs: 10_000 }),
      defaultRouteHeaders,
    );
    const started = ingestor.start();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await ingestor.stop();
    await started;
    expect(signal?.aborted).toBe(true);
    expect(ingestor.getStatus().state).toBe('stopped');
    expect(ingestor.getStatus().error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('poll headersTimeoutMs (template / connector config)', () => {
  it('resolvePollHeadersTimeout: default, clamp, and fail-closed on malformed values', () => {
    expect(resolvePollHeadersTimeout(undefined)).toBe(POLL_HEADERS_TIMEOUT_MS);
    expect(resolvePollHeadersTimeout(60_000)).toBe(60_000);
    expect(resolvePollHeadersTimeout(10)).toBe(1_000);
    expect(resolvePollHeadersTimeout(10_000_000)).toBe(MAX_POLL_HEADERS_TIMEOUT_MS);
    for (const bad of [0, -5, 1.5, NaN, '60000', null]) {
      expect(resolvePollHeadersTimeout(bad)).toBe(POLL_HEADERS_TIMEOUT_MS);
    }
  });

  it('a long-poll headers deadline from config leaves room for the body overall', () => {
    const long = new PollIngestor(
      'test',
      defaultSecrets,
      defaultConfig({ headersTimeoutMs: 60_000 }),
      defaultRouteHeaders,
    ) as unknown as { headersTimeoutMs: number; requestTimeoutMs: number };
    expect(long.headersTimeoutMs).toBe(60_000);
    expect(long.requestTimeoutMs).toBe(60_000 + POLL_BODY_ALLOWANCE_MS);

    const plain = new PollIngestor(
      'test',
      defaultSecrets,
      defaultConfig(),
      defaultRouteHeaders,
    ) as unknown as { headersTimeoutMs: number; requestTimeoutMs: number };
    expect(plain.headersTimeoutMs).toBe(POLL_HEADERS_TIMEOUT_MS);
    expect(plain.requestTimeoutMs).toBe(POLL_REQUEST_TIMEOUT_MS);
  });
});
