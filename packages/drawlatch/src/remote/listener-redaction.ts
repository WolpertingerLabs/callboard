/**
 * The one projection of stored listener params for anything a caller can
 * read: the listener tools (both the encrypted agent path and the admin API,
 * which calls the same handlers) and the dashboard's connections listing.
 *
 * Listener params are write-only for any field whose schema marks it
 * `type: 'secret'`. Fail-safe: a key is returned verbatim only when the
 * connection's listener schema declares it with a non-secret type. A secret
 * field, a key the schema doesn't declare, and every key of a connection
 * whose schema can't be found all come back as the presence marker
 * `LISTENER_PARAM_REDACTED` (or are dropped, for the admin listing). Unset
 * values (`undefined`, `null`, `''`) are passed through, so a caller can still
 * tell "set" from "not set" — and nothing else: no prefix, suffix or length.
 *
 * Structured redaction alone doesn't cover free text: an ingestor error or an
 * upstream event can carry a stored value inside a string. `scrubListenerSecrets`
 * replaces every stored secret value (of 4 or more characters) found anywhere
 * in a tool result with a `${listener:…}` placeholder, and
 * `withListenerSecretScrub` applies it to a handler's result and errors.
 */
import {
  compileSecretScrubber,
  loadRemoteConfig,
  scrubSecretsDeep,
  type CallerConfig,
  type RemoteServerConfig,
  type ResolvedRoute,
} from '../shared/config.js';
import { loadConnection } from '../shared/connections.js';
import type { ListenerConfigField } from '../shared/listener-config.js';
import { ownEntry } from '../shared/safe-keys.js';

/** What a write-only listener param reads back as. */
export const LISTENER_PARAM_REDACTED = '[redacted]';

function isUnset(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** Keys any field of the schema declares secret. One secret declaration wins
 *  over any number of non-secret ones for the same key. */
function secretKeys(fields: readonly ListenerConfigField[] | undefined): Set<string> {
  return new Set((fields ?? []).filter((f) => f.type === 'secret').map((f) => f.key));
}

/** Keys the schema declares only with non-secret types: the only ones returned verbatim. */
function readableKeys(fields: readonly ListenerConfigField[] | undefined): Set<string> {
  const secret = secretKeys(fields);
  return new Set(
    (fields ?? []).filter((f) => f.type !== 'secret' && !secret.has(f.key)).map((f) => f.key),
  );
}

/**
 * Project stored params for output. `mode: 'mark'` (the tools) replaces each
 * write-only value with the marker; `mode: 'omit'` (the admin listing) drops it.
 */
export function projectListenerParams(
  params: Record<string, unknown> | undefined,
  fields: readonly ListenerConfigField[] | undefined,
  mode: 'mark' | 'omit' = 'mark',
): Record<string, unknown> {
  const readable = readableKeys(fields);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    if (readable.has(key)) out[key] = value;
    else if (mode === 'mark') out[key] = isUnset(value) ? value : LISTENER_PARAM_REDACTED;
  }
  return out;
}

/** Schema defaults for output: a secret field's default is write-only too. */
export function projectListenerDefaults(
  fields: readonly ListenerConfigField[],
): Record<string, unknown> {
  const secret = secretKeys(fields);
  const defaults: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default === undefined) continue;
    // A secret default already recorded for this key stays masked.
    if (defaults[field.key] === LISTENER_PARAM_REDACTED) continue;
    defaults[field.key] =
      secret.has(field.key) && !isUnset(field.default) ? LISTENER_PARAM_REDACTED : field.default;
  }
  return defaults;
}

/** Schema fields for output (list_listener_configs): masks secret defaults. */
export function projectListenerFields(
  fields: readonly ListenerConfigField[],
): ListenerConfigField[] {
  const secret = secretKeys(fields);
  return fields.map((f) =>
    secret.has(f.key) && !isUnset(f.default) ? { ...f, default: LISTENER_PARAM_REDACTED } : f,
  );
}

function containsMarker(value: unknown): boolean {
  return (
    value === LISTENER_PARAM_REDACTED ||
    (Array.isArray(value) && value.some((v) => v === LISTENER_PARAM_REDACTED))
  );
}

