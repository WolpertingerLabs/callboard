/**
 * The OpenRouter models to offer for one engine and profile: what its own key
 * can use or, when that can't be known, the public list *labelled as such*.
 *
 * | Per-key listing says            | Offered                       | `listReason`   |
 * |---------------------------------|-------------------------------|----------------|
 * | 200, even with no usable model  | the key's list                |                |
 * | temporary failure, had a list   | that key's last good list     | (refreshFailed)|
 * | temporary failure, had none     | public                        | `unavailable`  |
 * | 401 / 403, or not a possible key| public                        | `key-rejected` |
 * | 404 / 405, or not a model list  | public                        | `unsupported`  |
 * | (callboard holds no key)        | public                        | `no-key`       |
 *
 * "Public" is always the same host's `/models`, fetched without the key. These
 * are for offering models and choosing defaults. Facts about a model already
 * chosen (reasoning efforts) stay on the public catalog, so a model the key's
 * list lacks loses nothing; no list ever validates or changes a saved model.
 */
import type { OpenRouterListInfo, OpenRouterModelInfo } from "shared/types/index.js";
import { provideAnthropicRoleModels, type AnthropicRoleModels } from "./anthropic-role-models.js";
import type { EffectiveSettings } from "./effective-settings.js";
import { KEY_MODELS, awaitKeyList, getKeyList, peekKeyList, type KeyListResult } from "./openrouter-key-models.js";
import { openRouterModelSource, type OpenRouterModelSource } from "./openrouter-model-source.js";
import {
  forceRefreshOpenRouterModels,
  getLatestAnthropicRoleModels,
  getOpenRouterCatalogAsync,
  getOpenRouterCatalogStatus,
  type OpenRouterCatalogStatus,
} from "./openrouter-models.js";

export type SurfaceCatalogStatus = OpenRouterCatalogStatus & OpenRouterListInfo;
export type SurfaceCatalog = { models: OpenRouterModelInfo[] } & SurfaceCatalogStatus;

/** What an unknown host answers (settings unreadable): nothing was fetched. */
const UNKNOWN_HOST: OpenRouterCatalogStatus = { refreshFailed: true };

/** The key's own list, or why there isn't one. `null` (nothing known yet) reads as unavailable. */
export function keyListOutcome<T>(
  result: KeyListResult<T> | null,
): { items: T[]; status: SurfaceCatalogStatus } | { listReason: "key-rejected" | "unsupported" | "unavailable" } {
  if (result?.ok) return { items: result.items, status: { list: "key", fetchedAt: result.fetchedAt, refreshFailed: result.refreshFailed } };
  return { listReason: result ? result.reason : "unavailable" };
}

/** A public list's status under `listReason`: failing to check the key counts as a failed refresh. */
export function publicStatus(status: OpenRouterCatalogStatus, listReason: OpenRouterListInfo["listReason"]): SurfaceCatalogStatus {
  return { ...status, refreshFailed: status.refreshFailed || listReason === "unavailable", list: "public", listReason };
}

/** `source`'s models (see the table above). `null` ⇒ the settings couldn't be read. Never rejects. */
export async function getSurfaceCatalog(source: OpenRouterModelSource | null): Promise<SurfaceCatalog> {
  if (!source) return { models: [], ...UNKNOWN_HOST };
  let listReason: OpenRouterListInfo["listReason"] = "no-key";
  if (source.apiKey) {
    const outcome = keyListOutcome(await getKeyList({ ...source, apiKey: source.apiKey }, KEY_MODELS));
    if ("items" in outcome) return { models: outcome.items, ...outcome.status };
    listReason = outcome.listReason;
  }
  const { models, ...status } = await getOpenRouterCatalogAsync(source.baseUrl);
  return { models, ...publicStatus(status, listReason) };
}

/** The status {@link getSurfaceCatalog} would report from what is cached. Fetches nothing. */
export function getSurfaceStatus(source: OpenRouterModelSource | null): SurfaceCatalogStatus {
  if (!source) return UNKNOWN_HOST;
  let listReason: OpenRouterListInfo["listReason"] = "no-key";
  if (source.apiKey) {
    const outcome = keyListOutcome(peekKeyList({ ...source, apiKey: source.apiKey }, KEY_MODELS));
    if ("items" in outcome) return outcome.status;
    listReason = outcome.listReason;
  }
  return publicStatus(getOpenRouterCatalogStatus(source.baseUrl), listReason);
}

/** Re-fetch now what {@link getSurfaceCatalog} would offer. */
export async function forceRefreshSurface(source: OpenRouterModelSource | null): Promise<SurfaceCatalogStatus> {
  if (!source) return UNKNOWN_HOST;
  let listReason: OpenRouterListInfo["listReason"] = "no-key";
  if (source.apiKey) {
    const outcome = keyListOutcome(await getKeyList({ ...source, apiKey: source.apiKey }, KEY_MODELS, { force: true }));
    if ("items" in outcome) return outcome.status;
    listReason = outcome.listReason;
  }
  return publicStatus(await forceRefreshOpenRouterModels(source.baseUrl), listReason);
}

// ── Claude Code role defaults ───────────────────────────────────────

/**
 * What the env builder puts in Claude Code's blank `ANTHROPIC_DEFAULT_*_MODEL`
 * variables: the newest model per role *this key* can use. A role the key
 * allows no model for stays unset, since the public list's pick is one it can't
 * use either. While the key's list isn't known, the public list's picks.
 */
export function claudeRoleDefaults(settings: EffectiveSettings): AnthropicRoleModels {
  return claudeRoleDefaultsFor(openRouterModelSource(settings, "claude-code"));
}

/** {@link claudeRoleDefaults} for an already resolved Claude Code source; the model-list route reports these to Settings. */
export function claudeRoleDefaultsFor({ apiKey, baseUrl }: OpenRouterModelSource): AnthropicRoleModels {
  if (!apiKey) return {};
  const known = peekKeyList({ baseUrl, apiKey }, KEY_MODELS, { revalidate: true });
  return known?.ok ? getLatestAnthropicRoleModels(known.items) : getLatestAnthropicRoleModels();
}

/**
 * Await, briefly, the list {@link claudeRoleDefaults} reads. For callers about
 * to run Claude Code with content: the env builder is synchronous, so on a cold
 * or aged-out entry it would otherwise use the public list's picks. Returns at
 * once when Claude Code isn't on its OpenRouter key, when the user filled in
 * every role, or when the entry is fresh. See {@link awaitKeyList} for the bound.
 */
export async function warmClaudeRoleDefaults(settings: EffectiveSettings, signal?: AbortSignal): Promise<void> {
  const { apiKey, baseUrl } = openRouterModelSource(settings, "claude-code");
  if (!apiKey) return;
  const roles = [
    settings.claudeCodeOpenRouterOpusModel,
    settings.claudeCodeOpenRouterSonnetModel,
    settings.claudeCodeOpenRouterHaikuModel,
    settings.claudeCodeOpenRouterSubagentModel,
  ];
  if (roles.every(Boolean)) return;
  await awaitKeyList({ baseUrl, apiKey }, KEY_MODELS, signal);
}

// The settings store reads the role defaults through the leaf module, not this one — see anthropic-role-models.ts.
provideAnthropicRoleModels(claudeRoleDefaults);
