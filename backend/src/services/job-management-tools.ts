import { assertJobReasoningEfforts } from "./job-reasoning-validation.js";
/**
 * Job management tools — shared tool definitions for jobs (deterministic
 * multi-step agent workflows): definition CRUD, spawning, and run control.
 *
 * Built once, injected on two servers:
 * - "callboard-tools" (regular chat sessions) via buildCallboardToolsSpec
 * - "callboard" (agent sessions, alongside deploy_agent/create_cron_job)
 *   via buildAgentToolsSpec
 *
 * Agent sessions get them only on the "callboard" server (claude.ts skips
 * them on callboard-tools there) so each session sees exactly one copy.
 */
import { jobDefinitionContainmentRefusal, readPolicyScope, type ContentSource } from "./api-profile-choice.js";
import { z } from "zod";
import { defineTool } from "../agents/ports/tools.js";
import type { AnyToolDefinition } from "../agents/ports/tools.js";
import { listJobs, getJob, createJob, updateJob, deleteJob, listRuns, getRun, JobValidationError } from "./job-store.js";
import { spawnJobRun, respondToApproval, cancelRun, pauseRun, resumeRun, retryRunStep, assertRunWithinPrincipal } from "./job-runner.js";
import { chatFileService } from "./chat-file-service.js";
import type { JobDefinition, JobPrincipal, JobRun, JobRunListItem, JobRunStatus } from "shared";
import type { DefaultPermissions } from "shared/types/index.js";
import { guardUnattendedTools } from "./permission-ceiling.js";

/** Who is calling these tools — recorded on created definitions and approvals. */
export interface JobToolsContext {
  /** Attribution stamped on definitions created via create_job. */
  getCreatedBy: () => NonNullable<JobDefinition["createdBy"]>;
  /**
   * The restricted identity jobs written from this session run under
   * (job-store `principalViolations`): the agent, or the drawlatch caller a
   * non-agent chat is pinned to. Undefined for an operator chat.
   */
  getPrincipal?: () => JobPrincipal | undefined;
  /** Recorded in run history when relaying approval decisions. */
  via: "chat" | "agent";
  /** Calling chat's id — lets spawn_job put the run on the chat's lineage root's card. */
  getChatId?: () => string;
  /** The calling chat's engine and API profile — recorded on a spawned run for its same-engine steps. */
  getApiProfile?: () => JobRun["spawnApiProfile"] | undefined;
  /**
   * Whether the calling chat may read content bound to a profile (the read
   * side of contentPolicy, see api-profile-choice.ts makeReadAdmitter). A run
   * spawned from a chat bound to a contained profile has its inputs, outputs,
   * title, approval message and step details withheld from callers it refuses.
   * Absent ⇒ every run reads in full.
   */
  admitRead?: (target: ContentSource) => string | undefined;
  /**
   * Live read of the calling session's effective permissions. Job steps run
   * allow-all, so the tools in {@link JOB_UNATTENDED_TOOLS} are refused unless
   * the caller already is (permission-ceiling.ts). Absent fails closed.
   */
  getPermissions?: () => DefaultPermissions | null;
}

/**
 * Who may drive a run with resume, retry and approve/reject. The owner is the
 * identity frozen on the run at spawn; an agent and a chat pinned to that
 * agent's caller are different owners.
 */
const RUN_OWNER_NOTE =
  "From a session running as an agent, or a chat started from an agent's context, this only works on runs that session's identity started or wrote: " +
  "an agent and the chats it started are different owners, so neither can drive the other's runs. Anything else must be done by the user in Callboard.";

/**
 * The job tools that create, change or (re)start allow-all step sessions.
 * `respond_job_approval` never starts any: it can only reject where that fails the run.
 */
export const JOB_UNATTENDED_TOOLS = ["create_job", "update_job", "spawn_job", "retry_job_step", "resume_job_run"] as const;

/**
 * The lineage root of the calling chat, if it has a stored record — the card
 * a spawned run lands on. Membership is derived (never chosen): the run
 * becomes a member of the root's card because it was spawned from that tree.
 *
 * walkToRootId is imported lazily: chat-lineage statically imports claude.ts
 * (for pending-request lookups), and importing it here would close a cycle
 * agent-tools → job-management-tools → chat-lineage → claude that evaluates
 * claude.ts before agent-tools' own module state exists. The handler runs
 * per spawn, where one dynamic import is free.
 */
