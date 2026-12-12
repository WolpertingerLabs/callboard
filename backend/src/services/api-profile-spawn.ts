/**
 * The flag-level settings a Claude Code chat on a named API profile spawns
 * with: the profile's credentials, endpoint and models as `env`, and every
 * credential helper switched off. See {@link apiProfileContributor}.
 */
import type { SpawnSettingsContributor } from "./claude-spawn-options.js";
import type { EffectiveSettings } from "./effective-settings.js";
import { defaultClaudeExtraBodyFlagEnv, namedProfileClaudeFlagEnv } from "./agent-settings.js";
import { REPO_HELPER_KEYS, settingsFileEnvNames } from "./repo-config-trust.js";

/**
 * For a chat on a named Claude Code profile: flag-level (`--settings`) `env`
 * carrying every credential, endpoint and model variable of the profile, ""
 * for every other route variable present in the process env or a settings
 * file, the telemetry pins and the daemon's own proxy settings (see
 * `namedProfileClaudeFlagEnv`), and every credential helper
 * ({@link REPO_HELPER_KEYS}: `apiKeyHelper`, `awsCredentialExport`,
 * `proxyAuthHelper`, …) set to "".
 *
 * Why flag level: Claude Code applies the `env` and helpers of the user's
 * `settings.json` and of a trusted repo's `.claude/settings.json` over its own
 * process env, so a regular gateway configured there would take the chat's
 * requests, and a user-level `apiKeyHelper` would add its key to them. The
 * flag tier outranks both. Authoritative, and listed after the repo-config
 * lockdown, so it also wins over the lockdown's pins (which keep the user's
 * own helpers).
 *
 * Residual, by design: managed settings (`/etc/claude-code/managed-settings.json`,
 * MDM) outrank the flag tier. A managed `customHeadersHelper` ("honored from
 * managed settings and user settings only", per the SDK's `Settings` docs; ""
 * here turns off only the user's) still runs, and its headers reach a profile's
 * endpoint, as does a managed `env`. That is the machine admin's policy, which a
 * profile doesn't override.
 *
 * One thing reaches a Default chat too: when it is routed through OpenRouter
 * with request parameters set, `CLAUDE_CODE_EXTRA_BODY` at flag level (see
 * `defaultClaudeExtraBodyFlagEnv`), for the same reason — a settings file's
 * `env` would otherwise replace the parameters the user set here. Any other
 * chat gets nothing from it.
 *
 * `claudeModel` is the chat's main model at spawn time, which picks the
 * request parameters' model entry.
 */
export function apiProfileContributor(settings: () => EffectiveSettings, claudeModel: () => string | undefined = () => undefined): SpawnSettingsContributor {
  return {
    name: "api-profile",
    contribute(ctx) {
      if (ctx.providerKind !== "claude-code") return undefined;
      // Every name the CLI could see: its process env and the settings files'
      // env blocks, so a route variable set in any of them is blanked here.
      const processEnv = ctx.env();
      const model = claudeModel();
      const env = namedProfileClaudeFlagEnv(settings(), [...Object.keys(processEnv), ...settingsFileEnvNames(ctx.cwd, processEnv)], processEnv, model);
      if (!env) {
        const extraBody = defaultClaudeExtraBodyFlagEnv(settings(), model);
        return extraBody && { authoritative: true, settings: { env: extraBody } };
      }
      // Every helper, otelHeadersHelper and customHeadersHelper included,
      // deliberately: none of a profile's chats runs a command from the user's
      // settings to obtain a credential or a header (a managed one still runs,
      // see above), so a telemetry exporter that needs one loses it
      // in these chats (its prompt content is pinned off anyway).
      const helpers = Object.fromEntries(REPO_HELPER_KEYS.map((key) => [key, ""]));
      return { authoritative: true, settings: { env, ...helpers } };
    },
  };
}
