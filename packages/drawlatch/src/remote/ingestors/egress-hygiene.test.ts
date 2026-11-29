/**
 * Listener egress hygiene, against a real local HTTP server:
 *
 *   1. No resolved URL, header or body reaches a log line or an error. A
 *      sentinel secret is put in the URL path, the query, a header and the
 *      body; startup, a failure and a retry are run, and every captured log
 *      line, status error and thrown error is checked for it.
 *   2. Redirects on route-credentialed listener requests (poll, webhook
 *      lifecycle, Slack's apps.connections.open) are checked against the
 *      connection's allowlist on every hop, not only against the origin. A
 *      refused hop is never requested, so no credential reaches it.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Before any logger call: the threshold is read once. Debug, so every line
// any level could print is captured.
process.env.LOG_LEVEL = 'debug';

import { PollIngestor } from './poll/poll-ingestor.js';
import { WebhookLifecycleManager } from './webhook/webhook-lifecycle-manager.js';
import { SlackSocketModeIngestor } from './slack/socket-mode.js';
import { FetchFailedError, MAX_REDIRECTS, safeFetch } from '../safe-fetch.js';
import type { PollIngestorConfig } from './types.js';
import { executeProxyRequest } from '../tool-dispatch.js';
import type { ResolvedRoute } from '../../shared/config.js';
import { allowLoopbackUpstreams } from '../__fixtures__/loopback-egress.js';

allowLoopbackUpstreams();

// ── Local server ─────────────────────────────────────────────────────

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Handler = (req: Seen, res: http.ServerResponse) => void;

let server: http.Server;
let base: string;
let seen: Seen[] = [];
let handler: Handler = (_req, res) => res.end('[]');

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(entry);
      handler(entry, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A URL on 127.0.0.1 with nothing listening (connection refused). */
