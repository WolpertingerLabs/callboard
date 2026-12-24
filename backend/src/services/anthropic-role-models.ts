/**
 * The newest Anthropic slug per role among the models the settings' own
 * OpenRouter key can use, as `getApiEnvOverrides` reads it to fill
 * Claude-Code-via-OpenRouter's blank `ANTHROPIC_DEFAULT_*_MODEL` fields.
 *
 * A leaf module, so `agent-settings.ts` (the settings store) does not import the
 * catalog. The catalog (`openrouter-surface-models.ts`) needs the resolved settings to
 * know which endpoint to fetch, and the settings store needs the catalog for
 * these defaults; with direct imports each way, loading the store loaded
 * `effective-settings.ts` from inside it, and a test that partially mocks the
 * store (`vi.mock("./agent-settings.js", importOriginal…)`) found
 * `effective-settings.ts` bound to the real store rather than its mock. So the
 * catalog provides the lookup here when it loads, and the store reads it from
 * here. `claude.ts` loads the catalog; until something does, there
 * are no catalog defaults, which is also the answer for a catalog that has not
 * been fetched yet.
 */
import type { EffectiveSettings } from "./effective-settings.js";

export interface AnthropicRoleModels {
  opus?: string;
  sonnet?: string;
  haiku?: string;
}

let source: (settings: EffectiveSettings) => AnthropicRoleModels = () => ({});

/** Called once by `openrouter-surface-models.ts` when it loads. */
export function provideAnthropicRoleModels(lookup: (settings: EffectiveSettings) => AnthropicRoleModels): void {
  source = lookup;
}

/** The role models for `settings`' own Claude Code OpenRouter key; `{}` before the catalog module is loaded or warmed. */
export function latestAnthropicRoleModels(settings: EffectiveSettings): AnthropicRoleModels {
  return source(settings);
}