/**
 * Prepare an incoming write. On a write-only key the marker is dropped, so a
 * client that reads params and writes them back unchanged keeps the stored
 * secret instead of storing the marker; clearing stays explicit (`null` or
 * `''`). On a readable key the marker is refused: it would read back looking
 * like a stored secret, and dropping it silently would lose the write.
 */
export function withoutRedactedMarkers(
  params: Record<string, unknown>,
  fields: readonly ListenerConfigField[] | undefined,
): { params: Record<string, unknown> } | { error: string } {
  const readable = readableKeys(fields);
  const refused = Object.entries(params)
    .filter(([key, value]) => readable.has(key) && containsMarker(value))
    .map(([key]) => key);
  if (refused.length > 0) {
    return {
      error:
        `"${LISTENER_PARAM_REDACTED}" is reserved for write-only (secret) fields and can't be ` +
        `stored in: ${refused.join(', ')}.`,
    };
  }
  return {
    params: Object.fromEntries(
      Object.entries(params).filter(([, value]) => value !== LISTENER_PARAM_REDACTED),
    ),
  };
}

function addStrings(name: string, value: unknown, into: Record<string, string>): void {
  if (typeof value === 'string') {
    if (value !== '' && value !== LISTENER_PARAM_REDACTED) into[name] = value;
  } else if (typeof value === 'number' || typeof value === 'bigint') {
    // A numeric secret (a PIN, an account number) appears in text as its
    // decimal form. The scrubber's length floor applies to that form.
    if (typeof value === 'bigint' || Number.isFinite(value)) into[name] = String(value);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => addStrings(`${name}[${i}]`, v, into));
  }
}

function addWriteOnly(
  prefix: string,
  params: Record<string, unknown> | undefined,
  readable: Set<string>,
  into: Record<string, string>,
): void {
  for (const [key, value] of Object.entries(params ?? {})) {
    if (!readable.has(key)) addStrings(`${prefix}.${key}`, value, into);
  }
}

/**
 * The secret-typed param values a listener runs with (name → value, named
 * `listener.<key>`), for its ingestor to scrub from every event it buffers
 * and so from poll_events, wait_for_events, triggers and the event stream.
 * Only secret-typed fields: those are the ones an ingestor ever sends.
 */
export function secretParamValues(
  params: Record<string, unknown> | undefined,
  fields: readonly ListenerConfigField[] | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!params) return out;
  for (const key of secretKeys(fields)) {
    if (Object.hasOwn(params, key)) addStrings(`listener.${key}`, params[key], out);
  }
  return out;
}

/**
 * The listener schema fields for a connection alias: the caller's resolved
 * route first, then a configured custom connector, then the built-in
 * template. `undefined` when none has one, which makes every stored key of
 * that connection write-only.
 */
export function listenerFieldsFor(
  alias: string,
  routes: readonly ResolvedRoute[],
  config: Pick<RemoteServerConfig, 'connectors'>,
): readonly ListenerConfigField[] | undefined {
  const route = routes.find((r) => r.alias === alias);
  if (route?.listenerConfig) return route.listenerConfig.fields;
  const custom = (config.connectors ?? []).find((c) => c.alias === alias);
  if (custom) return custom.listenerConfig?.fields;
  try {
    return loadConnection(alias).listenerConfig?.fields;
  } catch {
    return undefined;
  }
}

/**
 * Every write-only value stored in a caller's listener params, across all of
 * its connections and instances, plus secret-field schema defaults. Keyed by
 * where it is stored (`listener:<connection>/<instance>.<key>`), which is the
 * placeholder a scrubbed occurrence is replaced with.
 */
