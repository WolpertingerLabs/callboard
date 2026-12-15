/**
 * Request cookie parsing: the subset of `cookie-parser` the dashboard uses.
 *
 * `req.cookies` becomes a null-prototype object whose values are plain strings, so a cookie named
 * `constructor` or `__proto__` is an own key and an absent one reads `undefined`, never an
 * inherited member. There is deliberately no `j:` JSON decoding and no signed-cookie support: the
 * only cookie drawlatch reads is its httpOnly session cookie, an opaque hex token.
 *
 * Parsing follows `cookie@0.7.2` (what cookie-parser used): split on `;`, the first `=` separates
 * name from value, segments without `=` are skipped, spaces and tabs are trimmed, one pair of
 * surrounding double quotes is stripped, `%` sequences are URL-decoded (a value that fails to
 * decode is kept raw) and the first occurrence of a name wins. Unlike it, an empty name is skipped
 * and a lone `"` value is kept as is. Input size is bounded by Node's header limit.
 *
 * Read values through `cookieValue`, which is typed `string | undefined`; Express types
 * `req.cookies` as `any`. Kept separate from callboard's copy: drawlatch is published on its own.
 */
import type { NextFunction, Request, Response } from 'express';

export type Cookies = Record<string, string | undefined>;

function isBlank(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function trimBlanks(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isBlank(s.charCodeAt(start))) start++;
  while (end > start && isBlank(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}

function decodeValue(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parse a `Cookie` request header into a null-prototype map of strings. */
export function parseCookieHeader(header: string | undefined): Cookies {
  const cookies = Object.create(null) as Cookies;
  if (!header) return cookies;
  for (const segment of header.split(';')) {
    const eq = segment.indexOf('=');
    if (eq === -1) continue;
    const name = trimBlanks(segment.slice(0, eq));
    if (name === '' || Object.hasOwn(cookies, name)) continue;
    let value = trimBlanks(segment.slice(eq + 1));
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    cookies[name] = decodeValue(value);
  }
  return cookies;
}

/** Middleware: set `req.cookies` from the `Cookie` header. */
export function parseCookies(req: Request, _res: Response, next: NextFunction): void {
  req.cookies = parseCookieHeader(req.headers.cookie);
  next();
}

/** A request cookie's value, or undefined when absent (or `parseCookies` has not run). */
export function cookieValue(req: Request, name: string): string | undefined {
  const cookies = req.cookies as Cookies | undefined;
  if (!cookies || !Object.hasOwn(cookies, name)) return undefined;
  const value = cookies[name];
  return typeof value === 'string' ? value : undefined;
}
