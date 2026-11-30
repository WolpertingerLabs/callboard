/**
 * Every response from the real createApp() carries the anti-framing headers:
 * the dashboard SPA, the login endpoint, the admin API (signed in or not),
 * and responses no route claims.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from './server.js';
import { SECURITY_HEADERS } from './security-headers.js';
import type { RemoteServerConfig } from '../shared/config.js';
import { generateKeyBundle } from '../shared/crypto/index.js';
import { hashPassword, generateSalt } from '../auth/password.js';
import { SESSION_COOKIE_NAME } from '../auth/auth.js';

const PASSWORD = 'frame-headers-pass-1';

function expectFrameHeaders(res: Response): void {
  expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
}

describe('anti-framing headers', () => {
  let server: Server;
  let url: string;
  let tmpDir: string;
  let prevNodeEnv: string | undefined;
  let wrotePlaceholder = false;
  let indexFile: string;
  let cookie = '';

  beforeAll(async () => {
    prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production'; // mounts the SPA
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawlatch-frame-'));
    process.env.MCP_CONFIG_DIR = tmpDir;
    const salt = generateSalt();
    process.env.AUTH_PASSWORD_HASH = await hashPassword(PASSWORD, salt);
    process.env.AUTH_PASSWORD_SALT = salt;

    // Same placeholder approach as auth.integration.test.ts.
    const distDir = fileURLToPath(new URL('../../frontend/dist', import.meta.url));
    indexFile = path.join(distDir, 'index.html');
    if (!fs.existsSync(indexFile)) {
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(indexFile, '<!doctype html><html><body><div id="root"></div></body></html>');
      wrotePlaceholder = true;
    }

    const config: RemoteServerConfig = {
      host: '127.0.0.1',
      port: 0,
      callers: { acme: { name: 'ACME', connections: [] } },
      rateLimitPerMinute: 60,
    };
    const app = createApp({ config, ownKeys: generateKeyBundle(), authorizedPeers: [] });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    if (wrotePlaceholder) fs.rmSync(indexFile, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    delete process.env.MCP_CONFIG_DIR;
    delete process.env.AUTH_PASSWORD_HASH;
    delete process.env.AUTH_PASSWORD_SALT;
  });

  it('names exactly the headers the test checks', () => {
    expect(Object.keys(SECURITY_HEADERS).sort()).toEqual([
      'Content-Security-Policy',
      'Referrer-Policy',
      'X-Content-Type-Options',
      'X-Frame-Options',
    ]);
  });

  it('on the SPA shell, a deep link and a static file', async () => {
    for (const p of ['/', '/callers/acme', '/index.html']) {
      const res = await fetch(`${url}${p}`);
      expect(res.status, p).toBe(200);
      expect(res.headers.get('content-type'), p).toContain('text/html');
      expectFrameHeaders(res);
    }
  });

  it('on login, failed and successful', async () => {
    const bad = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect(bad.status).toBe(401);
    expectFrameHeaders(bad);

    const good = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(good.status).toBe(200);
    expectFrameHeaders(good);
    const set = good.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(set).toBeDefined();
    cookie = set!.split(';')[0];
  });

  it('on the admin API, signed out and signed in', async () => {
    const out = await fetch(`${url}/api/admin/meta`);
    expect(out.status).toBe(401);
    expectFrameHeaders(out);

    expect(cookie).not.toBe('');
    for (const p of ['/api/admin/meta', '/api/admin/callers']) {
      const res = await fetch(`${url}${p}`, { headers: { cookie } });
      expect(res.status, p).toBe(200);
      expectFrameHeaders(res);
    }
  });

  it('on health', async () => {
    expectFrameHeaders(await fetch(`${url}/health`));
  });

  it("on Express's own 404, which keeps X-Frame-Options", async () => {
    // finalhandler swaps the CSP for its own `default-src 'none'` (a plain
    // text page with nothing to click); X-Frame-Options still refuses framing.
    const missing = await fetch(`${url}/api/nope`, { method: 'POST' });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('x-frame-options')).toBe('DENY');
    expect(missing.headers.get('content-security-policy')).toBe("default-src 'none'");
  });
});
