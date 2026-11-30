import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { limitConnectionsPerClient, MAX_CONNECTIONS_PER_CLIENT } from "./connection-limit.js";

let server: http.Server | undefined;
const sockets: net.Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  }
});

async function start(opts: Parameters<typeof limitConnectionsPerClient>[1]) {
  server = http.createServer((_req, res) => res.end("ok"));
  const open = limitConnectionsPerClient(server, opts);
  server.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server!.once("listening", r));
  return { open, port: (server.address() as AddressInfo).port };
}

/** Open a connection and report whether the server kept it (it answers a request) or dropped it. */
function connect(port: number): Promise<"kept" | "dropped"> {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    sockets.push(s);
    s.on("error", () => resolve("dropped"));
    s.on("close", () => resolve("dropped"));
    s.on("data", () => resolve("kept"));
    s.on("connect", () => s.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
  });
}

describe("limitConnectionsPerClient", () => {
  it("defaults to a cap well above what a browser opens (6 per host)", () => {
    expect(MAX_CONNECTIONS_PER_CLIENT).toBeGreaterThanOrEqual(6 * 8);
  });

  it("refuses a client's connections past the cap, and admits it again once one closes", async () => {
    const { open, port } = await start({ max: 3, isExempt: () => false });
    const first = await Promise.all([connect(port), connect(port), connect(port)]);
    expect(first).toEqual(["kept", "kept", "kept"]);
    expect(await connect(port)).toBe("dropped");
    expect([...open.values()]).toEqual([3]);
    sockets[0].destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(await connect(port)).toBe("kept");
  });

  it("never counts exempt (by default, loopback) clients", async () => {
    const { open, port } = await start({ max: 2 });
    const results = await Promise.all(Array.from({ length: 6 }, () => connect(port)));
    expect(results.every((r) => r === "kept")).toBe(true);
    expect(open.size).toBe(0);
  });
});
