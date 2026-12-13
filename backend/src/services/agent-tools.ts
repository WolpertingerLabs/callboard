import { assertReasoningEffort } from "./reasoning-capabilities.js";
import type { EffortLevel } from "shared";
/**
 * Custom Callboard Agent Tools — tool-server spec for agent sessions.
 *
 * Gives agents programmatic access to platform APIs during their agent sessions:
 * - Orchestrate other agents (start sessions, check status, read output)
 * - Manage their own cron jobs
 * - Query and log activity
 * - Discover other agents on the platform
 *
 * Returns a provider-neutral {@link ToolServerSpec}; callers translate to their
 * engine's registration shape via `provider.buildToolServer(spec)`.
 */
import { z } from "zod";
import { defineTool, jsonResult, textResult } from "../agents/ports/tools.js";
import { withActivity } from "./chat-activity.js";
import type { ToolServerSpec } from "../agents/ports/tools.js";
import {
  listAgents,
  getAgent,
  createAgent,
  agentExists,
  isValidAlias,
  ensureAgentWorkspaceDir,
  getAgentWorkspacePath,
  provisionAgent,
} from "./agent-file-service.js";
import { scaffoldWorkspace, compileSystemPrompt } from "./claude-compiler.js";
import { executeAgent } from "./agent-executor.js";
import { listCronJobs, getCronJob, createCronJob, updateCronJob, deleteCronJob } from "./agent-cron-jobs.js";
import { buildJobManagementTools } from "./job-management-tools.js";
import { scheduleJobOrError, cancelJob } from "./cron-scheduler.js";
import { cronTimezone, prepareCronSchedule, updatedJobScheduleProblem } from "./cron-schedule.js";
import { listTriggers, getTrigger, createTrigger, updateTrigger, deleteTrigger } from "./agent-triggers.js";
import { validateTriggerFilter } from "./automation-schema.js";
import { resetTriggerRegexTimeouts } from "./trigger-regex-timeouts.js";
import { getActivity, appendActivity } from "./agent-activity.js";
import { providerModelSchema, resolveProviderModelArgs } from "./tool-provider-args.js";
import { themeFileService } from "./theme-file-service.js";
import { generateThemeCSS } from "./quick-completion.js";
import { prepareThemeWrite, describeFailures, describeCorrections } from "./theme-write.js";
import type { CustomTheme, DefaultPermissions, UiAgentProviderKind } from "shared/types/index.js";
import { guardUnattendedTools } from "./permission-ceiling.js";

import { createLogger } from "../utils/logger.js";

import { resolveAgentKeyAlias, stripCallerBinding } from "./agent-settings.js";
import type { CronJob, Trigger, AgentConfig } from "shared";
import type { SendMessageOptions } from "./claude.js";
import { awaitChatCreated, toPromptIterable, unattendedPermissions } from "./session-spawn.js";
import { resolveEffectiveSettings } from "./effective-settings.js";
import { childApiProfile, contentOriginFor, isNamedApiProfile, liveContentOrigin, makeReadAdmitter } from "./api-profile-choice.js";
import { DEFAULT_API_PROFILE_ID, type ApiProfileRef } from "shared/types/index.js";

const log = createLogger("agent-tools");

// ─── Lazy reference to sendMessage ──────────────────────────────────
// We use a lazy import to avoid circular dependency:
// agent-tools.ts → claude.ts → (uses buildAgentToolsSpec from agent-tools.ts)
// Instead, claude.ts registers itself at startup via setMessageSender().

// The real options type, imported type-only: a value import would close the
// cycle this indirection exists to break (the emitted JS has no import).
type MessageSender = (opts: SendMessageOptions) => Promise<import("events").EventEmitter>;

let _sendMessage: MessageSender | null = null;

/**
 * Register the sendMessage function. Called by claude.ts on module load
 * to break the circular dependency.
 */
export function setMessageSender(fn: MessageSender): void {
  _sendMessage = fn;
}

function getSendMessage(): MessageSender {
  if (!_sendMessage) throw new Error("sendMessage not registered — call setMessageSender() first");
  return _sendMessage;
}

// ─── Tool Definitions ───────────────────────────────────────────────

/**
 * Agent tools that start or schedule allow-all agent runs, or change the agent
 * config those runs execute with. The job tools on this server are guarded by
 * buildJobManagementTools itself.
 */
export const AGENT_UNATTENDED_TOOLS = [
  "talk_to_agent",
  "deploy_agent",
  "create_cron_job",
  "update_cron_job",
  "create_trigger",
  "update_trigger",
  "create_agent",
  "update_agent",
] as const;

/** Agent-config fields that bind an agent to a drawlatch caller. */
const CALLER_BINDING_KEYS = ["mcpKeyAlias", "mcpKeyAliasLocal", "mcpKeyAliasRemote"] as const;
const CALLER_BINDING_REFUSAL = "Error: Caller binding is operator-only; assign it in the agent's Overview in Callboard.";

const INVALID_ALIAS_RESULT =
  "Error: Invalid agent alias. Aliases are 2-64 characters: lowercase letters, numbers, hyphens, underscores, starting with a letter or number.";

/**
 * Build a tool-server spec scoped to a specific agent.
 * The agentAlias is baked into the closure so scoped tools (cron jobs, activity)
 * only access that agent's data. Orchestration tools can target other agents.
 *
 * `getChatId` (when provided) exposes the calling chat's id so orchestration
 * tools (talk_to_agent, deploy_agent) can link spawned sessions into the
 * chat parentage tree.
 *
 * `opts.provider` is the engine this session is itself
 * running on — what talk_to_agent and deploy_agent start the target agent on
 * when the caller does not name a provider. A plain value, not a getter: a chat's
 * provider is immutable by design, so it is fixed for the session's lifetime.
 * `opts.getModel` is the exception — a getter — because a chat's model is
 * mutable (the user can switch it mid-chat); it drives `model` inheritance
 * when the caller omits `model`.
 */
