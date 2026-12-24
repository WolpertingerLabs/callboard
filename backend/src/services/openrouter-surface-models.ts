/**
 * The OpenRouter models to offer for one engine and profile: what its own key
 * can use or, when that can't be known, the public list *labelled as such*.
 *
 * | Per-key listing says            | Offered                       | `listReason`   |
 * |---------------------------------|-------------------------------|----------------|
 * | 200, even with no usable model  | the key's list                |                |
 * | temporary failure, had a list   | that key's last good list     | (refreshFailed)|
 * | temporary failure, had none     | public                        | `unavailable`  |
 * | 404 / 405, or not a model list: |                               |                |
 * | - once it has given this key one| as a temporary failure        |                |
 * | - never has                     | public                        | `unsupported`  |
 * | 401 / 403, or not a possible key| public                        | `key-rejected` |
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
import { sharedWait, type ListWaitOptions } from "./openrouter-list-wait.js";
import {
  awaitOpenRouterCatalog,
  forceRefreshOpenRouterModels,
  getLatestAnthropicRoleModels,
  getOpenRouterCatalogStatus,
  getOpenRouterModelsSnapshot,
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

/**
 * `source`'s models (see the table above), waiting for a list that isn't fresh
 * only as {@link ./openrouter-list-wait.ts} allows; a list that doesn't make it
 * in time reads as `unavailable`. `null` ⇒ the settings couldn't be read. Never
 * rejects.
 *
 * The public list loads alongside a key's list that isn't known yet, not after
 * it, and one that has to be asked for afterwards gets what is left of the wait.
 */
export async function getSurfaceCatalog(source: OpenRouterModelSource | null, opts: ListWaitOptions = { picker: true }): Promise<SurfaceCatalog> {
  if (!source) return { models: [], ...UNKNOWN_HOST };
  const wait = sharedWait(opts);
  let publicList: ReturnType<typeof awaitOpenRouterCatalog> | undefined;
  let listReason: OpenRouterListInfo["listReason"] = "no-key";
  if (source.apiKey) {
    const keyed = { ...source, apiKey: source.apiKey };
    if (!peekKeyList(keyed, KEY_MODELS)?.ok) publicList = awaitOpenRouterCatalog(source.baseUrl, wait());
    const outcome = keyListOutcome(await awaitKeyList(keyed, KEY_MODELS, wait()));
    if ("items" in outcome) return { models: outcome.items, ...outcome.status };
    listReason = outcome.listReason;
  }
  const { models, ...status } = await (publicList ?? awaitOpenRouterCatalog(source.baseUrl, wait()));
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

/**
 * Re-fetch now what {@link getSurfaceCatalog} would offer. With a rejected key
 * that is the public list, so a refresh that got it succeeded; the reason it is
 * the public one is in the list response, not here.
 */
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
 * use either. While the key's list isn't known, the picks of the public list of
 * the same host.
 */
export function claudeRoleDefaults(settings: EffectiveSettings): AnthropicRoleModels {
  return claudeRoleDefaultsFor(openRouterModelSource(settings, "claude-code"));
}

function claudeRoleDefaultsFor({ apiKey, baseUrl }: OpenRouterModelSource): AnthropicRoleModels {
  if (!apiKey) return {};
  const known = peekKeyList({ baseUrl, apiKey }, KEY_MODELS, { revalidate: true });
  return getLatestAnthropicRoleModels(known?.ok ? known.items : getOpenRouterModelsSnapshot(baseUrl));
}

/**
 * Await, briefly, the lists {@link claudeRoleDefaults} reads. For callers about
 * to run Claude Code with content: the env builder is synchronous, so on a cold
 * or aged-out entry it would otherwise use older or public picks. Returns at
 * once when Claude Code isn't on its OpenRouter key or when the user filled in
 * every role.
 */
export async function warmClaudeRoleDefaults(settings: EffectiveSettings, signal?: AbortSignal): Promise<void> {
  const source = openRouterModelSource(settings, "claude-code");
  if (!source.apiKey) return;
  const roles = [
    settings.claudeCodeOpenRouterOpusModel,
    settings.claudeCodeOpenRouterSonnetModel,
    settings.claudeCodeOpenRouterHaikuModel,
    settings.claudeCodeOpenRouterSubagentModel,
  ];
  if (roles.every(Boolean)) return;
  await getSurfaceCatalog(source, { signal });
}

// The settings store reads the role defaults through the leaf module, not this one — see anthropic-role-models.ts.
provideAnthropicRoleModels(claudeRoleDefaults);
