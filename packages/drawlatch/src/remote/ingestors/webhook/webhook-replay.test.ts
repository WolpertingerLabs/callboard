/**
 * Replay protection for signed webhook deliveries (replay-store.ts and each
 * provider's deliveryIdentity / staleReason), and the event filter applied
 * before anything is buffered or emitted.
 */

import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type { IngestedEvent } from '../types.js';
import { GitHubWebhookIngestor } from './github-webhook-ingestor.js';
import {
  GITHUB_DELIVERY_HEADER,
  GITHUB_EVENT_HEADER,
  GITHUB_SIGNATURE_HEADER,
} from './github-types.js';
import { ReplayStore } from './replay-store.js';
import { StripeWebhookIngestor } from './stripe-webhook-ingestor.js';
import { STRIPE_SIGNATURE_HEADER } from './stripe-types.js';
import { TrelloWebhookIngestor } from './trello-webhook-ingestor.js';
import { TRELLO_SIGNATURE_HEADER } from './trello-types.js';

const SECRET = 'replay-test-secret';

/** Events an ingestor emitted (what the trigger engine and SSE see). */
function emitted(ingestor: { on(e: 'event', f: (ev: IngestedEvent) => void): unknown }) {
  const events: IngestedEvent[] = [];
  ingestor.on('event', (ev) => events.push(ev));
  return events;
}

// ── GitHub ─────────────────────────────────────────────────────────────

function github(eventFilter?: string[], store?: ReplayStore) {
  const ingestor = new GitHubWebhookIngestor(
    'github',
    { GITHUB_WEBHOOK_SECRET: SECRET },
    {
      path: 'github',
      signatureHeader: 'X-Hub-Signature-256',
      signatureSecret: 'GITHUB_WEBHOOK_SECRET',
      ...(eventFilter && { eventFilter }),
    },
  );
  if (store) ingestor.attachReplayStore(store);
  return ingestor;
}

function ghSign(body: string): string {
  return 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
}

function ghHeaders(body: string, event: string, delivery?: string) {
  return {
    [GITHUB_EVENT_HEADER]: event,
    [GITHUB_SIGNATURE_HEADER]: ghSign(body),
    ...(delivery !== undefined && { [GITHUB_DELIVERY_HEADER]: delivery }),
  };
}

