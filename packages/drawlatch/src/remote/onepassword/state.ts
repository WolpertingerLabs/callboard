/**
 * The 1Password lookup record, `data/onepassword.json`: when lookups were made
 * and how each reference stands. It exists so that restarting the daemon
 * can't reset the daily request budget, and so `drawlatch doctor`, another
 * process, can report on references without a lookup of its own.
 *
 * Holds references, times and codes. Never a value, the token, or any text
 * from 1Password.
 */
import fs from 'node:fs';
import path from 'node:path';

import { getConfigDir } from '../../shared/config.js';
import { ensureSecretDir, writeSecretFile } from '../../shared/secret-file.js';

export const FAILURE_CODES = [
  'no_token',
  'invalid_token',
  'auth_failed',
  'rate_limited',
  'unreachable',
  'timeout',
  'crashed',
  'sdk_unavailable',
  'state_unwritable',
  'budget_paused',
  'spaced_out',
  'too_many_references',
  'not_found',
  'ambiguous',
  'invalid_reference',
  'unsupported_field',
  'empty_value',
  'short_value',
  'large_value',
  'unknown',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** What each code means, for the operator (log, doctor). */
export const FAILURE_TEXT: Record<FailureCode, string> = {
  no_token: 'OP_SERVICE_ACCOUNT_TOKEN is not set',
  invalid_token: 'OP_SERVICE_ACCOUNT_TOKEN is not a service account token (they start with ops_)',
  auth_failed: '1Password refused the service account token',
  rate_limited: '1Password rate limit reached',
  unreachable: 'could not reach 1Password',
  timeout: '1Password did not answer in time',
  crashed: 'the 1Password SDK stopped unexpectedly',
  sdk_unavailable: 'the optional package @1password/sdk is not installed or could not be loaded',
  state_unwritable: 'could not record the lookup in data/onepassword.json, so none was made',
  budget_paused: "held back by drawlatch's own daily limit on 1Password requests",
  spaced_out:
    'several lookups were made in the last few minutes, so this one waits a little; ' +
    "Refresh now on the dashboard's Secrets page skips the wait",
  too_many_references: 'too many references for the daily request limit (165 at most)',
  not_found: 'no such vault, item or field, or the service account cannot see it',
  ambiguous: 'more than one vault, item or field matches; use IDs',
  invalid_reference: '1Password could not read the reference',
  unsupported_field: 'this kind of field cannot be used as a secret',
  empty_value: 'the field is empty',
  short_value: 'the value is shorter than 4 characters, too short to scrub from responses',
  large_value: 'the value is larger than 64 KiB',
  unknown: 'the lookup failed',
};

export interface LookupRecord {
  /** Epoch ms. */
  at: number;
  /** 1Password requests it may have used. */
  cost: number;
  /** The operator was waiting for it: it doesn't count towards spacing. */
  asked?: true;
}

export interface ReferenceRecord {
  /** `stale`: the last lookup failed and the earlier value is still in use. */
  state: 'ok' | 'stale' | 'failed';
  code?: FailureCode;
  /** When the value in use was read. */
  loadedAt?: number;
  /** When it was last looked up. */
  triedAt?: number;
}

/** Identifies this run of the daemon, in the record and on /health, so that
 *  doctor can tell what the running daemon knows from what an earlier one did. */
export const RUN_STARTED_AT = Date.now();

export interface LookupState {
  version: 1;
  /** RUN_STARTED_AT of the daemon that wrote this. */
  startedAt?: number;
  /** Lookups in the last 24 hours, oldest first. */
  lookups: LookupRecord[];
  /** Set by a rate limit: no lookup before this. */
  blockedUntil?: number;
  /** When lookups held back by the request budget resume. */
  resumesAt?: number;
  /** Consecutive rate limits, for the growing wait. */
  rateLimits: number;
  references: Record<string, ReferenceRecord>;
}

export type LoadedState =
  | { status: 'ok'; state: LookupState }
  | { status: 'missing' }
  /** Present, but unreadable or not in this shape. */
  | { status: 'damaged' };

export function onePasswordStatePath(): string {
  return path.join(getConfigDir(), 'data', 'onepassword.json');
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseState(raw: unknown): LookupState | undefined {
  if (!isObject(raw) || raw.version !== 1) return undefined;
  const { lookups, blockedUntil, resumesAt, startedAt, rateLimits, references } = raw;
  if (!Array.isArray(lookups) || !isTime(rateLimits) || !isObject(references)) return undefined;
  if (blockedUntil !== undefined && !isTime(blockedUntil)) return undefined;
  if (!lookups.every((l) => isObject(l) && isTime(l.at) && isTime(l.cost))) return undefined;
  const refs: Record<string, ReferenceRecord> = {};
  for (const [ref, r] of Object.entries(references)) {
    if (!isObject(r) || !['ok', 'stale', 'failed'].includes(r.state as string)) return undefined;
    refs[ref] = {
      state: r.state as ReferenceRecord['state'],
      ...(FAILURE_CODES.includes(r.code as FailureCode) && { code: r.code as FailureCode }),
      ...(isTime(r.loadedAt) && { loadedAt: r.loadedAt }),
      ...(isTime(r.triedAt) && { triedAt: r.triedAt }),
    };
  }
  return {
    version: 1,
    lookups: (lookups as LookupRecord[]).map(({ at, cost, asked }) => ({
      at,
      cost,
      ...(asked === true && { asked }),
    })),
    ...(isTime(startedAt) && { startedAt }),
    ...(blockedUntil !== undefined && { blockedUntil }),
    ...(isTime(resumesAt) && { resumesAt }),
    rateLimits,
    references: refs,
  };
}

/** Read the record. Never throws, and never reports what a bad file held. */
export function loadOnePasswordState(): LoadedState {
  let text: string;
  try {
    text = fs.readFileSync(onePasswordStatePath(), 'utf8');
  } catch (err) {
    return { status: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'damaged' };
  }
  try {
    const state = parseState(JSON.parse(text));
    return state ? { status: 'ok', state } : { status: 'damaged' };
  } catch {
    return { status: 'damaged' };
  }
}

/** Replace the record atomically, 0600. Throws if it can't be written. */
export function saveOnePasswordState(state: LookupState): void {
  const file = onePasswordStatePath();
  ensureSecretDir(path.dirname(file));
  writeSecretFile(file, JSON.stringify(state, null, 2));
}
