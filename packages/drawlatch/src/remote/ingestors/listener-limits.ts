/**
 * Ceilings on listener instances, limits on listener param values, and the
 * event budgets (per instance, per caller and daemon-wide).
 *
 * Every listener instance costs a socket or a recurring upstream request plus
 * a buffer, and instances persist in the config, so an agent able to create
 * them without bound could exhaust the daemon (and the upstream API's rate
 * limit) for good. The limits here are applied before anything is saved:
 *
 *  - instance ceilings, per connection per caller, per caller across its
 *    connections, and across every caller (`set_listener_params` with
 *    `create_instance`). The operator (dashboard) may exceed the first two,
 *    never the global one. The manager applies the global one again when it
 *    runs instances, so a config that already holds more starts only that
 *    many;
 *  - typed param values, checked against each schema field (type, options,
 *    pattern, min/max) plus size limits that hold whatever the template says;
 *  - event budgets: per instance (BaseIngestor.setBudget), and a daemon-wide
 *    byte pool with a share per caller (event-pool.ts).
 *
 * Only the operator sets these, as `listenerLimits` in remote.config.json. No
 * tool writes that key. Every setting is a positive integer: 0, like any
 * other invalid value, falls back to the default with a warning. There is no
 * "unlimited"; to loosen a budget, set it high.
 */
import type {
  CallerConfig,
  ListenerLimitsConfig,
  RemoteServerConfig,
} from '../../shared/config.js';
import type { ListenerConfigField } from '../../shared/listener-config.js';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('ingestor');

/** Every setting, with a value. Mirrors ListenerLimitsConfig in shared/config.ts. */
export interface ListenerLimits extends ListenerLimitsConfig {
  /** Named instances one caller may have on one connection. Agent path only. */
  maxInstancesPerConnection: number;
  /** Named instances one caller may have across all its connections. Agent path only. */
  maxInstancesPerCaller: number;
  /** Named instances across every caller, configured or running. Applies to
   *  the operator too, and to boot. */
  maxInstancesGlobal: number;
  /** Longest new instance ID. */
  maxInstanceIdLength: number;
  /** Longest string param value (or element of a list). */
  maxParamStringLength: number;
  /** Most elements in a list param (`text[]`, `multiselect`): the fan-out bound. */
  maxParamArrayLength: number;
  /** Largest serialized params object of one listener, after the merge. */
  maxParamsBytes: number;
  /** Smallest `intervalMs` param accepted, whatever the template's own minimum. */
  minPollIntervalMs: number;
  /** Events one instance may buffer per fixed one-minute window; the rest
   *  are dropped. */
  maxEventsPerMinute: number;
  /** Largest event payload buffered as is; a bigger one is replaced by a
   *  stub saying so. */
  maxEventBytes: number;
  /** Payload bytes one instance's buffer may hold; its oldest events are
   *  evicted to stay under it. */
  maxBufferBytes: number;
  /** Payload bytes one caller's listeners may hold together. */
  maxCallerEventBytes: number;
  /** Payload bytes every listener of every caller may hold together. */
  maxEventPoolBytes: number;
}

export const DEFAULT_LISTENER_LIMITS: Readonly<ListenerLimits> = Object.freeze({
  maxInstancesPerConnection: 10,
  maxInstancesPerCaller: 25,
  maxInstancesGlobal: 100,
  maxInstanceIdLength: 64,
  maxParamStringLength: 1024,
  maxParamArrayLength: 100,
  maxParamsBytes: 16 * 1024,
  minPollIntervalMs: 5_000,
  maxEventsPerMinute: 6_000,
  maxEventBytes: 1024 * 1024,
  maxBufferBytes: 4 * 1024 * 1024,
  maxCallerEventBytes: 64 * 1024 * 1024,
  maxEventPoolBytes: 256 * 1024 * 1024,
});

const warnedSettings = new Set<string>();

/**
 * The effective limits: the operator's `listenerLimits`, each setting falling
 * back to its default when absent or not a positive integer (logged once).
 */
