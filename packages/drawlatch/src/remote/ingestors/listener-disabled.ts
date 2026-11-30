/**
 * Whether a listener's `disabled` override disables it. One rule for the
 * connection level (`ingestorOverrides[connection]`) and the instance level
 * (`listenerInstances[connection][instance]`), used by boot, the agent start
 * gate, set_listener_params, and the dashboard's projection.
 *
 * Fails closed: only an absent value or a literal `false` leaves it enabled.
 * The config is hand-editable, so `"disabled": "true"`, `1` or `null` disable
 * it too, and a non-boolean value is logged once per place it appears.
 */
import { createLogger } from '../../shared/logger.js';

const log = createLogger('ingestor');

/** Places already warned about, so a value read on every call logs once. */
const warned = new Set<string>();

/**
 * @param value  the `disabled` value as read from the config.
 * @param where  what it belongs to, for the warning, e.g. `alice:trello` or
 *               `alice:trello:roadmap`.
 */
export function listenerDisabled(value: unknown, where: string): boolean {
  if (value === undefined || value === false) return false;
  if (value !== true && !warned.has(where)) {
    warned.add(where);
    log.warn(
      `Listener ${where} has a non-boolean "disabled" (a ${value === null ? 'null' : typeof value}); ` +
        'treating it as disabled. Set it to true or false.',
    );
  }
  return true;
}

/** Test hook: forget which places were warned about. */
export function resetListenerDisabledWarnings(): void {
  warned.clear();
}
