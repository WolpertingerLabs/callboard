import { assertReasoningEffort } from "../services/reasoning-capabilities.js";
import { apiProfileNamesById } from "../services/api-profile-choice.js";
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { getAgent, getAgentWorkspacePath } from "../services/agent-file-service.js";
import { appendActivity } from "../services/agent-activity.js";
import { listTriggers, getTrigger, createTrigger, updateTrigger, deleteTrigger } from "../services/agent-triggers.js";
import { backtestFilter } from "../services/trigger-dispatcher.js";
import { resetTriggerRegexTimeouts } from "../services/trigger-regex-timeouts.js";
import { getAllEvents } from "../services/event-log.js";
import { resolveAgentKeyAlias } from "../services/agent-settings.js";
import type { Trigger, TriggerDebounce, TriggerFilter, CronAction, QuietHours } from "shared";
import { TooManyRegexConditionsError, validateTriggerFilter } from "../services/automation-schema.js";
import { resolveEffectiveSettings } from "../services/effective-settings.js";

export const agentTriggersRouter = Router({ mergeParams: true });

/** Most stored events one backtest may scan. */
export const MAX_BACKTEST_EVENTS = 1000;

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

function validateQuietHours(qh: QuietHours | undefined): string | null {
  if (!qh) return null;
  if (typeof qh.enabled !== "boolean") return "quietHours.enabled must be a boolean";
  if (qh.enabled) {
    if (!TIME_REGEX.test(qh.start) || !TIME_REGEX.test(qh.end)) {
      return "quietHours start/end must be in HH:MM format (00:00 - 23:59)";
    }
  }
  return null;
}

function validateDebounce(debounce: TriggerDebounce | undefined): string | null {
  if (!debounce) return null;
  if (typeof debounce.enabled !== "boolean") return "debounce.enabled must be a boolean";
  if (debounce.enabled) {
    if (typeof debounce.windowMs !== "number" || !Number.isInteger(debounce.windowMs)) {
      return "debounce.windowMs must be an integer";
    }
    if (debounce.windowMs < 100 || debounce.windowMs > 300_000) {
      return "debounce.windowMs must be between 100 and 300000 (5 minutes)";
    }
    if (debounce.maxWaitMs != null) {
      if (typeof debounce.maxWaitMs !== "number" || !Number.isInteger(debounce.maxWaitMs)) {
        return "debounce.maxWaitMs must be an integer";
      }
      if (debounce.maxWaitMs < debounce.windowMs) {
        return "debounce.maxWaitMs must be >= debounce.windowMs";
      }
    }
  }
  return null;
}

/** GET /api/agents/:alias/triggers — list all triggers for this agent */
agentTriggersRouter.get("/", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;

  const triggers = listTriggers(alias);
  res.json({ triggers, apiProfileNames: apiProfileNamesById() });
});

/** POST /api/agents/:alias/triggers/backtest — test a filter against stored events */
// Must be defined BEFORE /:triggerId to avoid Express treating "backtest" as a triggerId
agentTriggersRouter.post("/backtest", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;

  const { filter, limit } = req.body as { filter: TriggerFilter; limit?: number };

  if (!filter) {
    res.status(400).json({ error: "filter is required" });
    return;
  }

  const filterProblems = validateTriggerFilter(filter);
  if (filterProblems.length > 0) {
    res.status(400).json({ error: filterProblems.join("; ") });
    return;
  }

  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_BACKTEST_EVENTS)) {
    res.status(400).json({ error: `limit must be an integer between 1 and ${MAX_BACKTEST_EVENTS}` });
    return;
  }

  // Load recent events scoped to this agent's caller alias
  const agentRaw = getAgent(alias);
  const agent = agentRaw ? resolveAgentKeyAlias(agentRaw) : undefined;
  const callerAlias = agent?.mcpKeyAlias;
  const allEvents = callerAlias ? getAllEvents(callerAlias, { limit: limit || 500 }) : [];
  const { matches, budgetExhausted } = backtestFilter(allEvents, filter);

  res.json({
    totalScanned: allEvents.length,
    matchCount: matches.length,
    matches: matches.slice(0, 50), // Cap response size
    // The regex time budget ran out partway: later events counted as no-match.
    ...(budgetExhausted && { budgetExhausted: true }),
  });
});

/** GET /api/agents/:alias/triggers/:triggerId — get a single trigger */
agentTriggersRouter.get("/:triggerId", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const triggerId = req.params.triggerId as string;

  const trigger = getTrigger(alias, triggerId);
  if (!trigger) {
    res.status(404).json({ error: "Trigger not found" });
    return;
  }

  res.json({ trigger, apiProfileNames: apiProfileNamesById() });
});

