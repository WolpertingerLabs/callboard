/**
 * Baseline response headers, set on every response before any route runs.
 *
 * - `frame-ancestors 'none'` and `X-Frame-Options: DENY`: nothing may frame
 *   the daemon. The dashboard's session cookie is SameSite=Strict, but a site
 *   is not an origin: a page on another port of the same host is same-site,
 *   so a framed dashboard would be signed in and its buttons (issue
 *   credentials, self-management, delete caller) could be clickjacked. No
 *   drawlatch or callboard page frames the dashboard, and nothing else the
 *   daemon serves (API, webhooks, OAuth pages) is meant to be framed.
 * - `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`:
 *   general hardening.
 *
 * Only `frame-ancestors` is set in the CSP, so nothing the SPA loads changes.
 * Express's own 404/error page (finalhandler) replaces the CSP with
 * `default-src 'none'` but keeps `X-Frame-Options`; it is plain text.
 */

import type { RequestHandler } from 'express';

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export const securityHeaders: RequestHandler = (_req, res, next) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  next();
};
