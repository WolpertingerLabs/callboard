/**
 * Egress policy: address classification, the `allowPrivateNetwork` opt-in,
 * and the error a refused connection rejects with. Pure (no network, no
 * undici), so config validation can use it. The dispatcher that enforces it
 * is egress-guard.ts.
 */

import { isIP } from 'node:net';

// ── Address classification ──────────────────────────────────────────────────

/** What kind of address an IP is. Everything but `public` is refused by default. */
export type AddressCategory =
  | 'public'
  | 'loopback'
  | 'private'
  | 'carrier-grade-nat'
  | 'link-local'
  | 'unique-local'
  | 'multicast'
  | 'unspecified'
  | 'broadcast'
  | 'reserved'
  | 'metadata';

/** Categories `allowPrivateNetwork: true` opens. Link-local needs an explicit
 *  CIDR, and a metadata endpoint (METADATA_ADDRESSES) an exact one. */
const PRIVATE_NETWORK_CATEGORIES: ReadonlySet<AddressCategory> = new Set([
  'loopback',
  'private',
  'carrier-grade-nat',
  'unique-local',
]);

/** Categories no opt-in opens: nothing legitimate is served from them. */
export const NEVER_ALLOWED: ReadonlySet<AddressCategory> = new Set([
  'unspecified',
  'multicast',
  'broadcast',
]);

/** A parsed address: IPv4 as 4 bytes, IPv6 as 16. */
interface ParsedIp {
  version: 4 | 6;
  bytes: number[];
}

function parseIPv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function parseIPv6(input: string): number[] | null {
  // A zone (`fe80::1%eth0`) names an interface, not part of the address.
  let text = input;
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  let tail: number[] = [];
  // A trailing dotted quad (`::ffff:1.2.3.4`) is the last 32 bits.
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const groups: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !rest) return null;
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const bytes = groups.flatMap((g) => [g >> 8, g & 0xff]);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** Parse an IPv4 or IPv6 address (brackets allowed). Null if it is neither. */
export function parseIp(input: string): ParsedIp | null {
  const text = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input;
  if (isIP(text) === 4) {
    const bytes = parseIPv4(text);
    return bytes ? { version: 4, bytes } : null;
  }
  // `isIP` accepts a zone only on some Node versions; parse either way.
  const bare = text.split('%')[0];
  if (isIP(bare) === 6) {
    const bytes = parseIPv6(text);
    return bytes ? { version: 6, bytes } : null;
  }
  return null;
}

/** Whether the first `bits` bits of `bytes` equal those of `prefix`. */
function inPrefix(bytes: number[], prefix: number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if ((bytes[byte] & mask) !== (prefix[byte] & mask)) return false;
  }
  return true;
}

const V4_RANGES: [number[], number, AddressCategory][] = [
  [[0, 0, 0, 0], 8, 'unspecified'], // "this network"; 0.0.0.0 reaches localhost
  [[10, 0, 0, 0], 8, 'private'],
  [[100, 64, 0, 0], 10, 'carrier-grade-nat'],
  [[127, 0, 0, 0], 8, 'loopback'],
  [[169, 254, 0, 0], 16, 'link-local'],
  [[172, 16, 0, 0], 12, 'private'],
  [[192, 0, 0, 0], 24, 'reserved'], // IETF protocol assignments
  [[192, 0, 2, 0], 24, 'reserved'], // documentation
  [[192, 88, 99, 0], 24, 'reserved'], // 6to4 relay anycast
  [[192, 168, 0, 0], 16, 'private'],
  [[198, 18, 0, 0], 15, 'reserved'], // benchmarking
  [[198, 51, 100, 0], 24, 'reserved'], // documentation
  [[203, 0, 113, 0], 24, 'reserved'], // documentation
  [[224, 0, 0, 0], 4, 'multicast'],
  [[255, 255, 255, 255], 32, 'broadcast'],
  [[240, 0, 0, 0], 4, 'reserved'],
];

