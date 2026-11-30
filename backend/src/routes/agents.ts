import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import type { AgentConfig } from "shared";
import {
  createAgent,
  listAgents,
  getAgent,
  deleteAgent,
  agentExists,
  isValidAlias,
  getAgentWorkspacePath,
  ensureAgentWorkspaceDir,
  InvalidAgentAliasError,
  getAgentDataDir,
  provisionAgent,
} from "../services/agent-file-service.js";
import { compileSystemPrompt, scaffoldWorkspace } from "../services/claude-compiler.js";
import { agentWorkspaceRouter } from "./agent-workspace.js";
import { agentMemoryRouter } from "./agent-memory.js";
import { agentCronJobsRouter } from "./agent-cron-jobs.js";
import { agentActivityRouter } from "./agent-activity.js";
import { agentTriggersRouter } from "./agent-triggers.js";
import { agentExportImportRouter } from "./agent-export-import.js";
import { AutomationFileTooLargeError, CorruptAutomationFileError, isValidTimezone } from "../services/automation-schema.js";
import { cancelAllJobsForAgent, scheduleAgentJobs, scheduleJob } from "../services/cron-scheduler.js";
import { ensureDefaultCronJobs } from "../services/agent-cron-jobs.js";
import { appendActivity } from "../services/agent-activity.js";
import { assertCallerAssignable, CallerNotAssignableError, grantAgentCaller, resolveAgentKeyAlias } from "../services/agent-settings.js";

export const agentsRouter = Router();

/**
 * Gate for every `/:alias/...` sub-router: the alias must be well-formed (it is
 * joined straight into a path under the agents dir, so `..` must never reach a
 * handler) and name an existing agent. The sub-routers rely on this and do not
 * re-check.
 */
function requireAgent(req: Request, res: Response, next: NextFunction): void {
  const alias = req.params.alias as string;
  if (!isValidAlias(alias)) {
    res.status(400).json({ error: "Invalid agent alias" });
    return;
  }
  if (!agentExists(alias)) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }
  next();
}

/**
 * First gate on every `/:alias` route, top-level ones included: a malformed
 * first path segment is a 400 before any handler (or sub-router, or the
 * export route) sees it. `import` is itself a well-formed alias, so
 * `POST /import` passes through. The containment check proper lives in
 * agent-file-service; this just keeps bad input from reaching it.
 */
function validateAliasParam(req: Request, res: Response, next: NextFunction): void {
  if (!isValidAlias(req.params.alias)) {
    res.status(400).json({ error: "Invalid agent alias" });
    return;
  }
  next();
}

agentsRouter.use("/:alias", validateAliasParam);

// Mount sub-routers for agent operational data
agentsRouter.use("/:alias/workspace", requireAgent, agentWorkspaceRouter);
agentsRouter.use("/:alias/memory", requireAgent, agentMemoryRouter);
agentsRouter.use("/:alias/cron-jobs", requireAgent, agentCronJobsRouter);
agentsRouter.use("/:alias/activity", requireAgent, agentActivityRouter);
agentsRouter.use("/:alias/triggers", requireAgent, agentTriggersRouter);
agentsRouter.use("/", agentExportImportRouter);

const SERVER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function withWorkspacePath(agent: AgentConfig): AgentConfig & { workspacePath: string; serverTimezone: string } {
  const workspacePath = ensureAgentWorkspaceDir(agent.alias);
  const resolved = resolveAgentKeyAlias(agent);
  return { ...resolved, workspacePath, serverTimezone: SERVER_TIMEZONE };
}

agentsRouter.get("/", (_req: Request, res: Response): void => {
  // One agent whose workspace the alias guard refuses must not hide the rest.
  const agents = listAgents().flatMap((agent) => {
    try {
      return [withWorkspacePath(agent)];
    } catch (error) {
      if (error instanceof InvalidAgentAliasError) return [];
      throw error;
    }
  });
  res.json({ agents });
});

