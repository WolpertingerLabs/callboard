/**
 * Checks on WebSocket URLs an upstream hands a listener: Slack's
 * apps.connections.open answer, Discord's READY `resume_gateway_url`.
 *
 * Those URLs come from a response body, not from config, and the socket
 * opened to them carries the session. Besides the egress guard (which every
 * listener socket goes through), such a URL must be `wss:` and on the
 * configured endpoint's own host or under it.
 */

import { parseIp } from '../../shared/egress-policy.js';

/** Lower-cased, without a trailing dot. */
const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, '');

/** Whether `host` is `domain` or a subdomain of it. */
const isAtOrUnder = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/**
 * Whether `candidate` is a `wss:` URL, without credentials, whose host is
 * `configured`'s host or a subdomain of it. `configured` may be any scheme
 * (Slack's is the https API URL).
 *
 * `serviceDomain` widens that to a known parent domain, for a service whose
 * hand-out hosts are siblings of the configured one (Discord's configured
 * `gateway.discord.gg` resumes on `gateway-us-east1-b.discord.gg`). It
 * applies only when the configured host is under it, so a custom connector
 * pointing elsewhere keeps the strict rule. An IP-literal host on either side
 * must match exactly.
 */
export function isServiceWebSocketUrl(
  configured: string,
  candidate: string,
  serviceDomain?: string,
): boolean {
  if (!URL.canParse(configured) || !URL.canParse(candidate)) return false;
  const target = new URL(candidate);
  if (target.protocol !== 'wss:' || target.username || target.password) return false;
  const host = normalizeHost(target.hostname);
  const baseHost = normalizeHost(new URL(configured).hostname);
  if (parseIp(host) || parseIp(baseHost)) return host === baseHost;
  if (isAtOrUnder(host, baseHost)) return true;
  if (serviceDomain === undefined) return false;
  const domain = normalizeHost(serviceDomain);
  // `serviceDomain` is a constant in the listener's code, never config; a
  // single label would still widen to a whole TLD, so refuse one.
  if (!domain.includes('.')) return false;
  return isAtOrUnder(baseHost, domain) && isAtOrUnder(host, domain);
}
