/**
 * How many times each trigger's regular expression has used its whole
 * per-match time limit. The dispatcher records and acts on these (it pauses a
 * trigger at TRIGGER_TIMEOUT_LIMIT); the trigger routes and agent tools reset
 * them when a trigger is resumed or its filter changes. In memory only: a
 * restart forgives. Kept apart from the dispatcher so those writers need not
 * import it.
 */

/** (alias, triggerId) → regex timeouts so far. */
const timeouts = new Map<string, number>();
const key = (alias: string, triggerId: string) => `${alias}:${triggerId}`;

/** Count one more timeout and return the new total. */
export function recordTriggerRegexTimeout(alias: string, triggerId: string): number {
  const count = (timeouts.get(key(alias, triggerId)) ?? 0) + 1;
  timeouts.set(key(alias, triggerId), count);
  return count;
}

/** Whether the trigger's regex has timed out since it was last reset. */
export function hasTriggerRegexTimeouts(alias: string, triggerId: string): boolean {
  return timeouts.has(key(alias, triggerId));
}

/** Forget a trigger's regex timeouts. */
export function resetTriggerRegexTimeouts(alias: string, triggerId: string): void {
  timeouts.delete(key(alias, triggerId));
}
