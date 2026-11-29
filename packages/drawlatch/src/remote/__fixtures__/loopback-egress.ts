/**
 * For tests whose upstreams are local servers: let the egress guard connect
 * to loopback for the whole file. Everything else about the guard (own
 * resolution, pinning, every other range) still applies.
 */

import { afterAll, beforeAll } from 'vitest';
import { allowAddressesForTesting } from '../egress-guard.js';

export const LOOPBACK_CIDRS = ['127.0.0.1/32', '::1/128'];

export function allowLoopbackUpstreams(): void {
  beforeAll(() => allowAddressesForTesting(LOOPBACK_CIDRS));
  afterAll(() => allowAddressesForTesting(undefined));
}
