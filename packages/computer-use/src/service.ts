import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ComputerUseError,
  FRAME_EXPIRED,
  type Action,
  type ActionRequest,
  type Authorizer,
  type DriverSession,
  type Frame,
  type Lease,
  type LeaseRef,
  type Observation,
  type OpenOptions,
  type Operation,
  type Principal,
  type Probe,
  type ServiceEvent,
  type ServiceOptions,
  type SessionRef,
  type SessionStatus,
  type Target,
} from "./contracts.js";
import { actionSchema, leaseShape, refShape, frameShape } from "./validation.js";
import { setTimeout as delay } from "node:timers/promises";
import type { MotionMask } from "./pixels.js";
import { ScreenComparer } from "./screen-compare.js";

const domains = new Map<string, string>();
/** Lock domains still held by a retired session whose driver call has not settled. */
const settling = new Set<string>();
const principalSchema = z.object({ ownerId: z.string().min(1).max(256), actorId: z.string().min(1).max(256), role: z.enum(["agent", "human"]) }).strict();
function identity(p: Principal): Readonly<Principal> {
  return Object.freeze(principalSchema.parse(p));
}
function fail(code: ConstructorParameters<typeof ComputerUseError>[0]): never {
  throw new ComputerUseError(code);
}
/**
 * Errors inside a bounded driver call that leave the driver's physical state
 * uncertain: the session is fenced `failed` and cleaned up. Every other code is
 * a request rejected by policy or validation, before or instead of dispatch,
 * and must leave the session usable — an out-of-bounds click is not a reason
 * to close the browser. Unknown throwables become `driver_error`, so they fence.
 */
const FENCING_CODES = new Set<ComputerUseError["code"]>(["timeout", "cancelled", "driver_error", "stopped"]);
interface Session {
  id: string;
  target: Target;
  owner: string;
  original: Readonly<Principal>;
  controller: Readonly<Principal>;
  generation: number;
  leaseId: string;
  state: SessionStatus["state"];
  expiresAt: number;
  abort: AbortController;
  /** The driver as the session's own work sees it: every call refused once {@link Session.retired}. */
  driver?: DriverSession;
  /** The driver itself, which only cleanup calls once the session is retired. */
  raw?: DriverSession;
  /**
   * Set by cleanup before it tears the driver down. A driver call stranded
   * past the abort grace (it ignored its signal) may still settle later; when
   * it does, whatever it goes on to do through {@link Session.driver} is
   * refused, so it cannot use a driver that cleanup is closing or has closed.
   */
  retired?: boolean;
  tail: Promise<void>;
  pending: number;
  seen: Set<string>;
  revision: number;
  frame?: ActionableFrame;
  timer?: NodeJS.Timeout;
  reaper?: NodeJS.Timeout;
  cleanup?: Promise<void>;
  inflight?: Promise<unknown>;
  /** The lock this session holds: the driver's domain, plus the session id for a `lockScope: "session"` driver. */
  lock?: string;
  variant?: string;
}
/** The capture an agent may act on, and what the service keeps of it to re-check the screen before an approved action. */
interface ActionableFrame {
  id: string;
  revision: number;
  generation: number;
  actorId: string;
  role: Principal["role"];
  width: number;
  height: number;
  /** When the service received it: the age bound of `verifyScreen` runs from here, not from the driver's clock. */
  observedAt: number;
  mimeType: string;
  /** The capture itself (base64), the reference a `verifyScreen` re-capture is compared with. */
  data: string;
  /** Service-internal; never returned, emitted or logged. */
  fingerprint?: string;
  /** The driver's reference to what it kept of this capture, for hitTest. Service-internal. */
  captureId?: string;
  /** What {@link ComputerUseService.pinAction} recorded for one exact action aimed at this frame. */
  pin?: {
    id: string;
    action: string;
    ids?: string[];
    mask?: MotionMask;
    /** The pin's last capture, which a box moving then but still at verify time is compared with. */
    finalData?: string;
  };
}
/**
 * How long apart the two captures of a screen check are: long enough to see
 * a video or animation move, so it is left out of the comparison instead of
 * refusing every action on the page.
 */
const MOTION_INTERVAL_MS = 200;
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
/** The input points of an action, whose surroundings must match. `undefined`: the action puts no input on a control and is not compared. */
function inputPoints(a: Action): { x: number; y: number }[] | undefined {
  switch (a.type) {
    case "click":
    case "move":
      return [{ x: a.x, y: a.y }];
    case "drag":
      return [
        { x: a.x, y: a.y },
        { x: a.toX, y: a.toY },
      ];
    case "scroll":
    case "type":
    case "key":
      return [];
    case "wait":
    case "navigate":
      return undefined;
  }
}
const VARIANT = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;
/** `p` settled either way, never rejecting. */
const quiet = (p: Promise<unknown> | undefined): Promise<void> =>
  p
    ? p.then(
        () => {},
        () => {},
      )
    : Promise.resolve();
