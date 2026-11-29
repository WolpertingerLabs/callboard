/**
 * Checks on WebSocket URLs an upstream hands a listener: Slack's
 * apps.connections.open answer, Discord's READY `resume_gateway_url`.
 *
 * Those URLs come from a response body, not from config, and the socket
 * opened to them carries the session. Besides the egress guard (which every
 * listener socket goes through), such a URL must be `wss:` and on the
 * configured endpoint's own service domain.
 */

/**
 * The domain a configured host's service lives under: the host minus its first
 * label when it has three or more (`gateway.discord.gg` → `discord.gg`), else
 * the host itself (`slack.com`).
 */
function serviceDomain(hostname: string): string {
  const labels = hostname.split('.');
  return labels.length >= 3 ? labels.slice(1).join('.') : hostname;
}

/**
 * Whether `candidate` is a `wss:` URL whose host is `configured`'s host, or
 * that host's service domain or a subdomain of it. `configured` may be any
 * scheme (Slack's is the https API URL).
 */
export function isServiceWebSocketUrl(configured: string, candidate: string): boolean {
  if (!URL.canParse(configured) || !URL.canParse(candidate)) return false;
  const base = new URL(configured);
  const target = new URL(candidate);
  if (target.protocol !== 'wss:' || target.username || target.password) return false;
  const host = target.hostname.replace(/\.$/, '');
  const baseHost = base.hostname.replace(/\.$/, '');
  if (host === baseHost) return true;
  const domain = serviceDomain(baseHost);
  return host === domain || host.endsWith(`.${domain}`);
}
