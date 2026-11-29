import { describe, expect, it } from 'vitest';
import { isServiceWebSocketUrl } from './ws-url.js';

describe('isServiceWebSocketUrl', () => {
  const discord = 'wss://gateway.discord.gg/?v=10&encoding=json';
  const slack = 'https://slack.com/api/apps.connections.open';

  it.each([
    // Discord's real resume hosts are siblings of the gateway, under discord.gg.
    [discord, 'wss://gateway-us-east1-b.discord.gg', 'discord.gg'],
    [discord, 'wss://gateway-us-east1-c.discord.gg/?v=10&encoding=json', 'discord.gg'],
    [discord, 'wss://gateway.discord.gg/?v=10', 'discord.gg'],
    [discord, 'wss://gateway.discord.gg/?v=10', undefined],
    [discord, 'wss://GATEWAY.discord.gg./', undefined],
    [slack, 'wss://wss-primary.slack.com/link/?ticket=t', undefined],
    [slack, 'wss://slack.com/link', undefined],
    ['https://api.example.co.uk/connect', 'wss://ws.api.example.co.uk/', undefined],
    ['wss://10.0.0.5:9000/gw', 'wss://10.0.0.5:9001/resume', undefined],
    ['wss://[fd00::5]/gw', 'wss://[fd00::5]/resume', undefined],
  ])('%s accepts %s (service domain %s)', (configured, candidate, domain) => {
    expect(isServiceWebSocketUrl(configured, candidate, domain)).toBe(true);
  });

  it.each([
    // Without the service domain, a sibling isn't the configured host or under it.
    [discord, 'wss://gateway-us-east1-b.discord.gg', undefined],
    [discord, 'ws://gateway-us-east1-b.discord.gg', 'discord.gg'],
    [discord, 'https://gateway.discord.gg', 'discord.gg'],
    [discord, 'wss://evil.example', 'discord.gg'],
    [discord, 'wss://discord.gg.evil.example', 'discord.gg'],
    [discord, 'wss://evildiscord.gg', 'discord.gg'],
    [discord, 'wss://user:pass@gateway.discord.gg', 'discord.gg'],
    [discord, 'wss://127.0.0.1', 'discord.gg'],
    [discord, 'wss://other.gg', 'gg'],
    [discord, 'not a url', 'discord.gg'],
    // A custom gateway not under the service domain keeps the strict rule.
    ['wss://gw.selfhosted.example/', 'wss://gw-2.discord.gg/', 'discord.gg'],
    ['wss://gw.selfhosted.example/', 'wss://other.selfhosted.example/', 'discord.gg'],
    [slack, 'wss://slack.com.evil.example/link', undefined],
    [slack, 'wss://notslack.com/link', undefined],
    // Siblings under a multi-label suffix are refused.
    ['https://api.example.co.uk/connect', 'wss://evil.co.uk/', undefined],
    ['https://api.example.co.uk/connect', 'wss://other.example.co.uk/', undefined],
    // IP literals match exactly.
    ['wss://10.0.0.5/gw', 'wss://10.0.0.6/gw', undefined],
    ['wss://10.0.0.5/gw', 'wss://x.10.0.0.5/gw', undefined],
    ['wss://[fd00::5]/gw', 'wss://[fd00::6]/gw', undefined],
    ['wss://gw.example.com/', 'wss://[::1]/', undefined],
  ])('%s refuses %s (service domain %s)', (configured, candidate, domain) => {
    expect(isServiceWebSocketUrl(configured, candidate, domain)).toBe(false);
  });
});
