/**
 * IngestorManager — owns and manages the lifecycle of all ingestor instances.
 *
 * Keyed by `callerAlias:connectionAlias:instanceId`, so each caller gets its
 * own ingestor instance (with its own secrets, buffer, and connection state).
 * Multiple sessions from the same caller share the same ingestor/buffer.
 *
 * Supports multi-instance listeners: when a caller defines `listenerInstances`
 * for a connection, one ingestor is spawned per instanceId (e.g., watching
 * multiple Trello boards or multiple Reddit subreddits simultaneously).
 *
 * The manager is created once when the remote server starts, and provides
 * event retrieval and status methods used by the `poll_events` and
 * `ingestor_status` tool handlers.
 */

import {
  agentErrorMessage,
  previousSecretValues,
  resolveCallerRoutes,
  resolveCallerRoutesChecked,
  resolveRoutes,
  resolveSecrets,
  templateSecrets,
  withheldSecretValues,
  type CallerConfig,
  type IngestorOverrides,
  type RemoteServerConfig,
  type Route,
  type ResolvedRoute,
  type ListenerConfigField,
} from '../../shared/config.js';
import {
  connectionUnavailableMessage,
  lookupReference,
  secretNotes,
} from '../../shared/op-reference.js';
import { assertSafeInstanceId, ownEntry } from '../../shared/safe-keys.js';
import { createLogger } from '../../shared/logger.js';
import { TriggerRuleEngine } from '../triggers/rule-engine.js';

const log = createLogger('ingestor');
import type {
  IngestedEvent,
  IngestorConfig,
  IngestorStatus,
  WebSocketIngestorConfig,
} from './types.js';
import type { BaseIngestor, EventBudget, RateWindow } from './base-ingestor.js';
import { EventBytePool } from './event-pool.js';
import { createIngestor } from './registry.js';
import { listenerDisabled } from './listener-disabled.js';
import { resolveListenerLimits, type ListenerLimits } from './listener-limits.js';
import { secretParamValues } from '../listener-redaction.js';
import { WebhookIngestor } from './webhook/base-webhook-ingestor.js';
import { ReplayStore, webhookReplayFile } from './webhook/replay-store.js';
import { applyConnectionFloor, effectiveOverrides, unmappedFields } from './listener-fields.js';

// Import providers so they self-register their factories.
// Each provider calls registerIngestorFactory() at module load time.
import './discord/discord-gateway.js';
import './slack/socket-mode.js';
import './webhook/github-webhook-ingestor.js';
import './webhook/stripe-webhook-ingestor.js';
import './webhook/trello-webhook-ingestor.js';
import './poll/poll-ingestor.js';
import { egressPolicyFor } from '../../shared/egress-policy.js';

// ── Key helpers ────────────────────────────────────────────────────────────

/** Sentinel instance ID used for single-instance (default) connections. */
const DEFAULT_INSTANCE_ID = '_default';

/** Build a composite ingestor map key. */
function makeKey(
  caller: string,
  connection: string,
  instance: string = DEFAULT_INSTANCE_ID,
): string {
  return `${caller}:${connection}:${instance}`;
}

/** Parse a composite ingestor map key. */
function parseKey(key: string): { caller: string; connection: string; instance: string } {
  const firstColon = key.indexOf(':');
  const secondColon = key.indexOf(':', firstColon + 1);
  return {
    caller: key.slice(0, firstColon),
    connection: key.slice(firstColon + 1, secondColon),
    instance: key.slice(secondColon + 1),
  };
}

// ── Result type ────────────────────────────────────────────────────────────

interface LifecycleResult {
  success: boolean;
  connection: string;
  instanceId?: string;
  state?: string;
  error?: string;
}

/** A start in progress (IngestorManager.starting). */
interface StartAttempt {
  result: Promise<LifecycleResult>;
  /** Set by a stop of the same key: the attempt must not leave anything running. */
  cancelled: boolean;
}

/** Options for startOne / restartOne. */
export interface LifecycleOptions {
  /**
   * The operator (the admin dashboard), not an agent. Only the operator may
   * start an instance the config doesn't define or marks `disabled`; an
   * agent's start of one is refused. Defaults to false.
   */
  operator?: boolean;
}

/** Why an agent may not start a listener (agentStartRefusal). The operator's
 *  start overrides one kind; another that comes up later still stands. */
type RefusalKind = 'connection_disabled' | 'instance_disabled' | 'not_configured';

/** What a listener was started with, to tell whether it needs a restart. */
interface StartedWith extends Pick<ResolvedRoute, 'secrets' | 'secretReferences'> {
  /** The refusal the operator overrode by starting it. */
  override?: RefusalKind;
}

/** What was settled when a start was asked for, and still holds when the
 *  listener is created. Never a secret's value: those are read then. */
interface StartTerms {
  override?: RefusalKind;
  /** Secrets that were a 1Password reference. Not started once one is deleted:
   *  its `${NAME}` would be used as it stands. */
  references: string[];
}

/** For startOne(), when a restart or a start of all listeners calls it. */
interface StartContext {
  stopped?: (key: string) => boolean;
  /** Instead of what the config says when startOne() is called. */
  terms?: (key: string) => StartTerms | undefined;
}

const SECRET_DELETED = 'A secret it uses was deleted.';
const STOP_FAILED =
  'It could not be stopped and may still be running, with the secrets it was started with. ' +
  'The operator can see why in the daemon log.';
/** How often an unreadable config is tried again for what waits for it. */
export const CONFIG_RETRY_MS = 30_000;
/** How often the config is checked for the end of an operator's override. */
export const OVERRIDE_CHECK_MS = 30_000;

/**
 * An operation that starts listeners one after another, and what was stopped
 * since it began. Both are a listener's key, or a prefix of keys: `''`,
 * `caller:connection:`.
 */
interface StartSequence {
  scope: string;
  stops: string[];
}

/** Whether `scope` (see StartSequence) is, or includes, `key`. */
const covers = (scope: string, key: string): boolean =>
  key === scope || ((scope === '' || scope.endsWith(':')) && key.startsWith(scope));

// ── Manager ────────────────────────────────────────────────────────────────

export class IngestorManager {
  /** Active ingestor instances, keyed by `callerAlias:connectionAlias:instanceId`. */
  private ingestors = new Map<string, BaseIngestor>();

  /** Starts in progress, by key: a second start of the same key joins the
   *  first, unless a stop cancelled it meanwhile. */
  private starting = new Map<string, StartAttempt>();

  /** Trigger rule engines per caller. Created during startAll() for callers with triggerRules. */
  private triggerEngines = new Map<string, TriggerRuleEngine>();

  /** Global event listeners (e.g. SSE streams). Called for every event from every ingestor. */
  private eventListeners = new Set<(event: IngestedEvent) => void>();

  /**
   * Optional config loader for hot-reload support. When provided, `startOne()`
   * uses it to get fresh config from disk instead of the constructor snapshot.
   */
  private configLoader: (() => RemoteServerConfig) | undefined;

  /** The daemon-wide budget on buffered event bytes (event-pool.ts). */
  private readonly eventPool: EventBytePool;

  /** Each listener key's rate window, kept across its restarts. */
  private readonly rateWindows = new Map<string, RateWindow>();

  /** Why a configured instance isn't running, by key, when the manager
   *  declined to start it (the global cap, a missing value, an unreadable
   *  config). Cleared when it starts. */
  private readonly notStarted = new Map<string, { reason: string; type: IngestorConfig['type'] }>();

  /** Set by stopAll(): secretsChanged() must not start anything after it. */
  private shutDown = false;

  /** Listeners not started because a 1Password value isn't loaded yet, with
   *  the names of the secrets they wait for, or because the config couldn't
   *  be read (no names). The next new value or edit starts them, and the
   *  latter also start once it can be read. */
  private readonly heldForSecrets = new Map<string, string[]>();

  /** Tries again what an unreadable config held up; see awaitConfig(). */
  private configRetry: NodeJS.Timeout | undefined;
  /** startAll() could not read the callers' trigger rules yet. */
  private triggersPending = false;

  /** The secrets each running listener was started with; none once it is being stopped. */
  private readonly startedWith = new WeakMap<BaseIngestor, StartedWith>();

