import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  getCodexModelCatalog,
  getOpenRouterCatalog,
  getPiModels,
  getSystemInfo,
  refreshModelCatalog,
  type CodexModelInfo,
  type ModelCatalogProvider,
  type OpenRouterModelAliasInfo,
  type OpenRouterModelInfo,
  type PiModelInfo,
  type SystemInfoModel,
} from "../api";

/**
 * One tab-wide store for every model picker's catalog.
 *
 * Every picker for a provider — Settings → API, Model aliases, New chat, Fork,
 * Ask aside — reads the same entry, so a load is shared and a "Refresh list"
 * in one picker repopulates every other one that is open. (It replaces the
 * Claude picker's own module-level cache, which did the sharing for Claude
 * alone and could never be refreshed.)
 *
 * Keys follow what the daemon caches: one per provider, and per pi provider id
 * for pi, whose catalog is per provider. None is per API profile, because no
 * daemon catalog is (see `services/model-catalog-refresh.ts`).
 */
export type ModelCatalogKey = "claude-code" | "codex" | "openrouter" | `pi:${string}`;

/** How the last explicit refresh in this tab ended. */
export type ModelCatalogOutcome = "refreshed" | "checked" | "failed";

export interface ModelCatalogSnapshot<T> {
  /** The provider's list, or `null` until the first load succeeds. */
  data: T | null;
  /** When the daemon last fetched the list successfully. Absent on an older daemon. */
  fetchedAt?: number;
  /** The daemon's (or this tab's) most recent attempt to refresh failed; `data` is the previous list. */
  refreshFailed: boolean;
  refreshing: boolean;
  /**
   * The last explicit refresh's result: `checked` when the daemon answered from
   * a refresh that had just run (throttled or joined), so the picker can say
   * "checked moments ago" rather than claim a fetch it did not make.
   */
  outcome?: ModelCatalogOutcome;
  /** When {@link outcome} was recorded (tab clock). */
  outcomeAt?: number;
  /** When this snapshot last changed (tab clock), so a reader's clock is never older than its data. */
  updatedAt?: number;
}

interface Loaded<T> {
  data: T;
  fetchedAt?: number;
  refreshFailed?: boolean;
}

interface CatalogSpec<T> {
  provider: ModelCatalogProvider;
  piProviderId?: string;
  /** `fresh` bypasses any tab-side cache (system-info has one). */
  load: (fresh: boolean) => Promise<Loaded<T>>;
}

interface Entry {
  snapshot: ModelCatalogSnapshot<unknown>;
  listeners: Set<() => void>;
  loading: Promise<void> | null;
  spec: CatalogSpec<unknown>;
}

const EMPTY: ModelCatalogSnapshot<never> = Object.freeze({ data: null, refreshFailed: false, refreshing: false });

const entries = new Map<ModelCatalogKey, Entry>();

function entryFor<T>(key: ModelCatalogKey, spec: CatalogSpec<T>): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { snapshot: EMPTY, listeners: new Set(), loading: null, spec: spec as CatalogSpec<unknown> };
    entries.set(key, entry);
  }
  return entry;
}

function update(entry: Entry, patch: Partial<ModelCatalogSnapshot<unknown>>): void {
  entry.snapshot = { ...entry.snapshot, ...patch, updatedAt: Date.now() };
  for (const listener of entry.listeners) listener();
}

function applyLoaded(entry: Entry, loaded: Loaded<unknown>): Partial<ModelCatalogSnapshot<unknown>> {
  return { data: loaded.data, fetchedAt: loaded.fetchedAt, refreshFailed: loaded.refreshFailed === true };
}

/** Load once; later callers share the first. A failed load leaves `data` null (the field stays free text). */
function ensureLoaded(entry: Entry): void {
  if (entry.snapshot.data !== null || entry.loading) return;
  entry.loading = entry.spec
    .load(false)
    .then((loaded) => {
      // A refresh that finished meanwhile is newer than this load.
      if (entry.snapshot.data === null) update(entry, applyLoaded(entry, loaded));
    })
    .catch(() => {
      // Offline / older daemon: the picker still works as free text.
    })
    .finally(() => {
      entry.loading = null;
    });
}

