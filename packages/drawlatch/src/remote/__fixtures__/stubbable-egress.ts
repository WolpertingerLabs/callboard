/**
 * For tests that stub the global `fetch` (or `WebSocket`) around code that
 * reaches the network through the egress guard, which uses undici's own. Use
 * as a vi.mock factory for the egress-guard module:
 *
 *   vi.mock('../egress-guard.js', async (importOriginal) =>
 *     (await import('./__fixtures__/stubbable-egress.js')).stubbable(await importOriginal()),
 *   );
 *
 * While the global is a vitest mock, guardedFetch / guardedWebSocket call it;
 * otherwise they are the real, guarded ones. These tests are about what is
 * sent, not about addresses: egress-guard.test.ts covers those.
 */

import { vi } from 'vitest';
import type * as EgressGuard from '../egress-guard.js';

export function stubbable(actual: typeof EgressGuard): typeof EgressGuard {
  return {
    ...actual,
    guardedFetch: (url, init, policy) =>
      vi.isMockFunction(globalThis.fetch)
        ? globalThis.fetch(url, init)
        : actual.guardedFetch(url, init, policy),
    guardedWebSocket: (url, policy) =>
      vi.isMockFunction(globalThis.WebSocket) || !isNativeWebSocket()
        ? new globalThis.WebSocket(url)
        : actual.guardedWebSocket(url, policy),
  };
}

const nativeWebSocket = globalThis.WebSocket;
/** Whether the global WebSocket is still Node's own (not stubGlobal'd). */
function isNativeWebSocket(): boolean {
  return globalThis.WebSocket === nativeWebSocket;
}
