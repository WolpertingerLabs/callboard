/**
 * {@link AgentQuery} backed by a single `@openai/codex-sdk` thread turn.
 *
 * Construction is config-free at the adapter level; everything this query needs
 * — the constructed {@link Codex} client, the resume thread id (or null for a
 * fresh thread), the {@link ThreadOptions}, and the resolved prompt — is passed
 * in by {@link CodexAdapter.query}.
 *
 * Run construction is DEFERRED to first iteration. `query()` must return
 * synchronously (port contract), but `thread.runStreamed()` is async (it spawns
 * the `codex exec` child process and resolves once the event generator is
 * ready), and the prompt may itself be an AsyncIterable that has to be drained
 * to a string first. Both happen lazily inside {@link iterate}, so the async
 * iterator owns all the async setup.
 *
 * **Abort (no native `abort()`, GitHub issue #5494).** The SDK exposes no
 * `Thread.abort()`, but the spike (`plans/codex-spike-findings.md` §TL;DR)
 * found `TurnOptions.signal` is wired straight into the child's
 * `spawn({ signal })` — aborting the signal kills the subprocess and throws
 * `AbortError` out of the event generator. So `close()` aborts an internal
 * controller whose signal is handed to `runStreamed`, which terminates the
 * underlying CLI process. callboard's own abortController (passed via options)
 * is forwarded into the same internal controller, so either path kills the run.
 *
 * **One process per thread.** The abort does not wait for the child to exit,
 * and the CLI refuses to resume a thread another process still writes. So a
 * resume waits for the previous run on its thread to drain first, and retries
 * a resume refused with that conflict (see threadWriter.ts).
 *
 * @see plans/codex-adapter-job.md (Step 4 adapter-core)
 * @see plans/codex-spike-findings.md
 */
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Codex, Input, ThreadEvent, ThreadOptions, UserInput } from "@openai/codex-sdk";
import type { AgentQuery } from "../../ports/AgentProvider.js";
import type { AgentEvent } from "../../ports/events.js";
import { translateCodexEvents } from "./messageAdapter.js";
import { RolloutTail } from "./rolloutTail.js";
import type { CodexToolServerHandle } from "./toolAdapter.js";
import type { CodexModelNotFoundContext } from "./modelNotFound.js";
import {
  CODEX_THREAD_BUSY_MESSAGE,
  CODEX_THREAD_WRITER_TIMING,
  currentThreadWriter,
  isThreadWriterConflict,
  registerThreadWriter,
  settleWithin,
  waitBounded,
} from "./threadWriter.js";
import { createLogger } from "../../../utils/logger.js";

const log = createLogger("codex-adapter");

/**
 * Inputs the adapter resolves once and hands to the query. `resumeId` selects
 * `resumeThread` vs `startThread`; `prompt` may be a string or an async stream
 * of SDK user messages (claude.ts uses the streaming form when MCP servers are
 * present) — it is drained to a Codex {@link Input} at iteration time.
 */
export interface CodexQueryParams {
  codex: Codex;
  resumeId: string | null;
  threadOptions: ThreadOptions;
  prompt: string | AsyncIterable<unknown>;
  /** callboard's run-level abort signal, forwarded into the internal controller. */
  externalSignal?: AbortSignal;
  /**
   * Absolute path of the temp `model_instructions_file` the optionsAdapter wrote
   * for this run's system prompt. The Codex CLI reads it when the subprocess
   * spawns, so it must outlive the synchronous `query()` — this query deletes it
   * (and its enclosing temp dir) once the run finishes or is aborted. Omitted
   * when the run has no system prompt.
   */
  instructionsFilePath?: string;
  /**
   * Live tool-server handles backing this run's `config.mcp_servers` entries
   * (built by `CodexAdapter.buildToolServer`, collected by the optionsAdapter).
   * Each owns a listening socket + temp dir; this query closes them once the run
   * ends by any path, the same way it reaps the instructions file. Empty/omitted
   * when the run carries no callboard tools.
   */
  toolServerHandles?: CodexToolServerHandle[];
  /**
   * What the run asked for (model, client version, binary override) — used only
   * to word a model-not-found failure so it says which model, from where, and
   * what to do about it. See modelNotFound.ts.
   */
  errorContext?: CodexModelNotFoundContext;
  /** Cached Codex model catalog surfaced via {@link supportedModels}. */
  models: () => Promise<Array<{ value: string; displayName: string; description: string }>>;
}