async function resolveSpawnRootChatId(ctx: JobToolsContext): Promise<{ rootChatId?: string }> {
  if (!ctx.getChatId) return {};
  const chatId = ctx.getChatId();
  if (!chatFileService.getChat(chatId)) return {};
  const { walkToRootId } = await import("./chat-lineage.js");
  return { rootChatId: walkToRootId(chatId) };
}

/**
 * Why an agent may not write or spawn `def`, or null when it may: a run with
 * no root card would land (by `defaults.spaceId` or a step's folder rules) in
 * a space that leaves out an app plugin, and so its hooks, that the calling
 * chat's own space has, or `defaults.spaceId` names no live space
 * (job-space-scope.ts). `existing`: the job as stored, whose landing spaces
 * stand. The operator sets such a job in Settings → Jobs. Imported lazily,
 * like {@link resolveSpawnRootChatId}.
 */
async function jobSpaceToolRefusal(ctx: JobToolsContext, def: unknown, existing?: unknown): Promise<string | null> {
  const { jobSpaceRefusal } = await import("./job-space-scope.js");
  const chatId = ctx.getChatId?.();
  // space-service reaches claude.ts (which registers the runner's deps at load): only loaded when there is a chat to look up.
  const baseline = chatId ? (await import("./space-service.js")).spaceOfChat(chatId) : "default";
  const why = jobSpaceRefusal(def, baseline, existing);
  return why ? `Refused: ${why} Only the user can file a job's runs there, in Settings → Jobs.` : null;
}

// ─── Jobs: schema documentation embedded in tool descriptions ────────
// Kept compact but complete so a model can author a valid definition in one
// shot; the server validates and returns precise errors for self-correction.

const JOB_SCHEMA_DOC = `A job definition is JSON:
{
  "id": "slug" (optional — derived from name),
  "name": "Display Name",
  "description": "...",
  "inputs": [{ "key": "task", "label": "Task", "type": "string"|"text", "required": true, "default": "..." }],
  "defaults": { "folder": "/abs/path", "provider": "claude-code"|"codex", "model": "model-id" (applies only to steps on the default provider, or a cross-harness alias), "apiProfile": "API profile name or id, stored as the id" (applies only to steps on the default provider; a spawning chat on a named profile outranks it; see list_api_profiles), "agentAlias": "name", "spaceId": "space id — files the run's chats into that space when the run has no root card; a run on a card follows the card's space" },
  "limits": { "maxTotalSessions": 50, "maxDurationHours": 168 },
  "steps": [ ...ordered steps... ],
  "outputs": { "<key>": "{{steps.<stepId>.outputs.<key>}}" } (optional — run-level outputs, resolved when a run succeeds; each referenced step must run on every successful path. A value that is exactly one {{ref}} keeps the referenced value's native type. Harvested by "job" steps in parent jobs.)
}
Each step has { "id": "slug", "type": ..., "next": "<stepId>|end" (optional — defaults to the following step) } plus type-specific fields.
Prompt/message fields support {{inputs.<key>}}, {{steps.<stepId>.outputs.<key>}}, {{run.id}} templating.
Step types:
- "agent": spawn a session to do work. Fields: prompt (required), outputs (array of required output keys the session must report via its complete_job_step tool), folder, provider, model, effort, apiProfile (API profile name or id, stored as the id; omitted ⇒ a named spawning chat's profile on its provider, else defaults.apiProfile on the default provider, else the spawning chat's (Default) profile on its provider, else the provider's active one — but a run spawned from a chat on a named profile fails a step on another engine that names none, and from a chat on a contained profile any step on a profile it doesn't allow fails (api_profile_contained)), agentAlias, maxTurns, retry { attempts, backoffSeconds }, requireExplicitCompletion (boolean — re-prompt the session to keep working if it ends without calling complete_job_step, before retry/fail handling).
- "approval": pause until the user approves/rejects in Callboard (no agent or tool can approve). Fields: message (required), notify (default true — sends an off-platform notification), timeoutHours, onReject ("fail" default or stepId), onTimeout ("fail"; a job written through these tools may not route an approval timeout to a step).
- "poll": re-check until done. Fields: prompt (required — checker must report verdict "done"|"not_yet"), intervalMinutes (required), maxAttempts (required), outputs, onTimeout, plus session fields like agent.
- "wait_event": sleep until a drawlatch event matches. Fields: filter { source?, eventType?, conditions?: [{ field, operator: equals|contains|matches|exists|not_exists, value }] }, timeoutMinutes, onTimeout.
- "gate": deterministic branch. Fields: condition { all?: [...], any?: [...] } with conditions { ref: "steps.<id>.outputs.<key>", op: eq|neq|contains|exists|not_exists|gt|lt, value }, onFail (required: stepId or "fail"), onPass (default next), maxLoops (required when jumping backwards — bounds the loop).
- "notify": message the user via their contact channels. Fields: message (required), channel ("discord"|"telegram"|"email").
- "parallel": run agent branches concurrently. Fields: mode ("race" first successful branch wins and cancels losers, or "all" wait for all), branches (agent leaf steps with id,type:"agent",prompt,outputs/session fields; no next/retry/nested steps in v1), onFailure ("fail" default or step id). Aggregate outputs are nested by branch id; race also sets _winner and _winnerOutputs.
- "job": run another job as a child run and wait for it. Fields: jobId (required — the child job; must exist at save time, no self-reference or cycles), inputs ({ key: value } for the child's declared inputs; values support templating), outputs (array of keys harvested from the child's run-level outputs declaration — missing keys fail the step), timeoutHours (positive number; child run is cancelled on timeout), onTimeout ("fail" default or stepId), onFailure ("fail" default or stepId — child failed or was cancelled), maxLoops (required when onFailure/onTimeout jumps backwards or to this step — bounds the retry loop). The child definition is frozen when the step starts; nesting is bounded (depth 5). The child enforces its own limits; cancelling the parent cascades to the child.
Targets "end" (finish run successfully) and "fail" (fail the run) are valid anywhere a step id is accepted.`;