export function resolveListenerLimits(
  config: Pick<RemoteServerConfig, 'listenerLimits'>,
): ListenerLimits {
  const raw: unknown = config.listenerLimits;
  const limits: ListenerLimits = { ...DEFAULT_LISTENER_LIMITS };
  if (raw === undefined) return limits;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnOnce('listenerLimits', 'listenerLimits must be an object; using the defaults.');
    return limits;
  }
  for (const name of Object.keys(DEFAULT_LISTENER_LIMITS) as (keyof ListenerLimits)[]) {
    if (!Object.hasOwn(raw, name)) continue;
    const value = (raw as Record<string, unknown>)[name];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      limits[name] = value;
    } else {
      warnOnce(
        `listenerLimits.${name}`,
        `listenerLimits.${name} must be a positive integer; using the default ` +
          `(${DEFAULT_LISTENER_LIMITS[name]}).`,
      );
    }
  }
  for (const name of Object.keys(raw)) {
    if (!Object.hasOwn(DEFAULT_LISTENER_LIMITS, name)) {
      warnOnce(`listenerLimits.${name}`, `Unknown setting listenerLimits.${name}; ignored.`);
    }
  }
  return limits;
}

function warnOnce(key: string, message: string): void {
  if (warnedSettings.has(key)) return;
  warnedSettings.add(key);
  log.warn(message);
}

// ── Instance ceilings ───────────────────────────────────────────────────────

function countOf(map: Record<string, unknown> | undefined): number {
  return map && typeof map === 'object' ? Object.keys(map).length : 0;
}

/** Named instances a caller has configured, across its connections. */
export function callerInstanceCount(caller: CallerConfig | undefined): number {
  let total = 0;
  for (const instances of Object.values(caller?.listenerInstances ?? {})) {
    total += countOf(instances);
  }
  return total;
}

/** Named instances configured across every caller. */
export function globalInstanceCount(config: RemoteServerConfig): number {
  let total = 0;
  for (const caller of Object.values(config.callers)) total += callerInstanceCount(caller);
  return total;
}

/**
 * Why a new named instance may not be created, or undefined if it may. Call
 * before anything is written, with the config as loaded (the new instance
 * not yet in it).
 */
export function instanceCeilingRefusal(
  config: RemoteServerConfig,
  callerAlias: string,
  connection: string,
  operator: boolean,
  limits: ListenerLimits,
): string | undefined {
  const caller = Object.hasOwn(config.callers, callerAlias)
    ? config.callers[callerAlias]
    : undefined;
  const onConnection = countOf(
    caller?.listenerInstances && Object.hasOwn(caller.listenerInstances, connection)
      ? caller.listenerInstances[connection]
      : undefined,
  );
  if (!operator && onConnection >= limits.maxInstancesPerConnection) {
    return (
      `Instance limit reached: connection "${connection}" already has ${onConnection} listener ` +
      `instance(s), the most an agent may create is ${limits.maxInstancesPerConnection}. ` +
      'Delete one first, or ask the operator.'
    );
  }
  const onCaller = callerInstanceCount(caller);
  if (!operator && onCaller >= limits.maxInstancesPerCaller) {
    return (
      `Instance limit reached: this caller already has ${onCaller} listener instance(s) across ` +
      `its connections, the most an agent may create is ${limits.maxInstancesPerCaller}. ` +
      'Delete one first, or ask the operator.'
    );
  }
  const global = globalInstanceCount(config);
  if (global >= limits.maxInstancesGlobal) {
    return (
      `Instance limit reached: the daemon already has ${global} listener instance(s), its ` +
      `global limit is ${limits.maxInstancesGlobal} (listenerLimits.maxInstancesGlobal in ` +
      'remote.config.json).'
    );
  }
  return undefined;
}

// ── Param values ────────────────────────────────────────────────────────────

/** Field keys whose value is a poll interval in milliseconds. */
const INTERVAL_KEYS = new Set(['intervalMs']);

/** A value that clears a param: the merge keeps the key with it, and the
 *  listener then falls back to its default. */
