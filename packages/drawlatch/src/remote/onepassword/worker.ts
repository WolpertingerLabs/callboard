/**
 * The 1Password lookup worker: the only file that imports @1password/sdk. Run
 * by client.ts, once per lookup, with the token and references as workerData.
 *
 * Whatever the SDK throws is reduced to a code here. Its text can quote what
 * it was given, so none of it leaves this thread.
 */
import { parentPort, workerData } from 'node:worker_threads';

// Types only: this file runs as TypeScript in tests, where a runtime import of
// a sibling `.js` path would not resolve.
import type { ReferenceResult, WorkerReply } from './client.js';
import type { FailureCode } from './state.js';

/** The part of the SDK used here. */
interface Sdk {
  createClient(config: {
    auth: string;
    integrationName: string;
    integrationVersion: string;
  }): Promise<{
    secrets: {
      resolveAll(refs: string[]): Promise<{
        individualResponses: Record<
          string,
          { content?: { secret?: unknown }; error?: { type?: string } }
        >;
      }>;
    };
  }>;
}

/** A whole-lookup failure, from the only thing the SDK gives: its message. */
function failureCode(err: unknown): FailureCode {
  const name = err instanceof Error ? err.constructor.name : '';
  const text = err instanceof Error ? err.message : String(err);
  if (name === 'RateLimitExceededError' || /rate limit|too many requests/i.test(text)) {
    return 'rate_limited';
  }
  if (
    /internal server error|bad gateway|service unavailable|gateway time|error sending request|timed? ?out|connection|network|dns/i.test(
      text,
    )
  ) {
    return 'unreachable';
  }
  if (/service account token|not authenticated|unauthori[sz]ed|forbidden|deleted/i.test(text)) {
    return 'auth_failed';
  }
  return 'unknown';
}

const REFERENCE_CODES: Record<string, FailureCode> = {
  parsing: 'invalid_reference',
  fieldNotFound: 'not_found',
  vaultNotFound: 'not_found',
  itemNotFound: 'not_found',
  noMatchingSections: 'not_found',
  tooManyVaults: 'ambiguous',
  tooManyItems: 'ambiguous',
  tooManyMatchingFields: 'ambiguous',
  sSHKeyMetadataNotFound: 'unsupported_field',
  unsupportedFileFormat: 'unsupported_field',
  incompatibleTOTPQueryParameterField: 'unsupported_field',
  unableToGenerateTotpCode: 'unsupported_field',
  incompatibleSshKeyQueryParameterField: 'unsupported_field',
  unableToParsePrivateKey: 'unsupported_field',
  unableToFormatPrivateKeyToOpenSsh: 'unsupported_field',
};

async function lookup(token: string, refs: string[]): Promise<WorkerReply> {
  let sdk: Sdk;
  try {
    sdk = await import('@1password/sdk');
  } catch {
    return { ok: false, code: 'sdk_unavailable' };
  }
  try {
    const client = await sdk.createClient({
      auth: token,
      integrationName: 'drawlatch',
      integrationVersion: 'v1',
    });
    Atomics.store(use, 1, 1);
    const { individualResponses } = await client.secrets.resolveAll(refs);
    const results = refs.map((ref): [string, ReferenceResult] => {
      const r = Object.hasOwn(individualResponses, ref) ? individualResponses[ref] : undefined;
      if (typeof r?.content?.secret === 'string') return [ref, { value: r.content.secret }];
      const type = r?.error?.type ?? '';
      return [
        ref,
        { code: Object.hasOwn(REFERENCE_CODES, type) ? REFERENCE_CODES[type] : 'unknown' },
      ];
    });
    return { ok: true, results };
  } catch (err) {
    return { ok: false, code: failureCode(err) };
  }
}

const { token, refs, use } = workerData as { token: string; refs: string[]; use: Int32Array };

// The SDK sends its requests with the global fetch. Counting them tells the
// resolver what a failed lookup really cost.
const send = globalThis.fetch;
globalThis.fetch = (...args) => {
  Atomics.add(use, 0, 1);
  return send(...args);
};

parentPort?.postMessage(await lookup(token, refs));
