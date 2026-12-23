import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  malformedReferenceProblems,
  previousSecretValues,
  referenceUses,
  resolveRoutes,
  resolveSecrets,
  type RemoteServerConfig,
} from './config.js';
import {
  isReferenceLike,
  parseReference,
  secretNotes,
  setReferenceLookup,
  type ReferenceValue,
} from './op-reference.js';

const REF = 'op://Drawlatch/GitHub/token';

function cache(values: Record<string, string | ReferenceValue>) {
  const lookup = vi.fn((ref: string): ReferenceValue | undefined => {
    const v = values[ref];
    return typeof v === 'string' ? { value: v, previous: [] } : v;
  });
  setReferenceLookup(lookup);
  return lookup;
}

afterEach(() => {
  setReferenceLookup(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('what counts as a reference', () => {
  it.each(['op://a/b/c', ' OP://a/b/c', '\nop://', 'op://x'])('%j does', (v) => {
    expect(isReferenceLike(v)).toBe(true);
  });
  it.each(['Bearer op://a/b/c', 'https://op://', 'op:/a/b/c', '', 7, null, ['op://a/b/c']])(
    '%j does not',
    (v) => {
      expect(isReferenceLike(v)).toBe(false);
    },
  );

  // Quotes and invisible characters come along when a reference is pasted.
  it.each([
    '"op://v/i/f"',
    "'op://v/i/f'",
    '`op://v/i/f`',
    '\u201cop://v/i/f\u201d',
    '\u2018op://v/i/f\u2019',
    '\u00abop://v/i/f\u00bb',
    '\u200bop://v/i/f',
    '\ufeffop://v/i/f',
    '\u00adop://v/i/f',
    '\u2060 "\u200dop://v/i/f"',
    'o\u200bp://v/i/f',
    '\u0000op://v/i/f',
    '\u00a0op://v/i/f',
  ])('%j is one, and malformed', (text) => {
    expect(isReferenceLike(text)).toBe(true);
    expect(parseReference(text)).toEqual({
      error: 'remove the quotes or invisible characters around the reference',
    });
    const lookup = vi.fn();
    setReferenceLookup(lookup);
    const secrets = resolveSecrets({ T: text });
    expect(secrets).toEqual({});
    expect(secretNotes(secrets)?.unavailable).toEqual(new Set(['T']));
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    '"quoted"',
    '\u200bsecret',
    '\ufeff{"a":1}',
    "'",
    ' "x op://a/b/c"',
    '\u201ctoken\u201d',
  ])('the plain secret %j is used as it is', (text) => {
    expect(isReferenceLike(text)).toBe(false);
    expect(resolveSecrets({ T: text })).toEqual({ T: text });
  });

  it.each([
    ['op://v/i/f', 'op://v/i/f'],
    [' op://My Vault/i.x/sec tion/f-1 ', 'op://My Vault/i.x/sec tion/f-1'],
    ['OP://v/i/f', 'op://v/i/f'],
    ['op://v/i/f?ssh-format=openssh', 'op://v/i/f?ssh-format=openssh'],
  ])('parses %j', (text, ref) => {
    expect(parseReference(text)).toEqual({ ref });
  });

  it.each([
    'op://v/i',
    'op://v/i/s/f/x',
    'op://v//f',
    'op://v/ /f',
    'op://v/i/f$',
    'op://v/i/f?attribute=otp',
    'op://v/i/f?attribute=TOTP',
    'op://v/i/f?attr=totp',
    'op://v/i/f?a=b?c=d',
    'op://v/i/f?x',
    'op://v/i/f\nmore',
  ])('rejects %j without quoting it', (text) => {
    const parsed = parseReference(text);
    expect(parsed).toHaveProperty('error');
    expect(JSON.stringify(parsed)).not.toContain('op://v/i/f?');
  });
});

describe('resolveSecrets', () => {
  it('is unchanged, and looks nothing up, without a reference', () => {
    const lookup = cache({});
    vi.stubEnv('ALICE_A', 'plain');
    const out = resolveSecrets({ A: '${A}', B: 'literal' }, {}, 'alice');
    expect(out).toEqual({ A: 'plain', B: 'literal' });
    expect(secretNotes(out)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    const [route] = resolveRoutes([{ alias: 'x', secrets: { B: 'v' }, allowedEndpoints: [] }]);
    expect(Object.keys(route).filter((k) => /reference|unavailable|previous/i.test(k))).toEqual([]);
  });

  it.each([
    ['the prefixed variable', { T: '${T}' }, {}],
    ['a connector literal', { T: REF }, {}],
    ["the caller's env", { T: '${T}' }, { T: REF }],
  ])('follows a reference in %s', (_where, secrets, env) => {
    cache({ [REF]: 'loaded-value' });
    if (Object.keys(env).length === 0) vi.stubEnv('ALICE_T', REF);
    const out = resolveSecrets(secrets, resolveSecrets(env), 'alice');
    expect(out).toEqual({ T: 'loaded-value' });
    expect(secretNotes(out)?.references.get('T')).toBe(REF);
  });

  it.each([
    ['not loaded', REF],
    ['malformed', 'op://nope'],
  ])('leaves out a %s reference: never the text, never a later step', (_why, value) => {
    cache({});
    vi.stubEnv('ALICE_T', 'fallback');
    const out = resolveSecrets({ T: '${T}', U: value }, resolveSecrets({ T: value }), 'alice');
    expect(out).toEqual({});
    expect([...secretNotes(out)!.unavailable].sort()).toEqual(['T', 'U']);
  });

  it('has no value without a daemon (the CLI)', () => {
    const [route] = resolveRoutes([
      {
        alias: 'x',
        headers: { Authorization: 'Bearer ${T}' },
        secrets: { T: REF, V: 'fine' },
        allowedEndpoints: [],
      },
    ]);
    expect(route.unavailableSecrets).toEqual(['T']);
    expect(JSON.stringify([route.headers, route.secrets])).not.toContain('op://');
  });

  it('does not follow a value that is itself reference text', () => {
    const lookup = cache({ [REF]: 'op://other/item/field' });
    resolveSecrets({ T: '${T}' }, resolveSecrets({ T: REF }), 'alice');
    expect(lookup.mock.calls.every(([ref]) => ref === REF)).toBe(true);
  });

  it('works for a caller whose alias starts with op', () => {
    cache({ [REF]: 'loaded-value' });
    vi.stubEnv('OP_T', REF);
    vi.stubEnv('OP_SERVICE_ACCOUNT_TOKEN', 'ops_canary');
    const out = resolveSecrets({ T: '${T}', S: '${SERVICE_ACCOUNT_TOKEN}' }, {}, 'op', true);
    expect(out).toEqual({ T: 'loaded-value' });
  });

  it('carries earlier values for scrubbing, split like the current ones', () => {
    cache({
      [REF]: { value: 'new-value', previous: ['old-1', 'old-2'] },
      'op://v/i/f': { value: 'open-new', previous: ['open-old'] },
    });
    const [route] = resolveRoutes(
      [
        {
          alias: 'x',
          headers: { Authorization: '${T}' },
          secrets: { T: '${T}', O: 'op://v/i/f' },
          allowedEndpoints: [],
        },
      ],
      resolveSecrets({ T: REF }),
    );
    expect(Object.values(previousSecretValues(route, 'all')).sort()).toEqual([
      'old-1',
      'old-2',
      'open-old',
    ]);
    expect(Object.values(previousSecretValues(route, 'withheld')).sort()).toEqual([
      'old-1',
      'old-2',
    ]);
  });
});

describe('referenceUses', () => {
  const config = {
    callers: {
      alice: { connections: ['one'], env: { ANTHROPIC_API_KEY: 'op://v/i/key' } },
      bob: { connections: ['one'], env: { T: 'op://bad-secret-text' } },
      carol: { connections: [], env: {} },
    },
    connectors: [{ alias: 'one', secrets: { T: '${T}' }, allowedEndpoints: [] }],
  } as unknown as RemoteServerConfig;

  it('lists each use, and warns about nothing', () => {
    vi.stubEnv('ALICE_T', REF);
    vi.stubEnv('CAROL_T', 'op://v/i/unused');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(referenceUses(config)).toEqual([
      { caller: 'alice', connection: 'one', secret: 'T', ref: REF },
      { caller: 'alice', secret: 'ANTHROPIC_API_KEY', ref: 'op://v/i/key' },
      { caller: 'bob', connection: 'one', secret: 'T', ref: null },
      { caller: 'bob', secret: 'T', ref: null },
    ]);
    vi.stubEnv('ALICE_T', undefined);
    referenceUses(config);
    expect(error).not.toHaveBeenCalled();
  });

  it('reports a malformed one without quoting it', () => {
    const problems = malformedReferenceProblems(config);
    expect(problems[0]).toContain('"bob": one secret T is not a valid 1Password reference');
    expect(problems.join()).not.toContain('bad-secret-text');
  });
});
