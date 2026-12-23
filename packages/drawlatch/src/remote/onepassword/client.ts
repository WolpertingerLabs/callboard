/**
 * One 1Password lookup, in a worker thread of its own.
 *
 * The SDK's core is WebAssembly. A fault inside it surfaces as an uncaught
 * exception outside any promise, which would take the daemon down, and it has
 * no timeout. In a worker the first is an `error` event and the second is a
 * terminate(). The worker lives for one lookup, so the SDK is never loaded by
 * a daemon that uses no reference, and its memory goes with the thread.
 */
import { Worker } from 'node:worker_threads';

import { FAILURE_CODES, type FailureCode } from './state.js';

export type ReferenceResult = { value: string } | { code: FailureCode };

/** What the lookup did at 1Password, known even when the worker died. */
export interface LookupUse {
  /** HTTP requests made (counted when started, so an unsent one counts too). */
  requests: number;
  /** Whether it got past the sign-in and asked for the references. */
  signedIn: boolean;
}

export type LookupOutcome = LookupUse &
  ({ ok: true; results: Map<string, ReferenceResult> } | { ok: false; code: FailureCode });

/**
 * Looks references up. Never rejects; never reports 1Password's own text.
 * Aborting ends it at once, as a failure: nothing reads with the token after.
 */
export type LookupClient = (
  token: string,
  refs: string[],
  signal?: AbortSignal,
) => Promise<LookupOutcome>;

/** What the worker posts back, once. */
export type WorkerReply =
  | { ok: true; results: [ref: string, result: ReferenceResult][] }
  | { ok: false; code: FailureCode };

export const LOOKUP_TIMEOUT_MS = 30_000;

/**
 * The environment the worker gets: what reaching 1Password through a proxy
 * takes, and nothing else. The daemon's holds every connection secret.
 */
const WORKER_ENV = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
];

export function workerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    WORKER_ENV.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]] as const])),
  );
}

/** `worker.js` beside the built file, `worker.ts` when running from source. */
const WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js',
  import.meta.url,
);

const isCode = (code: unknown): code is FailureCode => FAILURE_CODES.includes(code as FailureCode);

/** Run `entry` as the lookup worker. `entry` and `timeoutMs` differ only in tests. */
export function runLookupWorker(
  token: string,
  refs: string[],
  entry: URL = WORKER_URL,
  timeoutMs: number = LOOKUP_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<LookupOutcome> {
  return new Promise((resolve) => {
    let worker: Worker | undefined;
    const abort = (): void => finish({ ok: false, code: 'unknown' });
    const timer = setTimeout(() => finish({ ok: false, code: 'timeout' }), timeoutMs);
    let done = false;
    // Written by the worker, readable whatever becomes of it (see worker.ts).
    const use = new Int32Array(new SharedArrayBuffer(8));
    const finish = (outcome: WorkerReply): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const spent = { requests: Atomics.load(use, 0), signedIn: Atomics.load(use, 1) === 1 };
      if (outcome.ok) resolve({ ...spent, ok: true, results: new Map(outcome.results) });
      else resolve({ ...spent, ok: false, code: outcome.code });
      void worker?.terminate().catch(() => undefined);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    try {
      worker = new Worker(entry, {
        name: 'drawlatch-1password',
        workerData: { token, refs, use },
        env: workerEnv(),
        // Its output is the SDK's, which may quote anything: discarded.
        stdout: true,
        stderr: true,
      });
    } catch {
      finish({ ok: false, code: 'crashed' });
      return;
    }
    signal?.addEventListener('abort', abort);
    worker.stdout.resume();
    worker.stderr.resume();
    // Neither a shutdown nor a CLI exit waits for a lookup.
    worker.unref();
    worker.on('message', (reply: WorkerReply) => {
      if (reply.ok || isCode(reply.code)) finish(reply);
      else finish({ ok: false, code: 'unknown' });
    });
    // The error's text is dropped: it is the SDK's.
    worker.on('error', () => finish({ ok: false, code: 'crashed' }));
    worker.on('messageerror', () => finish({ ok: false, code: 'crashed' }));
    worker.on('exit', () => finish({ ok: false, code: 'crashed' }));
  });
}

export const workerLookup: LookupClient = (token, refs, signal) =>
  runLookupWorker(token, refs, WORKER_URL, LOOKUP_TIMEOUT_MS, signal);
