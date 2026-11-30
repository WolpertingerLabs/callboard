import type { Server } from "node:http";
import type { Socket } from "node:net";
import { addressBucket, isLoopback } from "./client-ip.js";
import { createLogger } from "./logger.js";

const log = createLogger("connection-limit");

/**
 * Concurrent connections one remote client bucket may hold open. The bucket is
 * `addressBucket`'s, shared with the login throttle: a global IPv6 /64, and
 * otherwise one address (IPv4, and ULA/link-local IPv6, so tailnet and LAN
 * peers each get their own).
 *
 * Measured against what the UI opens: a browser holds at most 6 HTTP/1.1
 * connections to one host however many tabs it has (Chrome and Firefox
 * both), and they are shared by a chat's fetch-based SSE stream and every
 * parallel request. 64 leaves room for ten browsers behind one NAT plus
 * scripts, and is still a hard ceiling on what one client can pin open.
 *
 * Loopback is never counted. A local reverse proxy (`tailscale serve`)
 * connects from loopback on behalf of every remote client, as do the local
 * agents and CLIs; capping it would cap all of them together.
 *
 * There is deliberately no server-wide `maxConnections`: whoever filled a
 * global cap would lock the operator out with everyone else.
 */
export const MAX_CONNECTIONS_PER_CLIENT = 64;

export interface ConnectionLimitOptions {
  max?: number;
  /** Connections that are never counted. Default: loopback. */
  isExempt?: (address: string) => boolean;
}

/** Refuse (destroy) a remote client's connection once it already holds `max`. Returns the live counts, for tests. */
export function limitConnectionsPerClient(server: Server, opts: ConnectionLimitOptions = {}): Map<string, number> {
  const max = opts.max ?? MAX_CONNECTIONS_PER_CLIENT;
  const isExempt = opts.isExempt ?? isLoopback;
  const open = new Map<string, number>();
  const warned = new Set<string>();

  server.on("connection", (socket: Socket) => {
    const address = socket.remoteAddress;
    if (!address || isExempt(address)) return;
    const bucket = addressBucket(address);
    const count = open.get(bucket) ?? 0;
    if (count >= max) {
      if (!warned.has(bucket)) {
        warned.add(bucket);
        log.warn(`Refusing connections from ${bucket}: it already holds ${max} open`);
      }
      socket.destroy();
      return;
    }
    open.set(bucket, count + 1);
    socket.once("close", () => {
      const left = (open.get(bucket) ?? 1) - 1;
      if (left <= 0) {
        open.delete(bucket);
        warned.delete(bucket);
      } else open.set(bucket, left);
    });
  });
  return open;
}