function isClear(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

/**
 * Check incoming param values against their schema fields and the size
 * limits. Returns an error naming every bad key, or undefined. Keys are
 * assumed already checked against the schema.
 *
 * A value below the minimum poll interval is refused, not clamped: a clamp
 * would store and report a value other than the one asked for, and the
 * caller would believe it got a 1 ms poll.
 */
export function invalidListenerParams(
  params: Record<string, unknown>,
  fields: readonly ListenerConfigField[],
  limits: ListenerLimits,
): string | undefined {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const problems: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    const field = byKey.get(key);
    if (!field || isClear(value)) continue;
    const problem = invalidValue(field, value, limits);
    if (problem) problems.push(`${key}: ${problem}`);
  }
  return problems.length > 0 ? `Invalid listener params. ${problems.join('; ')}.` : undefined;
}

function invalidString(value: unknown, limits: ListenerLimits): string | undefined {
  if (typeof value !== 'string') return `must be a string, got ${describe(value)}`;
  if (value.length > limits.maxParamStringLength) {
    return `is ${value.length} characters, the limit is ${limits.maxParamStringLength}`;
  }
  return undefined;
}

function invalidList(value: unknown, limits: ListenerLimits): string | undefined {
  if (!Array.isArray(value)) return `must be a list of strings, got ${describe(value)}`;
  if (value.length > limits.maxParamArrayLength) {
    return `has ${value.length} entries, the limit is ${limits.maxParamArrayLength}`;
  }
  for (let i = 0; i < value.length; i++) {
    const problem = invalidString(value[i], limits);
    if (problem) return `entry ${i} ${problem}`;
  }
  return undefined;
}

function staticOptions(field: ListenerConfigField): Set<unknown> | undefined {
  if (field.dynamicOptions || !field.options || field.options.length === 0) return undefined;
  return new Set(field.options.map((o) => o.value));
}

function invalidValue(
  field: ListenerConfigField,
  value: unknown,
  limits: ListenerLimits,
): string | undefined {
  switch (field.type) {
    case 'text':
    case 'secret': {
      const problem = invalidString(value, limits);
      if (problem) return problem;
      if (field.pattern && !safeTest(field.pattern, value as string)) {
        return `does not match the pattern ${field.pattern}`;
      }
      return undefined;
    }
    case 'text[]':
      return invalidList(value, limits);
    case 'multiselect': {
      const problem = invalidList(value, limits);
      if (problem) return problem;
      const options = staticOptions(field);
      const unknown = options ? (value as unknown[]).filter((v) => !options.has(v)) : [];
      return unknown.length > 0 ? `unknown option(s) ${JSON.stringify(unknown)}` : undefined;
    }
    case 'select': {
      const options = staticOptions(field);
      if (options)
        return options.has(value) ? undefined : `unknown option ${JSON.stringify(value)}`;
      // Fetched options: their values are strings or numbers.
      if (typeof value === 'number' && Number.isFinite(value)) return undefined;
      return invalidString(value, limits);
    }
    case 'boolean':
      return typeof value === 'boolean'
        ? undefined
        : `must be true or false, got ${describe(value)}`;
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `must be a number, got ${describe(value)}`;
      }
      let min = field.min;
      if (INTERVAL_KEYS.has(field.key)) min = Math.max(min ?? 0, limits.minPollIntervalMs);
      if (min !== undefined && value < min) return `${value} is below the minimum ${min}`;
      if (field.max !== undefined && value > field.max) {
        return `${value} is above the maximum ${field.max}`;
      }
      if (!Number.isSafeInteger(Math.trunc(value))) return `${value} is out of range`;
      return undefined;
    }
    default:
      return undefined;
  }
}

/** A template pattern that fails to compile matches nothing (logged). */
function safeTest(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    warnOnce(`pattern:${pattern}`, `Listener field pattern ${pattern} does not compile.`);
    return false;
  }
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  return `a ${typeof value}`;
}

/** Why the merged params of one listener are too large to save, or undefined. */
export function oversizedParams(
  params: Record<string, unknown>,
  limits: ListenerLimits,
): string | undefined {
  const bytes = Buffer.byteLength(JSON.stringify(params), 'utf8');
  return bytes > limits.maxParamsBytes
    ? `Listener params would be ${bytes} bytes, the limit is ${limits.maxParamsBytes}.`
    : undefined;
}

/** Test hook: forget which settings were warned about. */
export function resetListenerLimitWarnings(): void {
  warnedSettings.clear();
}
