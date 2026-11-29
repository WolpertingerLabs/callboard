// Unit tests never use real DNS: the egress guard resolves through an
// offline resolver (src/remote/__fixtures__/offline-resolver.ts).
import { setEgressResolverForTesting } from './src/remote/egress-guard.js';
import { offlineResolver } from './src/remote/__fixtures__/offline-resolver.js';

setEgressResolverForTesting(offlineResolver);