async function closedPortUrl(): Promise<string> {
  const s = http.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function redirect(res: http.ServerResponse, location: string, status = 302): void {
  res.writeHead(status, { location });
  res.end();
}

function json(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// ── Log capture ──────────────────────────────────────────────────────

let logs: string[] = [];

beforeEach(() => {
  seen = [];
  logs = [];
  handler = (_req, res) => json(res, []);
  const capture = (...args: unknown[]) => {
    logs.push(
      args
        .map((a) => (a instanceof Error ? `${a.stack ?? ''} ${String(a.cause)}` : String(a)))
        .join(' '),
    );
  };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'info').mockImplementation(capture);
  vi.spyOn(console, 'debug').mockImplementation(capture);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const SENTINEL = 'SENTINEL-c0ffee-9f3a1b7d';

function expectNoSentinel(...extra: unknown[]): void {
  const all = [...logs, ...extra.map((e) => (e instanceof Error ? e.message : String(e)))];
  for (const line of all) expect(line).not.toContain(SENTINEL);
}

// ── 1. No resolved URL, header or body in logs or errors ─────────────

describe('poll: resolved secrets never reach logs or errors', () => {
  /** The shipped Telegram poll config, pointed at the local server. */
  function telegramPoll(origin: string): PollIngestorConfig {
    const template = JSON.parse(
      readFileSync(new URL('../../connections/messaging/telegram.json', import.meta.url), 'utf-8'),
    ) as { ingestor: { poll: PollIngestorConfig } };
    const poll = template.ingestor.poll;
    expect(poll.url).toContain('/bot${TELEGRAM_BOT_TOKEN}/');
    return { ...poll, url: poll.url.replace('https://api.telegram.org', origin) };
  }

  it('Telegram template: startup, failure and retry log no bot token', async () => {
    const secrets = { TELEGRAM_BOT_TOKEN: `123:${SENTINEL}` };
    const ingestor = new PollIngestor(
      'telegram',
      secrets,
      telegramPoll(base),
      { 'Content-Type': 'application/json' },
      undefined,
      undefined,
      undefined,
      [`${base}/**`],
    );

    // Startup: a success.
    handler = (_req, res) => json(res, { ok: true, result: [{ update_id: 1 }] });
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('connected');
    expect(seen[0].url).toContain(`/bot123:${SENTINEL}/getUpdates`);
    // The startup line names the template, placeholder and all.
    expect(logs.join('\n')).toContain('/bot${TELEGRAM_BOT_TOKEN}/getUpdates');

    // A failure, with the upstream echoing the request URL in its body.
    handler = (req, res) => json(res, { ok: false, description: req.url }, 500);
    await (ingestor as unknown as { poll(): Promise<void> }).poll();
    expect(ingestor.getStatus().state).toBe('reconnecting');

    // A retry that succeeds.
    handler = (_req, res) => json(res, { ok: true, result: [{ update_id: 2 }] });
    await (ingestor as unknown as { poll(): Promise<void> }).poll();
    expect(ingestor.getStatus().state).toBe('connected');

    await ingestor.stop();
    expectNoSentinel(ingestor.getStatus().error);
  });

  it('sentinel in path, query, headers and body: start, fetch failure, retry', async () => {
    const dead = await closedPortUrl();
    const secrets = { TOKEN: `p-${SENTINEL}`, KEY: `q-${SENTINEL}`, HDR: `h-${SENTINEL}` };
    const config = (origin: string): PollIngestorConfig => ({
      url: `${origin}/v1/\${TOKEN}/items?key=\${KEY}`,
      intervalMs: 60_000,
      method: 'POST',
      headers: { 'X-Poll-Key': '${HDR}' },
      body: { auth: '${TOKEN}', key: '${KEY}' },
    });
    const routeHeaders = { Authorization: `Bearer r-${SENTINEL}` };

    // Startup against a closed port: the fetch itself fails.
    const failing = new PollIngestor(
      'custom',
      secrets,
      config(dead),
      routeHeaders,
      undefined,
      undefined,
      undefined,
      [`${dead}/**`],
    );
    await failing.start();
    expect(failing.getStatus().state).toBe('reconnecting');
    expect(failing.getStatus().error).toMatch(/^request failed: /);
    // A retry fails the same way.
    await (failing as unknown as { poll(): Promise<void> }).poll();
    await failing.stop();
    expectNoSentinel(failing.getStatus().error);

    // Startup against the live server, then an upstream error, then a retry.
    const ingestor = new PollIngestor(
      'custom',
      secrets,
      config(base),
      routeHeaders,
      undefined,
      undefined,
      undefined,
      [`${base}/**`],
    );
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('connected');
    // Everything was sent resolved.
    expect(seen[0].url).toBe(`/v1/p-${SENTINEL}/items?key=q-${SENTINEL}`);
    expect(seen[0].headers['x-poll-key']).toBe(`h-${SENTINEL}`);
    expect(seen[0].headers.authorization).toBe(`Bearer r-${SENTINEL}`);
    expect(seen[0].body).toContain(`p-${SENTINEL}`);

    // A refused redirect whose Location echoes the request.
    handler = (req, res) => redirect(res, `https://elsewhere.example${req.url}`);
    await (ingestor as unknown as { poll(): Promise<void> }).poll();
    expect(ingestor.getStatus().error).toContain('redirect not followed');

    handler = (_req, res) => json(res, []);
    await (ingestor as unknown as { poll(): Promise<void> }).poll();
    expect(ingestor.getStatus().state).toBe('connected');
    await ingestor.stop();
    expectNoSentinel(ingestor.getStatus().error);
  });

  it('a refused poll URL reports the template, not the resolved URL', async () => {
    const ingestor = new PollIngestor(
      'custom',
      { TOKEN: `${SENTINEL}/../../admin` },
      { url: `${base}/v1/\${TOKEN}/items`, intervalMs: 60_000 },
      {},
      undefined,
      undefined,
      undefined,
      [`${base}/v1/**`],
    );
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('error');
    expect(ingestor.getStatus().error).toContain('${TOKEN}');
    expect(seen).toHaveLength(0);
    expectNoSentinel(ingestor.getStatus().error);
  });
});

describe('webhook lifecycle: resolved secrets never reach logs or errors', () => {
  function lifecycle(origin: string) {
    return {
      list: {
        method: 'GET',
        url: `${origin}/1/tokens/\${TOKEN}/webhooks?key=\${KEY}`,
        headers: { 'X-Key': '${HDR}' },
        callbackUrlField: 'callbackURL',
        idField: 'id',
        modelIdField: 'idModel',
      },
      register: {
        method: 'POST',
        url: `${origin}/1/tokens/\${TOKEN}/webhooks?key=\${KEY}`,
        headers: { 'X-Key': '${HDR}' },
        body: { callbackURL: '${CALLBACK_URL}', token: '${TOKEN}' },
        idField: 'id',
      },
      unregister: {
        method: 'DELETE',
        url: `${origin}/1/tokens/\${TOKEN}/webhooks/\${_webhookId}?key=\${KEY}`,
        headers: { 'X-Key': '${HDR}' },
      },
    };
  }
  const secrets = { TOKEN: `t-${SENTINEL}`, KEY: `k-${SENTINEL}`, HDR: `h-${SENTINEL}` };

  it('upstream errors echoing the request, then a retry that works', async () => {
    const mgr = new WebhookLifecycleManager(lifecycle(base), secrets, [`${base}/**`]);
    // Every request fails, echoing its URL and headers.
    handler = (req, res) => json(res, { url: req.url, headers: req.headers, body: req.body }, 500);
    const failed = await mgr.ensureRegistered('https://cb.example/hook', 'm1');
    expect(failed.registered).toBe(false);
    expect(seen.map((s) => s.method)).toEqual(['GET', 'POST']);
    expect(seen[1].body).toContain(`t-${SENTINEL}`);

    // Retry: list is empty, register succeeds.
    handler = (req, res) => json(res, req.method === 'GET' ? [] : { id: 'wh-1' });
    const ok = await mgr.ensureRegistered('https://cb.example/hook', 'm1');
    expect(ok).toMatchObject({ registered: true, webhookId: 'wh-1' });

    handler = (req, res) => json(res, { message: `no webhook at ${req.url}` }, 404);
    await mgr.unregister('wh-1');
    expectNoSentinel(failed.error, ok.error);
  });

  it('fetch failures carry no resolved URL or header', async () => {
    const mgr = new WebhookLifecycleManager(lifecycle(await closedPortUrl()), secrets);
    const state = await mgr.ensureRegistered('https://cb.example/hook', 'm1');
    expect(state.registered).toBe(false);
    expect(state.error).toMatch(/^request failed: /);
    await mgr.unregister('wh-1');
    expectNoSentinel(state.error);
  });
});

describe('safeFetch redactErrors', () => {
  it('cuts the URL, header values and body out of a fetch error, even unscrubbed', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: new Error(
            `bad ${base}/x/${SENTINEL}?q=1 header Bearer ${SENTINEL}-2 body {"a":"${SENTINEL}-3"}`,
          ),
        }),
      ),
    ) as unknown as typeof fetch;
    const err = await safeFetch(`${base}/x/${SENTINEL}?q=1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SENTINEL}-2` },
      body: `{"a":"${SENTINEL}-3"}`,
      isAllowed: () => true,
      redactErrors: true,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchFailedError);
    expect((err as Error).message).toContain('TypeError: fetch failed ← Error: bad');
    expect((err as Error).message).not.toContain(SENTINEL);
    expect((err as Error).cause).toBeUndefined();
  });

  it("undici's own invalid-URL and invalid-header errors are redacted", async () => {
    const badUrl = await safeFetch(`http://[${SENTINEL}/`, {
      method: 'GET',
      headers: {},
      isAllowed: () => true,
      redactErrors: true,
    }).catch((e: unknown) => e);
    expect(badUrl).toBeInstanceOf(FetchFailedError);
    expect((badUrl as Error).message).not.toContain(SENTINEL);

    const badHeader = await safeFetch(`${base}/x`, {
      method: 'GET',
      // A NUL is refused by undici, which quotes the value in its error.
      headers: { 'X-Key': `${SENTINEL}\0x` },
      isAllowed: () => true,
      redactErrors: true,
    }).catch((e: unknown) => e);
    expect(badHeader).toBeInstanceOf(FetchFailedError);
    expect((badHeader as Error).message).not.toContain(SENTINEL);
  });

  it('keeps the error name, so timeout checks still work', async () => {
    const err = await safeFetch(`${base}/x`, {
      method: 'GET',
      headers: {},
      isAllowed: () => true,
      redactErrors: true,
      signal: AbortSignal.abort(new DOMException('gone', 'TimeoutError')),
    }).catch((e: unknown) => e);
    expect((err as Error).name).toBe('TimeoutError');
  });
});