/** Single authoritative service; transports bind identities, never accept them in input schemas. */
export class ComputerUseService {
  private targets = new Map<string, Target>();
  private sessions = new Map<string, Session>();
  private listeners = new Set<{ owner: string; fn: (event: Readonly<ServiceEvent>) => void }>();
  private authorize: Authorizer;
  private timeout: number;
  private maxQueue: number;
  private ttl: number;
  private maxTtl: number;
  private maxSessions: number;
  private retention: number;
  private maxFrameAge: number;
  private abortGrace: number;
  private comparer = new ScreenComparer();
  private verifiableCaptures: NonNullable<ServiceOptions["verifiableCaptures"]>;
  private disposed = false;
  constructor(options: ServiceOptions = {}) {
    this.authorize = options.authorize ?? (() => "deny");
    this.timeout = z
      .number()
      .int()
      .min(100)
      .max(120000)
      .parse(options.actionTimeoutMs ?? 30000);
    this.maxQueue = z
      .number()
      .int()
      .min(1)
      .max(64)
      .parse(options.maxQueue ?? 16);
    this.ttl = z
      .number()
      .int()
      .min(100)
      .max(7200000)
      .parse(options.sessionTtlMs ?? 900000);
    this.maxTtl = z
      .number()
      .int()
      .min(this.ttl)
      .max(86400000)
      .parse(options.maxSessionTtlMs ?? this.ttl);
    this.maxSessions = z
      .number()
      .int()
      .min(1)
      .max(1024)
      .parse(options.maxSessions ?? 16);
    this.retention = z
      .number()
      .int()
      .min(0)
      .max(3600000)
      .parse(options.terminalRetentionMs ?? 60000);
    this.maxFrameAge = z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .parse(options.verifiedFrameMaxAgeMs ?? 300000);
    this.abortGrace = z
      .number()
      .int()
      .min(10)
      .max(60000)
      .parse(options.abortGraceMs ?? 2000);
    this.verifiableCaptures = options.verifiableCaptures ?? (() => false);
    for (const t of options.targets ?? []) {
      if (
        !t.id ||
        this.targets.has(t.id) ||
        !["browser", "native-desktop"].includes(t.driver.kind) ||
        (t.driver.kind === "native-desktop" && !t.driver.lockDomain)
      )
        fail("invalid_request");
      this.targets.set(
        t.id,
        Object.freeze({
          id: t.id,
          enabled: t.enabled,
          driver: Object.freeze({
            kind: t.driver.kind,
            lockDomain: t.driver.lockDomain,
            lockScope: t.driver.lockScope === "session" ? "session" : "driver",
            supportsVariants: t.driver.supportsVariants === true,
            probe: t.driver.probe.bind(t.driver),
            open: t.driver.open.bind(t.driver),
          }),
        }),
      );
    }
  }
  private target(id: string): Target {
    if (this.disposed) fail("disposed");
    const t = this.targets.get(id);
    if (!t) fail("not_found");
    return t;
  }
  private async allowed(p: Readonly<Principal>, operation: Operation, t: Target, s?: Session): Promise<void> {
    if (!t.enabled) fail("denied");
    let decision;
    let timer: NodeJS.Timeout | undefined;
    try {
      decision = await Promise.race([
        Promise.resolve().then(() =>
          this.authorize(
            Object.freeze({ principal: p, operation, targetId: t.id, kind: t.driver.kind, ...(s ? { sessionId: s.id, generation: s.generation } : {}) }),
          ),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ComputerUseError("denied")), this.timeout);
        }),
      ]);
    } catch {
      fail("denied");
    } finally {
      clearTimeout(timer);
    }
    if (decision === "ask") fail("approval_required");
    if (decision !== "allow") fail("denied");
  }
  private own(p: Readonly<Principal>, id: string): Session {
    const s = this.sessions.get(id);
    if (!s || s.owner !== p.ownerId) fail("not_found");
    return s;
  }
  private check(s: Session, ref: SessionRef): void {
    if (this.disposed) fail("disposed");
    if (s.state === "revoked") fail("revoked");
    if (s.state !== "ready" && s.state !== "starting") fail("stopped");
    if (Date.now() >= s.expiresAt) {
      this.fence(s, "stopped");
      void this.cleanup(s);
      fail("stopped");
    }
    if (ref.generation !== s.generation) fail("stale_generation");
  }
  private lease(s: Session, p: Readonly<Principal>, ref: LeaseRef): void {
    this.check(s, ref);
    if (s.state !== "ready" || s.leaseId !== ref.leaseId || s.controller.actorId !== p.actorId || s.controller.role !== p.role) fail("lease_conflict");
  }
  private observer(s: Session, p: Readonly<Principal>): void {
    // Generation is public status, not permission to see a human's private screen.
    // Also deny during handoff, before the new controller is installed.
    if (s.state !== "ready" || (p.role === "agent" && s.controller.role === "human")) fail("lease_conflict");
  }
  private snapshot(s: Session): SessionStatus {
    return {
      sessionId: s.id,
      generation: s.generation,
      targetId: s.target.id,
      kind: s.target.driver.kind,
      state: s.state,
      controller: s.state === "ready" ? s.controller.role : "none",
      expiresAt: s.expiresAt,
      ...(s.variant ? { variant: s.variant } : {}),
    };
  }
  private grant(s: Session): Lease {
    return { ...this.snapshot(s), leaseId: s.leaseId };
  }
  private emit(s: Session, type: ServiceEvent["type"]): void {
    const e = Object.freeze({ sessionId: s.id, generation: s.generation, type, at: Date.now() });
    for (const l of this.listeners)
      if (l.owner === s.owner) {
        try {
          l.fn(e);
        } catch {
          /* Host listener cannot break fencing. */
        }
      }
  }
  private fence(s: Session, state: SessionStatus["state"]): void {
    s.generation++;
    s.state = state;
    this.invalidateFrame(s);
    s.abort.abort();
    clearTimeout(s.timer);
    this.emit(s, state === "revoked" ? "revoked" : state === "failed" ? "failed" : "stopped");
  }
  private invalidateFrame(s: Session): void {
    s.revision++;
    s.frame = undefined;
  }
  /**
   * Synchronous preflight for host approvals; act repeats this after async
   * policy at dequeue. With `verifyScreen` it also refuses a frame older than
   * `verifiedFrameMaxAgeMs` (`stale_frame`, message {@link FRAME_EXPIRED}).
   * It is metadata only: whether the screen still matches is checked by `act`
   * with `verifyScreen`, against a fresh capture.
   */
  assertFrame(principal: Principal, ref: SessionRef & { frameId: string }, options: { verifyScreen?: boolean } = {}): void {
    const p = identity(principal);
    const parsed = z
      .object({ ...refShape, ...frameShape })
      .strict()
      .parse(ref);
    const s = this.own(p, parsed.sessionId);
    this.check(s, parsed);
    const f = s.frame;
    if (
      !f ||
      f.id !== parsed.frameId ||
      f.revision !== s.revision ||
      f.generation !== s.generation ||
      f.actorId !== p.actorId ||
      f.role !== p.role ||
      s.controller.actorId !== p.actorId ||
      s.controller.role !== p.role
    )
      fail("stale_frame");
    if (options.verifyScreen === true && Date.now() - f.observedAt >= this.maxFrameAge) throw new ComputerUseError("stale_frame", FRAME_EXPIRED);
  }
  /**
   * The screen check, inside the session's queue: is the screen still the one
   * `approved` was? Run when an action is pinned and again immediately before
   * an approved action is dispatched. On any mismatch the frame is consumed
   * (it is known stale) and this throws `stale_frame`; anything it cannot
   * compare is a mismatch.
   *
   * Ordered cheapest first and slowest away from the input: the fingerprint
   * and what is under each point (no decoding) before any pixels; the approved
   * frame and a first capture decoded, off the event loop, while it waits to
   * take the final one; then only the final capture to decode, and the hit
   * test once more, last, right before the input.
   */
  private async screenCheck(
    s: Session,
    approved: ActionableFrame,
    points: readonly { x: number; y: number }[],
    signal: AbortSignal,
    pin?: ActionableFrame["pin"],
  ): Promise<{ ids?: string[]; mask?: MotionMask; finalData: string }> {
    const driver = s.driver!;
    const refuse = (): never => {
      if (s.frame === approved) this.invalidateFrame(s);
      fail("stale_frame");
    };
    const same = (f: Frame) =>
      s.frame === approved &&
      approved.revision === s.revision &&
      approved.mimeType === "image/png" &&
      f.mimeType === "image/png" &&
      f.width === approved.width &&
      f.height === approved.height &&
      // Present on one side only is a difference too.
      (f.fingerprint ?? null) === (approved.fingerprint ?? null) &&
      typeof f.data === "string" &&
      f.data.length > 0 &&
      f.data.length <= 12 * 1024 * 1024;
    const identity = typeof driver.hitTest === "function";
    // A driver that can say what is under a point can fingerprint its captures
    // too: a frame without one was not captured to be verified (or the
    // fingerprint failed), and pixels alone are not what it promised.
    if (identity && !approved.fingerprint) refuse();
    /** What is under each point; with `placement`, also that it was there, in place, in the approved frame. */
    const hits = async (placement: boolean): Promise<string[] | undefined> => {
      if (!identity || points.length === 0) return undefined;
      // No capture to check against is a failed placement, not a skipped one.
      if (placement && !approved.captureId) refuse();
      let result: Awaited<ReturnType<NonNullable<DriverSession["hitTest"]>>> | undefined;
      try {
        result = await driver.hitTest!(points, placement ? approved.captureId : undefined, signal);
      } catch (error) {
        // Not knowing what is under a point is a refusal, not a driver fault
        // that should end the session — unless the session itself went away.
        if (signal.aborted || (error instanceof ComputerUseError && FENCING_CODES.has(error.code))) throw error;
        return refuse();
      }
      signal.throwIfAborted();
      if (
        !result ||
        !Array.isArray(result.ids) ||
        result.ids.length !== points.length ||
        !result.ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 512) ||
        (placement && (!Array.isArray(result.placed) || result.placed.length !== points.length || !result.placed.every((placed) => placed === true)))
      )
        return refuse();
      if (pin?.ids && !sameIds(pin.ids, result.ids)) refuse();
      return result.ids;
    };
    const started = Date.now();
    const first = await driver.observe(signal, { identity: true, transient: true });
    signal.throwIfAborted();
    if (!same(first)) refuse();
    const firstIds = await hits(true);
    const job = await this.comparer.prepare(approved.data, first.data, approved.width, approved.height, pin?.finalData);
    if (job === undefined) refuse();
    let finished = false;
    try {
      await delay(Math.max(0, MOTION_INTERVAL_MS - (Date.now() - started)), undefined, { signal });
      const final = await driver.observe(signal, { identity: true, transient: true });
      signal.throwIfAborted();
      if (!same(final)) refuse();
      finished = true;
      const result = await this.comparer.finish(job!, final.data, points, pin?.mask, identity);
      signal.throwIfAborted();
      if (!result.match || s.frame !== approved) refuse();
      // Last, right before the input: the same targets as at the first capture
      // (whose placement was checked then), and so as when it was pinned.
      const lastIds = await hits(false);
      if (firstIds && lastIds && !sameIds(firstIds, lastIds)) refuse();
      return { ...(lastIds ? { ids: lastIds } : {}), ...(result.mask ? { mask: result.mask } : {}), finalData: final.data };
    } finally {
      if (!finished) this.comparer.drop(job!);
    }
  }
  /**
   * Record, for one exact action aimed at a frame, what the screen check
   * should hold it to: what is under each input point now (the element or
   * window, from {@link DriverSession.hitTest}) and which parts of the screen
   * are moving. A host calls it when it asks a human to approve the action,
   * since that is when the points are known; the approved action
   * (`verifyScreen`) must then find the very same targets under its points.
   * It also runs the screen check against the frame, so a screen that already
   * changed since the capture is refused (`stale_frame`) before anyone is
   * asked. Nothing is dispatched and the frame is not consumed. An action
   * with no input point (`wait`, `navigate`) has no targets to record, but is
   * pinned all the same. Resolves to the pin's id, which the approved action
   * passes as {@link ActionRequest.pinId} so a lost pin refuses it.
   */
  async pinAction(principal: Principal, request: Omit<ActionRequest, "actionId" | "verifyScreen" | "pinId">, signal?: AbortSignal): Promise<{ pinId: string }> {
    const p = identity(principal);
    const parsed = z
      .object({ ...leaseShape, ...frameShape, action: actionSchema })
      .strict()
      .parse(request);
    const s = this.own(p, parsed.sessionId);
    const action = parsed.action as Action;
    const points = inputPoints(action);
    const ref = { sessionId: parsed.sessionId, generation: parsed.generation, frameId: parsed.frameId };
    const preflight = () => {
      this.lease(s, p, parsed);
      this.assertFrame(p, ref, { verifyScreen: true });
    };
    preflight();
    const pinId = randomUUID();
    if (!points) {
      s.frame!.pin = { id: pinId, action: JSON.stringify(action) };
      return { pinId };
    }
    await this.queue(
      p,
      s,
      parsed,
      "observe",
      async (sig) => {
        const approved = s.frame!;
        const result = await this.screenCheck(s, approved, points, sig);
        if (s.frame !== approved) fail("stale_frame");
        approved.pin = { id: pinId, action: JSON.stringify(action), ...result };
      },
      signal,
      preflight,
    );
    return { pinId };
  }
  /** Whether `p` (which never rejects) settled within the abort grace. */
  private async within(p: Promise<void>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.abortGrace);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  /**
   * Terminal teardown, once per session. With nothing stuck it releases and
   * closes the driver in full, however long a healthy close takes — a host's
   * shutdown relies on {@link dispose} waiting for that. With a call stuck it
   * is bounded: it resolves within about twice the abort grace whatever the
   * driver does, so a stop, a TTL or dispose never waits on a driver call
   * that ignores its abort.
   *
   * The session is fenced (aborted) before this runs. The call in flight gets
   * the grace to settle — a well-behaved driver releases what it holds on
   * abort — and then the session is retired: anything that call does later
   * through the session's driver is refused. A browser is closed regardless,
   * which is also what unwedges a hung page call. A desktop driver whose call
   * is still stranded is not: releasing its input lock while that call may
   * still be sending input would hand the desktop to the next session, so it
   * keeps its locks and is torn down only if the call ever settles. Either
   * way the in-process lock is freed only once the call has settled and the
   * driver closed cleanly.
   */
  private cleanup(s: Session): Promise<void> {
    return (s.cleanup ??= (async () => {
      // `inflight` is cleared once it settles, so an idle session goes straight to teardown.
      const stranded = s.inflight && quiet(s.inflight);
      const settled = !stranded || (await this.within(stranded));
      s.retired = true;
      const driver = s.raw;
      const domain = s.lock;
      const teardown = async () => {
        if (driver) {
          // Always reach close(): it is the driver's only chance to settle its
          // own state after a failed release. The native driver retries the
          // release there and, if that fails again, keeps its input lock and
          // marks it quarantined — which is what makes a later reclaim refuse.
          // Skipping close() on a release failure left a lock holding a live
          // PID with no marker, i.e. exactly the lock that gets reclaimed.
          try {
            await driver.releaseInput();
          } finally {
            await driver.close();
          }
        }
        if (!settled) await stranded;
        // Freed as soon as teardown is done, so a stop and an immediate reopen of the same target do not conflict.
        if (domain && domains.get(domain) === s.id) domains.delete(domain);
      };
      // A close that fails keeps the lock: fenced and quarantined, no potentially sensitive driver diagnostics.
      // Nothing stuck: release and close are awaited in full, however long a healthy close takes
      // (a host's shutdown relies on dispose waiting for it).
      if (settled) return await teardown();
      if (domain) {
        settling.add(domain);
        void quiet(stranded).then(() => settling.delete(domain));
      }
      const done = s.target.driver.kind !== "native-desktop" ? teardown() : stranded!.then(teardown);
      await this.within(quiet(done));
    })()
      .catch(() => {
        /* Not expected to throw; a terminal row must still be reaped. */
      })
      .then(() => {
        // A terminal row stays listed for a grace period so a host can still see
        // the stop/failure it just observed, then it is dropped: sessions are
        // opened and stopped per turn, and an unbounded ledger of dead rows is
        // neither audit (events carry that) nor status.
        s.reaper = setTimeout(() => {
          if (this.sessions.get(s.id) === s && s.state !== "ready" && s.state !== "starting") this.sessions.delete(s.id);
        }, this.retention);
        s.reaper.unref();
      }));
  }
  /** What the session's own work calls: the driver, until cleanup retires the session. */
  private guard(s: Session, d: DriverSession): DriverSession {
    const live = () => {
      if (s.retired) fail("stopped");
    };
    const hitTest = d.hitTest;
    return {
      observe: async (signal, options) => (live(), d.observe(signal, options)),
      act: async (action, signal) => (live(), d.act(action, signal)),
      releaseInput: async () => (live(), d.releaseInput()),
      close: async () => (live(), d.close()),
      ...(typeof hitTest === "function" ? { hitTest: async (points, captureId, signal) => (live(), hitTest.call(d, points, captureId, signal)) } : {}),
    } satisfies DriverSession;
  }
  private async bounded<T>(s: Session, work: (signal: AbortSignal) => Promise<T>, external?: AbortSignal): Promise<T> {
    const generation = s.generation;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const epochSignal = s.abort.signal;
    epochSignal.addEventListener("abort", abort, { once: true });
    external?.addEventListener("abort", abort, { once: true });
    if (epochSignal.aborted || external?.aborted) controller.abort();
    let timeout = false;
    const timer = setTimeout(() => {
      timeout = true;
      controller.abort();
    }, this.timeout);
    let onAbort: () => void = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new ComputerUseError(timeout ? "timeout" : "cancelled"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    const pending = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal);
    });
    s.inflight = pending;
    void quiet(pending).then(() => {
      if (s.inflight === pending) s.inflight = undefined;
    });
    try {
      return await Promise.race([pending, cancelled]);
    } catch (error) {
      // Translate before fencing: fencing aborts the epoch, which would turn every driver fault into "cancelled".
      const typed = error instanceof ComputerUseError ? error : new ComputerUseError(controller.signal.aborted ? "cancelled" : "driver_error");
      if (FENCING_CODES.has(typed.code) && s.generation === generation && (s.state === "ready" || s.state === "starting")) {
        this.fence(s, "failed");
        void this.cleanup(s);
      }
      throw typed;
    } finally {
      clearTimeout(timer);
      epochSignal.removeEventListener("abort", abort);
      external?.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }
  private async queue<T>(
    p: Readonly<Principal>,
    s: Session,
    ref: SessionRef,
    op: "observe" | "act",
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    /** Request validation at dequeue, outside the fenced driver call: a rejection here is not a driver failure. */
    prepare?: () => void,
  ): Promise<T> {
    const check = () => {
      this.check(s, ref);
      if (op === "observe") this.observer(s, p);
    };
    check();
    await this.allowed(p, op, s.target, s);
    check();
    if (s.pending >= this.maxQueue) fail("queue_full");
    s.pending++;
    const result = s.tail.then(async () => {
      check();
      await this.allowed(p, op, s.target, s);
      check();
      prepare?.();
      const value = await this.bounded(s, work, signal);
      check();
      await this.allowed(p, op, s.target, s);
      check();
      if (signal?.aborted) fail("cancelled");
      return value;
    });
    s.tail = result
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        s.pending--;
      });
    return result;
  }
  status(principal: Principal, sessionId?: string): SessionStatus[] {
    const p = identity(principal);
    return sessionId ? [this.snapshot(this.own(p, sessionId))] : [...this.sessions.values()].filter((s) => s.owner === p.ownerId).map((s) => this.snapshot(s));
  }
  async probe(principal: Principal, targetId: string): Promise<Probe> {
    const p = identity(principal),
      t = this.target(targetId);
    await this.allowed(p, "probe", t);
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        t.driver.probe(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ComputerUseError("timeout")), this.timeout);
        }),
      ]);
      if (result.kind !== t.driver.kind || typeof result.available !== "boolean" || !Array.isArray(result.capabilities))
        throw new ComputerUseError("driver_error");
      return { ...result, kind: t.driver.kind, capabilities: [...result.capabilities] };
    } catch {
      return { available: false, kind: t.driver.kind, reason: "Driver probe failed or timed out", capabilities: [] };
    } finally {
      clearTimeout(timer);
    }
  }
  async open(principal: Principal, targetId: string, signal?: AbortSignal, options: OpenOptions = {}): Promise<Lease> {
    const p = identity(principal),
      t = this.target(targetId);
    // Checked before policy, so a malformed request never reaches the authorizer or the driver.
    const parsed = z
      .object({ ttlMs: z.number().int().min(1000).max(this.maxTtl).optional(), variant: z.string().regex(VARIANT).optional() })
      .strict()
      .safeParse(options ?? {});
    if (!parsed.success) fail("invalid_request");
    const ttl = parsed.data.ttlMs ?? this.ttl;
    const variant = parsed.data.variant;
    if (variant !== undefined && !t.driver.supportsVariants) fail("invalid_request");
    await this.allowed(p, "open", t);
    if (this.disposed) fail("disposed");
    if (signal?.aborted) fail("cancelled");
    if ([...this.sessions.values()].filter((s) => s.state === "ready" || s.state === "starting").length >= this.maxSessions) fail("queue_full");
    if (this.sessions.size >= 1024) {
      for (const [id, s] of this.sessions) {
        if (s.state !== "ready" && s.state !== "starting") {
          this.sessions.delete(id);
          break;
        }
      }
    }
    const id = randomUUID(),
      domain = t.driver.lockDomain && (t.driver.lockScope === "session" ? `${t.driver.lockDomain}#${id}` : t.driver.lockDomain);
    if (domain && domains.has(domain))
      throw settling.has(domain)
        ? new ComputerUseError("lease_conflict", "A previous session's driver call is still settling; the target stays locked until it does")
        : new ComputerUseError("lease_conflict");
    if (domain) domains.set(domain, id);
    const s: Session = {
      id,
      target: t,
      owner: p.ownerId,
      original: p,
      controller: p,
      generation: 1,
      leaseId: randomUUID(),
      state: "starting",
      expiresAt: Date.now() + ttl,
      abort: new AbortController(),
      tail: Promise.resolve(),
      pending: 0,
      seen: new Set(),
      revision: 0,
      lock: domain,
      ...(variant ? { variant } : {}),
    };
    this.sessions.set(id, s);
    const ref = { sessionId: id, generation: 1 };
    try {
      await this.bounded(
        s,
        async (sig) => {
          const probe = await t.driver.probe();
          sig.throwIfAborted();
          if (!probe.available) throw new ComputerUseError("unsupported", probe.reason ?? "Target unavailable");
          const driver = await t.driver.open({
            sessionId: id,
            ownerId: p.ownerId,
            ...(variant ? { variant } : {}),
            signal: sig,
            onTargetChanged: () => this.invalidateFrame(s),
            // Same fencing a failed call would cause, without waiting for one.
            onLost: () => {
              if (s.state === "ready" || s.state === "starting") {
                this.fence(s, "failed");
                void this.cleanup(s);
              }
            },
          });
          // Late (the open ignored its abort) or fenced meanwhile: this driver is
          // not the session's, and cleanup never sees it, so close it here.
          if (sig.aborted || s.retired || s.generation !== ref.generation) {
            try {
              await driver.releaseInput();
            } finally {
              await driver.close();
            }
            throw new ComputerUseError("cancelled");
          }
          s.raw = driver;
          s.driver = this.guard(s, driver);
        },
        signal,
      );
      await this.allowed(p, "open", t, s);
      this.check(s, ref);
      s.state = "ready";
      s.timer = setTimeout(
        () => {
          this.fence(s, "stopped");
          void this.cleanup(s);
        },
        Math.max(0, s.expiresAt - Date.now()),
      );
      s.timer.unref();
      this.emit(s, "opened");
      return this.grant(s);
    } catch (e) {
      if (s.state === "starting" || s.state === "ready") this.fence(s, "failed");
      void this.cleanup(s);
      throw e;
    }
  }
  async observe(principal: Principal, ref: SessionRef, signal?: AbortSignal): Promise<Observation> {
    const p = identity(principal);
    ref = z.object(refShape).strict().parse(ref);
    const s = this.own(p, ref.sessionId);
    const observation = await this.queue(
      p,
      s,
      ref,
      "observe",
      async (sig) => {
        this.check(s, ref);
        this.observer(s, p);
        const revision = s.revision;
        // Only the controller's own capture can be acted on, so only it is worth the identity work.
        let verifiable = false;
        if (s.controller.actorId === p.actorId && s.controller.role === p.role)
          try {
            verifiable =
              this.verifiableCaptures(
                Object.freeze({
                  principal: p,
                  operation: "observe",
                  targetId: s.target.id,
                  kind: s.target.driver.kind,
                  sessionId: s.id,
                  generation: s.generation,
                }),
              ) === true;
          } catch {
            verifiable = false;
          }
        const f = await s.driver!.observe(sig, { identity: verifiable });
        if (
          !Number.isInteger(f.width) ||
          !Number.isInteger(f.height) ||
          f.width < 1 ||
          f.height < 1 ||
          f.width > 16384 ||
          f.height > 16384 ||
          typeof f.data !== "string" ||
          f.data.length > 12 * 1024 * 1024 ||
          f.data.length === 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data) ||
          !Number.isFinite(f.capturedAt) ||
          !["image/png", "image/jpeg"].includes(f.mimeType) ||
          (f.fingerprint !== undefined && (typeof f.fingerprint !== "string" || f.fingerprint.length > 256)) ||
          (f.captureId !== undefined && (typeof f.captureId !== "string" || f.captureId.length > 128))
        )
          fail("driver_error");
        await this.allowed(p, "observe", s.target, s);
        this.check(s, ref);
        this.observer(s, p);
        if (sig.aborted) fail("cancelled");
        if (revision !== s.revision) fail("stale_frame");
        const frameId = randomUUID();
        // Passive human previews cannot replace an agent's actionable capture.
        if (s.controller.actorId === p.actorId && s.controller.role === p.role)
          s.frame = {
            id: frameId,
            revision,
            generation: s.generation,
            actorId: p.actorId,
            role: p.role,
            width: f.width,
            height: f.height,
            observedAt: Date.now(),
            mimeType: f.mimeType,
            data: f.data,
            ...(f.fingerprint !== undefined ? { fingerprint: f.fingerprint } : {}),
            ...(f.captureId !== undefined ? { captureId: f.captureId } : {}),
          };
        return {
          frameId,
          frame: {
            data: f.data,
            mimeType: f.mimeType,
            width: f.width,
            height: f.height,
            capturedAt: f.capturedAt,
            ...(typeof f.url === "string" ? { url: f.url.slice(0, 4096) } : {}),
          },
        };
      },
      signal,
    );
    this.check(s, ref);
    this.observer(s, p);
    this.emit(s, "observed");
    await this.allowed(p, "observe", s.target, s);
    this.check(s, ref);
    this.observer(s, p);
    if (signal?.aborted) fail("cancelled");
    return { ...ref, ...observation };
  }
  async act(principal: Principal, request: ActionRequest, signal?: AbortSignal): Promise<SessionStatus> {
    const p = identity(principal);
    request = z
      .object({
        ...leaseShape,
        ...frameShape,
        actionId: z.string().min(1).max(128),
        action: actionSchema,
        verifyScreen: z.boolean().optional(),
        pinId: z.string().uuid().optional(),
      })
      .strict()
      .parse(request);
    const s = this.own(p, request.sessionId);
    const a = request.action;
    // A required pin is a verified action whatever else the request says.
    const verify = request.verifyScreen === true || request.pinId !== undefined;
    const actionKey = JSON.stringify(a);
    const points = verify ? inputPoints(a) : undefined;
    // Runs at enqueue and again at dequeue (the frame may have been consumed
    // meanwhile). Everything here is a request rejection, never a driver fault.
    const preflight = () => {
      this.lease(s, p, request);
      this.assertFrame(p, { sessionId: request.sessionId, generation: request.generation, frameId: request.frameId }, { verifyScreen: verify });
      const frame = s.frame!;
      // A host that pinned this action says so: its pin, for this action, or nothing runs.
      if (request.pinId !== undefined && (frame.pin?.id !== request.pinId || frame.pin.action !== actionKey)) {
        this.invalidateFrame(s);
        fail("stale_frame");
      }
      if (a.type === "navigate" && s.target.driver.kind !== "browser") fail("unsupported");
      if ("x" in a && (a.x >= frame.width || a.y >= frame.height)) fail("invalid_request");
      if (a.type === "drag" && (a.toX >= frame.width || a.toY >= frame.height)) fail("invalid_request");
    };
    this.lease(s, p, request);
    if (s.seen.has(request.actionId)) fail("invalid_request");
    if (s.seen.size >= 10000) fail("queue_full");
    s.seen.add(request.actionId);
    preflight();
    await this.queue(
      p,
      s,
      request,
      "act",
      async (sig) => {
        if (points) {
          const approved = s.frame!;
          const pin = approved.pin?.action === actionKey ? approved.pin : undefined;
          await this.screenCheck(s, approved, points, sig, pin);
        }
        // Consume before dispatch, including actions that partially mutate and then fail.
        this.invalidateFrame(s);
        try {
          await s.driver!.act(a, sig);
        } finally {
          await s.driver!.releaseInput();
        }
      },
      signal,
      preflight,
    );
    this.emit(s, "acted");
    return this.snapshot(s);
  }
  async takeover(principal: Principal, ref: SessionRef): Promise<Lease> {
    const p = identity(principal);
    if (p.role !== "human") fail("denied");
    ref = z.object(refShape).strict().parse(ref);
    const s = this.own(p, ref.sessionId);
    this.check(s, ref);
    await this.allowed(p, "takeover", s.target, s);
    this.check(s, ref);
    return this.handoff(s, p, "takeover");
  }
  private async handoff(s: Session, p: Readonly<Principal>, event: "takeover" | "resumed"): Promise<Lease> {
    s.generation++;
    s.abort.abort();
    s.abort = new AbortController();
    s.state = "starting";
    this.invalidateFrame(s);
    s.leaseId = randomUUID();
    const generation = s.generation;
    const prior = s.inflight;
    await s.tail;
    await this.bounded(s, async () => {
      await prior?.catch(() => {});
      await s.driver!.releaseInput();
    });
    this.check(s, { sessionId: s.id, generation });
    s.controller = p;
    s.state = "ready";
    this.emit(s, event);
    return this.grant(s);
  }
  async resume(principal: Principal, ref: LeaseRef): Promise<Lease & { observation: Observation }> {
    const p = identity(principal);
    if (p.role !== "human") fail("denied");
    ref = z.object(leaseShape).strict().parse(ref);
    const s = this.own(p, ref.sessionId);
    this.lease(s, p, ref);
    await this.allowed(p, "resume", s.target, s);
    this.lease(s, p, ref);
    await this.allowed(s.original, "resume", s.target, s);
    this.lease(s, p, ref);
    const lease = await this.handoff(s, s.original, "resumed");
    const observation = await this.observe(s.original, { sessionId: s.id, generation: s.generation });
    return { ...lease, observation };
  }
  async stop(principal: Principal, sessionId: string): Promise<SessionStatus> {
    const s = this.own(identity(principal), sessionId);
    if (s.state !== "stopped" && s.state !== "revoked") {
      this.fence(s, "stopped");
    }
    void this.cleanup(s);
    return this.snapshot(s);
  }
  async revoke(principal: Principal, sessionId: string): Promise<SessionStatus> {
    const s = this.own(identity(principal), sessionId);
    if (s.state !== "revoked") this.fence(s, "revoked");
    void this.cleanup(s);
    return this.snapshot(s);
  }
  subscribe(principal: Principal, listener: (event: Readonly<ServiceEvent>) => void): () => void {
    const entry = { owner: identity(principal).ownerId, fn: listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of this.sessions.values()) {
      if (s.state !== "revoked" && s.state !== "stopped") this.fence(s, "stopped");
    }
    await Promise.all([...this.sessions.values()].map((s) => this.cleanup(s)));
    this.listeners.clear();
    await this.comparer.dispose();
  }
}
export function createComputerUseService(options: ServiceOptions = {}): ComputerUseService {
  return new ComputerUseService(options);
}