/** POST /api/agents/:alias/triggers — create a new trigger */
agentTriggersRouter.post("/", async (req: Request, res: Response): Promise<void> => {
  const alias = req.params.alias as string;

  const { name, description, filter, action, status, quietHours, debounce } = req.body as Partial<Trigger>;

  if (!name || !filter) {
    res.status(400).json({ error: "name and filter are required" });
    return;
  }

  const filterProblems = validateTriggerFilter(filter);
  if (filterProblems.length > 0) {
    res.status(400).json({ error: filterProblems.join("; ") });
    return;
  }

  const qhError = validateQuietHours(quietHours);
  if (qhError) {
    res.status(400).json({ error: qhError });
    return;
  }

  const dbError = validateDebounce(debounce);
  if (dbError) {
    res.status(400).json({ error: dbError });
    return;
  }

  const cronAction: CronAction = action || { type: "start_session" };
  try {
    await assertReasoningEffort({
      ...cronAction,
      cwd: getAgentWorkspacePath(alias),
      settings: resolveEffectiveSettings({ kind: "new-chat", provider: cronAction.provider, profile: cronAction.apiProfile }),
    });
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return;
  }

  const trigger = createTrigger(alias, {
    name: name.trim(),
    description: (description || "").trim(),
    status: status || "active",
    filter,
    action: cronAction,
    triggerCount: 0,
    ...(quietHours && { quietHours }),
    ...(debounce && { debounce }),
  });

  appendActivity(alias, {
    type: "trigger",
    message: `Trigger "${trigger.name}" created`,
    metadata: { triggerId: trigger.id, action: "created" },
  });

  res.status(201).json({ trigger });
});

/** PUT /api/agents/:alias/triggers/:triggerId — update a trigger */
agentTriggersRouter.put("/:triggerId", async (req: Request, res: Response): Promise<void> => {
  const alias = req.params.alias as string;
  const triggerId = req.params.triggerId as string;

  const updates = req.body as Partial<Trigger>;

  if (updates.filter !== undefined) {
    const filterProblems = validateTriggerFilter(updates.filter);
    if (filterProblems.length > 0) {
      res.status(400).json({ error: filterProblems.join("; ") });
      return;
    }
  }

  const qhError = validateQuietHours(updates.quietHours);
  if (qhError) {
    res.status(400).json({ error: qhError });
    return;
  }

  const dbError = validateDebounce(updates.debounce);
  if (dbError) {
    res.status(400).json({ error: dbError });
    return;
  }

  if (updates.action !== undefined) {
    try {
      await assertReasoningEffort({
        ...updates.action,
        cwd: getAgentWorkspacePath(alias),
        settings: resolveEffectiveSettings({ kind: "new-chat", provider: updates.action.provider, profile: updates.action.apiProfile }),
      });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }
  }

  // pausedReason is the dispatcher's alone. Resuming the trigger or
  // changing its filter clears it, and forgives earlier regex timeouts.
  const { pausedReason: _pausedReason, ...editable } = updates;
  const resetsAutoPause = editable.status === "active" || editable.filter !== undefined;
  const trigger = updateTrigger(alias, triggerId, { ...editable, ...(resetsAutoPause && { pausedReason: undefined }) });

  if (!trigger) {
    res.status(404).json({ error: "Trigger not found" });
    return;
  }
  if (resetsAutoPause) resetTriggerRegexTimeouts(alias, triggerId);

  appendActivity(alias, {
    type: "trigger",
    message: `Trigger "${trigger.name}" updated`,
    metadata: { triggerId: trigger.id, action: "updated" },
  });

  res.json({ trigger });
});

/** DELETE /api/agents/:alias/triggers/:triggerId — delete a trigger */
agentTriggersRouter.delete("/:triggerId", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const triggerId = req.params.triggerId as string;

  const existing = getTrigger(alias, triggerId);
  const deleted = deleteTrigger(alias, triggerId);
  if (!deleted) {
    res.status(404).json({ error: "Trigger not found" });
    return;
  }

  appendActivity(alias, {
    type: "trigger",
    message: `Trigger "${existing?.name || triggerId}" deleted`,
    metadata: { triggerId, action: "deleted" },
  });

  res.json({ ok: true });
});

/** A create or update that would take the agent past its "matches" condition cap. */
agentTriggersRouter.use((err: unknown, _req: Request, res: Response, next: NextFunction): void => {
  if (err instanceof TooManyRegexConditionsError) {
    res.status(400).json({ error: err.message });
    return;
  }
  next(err);
});
