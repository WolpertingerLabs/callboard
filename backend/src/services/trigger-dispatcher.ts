/**
 * Trigger dispatcher.
 *
 * Evaluates incoming events against all active triggers across all agents.
 * When a trigger's filter matches an event, interpolates the prompt template
 * with event data and fires an agent session via executeAgent().
 *
 * Also provides backtestFilter() for previewing which events a filter matches.
 */
import { listAgents } from "./agent-file-service.js";
import { listTriggers, updateTrigger } from "./agent-triggers.js";
import { executeAgent } from "./agent-executor.js";
import { enqueueEvent } from "./trigger-debounce.js";
import { appendActivity } from "./agent-activity.js";
import { isInQuietHours } from "../utils/quiet-hours.js";
import { createLogger } from "../utils/logger.js";
import { EVENT_REGEX_BUDGET_MS, SLOW_MATCH_MS, boundedRegexMatch, createRegexBudget, type RegexBudget } from "../utils/safe-regex.js";
import type { AgentConfig, Trigger, TriggerFilter, FilterCondition } from "shared";
import type { StoredEvent } from "./event-log.js";
import { hasTriggerRegexTimeouts, recordTriggerRegexTimeout, resetTriggerRegexTimeouts } from "./trigger-regex-timeouts.js";

const log = createLogger("trigger-dispatcher");

// ── Ephemeral event listeners ───────────────────────────────────
// One-shot programmatic listeners (e.g. a job run's wait_event step) that
// share the trigger filter machinery without being persisted as triggers.
// The owner is responsible for unregistering (typically inside its callback).

export interface EphemeralListenerOptions {
  /**
   * Whose regex budget the listener's `matches` conditions spend: see
   * {@link agentOwner}. Defaults to {@link SYSTEM_OWNER}.
   */
  owner?: string;
  /**
   * Called (once) when the listener's regex has timed out
   * {@link TRIGGER_TIMEOUT_LIMIT} times. The listener has already been
   * unregistered; the owner decides what becomes of whatever was waiting.
   */
  onRegexTimeouts?: (reason: string) => void;
}

interface EphemeralEventListener extends EphemeralListenerOptions {
  id: string;
  filter: TriggerFilter;
  callback: (event: StoredEvent) => void;
  regexTimeouts: number;
}

const ephemeralListeners = new Map<string, EphemeralEventListener>();

export function registerEphemeralEventListener(
  id: string,
  filter: TriggerFilter,
  callback: (event: StoredEvent) => void,
  opts: EphemeralListenerOptions = {},
): void {
  ephemeralListeners.set(id, { id, filter, callback, regexTimeouts: 0, ...opts });
  log.debug(`Registered ephemeral event listener "${id}"`);
}

export function unregisterEphemeralEventListener(id: string): void {
  if (ephemeralListeners.delete(id)) log.debug(`Unregistered ephemeral event listener "${id}"`);
}

// ── Regex time accounting ───────────────────────────────────────
// Every regex condition evaluated for one event shares one budget
// (EVENT_REGEX_BUDGET_MS), so the event loop stalls for at most that long per
// event however many triggers there are. Within it each owner (an agent, or a
// job's creator) gets at most OWNER_REGEX_BUDGET_MS, in an order that rotates
// per event, so one agent's patterns can only starve that agent. A trigger
// whose pattern uses its whole per-match limit is "suspect": it is evaluated
// after its owner's other triggers, and after TRIGGER_TIMEOUT_LIMIT timeouts
// it is paused, with the reason shown in its trigger list. A job listener
// that does the same is dropped and its run told why.

/** Regex timeouts after which a trigger is paused automatically. */
export const TRIGGER_TIMEOUT_LIMIT = 3;

function recordRegexTimeout(agent: AgentConfig, trigger: Trigger): void {
  const count = recordTriggerRegexTimeout(agent.alias, trigger.id);
  log.warn(`Trigger "${trigger.name}" (${agent.alias}/${trigger.id}): regex condition timed out (${count}/${TRIGGER_TIMEOUT_LIMIT})`);
  if (count < TRIGGER_TIMEOUT_LIMIT) return;
  resetTriggerRegexTimeouts(agent.alias, trigger.id);
  const pausedReason = `Paused automatically: a "matches" condition timed out on ${count} events (each over ${SLOW_MATCH_MS}ms). Simplify the regular expression, then resume the trigger.`;
  try {
    updateTrigger(agent.alias, trigger.id, { status: "paused", pausedReason });
    log.warn(`Trigger "${trigger.name}" (${agent.alias}/${trigger.id}) paused: its regex timed out ${count} times`);
    appendActivity(agent.alias, {
      type: "trigger",
      message: `Trigger "${trigger.name}" paused automatically (slow regular expression)`,
      metadata: { triggerId: trigger.id, triggerName: trigger.name, reason: "regex_timeout" },
    });
  } catch (err) {
    log.error(`Could not pause trigger ${agent.alias}/${trigger.id} after regex timeouts: ${(err as Error).message}`);
  }
}

