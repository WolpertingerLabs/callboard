/** Identity is supplied by an authenticated host, NEVER by tool arguments. */
export interface Principal {
  readonly ownerId: string;
  readonly actorId: string;
  readonly role: "agent" | "human";
}
export type Kind = "browser" | "native-desktop";
export type Operation = "probe" | "open" | "observe" | "act" | "takeover" | "resume";
export interface AuthorizationRequest {
  readonly principal: Readonly<Principal>;
  readonly operation: Operation;
  readonly targetId: string;
  readonly kind: Kind;
  readonly sessionId?: string;
  readonly generation?: number;
}
/** ask is not approval: caller must resolve through trusted external policy then retry. */
export type AuthorizationDecision = "allow" | "deny" | "ask";
export type Authorizer = (request: Readonly<AuthorizationRequest>) => AuthorizationDecision | Promise<AuthorizationDecision>;
export type ErrorCode =
  | "denied"
  | "approval_required"
  | "unsupported"
  | "not_found"
  | "stale_frame"
  | "stale_generation"
  | "lease_conflict"
  | "stopped"
  | "revoked"
  | "cancelled"
  | "timeout"
  | "invalid_request"
  | "queue_full"
  | "driver_error"
  | "disposed";
/** The message of the `stale_frame` refused because the frame is older than `verifiedFrameMaxAgeMs`. */
export const FRAME_EXPIRED = "frame_expired";
export class ComputerUseError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "ComputerUseError";
  }
}
export interface Probe {
  available: boolean;
  kind: Kind;
  /** Model-visible: safe for any principal, so it never names host paths or environment. */
  reason?: string;
  /**
   * Operator-only diagnostics (resolved host paths and layout) for a trusted
   * control plane. `getToolDefinitions` strips this before any MCP result, so
   * only an embedder holding the Probe itself may display it.
   */
  operatorDetail?: string;
  /** Optional host-fact classification; missing/unknown values require generic guidance. */
  readiness?: "setup-required" | "unsupported" | "permission-blocked" | "unknown";
  capabilities: readonly string[];
}
export interface Frame {
  data: string;
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  /** Driver coordinates equal screenshot pixels; no implicit scaling. */
  capturedAt: number;
  url?: string;
  /**
   * The driver's opaque identity of what is on screen — for the browser, the
   * document tree, focused element and scroll position; for X11, the focused
   * window — as a digest. Service-internal: the service compares it before an
   * approved action ({@link ActionRequest.verifyScreen}) and never forwards it
   * in an observation, a result, an event or a log. At most 256 characters.
   */
  fingerprint?: string;
  /**
   * The driver's own reference to what it kept of this capture (the browser's
   * layout, the X11 window stack), which {@link DriverSession.hitTest} checks
   * against. Service-internal like `fingerprint`. At most 128 characters.
   */
  captureId?: string;
}
/** What {@link DriverSession.hitTest} found under each point. */
export interface HitTestResult {
  /** Per point: an opaque identity of what input there would reach now (the same element or window ⇒ the same string). */
  ids: string[];
  /**
   * Per point: what is under it now was there, in the same place, in the
   * capture `captureId` names. Unknown capture ⇒ false. Omitted when no
   * `captureId` was given: the caller only wants the identities.
   */
  placed?: boolean[];
}
export type Action =
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right" }
  | { type: "move"; x: number; y: number }
  | { type: "drag"; x: number; y: number; toX: number; toY: number; durationMs?: number }
  | { type: "scroll"; deltaX: number; deltaY: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string }
  | { type: "navigate"; url: string }
  | { type: "wait"; durationMs: number };
