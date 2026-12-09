/**
 * The flag-level settings a Claude Code chat on a named API profile spawns
 * with: the profile's credentials, endpoint and models as `env`, and every
 * credential helper switched off. See {@link apiProfileContributor}.
 */
import type { SpawnSettingsContributor } from "./claude-spawn-options.js";
import type { EffectiveSettings } from "./effective-settings.js";
import { namedProfileClaudeFlagEnv } from "./agent-settings.js";
import { REPO_HELPER_KEYS } from "./repo-config-trust.js";

/**
 * For a chat on a named Claude Code profile: flag-level (`--settings`) `env`
 * carrying every credential, endpoint and model variable of the profile
 * (blank ones as ""), and every credential helper ({@link REPO_HELPER_KEYS}:
 * `apiKeyHelper`, `awsCredentialExport`, `proxyAuthHelper`, …) set to "".
 *
 * Why flag level: Claude Code applies the `env` and helpers of the user's
 * `settings.json` and of a trusted repo's `.claude/settings.json` over its own
 * process env, so a regular gateway configured there would take the chat's
 * requests, and a user-level `apiKeyHelper` would add its key to them. The
 * flag tier outranks both. Authoritative, and listed after the repo-config
 * lockdown, so it also wins over the lockdown's pins (which keep the user's
 * own helpers). Any other chat gets nothing from it.
 */
export function apiProfileContributor(settings: () => EffectiveSettings): SpawnSettingsContributor {
  return {
    name: "api-profile",
    contribute(ctx) {
      if (ctx.providerKind !== "claude-code") return undefined;
      const env = namedProfileClaudeFlagEnv(settings());
      if (!env) return undefined;
      const helpers = Object.fromEntries(REPO_HELPER_KEYS.map((key) => [key, ""]));
      return { authoritative: true, settings: { env, ...helpers } };
    },
  };
}
