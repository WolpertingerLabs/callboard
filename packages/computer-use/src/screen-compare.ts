/**
 * The host side of pixel-worker.ts: two-step comparisons, so the slow part of
 * a screen check happens BEFORE the final capture rather than between it and
 * the input. `prepare` decodes the approved frame and a first capture while
 * the service waits to take the final one; `finish` then decodes only the
 * final capture and compares. Every failure — a capture that will not decode,
 * a worker that died — is a mismatch, never an error to retry.
 */
import { Worker } from "node:worker_threads";
import type { MotionMask } from "./pixels.js";

export interface ComparisonResult {
  match: boolean;
  reason?: string;
  /** The cells seen moving (the first capture against the final one, plus any mask passed in). */
  mask?: MotionMask;
}

export class ScreenComparer {
  private worker?: Worker;
  /** Set by {@link dispose}: no worker starts again, every later call fails as a mismatch. */
  private disposed = false;
  private calls = new Map<number, (reply: Record<string, unknown>) => void>();
  private nextCall = 0;
  private nextJob = 0;
  private start(): Worker {
    if (this.disposed) throw new Error("disposed");
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./pixel-worker.js", import.meta.url));
    worker.unref();
    const failAll = () => {
      if (this.worker === worker) this.worker = undefined;
      for (const resolve of this.calls.values()) resolve({ ok: false });
      this.calls.clear();
    };
    worker.on("message", (reply: { call: number }) => {
      const resolve = this.calls.get(reply.call);
      this.calls.delete(reply.call);
      resolve?.(reply as Record<string, unknown>);
    });
    worker.on("error", failAll);
    worker.on("exit", failAll);
    this.worker = worker;
    return worker;
  }
  private call(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const call = ++this.nextCall;
      this.calls.set(call, resolve);
      try {
        this.start().postMessage({ ...message, call });
      } catch {
        this.calls.delete(call);
        resolve({ ok: false });
      }
    });
  }
  /** Start a comparison: the approved frame and a first capture, decoded now. Resolves to a job id, or undefined if either cannot be decoded. */
  async prepare(approved: string, first: string, width: number, height: number, pinFinal?: string): Promise<number | undefined> {
    const job = ++this.nextJob;
    const reply = await this.call({ op: "prepare", job, approved, first, width, height, ...(pinFinal !== undefined ? { pinFinal } : {}) });
    return reply.ok === true ? job : undefined;
  }
  /** Finish one: decode the final capture and compare it with the approved frame. */
  async finish(
    job: number,
    final: string,
    points: readonly { x: number; y: number }[],
    mask: MotionMask | undefined,
    identity: boolean,
  ): Promise<ComparisonResult> {
    const reply = await this.call({ op: "finish", job, final, points, mask, identity });
    if (reply.ok !== true) return { match: false };
    return {
      match: reply.match === true,
      ...(typeof reply.reason === "string" ? { reason: reply.reason } : {}),
      ...(reply.mask instanceof Uint8Array ? { mask: reply.mask } : {}),
    };
  }
  drop(job: number): void {
    void this.call({ op: "drop", job });
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate();
  }
}