function classifyV4(bytes: number[]): AddressCategory {
  for (const [prefix, bits, category] of V4_RANGES) {
    if (inPrefix(bytes, prefix, bits)) return category;
  }
  return 'public';
}

const v6 = (text: string): number[] => parseIPv6(text)!;

/** Special ranges inside global unicast 2000::/3. */
const V6_GLOBAL_EXCEPTIONS: [number[], number, AddressCategory][] = [
  [v6('2001:db8::'), 32, 'reserved'], // documentation
  [v6('2001::'), 23, 'reserved'], // IETF protocol assignments, incl. Teredo 2001::/32
  [v6('2002::'), 16, 'reserved'], // 6to4: wraps an arbitrary IPv4 address
  [v6('3fff::'), 20, 'reserved'], // documentation (RFC 9637)
];

function classifyV6(bytes: number[]): AddressCategory {
  const zeros = (n: number) => bytes.slice(0, n).every((b) => b === 0);
  if (zeros(16)) return 'unspecified';
  if (zeros(15) && bytes[15] === 1) return 'loopback';
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): what they reach
  // is the embedded IPv4 address.
  if (zeros(10) && bytes[10] === 0xff && bytes[11] === 0xff) return classifyV4(bytes.slice(12));
  if (inPrefix(bytes, v6('64:ff9b::'), 96)) return classifyV4(bytes.slice(12));
  if (inPrefix(bytes, v6('fc00::'), 7)) return 'unique-local';
  if (inPrefix(bytes, v6('fe80::'), 10)) return 'link-local';
  if (inPrefix(bytes, v6('ff00::'), 8)) return 'multicast';
  // Global unicast is 2000::/3; everything else (IPv4-compatible ::/96,
  // discard 100::/64, local-use NAT64 64:ff9b:1::/48, site-local fec0::/10, …)
  // is reserved.
  if (!inPrefix(bytes, v6('2000::'), 3)) return 'reserved';
  for (const [prefix, bits, category] of V6_GLOBAL_EXCEPTIONS) {
    if (inPrefix(bytes, prefix, bits)) return category;
  }
  return 'public';
}

/**
 * Cloud metadata and credential endpoints. Several sit outside link-local, in
 * ranges `allowPrivateNetwork: true` opens (unique-local, carrier-grade NAT)
 * or even in public space, so they are matched by exact address, under every
 * policy: only a CIDR naming the exact address (`/32`, `/128`) opens one.
 * IPv4-mapped and NAT64 forms of the IPv4 ones match too. Names such as
 * `metadata.google.internal` resolve to one of these.
 */
export const METADATA_ADDRESSES: readonly string[] = [
  // Best-effort, from provider docs and cloud-init's datasources
  // (cloudinit/sources/DataSource*.py and helpers/). Providers not listed
  // separately use 169.254.169.254: DigitalOcean, Hetzner (also
  // fe80::a9fe:a9fe), Vultr, Exoscale, UpCloud, IBM Cloud VPC, OVHcloud and
  // Huawei (OpenStack), CloudCIX, NWCS.
  '169.254.169.254', // AWS, GCP, Azure, OCI, OpenStack, Akamai/Linode and most others
  '169.254.169.252', // GKE metadata server (Workload Identity)
  '169.254.170.2', // AWS ECS task metadata and credentials
  '169.254.170.23', // AWS EKS Pod Identity agent
  'fd00:ec2::254', // AWS IMDS over IPv6
  'fd00:ec2::23', // AWS EKS Pod Identity agent over IPv6
  'fd20:ce::254', // GCP metadata server over IPv6
  'fd00:c1::a9fe:a9fe', // Oracle Cloud metadata over IPv6
  '192.0.0.192', // Oracle Cloud (legacy) metadata
  '169.254.42.42', // Scaleway metadata
  'fd00:42::42', // Scaleway metadata over IPv6
  'fd00:a9fe:a9fe::1', // Akamai/Linode metadata over IPv6
  '100.100.100.200', // Alibaba Cloud metadata
  '168.63.129.16', // Azure WireServer
  '169.254.0.23', // Tencent Cloud metadata
  'fe80::a9fe:a9fe', // OpenStack and Hetzner metadata over IPv6 link-local
];