function error(message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }] };
}

function jobError(err: any) {
  if (err instanceof JobValidationError) {
    return error(`Invalid job definition — fix these and retry: ${JSON.stringify(err.errors)}`);
  }
  return error(err.message);
}

/** Truncate long output values so tool responses stay readable. */
function condenseOutputs(outputs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!outputs) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) {
    const str = typeof value === "string" ? value : JSON.stringify(value);
    out[key] = str.length > 600 ? `${str.slice(0, 600)}… (${str.length} chars total)` : value;
  }
  return out;
}

function condenseRun(run: JobRun) {
  return {
    runId: run.runId,
    jobId: run.jobId,
    jobName: run.jobName,
    status: run.status,
    currentStepId: run.currentStepId,
    ...(run.parentRunId && { parentRunId: run.parentRunId, parentStepId: run.parentStepId, depth: run.depth }),
    ...(run.activeStep && {
      activeStep: {
        stepId: run.activeStep.stepId,
        attempt: run.activeStep.attempt,
        chatId: run.activeStep.chatId,
        ...(run.activeStep.childRunId && { childRunId: run.activeStep.childRunId }),
        startedAt: run.activeStep.startedAt,
        ...(run.status === "waiting_approval" && run.activeStep.pendingResult?.summary && { approvalMessage: run.activeStep.pendingResult.summary }),
        ...(run.activeStep.parallel && {
          parallel: {
            mode: run.activeStep.parallel.mode,
            winnerBranchId: run.activeStep.parallel.winnerBranchId,
            branches: Object.fromEntries(
              Object.entries(run.activeStep.parallel.branches).map(([id, branch]) => [
                id,
                { status: branch.status, chatId: branch.chatId, startedAt: branch.startedAt, endedAt: branch.endedAt, detail: branch.detail },
              ]),
            ),
          },
        }),
      },
    }),
    ...(run.nextWakeAt && { nextWakeAt: run.nextWakeAt }),
    inputs: run.inputs,
    steps: run.definition.steps.map((s) => ({ id: s.id, type: s.type })),
    history: run.history.map((h) => ({
      stepId: h.stepId,
      attempt: h.attempt,
      result: h.result,
      endedAt: h.endedAt,
      ...(h.branchId && { branchId: h.branchId }),
      ...(h.chatId && { chatId: h.chatId }),
      ...(h.childRunId && { childRunId: h.childRunId }),
      ...(h.detail && { detail: h.detail }),
      ...(condenseOutputs(h.outputs) && { outputs: condenseOutputs(h.outputs) }),
    })),
    sessionsSpawned: run.sessionsSpawned,
    ...(run.outputs && { outputs: condenseOutputs(run.outputs) }),
    ...(run.error && { error: run.error }),
    createdAt: run.createdAt,
    ...(run.endedAt && { endedAt: run.endedAt }),
  };
}

