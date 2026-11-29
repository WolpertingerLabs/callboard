import { describe, expect, it } from 'vitest';
import { isServiceWebSocketUrl } from './ws-url.js';

describe('isServiceWebSocketUrl', () => {
  const discord = 'wss://gateway.discord.gg/?v=10&encoding=json';
  const slack = 'https://slack.com/api/apps.connections.open';

  it.each([
    [discord, 'wss://gateway-us-east1-b.discord.gg'],
    [discord, 'wss://gateway.discord.gg/?v=10'],
    [discord, 'wss://discord.gg/'],
    [slack, 'wss://wss-primary.slack.com/link/?ticket=t'],
    [slack, 'wss://slack.com/link'],
  ])('%s accepts %s', (configured, candidate) => {
    expect(isServiceWebSocketUrl(configured, candidate)).toBe(true);
  });

  it.each([
    [discord, 'ws://gateway-us-east1-b.discord.gg'],
    [discord, 'https://gateway.discord.gg'],
    [discord, 'wss://evil.example'],
    [discord, 'wss://discord.gg.evil.example'],
    [discord, 'wss://evildiscord.gg'],
    [discord, 'wss://user:pass@gateway.discord.gg'],
    [discord, 'wss://127.0.0.1'],
    [discord, 'not a url'],
    [slack, 'wss://slack.com.evil.example/link'],
    [slack, 'wss://notslack.com/link'],
  ])('%s refuses %s', (configured, candidate) => {
    expect(isServiceWebSocketUrl(configured, candidate)).toBe(false);
  });
});