const METADATA_BYTES: number[][] = METADATA_ADDRESSES.map((a) => parseIp(a)?.bytes ?? []);

/** The IPv4 address an IPv4-mapped (::ffff:a.b.c.d) or NAT64 (64:ff9b::/96) address embeds. */
function embeddedV4(ip: ParsedIp): number[] | null {
  if (ip.version !== 6) return null;
  const b = ip.bytes;
  const mapped = b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
  return mapped || inPrefix(b, v6('64:ff9b::'), 96) ? b.slice(12) : null;
}

const sameBytes = (a: number[], b: number[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The address itself and, for an embedding IPv6 form, the IPv4 address inside. */
function addressForms(ip: ParsedIp): number[][] {
  const v4 = embeddedV4(ip);
  return v4 ? [ip.bytes, v4] : [ip.bytes];
}

function isMetadata(ip: ParsedIp): boolean {
  return addressForms(ip).some((form) => METADATA_BYTES.some((m) => sameBytes(m, form)));
}

/** Classify an IPv4 or IPv6 address. A string that is neither is `reserved`. */
export function classifyAddress(address: string): AddressCategory {
  const ip = parseIp(address);
  if (!ip) return 'reserved';
  if (isMetadata(ip)) return 'metadata';
  return ip.version === 4 ? classifyV4(ip.bytes) : classifyV6(ip.bytes);
}

// ── Policy ──────────────────────────────────────────────────────────────────

/**
 * A connector's opt-in to internal addresses, from `allowPrivateNetwork`:
 *
 *   - `true`: loopback, RFC 1918 private, carrier-grade NAT (100.64/10) and
 *     IPv6 unique-local (fc00::/7). Not link-local.
 *   - a list of CIDRs (`"192.168.1.0/24"`, `"127.0.0.1/32"`, `"fd00::/8"`):
 *     those ranges only, whatever their category. This is the only way to
 *     reach link-local addresses.
 *
 * Cloud metadata endpoints (METADATA_ADDRESSES) are refused under `true` and
 * under any CIDR that merely contains them: only a `/32` or `/128` naming the
 * exact address opens one. That holds for the public-space ones (Azure's
 * WireServer) under the default policy too.
 *
 * Unspecified, multicast and broadcast addresses are never allowed. An IPv4
 * CIDR also matches the IPv4-mapped IPv6 form of its addresses.
 */
export type AllowPrivateNetwork = true | string[];

export interface EgressPolicy {
  allowPrivateNetwork?: AllowPrivateNetwork;
}

/** The policy for connections no connector opted in: public addresses only. */
export const PUBLIC_ONLY: EgressPolicy = Object.freeze({});

interface Cidr {
  version: 4 | 6;
  bytes: number[];
  bits: number;
}

function parseCidr(text: string): Cidr | null {
  const slash = text.indexOf('/');
  if (slash === -1) return null;
  const ip = parseIp(text.slice(0, slash));
  const bitsText = text.slice(slash + 1);
  if (!ip || text.includes('%') || !/^\d{1,3}$/.test(bitsText)) return null;
  const bits = Number(bitsText);
  if (bits > (ip.version === 4 ? 32 : 128)) return null;
  return { version: ip.version, bytes: ip.bytes, bits };
}

/**
 * Throws unless `value` is a valid `allowPrivateNetwork`: `true` or a
 * non-empty list of CIDRs. `false` and absence both mean "public only", so
 * `false` is accepted too.
 */
export function validateAllowPrivateNetwork(value: unknown): void {
  if (value === undefined || value === true || value === false) return;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('allowPrivateNetwork must be true or a non-empty list of CIDRs');
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || !parseCidr(entry)) {
      throw new Error(
        `allowPrivateNetwork: ${JSON.stringify(entry)} is not a CIDR (e.g. "192.168.1.0/24")`,
      );
    }
  }
}

