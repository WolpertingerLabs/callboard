import { writeFileSync, existsSync, mkdirSync } from "fs";
import { pinActionApiProfile } from "./api-profile-choice.js";
import { join } from "path";
import { randomUUID } from "crypto";
import { getAgentDataDir } from "./agent-file-service.js";
import {
  MAX_MATCHES_CONDITIONS_PER_AGENT,
  TooManyRegexConditionsError,
  countMatchesConditions,
  CorruptAutomationFileError,
  serializeAutomationFile,
  isRunnableTrigger,
  loadAutomationFile,
  type LoadedAutomation,
} from "./automation-schema.js";
import type { Trigger } from "shared";

function triggersPath(alias: string): string {
  return join(getAgentDataDir(alias), "triggers.json");
}

function ensureAgentDir(alias: string): void {
  const dir = getAgentDataDir(alias);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/** The agent's triggers, or null when its file is corrupt (logged, and never written over). */
function loadTriggers(alias: string): LoadedAutomation<Trigger> | null {
  return loadAutomationFile(triggersPath(alias), isRunnableTrigger);
}

/** For writers: a corrupt file is refused rather than replaced, so its contents survive for repair. */
function loadTriggersForWrite(alias: string): LoadedAutomation<Trigger> {
  const loaded = loadTriggers(alias);
  if (!loaded) throw new CorruptAutomationFileError(triggersPath(alias));
  return loaded;
}

/**
 * Refuse a write that would take the agent past
 * MAX_MATCHES_CONDITIONS_PER_AGENT. A file already over it (from before the
 * cap) may still be rewritten with no more than it has, so it can be trimmed.
 */
function checkRegexCap(before: unknown[], after: unknown[]): void {
  const filters = (list: unknown[]) => list.map((t) => (t && typeof t === "object" ? (t as { filter?: unknown }).filter : undefined));
  const count = countMatchesConditions(filters(after));
  if (count > MAX_MATCHES_CONDITIONS_PER_AGENT && count > countMatchesConditions(filters(before))) throw new TooManyRegexConditionsError(count);
}

function writeTriggers(alias: string, triggers: unknown[]): void {
  ensureAgentDir(alias);
  const path = triggersPath(alias);
  writeFileSync(path, serializeAutomationFile(triggers, path));
}

/** The agent's usable triggers. A corrupt file reads as none, and malformed entries are skipped; both are logged. */
export function listTriggers(alias: string): Trigger[] {
  return loadTriggers(alias)?.entries ?? [];
}

export function getTrigger(alias: string, triggerId: string): Trigger | undefined {
  return listTriggers(alias).find((t) => t.id === triggerId);
}

export function createTrigger(alias: string, trigger: Omit<Trigger, "id">): Trigger {
  // The profile is stored by id, so a rename can't re-target it (api-profile-choice.ts).
  if (trigger.action) trigger = { ...trigger, action: pinActionApiProfile(trigger.action) };
  const { raw } = loadTriggersForWrite(alias);
  const newTrigger: Trigger = {
    ...trigger,
    id: randomUUID(),
  };
  checkRegexCap(raw, [...raw, newTrigger]);
  raw.push(newTrigger);
  writeTriggers(alias, raw);
  return newTrigger;
}

export function updateTrigger(alias: string, triggerId: string, updates: Partial<Trigger>): Trigger | undefined {
  const { raw, entries } = loadTriggersForWrite(alias);
  const existing = entries.find((t) => t.id === triggerId);
  if (!existing) return undefined;

  // Don't allow changing the id
  const { id: _id, ...safeUpdates } = updates;
  if (safeUpdates.action) safeUpdates.action = pinActionApiProfile(safeUpdates.action);
  const updated: Trigger = { ...existing, ...safeUpdates };
  if (safeUpdates.filter !== undefined)
    checkRegexCap(
      raw,
      raw.map((t) => (t === existing ? updated : t)),
    );
  raw[raw.indexOf(existing)] = updated;
  writeTriggers(alias, raw);
  return updated;
}

export function deleteTrigger(alias: string, triggerId: string): boolean {
  const { raw, entries } = loadTriggersForWrite(alias);
  const existing = entries.find((t) => t.id === triggerId);
  if (!existing) return false;

  raw.splice(raw.indexOf(existing), 1);
  writeTriggers(alias, raw);
  return true;
}
