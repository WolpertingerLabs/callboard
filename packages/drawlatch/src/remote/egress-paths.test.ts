/**
 * Every outbound path drawlatch has goes through the egress guard: the proxy,
 * polls, webhook lifecycle requests, Slack's apps.connections.open, OAuth2
 * token requests and trigger dispatch. Each one is pointed at a hostname the
 * injected resolver maps to a local server: refused by default, and (where a
 * route can opt in) reached once the route's `allowPrivateNetwork` covers it.
 * No real DNS is used. The listener WebSockets are covered in
 * egress-guard.test.ts, and the URL checks on them in their own tests.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveRoutes, type ResolvedRoute, type Route } from '../shared/config.js';
import { setEgressResolverForTesting } from './egress-guard.js';
import { IngestorManager } from './ingestors/manager.js';
import { DiscordGatewayIngestor } from './ingestors/discord/discord-gateway.js';
import { PollIngestor } from './ingestors/poll/poll-ingestor.js';
import { SlackSocketModeIngestor } from './ingestors/slack/socket-mode.js';
import type { IngestorConfig } from './ingestors/types.js';
import { WebhookLifecycleManager } from './ingestors/webhook/webhook-lifecycle-manager.js';
import { oauth2Authorize, type OAuth2Route } from './oauth/authenticate.js';
import { TokenManager } from './oauth/token-manager.js';
import { executeProxyRequest } from './tool-dispatch.js';
import { TriggerRuleEngine } from './triggers/rule-engine.js';
import { offlineResolver } from './__fixtures__/offline-resolver.js';

const REFUSED = /Outbound connection refused/;

let server: http.Server;
let port: number;
let received: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') {
      res.end(JSON.stringify({ access_token: 'tok-local', expires_in: 3600 }));
      return;
    }
    res.end(JSON.stringify([{ id: 'e1' }]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  setEgressResolverForTesting(offlineResolver);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  setEgressResolverForTesting(offlineResolver);
  received = [];
});

/** Every name resolves to the local server; anything unlisted fails. */
function resolveAllTo127(...names: string[]) {
  setEgressResolverForTesting((hostname) =>
    names.includes(hostname)
      ? Promise.resolve([{ address: '127.0.0.1', family: 4 }])
      : Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })),
  );
}

const base = () => `http://svc.internal.test:${port}`;
const route = (extra: Partial<Route> = {}): ResolvedRoute[] =>
  resolveRoutes([
    {
      alias: 'svc',
      headers: { 'x-api-key': '${KEY}' },
      secrets: { KEY: 'route-secret-value' },
      allowedEndpoints: [`${base()}/**`],
      ...extra,
    },
  ]);

describe('proxy (executeProxyRequest)', () => {
  it('refuses a route host that resolves to loopback, sending nothing', async () => {
    resolveAllTo127('svc.internal.test');
    await expect(
      executeProxyRequest({ method: 'GET', url: `${base()}/items` }, route()),
    ).rejects.toThrow(REFUSED);
    expect(received).toEqual([]);
  });

  it("reaches it once the route's allowPrivateNetwork covers the address", async () => {
    resolveAllTo127('svc.internal.test');
    const routes = route({ allowPrivateNetwork: ['127.0.0.1/32'] });
    expect(routes[0].allowPrivateNetwork).toEqual(['127.0.0.1/32']);
    const result = await executeProxyRequest({ method: 'GET', url: `${base()}/items` }, routes);
    expect(result.status).toBe(200);
    expect(received).toEqual(['GET /items']);
  });

  it('allowPrivateNetwork: true covers loopback too', async () => {
    resolveAllTo127('svc.internal.test');
    const result = await executeProxyRequest(
      { method: 'GET', url: `${base()}/items` },
      route({ allowPrivateNetwork: true }),
    );
    expect(result.status).toBe(200);
  });
});

describe('poll listener', () => {
  const poll = (egress?: { allowPrivateNetwork: string[] }) =>
    new PollIngestor(
      'svc',
      {},
      { url: `${base()}/events`, intervalMs: 60_000, deduplicateBy: 'id' },
      {},
      undefined,
      undefined,
      undefined,
      [`${base()}/**`],
      egress,
    );

  it('refuses by default', async () => {
    resolveAllTo127('svc.internal.test');
    const ingestor = poll();
    await ingestor.start();
    await ingestor.stop();
    expect(ingestor.getStatus().error).toMatch(REFUSED);
    expect(received).toEqual([]);
  });

  it('polls with the route policy', async () => {
    resolveAllTo127('svc.internal.test');
    const ingestor = poll({ allowPrivateNetwork: ['127.0.0.1/32'] });
    await ingestor.start();
    await ingestor.stop();
    expect(ingestor.getStatus().state).not.toBe('error');
    expect(received).toEqual(['GET /events']);
  });

  it('the manager hands every listener the route policy', () => {
    const cfg: IngestorConfig = {
      type: 'webhook',
      webhook: { path: 'x', protocol: 'generic' },
    };
    const [resolved] = route({ allowPrivateNetwork: ['127.0.0.1/32'] });
    (
      IngestorManager as unknown as {
        attachAllowlist: (c: IngestorConfig, r: ResolvedRoute) => void;
      }
    ).attachAllowlist(cfg, resolved);
    const policy = { allowPrivateNetwork: ['127.0.0.1/32'] };
    expect((cfg as { _egress?: unknown })._egress).toEqual(policy);
    expect((cfg.webhook as { _egress?: unknown })._egress).toEqual(policy);
  });
});

