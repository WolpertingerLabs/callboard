/**
 * Canary for DAEMON_SIGNERS (shared/config.ts): a route is daemon-signed,
 * and so operator-only for enabling from the agent, exactly when it has
 * signer-only credentials or is a composed base. A signer type added to the
 * credential machinery without its table entry fails here.
 */
import { describe, it, expect } from 'vitest';

import { isDaemonSignedRoute, signerOnlySecretNames } from './config.js';
import { listConnectionTemplates, loadConnection } from './connections.js';

describe('isDaemonSignedRoute', () => {
  const templates = listConnectionTemplates().map((t) => t.alias);

  it.each(templates)('agrees with signerOnlySecretNames for built-in %s', (alias) => {
    const route = loadConnection(alias);
    expect(isDaemonSignedRoute(route)).toBe(
      signerOnlySecretNames(route).size > 0 || route.composed !== undefined,
    );
  });

  it('counts aws and google, not github', () => {
    expect(isDaemonSignedRoute(loadConnection('aws'))).toBe(true);
    expect(isDaemonSignedRoute(loadConnection('google'))).toBe(true);
    expect(isDaemonSignedRoute(loadConnection('github'))).toBe(false);
  });

  it('counts custom OAuth2 and SigV4 routes', () => {
    expect(isDaemonSignedRoute({ awsSigV4: {} })).toBe(true);
    expect(
      isDaemonSignedRoute({ oauth2: { secretRefs: { clientId: 'ID', clientSecret: 'SEC' } } }),
    ).toBe(true);
    expect(isDaemonSignedRoute({})).toBe(false);
  });
});