/** The policy a route's `allowPrivateNetwork` value gives (invalid → public only). */
export function egressPolicyFor(allowPrivateNetwork: unknown): EgressPolicy {
  try {
    validateAllowPrivateNetwork(allowPrivateNetwork);
  } catch {
    return PUBLIC_ONLY;
  }
  if (allowPrivateNetwork === true) return { allowPrivateNetwork: true };
  if (Array.isArray(allowPrivateNetwork)) {
    return { allowPrivateNetwork: [...(allowPrivateNetwork as string[])] };
  }
  return PUBLIC_ONLY;
}

/** Compiled policy: whether an address may be connected to, and if not, why. */
export type AddressCheck = (
  address: string,
) => { allowed: true } | { allowed: false; category: AddressCategory };

export function compilePolicy(policy: EgressPolicy): AddressCheck {
  const allow = policy.allowPrivateNetwork;
  const cidrs = Array.isArray(allow)
    ? allow.map(parseCidr).filter((c): c is Cidr => c !== null)
    : [];
  return (address) => {
    const ip = parseIp(address);
    if (!ip) return { allowed: false, category: 'reserved' };
    // Metadata endpoints: whatever range they sit in, only an exact CIDR opens one.
    if (isMetadata(ip)) {
      const named = cidrs.some(
        (c) =>
          c.bits === (c.version === 4 ? 32 : 128) &&
          addressForms(ip).some((form) => sameBytes(form, c.bytes)),
      );
      return named ? { allowed: true } : { allowed: false, category: 'metadata' };
    }
    const category = ip.version === 4 ? classifyV4(ip.bytes) : classifyV6(ip.bytes);
    if (category === 'public') return { allowed: true };
    if (NEVER_ALLOWED.has(category)) return { allowed: false, category };
    if (allow === true && PRIVATE_NETWORK_CATEGORIES.has(category)) return { allowed: true };
    // An IPv4 CIDR covers the IPv4-mapped form too.
    const mapped =
      ip.version === 6 &&
      ip.bytes.slice(0, 10).every((b) => b === 0) &&
      ip.bytes[10] === 0xff &&
      ip.bytes[11] === 0xff
        ? ip.bytes.slice(12)
        : null;
    for (const cidr of cidrs) {
      if (cidr.version === ip.version && inPrefix(ip.bytes, cidr.bytes, cidr.bits)) {
        return { allowed: true };
      }
      if (cidr.version === 4 && mapped && inPrefix(mapped, cidr.bytes, cidr.bits)) {
        return { allowed: true };
      }
    }
    return { allowed: false, category };
  };
}

// ── Errors ──────────────────────────────────────────────────────────────────

/**
 * A connection the egress policy refused. The message names the address
 * category only: never the address or the host, which can be
 * request-derived.
 */
export class EgressBlockedError extends Error {
  readonly code = 'DRAWLATCH_EGRESS_BLOCKED';
  constructor(readonly category: AddressCategory) {
    super(
      `Outbound connection refused: the upstream host resolves to a ${
        category === 'metadata' ? 'cloud metadata' : category
      } address, ` +
        'which drawlatch does not connect to' +
        (NEVER_ALLOWED.has(category)
          ? '.'
          : ' unless the connector allows it. An operator can allow it for a custom ' +
            'connector with "allowPrivateNetwork" in remote.config.json' +
            (category === 'metadata' ? ', listing that exact address as a CIDR' : '') +
            ' (README → Private network access).'),
    );
    this.name = 'EgressBlockedError';
  }
}

/** The EgressBlockedError in an error's cause chain, if any. */
export function findEgressBlocked(err: unknown): EgressBlockedError | undefined {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e instanceof EgressBlockedError) return e;
    if (e instanceof AggregateError) {
      const inner = e.errors.find((x): x is EgressBlockedError => x instanceof EgressBlockedError);
      if (inner) return inner;
    }
  }
  return undefined;
}