describe('webhook lifecycle', () => {
  const lifecycle = (egress?: { allowPrivateNetwork: string[] }) =>
    new WebhookLifecycleManager(
      {
        register: {
          method: 'POST',
          url: `${base()}/hooks`,
          body: { url: '${CALLBACK}' },
          idField: 'id',
        },
      },
      { CALLBACK: 'https://cb.example/hook' },
      [`${base()}/**`],
      egress,
    );

  it('refuses by default', async () => {
    resolveAllTo127('svc.internal.test');
    const state = await lifecycle().ensureRegistered('https://cb.example/hook');
    expect(state.registered).toBe(false);
    expect(state.error).toMatch(REFUSED);
    expect(received).toEqual([]);
  });

  it('registers with the route policy', async () => {
    resolveAllTo127('svc.internal.test');
    await lifecycle({ allowPrivateNetwork: ['127.0.0.1/32'] }).ensureRegistered(
      'https://cb.example/hook',
    );
    expect(received).toEqual(['POST /hooks']);
  });
});

describe("Slack's apps.connections.open", () => {
  it('refuses by default', async () => {
    resolveAllTo127('slack.internal.test');
    const url = `http://slack.internal.test:${port}/api/apps.connections.open`;
    const ingestor = new SlackSocketModeIngestor(
      'slack',
      { SLACK_APP_TOKEN: 'xapp-test' },
      { gatewayUrl: url, protocol: 'slack' },
      undefined,
      undefined,
      [url],
    );
    await ingestor.start();
    await ingestor.stop();
    expect(ingestor.getStatus().error).toMatch(REFUSED);
    expect(received).toEqual([]);
  });
});

describe('listener sockets', () => {
  it('a refused Discord gateway reports the egress reason', async () => {
    resolveAllTo127('gateway.internal.test');
    const ingestor = new DiscordGatewayIngestor(
      'discord',
      { DISCORD_BOT_TOKEN: 'bot-token' },
      { gatewayUrl: 'wss://gateway.internal.test/?v=10', protocol: 'discord' },
    );
    await ingestor.start();
    await expect.poll(() => ingestor.getStatus().error ?? '', { timeout: 5000 }).toMatch(REFUSED);
    await ingestor.stop();
    expect(received).toEqual([]);
  });
});

describe('OAuth2 token endpoint', () => {
  const oauth2 = () => ({
    tokenUrl: `http://auth.internal.test:${port}/token`,
    grant: 'client_credentials' as const,
    secretRefs: { clientId: 'CID', clientSecret: 'CSECRET' },
  });
  const secrets: Record<string, string> = { CID: 'cid', CSECRET: 'csecret' };

  it('refuses by default', async () => {
    resolveAllTo127('auth.internal.test');
    await expect(
      new TokenManager().getToken(
        { connection: 'svc', caller: 'alice' },
        oauth2(),
        (n) => secrets[n],
      ),
    ).rejects.toThrow(REFUSED);
    expect(received).toEqual([]);
  });

  it("uses the route's policy through oauth2Authorize", async () => {
    resolveAllTo127('auth.internal.test');
    const [resolved] = resolveRoutes([
      {
        alias: 'svc',
        secrets,
        allowedEndpoints: [`${base()}/**`],
        oauth2: oauth2(),
        allowPrivateNetwork: ['127.0.0.1/32'],
      },
    ]);
    const auth = await oauth2Authorize(resolved as OAuth2Route, 'alice', {
      tokenManager: new TokenManager(),
    });
    expect(auth.accessToken).toBe('tok-local');
    expect(received).toEqual(['POST /token']);

    // The same connector without the opt-in is refused.
    const [plain] = resolveRoutes([{ ...resolved, oauth2: oauth2(), allowPrivateNetwork: false }]);
    await expect(
      oauth2Authorize(plain as OAuth2Route, 'alice', { tokenManager: new TokenManager() }),
    ).rejects.toThrow(REFUSED);
  });
});

describe('trigger dispatch', () => {
  it('goes through the guard (public only)', async () => {
    // The trigger API host resolving internally (a poisoned resolver) is refused.
    resolveAllTo127('api.anthropic.com');
    const engine = new TriggerRuleEngine(
      [{ name: 'r', source: 'github', target: { type: 'remote_trigger', triggerId: 'trg_x' } }],
      { ANTHROPIC_API_KEY: 'sk-ant-test' },
    );
    engine.handleEvent({
      id: 1,
      idempotencyKey: 'k',
      receivedAt: new Date().toISOString(),
      receivedAtMs: Date.now(),
      callerAlias: 'alice',
      source: 'github',
      eventType: 'push',
      data: {},
    });
    await expect.poll(() => engine.getDispatchLog().length, { timeout: 5000 }).toBe(1);
    const [entry] = engine.getDispatchLog();
    expect(entry.success).toBe(false);
    expect(entry.error).toMatch(REFUSED);
  });
});
