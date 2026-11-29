/**
 * Approval tokens: the proof that a decision on a job's approval gate came
 * from the logged-in operator's browser, for the exact gate instance they saw.
 *
 * A token is `<issuedAt>.<mac>`, where the MAC is HMAC-SHA256 under a key that
 * lives only in this process's memory, over the run id, the step id and the
 * gate's `gateId` (minted fresh each time the run enters an approval step and
 * cleared when it is decided). So a token:
 *
 * - is never stored: not in the run file, not over SSE, not in tool output.
 *   It is computed on demand for a cookie-session `GET` of the run;
 * - only fits one gate instance: another run, another step, or the same step
 *   re-entered later (a new `gateId`) does not verify;
 * - is single-use: deciding the gate clears its `gateId`, so a replay finds
 *   either no gate or a different one;
 * - expires {@link APPROVAL_TOKEN_TTL_MS} after issue, and on every restart
 *   (a new key). The browser just fetches the run again for a fresh one.
 *
 * Who may ask for one, and who may present it, is decided by the jobs route
 * (cookie session, same origin). This module only binds and verifies.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { JobRun } from "shared";

export const APPROVAL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

let key = randomBytes(32);

function mac(runId: string, stepId: string, gateId: string, issuedAt: number): Buffer {
  return createHmac("sha256", key).update(`job-approval\0${runId}\0${stepId}\0${gateId}\0${issuedAt}`).digest();
}

/** The open gate a token would bind to, if the run is waiting at one. */
function openGate(run: JobRun): { stepId: string; gateId: string } | undefined {
  if (run.status !== "waiting_approval") return undefined;
  const stepId = run.activeStep?.stepId;
  const gateId = run.activeStep?.approvalGate?.gateId;
  if (!stepId || !gateId || stepId !== run.currentStepId) return undefined;
  return { stepId, gateId };
}

/** A fresh token for the run's open gate, or undefined when none is open. */
export function issueApprovalToken(run: JobRun, now = Date.now()): string | undefined {
  const gate = openGate(run);
  if (!gate) return undefined;
  return `${now}.${mac(run.runId, gate.stepId, gate.gateId, now).toString("base64url")}`;
}

export type ApprovalTokenCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "no_open_gate" | "mismatch" | "expired" };

/** Does `token` prove a decision on the run's currently open gate? Constant-time on the MAC. */
export function verifyApprovalToken(run: JobRun, token: unknown, now = Date.now()): ApprovalTokenCheck {
  if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" };
  const m = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return { ok: false, reason: "malformed" };
  const gate = openGate(run);
  if (!gate) return { ok: false, reason: "no_open_gate" };
  const issuedAt = Number(m[1]);
  const presented = Buffer.from(m[2], "base64url");
  const expected = mac(run.runId, gate.stepId, gate.gateId, issuedAt);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return { ok: false, reason: "mismatch" };
  // Checked after the MAC, so an unauthenticated issue time decides nothing.
  if (issuedAt > now + 60_000 || now - issuedAt > APPROVAL_TOKEN_TTL_MS) return { ok: false, reason: "expired" };
  return { ok: true };
}

/** Tests only: what a daemon restart does to outstanding tokens. */
export function rotateApprovalTokenKeyForTesting(): void {
  key = randomBytes(32);
}