/** What one filter evaluation learned about its regex conditions. */
interface RegexTally {
  timedOut: boolean;
  skipped: boolean;
}

// ── Public API ──────────────────────────────────────────────────

/** The regex-budget owner for an agent's triggers, and for jobs that agent created or runs as. */
export function agentOwner(alias: string): string {
  return `agent:${alias}`;
}
/** Owner for listeners registered without one. */
export const SYSTEM_OWNER = "system";

/**
 * Most regex time one owner may spend on one event, out of the event's
 * {@link EVENT_REGEX_BUDGET_MS}: an agent can only ever starve itself.
 */
export const OWNER_REGEX_BUDGET_MS = 50;

/** Rotates which owner goes first, so the global cap never falls on the same owners every event. */
let dispatchCount = 0;

/** One owner's work for an event: its listeners, then its clean triggers, then its suspect triggers. */
interface OwnerWork {
  listeners: EphemeralEventListener[];
  triggers: [AgentConfig, Trigger][];
  suspects: [AgentConfig, Trigger][];
}

/**
 * Dispatch a newly stored event against all active triggers across all agents.
 * Called by event-watcher.ts after each event is appended.
 *
 * Filter matching runs synchronously. Regex conditions are bounded twice: by
 * a budget for the whole event, and within it by a share per owner (an agent,
 * or whoever created a job), with owners visited in an order that rotates
 * every event. executeAgent() is fire-and-forget so the event watcher polling
 * loop is not blocked.
 */
export function dispatchEvent(event: StoredEvent): void {
  const owners = new Map<string, OwnerWork>();
  const workFor = (owner: string): OwnerWork => {
    let work = owners.get(owner);
    if (!work) owners.set(owner, (work = { listeners: [], triggers: [], suspects: [] }));
    return work;
  };

  // Snapshot the listeners so a callback that registers/unregisters listeners
  // doesn't mutate the live iteration.
  for (const listener of [...ephemeralListeners.values()]) workFor(listener.owner ?? SYSTEM_OWNER).listeners.push(listener);

  for (const agent of listAgents()) {
    // Skip disabled agents entirely
    if (agent.enabled === false) continue;
    let triggers: Trigger[];
    try {
      triggers = listTriggers(agent.alias);
    } catch (err) {
      log.error(`Could not load triggers for agent ${agent.alias}: ${(err as Error).message}`);
      continue;
    }
    for (const trigger of triggers) {
      if (trigger.status !== "active") continue;
      const work = workFor(agentOwner(agent.alias));
      // Triggers whose regex timed out before go after the owner's clean ones.
      (hasTriggerRegexTimeouts(agent.alias, trigger.id) ? work.suspects : work.triggers).push([agent, trigger]);
    }
  }

  const global = createRegexBudget();
  const skipped: string[] = [];
  const order = [...owners.keys()].sort();
  const first = order.length > 0 ? dispatchCount++ % order.length : 0;
  for (let i = 0; i < order.length; i++) {
    const owner = order[(first + i) % order.length];
    const work = owners.get(owner)!;
    const budget = createRegexBudget(Math.max(0, Math.min(OWNER_REGEX_BUDGET_MS, global.remainingMs)));
    const granted = budget.remainingMs;

    for (const listener of work.listeners) considerListener(listener, event, budget, skipped);
    for (const [agent, trigger] of [...work.triggers, ...work.suspects]) {
      // One bad trigger must not stop dispatch to the ones after it.
      try {
        considerTrigger(agent, trigger, event, budget, skipped);
      } catch (err) {
        log.error(`Trigger ${agent.alias}/${trigger.id} failed on event ${event.source}:${event.eventType}: ${(err as Error).message}`);
      }
    }
    global.remainingMs -= granted - budget.remainingMs;
  }

  if (skipped.length > 0) {
    const shown = skipped.slice(0, 20).join(", ");
    log.warn(
      `Event ${event.source}:${event.eventType} (${event.id}): regex budget spent (${OWNER_REGEX_BUDGET_MS}ms per owner, ${EVENT_REGEX_BUDGET_MS}ms per event); ` +
        `${skipped.length} trigger(s)/listener(s) not evaluated: ${shown}${skipped.length > 20 ? ", …" : ""}`,
    );
  }
}

