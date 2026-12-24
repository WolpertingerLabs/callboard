/**
 * How long work may wait for a cached OpenRouter list to load. The one rule for
 * every list (a key's, a host's public one, the voices) and every run path:
 *
 * | The list                                          | A turn waits        |
 * |---------------------------------------------------|---------------------|
 * | fresh                                             | not at all          |
 * | latest attempt failed, or a wait for it timed out | not at all          |
 * | aged out, latest attempt succeeded                | 1 s, then uses it   |
 * | never fetched                                     | 5 s                 |
 *
 * Whatever the wait, the fetch goes on in the background and is retried when
 * due; only a success makes turns wait again. So an outage costs one wait per
 * list, not one per turn. A picker, where someone is looking at the answer and
 * no turn is held up, waits up to 5 s for anything that isn't fresh.
 *
 * Waits run from when the *fetch* started, so late arrivals wait less.
 */
const DEFAULT_WAIT = { coldMs: 5_000, staleMs: 1_000 };
let wait = { ...DEFAULT_WAIT };

/** The most a turn waits for a list that would only improve on what it already has. */
export const optionalWaitMs = (): number => wait.staleMs;

/** The parts of a cache entry this needs. The owner sets `inFlight` and `startedAt` per fetch and clears `gaveUp` on success. */
export interface FetchState {
  inFlight?: Promise<unknown>;
  startedAt: number;
  /** A wait for this list timed out since it last loaded. */
  gaveUp?: boolean;
}

export interface ListWaitOptions {
  signal?: AbortSignal;
  /** Someone is looking at a list, rather than a turn being held up. */
  picker?: boolean;
  /** Wait no longer than this from now, whatever the rule allows. */
  capMs?: number;
}

/** Wait for `state`'s fetch in flight, as the rule allows. `known`: an older good list exists. Never rejects. */
export async function waitForList(state: FetchState, { known, failed }: { known: boolean; failed: boolean }, opts: ListWaitOptions = {}): Promise<void> {
  const loading = state.inFlight;
  const allowed = opts.picker ? wait.coldMs : failed || state.gaveUp ? 0 : known ? wait.staleMs : wait.coldMs;
  if (!loading || allowed === 0 || opts.signal?.aborted) return;
  const ms = Math.max(0, Math.min(state.startedAt + allowed - Date.now(), opts.capMs ?? Infinity));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timedOut = await Promise.race([
    loading.then(
      () => false,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
      onAbort = () => resolve(false);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
  clearTimeout(timer);
  if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  if (timedOut && state.inFlight === loading) state.gaveUp = true;
}

/**
 * One total bound for lists waited on one after the other (a key's, then the
 * public one that stands in for it): call the result for each wait's options.
 */
export function sharedWait(opts: ListWaitOptions): () => ListWaitOptions {
  const end = Date.now() + Math.min(wait.coldMs, opts.capMs ?? Infinity);
  return () => ({ ...opts, capMs: Math.max(0, end - Date.now()) });
}

/** Test-only: shorten the waits; no argument restores them. */
export function setListWaitForTesting(next: Partial<typeof DEFAULT_WAIT> = DEFAULT_WAIT): void {
  wait = { ...wait, ...next };
}