export function buildAgentToolsSpec(
  agentAlias: string,
  getChatId?: () => string,
  opts?: {
    provider?: UiAgentProviderKind;
    getModel?: () => string | undefined;
    /**
     * Live read of the calling session's effective permissions. An agent chat
     * can be started by a user with "ask" set, and the tools in
     * {@link AGENT_UNATTENDED_TOOLS} start or schedule allow-all runs, so they
     * are refused unless the caller already is (permission-ceiling.ts).
     * Absent fails closed.
     */
    getPermissions?: () => DefaultPermissions | null;
    /**
     * The API profile this turn runs on (`"default"` for Default). A session
     * these tools start, and a cron job or trigger they save, stays on it when
     * it is a named profile (see api-profile-choice.ts).
     */
    apiProfileId?: string;
    /** The contained profile this chat's content came from (`metadata.contentOrigin`), if any. */
    contentOrigin?: ApiProfileRef;
  },
): ToolServerSpec {
  // The calling chat's profile, when it is a named one. Its content (a
  // message to another agent, a scheduled prompt, a theme description) never
  // lands on a profile nobody chose for it.
  const namedCallerProfile =
    opts?.provider !== undefined && isNamedApiProfile(opts?.apiProfileId) ? { provider: opts.provider, apiProfileId: opts.apiProfileId! } : undefined;
  /** This chat's current `contentOrigin`: live, since a read this turn may have bound it (taintReaderOnRead). */
  const currentOrigin = () => liveContentOrigin(getChatId?.(), opts?.contentOrigin);
  /** The lineage a session or automation started here records (see contentOriginFor). */
  const originHere = () =>
    opts?.provider !== undefined ? contentOriginFor({ provider: opts.provider, apiProfileId: opts.apiProfileId, contentOrigin: currentOrigin() }) : undefined;
  /** A saved cron/trigger action, stamped with the caller's named profile (and its engine) and lineage. */
  const stampAction = (action: CronJob["action"]): CronJob["action"] => {
    const origin = originHere();
    return {
      ...action,
      ...(namedCallerProfile && { provider: namedCallerProfile.provider, apiProfile: namedCallerProfile.apiProfileId }),
      ...(origin && { contentOrigin: origin }),
    };
  };
  const apiProfileArg = {
    apiProfile: z
      .string()
      .optional()
      .describe(
        "API profile for the session (a profile name or id of its engine; list_api_profiles names them). Omit to inherit this chat's profile on the same engine, " +
          "else the engine's active profile — but a chat on a named profile must name one for a session on another engine (omitting it is refused).",
      ),
  };
  const agentConfig = getAgent(agentAlias);
  const agentTimezone = agentConfig?.userTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone;

  const spec: ToolServerSpec = {
    name: "callboard",
    version: "1.0.0",
    tools: [
      // ── Agent Orchestration ────────────────────────────────────

      defineTool(
        "talk_to_agent",
        "Send a message to another agent and wait for their response. The target agent runs in its own workspace with its own identity and tools. Use this for inter-agent conversation where you need the result. For fire-and-forget, use deploy_agent instead.",
        {
          targetAlias: z.string().describe("Alias of the agent to talk to"),
          message: z.string().describe("The message to send to the target agent"),
          maxTurns: z.number().optional().describe("Maximum agentic turns for the target agent (default: 50)"),
          ...providerModelSchema,
          ...apiProfileArg,
        },
        async (args) => {
          try {
            // 1. Validate target agent exists
            if (!isValidAlias(args.targetAlias)) {
              return textResult(INVALID_ALIAS_RESULT);
            }
            const targetConfig = getAgent(args.targetAlias);
            if (!targetConfig) {
              return textResult(`Agent "${args.targetAlias}" not found`);
            }

            // 2. Prevent self-talk
            if (args.targetAlias === agentAlias) {
              return textResult("Error: An agent cannot talk to itself");
            }

            const providerModel = resolveProviderModelArgs(args, {
              provider: opts?.provider,
              getModel: opts?.getModel,
            });
            if (!providerModel.ok) {
              return textResult(`Error: ${providerModel.error}`);
            }
            const workspacePath = getAgentWorkspacePath(args.targetAlias);
            const profile = childApiProfile(args.apiProfile, providerModel.provider, opts?.provider, opts?.apiProfileId, currentOrigin());
            if (!profile.ok) return jsonResult({ ok: false, error: profile.error, message: profile.message });
            await assertReasoningEffort({
              ...providerModel,
              effort: args.effort,
              cwd: workspacePath,
              settings: profile.settings,
            });

            // 3. Compile target agent's identity and workspace context
            const fullSystemPrompt = compileSystemPrompt(targetConfig, workspacePath).prompt;

            // 4. Build prompt with caller context
            const callerConfig = getAgent(agentAlias);
            const callerName = callerConfig?.name || agentAlias;
            const contextualPrompt = `[Message from ${callerName} (${agentAlias})]\n\n${args.message}`;

            const sendMessage = getSendMessage();

            // 5. Start target agent session (linked into the caller's chat
            // parentage tree when the calling chat is resolvable)
            const emitter = await sendMessage({
              prompt: toPromptIterable(contextualPrompt),
              folder: workspacePath,
              systemPrompt: fullSystemPrompt,
              agentAlias: args.targetAlias,
              maxTurns: args.maxTurns ?? 50,
              defaultPermissions: unattendedPermissions(),
              provider: providerModel.provider,
              ...(providerModel.model && { model: providerModel.model }),
              ...(args.effort && { effort: args.effort as EffortLevel }),
              apiProfile: profile.id,
              ...(originHere() && { contentOrigin: originHere() }),
              ...(getChatId?.() && { parentChatId: getChatId(), chatRole: "agent-consult" }),
            });

            // 6. Wait for chat_created to get chatId
            const chatId = await awaitChatCreated(emitter, {
              timeoutMs: 30_000,
              timeoutMessage: "Timed out waiting for target agent session to start",
              failMessage: "Target agent session failed to start",
            });

            // 7. Collect text output and wait for completion.
            //    This tool always blocks — there is no async variant — so
            //    without an activity the calling chat looks idle for up to ten
            //    minutes. Not interruptible: the target agent keeps working,
            //    and releasing would return an empty response for a live run.
            const responseTexts: string[] = [];
            const callerChatId = getChatId?.();
            const awaitTarget = async () =>
              new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(() => resolve(), 600_000); // 10 min safety timeout

                emitter.on("event", (event: any) => {
                  if (event.type === "text" && event.content) {
                    responseTexts.push(event.content);
                  } else if (event.type === "done") {
                    clearTimeout(timeout);
                    resolve();
                  } else if (event.type === "error") {
                    clearTimeout(timeout);
                    reject(new Error(event.content || "Target agent session errored"));
                  }
                });
              });

            if (callerChatId) {
              await withActivity(
                callerChatId,
                {
                  kind: "await_agent",
                  label: targetConfig.name || args.targetAlias,
                  detail: "waiting for their reply",
                  expiresAt: Date.now() + 600_000,
                  interruptible: false,
                  childChatId: chatId,
                },
                awaitTarget,
              );
            } else {
              await awaitTarget();
            }

            // 8. Log activity
            log.info(`Agent ${agentAlias} talked to ${args.targetAlias}, session ${chatId}`);
            appendActivity(agentAlias, {
              type: "system",
              message: `Talked to agent ${args.targetAlias}`,
              metadata: { chatId, targetAlias: args.targetAlias },
            });

            // 9. Return the collected response
            const response = responseTexts.join("") || "(No text response from target agent)";
            return jsonResult({
              chatId,
              targetAlias: args.targetAlias,
              // What the target agent ran on, and how the model was
              // chosen — see start_chat_session for the rationale.
              ...(providerModel.model && { model: providerModel.model }),
              ...(args.effort && { effort: args.effort as EffortLevel }),
              modelSource: providerModel.modelSource,
              ...(providerModel.inheritanceNote && { inheritanceNote: providerModel.inheritanceNote }),
              response,
            });
          } catch (err: any) {
            log.error(`talk_to_agent failed: ${err.message}`);
            return textResult(`Error talking to agent: ${err.message}`);
          }
        },
      ),

      defineTool(
        "deploy_agent",
        "Start a new session AS another agent. The agent runs in its own workspace with its own identity, system prompt, and tools. The session runs asynchronously — use get_session_status and read_session_messages to monitor it. Unlike talk_to_agent, this does NOT wait for completion.",
        {
          targetAlias: z.string().describe("Alias of the agent to deploy (start a session as)"),
          prompt: z.string().describe("The task or message to give the agent"),
          maxTurns: z.number().optional().describe("Maximum agentic turns (default: 200)"),
          ...providerModelSchema,
          ...apiProfileArg,
        },
        async (args) => {
          try {
            // 1. Validate target agent exists
            if (!isValidAlias(args.targetAlias)) {
              return textResult(INVALID_ALIAS_RESULT);
            }
            const targetConfig = getAgent(args.targetAlias);
            if (!targetConfig) {
              return textResult(`Agent "${args.targetAlias}" not found`);
            }

            const providerModel = resolveProviderModelArgs(args, {
              provider: opts?.provider,
              getModel: opts?.getModel,
            });
            if (!providerModel.ok) {
              return textResult(`Error: ${providerModel.error}`);
            }
            const profile = childApiProfile(args.apiProfile, providerModel.provider, opts?.provider, opts?.apiProfileId, currentOrigin());
            if (!profile.ok) return jsonResult({ ok: false, error: profile.error, message: profile.message });
            await assertReasoningEffort({
              ...providerModel,
              effort: args.effort,
              cwd: getAgentWorkspacePath(args.targetAlias),
              settings: profile.settings,
            });

            // 2. Execute the agent using the shared helper (linked into the
            // caller's chat parentage tree when the calling chat is resolvable)
            const result = await executeAgent({
              agentAlias: args.targetAlias,
              prompt: args.prompt,
              triggeredBy: "tool",
              metadata: { deployedBy: agentAlias },
              maxTurns: args.maxTurns,
              provider: providerModel.provider,
              ...(providerModel.model && { model: providerModel.model }),
              ...(args.effort && { effort: args.effort as EffortLevel }),
              apiProfile: profile.id,
              ...(originHere() && { contentOrigin: originHere() }),
              ...(getChatId?.() && { parentChatId: getChatId(), chatRole: "agent-deploy" }),
            });

            if (!result) {
              return textResult(`Failed to deploy agent "${args.targetAlias}" — check agent config`);
            }

            log.info(`Agent ${agentAlias} deployed agent ${args.targetAlias}, session ${result.chatId}`);
            appendActivity(agentAlias, {
              type: "system",
              message: `Deployed agent ${args.targetAlias}`,
              metadata: { chatId: result.chatId, targetAlias: args.targetAlias },
            });

            return jsonResult({
              chatId: result.chatId,
              status: "started",
              targetAlias: args.targetAlias,
              // What the spawned agent session will run, and how the
              // model was chosen — see start_chat_session for the rationale.
              ...(providerModel.model && { model: providerModel.model }),
              ...(args.effort && { effort: args.effort as EffortLevel }),
              modelSource: providerModel.modelSource,
              ...(providerModel.inheritanceNote && { inheritanceNote: providerModel.inheritanceNote }),
            });
          } catch (err: any) {
            log.error(`deploy_agent failed: ${err.message}`);
            return textResult(`Error deploying agent: ${err.message}`);
          }
        },
      ),

      // ── Cron Job Management ──────────────────────────────────

      defineTool("list_cron_jobs", "List all scheduled cron jobs for your agent.", {}, async () => {
        try {
          const jobs = listCronJobs(agentAlias);
          return textResult(JSON.stringify(jobs, null, 2));
        } catch (err: any) {
          return textResult(`Error listing cron jobs: ${err.message}`);
        }
      }),

      defineTool(
        "create_cron_job",
        `Create a new scheduled cron job for your agent. The job will execute on the specified schedule interpreted in the ${agentTimezone} timezone.`,
        {
          name: z.string().describe("Human-readable name for the job"),
          schedule: z
            .string()
            .describe(`Cron expression (e.g., '0 9 * * *' for daily at 9am, '*/30 * * * *' for every 30 min). Times are in ${agentTimezone}.`),
          prompt: z.string().describe("The task prompt that will be sent to your agent when the job fires"),
          type: z.enum(["one-off", "recurring", "indefinite"]).optional().describe("Job type (default: recurring)"),
          description: z.string().optional().describe("Description of what this job does"),
          skipIfRunning: z.boolean().optional().describe("Skip execution if the previous run is still active (default: false)"),
        },
        async (args) => {
          try {
            const schedule = prepareCronSchedule(args.schedule, cronTimezone(getAgent(agentAlias)));
            if (!schedule.ok) return textResult(`Error creating cron job: ${schedule.error}`);
            const job = createCronJob(agentAlias, {
              name: args.name,
              schedule: schedule.schedule,
              type: args.type || "recurring",
              status: "active",
              description: args.description || "",
              action: stampAction({
                type: "start_session",
                prompt: args.prompt,
              }),
              ...(args.skipIfRunning !== undefined && { skipIfRunning: args.skipIfRunning }),
            } as Omit<CronJob, "id">);

            // Sync scheduler: register with node-cron so it actually fires. A job
            // that can't be scheduled isn't kept (it was checked above, so this
            // is a race with a timezone change).
            if (job.status === "active") {
              const scheduleError = scheduleJobOrError(agentAlias, job);
              if (scheduleError) {
                deleteCronJob(agentAlias, job.id);
                return textResult(`Error creating cron job: schedule ${scheduleError}; the job was not created`);
              }
            }

            log.info(`Agent ${agentAlias} created cron job: ${job.id} — ${args.name}`);
            appendActivity(agentAlias, {
              type: "cron",
              message: `Created cron job: ${args.name} (${job.schedule})`,
              metadata: { jobId: job.id },
            });

            return textResult(JSON.stringify(job, null, 2));
          } catch (err: any) {
            return textResult(`Error creating cron job: ${err.message}`);
          }
        },
      ),

      defineTool(
        "update_cron_job",
        `Update an existing cron job. You can change the name, schedule, prompt, status (active/paused), or type. Schedule times are interpreted in the ${agentTimezone} timezone.`,
        {
          jobId: z.string().describe("The ID of the cron job to update"),
          name: z.string().optional().describe("New name"),
          schedule: z.string().optional().describe(`New cron expression. Times are in ${agentTimezone}.`),
          prompt: z.string().optional().describe("New task prompt"),
          status: z.enum(["active", "paused", "completed"]).optional().describe("New status"),
          type: z.enum(["one-off", "recurring", "indefinite"]).optional().describe("New type"),
          skipIfRunning: z.boolean().optional().describe("Skip execution if the previous run is still active"),
        },
        async (args) => {
          try {
            const updates: Partial<CronJob> = {};
            if (args.schedule !== undefined) {
              const schedule = prepareCronSchedule(args.schedule, cronTimezone(getAgent(agentAlias)));
              if (!schedule.ok) return textResult(`Error updating cron job: ${schedule.error}`);
              updates.schedule = schedule.schedule;
            }
            if (args.name !== undefined) updates.name = args.name;
            if (args.status !== undefined) updates.status = args.status;
            if (args.type !== undefined) updates.type = args.type;
            if (args.skipIfRunning !== undefined) updates.skipIfRunning = args.skipIfRunning;
            if (args.prompt !== undefined) {
              updates.action = stampAction({ type: "start_session", prompt: args.prompt });
            }

            const stored = getCronJob(agentAlias, args.jobId);
            if (!stored) return textResult(`Cron job "${args.jobId}" not found`);
            // Refused before anything is written if the job would end up active
            // with a schedule that can't run, whichever field the edit touches.
            const activeProblem = updatedJobScheduleProblem(stored, updates, cronTimezone(getAgent(agentAlias)));
            if (activeProblem) return textResult(`Error updating cron job: ${activeProblem}`);

            const updated = updateCronJob(agentAlias, args.jobId, updates);
            if (!updated) {
              return textResult(`Cron job "${args.jobId}" not found`);
            }

            // Sync scheduler: scheduleJob replaces the old task only once the new
            // one is running. If it can't schedule the stored job, cancel the old
            // task so it doesn't keep running the old schedule and prompt.
            if (updated.status === "active") {
              const scheduleError = scheduleJobOrError(agentAlias, updated);
              if (scheduleError) {
                // Checked above in the same zone, so this is a fault: pause the job
                // rather than leave it stored as active with nothing scheduled.
                cancelJob(agentAlias, args.jobId);
                updateCronJob(agentAlias, args.jobId, { status: "paused" });
                return textResult(`Error updating cron job: schedule ${scheduleError}; the job was saved but paused, because it can't be scheduled`);
              }
            } else cancelJob(agentAlias, args.jobId);

            log.info(`Agent ${agentAlias} updated cron job: ${args.jobId}`);
            return textResult(JSON.stringify(getCronJob(agentAlias, args.jobId) ?? updated, null, 2));
          } catch (err: any) {
            return textResult(`Error updating cron job: ${err.message}`);
          }
        },
      ),

      defineTool(
        "delete_cron_job",
        "Delete a cron job by its ID.",
        {
          jobId: z.string().describe("The ID of the cron job to delete"),
        },
        async (args) => {
          try {
            // Cancel from scheduler before deleting
            cancelJob(agentAlias, args.jobId);

            const deleted = deleteCronJob(agentAlias, args.jobId);
            if (!deleted) {
              return textResult(`Cron job "${args.jobId}" not found`);
            }

            log.info(`Agent ${agentAlias} deleted cron job: ${args.jobId}`);
            return textResult(`Cron job "${args.jobId}" deleted successfully`);
          } catch (err: any) {
            return textResult(`Error deleting cron job: ${err.message}`);
          }
        },
      ),

      // ── Trigger Management ──────────────────────────────────

      defineTool(
        "list_triggers",
        "List all event triggers for your agent. Triggers automatically start sessions when matching events arrive.",
        {},
        async () => {
          try {
            const triggers = listTriggers(agentAlias);
            return textResult(JSON.stringify(triggers, null, 2));
          } catch (err: any) {
            return textResult(`Error listing triggers: ${err.message}`);
          }
        },
      ),

      defineTool(
        "create_trigger",
        "Create a new event trigger. When events matching the filter arrive, a session starts with the prompt template. Use {{event.source}}, {{event.eventType}}, {{event.data}}, {{event.data.fieldPath}} in the prompt. You can add conditions to filter on specific data fields (AND logic).",
        {
          name: z.string().describe("Human-readable name for the trigger"),
          description: z.string().optional().describe("What this trigger does"),
          source: z.string().optional().describe("Connection alias to filter (e.g. 'discord-bot'). Omit for any source."),
          eventType: z.string().optional().describe("Event type to filter (e.g. 'MESSAGE_CREATE'). Omit for any type."),
          conditions: z
            .array(
              z.object({
                field: z.string().describe("Dot-notation path into event.data (e.g. 'author.username')"),
                operator: z.enum(["equals", "contains", "matches", "exists", "not_exists"]).describe("Comparison operator"),
                value: z.string().optional().describe("Value to compare against. Not needed for exists/not_exists. For 'matches', use a regex pattern."),
              }),
            )
            .optional()
            .describe("Data field conditions (AND logic). Each condition checks a field in the event data."),
          prompt: z.string().describe("Prompt template. Use {{event.source}}, {{event.eventType}}, {{event.data}}, {{event.data.fieldPath}} for event data."),
        },
        async (args) => {
          try {
            const filter = {
              ...(args.source && { source: args.source }),
              ...(args.eventType && { eventType: args.eventType }),
              ...(args.conditions?.length && { conditions: args.conditions }),
            };
            const filterProblems = validateTriggerFilter(filter);
            if (filterProblems.length > 0) return textResult(`Error creating trigger: ${filterProblems.join("; ")}`);
            const trigger = createTrigger(agentAlias, {
              name: args.name,
              description: args.description || "",
              status: "active",
              filter,
              action: stampAction({ type: "start_session", prompt: args.prompt }),
              triggerCount: 0,
            });

            log.info(`Agent ${agentAlias} created trigger: ${trigger.id} — ${args.name}`);
            appendActivity(agentAlias, {
              type: "event",
              message: `Created trigger: ${args.name}`,
              metadata: { triggerId: trigger.id },
            });

            return textResult(JSON.stringify(trigger, null, 2));
          } catch (err: any) {
            return textResult(`Error creating trigger: ${err.message}`);
          }
        },
      ),

      defineTool(
        "update_trigger",
        "Update an existing event trigger. You can change the name, status, filter source/eventType/conditions, or prompt.",
        {
          triggerId: z.string().describe("The ID of the trigger to update"),
          name: z.string().optional().describe("New name"),
          status: z.enum(["active", "paused"]).optional().describe("New status"),
          source: z.string().optional().describe("New source filter (connection alias)"),
          eventType: z.string().optional().describe("New event type filter"),
          conditions: z
            .array(
              z.object({
                field: z.string().describe("Dot-notation path into event.data (e.g. 'author.username')"),
                operator: z.enum(["equals", "contains", "matches", "exists", "not_exists"]).describe("Comparison operator"),
                value: z.string().optional().describe("Value to compare against. Not needed for exists/not_exists. For 'matches', use a regex pattern."),
              }),
            )
            .optional()
            .describe("New data field conditions (AND logic). Pass empty array to remove all conditions."),
          prompt: z.string().optional().describe("New prompt template"),
        },
        async (args) => {
          try {
            const updates: Partial<Trigger> = {};
            if (args.name !== undefined) updates.name = args.name;
            if (args.status !== undefined) updates.status = args.status;

            if (args.source !== undefined || args.eventType !== undefined || args.conditions !== undefined) {
              const existing = getTrigger(agentAlias, args.triggerId);
              updates.filter = {
                ...(existing?.filter || {}),
                ...(args.source !== undefined && { source: args.source || undefined }),
                ...(args.eventType !== undefined && { eventType: args.eventType || undefined }),
                ...(args.conditions !== undefined && { conditions: args.conditions.length ? args.conditions : undefined }),
              };
            }

            if (updates.filter) {
              const filterProblems = validateTriggerFilter(updates.filter);
              if (filterProblems.length > 0) return textResult(`Error updating trigger: ${filterProblems.join("; ")}`);
            }

            if (args.prompt !== undefined) {
              updates.action = stampAction({ type: "start_session", prompt: args.prompt });
            }

            // Resuming or changing the filter clears an automatic pause.
            const resetsAutoPause = updates.status === "active" || updates.filter !== undefined;
            if (resetsAutoPause) updates.pausedReason = undefined;

            const updated = updateTrigger(agentAlias, args.triggerId, updates);
            if (!updated) {
              return textResult(`Trigger "${args.triggerId}" not found`);
            }
            if (resetsAutoPause) resetTriggerRegexTimeouts(agentAlias, args.triggerId);

            log.info(`Agent ${agentAlias} updated trigger: ${args.triggerId}`);
            return textResult(JSON.stringify(updated, null, 2));
          } catch (err: any) {
            return textResult(`Error updating trigger: ${err.message}`);
          }
        },
      ),

      defineTool(
        "delete_trigger",
        "Delete an event trigger by its ID.",
        {
          triggerId: z.string().describe("The ID of the trigger to delete"),
        },
        async (args) => {
          try {
            const deleted = deleteTrigger(agentAlias, args.triggerId);
            if (!deleted) {
              return textResult(`Trigger "${args.triggerId}" not found`);
            }

            log.info(`Agent ${agentAlias} deleted trigger: ${args.triggerId}`);
            return textResult(`Trigger "${args.triggerId}" deleted successfully`);
          } catch (err: any) {
            return textResult(`Error deleting trigger: ${err.message}`);
          }
        },
      ),

      // ── Activity & Events ────────────────────────────────────

      defineTool(
        "get_activity",
        "Query your agent's activity log. Returns recent activity entries sorted newest-first.",
        {
          type: z.enum(["chat", "event", "cron", "connection", "system"]).optional().describe("Filter by activity type"),
          limit: z.number().optional().describe("Maximum entries to return (default: 20)"),
        },
        async (args) => {
          try {
            const entries = getActivity(agentAlias, {
              type: args.type,
              limit: args.limit || 20,
            });
            return textResult(JSON.stringify(entries, null, 2));
          } catch (err: any) {
            return textResult(`Error reading activity: ${err.message}`);
          }
        },
      ),

      defineTool(
        "log_activity",
        "Record an entry in your agent's activity log. Use this to track notable events, decisions, or actions.",
        {
          activityType: z.enum(["chat", "event", "cron", "connection", "system"]).describe("Type of activity"),
          message: z.string().describe("Human-readable description of what happened"),
          metadata: z.record(z.string(), z.unknown()).optional().describe("Additional structured data to store with the entry"),
        },
        async (args) => {
          try {
            const entry = appendActivity(agentAlias, {
              type: args.activityType,
              message: args.message,
              metadata: args.metadata,
            });
            return textResult(JSON.stringify(entry, null, 2));
          } catch (err: any) {
            return textResult(`Error logging activity: ${err.message}`);
          }
        },
      ),

      // ── Agent Discovery ──────────────────────────────────────

      defineTool("list_agents", "List all agents on the platform. Returns basic info: alias, name, emoji, role, and description.", {}, async () => {
        try {
          const agents = listAgents();
          const summaries = agents.map((a) => ({
            alias: a.alias,
            name: a.name,
            emoji: a.emoji || null,
            role: a.role || null,
            description: a.description,
          }));
          return textResult(JSON.stringify(summaries, null, 2));
        } catch (err: any) {
          return textResult(`Error listing agents: ${err.message}`);
        }
      }),

      defineTool(
        "get_agent_info",
        "Get public information about another agent. Returns name, emoji, role, description, and personality.",
        {
          alias: z.string().describe("The alias of the agent to look up"),
        },
        async (args) => {
          try {
            const config = getAgent(args.alias);
            if (!config) {
              return textResult(`Agent "${args.alias}" not found`);
            }
            const info = {
              alias: config.alias,
              name: config.name,
              emoji: config.emoji || null,
              role: config.role || null,
              description: config.description,
              personality: config.personality || null,
              tone: config.tone || null,
              guidelines: config.guidelines || [],
            };
            return textResult(JSON.stringify(info, null, 2));
          } catch (err: any) {
            return textResult(`Error getting agent info: ${err.message}`);
          }
        },
      ),

      // ── Agent Management ──────────────────────────────────

      defineTool(
        "create_agent",
        "Create a new agent on the platform. The agent will have its own workspace, identity, and can be targeted by start_agent_session. Returns the created agent config.",
        {
          name: z.string().min(1).max(128).describe("Display name for the agent (1-128 characters)"),
          alias: z
            .string()
            .min(2)
            .max(64)
            .describe("Unique alias/identifier (2-64 chars: lowercase letters, numbers, hyphens, underscores, must start with letter or number)"),
          description: z.string().min(1).max(512).describe("What this agent does (1-512 characters)"),
          systemPrompt: z.string().optional().describe("Custom system prompt for the agent"),
          emoji: z.string().optional().describe("Emoji icon for the agent (e.g. '\uD83E\uDD16')"),
          personality: z.string().optional().describe("Personality description"),
          role: z.string().optional().describe("Role description (e.g. 'Research Assistant')"),
          tone: z.string().optional().describe("Communication tone (e.g. 'friendly and concise')"),
        },
        async (args) => {
          try {
            // Validate alias format
            if (!isValidAlias(args.alias)) {
              return textResult("Error: Alias must be 2-64 characters: lowercase letters, numbers, hyphens, underscores. Must start with a letter or number.");
            }

            // Check uniqueness
            if (agentExists(args.alias)) {
              return textResult(`Error: An agent with alias "${args.alias}" already exists`);
            }

            // Build config
            const config: AgentConfig = {
              name: args.name.trim(),
              alias: args.alias.trim(),
              description: args.description.trim(),
              createdAt: Date.now(),
              ...(args.systemPrompt !== undefined && { systemPrompt: args.systemPrompt.trim() || undefined }),
              ...(args.emoji && { emoji: args.emoji }),
              ...(args.personality && { personality: args.personality.trim() }),
              ...(args.role && { role: args.role.trim() }),
              ...(args.tone && { tone: args.tone.trim() }),
            };

            // Persist the config and a scaffolded workspace, all or nothing;
            // every path is checked before the first write.
            const workspacePath = provisionAgent(config, scaffoldWorkspace);

            log.info(`Agent ${agentAlias} created new agent: ${config.alias}`);
            appendActivity(agentAlias, {
              type: "system",
              message: `Created new agent: ${config.name} (${config.alias})`,
              metadata: { createdAlias: config.alias },
            });

            return textResult(JSON.stringify({ ...config, workspacePath }, null, 2));
          } catch (err: any) {
            log.error(`create_agent failed: ${err.message}`);
            return textResult(`Error creating agent: ${err.message}`);
          }
        },
      ),

      defineTool(
        "update_agent",
        "Update an existing agent's configuration. Only the fields you provide will be changed — all other fields remain unchanged. You can update any agent, including yourself. Returns the full updated config. The agent's MCP caller binding (which proxy credentials it uses) cannot be changed here: it is operator-only and is assigned on the agent's Overview page in Callboard.",
        {
          alias: z.string().describe("The alias of the agent to update"),
          name: z.string().min(1).max(128).optional().describe("New display name (1-128 characters)"),
          description: z.string().min(1).max(512).optional().describe("New description (1-512 characters)"),
          systemPrompt: z.string().optional().describe("New system prompt (pass empty string to clear)"),
          emoji: z.string().optional().describe("New emoji icon (pass empty string to clear)"),
          personality: z.string().optional().describe("New personality description (pass empty string to clear)"),
          role: z.string().optional().describe("New role description (pass empty string to clear)"),
          tone: z.string().optional().describe("New communication tone (pass empty string to clear)"),
          pronouns: z.string().optional().describe("New pronouns (pass empty string to clear)"),
          languages: z.array(z.string()).optional().describe("Languages the agent speaks"),
          guidelines: z.array(z.string()).optional().describe("Behavioral guidelines for the agent"),
          userName: z.string().optional().describe("Name of the user the agent serves"),
          userTimezone: z.string().optional().describe("User's timezone (e.g. 'America/New_York')"),
          userLocation: z.string().optional().describe("User's location"),
          userContext: z.string().optional().describe("Additional context about the user"),
          // No caller-binding field (mcpKeyAlias): which drawlatch caller an
          // agent runs as is operator-only, set from the agent's Overview page.
        },
        async (args) => {
          try {
            // The caller binding is operator-only. Over MCP the schema strips
            // these keys; refuse them outright when they still arrive (an
            // in-process caller, or a model using the old schema).
            if (CALLER_BINDING_KEYS.some((key) => Object.hasOwn(args, key))) {
              return textResult(CALLER_BINDING_REFUSAL);
            }

            // Check agent exists
            if (!isValidAlias(args.alias)) {
              return textResult(INVALID_ALIAS_RESULT);
            }
            const existing = getAgent(args.alias);
            if (!existing) {
              return textResult(`Error: Agent "${args.alias}" not found`);
            }

            // Build updated config — only override fields present in args
            let updated: AgentConfig = {
              ...existing,
              ...(args.name !== undefined && { name: args.name.trim() }),
              ...(args.description !== undefined && { description: args.description.trim() }),
              ...(args.systemPrompt !== undefined && { systemPrompt: args.systemPrompt?.trim() || undefined }),
              ...(args.emoji !== undefined && { emoji: args.emoji || undefined }),
              ...(args.personality !== undefined && { personality: args.personality?.trim() || undefined }),
              ...(args.role !== undefined && { role: args.role?.trim() || undefined }),
              ...(args.tone !== undefined && { tone: args.tone?.trim() || undefined }),
              ...(args.pronouns !== undefined && { pronouns: args.pronouns?.trim() || undefined }),
              ...(args.languages !== undefined && { languages: args.languages }),
              ...(args.guidelines !== undefined && { guidelines: args.guidelines }),
              ...(args.userName !== undefined && { userName: args.userName?.trim() || undefined }),
              ...(args.userTimezone !== undefined && { userTimezone: args.userTimezone?.trim() || undefined }),
              ...(args.userLocation !== undefined && { userLocation: args.userLocation?.trim() || undefined }),
              ...(args.userContext !== undefined && { userContext: args.userContext?.trim() || undefined }),
            };

            // The caller binding lives in the operator's grant store and is
            // untouched here; agent.json never carries it.
            updated = stripCallerBinding(updated);

            // Validate required fields after merge
            if (!updated.name || updated.name.length === 0 || updated.name.length > 128) {
              return textResult("Error: Name must be 1-128 characters");
            }

            if (!updated.description || updated.description.length === 0 || updated.description.length > 512) {
              return textResult("Error: Description must be 1-512 characters");
            }

            // Persist (createAgent acts as upsert)
            createAgent(updated);

            const workspacePath = ensureAgentWorkspaceDir(args.alias);

            log.info(`Agent ${agentAlias} updated agent: ${args.alias}`);
            appendActivity(agentAlias, {
              type: "system",
              message: `Updated agent: ${updated.name} (${args.alias})`,
              metadata: { updatedAlias: args.alias },
            });

            return textResult(JSON.stringify({ ...resolveAgentKeyAlias(updated), workspacePath }, null, 2));
          } catch (err: any) {
            log.error(`update_agent failed: ${err.message}`);
            return textResult(`Error updating agent: ${err.message}`);
          }
        },
      ),

      // ── Themes ─────────────────────────────────────────────────

      defineTool("list_themes", "List all custom UI themes available on the Callboard instance.", {}, async () => {
        try {
          const themes = themeFileService.listThemes();
          return textResult(JSON.stringify({ themes }, null, 2));
        } catch (err: any) {
          return textResult(`Error listing themes: ${err.message}`);
        }
      }),

      defineTool(
        "get_theme",
        "Get the full details of a custom UI theme by name, including all CSS variable values for dark and light modes.",
        {
          name: z.string().describe("The theme name"),
        },
        async (args) => {
          try {
            const theme = themeFileService.getTheme(args.name);
            if (!theme) {
              return textResult(`Theme "${args.name}" not found.`);
            }
            return textResult(JSON.stringify(theme, null, 2));
          } catch (err: any) {
            return textResult(`Error getting theme: ${err.message}`);
          }
        },
      ),

      defineTool(
        "generate_theme",
        "Generate a new custom UI theme using AI. Provide a name and a natural language description of the desired look and feel. The AI will create appropriate CSS variable values for both dark and light modes.",
        {
          name: z.string().describe("Name for the new theme (e.g. 'Ocean Breeze', 'Sunset Warmth')"),
          description: z
            .string()
            .describe("Natural language description of the desired theme colors and mood (e.g. 'warm sunset colors with orange and purple accents')"),
        },
        async (args) => {
          try {
            const existing = themeFileService.getTheme(args.name);
            if (existing) {
              return textResult(`Theme "${args.name}" already exists. Use a different name or delete it first.`);
            }
            // Theme generation runs on the active profiles, for no chat: a
            // description written in a named-profile chat would leave it.
            if (namedCallerProfile) {
              return textResult(
                "Error: this chat runs on a named API profile, and theme generation runs on the active profile, so the description was not sent. Ask the user to generate the theme in Settings.",
              );
            }
            const result = await generateThemeCSS(args.name, args.description, resolveEffectiveSettings({ kind: "background", ifUnreadable: "refuse" }));
            if (!result.ok) {
              // The pairings, not a pointer to a log this caller cannot open.
              // You are a model reading a tool result; "see the server log" is
              // the one place you provably cannot look, and a blind retry costs
              // two more generations against a problem you never saw.
              return textResult(
                result.reason === "contrast"
                  ? `Theme not created: after ${result.attempts} attempts these pairings were still below WCAG AA, and no lightness ` +
                      `adjustment fixes them — ${result.detail}. Nothing was saved. Try again with genuinely different colours for the ` +
                      `variables named above (a much darker foreground in light mode, or a much lighter one in dark mode).`
                  : `Theme not created: after ${result.attempts} attempts the model did not return usable theme data — ${result.detail}. Nothing was saved.`,
              );
            }
            themeFileService.createTheme(result.theme);
            return textResult(
              JSON.stringify(
                {
                  message: `Theme "${result.theme.name}" created successfully.`,
                  ...(result.corrections.length > 0 ? { correctedForContrast: describeCorrections(result.corrections) } : {}),
                  theme: result.theme,
                },
                null,
                2,
              ),
            );
          } catch (err: any) {
            return textResult(`Error generating theme: ${err.message}`);
          }
        },
      ),

      /**
       * The write an agent actually reaches for, and — until the gate below —
       * the one nobody was checking. "Make the warning colour a bit more
       * orange" is a reasonable request that lands a 2.1:1 pairing on disk, and
       * it was also the natural recovery path from a `generate_theme` refusal:
       * hand-author the same colours here and they stored unexamined. Same gate
       * as every other write now, with no `allowBelowAA` — that opt-out is for a
       * human editing their own file, not for this. See theme-write.ts.
       */
      defineTool(
        "update_theme",
        "Update an existing custom UI theme. You only need to provide the CSS variables you want to change — any variables not included will keep " +
          "their existing values. You can also optionally rename the theme. The result is checked for WCAG AA contrast before it is stored: values a " +
          "small lightness change can rescue are corrected for you and reported back, and a theme that cannot be brought up to standard is refused.",
        {
          name: z.string().describe("Current name of the theme to update"),
          new_name: z.string().optional().describe("New name for the theme (omit to keep current name)"),
          dark: z.record(z.string(), z.string()).optional().describe("Dark mode CSS variables to update — only include variables you want to change"),
          light: z.record(z.string(), z.string()).optional().describe("Light mode CSS variables to update — only include variables you want to change"),
        },
        async (args) => {
          try {
            const existing = themeFileService.getTheme(args.name);
            if (!existing) {
              return textResult(`Theme "${args.name}" not found. Use get_theme to see available themes.`);
            }
            const prepared = await prepareThemeWrite({ dark: args.dark, light: args.light, existing });
            if (prepared.unsatisfiable.length > 0) {
              return textResult(
                `Theme "${args.name}" NOT updated — nothing was written. These pairings would be below WCAG AA and no lightness ` +
                  `adjustment fixes them: ${describeFailures(prepared.unsatisfiable)}. Pick genuinely different colours for the variables ` +
                  `named above and call update_theme again.`,
              );
            }
            const updated: CustomTheme = {
              name: args.new_name?.trim() || existing.name,
              dark: prepared.dark,
              light: prepared.light,
              createdAt: existing.createdAt,
              updatedAt: new Date().toISOString(),
            };
            themeFileService.updateTheme(args.name, updated);
            return textResult(
              JSON.stringify(
                {
                  message: `Theme "${updated.name}" updated successfully.`,
                  ...(prepared.corrections.length > 0 ? { correctedForContrast: describeCorrections(prepared.corrections) } : {}),
                  ...(prepared.dropped.length > 0
                    ? { droppedNotThemeVariables: prepared.dropped, droppedWhy: "these are derived from other variables and cannot be set directly" }
                    : {}),
                  theme: updated,
                },
                null,
                2,
              ),
            );
          } catch (err: any) {
            return textResult(`Error updating theme: ${err.message}`);
          }
        },
      ),

      defineTool(
        "delete_theme",
        "Delete a custom UI theme by name.",
        {
          name: z.string().describe("The name of the theme to delete"),
        },
        async (args) => {
          try {
            const existing = themeFileService.getTheme(args.name);
            if (!existing) {
              return textResult(`Theme "${args.name}" not found.`);
            }
            themeFileService.deleteTheme(args.name);
            return textResult(`Theme "${args.name}" deleted successfully.`);
          } catch (err: any) {
            return textResult(`Error deleting theme: ${err.message}`);
          }
        },
      ),

      // ── Jobs: deterministic multi-step workflows ──────────────────
      // Definitions are reusable templates; spawning one creates a run — a
      // persisted state machine driven by the backend job runner, with agent
      // sessions doing the work inside steps. Shared with the chat-session
      // callboard-tools server — see job-management-tools.ts.

      ...buildJobManagementTools({
        getCreatedBy: () => ({ kind: "agent", ref: agentAlias }),
        getPrincipal: () => ({ agentAlias }),
        via: "agent",
        ...(getChatId && { getChatId }),
        // Recorded on a spawned run, so its steps stay on this chat's profile (api-profile-choice.ts).
        admitRead: makeReadAdmitter(
          () => (opts?.provider !== undefined ? { provider: opts.provider, apiProfileId: opts.apiProfileId } : undefined),
          () => getChatId?.(),
          opts?.contentOrigin,
        ),
        ...(opts?.provider && {
          getApiProfile: () => ({
            provider: opts.provider!,
            apiProfileId: opts.apiProfileId ?? DEFAULT_API_PROFILE_ID,
            ...(currentOrigin() && { contentOrigin: currentOrigin() }),
          }),
        }),
        ...(opts?.getPermissions && { getPermissions: opts.getPermissions }),
      }),
    ],
  };
  return { ...spec, tools: guardUnattendedTools(spec.tools, AGENT_UNATTENDED_TOOLS, opts?.getPermissions) };
}