export class CodexAgentQuery implements AgentQuery {
  private readonly abortController = new AbortController();
  private aborted = false;
  private instructionsCleaned = false;
  private toolServersClosed = false;
  private promptImagesCleaned = false;
  private readonly promptImageTempDirs: string[] = [];

  constructor(private readonly params: CodexQueryParams) {
    const external = params.externalSignal;
    if (external) {
      if (external.aborted) {
        this.abortController.abort();
      } else {
        external.addEventListener("abort", () => this.abortController.abort(), { once: true });
      }
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return this.iterate()[Symbol.asyncIterator]();
  }

  private async *iterate(): AsyncIterable<AgentEvent> {
    const { resumeId, threadOptions } = this.params;
    const signal = this.abortController.signal;
    log.debug(`iterate() start — resumeId=${resumeId ?? "(new thread)"}, cwd=${threadOptions.workingDirectory ?? "(default)"}`);

    // This run's claim on the thread (see threadWriter.ts). `released` settles
    // once no `codex exec` this run spawned is alive: when the stream of the
    // attempt that ran has drained, and in any case when this generator ends
    // (every child it spawned has been drained by then). Registered before
    // waiting, so a run started after this one queues behind it rather than
    // behind the run this one is waiting for.
    //
    // The registered entry also waits for that previous run. Otherwise a run
    // aborted while waiting (A running, B interrupts it, C interrupts B before
    // A has exited) would release at once, and C would resume while A still
    // holds the thread. The inheritance is bounded by the same timeout as the
    // wait, from registration: a predecessor whose stream never ends costs the
    // run right after it one timeout, and no later run anything.
    let releaseWriter!: () => void;
    const released = new Promise<void>((resolve) => (releaseWriter = resolve));
    const previousWriter = resumeId ? currentThreadWriter(resumeId) : undefined;
    if (resumeId) {
      const inherited = previousWriter ? settleWithin(previousWriter, CODEX_THREAD_WRITER_TIMING.releaseWaitMs) : undefined;
      registerThreadWriter(resumeId, inherited ? Promise.all([released, inherited]).then(() => undefined) : released);
    }

    // The temp model_instructions_file must survive until the CLI subprocess has
    // spawned and read it; the safest moment to remove it is once the run ends,
    // by any path (normal completion, early abort, or a thrown error) — so the
    // whole body runs under a finally that cleans it up.
    try {
      // Resolve the prompt to a Codex Input. A streaming prompt is drained here
      // (it can be async), so the heavy lifting stays off the synchronous
      // query() path.
      let input: Input;
      try {
        input = await resolveCodexInput(this.params.prompt, { tempDirs: this.promptImageTempDirs });
      } catch (err) {
        log.error(`prompt resolution failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }

      // close() may have fired during prompt resolution — don't spawn a turn
      // we'd immediately have to kill.
      if (this.aborted || signal.aborted) {
        log.debug("iterate() aborted before turn start");
        return;
      }

      // The previous run on this thread (typically the one a follow-up message
      // just interrupted) may still be shutting down and holding the thread.
      if (previousWriter) {
        const started = Date.now();
        const outcome = await waitBounded(previousWriter, CODEX_THREAD_WRITER_TIMING.releaseWaitMs, signal);
        if (outcome === "aborted") {
          log.debug("iterate() aborted while waiting for the previous run on the thread");
          return;
        }
        if (outcome === "timeout") log.warn(`previous Codex run on thread ${resumeId} still running after ${Date.now() - started}ms; resuming anyway`);
        else log.debug(`previous Codex run on thread ${resumeId} exited after ${Date.now() - started}ms`);
      }

      yield* this.withCompactionEvents(this.runAttempts(input, releaseWriter), (threadId) => {
        // A new thread's id is known only now. The run that resumes it next is
        // started after callboard has seen this id, so it will find this entry.
        if (!resumeId) registerThreadWriter(threadId, released);
      });
      log.debug("iterate() finished");
    } finally {
      releaseWriter();
      this.cleanupPromptImages();
      this.cleanupInstructionsFile();
      await this.closeToolServers();
    }
  }

  /**
   * Spawn the turn, and spawn it again if the CLI refuses to resume a thread
   * another process still holds.
   *
   * Spawning is lazy in the SDK: `codex exec` starts on the first read of the
   * stream `runStreamed` returns, which is translateCodexEvents' first pull
   * here, and the stream ends only after that child has exited. Every stream
   * read below is one this run goes on to consume; none is read just to
   * drain it.
   *
   * Only a refusal of one exact shape is retried: a resume whose stream ended
   * having emitted no event at all, by throwing the writer conflict. That is
   * the CLI exiting at thread/resume, which comes before `thread.started` and
   * before turn/start submits the prompt, so the refused attempt recorded
   * nothing and a retry cannot deliver the prompt twice. (Checked against the
   * real CLI: a refused prompt is in no rollout.) A conflict after any event,
   * or on a new thread, goes out as the error it is.
   *
   * Runs inside the compaction pump, so the rollout tail is already watching
   * while it waits.
   */
  private async *runAttempts(input: Input, releaseWriter: () => void): AsyncIterable<AgentEvent> {
    const { codex, resumeId, threadOptions } = this.params;
    const signal = this.abortController.signal;
    for (let attempt = 0; ; attempt++) {
      const thread = resumeId ? codex.resumeThread(resumeId, threadOptions) : codex.startThread(threadOptions);
      log.debug(`iterate() runStreamed — resumeId=${resumeId ?? "(new)"}, attempt=${attempt + 1}`);
      const { events } = await thread.runStreamed(input, { signal });

      // Nothing has been spawned yet: the SDK's `runStreamed` only hands back
      // its generator, and `codex exec` starts on the first read. So an abort
      // here leaves no child behind, and the stream must not be read (that
      // would start one just to kill it).
      if (this.aborted || signal.aborted) {
        log.debug("iterate() aborted after runStreamed");
        return;
      }

      const attemptState = { refused: false };
      const guarded = refusedResumeGuard(events, resumeId !== null, attemptState);
      // The SDK stream ends only after the child has exited, so its drain is
      // the moment the thread is free — reported even if the consumer has
      // stopped reading, since the pump drives this to the end regardless.
      yield* translateCodexEvents(
        onDrained(guarded, () => {
          if (!attemptState.refused) releaseWriter();
        }),
        this.params.errorContext,
      );
      if (!attemptState.refused) return;

      if (this.aborted || signal.aborted) return;
      const delay = CODEX_THREAD_WRITER_TIMING.retryDelaysMs[attempt];
      if (delay === undefined) {
        log.warn(`resume of thread ${resumeId} refused: the thread still has an active writer after ${attempt + 1} attempt(s); giving up`);
        releaseWriter();
        yield { type: "result", status: "error", reason: CODEX_THREAD_BUSY_MESSAGE };
        return;
      }
      log.warn(`resume of thread ${resumeId} refused: the thread still has an active writer (attempt ${attempt + 1}); retrying in ${delay}ms`);
      if ((await waitBounded(null, delay, signal)) === "aborted") return;
    }
  }

  /**
   * Merge the public event stream with compactions tailed from the run's
   * rollout, which the public stream does not report at all (see
   * {@link RolloutTail}).
   *
   * A plain "drain the queue between source events" interleave would defeat the
   * purpose: the whole symptom being fixed is a run that emits *nothing* on the
   * public lane for minutes at a time, so the compaction has to be able to
   * arrive while the source iterator is parked. Hence the pump/queue split —
   * the source is drained by a background task and both producers wake a single
   * consumer.
   *
   * The tail is started from the thread id (known upfront when resuming,
   * otherwise from `session_started`) and stopped in a `finally`, so normal
   * completion, a thrown error, and an abort all tear it down.
   */
  private async *withCompactionEvents(source: AsyncIterable<AgentEvent>, onThreadId?: (threadId: string) => void): AsyncIterable<AgentEvent> {
    const queue: AgentEvent[] = [];
    let notify: (() => void) | null = null;
    let pendingWake = false;

    // Latching wake: if nothing is parked yet, remember the signal instead of
    // dropping it. Without the latch a push landing between the `done` check
    // and the `await` would be lost and the consumer would hang forever.
    const wake = (): void => {
      const resume = notify;
      notify = null;
      if (resume) resume();
      else pendingWake = true;
    };

    // A ref rather than a bare `let`: the only assignment happens inside
    // `startTail`, which TS's control-flow analysis cannot see, so a plain
    // binding narrows to `null` (and then `never`) by the time `finally` runs.
    const tail: { current: RolloutTail | null } = { current: null };
    const startTail = (threadId: string): void => {
      if (tail.current || !threadId) return;
      tail.current = new RolloutTail(threadId, {
        onCompaction: (compaction) => {
          log.debug(`rollout compaction ${compaction.id} (window=${compaction.contextWindow ?? "unknown"})`);
          queue.push({ type: "compaction_boundary" });
          wake();
        },
      });
      tail.current.start();
    };

    // A resumed turn appends to an existing rollout whose id we already know,
    // so the tail can start before the first event arrives.
    if (this.params.resumeId) startTail(this.params.resumeId);

    let done = false;
    let failure: unknown = null;
    const pump = (async () => {
      try {
        for await (const event of source) {
          if (event.type === "session_started") {
            onThreadId?.(event.sessionId);
            startTail(event.sessionId);
          }
          queue.push(event);
          wake();
        }
      } catch (err) {
        failure = err;
      } finally {
        done = true;
        wake();
      }
    })();

    try {
      for (;;) {
        while (queue.length > 0) yield queue.shift() as AgentEvent;
        if (done) break;
        await new Promise<void>((resolve) => {
          if (pendingWake) {
            pendingWake = false;
            resolve();
            return;
          }
          notify = resolve;
        });
      }
      // Surface a source failure with the same semantics as yielding it
      // directly: translateCodexEvents re-throws aborts for the service layer.
      if (failure) throw failure;
    } finally {
      tail.current?.stop();
      // The pump only rejects via `failure`, but await it so the task is
      // settled before the generator returns and cannot outlive the run.
      await pump.catch(() => {});
    }
  }

  /**
   * Remove temp files created while translating inline base64 image blocks into
   * Codex `local_image` inputs. The Codex CLI reads those paths when
   * `runStreamed()` starts, so they must live until the run finishes/aborts.
   */
  private cleanupPromptImages(): void {
    if (this.promptImagesCleaned) return;
    this.promptImagesCleaned = true;
    for (const dir of this.promptImageTempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        log.warn(`failed to clean up prompt image temp dir ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Remove the temp `model_instructions_file` (and its enclosing `mkdtemp`
   * directory) once the run no longer needs it. Idempotent and best-effort: a
   * second call is a no-op, and a removal error is logged, not thrown — a leaked
   * temp file must never surface as a run failure.
   */
  private cleanupInstructionsFile(): void {
    const path = this.params.instructionsFilePath;
    if (!path || this.instructionsCleaned) return;
    this.instructionsCleaned = true;
    try {
      // The optionsAdapter writes the file inside a dedicated mkdtemp dir, so
      // removing the dir takes the file with it and leaves nothing behind.
      rmSync(dirname(path), { recursive: true, force: true });
      log.debug(`cleaned up instructions temp dir for ${path}`);
    } catch (err) {
      log.warn(`failed to clean up instructions temp file ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Close every tool-server handle (stop its listening socket, remove its temp
   * dir). Idempotent and best-effort: closes run concurrently and a failure is
   * swallowed inside the handle, so a leaked socket never surfaces as a run
   * failure. Mirrors {@link cleanupInstructionsFile}'s once-only guard so the
   * double call from iterate()'s finally + close() is a no-op.
   */
  private async closeToolServers(): Promise<void> {
    const handles = this.params.toolServerHandles;
    if (!handles || handles.length === 0 || this.toolServersClosed) return;
    this.toolServersClosed = true;
    await Promise.all(handles.map((h) => h.close()));
    log.debug(`closed ${handles.length} tool server(s)`);
  }

  async accountInfo(): Promise<Record<string, unknown> | null> {
    // The Codex SDK exposes no account/auth introspection surface. Auth lives
    // in $CODEX_HOME/auth.json and is owned by the CLI; callboard reads it
    // directly for the system-info "configured" check (later slice), not here.
    return null;
  }

  async supportedModels(): Promise<Array<{ value: string; displayName: string; description: string }>> {
    return this.params.models();
  }

  async close(): Promise<void> {
    log.debug(`close() — aborting (issue #5494: no native abort, kill subprocess via signal)`);
    this.aborted = true;
    this.abortController.abort();
    // close() may fire before iterate() ever runs (caller aborts immediately) —
    // its finally would then never reap the temp file / sockets, so clean up here
    // too. The guards make the double-call from iterate()'s finally a no-op.
    this.cleanupInstructionsFile();
    this.cleanupPromptImages();
    await this.closeToolServers();
  }
}

/**
 * `events`, except that a resume refused with the writer conflict before it
 * emitted anything ends quietly with `state.refused` set, instead of throwing
 * the CLI's stderr into the translator (which would log it and show it).
 * Every other failure, and the conflict after any event, is thrown as before.
 */
async function* refusedResumeGuard(events: AsyncIterable<ThreadEvent>, isResume: boolean, state: { refused: boolean }): AsyncIterable<ThreadEvent> {
  let emitted = false;
  try {
    for await (const event of events) {
      emitted = true;
      yield event;
    }
  } catch (err) {
    if (isResume && !emitted && isThreadWriterConflict(err)) {
      state.refused = true;
      return;
    }
    throw err;
  }
}

/**
 * `source`, calling `done` once it has ended by any path. The SDK's generator
 * ends only after the `codex exec` child has exited, so for the SDK stream this
 * is "the process is gone". The run's pump drives it to the end (it never
 * stops early), so this fires even if the consumer stops reading.
 */
async function* onDrained<T>(source: AsyncIterable<T>, done: () => void): AsyncIterable<T> {
  try {
    yield* source;
  } finally {
    done();
  }
}

/**
 * Drain an adapter prompt to a Codex {@link Input}. A plain string passes
 * through; a streaming prompt (the Claude SDK's `AsyncIterable<SDKUserMessage>`,
 * which claude.ts uses for multimodal input and when MCP servers are present)
 * is collected into Codex's input shape. Text blocks become `text` inputs;
 * inline base64 image blocks are materialized to temp files and passed as
 * `local_image` inputs because the Codex SDK accepts images by local path.
 */
export async function resolveCodexInput(prompt: string | AsyncIterable<unknown>, opts: { tempDirs?: string[] } = {}): Promise<Input> {
  if (typeof prompt === "string") return prompt;

  const parts: string[] = [];
  const items: UserInput[] = [];
  let hasImages = false;
  let droppedNonTextBlocks = 0;

  const pushText = (text: string): void => {
    if (!text) return;
    parts.push(text);
    items.push({ type: "text", text });
  };

  for await (const message of prompt) {
    const content = (message as { message?: { content?: unknown } }).message?.content;
    if (typeof content === "string") {
      pushText(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
          pushText(String((block as { text?: unknown }).text ?? ""));
        } else if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
          const imageInput = materializeCodexImage(block, opts.tempDirs);
          if (imageInput) {
            hasImages = true;
            items.push(imageInput);
          } else {
            droppedNonTextBlocks++;
          }
        } else {
          droppedNonTextBlocks++;
        }
      }
    }
  }
  if (droppedNonTextBlocks > 0) {
    log.warn(`resolveCodexInput dropped ${droppedNonTextBlocks} unsupported non-text block(s)`);
  }
  return hasImages ? items : parts.join("\n");
}

function materializeCodexImage(block: unknown, tempDirs?: string[]): UserInput | null {
  const source = (block as { source?: unknown }).source;
  if (!source || typeof source !== "object") return null;

  const typed = source as { type?: unknown; media_type?: unknown; data?: unknown; path?: unknown };
  if (typed.type === "path" && typeof typed.path === "string" && existsSync(typed.path)) {
    return { type: "local_image", path: typed.path };
  }

  if (typed.type !== "base64" || typeof typed.data !== "string") {
    // Codex SDK supports local image paths. Remote URL images would need a
    // fetch/cache step; callboard's upload path provides base64 blocks.
    return null;
  }

  const mimeType = typeof typed.media_type === "string" ? typed.media_type : "application/octet-stream";
  const dir = mkdtempSync(join(tmpdir(), "callboard-codex-image-"));
  const filePath = join(dir, `image${extensionForMimeType(mimeType)}`);
  writeFileSync(filePath, Buffer.from(typed.data, "base64"));
  tempDirs?.push(dir);
  return { type: "local_image", path: filePath };
}

function extensionForMimeType(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".bin";
  }
}