export interface DriverSession {
  /**
   * With `identity`, also attach what a screen check needs (`fingerprint`,
   * `captureId`); without it, a driver should skip that work, which can be
   * costly (a DOM snapshot of a large page). See `ServiceOptions.verifiableCaptures`.
   * `transient` marks a screen check's own capture: it is compared and
   * dropped, never acted on, so it needs the fingerprint but no `captureId`
   * (and must not displace what an actionable frame's `captureId` refers to).
   */
  observe(signal: AbortSignal, options?: { identity?: boolean; transient?: boolean }): Promise<Frame>;
  act(action: Action, signal: AbortSignal): Promise<void>;
  /** MUST release owned input on abort; must not kill pre-existing native apps. */
  releaseInput(): Promise<void>;
  /**
   * Optional: what input at each point would reach now — the element (with
   * its frame) in a browser, the window on a desktop — without moving the
   * pointer or sending input. Used by `verifyScreen` to tell apart controls
   * that look alike. A driver without it is compared by pixels alone.
   */
  hitTest?(points: readonly { x: number; y: number }[], captureId: string | undefined, signal: AbortSignal): Promise<HitTestResult>;
  close(): Promise<void>;
}
export interface Driver {
  readonly kind: Kind;
  /** Shared native input MUST share a lock domain, including across driver instances. */
  readonly lockDomain?: string;
  /**
   * `"driver"` (the default): every session of this driver shares its one
   * `lockDomain`, so only one is open at a time. `"session"`: each `open`
   * gets an input device of its own (a fresh container per session, say), so
   * the lock is `lockDomain` plus the session id and sessions never contend.
   * Only a driver that really gives each session its own device may say so.
   */
  readonly lockScope?: "driver" | "session";
  /**
   * The driver understands {@link OpenOptions.variant}. The service refuses
   * an `open` with a variant (`invalid_request`) for a driver that does not
   * say so, so a selector is never silently ignored.
   */
  readonly supportsVariants?: boolean;
  probe(): Promise<Probe>;
  open(context: {
    sessionId: string;
    /**
     * The session owner's `ownerId`, for a driver that labels what it creates
     * per session. Metadata only: a driver must never authorize by it.
     */
    ownerId?: string;
    signal: AbortSignal;
    onTargetChanged?: () => void;
    /**
     * The driver lost its target out of band (a remote driver's connection
     * dropped). The service fences the session `failed` and cleans it up at
     * once instead of waiting for the next call to fail. Optional to call.
     */
    onLost?: () => void;
    /**
     * The host's opaque per-session selector ({@link OpenOptions.variant}),
     * e.g. which image a container-per-session driver starts. The service
     * validates its grammar and passes it through; it means nothing to the
     * service. Only a driver with `supportsVariants` ever receives one.
     */
    variant?: string;
  }): Promise<DriverSession>;
}
export interface Target {
  readonly id: string;
  readonly enabled: boolean;
  readonly driver: Driver;
}
export interface ServiceOptions {
  targets?: readonly Target[];
  authorize?: Authorizer;
  actionTimeoutMs?: number;
  maxQueue?: number;
  /** The absolute session TTL, unless an `open` asks for its own ({@link OpenOptions.ttlMs}). Default 15 minutes, at most 2 hours. */
  sessionTtlMs?: number;
  /**
   * The longest per-session TTL an `open` may ask for. Default: `sessionTtlMs`
   * (so a host must opt in to longer sessions); at most 24 hours.
   */
  maxSessionTtlMs?: number;
  maxSessions?: number;
  /** How long a stopped/failed/revoked session stays listed in status after cleanup. Default 60s. */
  terminalRetentionMs?: number;
  /**
   * Operator setting: the oldest frame an action with
   * {@link ActionRequest.verifyScreen} may be aimed at, from 1 second to 1
   * hour. Default 5 minutes. Older is `stale_frame` with the message
   * {@link FRAME_EXPIRED}.
   */
  verifiedFrameMaxAgeMs?: number;
  /**
   * How long teardown waits, after aborting a session, for a driver call in
   * flight to settle before it proceeds without it, from 10ms to 1 minute.
   * Default 2s. Only when that call was stuck is the driver's own release and
   * close bounded too (by the same grace), so a call that ignores its abort
   * cannot hold up a stop, a TTL or `dispose` longer than about twice this;
   * whatever it does once it settles is refused. A session with nothing stuck
   * is released and closed in full, however long a healthy close takes.
   */
  abortGraceMs?: number;
  /**
   * Host decision, per observation: will an action aimed at this frame be
   * approved later and run with `verifyScreen`? If so the driver attaches its
   * fingerprint and keeps what its hit test needs (for the browser, a DOM
   * snapshot: about a second on a page of ~150k nodes). Otherwise none of that
   * is done, and a `verifyScreen` action aimed at the frame fails closed. A
   * screen check's own captures always take it. Default: never. A throw is false.
   */
  verifiableCaptures?: (request: Readonly<AuthorizationRequest>) => boolean;
}
/** Per-session options of `ComputerUseService.open`, set by the host, never by a model. */
export interface OpenOptions {
  /**
   * This session's absolute TTL, from 1 second to `maxSessionTtlMs`. Default
   * `sessionTtlMs`. Out of range is `invalid_request`, never clamped.
   */
  ttlMs?: number;
  /**
   * An opaque selector passed to the driver's `open` (`variant`) and shown in
   * status: 1–128 characters of `[A-Za-z0-9._@:-]`, starting with a letter or
   * digit. Callboard uses it for a Sandbox desktop profile (`blender@<digest>`).
   */
  variant?: string;
}
export interface SessionRef {
  sessionId: string;
  generation: number;
}
export interface LeaseRef extends SessionRef {
  leaseId: string;
}
export interface ActionRequest extends LeaseRef {
  /** Exact observation token; single-use and invalid after newer captures or known target changes. */
  frameId: string;
  actionId: string;
  action: Action;
  /**
   * Re-check the screen immediately before dispatch, for an action a human
   * approved some time after the frame was captured. Inside the session's
   * serialized queue the service captures twice (a moment apart, to see what
   * is moving) and refuses (`stale_frame`, frame consumed, nothing dispatched)
   * unless the screen still matches the approved frame: the same driver
   * fingerprint; under every input point the same element or window, placed
   * where it was in that frame (and, after {@link ComputerUseService.pinAction},
   * the very one recorded then); the region around every point nearly
   * pixel-identical unless it is moving; and the rest of the screen, outside
   * what is moving, within a small tolerance. Anything it cannot compare fails
   * closed. Every action, `wait` and `navigate` included, also needs the frame
   * to be younger than `verifiedFrameMaxAgeMs`; those two put no input on a
   * control and are not otherwise compared. See the README for the limits.
   */
  verifyScreen?: boolean;
  /**
   * The id {@link ComputerUseService.pinAction} returned when the host asked a
   * human about this action. With it the action must find exactly that pin on
   * its frame, for exactly this action, or it is refused (`stale_frame`); a
   * host that always pins should always pass it, so a lost pin cannot quietly
   * weaken the check.
   */
  pinId?: string;
}
export type SessionState = "starting" | "ready" | "stopped" | "revoked" | "failed";
export interface SessionStatus extends SessionRef {
  targetId: string;
  kind: Kind;
  state: SessionState;
  controller: "agent" | "human" | "none";
  expiresAt: number;
  /** The session's {@link OpenOptions.variant}, when it was opened with one. */
  variant?: string;
}
export interface Lease extends SessionStatus {
  leaseId: string;
}
export interface Observation extends SessionRef {
  /** Metadata paired with these pixels, never inferred from the control generation. */
  frameId: string;
  frame: Frame;
}
/** Audit events deliberately omit pixels, URLs, text, and input payloads. */
export interface ServiceEvent {
  sessionId: string;
  generation: number;
  type: "opened" | "observed" | "acted" | "takeover" | "resumed" | "stopped" | "revoked" | "failed";
  at: number;
}