/**
 * Whether `run`'s content is withheld from this caller: the run was spawned
 * from a chat bound to a contained profile (`spawnApiProfile`, with its
 * `contentOrigin`) the caller isn't on or allowed by. Its inputs are that
 * chat's content and its steps ran on that profile.
 */
function runWithheld(run: JobRun | null, ctx: JobToolsContext): boolean {
  if (!run?.spawnApiProfile || !ctx.admitRead) return false;
  const { provider, apiProfileId, contentOrigin } = run.spawnApiProfile;
  return !!ctx.admitRead({ provider, apiProfileId, contentOrigin });
}

/**
 * The step chats of `run` whose content this caller may not read: a step that
 * ran on a contained profile (or carries a contained origin) is governed by
 * its own chat's lineage, whoever spawned the run (the UI, a Default chat, a
 * job default naming the profile). Read from one snapshot (`lineageOf`).
 */
function withheldStepChats(run: JobRun, ctx: JobToolsContext, lineageOf: ((chatId: string) => ContentSource) | undefined): Set<string> {
  const out = new Set<string>();
  if (!lineageOf || !ctx.admitRead) return out;
  const chatIds = [
    ...run.history.map((h) => h.chatId),
    run.activeStep?.chatId,
    ...Object.values(run.activeStep?.parallel?.branches ?? {}).map((b) => b.chatId),
  ];
  for (const chatId of chatIds) if (chatId && !out.has(chatId) && ctx.admitRead(lineageOf(chatId))) out.add(chatId);
  return out;
}

const WITHHELD_SPAWNED =
  "This run was spawned from a chat whose content is kept on an API profile this chat isn't on: its inputs, outputs and messages are withheld.";
const WITHHELD_STEPS =
  "Some of this run's steps ran on an API profile this chat isn't on: their outputs and details, the run's outputs and its title are withheld.";

/**
 * A condensed run with its content withheld; structure and states stay.
 * `all`: everything (the spawning chat's content governs the run). Otherwise
 * the outputs, details and approval message of the steps in `steps`, and the
 * run-level outputs (which may carry theirs).
 */
function withholdRunContent(run: ReturnType<typeof condenseRun>, withheld: { all: boolean; steps: Set<string> }) {
  const hide = (chatId: string | undefined) => withheld.all || (chatId !== undefined && withheld.steps.has(chatId));
  const { inputs, outputs: _outputs, ...rest } = run as ReturnType<typeof condenseRun> & { outputs?: unknown };
  void _outputs;
  const activeStep = rest.activeStep && {
    ...rest.activeStep,
    ...(hide(rest.activeStep.chatId) && { approvalMessage: undefined }),
    ...(rest.activeStep.parallel && {
      parallel: {
        ...rest.activeStep.parallel,
        branches: Object.fromEntries(
          Object.entries(rest.activeStep.parallel.branches).map(([id, b]) => [id, hide(b.chatId) ? { ...b, detail: undefined } : b]),
        ),
      },
    }),
  };
  return {
    ...rest,
    ...(!withheld.all && { inputs }),
    ...(activeStep && { activeStep }),
    history: rest.history.map((h) => {
      if (!hide((h as { chatId?: string }).chatId)) return h;
      const { outputs: _o, detail: _d, ...kept } = h as typeof h & { outputs?: unknown; detail?: unknown };
      void _o;
      void _d;
      return kept;
    }),
    contentWithheld: withheld.all ? WITHHELD_SPAWNED : WITHHELD_STEPS,
  };
}

/** A run listing row with its agent-written title withheld. */
function withholdListItem(item: JobRunListItem): JobRunListItem & { contentWithheld: true } {
  const { title: _title, ...rest } = item;
  void _title;
  return { ...rest, contentWithheld: true };
}

