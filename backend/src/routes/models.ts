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
  // #swagger.description = 'Body: { provider: "claude-code" | "codex" | "openrouter" | "pi", piProviderId? }. Re-fetches that provider\'s model catalog on the daemon (with the same settings scope the catalog is normally fetched with), then answers with its status; re-read the provider\'s model list afterwards. Single-flight per provider and limited to one real fetch every 10 seconds: a coalesced or throttled call answers refreshed:false. A failed fetch keeps the previous list and answers ok:false, without the error.'
  /* #swagger.responses[200] = { description: '{ provider, refreshed, ok, fetchedAt?, retryAfterMs? }' } */
  /* #swagger.responses[400] = { description: 'Unknown provider or invalid piProviderId' } */
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return res.status(400).json({ error: "Expected a JSON object body" });
  const { provider, piProviderId: rawPiProviderId } = body as Record<string, unknown>;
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

  try {
    return res.json(await refreshModelCatalog(provider, { piProviderId }));
  } catch (err) {
    // refreshModelCatalog never rejects; this is the backstop. No error text
    // in the response — it can carry paths or CLI output.
    log.error(`model catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    return res.json({ provider, refreshed: false, ok: false });
  }
});