// ── 2. Redirects re-check the allowlist on every hop ─────────────────

describe('poll redirects: allowlist on every hop', () => {
  function poller(allowed: string[]) {
    return new PollIngestor(
      'custom',
      { KEY: 'route-key' },
      { url: `${base}/api/start`, intervalMs: 60_000 },
      { Authorization: 'Bearer route-credential', 'X-Api-Key': '${KEY}' },
      undefined,
      undefined,
      undefined,
      allowed,
    );
  }

  it('refuses a same-origin redirect to a path outside the allowlist', async () => {
    handler = (req, res) =>
      req.url === '/api/start' ? redirect(res, '/admin/token') : json(res, [{ id: 'admin' }]);
    const ingestor = poller([`${base}/api/**`]);
    await ingestor.start();
    expect(ingestor.getStatus().state).toBe('reconnecting');
    await ingestor.stop();

    expect(seen.map((s) => s.url)).toEqual(['/api/start']);
    expect(ingestor.getStatus().error).toContain('redirect not followed');
    expect(ingestor.getStatus().bufferedEvents).toBe(0);
  });

  it('refuses a same-origin redirect to a path an exclusion removes', async () => {
    handler = (req, res) =>
      req.url === '/api/start' ? redirect(res, '/api/private/x', 307) : json(res, []);
    const ingestor = poller([`${base}/api/**`, `!${base}/api/private/**`]);
    await ingestor.start();
    await ingestor.stop();
    expect(seen.map((s) => s.url)).toEqual(['/api/start']);
    expect(ingestor.getStatus().error).toContain('redirect not followed');
  });

  it('follows allowed → allowed, with the credentials (positive control)', async () => {
    handler = (req, res) =>
      req.url === '/api/start' ? redirect(res, '/api/next') : json(res, [{ id: 'a' }]);
    const ingestor = poller([`${base}/api/**`]);
    await ingestor.start();
    await ingestor.stop();
    expect(seen.map((s) => s.url)).toEqual(['/api/start', '/api/next']);
    expect(seen[1].headers.authorization).toBe('Bearer route-credential');
    expect(ingestor.getStatus().state).toBe('stopped');
    expect(ingestor.getStatus().error).toBeUndefined();
    expect(ingestor.getStatus().bufferedEvents).toBe(1);
  });

  it(`stops after ${MAX_REDIRECTS} hops`, async () => {
    handler = (req, res) => {
      const n = Number(/\/api\/hop\/(\d+)/.exec(req.url)?.[1] ?? 0);
      redirect(res, `/api/hop/${n + 1}`);
    };
    const ingestor = poller([`${base}/api/**`]);
    await ingestor.start();
    await ingestor.stop();
    // The first request plus MAX_REDIRECTS hops; the last 3xx is returned.
    expect(seen).toHaveLength(MAX_REDIRECTS + 1);
    expect(ingestor.getStatus().error).toContain('redirect not followed');
  });
});