/** Match one event against one ephemeral listener, counting its regex timeouts. */
function considerListener(listener: EphemeralEventListener, event: StoredEvent, budget: RegexBudget, skipped: string[]): void {
  if (!ephemeralListeners.has(listener.id)) return; // unregistered by an earlier callback this event
  const tally: RegexTally = { timedOut: false, skipped: false };
  const matched = matchesFilter(event, listener.filter, budget, tally);
  if (tally.skipped) skipped.push(`listener "${listener.id}"`);
  if (tally.timedOut) {
    listener.regexTimeouts++;
    log.warn(`Ephemeral listener "${listener.id}": regex condition timed out (${listener.regexTimeouts}/${TRIGGER_TIMEOUT_LIMIT})`);
    if (listener.regexTimeouts >= TRIGGER_TIMEOUT_LIMIT) {
      unregisterEphemeralEventListener(listener.id);
      const reason = `its "matches" condition timed out on ${listener.regexTimeouts} events (each over ${SLOW_MATCH_MS}ms); simplify the regular expression`;
      log.warn(`Ephemeral listener "${listener.id}" stopped: ${reason}`);
      try {
        listener.onRegexTimeouts?.(reason);
      } catch (err) {
        log.error(`Ephemeral listener "${listener.id}" timeout handler failed: ${(err as Error).message}`);
      }
      return;
    }
  }
  if (!matched) return;
  try {
    listener.callback(event);
  } catch (err) {
    log.error(`Ephemeral listener "${listener.id}" callback failed: ${(err as Error).message}`);
  }
}

/** Match one event against one active trigger and fire it if it matches. */
function considerTrigger(agent: AgentConfig, trigger: Trigger, event: StoredEvent, budget: RegexBudget, skipped: string[]): void {
  const tally: RegexTally = { timedOut: false, skipped: false };
  const matched = matchesFilter(event, trigger.filter, budget, tally);
  if (tally.timedOut) recordRegexTimeout(agent, trigger);
  if (tally.skipped) skipped.push(`"${trigger.name}" (${agent.alias}/${trigger.id})`);
  if (!matched) return;

  // Quiet hours check — suppress this trigger if it has quiet hours configured
  if (isInQuietHours(trigger.quietHours, agent.userTimezone)) {
    log.info(`Quiet hours active for agent ${agent.alias}, skipping trigger "${trigger.name}" (${trigger.id}) for event ${event.source}:${event.eventType}`);
    appendActivity(agent.alias, {
      type: "trigger",
      message: `Trigger "${trigger.name}" matched but skipped (quiet hours active)`,
      metadata: { triggerId: trigger.id, triggerName: trigger.name, reason: "quiet_hours" },
    });
    return;
  }

  log.info(`Trigger "${trigger.name}" (${trigger.id}) matched event ${event.source}:${event.eventType} for agent ${agent.alias}`);

  // If debounce is enabled, buffer instead of immediate dispatch
  if (trigger.debounce?.enabled && trigger.debounce.windowMs > 0) {
    enqueueEvent(agent.alias, trigger, event);
    return;
  }

  // Update trigger stats. Informational: a failed write (corrupt or
  // oversized file) must not stop the trigger from firing.
  try {
    updateTrigger(agent.alias, trigger.id, {
      lastTriggered: Date.now(),
      triggerCount: trigger.triggerCount + 1,
    });
  } catch (err) {
    log.error(`Could not update stats for trigger ${agent.alias}/${trigger.id}: ${(err as Error).message}`);
  }

  // Interpolate prompt template and fire agent session
  const prompt = interpolatePrompt(trigger.action.prompt || "", event);

  executeAgent({
    agentAlias: agent.alias,
    prompt,
    triggeredBy: "trigger",
    metadata: {
      triggerId: trigger.id,
      triggerName: trigger.name,
      eventSource: event.source,
      eventType: event.eventType,
      eventId: event.id,
      idempotencyKey: event.idempotencyKey,
    },
    maxTurns: trigger.action.maxTurns,
    ...(trigger.action.provider && { provider: trigger.action.provider }),
    ...(trigger.action.model && { model: trigger.action.model }),
    ...(trigger.action.effort && { effort: trigger.action.effort }),
    ...(trigger.action.apiProfile && { apiProfile: trigger.action.apiProfile }),
    ...(trigger.action.contentOrigin && { contentOrigin: trigger.action.contentOrigin }),
    ...(trigger.action.requireExplicitCompletion === true && { requireExplicitCompletion: true }),
  }).catch((err) => {
    log.error(`Trigger dispatch failed for ${agent.alias}/${trigger.id}: ${err.message}`);
  });
}

