import { describe, expect, it } from 'vitest';
import {
  classifyAddress,
  compilePolicy,
  EgressBlockedError,
  egressPolicyFor,
  findEgressBlocked,
  METADATA_ADDRESSES,
  parseIp,
  validateAllowPrivateNetwork,
  type AddressCategory,
} from './egress-policy.js';

describe('classifyAddress', () => {
  const cases: [string, AddressCategory][] = [
    // IPv4
    ['8.8.8.8', 'public'],
    ['1.1.1.1', 'public'],
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['100.64.0.1', 'carrier-grade-nat'],
    ['100.127.255.255', 'carrier-grade-nat'],
    ['100.128.0.1', 'public'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['169.254.169.254', 'metadata'],
    ['169.254.169.253', 'link-local'],
    ['169.254.0.1', 'link-local'],
    ['172.15.255.255', 'public'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['172.32.0.1', 'public'],
    ['192.0.0.8', 'reserved'],
    ['192.0.2.1', 'reserved'],
    ['192.88.99.1', 'reserved'],
    ['192.168.1.1', 'private'],
    ['198.18.0.1', 'reserved'],
    ['198.19.255.255', 'reserved'],
    ['198.51.100.7', 'reserved'],
    ['203.0.113.9', 'reserved'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.250', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    // IPv6
    ['2606:4700:4700::1111', 'public'],
    ['2001:4860:4860::8888', 'public'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['0:0:0:0:0:0:0:1', 'loopback'],
    ['fc00::1', 'unique-local'],
    ['fd12:3456:789a::1', 'unique-local'],
    ['fe80::1', 'link-local'],
    ['fe80::1%eth0', 'link-local'],
    ['febf::1', 'link-local'],
    ['fec0::1', 'reserved'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'reserved'],
    ['2001::1', 'reserved'], // Teredo
    ['2002:7f00:1::', 'reserved'], // 6to4 wrapping 127.0.0.1
    ['3fff::1', 'reserved'],
    ['100::1', 'reserved'], // discard
    ['64:ff9b:1::1', 'reserved'], // local-use NAT64
    ['::7f00:1', 'reserved'], // IPv4-compatible
    // Embedded IPv4: classified as the IPv4 address it reaches.
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:169.254.169.254', 'metadata'],
    ['::ffff:a9fe:a9fe', 'metadata'],
    ['::ffff:169.254.1.1', 'link-local'],
    ['::ffff:10.1.2.3', 'private'],
    ['::ffff:8.8.8.8', 'public'],
    ['64:ff9b::7f00:1', 'loopback'],
    ['64:ff9b::808:808', 'public'],
    // Brackets, as in a URL host.
    ['[::1]', 'loopback'],
    ['[::ffff:7f00:1]', 'loopback'],
    // Not an address at all.
    ['example.com', 'reserved'],
    ['', 'reserved'],
  ];
  it.each(cases)('%s is %s', (address, category) => {
    expect(classifyAddress(address)).toBe(category);
  });

  it('parses IPv6 forms to the same bytes', () => {
    expect(parseIp('::ffff:127.0.0.1')?.bytes).toEqual(parseIp('::ffff:7f00:1')?.bytes);
    expect(parseIp('0:0:0:0:0:0:0:1')?.bytes).toEqual(parseIp('::1')?.bytes);
    expect(parseIp('1:2:3:4:5:6:7:8:9')).toBeNull();
    expect(parseIp('1::2::3')).toBeNull();
    expect(parseIp('256.0.0.1')).toBeNull();
  });
});

describe('validateAllowPrivateNetwork', () => {
  it('accepts true, false, absence and CIDR lists', () => {
    for (const ok of [
      undefined,
      true,
      false,
      ['10.0.0.0/8'],
      ['127.0.0.1/32', 'fd00::/8', '::1/128'],
    ]) {
      expect(() => validateAllowPrivateNetwork(ok)).not.toThrow();
    }
  });

  it('refuses anything else', () => {
    for (const bad of [
      [],
      'true',
      1,
      null,
      {},
      ['10.0.0.1'],
      ['10.0.0.0/33'],
      ['::/129'],
      ['example.com/8'],
      ['10.0.0.0/8', 5],
      ['fe80::%eth0/64'],
    ]) {
      expect(() => validateAllowPrivateNetwork(bad), JSON.stringify(bad)).toThrow(
        /allowPrivateNetwork/,
      );
    }
  });

  it('an invalid value gives the public-only policy', () => {
    expect(egressPolicyFor(['nope'])).toEqual({});
    expect(egressPolicyFor('yes')).toEqual({});
    expect(egressPolicyFor(false)).toEqual({});
    expect(egressPolicyFor(true)).toEqual({ allowPrivateNetwork: true });
  });
});

describe('compilePolicy', () => {
  const allowed = (policy: Parameters<typeof compilePolicy>[0], address: string) =>
    compilePolicy(policy)(address).allowed;

  it('public only by default', () => {
    expect(allowed({}, '8.8.8.8')).toBe(true);
    expect(allowed({}, '2606:4700:4700::1111')).toBe(true);
    for (const a of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'fd00::1', '100.64.0.1']) {
      expect(allowed({}, a), a).toBe(false);
    }
  });

  it('true opens loopback, private, CGNAT and ULA, but not link-local', () => {
    const p = { allowPrivateNetwork: true as const };
    for (const a of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1']) {
      expect(allowed(p, a), a).toBe(true);
    }
    for (const a of ['169.254.169.254', 'fe80::1', '::ffff:169.254.169.254', '192.0.2.1']) {
      expect(allowed(p, a), a).toBe(false);
    }
  });

  it('a CIDR list opens exactly those ranges, IPv4-mapped forms included', () => {
    const p = { allowPrivateNetwork: ['192.168.1.0/24', '169.254.169.254/32'] };
    expect(allowed(p, '192.168.1.20')).toBe(true);
    expect(allowed(p, '::ffff:192.168.1.20')).toBe(true);
    expect(allowed(p, '169.254.169.254')).toBe(true);
    expect(allowed(p, '192.168.2.1')).toBe(false);
    expect(allowed(p, '127.0.0.1')).toBe(false);
    expect(allowed(p, '8.8.8.8')).toBe(true);
  });

  it('unspecified, multicast and broadcast are never allowed', () => {
    const p = { allowPrivateNetwork: ['0.0.0.0/0', '::/0'] };
    expect(allowed(p, '10.0.0.1')).toBe(true);
    for (const a of ['0.0.0.0', '::', '224.0.0.1', 'ff02::1', '255.255.255.255']) {
      expect(allowed(p, a), a).toBe(false);
      expect(allowed({ allowPrivateNetwork: true }, a), a).toBe(false);
    }
  });
});

describe('cloud metadata endpoints', () => {
  it('every listed address parses and classifies as metadata', () => {
    expect(METADATA_ADDRESSES).toHaveLength(16);
    for (const address of METADATA_ADDRESSES) {
      expect(parseIp(address), address).not.toBeNull();
      expect(classifyAddress(address), address).toBe('metadata');
    }
  });

  const allowed = (policy: Parameters<typeof compilePolicy>[0], address: string) =>
    compilePolicy(policy)(address);
  const metadata = [
    '169.254.169.254',
    '169.254.170.2',
    '169.254.170.23',
    'fd00:ec2::254',
    'fd00:ec2::23',
    'fd20:ce::254',
    '100.100.100.200',
    '168.63.129.16',
    '169.254.0.23',
    '192.0.0.192',
    'fe80::a9fe:a9fe',
    '169.254.169.252',
    'fd00:c1::a9fe:a9fe',
    '169.254.42.42',
    'fd00:42::42',
    'fd00:a9fe:a9fe::1',
    // Other spellings of the IPv4 ones.
    '::ffff:169.254.42.42',
    '64:ff9b::a9fe:a9fc',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '::ffff:100.100.100.200',
    '[fd00:ec2:0:0:0:0:0:254]',
  ];

  it.each(metadata)('%s is refused under every broad policy', (address) => {
    expect(classifyAddress(address)).toBe('metadata');
    for (const policy of [
      {},
      { allowPrivateNetwork: true as const },
      { allowPrivateNetwork: ['0.0.0.0/0', '::/0'] },
      { allowPrivateNetwork: ['169.254.0.0/16', '100.64.0.0/10', 'fd00::/8', 'fe80::/10'] },
      { allowPrivateNetwork: ['168.63.129.0/24', 'fd00:ec2::/32', 'fd20:ce::/32', '192.0.0.0/24'] },
      { allowPrivateNetwork: ['fd00:42::/32', 'fd00:c1::/32', 'fd00:a9fe::/32', 'fd00::/7'] },
    ]) {
      expect(allowed(policy, address), JSON.stringify(policy)).toEqual({
        allowed: false,
        category: 'metadata',
      });
    }
  });

  it('only an exact CIDR opens one, and covers its other spellings', () => {
    const p = { allowPrivateNetwork: ['169.254.169.254/32', 'fd00:ec2::254/128'] };
    expect(allowed(p, '169.254.169.254').allowed).toBe(true);
    expect(allowed(p, '::ffff:169.254.169.254').allowed).toBe(true);
    expect(allowed(p, 'fd00:ec2::254').allowed).toBe(true);
    // Its neighbours are still governed by their own category.
    expect(allowed(p, '169.254.170.2').allowed).toBe(false);
    expect(allowed(p, 'fd00:ec2::23').allowed).toBe(false);
  });

  it('true still opens the rest of CGNAT and ULA', () => {
    const p = { allowPrivateNetwork: true as const };
    expect(allowed(p, '100.100.100.201').allowed).toBe(true);
    expect(allowed(p, 'fd00:ec2::255').allowed).toBe(true);
    expect(allowed(p, 'fd00:42::43').allowed).toBe(true);
    expect(allowed(p, 'fd00:a9fe:a9fe::2').allowed).toBe(true);
    // Azure's WireServer is public space, but refused by default.
    expect(allowed({}, '168.63.129.17').allowed).toBe(true);
  });

  it('the refusal points at an exact CIDR', () => {
    expect(new EgressBlockedError('metadata').message).toMatch(
      /cloud metadata address.*exact address as a CIDR/,
    );
  });
});

describe('EgressBlockedError', () => {
  it('names the category and the opt-in, never an address', () => {
    const err = new EgressBlockedError('link-local');
    expect(err.message).toContain('link-local');
    expect(err.message).toContain('allowPrivateNetwork');
    expect(err.message).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(new EgressBlockedError('unspecified').message).not.toContain('allowPrivateNetwork');
  });

  it('is found down a cause chain and inside an AggregateError', () => {
    const blocked = new EgressBlockedError('loopback');
    const wrapped = new TypeError('fetch failed', { cause: new AggregateError([blocked]) });
    expect(findEgressBlocked(wrapped)).toBe(blocked);
    expect(findEgressBlocked(new Error('x'))).toBeUndefined();
  });
});
