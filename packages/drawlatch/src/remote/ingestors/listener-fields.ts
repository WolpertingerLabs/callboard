/**
 * How each listener schema field (`listenerConfig.fields`) takes effect.
 *
 * `set_listener_params` stores values in the generic `params` bag. Every
 * field must reach the running listener by one of these routes, or be marked
 * `informational`; a field that maps to nothing would be a setting that
 * reports success and does nothing (for a filter, one that fails open):
 *
 *  - `override`: the field's `overrideKey` (or, without one, its `key`) names
 *    a typed ingestor override the listener's type honours (TYPED_OVERRIDES).
 *    The value is promoted to that override, so `params.eventFilter` filters
 *    exactly like a top-level `eventFilter` override.
 *  - `secret`: the field has an `overrideKey` that is not a typed override.
 *    The value becomes that placeholder in the listener's secrets (a poll
 *    URL's `${REDDIT_SUBREDDIT}`).
 *  - `instance`: an `instanceKey` field of a webhook listener. The value is
 *    attached to the webhook config (`_<key>`) for payload discrimination
 *    and lifecycle URLs.
 *  - `informational`: the template says it configures nothing.
 */

import type { IngestorOverrides, ListenerConfigField } from '../../shared/config.js';
import type { IngestorConfig } from './types.js';
import { MAX_BUFFER_SIZE } from './types.js';

export type ListenerFieldEffect = 'override' | 'secret' | 'instance' | 'informational';

type ListType = IngestorConfig['type'];

/** The typed overrides, the listener types that honour each, and its value kind. */
const TYPED_OVERRIDES = {
  eventFilter: { types: ['websocket', 'webhook'], kind: 'list' },
  guildIds: { types: ['websocket'], kind: 'list' },
  channelIds: { types: ['websocket'], kind: 'list' },
  userIds: { types: ['websocket'], kind: 'list' },
  intents: { types: ['websocket'], kind: 'number' },
  intervalMs: { types: ['poll'], kind: 'number' },
  bufferSize: { types: ['websocket', 'webhook', 'poll'], kind: 'number' },
} as const satisfies Record<string, { types: readonly ListType[]; kind: 'list' | 'number' }>;

type TypedOverrideKey = keyof typeof TYPED_OVERRIDES;

function typedOverrideFor(
  field: ListenerConfigField,
  type: ListType,
): TypedOverrideKey | undefined {
  const target = field.overrideKey ?? field.key;
  if (!Object.hasOwn(TYPED_OVERRIDES, target)) return undefined;
  const key = target as TypedOverrideKey;
  return (TYPED_OVERRIDES[key].types as readonly ListType[]).includes(type) ? key : undefined;
}

/** Every effect a field has on a listener of this config. Empty = none. */
export function listenerFieldEffects(
  field: ListenerConfigField,
  ingestor: IngestorConfig,
): ListenerFieldEffect[] {
  const effects: ListenerFieldEffect[] = [];
  if (typedOverrideFor(field, ingestor.type)) effects.push('override');
  else if (field.overrideKey) effects.push('secret');
  if (field.instanceKey && ingestor.type === 'webhook') effects.push('instance');
  if (field.informational === true) effects.push('informational');
  return effects;
}

/**
 * The typed overrides the params promote to. `problems`: a list param (a
 * filter) of the wrong type, which must stop the listener rather than be
 * dropped (dropping a filter fails open). `warnings`: a number param of the
 * wrong type, ignored in favour of the template value. Problems with any that
 * can't be (a value of the wrong type). Values are checked again here
 * because a config can be edited by hand.
 */
export function overridesFromParams(
  params: Record<string, unknown> | undefined,
  fields: readonly ListenerConfigField[],
  type: ListType,
): { overrides: IngestorOverrides; problems: string[]; warnings: string[] } {
  const overrides: Record<string, unknown> = {};
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!params) return { overrides, problems, warnings };
  for (const field of fields) {
    if (!Object.hasOwn(params, field.key)) continue;
    const key = typedOverrideFor(field, type);
    if (!key) continue;
    const value = params[field.key];
    // A cleared param (null, '' or an empty list): inherit the template.
    if (value === null || value === undefined || value === '') continue;
    if (TYPED_OVERRIDES[key].kind === 'list') {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        problems.push(`${field.key} must be a list of strings`);
        continue;
      }
      if (value.length === 0) continue;
      overrides[key] = [...value];
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        warnings.push(`listener param ${field.key} is not a number; using the template value`);
        continue;
      }
      overrides[key] = key === 'bufferSize' ? clampBufferSize(value) : value;
    }
  }
  return { overrides: overrides, problems, warnings };
}

