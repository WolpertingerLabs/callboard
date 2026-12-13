/**
 * One `codex exec` at a time per thread.
 *
 * Codex (0.177.x) allows a single writer per thread: a `codex exec resume`
 * started while another process still holds the thread fails at thread/resume,
 * before the turn starts, with
 *
 *   thread/resume failed: thread <id> already has an active writer (code -32600)
 *
 * and the prompt it carried is never recorded. Callboard used to provoke this
 * itself. A follow-up message to a running chat (and Stop followed quickly by
 * a send) aborts the running turn without waiting and resumes the thread at
 * once. The SDK SIGTERMs the old child on abort but does not wait for it, and
 * the CLI's graceful shutdown (writing `turn_aborted`, stopping MCP servers and
 * running commands) takes about 2 s with a tool call in flight. That is longer
 * than the new process needs to reach thread/resume.
 *
 * So each run records, per thread id, a promise that settles once its SDK
 * event stream has fully drained. The SDK's generator returns only after the
 * child's `exit`, so a drained stream means the lock is free. A run resuming
 * a thread waits on the previous run's promise first (bounded, abortable).
 * If the thread is still held after that (the old process ignored SIGTERM,
 * or another Codex process, a TUI or the desktop app, holds it), a resume that
 * fails with the conflict before emitting any event is retried a few times,
 * then reported in words that say the message was not sent.
 *
 * The registry is in memory. A daemon restart forgets it, so a `codex exec`
 * orphaned by the restart and still holding a thread is not waited for; the
 * retries cover that case and then end in the not-sent message.
 */

/** Waits and backoffs. Mutable only so tests can shorten them. */
export const CODEX_THREAD_WRITER_TIMING = {
  /** Longest wait for the previous run on the thread to exit (matches SESSION_TEARDOWN_TIMEOUT_MS). */
  releaseWaitMs: 15_000,
  /** Backoff before each retry of a resume refused with the writer conflict. */
  retryDelaysMs: [500, 1_000, 2_000, 4_000] as number[],
};

/** The user-facing reason when the thread stays held. Quotes nothing from the run or its stderr. */
export const CODEX_THREAD_BUSY_MESSAGE =
  "Your message was not sent: this Codex conversation is still in use by another Codex process " +
  "(the previous turn may still be shutting down). Send it again in a moment.";

/** Runs whose `codex exec` may still hold the thread, by thread id. */
const writers = new Map<string, Promise<void>>();

/**
 * Record `released` as the thread's current writer. The entry removes itself
 * once it settles, but only while it is still the entry. A newer run's
 * registration is never deleted by an older run's settling.
 */
export function registerThreadWriter(threadId: string, released: Promise<void>): void {
  const entry: Promise<void> = released.then(
    () => {
      if (writers.get(threadId) === entry) writers.delete(threadId);
    },
    () => {
      if (writers.get(threadId) === entry) writers.delete(threadId);
    },
  );
  writers.set(threadId, entry);
}

/** The thread's current writer, if one is registered. */
export function currentThreadWriter(threadId: string): Promise<void> | undefined {
  return writers.get(threadId);
}

/** Test seam: how many threads have a registered writer. */
export function threadWriterCount(): number {
  return writers.size;
}

/** Test seam: forget every registration. */
export function resetThreadWriters(): void {
  writers.clear();
}

/**
 * `previous`, but settled after at most `ms` either way. What a run's entry
 * inherits from the run it waited on: long enough to keep the A → B → C
 * guarantee while A is merely slow, never so long that one stream that never
 * ends keeps every later entry on the thread pending. A stuck run then costs
 * one timeout per chain (paid by the run right after it), not one per turn.
 * The timer is unref'd and cleared once `previous` settles.
 */
export function settleWithin(previous: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    previous.then(done, done);
  });
}

export type WaitOutcome = "settled" | "timeout" | "aborted";

/**
 * Wait for `promise` to settle, for `ms` to pass, or for `signal` to abort,
 * whichever comes first. Never rejects, and leaves no timer or listener behind.
 */
export function waitBounded(promise: Promise<unknown> | null, ms: number, signal: AbortSignal): Promise<WaitOutcome> {
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise<WaitOutcome>((resolve) => {
    let done = false;
    const finish = (outcome: WaitOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), ms);
    signal.addEventListener("abort", onAbort, { once: true });
    promise?.then(
      () => finish("settled"),
      () => finish("settled"),
    );
  });
}

/**
 * True for the CLI's refusal to resume a thread another process is writing.
 * The SDK throws it as "Codex Exec exited with code 1: <stderr>", and the
 * stderr carries the app-server's error text.
 */
export function isThreadWriterConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /already has an active writer/.test(message);
}
