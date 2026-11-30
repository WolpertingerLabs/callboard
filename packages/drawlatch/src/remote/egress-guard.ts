/**
 * Network egress guard: which IP addresses drawlatch may connect to.
 *
 * A route's allowlist (url-policy.ts) checks URL *strings*. It says nothing
 * about where a hostname resolves, and DNS is outside drawlatch's control: an
 * allowed hostname can resolve, or later re-resolve, to loopback, a private
 * LAN, the cloud metadata service, or another internal address. Every
 * outbound connection to an upstream therefore goes through a dispatcher
 * built here, which:
 *
 *   - classifies an IP-literal host directly (Node never calls `lookup` for
 *     one);
 *   - resolves a hostname itself, classifies **every** A and AAAA result, and
 *     refuses the connection if any of them is not allowed. A name that mixes
 *     public and internal records is refused outright rather than filtered:
 *     choosing among them would leave which one is dialled to timing;
 *   - hands the socket exactly the addresses it checked, through the socket's
 *     own `lookup`, so nothing resolves the name again between the check and
 *     the connect. TLS still verifies the certificate against the hostname
 *     (SNI and `Host` are untouched: only the address lookup is replaced);
 *   - checks the connected socket's remote address once more.
 *
 * A pooled connection was checked when it was opened. A redirect to another
 * host opens a new connection, which is checked again.
 *
 * By default only public unicast addresses are allowed. A custom connector in
 * remote.config.json can widen that with `allowPrivateNetwork` (see
 * EgressPolicy). That field is operator-only: built-in templates may not set
 * it, no tool or admin API writes connectors, and an agent may not enable such
 * a connector for itself (set_connection_enabled).
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import {
  Agent,
  buildConnector,
  fetch as undiciFetch,
  FormData as UndiciFormData,
  WebSocket as UndiciWebSocket,
} from 'undici';
import type { Route } from '../shared/config.js';
import {
  compilePolicy,
  EgressBlockedError,
  egressPolicyFor,
  findEgressBlocked,
  NEVER_ALLOWED,
  parseIp,
  PUBLIC_ONLY,
  type AddressCheck,
  type EgressPolicy,
} from '../shared/egress-policy.js';

export {
  classifyAddress,
  egressPolicyFor,
  EgressBlockedError,
  findEgressBlocked,
  parseIp,
  PUBLIC_ONLY,
  validateAllowPrivateNetwork,
  type AddressCategory,
  type AllowPrivateNetwork,
  type EgressPolicy,
} from '../shared/egress-policy.js';

// ── Resolution ──────────────────────────────────────────────────────────────

/** Resolves a hostname to every address it has. */
export type EgressResolver = (hostname: string) => Promise<LookupAddress[]>;

const systemResolver: EgressResolver = (hostname) =>
  dnsLookup(hostname, { all: true, order: 'verbatim' });

let resolver: EgressResolver = systemResolver;

/**
 * Replace the resolver, for tests. `undefined` restores the system one.
 * Also closes every cached dispatcher, so no pooled connection outlives it.
 */
export function setEgressResolverForTesting(next: EgressResolver | undefined): void {
  resolver = next ?? systemResolver;
  resetEgressDispatchers();
}

/**
 * Extra ranges every policy allows, for tests that run upstreams on loopback.
 * In-process only: nothing in config, the environment, or any tool sets it.
 */
let testAllowance: AddressCheck | null = null;

/**
 * Allow `cidrs` under every policy, for tests whose upstreams are local
 * servers. `undefined` removes the allowance. Also closes every cached
 * dispatcher. The rest of the guard still runs: resolution, pinning, and
 * the never-allowed categories.
 */
export function allowAddressesForTesting(cidrs: string[] | undefined): void {
  testAllowance = cidrs ? compilePolicy({ allowPrivateNetwork: cidrs }) : null;
  resetEgressDispatchers();
}

/** `policy`'s address check, plus any test allowance (read at call time). */
function checkFor(policy: EgressPolicy): AddressCheck {
  const check = compilePolicy(policy);
  return (address) => {
    const verdict = check(address);
    if (verdict.allowed || !testAllowance) return verdict;
    return testAllowance(address).allowed ? { allowed: true } : verdict;
  };
}

/**
 * Resolve `hostname` and check every address against `policy`. Returns the
 * addresses when all are allowed; throws EgressBlockedError otherwise. An IP
 * literal is checked as-is.
 */