async function refreshEntry(entry: Entry): Promise<void> {
  if (entry.snapshot.refreshing) return;
  update(entry, { refreshing: true });
  try {
    const result = await refreshModelCatalog(entry.spec.provider, entry.spec.piProviderId);
    const loaded = await entry.spec.load(true);
    const failed = !result.ok || loaded.refreshFailed === true;
    update(entry, {
      ...applyLoaded(entry, loaded),
      fetchedAt: loaded.fetchedAt ?? result.fetchedAt,
      refreshFailed: failed,
      refreshing: false,
      outcome: failed ? "failed" : result.refreshed ? "refreshed" : "checked",
      outcomeAt: Date.now(),
    });
  } catch {
    // Network error, or a daemon too old to know the endpoint: keep the list,
    // say it failed. No error text is shown — it says nothing actionable here.
    update(entry, { refreshing: false, refreshFailed: true, outcome: "failed", outcomeAt: Date.now() });
  }
}

/**
 * After the engine card's Recheck, which refreshes every catalog on the
 * daemon: re-run the refresh for each catalog a picker is showing (the POST
 * joins or is served the daemon's own refresh, so this costs no extra fetch),
 * and forget the rest so their next picker loads afresh.
 */
export function refreshOpenModelCatalogs(): void {
  for (const [key, entry] of entries) {
    if (entry.listeners.size > 0) void refreshEntry(entry);
    else entries.delete(key);
  }
}

/** Test-only: forget every catalog. */
export function resetModelCatalogsForTesting(): void {
  entries.clear();
}

export interface ModelCatalog<T> extends ModelCatalogSnapshot<T> {
  refresh: () => Promise<void>;
}

function useCatalog<T>(key: ModelCatalogKey, spec: CatalogSpec<T>): ModelCatalog<T> {
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = entryFor(key, spec);
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    // `spec` is rebuilt per render but is a pure function of `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const snapshot = useSyncExternalStore(subscribe, () => entries.get(key)?.snapshot ?? EMPTY) as ModelCatalogSnapshot<T>;
  useEffect(() => {
    ensureLoaded(entryFor(key, spec));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const refresh = useCallback(() => refreshEntry(entryFor(key, spec)), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...snapshot, refresh };
}

/** Claude's catalog, from `/api/system-info` (the SDK's supported models). */
export function useClaudeModelCatalog(): ModelCatalog<SystemInfoModel[]> {
  return useCatalog<SystemInfoModel[]>("claude-code", {
    provider: "claude-code",
    load: async (fresh) => {
      const info = await (fresh ? getSystemInfo({ refresh: true }) : getSystemInfo());
      return { data: info.models ?? [], fetchedAt: info.modelsFetchedAt, refreshFailed: info.modelsRefreshFailed };
    },
  });
}

export function useCodexModelCatalog(): ModelCatalog<CodexModelInfo[]> {
  return useCatalog<CodexModelInfo[]>("codex", {
    provider: "codex",
    load: async () => {
      const { models, fetchedAt, refreshFailed } = await getCodexModelCatalog();
      return { data: models, fetchedAt, refreshFailed };
    },
  });
}

export function useOpenRouterModelCatalog(): ModelCatalog<{ models: OpenRouterModelInfo[]; aliases: OpenRouterModelAliasInfo[] }> {
  return useCatalog("openrouter", {
    provider: "openrouter",
    load: async () => {
      const { models, aliases, fetchedAt, refreshFailed } = await getOpenRouterCatalog();
      return { data: { models, aliases }, fetchedAt, refreshFailed };
    },
  });
}

export function usePiModelCatalog(providerId: string): ModelCatalog<PiModelInfo[]> {
  return useCatalog<PiModelInfo[]>(`pi:${providerId}`, {
    provider: "pi",
    piProviderId: providerId,
    load: async () => {
      const { models, fetchedAt, refreshFailed } = await getPiModels(providerId);
      return { data: models ?? [], fetchedAt, refreshFailed };
    },
  });
}
