/**
 * The newest Anthropic slug per role in the OpenRouter catalog, as
 * `getApiEnvOverrides` reads it to fill Claude-Code-via-OpenRouter's blank
 * `ANTHROPIC_DEFAULT_*_MODEL` fields.
 *
 * A leaf module, so `agent-settings.ts` (the settings store) does not import the
 * catalog. The catalog (`openrouter-models.ts`) needs the resolved settings to
 * know which endpoint to fetch, and the settings store needs the catalog for
 * these defaults; with direct imports each way, loading the store loaded
 * `effective-settings.ts` from inside it, and a test that partially mocks the
 * store (`vi.mock("./agent-settings.js", importOriginal…)`) found
 * `effective-settings.ts` bound to the real store rather than its mock. So the
 * catalog provides the lookup here when it loads, and the store reads it from
 * here. `index.ts` loads the catalog at startup; until something does, there
 * are no catalog defaults, which is also the answer for a catalog that has not
 * been fetched yet.
 */
export interface AnthropicRoleModels {
  opus?: string;
  sonnet?: string;
  haiku?: string;
}

let source: () => AnthropicRoleModels = () => ({});

/** Called once by `openrouter-models.ts` when it loads. */
export function provideAnthropicRoleModels(lookup: () => AnthropicRoleModels): void {
  source = lookup;
}

/** The current catalog's role models; `{}` before the catalog module is loaded or warmed. */
export function latestAnthropicRoleModels(): AnthropicRoleModels {
  return source();
}
