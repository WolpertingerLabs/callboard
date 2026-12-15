import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Request } from 'express';

import { cookieValue, parseCookieHeader, parseCookies } from './cookies.js';

describe('parseCookieHeader', () => {
  it('returns an empty null-prototype object for a missing or empty header', () => {
    for (const header of [undefined, '', ';', '  ']) {
      const cookies = parseCookieHeader(header);
      expect(Object.getPrototypeOf(cookies)).toBeNull();
      expect(Object.keys(cookies)).toEqual([]);
    }
  });

  it('parses name=value pairs, splitting on the first =', () => {
    expect({ ...parseCookieHeader('a=1; b=2;c=x=y') }).toEqual({ a: '1', b: '2', c: 'x=y' });
  });

  it('trims spaces and tabs around names and values, nothing else', () => {
    expect({ ...parseCookieHeader(' \ta \t= \t1 \t;\tb=2 ') }).toEqual({ a: '1', b: '2' });
    expect(parseCookieHeader('a=\n1\n').a).toBe('\n1\n');
  });

  it('URL-decodes values, keeping a value that fails to decode raw', () => {
    expect(parseCookieHeader('a=hello%20world%21').a).toBe('hello world!');
    expect(parseCookieHeader('a=%E0%A4%A').a).toBe('%E0%A4%A');
    expect(parseCookieHeader('a=100%').a).toBe('100%');
    expect(parseCookieHeader('a=x+y').a).toBe('x+y');
  });

  it('strips one pair of surrounding double quotes', () => {
    expect(parseCookieHeader('a="quoted"').a).toBe('quoted');
    expect(parseCookieHeader('a=""').a).toBe('');
    expect(parseCookieHeader('a=""x""').a).toBe('"x"');
    expect(parseCookieHeader('a="half').a).toBe('"half');
    expect(parseCookieHeader('a="').a).toBe('"');
  });

  it('keeps the first occurrence of a duplicate name', () => {
    expect(parseCookieHeader('a=first; a=second; a=third').a).toBe('first');
    expect(parseCookieHeader(' a =first;a=second').a).toBe('first');
  });

  it('skips segments without = and empty names', () => {
    expect({ ...parseCookieHeader('junk; a=1; =orphan; ; =; more junk ;b=2') }).toEqual({
      a: '1',
      b: '2',
    });
    expect({ ...parseCookieHeader('a') }).toEqual({});
  });

  it('keeps an empty value', () => {
    const cookies = parseCookieHeader('a=; b=1');
    expect(Object.hasOwn(cookies, 'a')).toBe(true);
    expect(cookies.a).toBe('');
  });

  it('does no j: JSON decoding', () => {
    const cookies = parseCookieHeader(`a=j:{"x":1}; b=${encodeURIComponent('j:["constructor"]')}`);
    expect(cookies.a).toBe('j:{"x":1}');
    expect(cookies.b).toBe('j:["constructor"]');
  });

  it('stores prototype-member names as own string keys, and inherits nothing', () => {
    const cookies = parseCookieHeader('__proto__=p; constructor=c; toString=t');
    expect(Object.getPrototypeOf(cookies)).toBeNull();
    expect({ ...cookies }).toEqual({ ['__proto__']: 'p', constructor: 'c', toString: 't' });
    for (const name of ['__proto__', 'constructor', 'toString']) {
      expect(typeof cookies[name], name).toBe('string');
    }

    const empty = parseCookieHeader('a=1');
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(empty[name], name).toBeUndefined();
    }
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'p')).toBe(false);
  });
});

describe('cookieValue', () => {
  const req = (cookies: unknown) => ({ cookies }) as unknown as Request;

  it('reads own string values only', () => {
    expect(cookieValue(req(parseCookieHeader('a=1')), 'a')).toBe('1');
    expect(cookieValue(req(parseCookieHeader('a=1')), 'b')).toBeUndefined();
    expect(cookieValue(req({ a: '1' }), 'toString')).toBeUndefined();
    expect(cookieValue(req(parseCookieHeader('')), 'constructor')).toBeUndefined();
  });

  it('is undefined when parseCookies has not run or a value is not a string', () => {
    expect(cookieValue(req(undefined), 'a')).toBeUndefined();
    expect(cookieValue(req({ a: { x: 1 } }), 'a')).toBeUndefined();
    expect(cookieValue(req({ a: ['constructor'] }), 'a')).toBeUndefined();
  });
});

describe('parseCookies middleware', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(parseCookies);
    app.get('/', (req, res) => {
      const cookies = req.cookies as Record<string, string>;
      res.json({ proto: Object.getPrototypeOf(cookies) === null, cookies: { ...cookies } });
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sets req.cookies to an empty null-prototype object with no Cookie header', async () => {
    const res = await fetch(`${base}/`);
    expect(await res.json()).toEqual({ proto: true, cookies: {} });
  });

  it('parses the Cookie header over the wire', async () => {
    const res = await fetch(`${base}/`, {
      headers: { cookie: 'a=1; a=2; b="x%20y"; c=j:{"k":1}; constructor=z' },
    });
    expect(await res.json()).toEqual({
      proto: true,
      cookies: { a: '1', b: 'x y', c: 'j:{"k":1}', constructor: 'z' },
    });
  });
});
