import { resolveJobSessionFolder } from "./job-session-folder.js";
import { resolveJobSessionModel } from "./job-session-model.js";
import { resolveSessionModel } from "./agent-settings.js";
import { type EffectiveSettings } from "./effective-settings.js";
import { effortCheckSettings, resolveJobSessionApiProfile } from "./api-profile-choice.js";
import { isCodexRoutedThroughOpenRouter } from "../agents/adapters/codex/codexAuth.js";
import { OPENROUTER_REASONING_EFFORTS } from "shared/types/reasoning.js";
import { assertReasoningEffort } from "./reasoning-capabilities.js";
import { JobValidationError } from "./job-store.js";

/** Validate execution's merged session settings without mutating a definition.
 * Structural validation remains in job-store; malformed non-session nodes are
 * left to it. Parallel leaves use the same defaults as ordinary session steps.
 */
export async function assertJobReasoningEfforts(raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object") return;
  const definition = raw as Record<string, unknown>;
  const defaults = definition.defaults && typeof definition.defaults === "object" ? (definition.defaults as Record<string, unknown>) : {};
  const visit = async (rawStep: unknown): Promise<void> => {
    if (!rawStep || typeof rawStep !== "object") return;
    const step = rawStep as Record<string, unknown>;
    if (step.type === "parallel" && Array.isArray(step.branches)) {
      for (const branch of step.branches) await visit(branch);
    }
    if (step.type !== "agent" && step.type !== "poll") return;
    try {
      const provider = (step.provider ?? defaults.provider ?? "claude-code") as string;
      // Each step will start a chat on its own harness and API profile (the
      // step's, else the job default on the default provider; a spawning
      // chat's profile is not known until the run starts). A profile that
      // does not exist skips the check: the step refuses it when it starts.
      const apiProfile = resolveJobSessionApiProfile(
        { provider: step.provider as string | undefined, apiProfile: typeof step.apiProfile === "string" ? step.apiProfile : undefined },
        { provider: defaults.provider as string | undefined, apiProfile: typeof defaults.apiProfile === "string" ? defaults.apiProfile : undefined },
        undefined,
        provider,
      );
      const settings = effortCheckSettings(provider, apiProfile);
      if (!settings) return;
      const input = {
        provider,
        model: resolveJobSessionModel(step as { provider?: string; model?: string }, defaults as { provider?: string; model?: string }, settings),
        effort: step.effort,
        settings,
      };
      const folder = resolveJobSessionFolder(step, defaults);
      if (folder.includes("{{")) {
        await assertPendingContextEffort(input);
      } else {
        await assertReasoningEffort({ ...input, cwd: folder });
      }
    } catch (error) {
      throw new JobValidationError([`Step "${String(step.id)}": ${(error as Error).message}`]);
    }
  };
  if (Array.isArray(definition.steps)) {
    for (const step of definition.steps) await visit(step);
  }
}

/** A template has no execution cwd until a run is interpolated. Never discover
 * Codex project configuration in the daemon cwd as a substitute. Validate only
 * context-independent constraints here; sendMessage revalidates the actual run.
 */
async function assertPendingContextEffort(input: { provider: string; model?: string; effort?: unknown; settings: EffectiveSettings }): Promise<void> {
  if (input.effort === undefined || input.effort === "") return;
  if (typeof input.effort !== "string" || ![...OPENROUTER_REASONING_EFFORTS, "ultra", "persistent"].includes(input.effort)) {
    throw new Error(`Unknown reasoning effort "${String(input.effort)}". Choose a supported effort or clear it.`);
  }
  if (input.provider !== "codex") {
    // pi resolution is independent of project cwd; non-reasoning
    // harnesses are rejected by the same resolver as every other API.
    await assertReasoningEffort(input);
    return;
  }
  const { settings } = input;
  if (isCodexRoutedThroughOpenRouter(settings)) {
    // Explicit Callboard OR injection pins the endpoint ahead of project config.
    if (!(OPENROUTER_REASONING_EFFORTS as readonly string[]).includes(input.effort)) {
      throw new Error(`Reasoning effort "${input.effort}" is not supported by OpenRouter.`);
    }
    if (resolveSessionModel(input.model, settings.codexOpenRouterModel, "codex", settings)) {
      await assertReasoningEffort(input);
    }
  }
}