describe('webhook lifecycle redirects: allowlist on every hop', () => {
  const allowed = () => [`${base}/hooks/**`];
  const config = () => ({
    list: {
      method: 'GET',
      url: `${base}/hooks/list`,
      headers: { 'X-Key': '${KEY}' },
      callbackUrlField: 'callbackURL',
      idField: 'id',
    },
    register: {
      method: 'POST',
      url: `${base}/hooks/register`,
      headers: { 'X-Key': '${KEY}' },
      body: { callbackURL: '${CALLBACK_URL}' },
      idField: 'id',
    },
    unregister: {
      method: 'DELETE',
      url: `${base}/hooks/\${_webhookId}`,
      headers: { 'X-Key': '${KEY}' },
    },
  });

  it('list, register and unregister refuse a redirect to an excluded path', async () => {
    handler = (req, res) =>
      req.url.startsWith('/hooks/') ? redirect(res, `/admin${req.url}`, 307) : json(res, {});
    const mgr = new WebhookLifecycleManager(config(), { KEY: 'lifecycle-key' }, allowed());
    const state = await mgr.ensureRegistered('https://cb.example/hook');
    await mgr.unregister('wh-9');

    expect(state.registered).toBe(false);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /hooks/list',
      'POST /hooks/register',
      'DELETE /hooks/wh-9',
    ]);
    // Nothing outside the allowlist was contacted, so no key went there.
    expect(seen.every((s) => s.url.startsWith('/hooks/'))).toBe(true);
  });

  it('follows allowed → allowed (positive control)', async () => {
    handler = (req, res) => {
      if (req.url === '/hooks/list') return redirect(res, '/hooks/list2');
      if (req.url === '/hooks/list2') return json(res, []);
      if (req.url === '/hooks/register') return redirect(res, '/hooks/register2', 307);
      return json(res, { id: 'wh-1' });
    };
    const mgr = new WebhookLifecycleManager(config(), { KEY: 'lifecycle-key' }, allowed());
    const state = await mgr.ensureRegistered('https://cb.example/hook');
    expect(state).toMatchObject({ registered: true, webhookId: 'wh-1' });
    expect(seen.map((s) => s.url)).toEqual([
      '/hooks/list',
      '/hooks/list2',
      '/hooks/register',
      '/hooks/register2',
    ]);
    expect(seen[3].headers['x-key']).toBe('lifecycle-key');
    expect(seen[3].body).toContain('https://cb.example/hook');
  });
});

