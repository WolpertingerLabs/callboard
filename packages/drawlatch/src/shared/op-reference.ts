/**
 * 1Password secret references (`op://vault/item[/section]/field`): what counts
 * as one, and the synchronous lookup resolveSecrets() uses for its value.
 *
 * Nothing here talks to 1Password. The daemon installs a lookup backed by its
 * in-memory cache (remote/onepassword/resolver.ts); in every other process
 * (the CLI, a test) there is none, and every reference is simply unresolved.
 *
 * A reference is only ever recognised in a connection secret's configured
 * value (an `<ALIAS>_<NAME>` variable, a caller's `env`, a connector's
 * `secrets`). Request text, vault items and headers are never looked at.
 */

/** Characters with no visible form (zero-width space, BOM, soft hyphen, …). */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** `op://`, perhaps after blanks, control characters and quotes of any kind. */
const REFERENCE_START = /^[\s\p{Cc}\p{Pi}\p{Pf}"'`´„‚″′＂＇]*op:\/\//iu;

/**
 * Whether a configured value is meant as a reference, well-formed or not. The
 * one test for it: whatever this accepts is never used as a literal, and an
 * agent may not store it. That includes a reference pasted with quotes or
 * invisible characters, which parseReference() then refuses.
 */
export function isReferenceLike(value: unknown): value is string {
  return typeof value === 'string' && REFERENCE_START.test(value.replace(INVISIBLE, ''));
}

export type ParsedReference = { ref: string } | { error: string };

/** Characters 1Password allows in a reference part; others need the item's ID. */
const PART = /^[A-Za-z0-9_. -]*[A-Za-z0-9_.-][A-Za-z0-9_. -]*$/;

/** Parse a value {@link isReferenceLike} accepts. Errors never quote it. */
export function parseReference(value: string): ParsedReference {
  const text = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!/^op:\/\//i.test(text)) {
    return { error: 'remove the quotes or invisible characters around the reference' };
  }
  const [path, ...queries] = text.slice('op://'.length).split('?');
  const parts = path.split('/');
  if (parts.length < 3 || parts.length > 4) {
    return { error: 'expected op://vault/item/field or op://vault/item/section/field' };
  }
  if (!parts.every((p) => PART.test(p))) {
    return {
      error:
        'each part may hold only letters, digits, spaces, "-", "_" and "."; ' +
        'use the ID of a vault, item or field whose name has anything else',
    };
  }
  const [query] = queries;
  if (queries.length > 0) {
    if (queries.length > 1 || !/^[A-Za-z-]+=[A-Za-z0-9_-]+$/.test(query)) {
      return { error: 'the part after "?" must be one name=value' };
    }
    const [name, val] = query.toLowerCase().split('=');
    if ((name === 'attribute' || name === 'attr') && (val === 'otp' || val === 'totp')) {
      return {
        error: 'one-time passwords are not supported: a code expires long before the next refresh',
      };
    }
  }
  return { ref: `op://${path}${queries.length === 0 ? '' : `?${query}`}` };
}

/** What the cache holds for a reference. */
export interface ReferenceValue {
  value: string;
  /** Earlier values, still scrubbed from responses for a while after a rotation. */
  previous: string[];
}

/** `peek`: only look at what is loaded. Otherwise a reference that is new is
 *  queued to be looked up. */
export type ReferenceLookup = (ref: string, peek?: boolean) => ReferenceValue | undefined;

let lookup: ReferenceLookup | undefined;

/** Install the daemon's cache, or remove it. Set from code only: no setting reaches this. */
export function setReferenceLookup(fn: ReferenceLookup | undefined): void {
  lookup = fn;
}

/** The value of `ref` if it is loaded. Never waits. */
export function lookupReference(ref: string, peek = false): ReferenceValue | undefined {
  return lookup?.(ref, peek);
}

/** What resolveSecrets() learned besides the values themselves. */
export interface SecretNotes {
  /** Name → its reference, or null when it is malformed. */
  references: Map<string, string | null>;
  /** Names set to a reference that has no value now. */
  unavailable: Set<string>;
  /** Name → earlier values, to scrub. */
  previous: Map<string, string[]>;
}

const notes = new WeakMap<Record<string, string>, SecretNotes>();

/** Attach notes to a resolved secrets map. Kept beside it, so that iterating
 *  or serializing the map never meets them. */
export function noteSecrets(secrets: Record<string, string>, n: SecretNotes): void {
  notes.set(secrets, n);
}

/** The notes on a map resolveSecrets() returned, if any reference was involved. */
export function secretNotes(secrets: Record<string, string> | undefined): SecretNotes | undefined {
  return secrets && notes.get(secrets);
}

/**
 * Earlier values as entries of a scrub map, whose keys are otherwise secret
 * names. The NUL keeps them apart from every name a secret can have; the
 * scrubber shows only what comes before it, so an earlier value of `T` is
 * replaced by `${T}` like the current one.
 */
export function previousValueEntries(name: string, values: string[]): [string, string][] {
  return values.map((value, i) => [`${name}\0${i}`, value]);
}

/** What an agent is told. Never names the reference, 1Password or the cause. */
export function connectionUnavailableMessage(connection: string | undefined): string {
  return (
    `Connection "${connection ?? '(unnamed)'}" is unavailable: a credential it needs could not ` +
    'be loaded. Nothing was sent. If this persists for more than a few minutes, ask the operator.'
  );
}