// ── Filter Matching ─────────────────────────────────────────────

/**
 * Check whether a stored event matches a trigger filter.
 * All specified fields must match (AND logic).
 * Unspecified fields (undefined/empty) are treated as "match any".
 * Regex conditions spend `budget`; a regex that times out or is skipped for
 * lack of budget does not match, and is noted in `tally`.
 */
function matchesFilter(event: StoredEvent, filter: TriggerFilter, budget: RegexBudget, tally?: RegexTally): boolean {
  // Source match (exact, case-sensitive)
  if (filter.source && filter.source !== event.source) return false;

  // Event type match (exact, case-sensitive)
  if (filter.eventType && filter.eventType !== event.eventType) return false;

  // Data field conditions (all must pass)
  if (filter.conditions && filter.conditions.length > 0) {
    for (const condition of filter.conditions) {
      if (!evaluateCondition(event.data, condition, budget, tally)) return false;
    }
  }

  return true;
}

/**
 * Evaluate a single filter condition against event data.
 */
function evaluateCondition(data: unknown, condition: FilterCondition, budget: RegexBudget, tally?: RegexTally): boolean {
  const value = getNestedValue(data, condition.field);

  switch (condition.operator) {
    case "exists":
      return value !== undefined && value !== null;

    case "not_exists":
      return value === undefined || value === null;

    case "equals":
      return String(value) === condition.value;

    case "contains":
      return typeof value === "string" && condition.value != null && value.includes(condition.value);

    case "matches": {
      if (typeof value !== "string" || !condition.value) return false;
      // Event data can come from external webhooks: an invalid or unsafe
      // pattern never matches, and a match runs under a per-match limit and
      // the event's shared budget.
      const outcome = boundedRegexMatch(condition.value, value, budget);
      if (outcome === "timeout" && tally) tally.timedOut = true;
      if (outcome === "skipped" && tally) tally.skipped = true;
      return outcome === "match";
    }

    default:
      return false;
  }
}

// ── Prompt Template Interpolation ───────────────────────────────

/**
 * Interpolate {{event.*}} placeholders in a prompt template.
 *
 * Supported placeholders:
 *   {{event.source}}              — connection alias
 *   {{event.eventType}}           — event type string
 *   {{event.id}}                  — event ID number
 *   {{event.receivedAt}}          — ISO-8601 timestamp
 *   {{event.data}}                — full JSON payload
 *   {{event.data.field.path}}     — dot-notation into data
 *
 * If template is empty, generates a default prompt with full event info.
 */
export function interpolatePrompt(template: string, event: StoredEvent): string {
  if (!template) {
    return `Event received: ${event.source}:${event.eventType}\n\nPayload:\n${JSON.stringify(event.data, null, 2)}`;
  }

  return template.replace(/\{\{event\.([^}]+)\}\}/g, (_match, path: string) => {
    switch (path) {
      case "source":
        return event.source;
      case "eventType":
        return event.eventType;
      case "receivedAt":
        return event.receivedAt;
      case "id":
        return String(event.id);
      case "data":
        return JSON.stringify(event.data, null, 2);
      default:
        // Handle "data.fieldPath" — strip the "data." prefix and traverse
        if (path.startsWith("data.")) {
          const fieldPath = path.slice(5);
          const val = getNestedValue(event.data, fieldPath);
          if (val === undefined || val === null) return "";
          return typeof val === "object" ? JSON.stringify(val) : String(val);
        }
        return ""; // Unknown placeholder
    }
  });
}

// ── Backtest ────────────────────────────────────────────────────

/**
 * Test a filter against a list of stored events, useful for previewing trigger
 * behavior. Returns the events that match, and whether the regex budget ran
 * out (events after that point were treated as not matching).
 */
export function backtestFilter(events: StoredEvent[], filter: TriggerFilter): { matches: StoredEvent[]; budgetExhausted: boolean } {
  // One budget for the whole backtest, the same as for one dispatched event.
  const budget = createRegexBudget();
  const matches = events.filter((event) => matchesFilter(event, filter, budget));
  return { matches, budgetExhausted: budget.exhausted };
}

// ── Helpers ─────────────────────────────────────────────────────

/**
 * Resolve a dot-notation path against an arbitrary object.
 * e.g., getNestedValue({author: {username: "bob"}}, "author.username") => "bob"
 */
function getNestedValue(obj: unknown, path: string): unknown {
  const parts = path.split(".");
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}
