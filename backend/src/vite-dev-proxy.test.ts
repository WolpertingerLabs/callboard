/**
 * The dev server's `/api` proxy must leave `Host` alone.
 *
 * The backend refuses a cookie-session write whose Origin is not its `Host`
 * (backend/src/utils/same-origin.ts). Under `npm run dev` the page's origin is
 * the Vite port, so the proxy has to forward the browser's `Host` unchanged.
 * Vite's string shorthand (`"/api": "http://localhost:3002"`) expands to
 * `changeOrigin: true`, which rewrites `Host` to the backend's port, and every
 * write from the dev UI was refused. `xfwd` is ruled out as a fix because
 * X-Forwarded-* headers mark a proxy hop in backend/src/utils/client-ip.ts.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProxyOptions, UserConfig } from "vite";

const scratch = mkdtempSync(join(tmpdir(), "callboard-vite-config-"));
const before = process.env.CALLBOARD_DATA_DIR;
// The config reads a `.env` for its ports; point it at an empty data dir.
process.env.CALLBOARD_DATA_DIR = scratch;

afterAll(() => {
  if (before === undefined) delete process.env.CALLBOARD_DATA_DIR;
  else process.env.CALLBOARD_DATA_DIR = before;
  rmSync(scratch, { recursive: true, force: true });
});

describe("vite dev proxy", () => {
  it("forwards /api with the browser's Host kept (changeOrigin: false) and no X-Forwarded-* headers", async () => {
    // A computed specifier, so the backend's tsc (rootDir: src) does not pull the frontend config into its program.
    const specifier = new URL("../../frontend/vite.config.ts", import.meta.url).pathname;
    const { default: config } = (await import(specifier)) as { default: unknown };
    const resolved = (typeof config === "function" ? await config({ command: "serve", mode: "development" }) : config) as UserConfig;
    const entry = resolved.server?.proxy?.["/api"];
    expect(typeof entry).toBe("object");
    const options = entry as ProxyOptions;
    expect(options.target).toMatch(/^http:\/\/localhost:\d+$/);
    expect(options.changeOrigin).toBe(false);
    expect(options.xfwd).toBeFalsy();
  });
});
