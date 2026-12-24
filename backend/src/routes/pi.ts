import { resolveEffectiveSettings } from "../services/effective-settings.js";
/**
 * pi API — the providers and models the embedded `@earendil-works/pi-coding-agent`
 * runtime can route to.
 *
 * - `GET /api/pi/providers` → `{ providers: string[] }`
 * - `GET /api/pi/models?providerId=openrouter` → `{ providerId, models, fetchedAt?, refreshFailed? }`
 *   (the last two optional, for the picker's "Refresh list" row)
 *
 * Both answer from the package's own bundled catalog rather than from a table in
 * callboard, so a version bump that adds a provider or a model needs no edit
 * here.
 *
 * Stronger than the retired Cline equivalent in one respect: these are answered with the
 * **network explicitly disabled** (`allowModelNetwork: false`), off a catalog
 * shipped inside the package — measured at 1,157 models across all providers,
 * 307 of them OpenRouter's. So a user who has never run a pi chat, and who has
 * not yet entered a key, still gets a fully populated picker, and no model
 * lookup can hang on a provider being down.
 *
 * (The retired ACP harness's `routes/acp.ts` had to serve a catalog
 * *harvested* from past chats, because ACP exposes models only through a live
 * session.)
 *
 * An unreadable catalog yields an empty list and a 200, not a 500: the model
 * field accepts free text either way, exactly as the Codex
 * selector already does for slugs newer than their catalog.
 */
import { Router } from "express";
import { getPiModels, getPiModelsForKey, listPiProviderIds } from "../agents/adapters/pi/modelCatalog.js";
import { currentCatalogStatus } from "../services/model-catalog-refresh.js";
import { listStatusFields, modelListScope } from "./model-list-scope.js";

export const piRouter = Router();

piRouter.get("/providers", async (_req, res) => {
  // #swagger.tags = ['pi']
  // #swagger.summary = 'List the model providers the pi runtime supports'
  // #swagger.description = 'Provider ids the embedded pi runtime ships a model catalog for, read from the package itself rather than a table in callboard. Answered offline. Use one of these as piProviderId in Settings.'
  /* #swagger.responses[200] = { description: 'Supported pi provider ids' } */
  return res.json({ providers: await listPiProviderIds() });
});

piRouter.get("/models", async (req, res) => {
  // #swagger.tags = ['pi']
  // #swagger.summary = 'Get the models a pi provider offers'
  // #swagger.description = 'Models the given pi provider will route to, from the catalog bundled with the pi package. Answered offline and without a configured API key, so the picker is populated before the provider is set up. An empty list means the catalog could not be read, not that the provider has no models - the model field accepts free text either way.'
  /* #swagger.parameters['providerId'] = { in: 'query', required: true, type: 'string', description: 'pi provider id, e.g. openrouter' } */
  /* #swagger.parameters['apiProfile'] = { in: 'query', required: false, type: 'string', description: 'With providerId=openrouter: a pi API profile id (blank means the active one). Lists only the models its key can use, when that can be determined, and adds list / listReason.' } */
  /* #swagger.responses[200] = { description: 'Known models for the provider' } */
  /* #swagger.responses[400] = { description: 'Missing providerId' } */
  const providerId = typeof req.query.providerId === "string" ? req.query.providerId.trim() : "";
  if (!providerId) return res.status(400).json({ error: "providerId is required" });

  // Only the openrouter provider has a per-key list; any other pi provider's
  // models come from pi's own catalog whatever the profile.
  const { apiProfile } = req.query;
  if (apiProfile !== undefined && typeof apiProfile !== "string") return res.status(400).json({ error: "apiProfile must be a string" });
  if (providerId === "openrouter" && apiProfile !== undefined) {
    const scope = modelListScope("pi", apiProfile);
    if (!("source" in scope)) return res.status(scope.status).json(scope.body);
    const { models, ...status } = await getPiModelsForKey(scope.source);
    return res.json({ providerId, models, ...listStatusFields(status) });
  }

  const models = await getPiModels(
    providerId,
    resolveEffectiveSettings({ kind: "new-chat", provider: "pi" }).piBaseUrl?.trim() || "https://openrouter.ai/api/v1",
  );
  // Status after the read, which may itself have (re)built the catalog.
  const { fetchedAt, refreshFailed } = currentCatalogStatus("pi", { piProviderId: providerId });
  return res.json({ providerId, models, ...(fetchedAt !== undefined && { fetchedAt }), ...(refreshFailed && { refreshFailed }) });
});