export async function resolveEgress(
  hostname: string,
  policy: EgressPolicy = PUBLIC_ONLY,
): Promise<LookupAddress[]> {
  return checkedResolve(stripBrackets(hostname), checkFor(policy));
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

async function checkedResolve(host: string, check: AddressCheck): Promise<LookupAddress[]> {
  const literal = parseIp(host);
  const addresses: LookupAddress[] = literal
    ? [{ address: host, family: literal.version }]
    : await resolver(host);
  if (addresses.length === 0) {
    throw Object.assign(new Error('DNS lookup returned no addresses'), { code: 'ENOTFOUND' });
  }
  for (const { address } of addresses) {
    const verdict = check(address);
    if (!verdict.allowed) throw new EgressBlockedError(verdict.category);
  }
  return addresses;
}

// ── Dispatchers ─────────────────────────────────────────────────────────────

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function guardedConnector(check: AddressCheck): buildConnector.connector {
  // The socket's own lookup: resolve, check every address, and hand back
  // exactly those, so the socket can't dial anything unchecked.
  const lookup = (hostname: string, options: { all?: boolean }, callback: LookupCallback) => {
    checkedResolve(hostname, check).then(
      (addresses) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
      (err: unknown) => callback(err as NodeJS.ErrnoException, ''),
    );
  };
  // HTTP/1.1 only, as Node's built-in fetch speaks: the guard changes where a
  // connection may go, not how it talks.
  const base = buildConnector({ lookup, allowH2: false });
  return (opts, callback) => {
    const host = stripBrackets(opts.hostname);
    if (parseIp(host)) {
      const verdict = check(host);
      if (!verdict.allowed) {
        callback(new EgressBlockedError(verdict.category), null);
        return;
      }
    }
    base(opts, (err, socket) => {
      if (err) {
        callback(err, null);
        return;
      }
      // Belt and braces: whatever was dialled must pass too.
      const remote = socket.remoteAddress;
      if (remote !== undefined) {
        const verdict = check(remote);
        if (!verdict.allowed) {
          socket.destroy();
          callback(new EgressBlockedError(verdict.category), null);
          return;
        }
      }
      callback(null, socket);
    });
  };
}

const dispatchers = new Map<string, Agent>();

function policyKey(policy: EgressPolicy): string {
  const allow = policy.allowPrivateNetwork;
  if (allow === true) return 'private';
  if (Array.isArray(allow)) return `cidr:${[...allow].sort().join(',')}`;
  return 'public';
}

/** The (cached) undici dispatcher enforcing `policy`. */
export function egressDispatcher(policy: EgressPolicy = PUBLIC_ONLY): Agent {
  const key = policyKey(policy);
  let agent = dispatchers.get(key);
  if (!agent) {
    agent = new Agent({ connect: guardedConnector(checkFor(policy)), allowH2: false });
    dispatchers.set(key, agent);
  }
  return agent;
}

/** Close and forget every cached dispatcher. */
export function resetEgressDispatchers(): void {
  for (const agent of dispatchers.values()) void agent.close().catch(() => undefined);
  dispatchers.clear();
}

// ── fetch / WebSocket ───────────────────────────────────────────────────────

/** undici's fetch serializes only its own FormData; copy a global one into it. */
function toUndiciBody(body: RequestInit['body']): unknown {
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const out = new UndiciFormData();
    for (const [name, value] of body.entries()) {
      if (typeof value === 'string') out.append(name, value);
      else out.append(name, value, value.name);
    }
    return out;
  }
  return body;
}

/**
 * fetch() through the egress guard. Same contract as the global fetch; the
 * response is undici's own Response, which has the same interface.
 */
export async function guardedFetch(
  url: string,
  init: RequestInit = {},
  policy: EgressPolicy = PUBLIC_ONLY,
): Promise<Response> {
  const response = await undiciFetch(url, {
    ...(init as Record<string, unknown>),
    body: toUndiciBody(init.body),
    dispatcher: egressDispatcher(policy),
  } as Parameters<typeof undiciFetch>[1]);
  return response as unknown as Response;
}

/** Largest message a listener WebSocket (Slack, Discord) accepts, after
 *  permessage-deflate. undici's own default is 128 MiB. */
export const WEBSOCKET_MESSAGE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * A WebSocket through the egress guard. `wss:` only: a listener's socket
 * carries a session token, and its URL can come from an upstream response.
 */
export function guardedWebSocket(
  url: string,
  policy: EgressPolicy = PUBLIC_ONLY,
  /** Largest message accepted, in bytes after permessage-deflate. A bigger
   *  one fails the socket with close code 1009, before it is buffered whole. */
  maxMessageBytes: number = WEBSOCKET_MESSAGE_MAX_BYTES,
): WebSocket {
  if (!URL.canParse(url) || new URL(url).protocol !== 'wss:') {
    throw new Error('WebSocket URL must be a wss: URL');
  }
  // A dispatcher of its own, so a refusal can be reported: undici's WebSocket
  // fires a bare `error` event and drops the connect error. A listener holds
  // one socket at a time, so this costs one connection pool per socket.
  const notes: SocketNotes = {};
  const agent = webSocketAgent(policy, maxMessageBytes, notes);
  const ws = new UndiciWebSocket(url, { dispatcher: agent }) as unknown as WebSocket;
  ws.addEventListener('close', () => void agent.close().catch(() => undefined));
  socketNotes.set(ws, notes);
  return ws;
}

/** What the dispatcher saw that undici's events don't report. */
export interface SocketNotes {
  /** The egress guard refused the connection. */
  error?: EgressBlockedError;
  /** The socket was failed for a message over this many bytes. */
  tooLarge?: number;
}

const socketNotes = new WeakMap<WebSocket, SocketNotes>();

/** RFC 6455 close code 1009, Message Too Big. */
const CLOSE_MESSAGE_TOO_BIG = 1009;