/** A ring-buffer capacity within [1, MAX_BUFFER_SIZE]. */
export function clampBufferSize(value: number): number {
  return Math.min(MAX_BUFFER_SIZE, Math.max(1, Math.floor(value)));
}

/**
 * The overrides a listener runs with: the operator's top-level overrides,
 * with typed overrides promoted from `params` filling in what they don't set.
 * A top-level value wins: it is the operator's, written in the config by
 * hand, and a param (agent-settable) must not widen it.
 */
export function effectiveOverrides(
  overrides: IngestorOverrides | undefined,
  fields: readonly ListenerConfigField[] | undefined,
  type: ListType,
): { overrides: IngestorOverrides | undefined; problems: string[]; warnings: string[] } {
  if (!overrides) return { overrides, problems: [], warnings: [] };
  const promoted = overridesFromParams(overrides.params, fields ?? [], type);
  const merged: IngestorOverrides = { ...promoted.overrides };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
  }
  if (typeof merged.bufferSize === 'number' && Number.isFinite(merged.bufferSize)) {
    merged.bufferSize = clampBufferSize(merged.bufferSize);
  }
  return { overrides: merged, problems: promoted.problems, warnings: promoted.warnings };
}

/**
 * Keys of `params` whose typed override is also set at the top level of the
 * same overrides entry, which wins: the param is saved but has no effect.
 */
export function shadowedParams(
  overrides: IngestorOverrides | undefined,
  fields: readonly ListenerConfigField[],
  type: ListType,
  paramKeys: readonly string[],
): string[] {
  if (!overrides) return [];
  const shadowed: string[] = [];
  for (const key of paramKeys) {
    const field = fields.find((f) => f.key === key);
    if (!field) continue;
    const target = typedOverrideFor(field, type);
    if (target && overrides[target] !== undefined) shadowed.push(key);
  }
  return shadowed;
}

/** Fields of a schema that map to no effect on this listener (logged by the manager). */
export function unmappedFields(
  fields: readonly ListenerConfigField[],
  ingestor: IngestorConfig,
): string[] {
  return fields.filter((f) => listenerFieldEffects(f, ingestor).length === 0).map((f) => f.key);
}

/** Typed overrides that only narrow what a listener captures. */
const NARROWING_LISTS = ['eventFilter', 'guildIds', 'channelIds', 'userIds'] as const;

/**
 * Hold an instance to its connection's operator-set overrides
 * (`ingestorOverrides[connection]`, top-level fields only): the narrowing
 * ones are a floor, so an instance (which an agent can create) never
 * captures more than the operator allowed for the connection.
 *
 *  - A list filter (`eventFilter`, `guildIds`, `channelIds`, `userIds`): the
 *    instance's own list intersected with the connection's, or the
 *    connection's when the instance sets none. An empty intersection would
 *    read as "all", so it refuses the start instead.
 *  - `intents`: the instance's bits ANDed with the connection's, or the
 *    connection's when the instance sets none.
 *
 * Other overrides (`intervalMs`, `bufferSize`) don't narrow and aren't inherited.
 */
export function applyConnectionFloor(
  instance: IngestorOverrides | undefined,
  connection: IngestorOverrides | undefined,
): { overrides: IngestorOverrides | undefined } | { error: string } {
  if (!connection) return { overrides: instance };
  const out: IngestorOverrides = { ...(instance ?? {}) };
  for (const key of NARROWING_LISTS) {
    const floor = connection[key];
    if (!Array.isArray(floor) || floor.length === 0) continue;
    const own = out[key];
    if (!Array.isArray(own) || own.length === 0) {
      out[key] = [...floor];
      continue;
    }
    const allowed = new Set(floor);
    const both = own.filter((v) => allowed.has(v));
    if (both.length === 0) {
      return {
        error:
          `The instance's ${key} (${own.join(', ')}) shares nothing with the connection's ` +
          `${key} set by the operator (${floor.join(', ')}).`,
      };
    }
    out[key] = both;
  }
  if (typeof connection.intents === 'number' && Number.isFinite(connection.intents)) {
    out.intents =
      typeof out.intents === 'number' && Number.isFinite(out.intents)
        ? out.intents & connection.intents
        : connection.intents;
  }
  return { overrides: out };
}