describe('GitHub replay protection', () => {
  const body = JSON.stringify({ action: 'opened', number: 1 });

  it('accepts a first delivery', async () => {
    const ingestor = github();
    await ingestor.start();
    const seen = emitted(ingestor);
    const result = ingestor.handleWebhook(ghHeaders(body, 'issues', 'd-1'), Buffer.from(body));
    expect(result).toEqual({ accepted: true });
    expect(ingestor.getEvents()).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it('refuses a signed delivery without a delivery ID', async () => {
    const ingestor = github();
    await ingestor.start();
    const seen = emitted(ingestor);
    const result = ingestor.handleWebhook(ghHeaders(body, 'issues'), Buffer.from(body));
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('Missing delivery ID');
    expect(ingestor.getEvents()).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it('refuses a malformed delivery ID', async () => {
    const ingestor = github();
    await ingestor.start();
    const result = ingestor.handleWebhook(
      ghHeaders(body, 'issues', 'x'.repeat(500)),
      Buffer.from(body),
    );
    expect(result.accepted).toBe(false);
  });

  it('refuses a replay without the ID, with a new ID, and drops one with the same ID', async () => {
    const ingestor = github();
    await ingestor.start();
    const seen = emitted(ingestor);
    expect(
      ingestor.handleWebhook(ghHeaders(body, 'issues', 'd-1'), Buffer.from(body)).accepted,
    ).toBe(true);

    // Header stripped.
    expect(ingestor.handleWebhook(ghHeaders(body, 'issues'), Buffer.from(body)).accepted).toBe(
      false,
    );
    // Header changed.
    const renamed = ingestor.handleWebhook(ghHeaders(body, 'issues', 'd-2'), Buffer.from(body));
    expect(renamed).toEqual({ accepted: false, reason: 'Replayed delivery' });
    // Same ID again (a retry or a verbatim replay): acknowledged, not buffered.
    const same = ingestor.handleWebhook(ghHeaders(body, 'issues', 'd-1'), Buffer.from(body));
    expect(same).toEqual({ accepted: true, reason: 'Duplicate delivery' });

    expect(ingestor.getEvents()).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it('refuses the same ID with a different signed body', async () => {
    const ingestor = github();
    await ingestor.start();
    ingestor.handleWebhook(ghHeaders(body, 'issues', 'd-1'), Buffer.from(body));
    const other = JSON.stringify({ action: 'closed', number: 1 });
    const result = ingestor.handleWebhook(ghHeaders(other, 'issues', 'd-1'), Buffer.from(other));
    expect(result).toEqual({ accepted: false, reason: 'Replayed delivery' });
    expect(ingestor.getEvents()).toHaveLength(1);
  });

  it('refuses a replay across a restart (a new ingestor on the same store)', async () => {
    const store = new ReplayStore();
    const first = github(undefined, store);
    await first.start();
    first.handleWebhook(ghHeaders(body, 'issues', 'd-1'), Buffer.from(body));
    await first.stop();

    const second = github(undefined, store);
    await second.start();
    const result = second.handleWebhook(ghHeaders(body, 'issues', 'd-9'), Buffer.from(body));
    expect(result.accepted).toBe(false);
    expect(second.getEvents()).toHaveLength(0);
  });

  it('does not require a delivery ID when signatures are not verified', async () => {
    const ingestor = new GitHubWebhookIngestor('github', {}, { path: 'github' });
    await ingestor.start();
    const result = ingestor.handleWebhook({ [GITHUB_EVENT_HEADER]: 'push' }, Buffer.from(body));
    expect(result.accepted).toBe(true);
  });

  it('accepts many distinct deliveries, and the store stays bounded', async () => {
    const store = new ReplayStore({ maxEntries: 20 });
    const ingestor = github(undefined, store);
    await ingestor.start();
    for (let i = 0; i < 100; i++) {
      const b = JSON.stringify({ n: i });
      expect(ingestor.handleWebhook(ghHeaders(b, 'push', `d-${i}`), Buffer.from(b)).accepted).toBe(
        true,
      );
    }
    expect(store.size).toBe(20);
    expect(ingestor.getStatus().totalEventsReceived).toBe(100);
  });
});

describe('a delivery dropped over the rate budget', () => {
  it('is not bound, so a redelivery of it is accepted later', async () => {
    const ingestor = github();
    const window = { start: 0, count: 0, dropped: 0 };
    ingestor.setBudget(
      { maxEventsPerMinute: 1, maxEventBytes: 1 << 20, maxBufferBytes: 1 << 22 },
      window,
    );
    await ingestor.start();
    const seen = emitted(ingestor);
    const first = JSON.stringify({ n: 1 });
    const second = JSON.stringify({ n: 2 });
    expect(ingestor.handleWebhook(ghHeaders(first, 'push', 'd-1'), Buffer.from(first))).toEqual({
      accepted: true,
    });
    expect(ingestor.handleWebhook(ghHeaders(second, 'push', 'd-2'), Buffer.from(second))).toEqual({
      accepted: true,
      reason: 'Dropped over the rate budget',
    });
    expect(seen).toHaveLength(1);

    // A minute later the operator redelivers it (GitHub keeps the delivery ID).
    window.start -= 61_000;
    expect(ingestor.handleWebhook(ghHeaders(second, 'push', 'd-2'), Buffer.from(second))).toEqual({
      accepted: true,
    });
    expect(ingestor.getEvents().map((e) => (e.data as { deliveryId: string }).deliveryId)).toEqual([
      'd-1',
      'd-2',
    ]);
    // And now it is bound.
    expect(
      ingestor.handleWebhook(ghHeaders(second, 'push', 'd-2'), Buffer.from(second)).reason,
    ).toBe('Duplicate delivery');
  });
});

describe('webhook eventFilter', () => {
  it('never buffers or emits an excluded event type', async () => {
    const ingestor = github(['push']);
    await ingestor.start();
    const seen = emitted(ingestor);
    const issues = JSON.stringify({ action: 'opened' });
    const push = JSON.stringify({ ref: 'refs/heads/main' });
    expect(ingestor.handleWebhook(ghHeaders(issues, 'issues', 'd-1'), Buffer.from(issues))).toEqual(
      { accepted: true, reason: 'Filtered out' },
    );
    expect(ingestor.handleWebhook(ghHeaders(push, 'push', 'd-2'), Buffer.from(push)).accepted).toBe(
      true,
    );
    expect(ingestor.getEvents().map((e) => e.eventType)).toEqual(['push']);
    expect(seen.map((e) => e.eventType)).toEqual(['push']);
  });
});

// ── Stripe ─────────────────────────────────────────────────────────────

function stripe() {
  return new StripeWebhookIngestor(
    'stripe',
    { STRIPE_WEBHOOK_SECRET: SECRET },
    {
      path: 'stripe',
      protocol: 'stripe',
      signatureHeader: 'Stripe-Signature',
      signatureSecret: 'STRIPE_WEBHOOK_SECRET',
    },
  );
}

function stripeSign(body: string, ts: number): string {
  const sig = crypto.createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

describe('Stripe replay protection', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid' });
  const now = () => Math.floor(Date.now() / 1000);

  it('accepts a fresh delivery', async () => {
    const ingestor = stripe();
    await ingestor.start();
    const result = ingestor.handleWebhook(
      { [STRIPE_SIGNATURE_HEADER]: stripeSign(body, now()) },
      Buffer.from(body),
    );
    expect(result).toEqual({ accepted: true });
    expect(ingestor.getEvents()).toHaveLength(1);
  });

  it('refuses a stale signed timestamp', async () => {
    const ingestor = stripe();
    await ingestor.start();
    const seen = emitted(ingestor);
    const result = ingestor.handleWebhook(
      { [STRIPE_SIGNATURE_HEADER]: stripeSign(body, now() - 3600) },
      Buffer.from(body),
    );
    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/tolerance/);
    expect(seen).toHaveLength(0);
  });

  it('drops a re-signed copy of the same event within the window', async () => {
    const ingestor = stripe();
    await ingestor.start();
    ingestor.handleWebhook(
      { [STRIPE_SIGNATURE_HEADER]: stripeSign(body, now()) },
      Buffer.from(body),
    );
    const again = ingestor.handleWebhook(
      { [STRIPE_SIGNATURE_HEADER]: stripeSign(body, now() - 10) },
      Buffer.from(body),
    );
    expect(again).toEqual({ accepted: true, reason: 'Duplicate delivery' });
    expect(ingestor.getEvents()).toHaveLength(1);
  });

  it('acknowledges and drops a different body under the same signed event ID', async () => {
    const ingestor = stripe();
    await ingestor.start();
    const seen = emitted(ingestor);
    ingestor.handleWebhook(
      { [STRIPE_SIGNATURE_HEADER]: stripeSign(body, now()) },
      Buffer.from(body),
    );
    const other = JSON.stringify({ id: 'evt_1', type: 'invoice.voided' });
    const result = ingestor.handleWebhook(
      { [STRIPE_SIGNATURE_HEADER]: stripeSign(other, now()) },
      Buffer.from(other),
    );
    // The ID is signed, so only Stripe could send this: no 403, nothing buffered.
    expect(result).toEqual({ accepted: true, reason: 'Conflicting delivery dropped' });
    expect(ingestor.getEvents()).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });
});

// ── Trello ─────────────────────────────────────────────────────────────

const TRELLO_CALLBACK = 'https://hooks.example.com/webhooks/trello';

function trello() {
  return new TrelloWebhookIngestor(
    'trello',
    { TRELLO_API_SECRET: SECRET },
    {
      path: 'trello',
      protocol: 'trello',
      signatureHeader: 'X-Trello-Webhook',
      signatureSecret: 'TRELLO_API_SECRET',
      callbackUrl: TRELLO_CALLBACK,
    },
  );
}

function trelloDelivery(id: string, date: string) {
  const body = JSON.stringify({ action: { id, type: 'updateCard', date }, model: { id: 'b' } });
  const sig = crypto
    .createHmac('sha1', SECRET)
    .update(body + TRELLO_CALLBACK)
    .digest('base64');
  return { headers: { [TRELLO_SIGNATURE_HEADER]: sig }, raw: Buffer.from(body) };
}

describe('Trello replay protection', () => {
  it('accepts a fresh action and drops a repeat of it', async () => {
    const ingestor = trello();
    await ingestor.start();
    const d = trelloDelivery('a-1', new Date().toISOString());
    expect(ingestor.handleWebhook(d.headers, d.raw)).toEqual({ accepted: true });
    expect(ingestor.handleWebhook(d.headers, d.raw)).toEqual({
      accepted: true,
      reason: 'Duplicate delivery',
    });
    expect(ingestor.getEvents()).toHaveLength(1);
  });

  it('refuses an action dated before the replay window', async () => {
    const ingestor = trello();
    await ingestor.start();
    const old = new Date(Date.now() - 80 * 60 * 60 * 1000).toISOString();
    const d = trelloDelivery('a-2', old);
    const result = ingestor.handleWebhook(d.headers, d.raw);
    expect(result.accepted).toBe(false);
    expect(ingestor.getEvents()).toHaveLength(0);
  });

  it('acknowledges and drops a different body under the same signed action ID', async () => {
    const ingestor = trello();
    await ingestor.start();
    const first = trelloDelivery('a-4', new Date().toISOString());
    ingestor.handleWebhook(first.headers, first.raw);
    const later = trelloDelivery('a-4', new Date(Date.now() + 1000).toISOString());
    expect(ingestor.handleWebhook(later.headers, later.raw)).toEqual({
      accepted: true,
      reason: 'Conflicting delivery dropped',
    });
    expect(ingestor.getEvents()).toHaveLength(1);
  });

  it('refuses an action dated in the future', async () => {
    const ingestor = trello();
    await ingestor.start();
    const d = trelloDelivery('a-3', new Date(Date.now() + 60 * 60 * 1000).toISOString());
    expect(ingestor.handleWebhook(d.headers, d.raw).accepted).toBe(false);
  });
});
