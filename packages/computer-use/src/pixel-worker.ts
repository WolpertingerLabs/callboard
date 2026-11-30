/**
 * Decodes and compares screen captures off the host's event loop (see
 * screen-compare.ts). Driver bytes are untrusted; the decoder's limits apply
 * here as everywhere, and every capture must have the dimensions of the frame
 * it is compared with before anything is inflated.
 */
import { parentPort } from "node:worker_threads";
import { compareScreens, decodePng, lumaGrid, motionMask, unionMask, type DecodedImage, type LumaGrid } from "./pixels.js";

interface Job {
  approved: DecodedImage;
  approvedGrid: LumaGrid;
  firstGrid: LumaGrid;
  pinFinal?: DecodedImage;
}
const jobs = new Map<number, Job>();
const decode = (b64: string, width: number, height: number) => decodePng(Buffer.from(b64, "base64"), { width, height });

parentPort!.on("message", (message: { op: string; call: number; job: number; [k: string]: unknown }) => {
  const { op, call, job } = message;
  try {
    if (op === "prepare") {
      const { approved, first, pinFinal, width, height } = message as unknown as {
        approved: string;
        first: string;
        pinFinal?: string;
        width: number;
        height: number;
      };
      const a = decode(approved, width, height);
      const f = a && decode(first, width, height);
      const p = pinFinal === undefined ? undefined : decode(pinFinal, width, height);
      if (!a || !f || (pinFinal !== undefined && !p)) return parentPort!.postMessage({ call, ok: false });
      jobs.set(job, { approved: a, approvedGrid: lumaGrid(a), firstGrid: lumaGrid(f), ...(p ? { pinFinal: p } : {}) });
      return parentPort!.postMessage({ call, ok: true });
    }
    if (op === "finish") {
      const state = jobs.get(job);
      jobs.delete(job);
      const { final, points, mask, identity } = message as unknown as {
        final: string;
        points: { x: number; y: number }[];
        mask?: Uint8Array;
        identity: boolean;
      };
      const f = state && decode(final, state.approved.width, state.approved.height);
      if (!state || !f) return parentPort!.postMessage({ call, ok: true, match: false });
      const finalGrid = lumaGrid(f);
      // Moving now is left to identity; moving only when pinned is compared with the pin's last capture.
      const moving = motionMask(state.firstGrid, finalGrid);
      const verdict = compareScreens(state.approved, f, points, {
        mask: moving,
        ...(mask ? { pinMask: mask } : {}),
        ...(state.pinFinal ? { pinFinal: state.pinFinal } : {}),
        identity,
        beforeGrid: state.approvedGrid,
        afterGrid: finalGrid,
      });
      return parentPort!.postMessage({ call, ok: true, match: verdict.match, reason: verdict.reason, mask: unionMask(moving, mask) });
    }
    if (op === "drop") {
      jobs.delete(job);
      return parentPort!.postMessage({ call, ok: true });
    }
    parentPort!.postMessage({ call, ok: false });
  } catch {
    jobs.delete(job);
    parentPort!.postMessage({ call, ok: false });
  }
});
