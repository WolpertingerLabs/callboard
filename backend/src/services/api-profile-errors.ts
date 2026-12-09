/**
 * Errors about a named API profile that exists but cannot be used as
 * configured. A leaf module, so the settings store (`agent-settings.ts`, which
 * builds the session env) can throw them without importing
 * `effective-settings.ts`.
 */
import type { HarnessApiProfileProvider } from "shared/types/index.js";

const LABELS: Record<HarnessApiProfileProvider, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "pi" };

/**
 * A chat's named profile is missing something its mode needs (a key, an
 * endpoint, a linked OpenRouter credential). Thrown instead of filling the gap
 * from the daemon's environment or the Default profile, which could send the
 * chat's content somewhere the profile never named. Nothing has been sent when
 * it is.
 */
export class ApiProfileConfigError extends Error {
  readonly code = "api_profile_misconfigured";
  constructor(
    readonly provider: HarnessApiProfileProvider,
    readonly profileName: string,
    problem: string,
  ) {
    super(
      `The ${LABELS[provider]} API profile "${profileName}" ${problem}, so nothing was sent. ` +
        `Fix it in Settings → API → ${LABELS[provider]}, or pick another profile for this chat.`,
    );
    this.name = "ApiProfileConfigError";
  }
}

/**
 * Content would leave a chat on a named API profile for a destination whose
 * profile nobody chose: another engine, a fork, a job step, an agent. Thrown
 * until the caller names the destination's profile explicitly.
 */
export class ApiProfileHandoffError extends Error {
  readonly code = "api_profile_handoff_refused";
  constructor(message: string) {
    super(message);
    this.name = "ApiProfileHandoffError";
  }
}

/**
 * An agent asked to move a contained profile's content to a profile that
 * profile doesn't allow (`contentPolicy: "contained"`, not in its
 * `allowedHandoffProfiles`). Only the user can move it, through the UI.
 */
export class ApiProfileContainedError extends Error {
  readonly code = "api_profile_contained";
  constructor(sourceName: string, destination: string) {
    super(
      `This chat runs on the API profile "${sourceName}", which keeps its content on that profile: ${destination} must run on "${sourceName}" ` +
        "(or a profile it allows in Settings → API), so nothing was sent. Omit apiProfile to use this chat's profile, or ask the user to move the work.",
    );
    this.name = "ApiProfileContainedError";
  }
}