describe('Slack apps.connections.open redirects: allowlist on every hop', () => {
  it('refuses a same-origin redirect outside the allowlist', async () => {
    handler = (req, res) =>
      req.url === '/api/apps.connections.open' ? redirect(res, '/admin', 307) : json(res, {});
    const ingestor = new SlackSocketModeIngestor(
      'slack',
      { SLACK_APP_TOKEN: 'xapp-credential' },
      { protocol: 'slack', gatewayUrl: `${base}/api/apps.connections.open` },
      undefined,
      undefined,
      [`${base}/api/**`],
    );
    await ingestor.start();
    await ingestor.stop();
    expect(seen.map((s) => s.url)).toEqual(['/api/apps.connections.open']);
    expect(ingestor.getStatus().error).toContain('redirect not followed');
  });
});

// ── 3. Redirect hops get the dot-segment check the first URL gets ─────

describe('redirect hops: encoded dot segments are refused', () => {
  // URL parsing resolves `..` and `%2e%2e`, but not these: they reach the
  // upstream as written, and one that decodes `%2F` / `%5C` routes to /admin.
  const DOTTED = [
    ['encoded slash', '/api/..%2Fadmin'],
    ['encoded backslash', '/api/..%5Cadmin'],
    ['encoded dots and slash', '/api/%2e%2e%2Fadmin'],
  ] as const;
  const allowed = () => [`${base}/api/**`];
  const credential = 'hop-credential';
  const bodySecret = 'hop-body-secret';

  /** Nothing past the first request: the dotted hop was never contacted. */
  function expectOnlyFirst(firstPath: string): void {
    expect(seen.map((s) => s.url)).toEqual([firstPath]);
    for (const s of seen.slice(1)) {
      expect(JSON.stringify(s.headers)).not.toContain(credential);
      expect(s.body).not.toContain(bodySecret);
    }
  }

  for (const [label, target] of DOTTED) {
    it(`poll (${label}, 307)`, async () => {
      handler = (req, res) =>
        req.url === '/api/start' ? redirect(res, target, 307) : json(res, []);
      const ingestor = new PollIngestor(
        'custom',
        { BODY: bodySecret },
        { url: `${base}/api/start`, intervalMs: 60_000, method: 'POST', body: { s: '${BODY}' } },
        { Authorization: `Bearer ${credential}` },
        undefined,
        undefined,
        undefined,
        allowed(),
      );
      await ingestor.start();
      expect(ingestor.getStatus().error).toContain('redirect not followed');
      await ingestor.stop();
      expectOnlyFirst('/api/start');
      expect(seen[0].body).toContain(bodySecret);
    });

    it(`webhook lifecycle list, register, unregister (${label}, 307)`, async () => {
      handler = (req, res) =>
        req.url.includes('..') || req.url.includes('%2e')
          ? json(res, [])
          : redirect(res, target, 307);
      const mgr = new WebhookLifecycleManager(
        {
          list: {
            method: 'GET',
            url: `${base}/api/list`,
            headers: { 'X-Key': '${KEY}' },
            callbackUrlField: 'callbackURL',
            idField: 'id',
          },
          register: {
            method: 'POST',
            url: `${base}/api/register`,
            headers: { 'X-Key': '${KEY}' },
            body: { secret: '${BODY}' },
            idField: 'id',
          },
          unregister: {
            method: 'DELETE',
            url: `${base}/api/hooks/\${_webhookId}`,
            headers: { 'X-Key': '${KEY}' },
          },
        },
        { KEY: credential, BODY: bodySecret },
        allowed(),
      );
      const state = await mgr.ensureRegistered('https://cb.example/hook');
      await mgr.unregister('wh-1');
      expect(state.registered).toBe(false);
      expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'GET /api/list',
        'POST /api/register',
        'DELETE /api/hooks/wh-1',
      ]);
      for (const s of seen) {
        expect(s.url).not.toContain('admin');
      }
    });

    it(`Slack apps.connections.open (${label}, 307)`, async () => {
      handler = (req, res) =>
        req.url === '/api/apps.connections.open' ? redirect(res, target, 307) : json(res, {});
      const ingestor = new SlackSocketModeIngestor(
        'slack',
        { SLACK_APP_TOKEN: credential },
        { protocol: 'slack', gatewayUrl: `${base}/api/apps.connections.open` },
        undefined,
        undefined,
        allowed(),
      );
      await ingestor.start();
      await ingestor.stop();
      expect(ingestor.getStatus().error).toContain('redirect not followed');
      expectOnlyFirst('/api/apps.connections.open');
    });

    it(`proxy (${label}, 307)`, async () => {
      handler = (req, res) =>
        req.url === '/api/start' ? redirect(res, target, 307) : json(res, {});
      const result = await executeProxyRequest(
        { method: 'POST', url: `${base}/api/start`, body: { s: bodySecret } },
        [proxyRoute()],
      );
      expect(result.status).toBe(307);
      expectOnlyFirst('/api/start');
      expect(seen[0].headers['x-api-key']).toBe(credential);
    });
  }

  function proxyRoute(): ResolvedRoute {
    return {
      alias: 'test',
      headers: { 'X-Api-Key': credential },
      secrets: {},
      allowedEndpoints: allowed(),
      resolveSecretsInBody: false,
    };
  }

  it('positive control: a normal allowed redirect is followed (proxy, Slack)', async () => {
    handler = (req, res) => {
      if (req.url === '/api/start') return redirect(res, '/api/next', 307);
      if (req.url === '/api/apps.connections.open') return redirect(res, '/api/open2', 307);
      return json(res, req.url === '/api/open2' ? { ok: false, error: 'stub' } : { done: true });
    };
    const result = await executeProxyRequest(
      { method: 'POST', url: `${base}/api/start`, body: { s: bodySecret } },
      [proxyRoute()],
    );
    expect(result.status).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(['/api/start', '/api/next']);
    expect(seen[1].headers['x-api-key']).toBe(credential);
    expect(seen[1].body).toContain(bodySecret);

    seen = [];
    const ingestor = new SlackSocketModeIngestor(
      'slack',
      { SLACK_APP_TOKEN: credential },
      { protocol: 'slack', gatewayUrl: `${base}/api/apps.connections.open` },
      undefined,
      undefined,
      allowed(),
    );
    await ingestor.start();
    await ingestor.stop();
    expect(seen.map((s) => s.url)).toEqual(['/api/apps.connections.open', '/api/open2']);
    expect(seen[1].headers.authorization).toBe(`Bearer ${credential}`);
    expect(ingestor.getStatus().error).toContain('stub');
  });
});