agentsRouter.post("/", (req: Request, res: Response): void => {
  const { name, alias, description, systemPrompt, emoji, personality, role, tone } = req.body as Partial<AgentConfig>;

  if (!name || !alias || !description) {
    res.status(400).json({ error: "Name, alias, and description are required" });
    return;
  }

  if (typeof name !== "string" || name.trim().length === 0 || name.length > 128) {
    res.status(400).json({ error: "Name must be 1-128 characters" });
    return;
  }

  if (!isValidAlias(alias)) {
    res.status(400).json({
      error: "Alias must be 2-64 characters: lowercase letters, numbers, hyphens, underscores. Must start with a letter or number.",
    });
    return;
  }

  if (typeof description !== "string" || description.trim().length === 0 || description.length > 512) {
    res.status(400).json({ error: "Description must be 1-512 characters" });
    return;
  }

  if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt !== "string") {
    res.status(400).json({ error: "System prompt must be a string" });
    return;
  }

  if (agentExists(alias)) {
    res.status(409).json({ error: `An agent with alias "${alias}" already exists` });
    return;
  }

  const config: AgentConfig = {
    name: name.trim(),
    alias: alias.trim(),
    description: description.trim(),
    systemPrompt: systemPrompt?.trim() || undefined,
    createdAt: Date.now(),
    ...(emoji && { emoji }),
    ...(personality && { personality: personality.trim() }),
    ...(role && { role: role.trim() }),
    ...(tone && { tone: tone.trim() }),
  };

  // Config, workspace (scaffolded) and default cron jobs (e.g., heartbeat),
  // all or nothing; every path is checked before the first write.
  let defaultJobs: ReturnType<typeof ensureDefaultCronJobs> = [];
  const workspacePath = provisionAgent(config, (workspace) => {
    scaffoldWorkspace(workspace);
    defaultJobs = ensureDefaultCronJobs(config.alias);
  });

  // Schedule only once the agent exists in full
  for (const job of defaultJobs) {
    if (job.status === "active") {
      scheduleJob(config.alias, job);
    }
  }

  res.status(201).json({ agent: { ...config, workspacePath, serverTimezone: SERVER_TIMEZONE } });
});

// Identity prompt — returns compiled identity + pre-loaded workspace context for SDK systemPrompt.append
agentsRouter.get("/:alias/identity-prompt", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const agent = getAgent(alias);

  if (!agent) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  const workspacePath = getAgentWorkspacePath(alias);
  const prompt = compileSystemPrompt(agent, workspacePath).prompt;
  res.json({ prompt });
});

// System message preview — full append string plus a per-section breakdown with
// size estimates, for the dashboard preview UI
agentsRouter.get("/:alias/system-message-preview", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const agent = getAgent(alias);

  if (!agent) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  const workspacePath = getAgentWorkspacePath(alias);
  const compiled = compileSystemPrompt(agent, workspacePath);
  res.json({
    sections: compiled.sections,
    fullPrompt: compiled.prompt,
    totalChars: compiled.totalChars,
    totalEstTokens: compiled.totalEstTokens,
    notes: {
      basePrompt: "This content is appended to the provider's base system prompt (e.g. the Claude Code preset), whose size is not included here.",
      runtimeAdditions: "When proxy mode is enabled, a listing of available API connections is also appended at session start.",
    },
  });
});

agentsRouter.get("/:alias", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const agent = getAgent(alias);

  if (!agent) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  res.json({ agent: withWorkspacePath(agent) });
});