export function collectListenerSecrets(
  caller: CallerConfig | undefined,
  fieldsFor: (alias: string) => readonly ListenerConfigField[] | undefined,
  routes: readonly ResolvedRoute[] = [],
): Record<string, string> {
  const found: Record<string, string> = {};
  for (const route of routes) {
    const fields = route.listenerConfig?.fields ?? [];
    const secret = secretKeys(fields);
    fields.forEach((f, i) => {
      if (secret.has(f.key)) addStrings(`listener:${route.alias}.${f.key}#${i}`, f.default, found);
    });
  }
  if (!caller) return found;
  const aliases = new Set([
    ...Object.keys(caller.ingestorOverrides ?? {}),
    ...Object.keys(caller.listenerInstances ?? {}),
  ]);
  for (const alias of aliases) {
    const readable = readableKeys(fieldsFor(alias));
    const single = ownEntry(caller.ingestorOverrides, alias)?.params;
    addWriteOnly(`listener:${alias}`, single, readable, found);
    for (const [id, inst] of Object.entries(ownEntry(caller.listenerInstances, alias) ?? {})) {
      addWriteOnly(`listener:${alias}/${id}`, inst.params, readable, found);
    }
  }
  return found;
}

/**
 * Replace every stored secret in any string (or key) of a JSON-shaped
 * `value`, in each form it can take on the wire, with its `${listener:…}`
 * placeholder. The shared scrubber (`scrubSecretsDeep` in shared/config.ts)
 * does the matching, so its 4-character floor applies here too.
 */
export function scrubListenerSecrets<T>(value: T, secrets: Record<string, string>): T {
  if (Object.keys(secrets).length === 0) return value;
  // Results go out as JSON: scrub exactly what will be sent. (`undefined`
  // and functions have no JSON form, hence the wider type.)
  const text = JSON.stringify(value) as string | undefined;
  if (text === undefined) return value;
  const json: unknown = JSON.parse(text);
  return scrubSecretsDeep(json, compileSecretScrubber(secrets)) as T;
}

/**
 * Scrub a caller's stored write-only listener values from `value`, for
 * output that doesn't go through a tool (the admin ingestor listings).
 */
export function scrubCallerListenerSecrets<T>(
  config: RemoteServerConfig,
  callerAlias: string,
  value: T,
): T {
  const caller = Object.hasOwn(config.callers, callerAlias)
    ? config.callers[callerAlias]
    : undefined;
  const secrets = collectListenerSecrets(caller, (alias) => listenerFieldsFor(alias, [], config));
  return scrubListenerSecrets(value, secrets);
}

type Handler<C extends { callerAlias: string }> = (
  input: Record<string, unknown>,
  routes: ResolvedRoute[],
  context: C,
) => Promise<unknown> | object;

/**
 * Wrap a tool handler so neither its result nor a thrown error can carry a
 * stored listener secret. Secrets are collected both before and after the
 * handler runs, so a value this very call wrote (set_listener_params) or
 * removed (delete_listener_instance) is covered too.
 */
export function withListenerSecretScrub<C extends { callerAlias: string }>(
  handler: Handler<C>,
): Handler<C> {
  const secretsFor = (routes: ResolvedRoute[], context: C): Record<string, string> => {
    let config: RemoteServerConfig;
    try {
      config = loadRemoteConfig();
    } catch {
      // No readable config means no stored params to leak.
      return {};
    }
    const caller = Object.hasOwn(config.callers, context.callerAlias)
      ? config.callers[context.callerAlias]
      : undefined;
    return collectListenerSecrets(
      caller,
      (alias) => listenerFieldsFor(alias, routes, config),
      routes,
    );
  };
  // Values written by this call win their name; removed ones keep theirs.
  const merge = (
    before: Record<string, string>,
    after: Record<string, string>,
  ): Record<string, string> => {
    const out = { ...after };
    for (const [name, v] of Object.entries(before)) {
      if (Object.values(after).includes(v)) continue;
      out[Object.hasOwn(out, name) ? `${name}#previous` : name] = v;
    }
    return out;
  };

  return async (input, routes, context) => {
    const before = secretsFor(routes, context);
    let result: unknown;
    try {
      result = await handler(input, routes, context);
    } catch (err) {
      const secrets = merge(before, secretsFor(routes, context));
      if (err instanceof Error) {
        const scrubbed = compileSecretScrubber(secrets)(err.message);
        if (scrubbed !== err.message) throw new Error(scrubbed);
      }
      throw err;
    }
    return scrubListenerSecrets(result, merge(before, secretsFor(routes, context)));
  };
}
