import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Unit tests never use real DNS: the egress guard resolves through an
// offline resolver (src/remote/__fixtures__/offline-resolver.ts).
import { setEgressResolverForTesting } from './src/remote/egress-guard.js';
import { offlineResolver } from './src/remote/__fixtures__/offline-resolver.js';

setEgressResolverForTesting(offlineResolver);

// Nothing a test writes may land in the real ~/.drawlatch (webhook replay
// stores, for one, are files under the config dir): default the config dir
// to a throwaway one. Tests that set MCP_CONFIG_DIR themselves still win.
if (process.env.MCP_CONFIG_DIR === undefined) {
  process.env.MCP_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-test-config-'));
}