agentsRouter.put("/:alias", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const existing = getAgent(alias);

  if (!existing) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  // Refuse a workspace the alias guard rejects before writing anything.
  getAgentWorkspacePath(alias);

  const {
    name,
    description,
    systemPrompt,
    emoji,
    personality,
    role,
    tone,
    pronouns,
    languages,
    guidelines,
    userName,
    userTimezone,
    userLocation,
    userContext,
    eventSubscriptions,
    mcpKeyAlias,
    enabled,
    journalTokenBudget,
  } = req.body as Partial<AgentConfig>;

  if (journalTokenBudget !== undefined && (!Number.isInteger(journalTokenBudget) || journalTokenBudget < 0 || journalTokenBudget > 200_000)) {
    res.status(400).json({ error: "journalTokenBudget must be an integer between 0 and 200000 (0 disables truncation)" });
    return;
  }

  // Cron schedules run in this zone; an unknown one would fail every job.
  if (typeof userTimezone === "string" && userTimezone.trim() !== "" && !isValidTimezone(userTimezone.trim())) {
    res.status(400).json({ error: "userTimezone must be a valid IANA time zone (e.g. Europe/London)" });
    return;
  }

  // Build updated config — only override fields present in request body
  const updated: AgentConfig = {
    ...existing,
    ...(name !== undefined && { name: name.trim() }),
    ...(description !== undefined && { description: description.trim() }),
    ...(systemPrompt !== undefined && { systemPrompt: systemPrompt?.trim() || undefined }),
    ...(emoji !== undefined && { emoji: emoji || undefined }),
    ...(personality !== undefined && { personality: personality?.trim() || undefined }),
    ...(role !== undefined && { role: role?.trim() || undefined }),
    ...(tone !== undefined && { tone: tone?.trim() || undefined }),
    ...(pronouns !== undefined && { pronouns: pronouns?.trim() || undefined }),
    ...(languages !== undefined && { languages }),
    ...(guidelines !== undefined && { guidelines }),
    ...(userName !== undefined && { userName: userName?.trim() || undefined }),
    ...(userTimezone !== undefined && { userTimezone: userTimezone?.trim() || undefined }),
    ...(userLocation !== undefined && { userLocation: userLocation?.trim() || undefined }),
    ...(userContext !== undefined && { userContext: userContext?.trim() || undefined }),
    ...(eventSubscriptions !== undefined && { eventSubscriptions }),
    ...(enabled !== undefined && { enabled }),
    ...(journalTokenBudget !== undefined && { journalTokenBudget }),
  };

  // This route is the only writer of the caller binding (operator-only; see
  // assertCallerAssignable), so it only accepts an enrolled caller, a clear,
  // or the agent's current binding unchanged. The binding goes to the sealed
  // grant store once the config is saved, never into agent.json.
  if (mcpKeyAlias !== undefined) {
    try {
      assertCallerAssignable(existing, mcpKeyAlias);
    } catch (error) {
      if (error instanceof CallerNotAssignableError) {
        res.status(400).json({ error: error.message });
        return;
      }
      throw error;
    }
  }
  delete updated.mcpKeyAlias;

  // Validate required fields
  if (!updated.name || updated.name.length === 0 || updated.name.length > 128) {
    res.status(400).json({ error: "Name must be 1-128 characters" });
    return;
  }

  if (!updated.description || updated.description.length === 0 || updated.description.length > 512) {
    res.status(400).json({ error: "Description must be 1-512 characters" });
    return;
  }

  // Persist (createAgent acts as upsert — mkdirSync with recursive is a no-op)
  createAgent(updated);
  if (mcpKeyAlias !== undefined) grantAgentCaller(alias, mcpKeyAlias);

  const resolved = resolveAgentKeyAlias(updated);

  const workspacePath = ensureAgentWorkspaceDir(alias);
  res.json({ agent: { ...resolved, workspacePath, serverTimezone: SERVER_TIMEZONE } });
});

agentsRouter.patch("/:alias/toggle", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;
  const existing = getAgent(alias);

  if (!existing) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  // Refuse a workspace the alias guard rejects before writing anything.
  getAgentWorkspacePath(alias);

  const { enabled } = req.body as { enabled: boolean };
  if (typeof enabled !== "boolean") {
    res.status(400).json({ error: "enabled must be a boolean" });
    return;
  }

  // Persist the updated enabled state
  const updated: AgentConfig = { ...existing, enabled };
  createAgent(updated);

  if (enabled) {
    // Re-schedule all active cron jobs
    scheduleAgentJobs(alias, true);
  } else {
    // Cancel all scheduled cron jobs
    cancelAllJobsForAgent(alias);
  }

  appendActivity(alias, {
    type: "system",
    message: enabled ? "Agent enabled" : "Agent disabled",
  });

  const resolvedToggle = resolveAgentKeyAlias(updated);
  const workspacePath = ensureAgentWorkspaceDir(alias);
  res.json({ agent: { ...resolvedToggle, workspacePath, serverTimezone: SERVER_TIMEZONE } });
});

agentsRouter.delete("/:alias", (req: Request, res: Response): void => {
  const alias = req.params.alias as string;

  // Resolve both directories through the alias guard before anything else, so
  // a refused path (400 via the error mapper below) changes nothing.
  getAgentDataDir(alias);
  getAgentWorkspacePath(alias);

  if (!agentExists(alias)) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  // Cancel all cron jobs before deleting
  cancelAllJobsForAgent(alias);

  // Removes the data dir and the workspace dir
  deleteAgent(alias);

  res.json({ ok: true });
});

// An alias that passed the format check but whose directory is refused by the
// containment check (a symlink, or resolving outside its root) is still a 400.
agentsRouter.use((err: unknown, _req: Request, res: Response, next: NextFunction): void => {
  if (err instanceof InvalidAgentAliasError) {
    res.status(400).json({ error: "Invalid agent alias" });
    return;
  }
  // A cron/trigger file that is not a JSON array is left on disk for repair, not overwritten.
  if (err instanceof CorruptAutomationFileError) {
    res.status(409).json({ error: "This agent's stored cron jobs or triggers are corrupt and must be repaired before they can be changed" });
    return;
  }
  if (err instanceof AutomationFileTooLargeError) {
    res.status(413).json({ error: `This agent's cron jobs or triggers would exceed the size limit (${err.message})` });
    return;
  }
  next(err);
});
