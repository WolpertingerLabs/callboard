/**
 * Codex API — exposes the cached live model catalog reported by
 * `codex debug models`.
 *
 * GET /api/codex/models — { models: CodexModelInfo[], fetchedAt?, refreshFailed? }
 *
 * `fetchedAt` (last successful fetch, ms) and `refreshFailed` are optional
 * additions for the picker's "Refresh list" row; older tabs ignore them.
 */
import { Router } from "express";
import { getVisibleCodexCatalogAsync } from "../services/codex-models.js";

import { resolveReasoningCapability } from "../services/reasoning-capabilities.js";
import { apiProfileRefusal, resolveEffectiveSettings } from "../services/effective-settings.js";

export const codexRouter = Router();

codexRouter.get("/models", async (_req, res) => {
  try {
    const { models, fetchedAt, refreshFailed } = await getVisibleCodexCatalogAsync();
    res.json({ models, ...(fetchedAt !== undefined && { fetchedAt }), ...(refreshFailed && { refreshFailed }) });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to get Codex models" });
  }
});

codexRouter.get("/reasoning", async (req, res) => {
  const { apiProfile } = req.query;
  if (apiProfile !== undefined && typeof apiProfile !== "string") return res.status(400).json({ error: "apiProfile must be a string" });
  try {
    return res.json(
      await resolveReasoningCapability({
        cwd: typeof req.query.cwd === "string" ? req.query.cwd : undefined,
        provider: typeof req.query.provider === "string" ? req.query.provider : undefined,
        model: typeof req.query.model === "string" ? req.query.model : undefined,
        // The picker describes a chat about to be started on this provider.
        settings: resolveEffectiveSettings({
          kind: "new-chat",
          provider: typeof req.query.provider === "string" ? req.query.provider : undefined,
          // The profile picked for it; omitted ⇒ the active one.
          ...(apiProfile?.trim() && { profile: apiProfile.trim() }),
        }),
      }),
    );
  } catch (err: unknown) {
    const refusal = apiProfileRefusal(err);
    if (refusal) return res.status(409).json({ error: refusal.message, code: refusal.code });
    return res.status(500).json({ error: err instanceof Error ? err.message : "Failed to resolve reasoning capabilities" });
  }
});