/** Build the job management tool set with the caller's attribution baked in. */
export function buildJobManagementTools(ctx: JobToolsContext): AnyToolDefinition[] {
  return guardUnattendedTools(buildUnguardedJobTools(ctx), JOB_UNATTENDED_TOOLS, ctx.getPermissions);
}

function buildUnguardedJobTools(ctx: JobToolsContext): AnyToolDefinition[] {
  /**
   * Resume, retry and approve/reject start step sessions as the run's frozen
   * identity, so a restricted caller may only drive its own runs. A missing
   * run is left to the runner's own not-found error. Cancel and pause only
   * stop work and stay unrestricted.
   */
  const assertCallerOwnsRun = (runId: string) => {
    const run = getRun(runId);
    if (run) assertRunWithinPrincipal(run, ctx.getPrincipal?.());
  };
  return [
    defineTool(
      "list_jobs",
      "List all job definitions (deterministic multi-step agent workflows). Returns id, name, description, step count, and version for each. Use get_job for full details, spawn_job to start a run.",
      {},
      async () => {
        try {
          const jobs = listJobs().map((j) => ({
            id: j.id,
            name: j.name,
            ...(j.description && { description: j.description }),
            version: j.version,
            stepCount: j.steps.length,
            inputs: (j.inputs ?? []).map((i) => ({ key: i.key, required: !!i.required, ...(i.default !== undefined && { default: i.default }) })),
          }));
          return { content: [{ type: "text" as const, text: JSON.stringify({ jobs }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "get_job",
      "Read a job definition in full (all steps, inputs, defaults). Returns the exact JSON shape accepted by create_job/update_job.",
      {
        jobId: z.string().describe("The job id (slug, as returned by list_jobs)"),
      },
      async (args) => {
        const job = getJob(args.jobId);
        if (!job) return error(`Job "${args.jobId}" not found — use list_jobs to see available jobs`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ job }) }] };
      },
    ),

    defineTool(
      "describe_job_schema",
      "Return the full job definition schema (every step type and its fields) as authoritative reference for create_job/update_job. Call this first when authoring or editing a job — the schema embedded in those tool descriptions can be truncated by the transport, but this returns it complete.",
      {},
      async () => {
        return { content: [{ type: "text" as const, text: JOB_SCHEMA_DOC }] };
      },
    ),

    defineTool(
      "create_job",
      `Create a job: a reusable, deterministic multi-step workflow. The user describes a workflow; you author the definition. Control flow (sequencing, approval waits, polling, event waits, gates/loops) is executed deterministically by the backend job runner — agent sessions are spawned per step to do the actual work. The definition is validated; on errors, fix and retry. (If the schema below looks cut off, call describe_job_schema for the complete spec.) ${JOB_SCHEMA_DOC}`,
      {
        definition_json: z.string().describe("The full job definition as a JSON string (see schema in the tool description)"),
      },
      async (args) => {
        try {
          const input = JSON.parse(args.definition_json);
          await assertJobReasoningEfforts(input);
          const refusal = await jobSpaceToolRefusal(ctx, input);
          if (refusal) return error(refusal);
          // From a chat on a contained API profile, no step may name a profile it doesn't allow.
          const contained = jobDefinitionContainmentRefusal(ctx.getApiProfile?.(), input);
          if (contained) return error(`${contained.message} (${contained.code})`);
          const job = createJob(
            {
              ...input,
              createdBy: ctx.getCreatedBy(),
            },
            { principal: ctx.getPrincipal?.(), gateRoutesByOperator: false, forbidApprovalTimeoutRoutes: true },
          );
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  created: true,
                  jobId: job.id,
                  version: job.version,
                  stepCount: job.steps.length,
                  note: `Spawn it with spawn_job (jobId "${job.id}"). The user can also manage it in Settings → Jobs.`,
                }),
              },
            ],
          };
        } catch (err: any) {
          if (err instanceof SyntaxError) return error(`definition_json is not valid JSON: ${err.message}`);
          return jobError(err);
        }
      },
    ),

    defineTool(
      "update_job",
      `Replace a job definition (full replacement, version bumped). In-flight runs keep the frozen definition they were spawned with. (If the schema below looks cut off, call describe_job_schema for the complete spec.) ${JOB_SCHEMA_DOC}`,
      {
        jobId: z.string().describe("The job id to update"),
        definition_json: z.string().describe("The full replacement definition as a JSON string"),
      },
      async (args) => {
        try {
          const input = JSON.parse(args.definition_json);
          await assertJobReasoningEfforts(input);
          // Where the job already landed is the operator's (or was checked when written); anything new is checked.
          const refusal = await jobSpaceToolRefusal(ctx, input, getJob(args.jobId) ?? undefined);
          if (refusal) return error(refusal);
          // From a chat on a contained API profile, no step may name a profile it doesn't allow.
          const contained = jobDefinitionContainmentRefusal(ctx.getApiProfile?.(), input);
          if (contained) return error(`${contained.message} (${contained.code})`);
          // The writer's principal replaces the job's: an agent rewriting an
          // operator job does not inherit the operator's authority.
          // Nor its gate routes: only the user's own save lets a gate time out onward.
          const job = updateJob(args.jobId, input, {
            principal: ctx.getPrincipal?.() ?? null,
            gateRoutesByOperator: false,
            forbidApprovalTimeoutRoutes: true,
          });
          return { content: [{ type: "text" as const, text: JSON.stringify({ updated: true, jobId: job.id, version: job.version }) }] };
        } catch (err: any) {
          if (err instanceof SyntaxError) return error(`definition_json is not valid JSON: ${err.message}`);
          return jobError(err);
        }
      },
    ),

    defineTool(
      "delete_job",
      "Delete a job definition. Does not affect runs already spawned (they keep their frozen copy). Confirm with the user before deleting a job you did not just create.",
      {
        jobId: z.string().describe("The job id to delete"),
      },
      async (args) => {
        if (!deleteJob(args.jobId)) return error(`Job "${args.jobId}" not found`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ deleted: true, jobId: args.jobId }) }] };
      },
    ),

    defineTool(
      "spawn_job",
      "Spawn a run of a job: freezes the current definition and starts executing the first step. Returns the runId. The run proceeds autonomously — use get_job_run to check progress; approval steps notify the user and wait. Runs spawned from a chat are members of that chat's lineage root's card.",
      {
        jobId: z.string().describe("The job id to spawn"),
        inputs: z
          .record(z.string(), z.string())
          .optional()
          .describe("Values for the job's declared inputs (required ones must be present unless they have defaults)"),
      },
      async (args) => {
        try {
          const root = await resolveSpawnRootChatId(ctx);
          // With no root card the run is filed into the job's space: from this chat, only if that drops no plugin.
          if (!root.rootChatId) {
            const job = getJob(args.jobId);
            const refusal = job ? await jobSpaceToolRefusal(ctx, job) : null;
            if (refusal) return error(refusal);
          }
          const spawnApiProfile = ctx.getApiProfile?.();
          const run = spawnJobRun(args.jobId, args.inputs ?? {}, undefined, {
            ...root,
            spawner: ctx.getPrincipal?.(),
            ...(spawnApiProfile && { spawnApiProfile }),
          });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ runId: run.runId, status: run.status, currentStepId: run.currentStepId }),
              },
            ],
          };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "list_job_runs",
      "List job runs (newest first) with status and progress. Filter by jobId and/or status." +
        " A run spawned from, or with steps on, a contained API profile this chat isn't on (or allowed by) has its title withheld (contentWithheld)." +
        " Reading or listing a chat whose content is kept on a contained API profile (when this chat is allowed to) binds THIS chat to that profile's policy too (its contentOrigin): later hand-offs from here must satisfy it, and a chat bound elsewhere can't be read from here.",
      {
        jobId: z.string().optional().describe("Only runs of this job"),
        status: z
          .enum(["running", "waiting_approval", "waiting_event", "waiting_child", "sleeping", "paused", "succeeded", "failed", "cancelled"])
          .optional()
          .describe("Only runs in this status"),
        limit: z.number().optional().describe("Max results (default 20)"),
      },
      async (args) => {
        try {
          const listed = listRuns({ jobId: args.jobId, status: args.status as JobRunStatus | undefined, limit: args.limit ?? 20 });
          // Nothing can be governed (no named profiles, no lineage): no per-run reads.
          const lineageOf = readPolicyScope();
          const runs =
            lineageOf && ctx.admitRead
              ? listed.map((item) => {
                  const run = getRun(item.runId);
                  return run && (runWithheld(run, ctx) || withheldStepChats(run, ctx, lineageOf).size > 0) ? withholdListItem(item) : item;
                })
              : listed;
          return { content: [{ type: "text" as const, text: JSON.stringify({ runs }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "get_job_run",
      "Get a job run's full state: status, current step, per-step history with outputs, and the chatIds of step sessions (readable via read_session_messages). When status is waiting_approval, the pending approval message is included.",
      {
        runId: z.string().describe("The run id (as returned by spawn_job / list_job_runs)"),
      },
      async (args) => {
        const run = getRun(args.runId);
        if (!run) return error(`Job run "${args.runId}" not found`);
        const condensed = condenseRun(run);
        const all = runWithheld(run, ctx);
        const steps = all ? new Set<string>() : withheldStepChats(run, ctx, readPolicyScope());
        const shown = all || steps.size > 0 ? withholdRunContent(condensed, { all, steps }) : condensed;
        return { content: [{ type: "text" as const, text: JSON.stringify({ run: shown }) }] };
      },
    ),

    defineTool(
      "respond_job_approval",
      "Reject a job run that is waiting at an approval step, relaying an explicit decision from the user — never decide on their behalf. " +
        'Only the user can APPROVE a run, in Callboard (the run\'s Job panel): decision "approve" is always refused here. To ask for their review, use summon_user or notify_user. ' +
        "Rejecting works only where it fails the run; when the step's onReject routes to another step, only the user can reject it either. " +
        `${RUN_OWNER_NOTE}`,
      {
        runId: z.string().describe("The run id waiting for approval"),
        decision: z.enum(["approve", "reject"]).describe('The user\'s decision. Only "reject" is accepted from a tool.'),
        comment: z.string().optional().describe("Optional comment from the user, recorded in the run history"),
      },
      async (args) => {
        // No session, agent or step can approve: the runner refuses an
        // approve from anything but the operator's browser, and a reject
        // that would route onward rather than fail the run.
        try {
          assertCallerOwnsRun(args.runId);
          const run = respondToApproval(args.runId, args.decision, args.comment, ctx.via, "agent");
          return { content: [{ type: "text" as const, text: JSON.stringify({ runId: run.runId, status: run.status, currentStepId: run.currentStepId }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "cancel_job_run",
      "Cancel a job run: aborts any in-flight step session and marks the run cancelled. Irreversible.",
      {
        runId: z.string().describe("The run id to cancel"),
      },
      async (args) => {
        try {
          const run = cancelRun(args.runId);
          return { content: [{ type: "text" as const, text: JSON.stringify({ runId: run.runId, status: run.status }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "pause_job_run",
      "Pause a waiting/sleeping job run (timers and event listeners are suspended). Resume with resume_job_run. Runs with an actively executing step session cannot be paused — cancel instead, or wait.",
      {
        runId: z.string().describe("The run id to pause"),
      },
      async (args) => {
        try {
          const run = pauseRun(args.runId);
          return { content: [{ type: "text" as const, text: JSON.stringify({ runId: run.runId, status: run.status }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "resume_job_run",
      `Resume a paused job run from where it left off. ${RUN_OWNER_NOTE}`,
      {
        runId: z.string().describe("The run id to resume"),
      },
      async (args) => {
        try {
          assertCallerOwnsRun(args.runId);
          const run = resumeRun(args.runId);
          return { content: [{ type: "text" as const, text: JSON.stringify({ runId: run.runId, status: run.status }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),

    defineTool(
      "retry_job_step",
      `Retry the current step of a FAILED job run with a fresh attempt (e.g. after fixing the underlying problem). ${RUN_OWNER_NOTE}`,
      {
        runId: z.string().describe("The failed run id to retry"),
      },
      async (args) => {
        try {
          assertCallerOwnsRun(args.runId);
          const run = retryRunStep(args.runId);
          return { content: [{ type: "text" as const, text: JSON.stringify({ runId: run.runId, status: run.status, currentStepId: run.currentStepId }) }] };
        } catch (err: any) {
          return jobError(err);
        }
      },
    ),
  ];
}