  /** Listeners whose last stop failed. */
  private readonly stopFailed = new WeakSet<BaseIngestor>();

  /** See watchOverrides(). */
  private overrideCheck: NodeJS.Timeout | undefined;

  /** Restarts, and starts of several listeners, in progress. */
  private readonly sequences = new Set<StartSequence>();

  /** Each webhook listener key's replay store, kept across its restarts. */
  private readonly replayStores = new Map<string, ReplayStore>();

  constructor(
    private readonly config: RemoteServerConfig,
    configLoader?: () => RemoteServerConfig,
  ) {
    this.configLoader = configLoader;
    const limits = resolveListenerLimits(config);
    this.eventPool = new EventBytePool(limits.maxEventPoolBytes, limits.maxCallerEventBytes);
  }

  /** Record that a listener waits to be started, and why; returns the reason. */
  private hold(
    key: string,
    type: IngestorConfig['type'],
    reason: string,
    missing: string[] = [],
  ): string {
    this.notStarted.set(key, { reason, type });
    this.heldForSecrets.set(key, missing);
    return reason;
  }

  /** hold(), for a config that can't be read now. */
  private holdUnreadable(key: string, type: IngestorConfig['type'], err: unknown): string {
    log.error(`Not starting ${key}: ${err instanceof Error ? err.message : String(err)}`);
    this.awaitConfig();
    return this.hold(key, type, agentErrorMessage(err));
  }

  /** Once the config can be read: start what waits for it, and set up trigger rules. */
  private awaitConfig(): void {
    if (this.configRetry || this.shutDown) return;
    this.configRetry = setTimeout(() => {
      this.configRetry = undefined;
      try {
        this.getConfig();
      } catch {
        this.awaitConfig();
        return;
      }
      if (this.triggersPending) this.initTriggerEngines();
      const waiting = [...this.heldForSecrets.keys()];
      void (async () => {
        for (const key of waiting) await this.applySecrets(key, 'start');
      })();
    }, CONFIG_RETRY_MS);
    this.configRetry.unref();
  }

  /** An override ends once the config no longer refuses what it overrode. */
  private endOverrides(config: RemoteServerConfig): void {
    for (const [key, ingestor] of this.ingestors) {
      const started = this.startedWith.get(ingestor);
      if (started?.override === undefined) continue;
      const { caller, connection, instance } = parseKey(key);
      const callerConfig = ownEntry(config.callers, caller);
      const id = instance === DEFAULT_INSTANCE_ID ? undefined : instance;
      if (
        callerConfig &&
        IngestorManager.agentStartRefusal(caller, callerConfig, connection, id)?.kind !==
          started.override
      ) {
        started.override = undefined;
      }
    }
  }

  /** While an override lasts, look for its end: a listener is enabled by
   *  editing the config file, which nothing else reports. */
  private watchOverrides(): void {
    if (this.overrideCheck || this.shutDown) return;
    this.overrideCheck = setTimeout(() => {
      this.overrideCheck = undefined;
      try {
        this.endOverrides(this.getConfig());
      } catch {
        // Unreadable for now: the overrides stay until it can be read.
      }
      const left = [...this.ingestors.values()].some((i) => this.startedWith.get(i)?.override);
      if (left) this.watchOverrides();
    }, OVERRIDE_CHECK_MS);
    this.overrideCheck.unref();
  }

  /**
   * Stop the listeners that use one of these references if it has no value
   * any more (the token was removed), and take it from trigger rules. For
   * when the config can't be read: otherwise secretsChanged() does it, and more.
   */
  async stopWithoutValue(refs: ReadonlySet<string>): Promise<void> {
    const gone = (ref: string): boolean => refs.has(ref) && !lookupReference(ref);
    for (const engine of this.triggerEngines.values()) engine.dropReferences(gone);
    await this.stopGone(refs);
    // Once the config can be read, they may have something else to start with.
    if (this.heldForSecrets.size > 0) this.awaitConfig();
  }

  /** Stop the listeners that use one of these references if it has no value
   *  any more; they wait for one. */
  private async stopGone(refs: ReadonlySet<string>): Promise<void> {
    await Promise.all(
      [...this.ingestors].map(async ([key, ingestor]) => {
        const missing = Object.entries(this.startedWith.get(ingestor)?.secretReferences ?? {})
          .filter(([, ref]) => ref !== null && refs.has(ref) && !lookupReference(ref))
          .map(([name]) => name);
        if (missing.length > 0) await this.stopToWait(key, ingestor, missing);
      }),
    );
  }

  /** Stop a listener until these secrets have a value again. One that someone
   *  stops meanwhile stays stopped. */
  private async stopToWait(key: string, ingestor: BaseIngestor, missing: string[]): Promise<void> {
    const { type } = ingestor.getStatus();
    await this.inSequence(key, async (stopped) => {
      if (!(await this.stopKey(key)) || stopped(key)) return;
      this.hold(key, type, connectionUnavailableMessage(parseKey(key).connection), missing);
    });
  }

  /** Whether nothing runs under this key now. A failure is in the listener's status. */
  private async stopKey(key: string): Promise<boolean> {
    const { caller, connection, instance } = parseKey(key);
    await this.stopOneInstance(
      caller,
      connection,
      instance === DEFAULT_INSTANCE_ID ? undefined : instance,
    );
    return !this.ingestors.has(key);
  }

  /**
   * These 1Password references have a new value. Restart the running
   * listeners that use one, start the listeners held back for one, and hand
   * trigger rules their new key. Nothing else is touched: a listener someone
   * stopped or disabled stays that way. Those that use one without a value
   * are stopped first, all at once: a slow one must not keep the others
   * running on what was taken away.
   */
  async secretsChanged(refs: ReadonlySet<string>): Promise<void> {
    const config = this.getConfig();
    this.endOverrides(config);
    for (const [callerAlias, engine] of this.triggerEngines) {
      if (!Object.hasOwn(config.callers, callerAlias)) continue;
      if (engine.usesReferences()) {
        engine.setSecrets(resolveSecrets(config.callers[callerAlias].env ?? {}));
      }
    }
    await this.stopGone(refs);
    const restart = [...this.ingestors].filter(([, ingestor]) =>
      Object.values(this.startedWith.get(ingestor)?.secretReferences ?? {}).some(
        (ref) => ref !== null && refs.has(ref),
      ),
    );
    const held = [...this.heldForSecrets.keys()];
    for (const [key, ingestor] of restart) await this.applySecrets(key, 'restart', ingestor);
    for (const key of held) await this.applySecrets(key, 'start');
  }

  /**
   * The operator changed, deleted or added secrets of this caller, or deleted
   * the caller. Its listeners on a connection that uses a 1Password
   * reference, or did when they started, are restarted if their secrets
   * differ now, and stopped (first, and all at once) if one is gone. Other
   * listeners keep what they have until they are restarted.
   */
  async secretsEdited(callerAlias: string): Promise<void> {
    const config = this.getConfig();
    this.endOverrides(config);
    const caller = ownEntry(config.callers, callerAlias);
    const env = resolveSecrets(caller?.env ?? {});
    const engine = this.triggerEngines.get(callerAlias);
    if (engine && (engine.usesReferences() || secretNotes(env))) engine.setSecrets(env);

    const routes = caller
      ? resolveRoutes(resolveCallerRoutes(config, callerAlias), env, callerAlias)
      : [];
    const mine = (key: string): boolean => key.startsWith(`${callerAlias}:`);
    const plan = (key: string, names: string[]): ['stop' | 'start', ResolvedRoute | undefined] => {
      const now = routes.find((r) => r.alias === parseKey(key).connection);
      const gone = names.some(
        (name) =>
          !now || !(Object.hasOwn(now.secrets, name) || now.unavailableSecrets?.includes(name)),
      );
      return [gone ? 'stop' : 'start', now];
    };
    const stops: Promise<void>[] = [];
    const restarts: [string, BaseIngestor][] = [];
    for (const [key, ingestor] of [...this.ingestors].filter(([k]) => mine(k))) {
      const before = this.startedWith.get(ingestor);
      if (!before) continue;
      const [action, now] = plan(key, Object.keys(before.secrets));
      if (!before.secretReferences && !now?.secretReferences) continue;
      if (now && JSON.stringify(now.secrets) === JSON.stringify(before.secrets)) continue;
      if (action === 'stop') stops.push(this.applySecrets(key, 'stop', ingestor));
      else if (now?.unavailableSecrets) {
        stops.push(this.stopToWait(key, ingestor, now.unavailableSecrets));
      } else restarts.push([key, ingestor]);
    }
    await Promise.all(stops);
    for (const [key, ingestor] of restarts) await this.applySecrets(key, 'restart', ingestor);
    for (const [key, missing] of [...this.heldForSecrets].filter(([k]) => mine(k))) {
      await this.applySecrets(key, plan(key, missing)[0]);
    }
    if (caller) return;
    // Deleted: nothing of it waits, or is listed as not started, any more.
    for (const key of [...this.notStarted.keys()].filter(mine)) this.notStarted.delete(key);
    for (const key of [...this.heldForSecrets.keys()].filter(mine)) this.heldForSecrets.delete(key);
  }

