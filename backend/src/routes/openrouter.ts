/**
 * OpenRouter API — exposes the cached list of tool-calling-capable models.
 *
 * GET /api/openrouter/models — { models: OpenRouterModelInfo[], aliases: [], fetchedAt?, refreshFailed? }
 *
 * With `?provider=claude-code|codex|openrouter` (and optionally `&apiProfile=`),
 * the models *that* engine and profile's key can use, plus `list` ("key" or
 * "public") and, for "public", `listReason`. For claude-code also
 * `roleDefaults`: exactly what the env builder sets for blank role models.
 * Without `provider`, the public list, as always: an older tab uses the one
 * answer for every picker, so no single key's list would be right for it.
 *
 * `fetchedAt` (last successful fetch, ms) and `refreshFailed` are optional
 * additions for the picker's "Refresh list" row; older tabs ignore them.
 *
 * `aliases` is always empty. It used to carry the deprecated
 * `openRouterModelAliases` map, pinned at the top of the model picker, but those
 * aliases only ever had an `openrouter` target, which resolves nowhere since the
 * OpenRouter engine was removed: picking one silently fell back to the default
 * model, or sent the alias name to OpenRouter as a slug. The key stays because
 * an older tab reads it. Cross-harness aliases live in Settings → Model Aliases.
 */
import { Router } from "express";
import { getLatestAnthropicRoleModels, getOpenRouterCatalogAsync } from "../services/openrouter-models.js";
import { getSurfaceCatalog } from "../services/openrouter-surface-models.js";
import { listStatusFields, modelListScope } from "./model-list-scope.js";

export const openRouterRouter = Router();

openRouterRouter.get("/models", async (req, res) => {
  // #swagger.tags = ['OpenRouter']
  // #swagger.summary = 'List OpenRouter models'
  // #swagger.description = 'Tool-calling OpenRouter models. Without provider, the public list. With provider (and optionally apiProfile), only the models that engine and profile\'s own key can use; when that cannot be determined, the public list with list:"public" and a listReason of no-key, key-rejected, unsupported or unavailable.'
  /* #swagger.parameters['provider'] = { in: 'query', type: 'string', enum: ['claude-code', 'codex', 'openrouter'], description: 'Whose OpenRouter key to list for' } */
  /* #swagger.parameters['apiProfile'] = { in: 'query', type: 'string', description: 'API profile id of that provider; blank or omitted means the active one' } */
  /* #swagger.responses[200] = { description: '{ models, aliases: [], fetchedAt?, refreshFailed?, list?, listReason?, roleDefaults? }' } */
  /* #swagger.responses[400] = { description: 'Unknown provider, or apiProfile without provider' } */
  /* #swagger.responses[409] = { description: 'The API profile does not exist' } */
  const { provider, apiProfile } = req.query;
  if (provider !== undefined && provider !== "claude-code" && provider !== "codex" && provider !== "openrouter") {
    return res.status(400).json({ error: "provider must be one of: claude-code, codex, openrouter" });
  }
  if (provider === undefined && apiProfile !== undefined) return res.status(400).json({ error: "apiProfile needs provider" });
  try {
    if (provider !== undefined) {
      const scope = modelListScope(provider, apiProfile);
      if (!("source" in scope)) return res.status(scope.status).json(scope.body);
      const { models, ...status } = await getSurfaceCatalog(scope.source);
      // From the very list answered, which is the one the env builder reads.
      const roleDefaults = provider === "claude-code" && scope.source ? (scope.source.apiKey ? getLatestAnthropicRoleModels(models) : {}) : undefined;
      return res.json({ models, aliases: [], ...listStatusFields(status), ...(roleDefaults && { roleDefaults }) });
    }
    const { models, fetchedAt, refreshFailed } = await getOpenRouterCatalogAsync();
    return res.json({ models, aliases: [], ...(fetchedAt !== undefined && { fetchedAt }), ...(refreshFailed && { refreshFailed }) });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || "Failed to get OpenRouter models" });
  }
});