/**
 * Whether `chunk` is a client close frame with code 1009. Client frames are
 * masked: FIN+close opcode, a masked payload of at least 2 bytes, then the
 * 4-byte mask and the masked code.
 */
function isTooBigCloseFrame(chunk: unknown): boolean {
  if (!(chunk instanceof Uint8Array) || chunk.length < 8) return false;
  if (chunk[0] !== 0x88 || (chunk[1] & 0x80) === 0 || (chunk[1] & 0x7f) < 2) return false;
  const code = ((chunk[6] ^ chunk[2]) << 8) | (chunk[7] ^ chunk[3]);
  return code === CLOSE_MESSAGE_TOO_BIG;
}

/**
 * The dispatcher guardedWebSocket gives each socket: the egress guard, and a
 * message size limit. Exported for tests, which run plain `ws:` servers.
 *
 * undici reports an oversize message only as close code 1006, so the socket's
 * writes are watched for the 1009 close frame undici sends when it fails the
 * connection for one; `notes.tooLarge` records it.
 */
export function webSocketAgent(
  policy: EgressPolicy,
  maxMessageBytes: number,
  notes: SocketNotes = {},
): Agent {
  const base = guardedConnector(checkFor(policy));
  return new Agent({
    allowH2: false,
    // undici's default is 128 MiB. Checked as each frame header arrives and
    // again while inflating, so an oversize or deflate-bomb message is
    // refused without being held in memory.
    webSocket: { maxPayloadSize: maxMessageBytes },
    connect: (opts, callback) =>
      base(opts, (...args) => {
        const [err, socket] = args;
        const blocked = err ? findEgressBlocked(err) : undefined;
        if (blocked) notes.error = blocked;
        if (socket) {
          const write = socket.write.bind(socket) as (...a: unknown[]) => boolean;
          socket.write = (...a: unknown[]) => {
            if (isTooBigCloseFrame(a[0])) notes.tooLarge = maxMessageBytes;
            return write(...a);
          };
        }
        callback(...args);
      }),
  });
}

/**
 * Why the egress guard refused a socket from guardedWebSocket, if it did.
 * Read it in the socket's `error` or `close` handler.
 */
export function egressRefusal(ws: WebSocket): EgressBlockedError | undefined {
  return socketNotes.get(ws)?.error;
}

/**
 * The message limit, if a socket from guardedWebSocket was failed for a
 * message over it. Read it in the socket's `error` or `close` handler.
 */
export function messageTooLarge(ws: WebSocket): number | undefined {
  return socketNotes.get(ws)?.tooLarge;
}

// ── Startup check ───────────────────────────────────────────────────────────

/** The literal hosts a connector names (patterns with wildcards or ${…} are skipped). */
function connectorHosts(connector: Route): string[] {
  const urls = [
    ...connector.allowedEndpoints,
    ...(connector.oauth2?.tokenUrl ? [connector.oauth2.tokenUrl] : []),
    ...(connector.ingestor?.websocket?.gatewayUrl ? [connector.ingestor.websocket.gatewayUrl] : []),
    ...(connector.ingestor?.poll?.url ? [connector.ingestor.poll.url] : []),
  ];
  const hosts = new Set<string>();
  for (const url of urls) {
    const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
    if (!m || /[*${}]/.test(m[1])) continue;
    if (!URL.canParse(`https://${m[1]}`)) continue;
    hosts.add(new URL(`https://${m[1]}`).hostname);
  }
  return [...hosts];
}

/** Longest a startup lookup may take before its host is skipped. */
const STARTUP_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Warnings for custom connectors whose hosts the egress policy would refuse:
 * an IP literal or a hostname that resolves to an address outside what the
 * connector allows. One warning per connector, naming the connector, the
 * address category and the opt-in field, never the host or address. A host
 * that doesn't resolve (offline, typo) is skipped: the request will fail on
 * its own terms.
 */
export async function connectorEgressWarnings(connectors: Route[]): Promise<string[]> {
  const warnings: string[] = [];
  for (const connector of connectors) {
    const policy = egressPolicyFor(connector.allowPrivateNetwork);
    let blocked: EgressBlockedError | undefined;
    for (const host of connectorHosts(connector)) {
      try {
        await Promise.race([
          resolveEgress(host, policy),
          new Promise((resolve) => setTimeout(resolve, STARTUP_LOOKUP_TIMEOUT_MS).unref()),
        ]);
      } catch (err) {
        blocked = findEgressBlocked(err);
        if (blocked) break;
      }
    }
    if (!blocked) continue;
    const label = `Connector "${connector.alias ?? connector.name ?? '(unnamed)'}"`;
    warnings.push(
      NEVER_ALLOWED.has(blocked.category)
        ? `${label} names a host that resolves to a ${blocked.category} address; drawlatch never connects to those, so its requests will fail.`
        : `${label} names a host that resolves to a ${blocked.category} address, which drawlatch refuses by default, so its requests will fail. If that is intended, set "allowPrivateNetwork" on the connector in remote.config.json (true, or a list of CIDRs; README → Private network access).`,
    );
  }
  return warnings;
}