  /**
   * Stop, start or restart one listener because of its secrets. Never throws.
   * The caller listed it before acting on others, which takes time: nothing
   * is done unless it is still running as `ingestor`, or still held without one.
   */
  private async applySecrets(
    key: string,
    action: 'stop' | 'start' | 'restart',
    ingestor?: BaseIngestor,
  ): Promise<void> {
    if (this.shutDown) return;
    if (ingestor) {
      if (this.ingestors.get(key) !== ingestor || !this.startedWith.has(ingestor)) return;
    } else if (!this.heldForSecrets.has(key)) return;
    const missing = this.heldForSecrets.get(key) ?? [];
    const { caller, connection, instance } = parseKey(key);
    const instanceId = instance === DEFAULT_INSTANCE_ID ? undefined : instance;
    try {
      if (action === 'stop') {
        const type = this.ingestors.get(key)?.getStatus().type ?? this.notStarted.get(key)?.type;
        if (!(await this.stopKey(key))) return;
        if (type) this.notStarted.set(key, { reason: SECRET_DELETED, type });
        log.info(`Stopped ${key}: a secret it uses was deleted`);
      } else if (action === 'restart') {
        const { override } = this.startedWith.get(ingestor!)!;
        await this.restart(caller, connection, instanceId, (k) =>
          k === key ? override : undefined,
        );
      } else {
        // Not without them, if they were deleted meanwhile.
        await this.startOne(caller, connection, instanceId, {
          terms: (k) => (k === key ? { references: missing } : undefined),
        });
      }
    } catch (err) {
      const held = this.notStarted.get(key);
      if (action === 'start' && held) this.holdUnreadable(key, held.type, err);
      else log.error(`Could not ${action} ${key} for its new credentials:`, err);
    }
  }

  /** Bytes of event payload buffered, in total or for one caller. */
  eventBytes(callerAlias?: string): number {
    return this.eventPool.usage(callerAlias);
  }

  /** Why a configured instance isn't running, if the manager declined to start it. */
  notStartedReason(
    callerAlias: string,
    connectionAlias: string,
    instanceId: string,
  ): string | undefined {
    return this.notStarted.get(makeKey(callerAlias, connectionAlias, instanceId))?.reason;
  }

  /**
   * Budgets and pool for a new ingestor, from the limits in force. The pool's
   * limits follow the config too.
   */
  private applyBudgets(key: string, ingestor: BaseIngestor, limits: ListenerLimits): void {
    this.eventPool.configure(limits.maxEventPoolBytes, limits.maxCallerEventBytes);
    let window = this.rateWindows.get(key);
    if (!window) {
      window = { start: 0, count: 0, dropped: 0 };
      this.rateWindows.set(key, window);
    }
    ingestor.setBudget(IngestorManager.eventBudget(limits), window);
    ingestor.attachEventPool(this.eventPool);
  }

  /** Forget an ingestor that is no longer tracked: its events, and their bytes. */
  private discard(ingestor: BaseIngestor): void {
    ingestor.releaseEvents();
  }

  /** Return fresh config if a loader is available, otherwise the constructor snapshot. */
  private getConfig(): RemoteServerConfig {
    return this.configLoader ? this.configLoader() : this.config;
  }

  /**
   * Start ingestors for all callers whose connections have an `ingestor` config.
   * Called once when the remote server starts listening.
   *
   * For connections with `listenerInstances`, spawns one ingestor per instanceId.
   * For connections without, spawns a single default instance (backward compatible).
   */
  async startAll(): Promise<void> {
    this.shutDown = false;
    await this.inSequence('', (stopped) => this.startEach(stopped));
  }

  /** Run something that starts listeners one after another; see overtake(). */
  private async inSequence<T>(
    scope: string,
    run: (stopped: (key: string) => boolean) => Promise<T>,
  ): Promise<T> {
    const sequence: StartSequence = { scope, stops: [] };
    this.sequences.add(sequence);
    try {
      return await run((key) => sequence.stops.some((s) => covers(s, key)));
    } finally {
      this.sequences.delete(sequence);
    }
  }

  /** A stop: no sequence in progress may start this one, or these, later. Whether any might have. */
  private overtake(scope: string): boolean {
    let any = false;
    for (const sequence of this.sequences) {
      if (!covers(sequence.scope, scope) && !covers(scope, sequence.scope)) continue;
      sequence.stops.push(scope);
      any = true;
    }
    return any;
  }

