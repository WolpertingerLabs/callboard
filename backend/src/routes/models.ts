/**
 * `POST /api/models/refresh` — re-fetch one provider's model catalog now.
 *
 * The model pickers' "Refresh list" row. One endpoint for every provider
 * rather than a `?refresh` on each GET, because it has a side effect beyond its
 * response (it replaces the daemon-wide cache, which every picker, MCP tool and
 * new chat then reads) and it is throttled — see
 * `services/model-catalog-refresh.ts` for the throttle, single-flight, scope
 * and failure rules. The client re-reads the provider's usual GET afterwards,
 * so each list keeps exactly one response shape.
 *
 * Auth and the same-origin check for this POST come from `requireAuth`, as for
 * every mutating route mounted after it.
 */
import { Router } from "express";
import { MODEL_CATALOG_PROVIDERS, refreshModelCatalog, type ModelCatalogProvider } from "../services/model-catalog-refresh.js";
import { listPiProviderIds } from "../agents/adapters/pi/modelCatalog.js";
import type { OpenRouterSurface } from "shared/types/index.js";
import type { OpenRouterModelSource } from "../services/openrouter-model-source.js";
import { modelListScope } from "./model-list-scope.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("models-route");

export const modelsRouter = Router();

/** Longest pi provider id accepted; the real ones are short slugs. */
export const MAX_PI_PROVIDER_ID_LENGTH = 64;

function isProvider(value: unknown): value is ModelCatalogProvider {
  return typeof value === "string" && (MODEL_CATALOG_PROVIDERS as readonly string[]).includes(value);
}

modelsRouter.post("/refresh", async (req, res) => {
  // #swagger.tags = ['System']
  // #swagger.summary = 'Re-fetch a provider model catalog'
  // #swagger.description = 'Body: { provider: "claude-code" | "codex" | "openrouter" | "pi", piProviderId?, surface?: "claude-code" | "codex" | "openrouter", apiProfile? }. surface (with provider openrouter), or apiProfile with pi on openrouter, refreshes the list of that profile\'s own key. Re-fetches that provider\'s model catalog on the daemon (with the same settings scope the catalog is normally fetched with), then answers with its status; re-read the provider\'s model list afterwards. Single-flight per provider and limited to one real fetch every 10 seconds: a coalesced or throttled call answers refreshed:false. A failed fetch keeps the previous list and answers ok:false, without the error.'
  /* #swagger.responses[200] = { description: '{ provider, refreshed, ok, fetchedAt?, retryAfterMs? }' } */
  /* #swagger.responses[400] = { description: 'Unknown provider or invalid piProviderId' } */
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return res.status(400).json({ error: "Expected a JSON object body" });
  const { provider, piProviderId: rawPiProviderId, surface, apiProfile } = body as Record<string, unknown>;
  if (!isProvider(provider)) return res.status(400).json({ error: `provider must be one of: ${MODEL_CATALOG_PROVIDERS.join(", ")}` });

  let piProviderId: string | undefined;
  if (rawPiProviderId !== undefined) {
    if (provider !== "pi") return res.status(400).json({ error: 'piProviderId is only valid with provider "pi"' });
    if (typeof rawPiProviderId !== "string") return res.status(400).json({ error: "piProviderId must be a string" });
    const trimmed = rawPiProviderId.trim();
    if (!trimmed || trimmed.length > MAX_PI_PROVIDER_ID_LENGTH) return res.status(400).json({ error: "piProviderId is empty or too long" });
    // Only ids pi actually ships, so this endpoint can never be used to grow a
    // cache or fetch an arbitrary key. Read from the offline bundled catalog.
    if (!(await listPiProviderIds()).includes(trimmed)) return res.status(400).json({ error: "Unknown pi provider" });
    piProviderId = trimmed;
  }

  // Whose list to refresh: an engine's own OpenRouter key's. Without these, the
  // public list, as an older tab expects.
  let list: OpenRouterModelSource | null | undefined;
  if (surface !== undefined && (provider !== "openrouter" || (surface !== "claude-code" && surface !== "codex" && surface !== "openrouter"))) {
    return res.status(400).json({ error: 'surface must be claude-code, codex or openrouter, with provider "openrouter"' });
  }
  const forPi = provider === "pi" && piProviderId === "openrouter" && apiProfile !== undefined;
  if (apiProfile !== undefined && surface === undefined && !forPi) {
    return res.status(400).json({ error: 'apiProfile needs surface, or provider "pi" with piProviderId "openrouter"' });
  }
  if (surface !== undefined || forPi) {
    const scope = modelListScope(forPi ? "pi" : (surface as OpenRouterSurface), apiProfile);
    if (!("source" in scope)) return res.status(scope.status).json(scope.body);
    list = scope.source;
  }

  try {
    return res.json(await refreshModelCatalog(provider, { piProviderId, ...(list !== undefined && { list }) }));
  } catch (err) {
    // refreshModelCatalog never rejects; this is the backstop. No error text
    // in the response — it can carry paths or CLI output.
    log.error(`model catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    return res.json({ provider, refreshed: false, ok: false });
  }
});
