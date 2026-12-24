/**
 * The optional "whose models" half of a model-list request: a surface plus an
 * API profile id or name (blank or omitted ⇒ that provider's active profile).
 * The client never sends a key; the daemon looks up the one that profile holds.
 */
import type { OpenRouterListInfo, OpenRouterSurface } from "shared/types/index.js";
import { apiProfileRefusal, type EffectiveSettings } from "../services/effective-settings.js";
import { resolveOpenRouterModelScope, type OpenRouterModelSource } from "../services/openrouter-model-source.js";

export type ModelListScope =
  | { source: OpenRouterModelSource | null; settings?: EffectiveSettings }
  | { status: 400 | 409; body: { error: string; code?: string } };

/** Resolve a request's scope, or the refusal to answer with. `source: null` ⇒ the settings can't be read. */
export function modelListScope(surface: OpenRouterSurface, apiProfile: unknown): ModelListScope {
  if (apiProfile !== undefined && typeof apiProfile !== "string") return { status: 400, body: { error: "apiProfile must be a string" } };
  try {
    return resolveOpenRouterModelScope(surface, apiProfile?.trim() || undefined);
  } catch (err) {
    // A profile that doesn't exist: never answered with another profile's list.
    const refusal = apiProfileRefusal(err);
    if (refusal) return { status: 409, body: { error: refusal.message, code: refusal.code } };
    throw err;
  }
}

/** The optional status fields every model-list response shares. Absent ones are left off the wire. */
export function listStatusFields(status: { fetchedAt?: number; refreshFailed: boolean } & OpenRouterListInfo): Record<string, unknown> {
  return {
    ...(status.fetchedAt !== undefined && { fetchedAt: status.fetchedAt }),
    ...(status.refreshFailed && { refreshFailed: true }),
    ...(status.list && { list: status.list }),
    ...(status.listReason && { listReason: status.listReason }),
  };
}
