/**
 * The egress guard's resolver for unit tests: no real DNS. `localhost` is
 * loopback, as /etc/hosts would have it; every other name fails to resolve.
 * Installed for every unit test file by vitest.setup.ts; tests that need a
 * name to resolve install their own and restore this one afterwards.
 */

import type { EgressResolver } from '../egress-guard.js';

export const offlineResolver: EgressResolver = (hostname) =>
  hostname === 'localhost'
    ? Promise.resolve([
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ])
    : Promise.reject(
        Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }),
      );