  private async startEach(stopped: (key: string) => boolean): Promise<void> {
    // Listed before the first one starts, which takes time.
    const listed: { caller: string; route: Route; ids: string[]; references: string[] }[] = [];
    for (const [caller, callerConfig] of Object.entries(this.config.callers)) {
      // One caller whose config can't be resolved (an unknown connection name)
      // must not stop the listeners of the callers after it.
      try {
        for (const route of resolveCallerRoutes(this.config, caller)) {
          if (route.alias === undefined || !route.ingestor) continue;
          const ids = Object.keys(ownEntry(callerConfig.listenerInstances, route.alias) ?? {});
          const references = IngestorManager.referenceNames(caller, callerConfig, route);
          listed.push({ caller, route, ids, references });
        }
      } catch (err) {
        log.error(
          `Not starting listeners for caller "${caller}": ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }
    for (const { caller, route, ids, references } of listed) {
      for (const instanceId of ids.length > 0 ? ids : [undefined]) {
        const key = makeKey(caller, route.alias!, instanceId);
        // `_default` names the single-instance listener's key; an
        // instance by that name would be mistaken for it.
        if (instanceId === DEFAULT_INSTANCE_ID) {
          log.warn(
            `Not starting instance ${key}: "${DEFAULT_INSTANCE_ID}" is reserved. Rename it.`,
          );
          continue;
        }
        if (this.ingestors.has(key) || stopped(key)) continue;
        const { type } = route.ingestor!;
        await this.startOneInstance(caller, route.alias!, instanceId, type, { references });
      }
    }

    const count = this.ingestors.size;
    if (count > 0) {
      log.info(`${count} ingestor(s) started`);
    }

    // Wire up trigger rule engines for callers that have triggerRules
    try {
      this.initTriggerEngines();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      log.error(`Trigger rules are not active yet: ${why}`);
      this.triggersPending = true;
      this.awaitConfig();
    }
  }

  /** The secrets of a route that are set to a 1Password reference now. */
  private static referenceNames(
    caller: string,
    callerConfig: CallerConfig,
    route: Route,
  ): string[] {
    const env = resolveSecrets(callerConfig.env ?? {}, undefined, undefined, true);
    const notes = secretNotes(resolveSecrets(route.secrets ?? {}, env, caller, true));
    return [...(notes?.references.keys() ?? [])];
  }

  /**
   * Initialize trigger rule engines for callers with triggerRules config.
   * Every listener passes its events to its caller's engine, which dispatches
   * to Claude Code remote triggers.
   */
  /**
   * For a poll ingestor on an oauth2 route, attach the resolved route (whose
   * full `secrets` carry the signer-only oauth2 credentials the listener's own
   * secret map leaves out) and the caller, so the poller can mint tokens
   * through the shared TokenManager under the same identity as http_request.
   */
  private static attachOAuth2(
    effectiveConfig: IngestorConfig,
    resolvedRoute: ResolvedRoute,
    caller: string,
  ): void {
    if (!resolvedRoute.oauth2) return;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- private property consumed by poll factory
    (effectiveConfig as any)._oauth2Route = resolvedRoute;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- ditto
    (effectiveConfig as any)._caller = caller;
  }

  /**
   * Give a listener the connection's allowlist. A poll URL is checked against
   * it (listener params, agent-settable through set_listener_params, are
   * substituted into it), and so is every redirect hop of a poll, a Slack
   * apps.connections.open call, or a webhook lifecycle request (list /
   * register / unregister), whose URLs carry agent-set listener params
   * (GitHub's repoFilter) and upstream-supplied webhook IDs.
   * `effectiveConfig` is already a merged copy; the webhook block is copied
   * too, so a shared template object isn't mutated.
   */
  private static attachAllowlist(
    effectiveConfig: IngestorConfig,
    resolvedRoute: ResolvedRoute,
  ): void {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- private property consumed by the poll and Slack factories
    (effectiveConfig as any)._allowedEndpoints = resolvedRoute.allowedEndpoints;
    // Which addresses the listener may connect to: public only, unless the
    // operator opened this custom connector to the private network.
    const egress = egressPolicyFor(resolvedRoute.allowPrivateNetwork);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- private property consumed by every listener factory
    (effectiveConfig as any)._egress = egress;
    if (!effectiveConfig.webhook) return;
    effectiveConfig.webhook = {
      ...effectiveConfig.webhook,
      _allowedEndpoints: resolvedRoute.allowedEndpoints,
      _egress: egress,
    } as typeof effectiveConfig.webhook;
  }

  private initTriggerEngines(): void {
    const config = this.getConfig();
    this.triggersPending = false;

    for (const [callerAlias, callerConfig] of Object.entries(config.callers)) {
      if (!callerConfig.triggerRules || callerConfig.triggerRules.length === 0) continue;

      // Resolve caller-level secrets for API key access
      const callerEnvResolved = resolveSecrets(callerConfig.env ?? {});

      const engine = new TriggerRuleEngine(callerConfig.triggerRules, callerEnvResolved);
      if (engine.activeRuleCount === 0) continue;

      this.triggerEngines.set(callerAlias, engine);

      log.info(`Trigger rule engine for ${callerAlias}: ${engine.activeRuleCount} active rule(s)`);
    }
  }

  /**
   * Stop all running ingestors. Called during graceful shutdown.
   */
  async stopAll(): Promise<void> {
    this.shutDown = true;
    clearTimeout(this.configRetry);
    this.configRetry = undefined;
    clearTimeout(this.overrideCheck);
    this.overrideCheck = undefined;
    this.heldForSecrets.clear();
    this.overtake('');
    // Starts still in progress must not leave anything running.
    for (const attempt of this.starting.values()) attempt.cancelled = true;
    const stops = Array.from(this.ingestors.entries()).map(async ([key, ingestor]) => {
      log.info(`Stopping ${key}`);
      try {
        await ingestor.stop(true);
      } catch (err) {
        log.error(`Error stopping ${key}:`, err);
      }
    });
    await Promise.all(stops);
    for (const ingestor of this.ingestors.values()) this.discard(ingestor);
    this.ingestors.clear();
  }

  /**
   * Get events for a specific caller and connection, optionally filtered by instance.
   * When instanceId is omitted, aggregates events from all instances of that connection.
   */
  getEvents(
    callerAlias: string,
    connectionAlias: string,
    afterId = -1,
    instanceId?: string,
  ): IngestedEvent[] {
    if (instanceId) {
      // Specific instance
      const key = makeKey(callerAlias, connectionAlias, instanceId);
      const ingestor = this.ingestors.get(key);
      if (!ingestor) return [];
      return ingestor.getEvents(afterId);
    }

    // All instances of this connection (including _default)
    const prefix = `${callerAlias}:${connectionAlias}:`;
    const events: IngestedEvent[] = [];
    for (const [key, ingestor] of this.ingestors) {
      if (key.startsWith(prefix)) {
        events.push(...ingestor.getEvents(afterId));
      }
    }
    events.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    return events;
  }

  /**
   * Get events across all ingestors for a caller, sorted chronologically.
   * @param callerAlias  The caller whose events to retrieve.
   * @param afterId  Return events with id > afterId. Pass -1 for all.
   */
  getAllEvents(callerAlias: string, afterId = -1): IngestedEvent[] {
    const events: IngestedEvent[] = [];
    const prefix = `${callerAlias}:`;

    for (const [key, ingestor] of this.ingestors) {
      if (key.startsWith(prefix)) {
        events.push(...ingestor.getEvents(afterId));
      }
    }

    // Sort by receivedAt (ISO strings sort lexicographically)
    events.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    return events;
  }

  /**
   * List every active ingestor instance ("stream") owned by a caller, for
   * `wait_for_events`. Matches on the parsed caller segment rather than a
   * key prefix so one caller's alias can never select another's streams.
   */
  getStreams(
    callerAlias: string,
  ): { connection: string; instanceId: string; ingestor: BaseIngestor }[] {
    const streams: { connection: string; instanceId: string; ingestor: BaseIngestor }[] = [];
    for (const [key, ingestor] of this.ingestors) {
      const { caller, connection, instance } = parseKey(key);
      if (caller !== callerAlias) continue;
      streams.push({ connection, instanceId: instance, ingestor });
    }
    return streams;
  }

  /**
   * Get status of all ingestors for a caller.
   */
  getStatuses(callerAlias: string): IngestorStatus[] {
    const statuses: IngestorStatus[] = [];
    const prefix = `${callerAlias}:`;

    for (const [key, ingestor] of this.ingestors) {
      if (key.startsWith(prefix)) {
        statuses.push(this.statusOf(ingestor));
      }
    }
    for (const status of this.notStartedStatuses()) {
      if (status.callerAlias === callerAlias) {
        const { callerAlias: _caller, ...rest } = status;
        statuses.push(rest);
      }
    }
    return statuses;
  }

  private statusOf(ingestor: BaseIngestor): IngestorStatus {
    const status = ingestor.getStatus();
    return this.stopFailed.has(ingestor) ? { ...status, error: STOP_FAILED } : status;
  }

  /** A status for each configured listener the manager declined to start
   *  (and that isn't running), with the reason as its error. */
  private notStartedStatuses(): (IngestorStatus & { callerAlias: string })[] {
    const out: (IngestorStatus & { callerAlias: string })[] = [];
    for (const [key, { reason, type }] of this.notStarted) {
      if (this.ingestors.has(key)) continue;
      const { caller, connection, instance } = parseKey(key);
      out.push({
        callerAlias: caller,
        connection,
        ...(instance !== DEFAULT_INSTANCE_ID && { instanceId: instance }),
        type,
        state: 'stopped',
        bufferedEvents: 0,
        totalEventsReceived: 0,
        lastEventAt: null,
        error: `Not started: ${reason}`,
      });
    }
    return out;
  }

  /**
   * Get status of every ingestor across all callers, augmented with the
   * owning caller alias. Used by the read-only /admin API to render a global
   * dashboard view without iterating per-caller.
   */
  getAllStatuses(): (IngestorStatus & { callerAlias: string })[] {
    const out: (IngestorStatus & { callerAlias: string })[] = [];
    for (const [key, ingestor] of this.ingestors) {
      const { caller } = parseKey(key);
      out.push({ ...this.statusOf(ingestor), callerAlias: caller });
    }
    out.push(...this.notStartedStatuses());
    return out;
  }

  /**
   * Subscribe to all events from all ingestors (current and future).
   * Used by the SSE /events/stream endpoint to fan out events to CLI watchers.
   */
  onEvent(listener: (event: IngestedEvent) => void): void {
    this.eventListeners.add(listener);
  }

  /** Unsubscribe a global event listener. */
  offEvent(listener: (event: IngestedEvent) => void): void {
    this.eventListeners.delete(listener);
  }

  /** Number of global event listeners currently subscribed (leak checks). */
  get eventListenerCount(): number {
    return this.eventListeners.size;
  }

  /** Forward an ingestor event to all global listeners. */
  private notifyEventListeners(event: IngestedEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Don't let a broken listener crash ingestor event processing
      }
    }
  }

  /**
   * Find all webhook ingestor instances that match a given webhook path.
   * Returns all matching instances across all callers (for fan-out dispatch).
   *
   * @param path - The webhook path segment (e.g., 'github' from /webhooks/github).
   */
  getWebhookIngestors(path: string): WebhookIngestor[] {
    const matches: WebhookIngestor[] = [];
    for (const ingestor of this.ingestors.values()) {
      if (ingestor instanceof WebhookIngestor && ingestor.webhookPath === path) {
        matches.push(ingestor);
      }
    }
    return matches;
  }

  // ── Runtime lifecycle control ──────────────────────────────────────────

  /**
   * Start a single ingestor for a specific caller+connection pair.
   * When instanceId is provided, starts that specific instance.
   * When omitted, starts the default instance (or all instances if listenerInstances is defined).
   */
  async startOne(
    callerAlias: string,
    connectionAlias: string,
    instanceId?: string,
    options?: LifecycleOptions & StartContext,
  ): Promise<LifecycleResult | LifecycleResult[]> {
    const refused = (error: string): LifecycleResult => ({
      success: false,
      connection: connectionAlias,
      ...(instanceId && { instanceId }),
      error,
    });
    if (instanceId) {
      try {
        assertSafeInstanceId(instanceId);
        if (instanceId === DEFAULT_INSTANCE_ID) {
          throw new Error(`Instance ID "${DEFAULT_INSTANCE_ID}" is reserved.`);
        }
      } catch (err) {
        return refused(err instanceof Error ? err.message : String(err));
      }
    }
    const operator = options?.operator === true;
    /** The refusal this start overrides: only one that stands when it is asked for. */
    const overrideFor = (id: string | undefined): RefusalKind | undefined => {
      if (options?.terms) return options.terms(makeKey(callerAlias, connectionAlias, id))?.override;
      if (!operator) return undefined;
      const caller = ownEntry(this.getConfig().callers, callerAlias);
      return (
        caller && IngestorManager.agentStartRefusal(callerAlias, caller, connectionAlias, id)?.kind
      );
    };
    const found = this.lookUp(callerAlias, connectionAlias, instanceId, overrideFor(instanceId));
    if ('error' in found) return refused(found.error);
    const { callerConfig, ingestor } = found;
    const now = IngestorManager.referenceNames(callerAlias, callerConfig, found.rawRoute);
    const ids = Object.keys(ownEntry(callerConfig.listenerInstances, connectionAlias) ?? {});
    const terms = new Map(
      [instanceId, ...ids].map((id) => {
        const key = makeKey(callerAlias, connectionAlias, id);
        const before = options?.terms?.(key)?.references ?? [];
        return [key, { override: overrideFor(id), references: [...new Set([...now, ...before])] }];
      }),
    );
    const start = (id: string | undefined): Promise<LifecycleResult> =>
      this.startOneInstance(
        callerAlias,
        connectionAlias,
        id,
        ingestor.type,
        terms.get(makeKey(callerAlias, connectionAlias, id))!,
      );

    // If listenerInstances is defined, and none is named, start all instances
    const instances = ownEntry(callerConfig.listenerInstances, connectionAlias);
    if (instanceId || !instances || Object.keys(instances).length === 0) return start(instanceId);
    return this.inSequence(`${callerAlias}:${connectionAlias}:`, async (stopped) => {
      const results: LifecycleResult[] = [];
      for (const [instId, instOverrides] of Object.entries(instances)) {
        const key = makeKey(callerAlias, connectionAlias, instId);
        if (listenerDisabled(instOverrides.disabled, key)) continue;
        if (stopped(key) || options?.stopped?.(key)) continue;
        results.push(await start(instId));
      }
      return results;
    });
  }

  /**
   * What the config says now about a listener, or why it may not be started.
   * Throws if the config can't be read.
   */
  private lookUp(
    callerAlias: string,
    connectionAlias: string,
    instanceId: string | undefined,
    override: RefusalKind | undefined,
  ):
    | {
        config: RemoteServerConfig;
        callerConfig: CallerConfig;
        rawRoute: Route;
        ingestor: IngestorConfig;
        /** `override`, if there is anything to override now. */
        overridden: RefusalKind | undefined;
      }
    | { error: string } {
    // From disk in production, or the constructor's snapshot in tests.
    const config = this.getConfig();
    const callerConfig = ownEntry(config.callers, callerAlias);
    if (!callerConfig) return { error: `Unknown caller: ${callerAlias}` };
    if (!callerConfig.connections.includes(connectionAlias)) {
      return { error: `Caller does not have connection: ${connectionAlias}` };
    }
    let resolved: ReturnType<typeof resolveCallerRoutesChecked>;
    try {
      resolved = resolveCallerRoutesChecked(config, callerAlias);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    // By alias, not by position in `connections`: a connection dropped at
    // resolve time (a removed template ID, an invalid google selection, …)
    // leaves no route.
    const rawRoute = resolved.routes.find((r) => r.alias === connectionAlias);
    if (!rawRoute) {
      return {
        error:
          `Connection "${connectionAlias}" is not loaded for this caller: ` +
          (ownEntry(resolved.dropped, connectionAlias) ?? 'see the daemon log'),
      };
    }
    const { ingestor } = rawRoute;
    if (!ingestor) return { error: 'This connection does not have an ingestor.' };
    // Only the operator may start a listener the config doesn't define, or
    // one it marks disabled.
    const refusal = IngestorManager.agentStartRefusal(
      callerAlias,
      callerConfig,
      connectionAlias,
      instanceId,
    );
    return refusal !== undefined && refusal.kind !== override
      ? { error: refusal.message }
      : { config, callerConfig, rawRoute, ingestor, overridden: refusal?.kind };
  }

  /**
   * Why an agent (not the operator) may not start this listener, or undefined
   * if it may. An agent may start only what the operator's config defines and
   * hasn't disabled:
   *  - a named instance must be an entry in `listenerInstances`, and not
   *    `disabled` (an ID the config doesn't name would be an ad-hoc consumer);
   *  - the connection's listener must not be `disabled` in
   *    `ingestorOverrides`: that disables every instance of it, named or not.
   * Starting every instance (no ID on a multi-instance connection) already
   * skips disabled ones.
   */
  static agentStartRefusal(
    callerAlias: string,
    callerConfig: CallerConfig,
    connectionAlias: string,
    instanceId: string | undefined,
  ): { kind: RefusalKind; message: string } | undefined {
    if (IngestorManager.connectionListenerDisabled(callerAlias, callerConfig, connectionAlias)) {
      return {
        kind: 'connection_disabled',
        message:
          `The listener for connection "${connectionAlias}" is disabled by the operator. ` +
          'The operator must enable it before it, or any instance of it, can be started.',
      };
    }
    const instances = ownEntry(callerConfig.listenerInstances, connectionAlias);
    if (instanceId !== undefined) {
      const entry = ownEntry(instances, instanceId);
      if (!entry) {
        return {
          kind: 'not_configured',
          message:
            `Listener instance "${instanceId}" is not configured for connection ` +
            `"${connectionAlias}". Only configured instances can be started ` +
            '(list_listener_instances lists them).',
        };
      }
      if (listenerDisabled(entry.disabled, `${callerAlias}:${connectionAlias}:${instanceId}`)) {
        return {
          kind: 'instance_disabled',
          message:
            `Listener instance "${instanceId}" of connection "${connectionAlias}" is disabled ` +
            'by the operator. The operator must enable it before it can be started.',
        };
      }
      return undefined;
    }
    return undefined;
  }

  /** The per-instance event budgets out of the limits. */
  private static eventBudget(limits: ListenerLimits): EventBudget {
    return {
      maxEventsPerMinute: limits.maxEventsPerMinute,
      maxEventBytes: limits.maxEventBytes,
      maxBufferBytes: limits.maxBufferBytes,
    };
  }

  /**
   * Why one more named instance may not run, or undefined if it may: at most
   * `maxInstancesGlobal` named instances run at once, across every caller,
   * counting those still starting. Default (single-instance) listeners are
   * one per connection, bounded by the connections themselves, and don't count.
   */
  private globalCapRefusal(
    instanceId: string | undefined,
    limits: ListenerLimits,
  ): string | undefined {
    if (instanceId === undefined) return undefined;
    let named = 0;
    for (const k of this.ingestors.keys()) {
      if (parseKey(k).instance !== DEFAULT_INSTANCE_ID) named++;
    }
    if (named < limits.maxInstancesGlobal) return undefined;
    return (
      `Listener instance "${instanceId}" not started: ${named} listener instance(s) are ` +
      `already running, the global limit is ${limits.maxInstancesGlobal} ` +
      '(listenerLimits.maxInstancesGlobal in remote.config.json).'
    );
  }

  /** Whether the operator disabled this connection's listener as a whole
   *  (`ingestorOverrides[connection].disabled`), which covers every instance.
   *  Fails closed on a non-boolean value (listenerDisabled). */
  static connectionListenerDisabled(
    callerAlias: string,
    callerConfig: CallerConfig,
    connectionAlias: string,
  ): boolean {
    return listenerDisabled(
      ownEntry(callerConfig.ingestorOverrides, connectionAlias)?.disabled,
      `${callerAlias}:${connectionAlias}`,
    );
  }

  /**
   * Internal: start a single specific instance. Concurrent starts of one key
   * share a single attempt, so they can't create two consumers.
   */
  private startOneInstance(
    callerAlias: string,
    connectionAlias: string,
    instanceId: string | undefined,
    /** For its status, if it isn't started. */
    type: IngestorConfig['type'],
    terms: StartTerms,
  ): Promise<LifecycleResult> {
    const key = makeKey(callerAlias, connectionAlias, instanceId);
    const inFlight = this.starting.get(key);
    // A cancelled attempt (stopped mid-start) is not joined: its result
    // would report a listener that is no longer running.
    if (inFlight && !inFlight.cancelled) return inFlight.result;
    const attempt: StartAttempt = { result: Promise.resolve(undefined as never), cancelled: false };
    attempt.result = this.startOneInstanceNow(
      attempt,
      callerAlias,
      connectionAlias,
      instanceId,
      type,
      terms,
    ).finally(() => {
      if (this.starting.get(key) === attempt) this.starting.delete(key);
    });
    this.starting.set(key, attempt);
    return attempt.result;
  }

  private async startOneInstanceNow(
    attempt: StartAttempt,
    callerAlias: string,
    connectionAlias: string,
    instanceId: string | undefined,
    type: IngestorConfig['type'],
    terms: StartTerms,
  ): Promise<LifecycleResult> {
    const key = makeKey(callerAlias, connectionAlias, instanceId);
    // If already running, return current status
    const existing = this.ingestors.get(key);
    if (existing) {
      const status = existing.getStatus();
      if (
        status.state === 'connected' ||
        status.state === 'starting' ||
        status.state === 'reconnecting'
      ) {
        return { success: true, connection: connectionAlias, instanceId, state: status.state };
      }
      // Stopped or failed: stop it properly (an errored listener can still
      // hold a timer or socket) before replacing it, so only one remains.
      this.ingestors.delete(key);
      this.discard(existing);
      try {
        await existing.stop();
      } catch (err) {
        log.error(`Error stopping ${key} before restarting it:`, err);
      }
      if (attempt.cancelled) return IngestorManager.stoppedMidStart(connectionAlias, instanceId);
      // Another start may have filled the slot meanwhile.
      const replaced = this.ingestors.get(key);
      if (replaced) {
        return {
          success: true,
          connection: connectionAlias,
          instanceId,
          state: replaced.getStatus().state,
        };
      }
    }

    let ingestor: BaseIngestor | string;
    try {
      ingestor = this.create(callerAlias, connectionAlias, instanceId, type, terms);
    } catch (err) {
      // Only this one: the others being started one after another still are.
      log.error(`Could not create ${key}:`, err);
      ingestor = 'It could not be created. The operator can see why in the daemon log.';
      this.notStarted.set(key, { reason: ingestor, type });
    }
    if (typeof ingestor === 'string') {
      return { success: false, connection: connectionAlias, instanceId, error: ingestor };
    }

    try {
      await ingestor.start();
      // Stopped while starting: the stop removed it from the map, and the
      // ingestor itself honours a stop that lands mid-start. Stop it again
      // anyway, so nothing untracked keeps running, and say it isn't running.
      if (attempt.cancelled || this.ingestors.get(key) !== ingestor) {
        await ingestor.stop().catch((err: unknown) => {
          log.error(`Error stopping ${key} after it was stopped mid-start:`, err);
        });
        return IngestorManager.stoppedMidStart(connectionAlias, instanceId);
      }
      return {
        success: true,
        connection: connectionAlias,
        instanceId,
        state: ingestor.getStatus().state,
      };
    } catch (err) {
      log.error(`Failed to start ${key}:`, err);
      return {
        success: false,
        connection: connectionAlias,
        instanceId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Create a listener and register it as running, or say why not. The one
   * place that does, and it takes names only: whatever a start waited for
   * before this, the listener gets what the config says now. Synchronous, so
   * an edit or a new 1Password value comes either before it, and is used, or
   * after it, and finds the listener registered or held.
   */
  private create(
    callerAlias: string,
    connectionAlias: string,
    instanceId: string | undefined,
    type: IngestorConfig['type'],
    terms: StartTerms,
  ): BaseIngestor | string {
    const key = makeKey(callerAlias, connectionAlias, instanceId);
    let found: ReturnType<IngestorManager['lookUp']>;
    try {
      found = this.lookUp(callerAlias, connectionAlias, instanceId, terms.override);
    } catch (err) {
      return this.holdUnreadable(key, type, err);
    }
    if ('error' in found) {
      log.info(`Not starting ${key}: ${found.error}`);
      return found.error;
    }
    const { config, callerConfig, rawRoute } = found;
    /** Shown by ingestor_status and list_listener_instances. */
    const refuse = (reason: string): string => {
      log.warn(`Not starting ${key}: ${reason}`);
      this.notStarted.set(key, { reason, type });
      return reason;
    };
    // The operator is held to the cap too.
    const limits = resolveListenerLimits(config);
    const capped = this.globalCapRefusal(instanceId, limits);
    if (capped) return refuse(capped);

    const env = resolveSecrets(callerConfig.env ?? {});
    const [resolvedRoute] = resolveRoutes([rawRoute], env, callerAlias);
    if (resolvedRoute.unavailableSecrets) {
      log.warn(`Not starting ${key}: a 1Password reference it uses has no value`);
      const reason = connectionUnavailableMessage(connectionAlias);
      return this.hold(key, type, reason, resolvedRoute.unavailableSecrets);
    }
    if (terms.references.some((name) => !Object.hasOwn(resolvedRoute.secrets, name))) {
      return refuse(SECRET_DELETED);
    }

    // Merge caller overrides (typed listener params promoted) into a copy of
    // the template config. A param that can't take effect refuses the start.
    // The operator's connection-level filters bind every instance.
    // Own-property lookups: instanceId arrives from control_listener.
    const connectionOverrides = ownEntry(callerConfig.ingestorOverrides, connectionAlias);
    const overrides = instanceId
      ? ownEntry(ownEntry(callerConfig.listenerInstances, connectionAlias), instanceId)
      : connectionOverrides;
    const prepared = IngestorManager.prepareOverrides(
      key,
      rawRoute,
      overrides,
      instanceId ? connectionOverrides : undefined,
    );
    if ('error' in prepared) return refuse(prepared.error);
    const effective = prepared.overrides;
    const effectiveConfig = IngestorManager.mergeIngestorConfig(found.ingestor, effective);

    // Apply instance params to config and secrets
    // Listener configs are template-authored, so they get header-only secrets
    // (the Discord gateway needs DISCORD_BOT_TOKEN), but never SigV4 signing
    // credentials. Caller-supplied params only ever land as *values* in this
    // map, and placeholder resolution is single-pass, so a param can't name a
    // secret.
    const instanceSecrets = { ...templateSecrets(resolvedRoute) };
    if (overrides?.params && rawRoute.listenerConfig) {
      IngestorManager.applyInstanceParams(
        effectiveConfig,
        instanceSecrets,
        overrides.params,
        rawRoute.listenerConfig.fields,
      );
    }

    // For poll ingestors, attach the resolved route headers so the factory
    // can pass them through for authenticated HTTP requests.
    if (effectiveConfig.type === 'poll') {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- private property consumed by poll factory
      (effectiveConfig as any)._resolvedRouteHeaders = resolvedRoute.headers;
      IngestorManager.attachOAuth2(effectiveConfig, resolvedRoute, callerAlias);
    }
    IngestorManager.attachAllowlist(effectiveConfig, resolvedRoute);

    const ingestor = createIngestor(
      connectionAlias,
      effectiveConfig,
      instanceSecrets,
      effective?.bufferSize,
      instanceId,
    );
    if (!ingestor) return 'Failed to create ingestor.';
    this.attachReplayStore(key, ingestor);
    ingestor.callerAlias = callerAlias;
    ingestor.setWithheldSecrets({
      ...withheldSecretValues(resolvedRoute),
      ...previousSecretValues(resolvedRoute, 'withheld'),
      // Secret-typed listener params are write-only (listener-redaction.ts):
      // an upstream echoing one must not hand it to the agent in an event.
      ...secretParamValues(overrides?.params, rawRoute.listenerConfig?.fields),
    });
    this.applyBudgets(key, ingestor, limits);
    this.ingestors.set(key, ingestor);
    this.notStarted.delete(key);
    this.heldForSecrets.delete(key);
    const { secrets, secretReferences } = resolvedRoute;
    this.startedWith.set(ingestor, { secrets, secretReferences, override: found.overridden });
    if (found.overridden) this.watchOverrides();

    // Forward events to global listeners (SSE streams, etc.)
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- BaseIngestor extends EventEmitter; .on() is inherited
    (ingestor as any).on('event', (event: IngestedEvent) => {
      this.notifyEventListeners(event);
      // By caller, when the event arrives: a restarted listener is a new object.
      this.triggerEngines.get(callerAlias)?.handleEvent(event);
    });

    log.info(`Starting ${effectiveConfig.type} ingestor for ${key}`);
    return ingestor;
  }

  /**
   * Stop a single ingestor for a specific caller+connection pair.
   * When instanceId is provided, stops that specific instance.
   * When omitted, stops all instances of that connection.
   */
  async stopOne(
    callerAlias: string,
    connectionAlias: string,
    instanceId?: string,
    options?: { permanent?: boolean },
  ): Promise<LifecycleResult | LifecycleResult[]> {
    const prefix = `${callerAlias}:${connectionAlias}:`;
    // A restart, or a start of several, must not undo this stop.
    let unheld = this.overtake(
      instanceId ? makeKey(callerAlias, connectionAlias, instanceId) : prefix,
    );
    const stopped: LifecycleResult = {
      success: true,
      connection: connectionAlias,
      ...(instanceId && { instanceId }),
      state: 'stopped',
    };

    if (instanceId) {
      const result = await this.stopOneInstance(callerAlias, connectionAlias, instanceId, options);
      return unheld && !this.has(callerAlias, connectionAlias, instanceId) ? stopped : result;
    }

    // Stop all instances for this connection, those just being started too
    const keysToStop = [...new Set([...this.ingestors.keys(), ...this.starting.keys()])].filter(
      (k) => k.startsWith(prefix),
    );
    // Those waiting for a 1Password value must not start when it arrives.
    for (const key of [...this.heldForSecrets.keys()]) {
      if (key.startsWith(prefix)) unheld = this.heldForSecrets.delete(key);
    }

    if (keysToStop.length === 0) {
      if (unheld) return stopped;
      return {
        success: false,
        connection: connectionAlias,
        error: 'No ingestor running for this connection.',
      };
    }

    if (keysToStop.length === 1) {
      const parsed = parseKey(keysToStop[0]);
      const instId = parsed.instance === DEFAULT_INSTANCE_ID ? undefined : parsed.instance;
      return this.stopOneInstance(callerAlias, connectionAlias, instId, options);
    }

    const results: LifecycleResult[] = [];
    for (const key of keysToStop) {
      const parsed = parseKey(key);
      const instId = parsed.instance === DEFAULT_INSTANCE_ID ? undefined : parsed.instance;
      results.push(await this.stopOneInstance(callerAlias, connectionAlias, instId, options));
    }
    return results;
  }

  /** The result of a start that a stop overtook. */
  private static stoppedMidStart(
    connectionAlias: string,
    instanceId: string | undefined,
  ): LifecycleResult {
    return {
      success: false,
      connection: connectionAlias,
      instanceId,
      state: 'stopped',
      error: 'The listener was stopped while it was starting.',
    };
  }

  /** Internal: stop a single specific instance. */
  private async stopOneInstance(
    callerAlias: string,
    connectionAlias: string,
    instanceId: string | undefined,
    options?: { permanent?: boolean },
  ): Promise<LifecycleResult> {
    const key = makeKey(callerAlias, connectionAlias, instanceId ?? DEFAULT_INSTANCE_ID);
    // A start in progress is cancelled: it must not leave a listener running
    // after this stop, and a later start must not join it.
    const inFlight = this.starting.get(key);
    if (inFlight) inFlight.cancelled = true;
    // Stopped by someone: a value arriving later must not start it.
    const held = this.heldForSecrets.delete(key);
    const ingestor = this.ingestors.get(key);
    const startedWith = ingestor && this.startedWith.get(ingestor);
    if (ingestor) this.startedWith.delete(ingestor);

    if (!ingestor) {
      if (inFlight || held) {
        return { success: true, connection: connectionAlias, instanceId, state: 'stopped' };
      }
      return {
        success: false,
        connection: connectionAlias,
        instanceId,
        error: 'No ingestor running for this connection.',
      };
    }

    log.info(`Stopping ${key}`);
    try {
      await ingestor.stop(options?.permanent);
      // A start after this stop began may already have put a new one here.
      if (this.ingestors.get(key) === ingestor) this.ingestors.delete(key);
      this.discard(ingestor);
      if (options?.permanent) {
        this.rateWindows.delete(key);
        this.notStarted.delete(key);
        // The instance is deleted: its replay bindings go with it.
        this.replayStores.get(key)?.destroy();
        this.replayStores.delete(key);
      }
      return { success: true, connection: connectionAlias, instanceId, state: 'stopped' };
    } catch (err) {
      log.error(`Error stopping ${key}:`, err);
      // It may still run: later edits must reach it.
      if (startedWith) this.startedWith.set(ingestor, startedWith);
      this.stopFailed.add(ingestor);
      return {
        success: false,
        connection: connectionAlias,
        instanceId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Restart a single ingestor (stop + start). Useful after configuration changes.
   */
  async restartOne(
    callerAlias: string,
    connectionAlias: string,
    instanceId?: string,
    options?: LifecycleOptions,
  ): Promise<LifecycleResult | LifecycleResult[]> {
    const callerConfig = ownEntry(this.getConfig().callers, callerAlias);
    // An agent restart of a listener it may not start is refused up front,
    // before anything is stopped. (It can still stop one with action "stop".)
    const refusal =
      callerConfig &&
      IngestorManager.agentStartRefusal(callerAlias, callerConfig, connectionAlias, instanceId);
    if (refusal && !options?.operator) {
      return {
        success: false,
        connection: connectionAlias,
        ...(instanceId && { instanceId }),
        error: refusal.message,
      };
    }
    const overrides = new Map<string, RefusalKind | undefined>();
    const ids = Object.keys(ownEntry(callerConfig?.listenerInstances, connectionAlias) ?? {});
    for (const id of options?.operator && callerConfig ? [instanceId, ...ids] : []) {
      overrides.set(
        makeKey(callerAlias, connectionAlias, id),
        IngestorManager.agentStartRefusal(callerAlias, callerConfig!, connectionAlias, id)?.kind,
      );
    }
    return this.restart(callerAlias, connectionAlias, instanceId, (key) => overrides.get(key));
  }

  /**
   * Stop, then start from what the config says after the stop. If it can't be
   * read then, what was stopped is held (see heldForSecrets).
   */
  private async restart(
    callerAlias: string,
    connectionAlias: string,
    instanceId: string | undefined,
    /** The refusal the operator overrides for a key, if any. */
    override: (key: string) => RefusalKind | undefined,
  ): Promise<LifecycleResult | LifecycleResult[]> {
    // Stop all matching instances
    const prefix = instanceId
      ? makeKey(callerAlias, connectionAlias, instanceId)
      : `${callerAlias}:${connectionAlias}:`;

    return this.inSequence(prefix, async (stopped) => {
      const running = [...this.ingestors].filter(([key]) => covers(prefix, key));
      const references = new Map(
        running.map(([key, ingestor]) => [
          key,
          Object.keys(this.startedWith.get(ingestor)?.secretReferences ?? {}),
        ]),
      );
      for (const [key] of running) {
        const parsed = parseKey(key);
        const instId = parsed.instance === DEFAULT_INSTANCE_ID ? undefined : parsed.instance;
        await this.stopOneInstance(callerAlias, connectionAlias, instId);
      }
      // Those stopped by someone meanwhile stay stopped.
      const again = running.filter(([key]) => !stopped(key));
      if (running.length > 0 && again.length === 0) {
        return IngestorManager.stoppedMidStart(connectionAlias, instanceId);
      }

      try {
        this.getConfig();
      } catch (err) {
        for (const [key, was] of again) {
          if (!this.ingestors.has(key)) this.holdUnreadable(key, was.getStatus().type, err);
        }
        throw err;
      }
      return this.startOne(callerAlias, connectionAlias, instanceId, {
        stopped,
        terms: (key) => ({ override: override(key), references: references.get(key) ?? [] }),
      });
    });
  }

  /**
   * Check if an ingestor exists (running or otherwise) for a caller+connection pair.
   * When instanceId is provided, checks that specific instance.
   * When omitted, checks if any instance exists for that connection.
   */
  has(callerAlias: string, connectionAlias: string, instanceId?: string): boolean {
    if (instanceId) {
      return this.ingestors.has(makeKey(callerAlias, connectionAlias, instanceId));
    }
    const prefix = `${callerAlias}:${connectionAlias}:`;
    for (const key of this.ingestors.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * A listener's effective overrides: the top-level ones, with typed listener
   * params promoted (listener-fields.ts). An error when a param that should
   * take effect can't (a hand-edited value of the wrong type): starting
   * without it would silently drop it, and for a filter, fail open. Fields
   * that map to nothing are logged.
   */
  private static prepareOverrides(
    key: string,
    rawRoute: Route,
    overrides: IngestorOverrides | undefined,
    connectionOverrides?: IngestorOverrides,
  ): { overrides: IngestorOverrides | undefined } | { error: string } {
    const ingestor = rawRoute.ingestor!;
    const fields = rawRoute.listenerConfig?.fields;
    const unmapped = fields ? unmappedFields(fields, ingestor) : [];
    const unmappedSet = unmapped.filter(
      (k) => overrides?.params && Object.hasOwn(overrides.params, k),
    );
    if (unmappedSet.length > 0) {
      log.warn(
        `${key}: listener param(s) ${unmappedSet.join(', ')} have no effect on a ` +
          `${ingestor.type} listener (the template maps them to nothing)`,
      );
    }
    const {
      overrides: own,
      problems,
      warnings,
    } = effectiveOverrides(overrides, fields, ingestor.type);
    for (const w of warnings) log.warn(`${key}: ${w}`);
    if (problems.length > 0) {
      return { error: `Invalid listener params: ${problems.join('; ')}.` };
    }
    // An instance is held to the operator's connection-level filters.
    const floored = applyConnectionFloor(own, connectionOverrides);
    if ('error' in floored) return { error: floored.error };
    return { overrides: floored.overrides };
  }

  /** Give a webhook listener this key's replay store, persisted under the
   *  config directory (one file per key) and kept across restarts. */
  private attachReplayStore(key: string, ingestor: BaseIngestor): void {
    if (!(ingestor instanceof WebhookIngestor)) return;
    let store = this.replayStores.get(key);
    if (!store) {
      store = new ReplayStore({ file: webhookReplayFile(key) });
      this.replayStores.set(key, store);
    }
    ingestor.attachReplayStore(store);
  }

  /**
   * Merge caller-level ingestor overrides into a copy of the template config.
   * Override fields replace template values; omitted fields inherit the template defaults.
   */
  static mergeIngestorConfig(
    templateConfig: IngestorConfig,
    overrides?: IngestorOverrides,
  ): IngestorConfig {
    // A shallow copy even without overrides: the caller attaches per-route
    // private properties (_allowedEndpoints…) to the result.
    if (!overrides) return { ...templateConfig };

    // Deep-copy to avoid mutating the shared template
    const merged: IngestorConfig = {
      type: templateConfig.type,
      ...(templateConfig.websocket && {
        websocket: { ...templateConfig.websocket },
      }),
      ...(templateConfig.webhook && {
        webhook: { ...templateConfig.webhook },
      }),
      ...(templateConfig.poll && {
        poll: { ...templateConfig.poll },
      }),
    };

    // Apply WebSocket-specific overrides
    if (merged.websocket) {
      const ws: WebSocketIngestorConfig = merged.websocket;
      if (overrides.intents !== undefined) ws.intents = overrides.intents;
      if (overrides.eventFilter !== undefined) ws.eventFilter = overrides.eventFilter;
      if (overrides.guildIds !== undefined) ws.guildIds = overrides.guildIds;
      if (overrides.channelIds !== undefined) ws.channelIds = overrides.channelIds;
      if (overrides.userIds !== undefined) ws.userIds = overrides.userIds;
    }

    // Apply webhook-specific overrides
    if (merged.webhook) {
      if (overrides.eventFilter !== undefined) merged.webhook.eventFilter = overrides.eventFilter;
    }

    // Apply poll-specific overrides
    if (merged.poll) {
      if (overrides.intervalMs !== undefined) merged.poll.intervalMs = overrides.intervalMs;
    }

    return merged;
  }

  /**
   * Apply instance-specific params from IngestorOverrides to the effective config and secrets.
   *
   * For each param, checks the connection's listenerConfig fields:
   *   - If the field has `overrideKey`, injects `params[key]` as `secrets[overrideKey]`
   *     (used by poll ingestors for URL template resolution, e.g., REDDIT_SUBREDDIT).
   *   - If the field has `instanceKey` and the config is a webhook, attaches
   *     the value to the webhook config for payload discrimination (e.g., _boardId for Trello).
   * Params that map to a typed override (eventFilter, intervalMs, bufferSize…)
   * were already promoted by prepareOverrides; listener-fields.ts lists every route.
   */
  static applyInstanceParams(
    config: IngestorConfig,
    secrets: Record<string, string>,
    params: Record<string, unknown>,
    fields: ListenerConfigField[],
  ): void {
    const fieldsByKey = new Map(fields.map((f) => [f.key, f]));

    for (const [paramKey, paramValue] of Object.entries(params)) {
      const field = fieldsByKey.get(paramKey);
      if (!field) continue;

      // overrideKey: inject as a secret for ${VAR} placeholder resolution
      if (field.overrideKey && typeof paramValue === 'string') {
        secrets[field.overrideKey] = paramValue;
      }

      // instanceKey on webhook config: attach for payload discrimination
      // Also inject into secrets for lifecycle ${VAR} template resolution
      if (field.instanceKey && config.webhook) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
        (config.webhook as any)[`_${paramKey}`] = paramValue;
        if (typeof paramValue === 'string') {
          secrets[paramKey] = paramValue;
        } else if (
          Array.isArray(paramValue) &&
          paramValue.length > 0 &&
          typeof paramValue[0] === 'string'
        ) {
          // For text[] instanceKey fields, inject the first element into secrets
          // for lifecycle URL ${VAR} resolution (e.g., repoFilter → "owner/repo")
          secrets[paramKey] = paramValue[0];
        }
      }
    }
  }
}

// Export key helpers for testing
export { makeKey, parseKey, DEFAULT_INSTANCE_ID };
