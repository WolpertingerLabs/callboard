import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  getCodexModelCatalog,
  getOpenRouterCatalog,
  getPiModels,
  getReadAloudModels,
  getSystemInfo,
  getVoiceModels,
  ModelRefreshUnsupportedError,
  onSystemInfoStale,
  refreshModelCatalog,
  type CodexModelInfo,
  type ModelCatalogProvider,
  type OpenRouterCatalog,
  type OpenRouterListScope,
  type PiModelInfo,
  type SystemInfoModel,
} from "../api";
import type { OpenRouterListInfo, ReadAloudModelsResponse, VoiceModelsResponse } from "shared/types/index.js";

/**
 * One tab-wide store for every model picker's catalog.
 *
 * Every picker for a provider — Settings → API, Model aliases, New chat, Fork,
 * Ask aside — reads the same entry, so a load is shared and a "Refresh list"
 * in one picker repopulates every other one that is open. (It replaces the
 * Claude picker's own module-level cache, which did the sharing for Claude
 * alone and could never be refreshed.)
 *
 * Keys follow whose list it is. Claude Code's and Codex's own catalogs are one
 * each. An OpenRouter list belongs to one API key, so it is keyed by the engine
 * and API profile that hold the key (`""`: the active profile), and pi's by
 * provider too. A list is only ever written to, and read from, its own key, so
 * a late answer after a profile switch can't show under the new profile.
 */
export type ModelCatalogKey =
  | "claude-code"
  | "codex"
  | `openrouter:${OpenRouterListScope["surface"]}:${string}`
  | `pi:${string}`
  | `voice:${string}`
  | `speech:${string}`;

/** How the last explicit refresh in this tab ended. */
export type ModelCatalogOutcome = "refreshed" | "checked" | "failed";

export interface ModelCatalogSnapshot<T> extends OpenRouterListInfo {
  /** The provider's list, or `null` until the first load succeeds. */
  data: T | null;
  /** When the daemon last fetched the list successfully. Absent on an older daemon. */
  fetchedAt?: number;
  /** The daemon's (or this tab's) most recent attempt to refresh failed; `data` is the previous list. */
  refreshFailed: boolean;
  refreshing: boolean;
  /**
   * Why there is no list: the last read failed, or the API profile it was asked
   * for doesn't exist (`profile-gone`). Only set while `data` is null and no
   * read is running, so a null `data` without it means "still loading".
   */
  loadFailed?: "failed" | "profile-gone";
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

interface Loaded<T> extends OpenRouterListInfo {
  data: T;
  fetchedAt?: number;
  refreshFailed?: boolean;
}

interface CatalogSpec<T> {
  /** What `POST /api/models/refresh` is asked for; `null` for a list it doesn't cover, which is just re-read. */
  refresh: { provider: ModelCatalogProvider; target?: Parameters<typeof refreshModelCatalog>[1] } | null;
  /**
   * The list belongs to one API key. After a settings save, or once its profile
   * is gone, it is dropped at once rather than shown until the re-read lands:
   * the save may have changed the key.
   */
  perKey?: boolean;
  /** `fresh` bypasses any tab-side cache (system-info has one). */
  load: (fresh: boolean) => Promise<Loaded<T>>;
}

interface Entry {
  snapshot: ModelCatalogSnapshot<unknown>;
  listeners: Set<() => void>;
  /** The in-flight read, shared by every caller (one GET however many pickers mount). */
  loading: Promise<void> | null;
  /** Bumped by every read and refresh; only the newest may write. */
  seq: number;
  /** The {@link seq} of the refresh in progress, so a superseded one can't clear a newer one's flag. */
  refreshSeq: number;
  /** When the last read finished (tab clock); revalidation waits {@link REVALIDATE_INTERVAL_MS} after it. */
  loadedAt: number;
  /** The next read must bypass tab-side caches (after a Recheck or a settings save). */
  fresh: boolean;
  spec: CatalogSpec<unknown>;
}

/**
 * The shortest gap between two background revalidations of one catalog. Mount
 * and open both revalidate — a tab that sits open for hours must not show the
 * list it loaded first, which is what the per-mount fetch the pickers used to
 * do guaranteed — and this keeps a page of pickers (or a user opening and
 * closing one) from turning that into a request per event.
 */
export const REVALIDATE_INTERVAL_MS = 10_000;

const EMPTY: ModelCatalogSnapshot<never> = Object.freeze({ data: null, refreshFailed: false, refreshing: false });

const entries = new Map<ModelCatalogKey, Entry>();

/**
 * Set once a daemon answers 404/405 to `POST /api/models/refresh` — one older
 * than the endpoint. "Refresh list" then re-reads the list instead (which that
 * daemon still serves), rather than failing on every press.
 */
let refreshUnsupported = false;

/** Set once subscribed to settings saves; undoes it. */
let unsubscribeFromSettings: (() => void) | null = null;

/** Subscribe to settings/profile saves the first time a catalog is used (lazily, so modules that mock the api stay importable). */
function subscribeToSettingsSaves(): void {
  if (unsubscribeFromSettings) return;
  unsubscribeFromSettings = () => {};
  try {
    unsubscribeFromSettings = onSystemInfoStale(() => invalidateModelCatalogs("settings"));
  } catch {
    // An api module without the hook (a test double): no invalidation to wire.
  }
}

function entryFor<T>(key: ModelCatalogKey, spec: CatalogSpec<T>): Entry {
  subscribeToSettingsSaves();
  let entry = entries.get(key);
  if (!entry) {
    entry = { snapshot: EMPTY, listeners: new Set(), loading: null, seq: 0, refreshSeq: 0, loadedAt: 0, fresh: false, spec: spec as CatalogSpec<unknown> };
    entries.set(key, entry);
  }
  return entry;
}

function update(entry: Entry, patch: Partial<ModelCatalogSnapshot<unknown>>): void {
  entry.snapshot = { ...entry.snapshot, ...patch, updatedAt: Date.now() };
  for (const listener of entry.listeners) listener();
}

/** The GET is authoritative for the age: a refresh's own `fetchedAt` may describe a run a settings save superseded. */
function applyLoaded(loaded: Loaded<unknown>): Partial<ModelCatalogSnapshot<unknown>> {
  return {
    data: loaded.data,
    loadFailed: undefined,
    fetchedAt: loaded.fetchedAt,
    refreshFailed: loaded.refreshFailed === true,
    list: loaded.list,
    listReason: loaded.listReason,
  };
}

/**
 * What a failed read changes. A list already shown stays, except a per-key one
 * whose API profile no longer exists (409): it is nobody's, so it goes. With no
 * list to show, the failure is recorded, so the picker doesn't look as if it
 * were still loading.
 */
function afterFailedRead(entry: Entry, err: unknown): Partial<ModelCatalogSnapshot<unknown>> | null {
  if (entry.spec.perKey && (err as { status?: unknown } | null)?.status === 409)
    return { data: null, loadFailed: "profile-gone", fetchedAt: undefined, list: undefined, listReason: undefined };
  return entry.snapshot.data === null ? { loadFailed: "failed" } : null;
}

/**
 * Re-read the catalog in the background. Shared with a read already running,
 * skipped inside {@link REVALIDATE_INTERVAL_MS} of the last one unless `force`
 * (or the entry is marked fresh). A failed read keeps what is shown — offline,
 * or an older daemon, the picker still works as free text.
 */
function revalidate(entry: Entry, force = false): Promise<void> {
  if (entry.loading) return entry.loading;
  // A refresh in progress ends in a fresh read of its own.
  if (!force && entry.snapshot.refreshing) return Promise.resolve();
  if (!force && !entry.fresh && entry.snapshot.data !== null && Date.now() - entry.loadedAt < REVALIDATE_INTERVAL_MS) return Promise.resolve();
  const seq = ++entry.seq;
  // A re-read of a list already shown bypasses tab-side caches too: through
  // system-info's stale-while-revalidate cache it would show the *previous*
  // read's list, one step behind. The first load may use the cache.
  const owed = entry.fresh;
  const fresh = owed || entry.snapshot.data !== null;
  entry.fresh = false;
  if (entry.snapshot.loadFailed) update(entry, { loadFailed: undefined }); // trying again
  const run = entry.spec
    .load(fresh)
    .then((loaded) => {
      entry.loadedAt = Date.now();
      // A refresh (or a newer read) started meanwhile owns the entry now.
      if (seq === entry.seq) update(entry, applyLoaded(loaded));
    })
    .catch((err: unknown) => {
      if (owed) entry.fresh = true; // still owed a fresh read (after a save or Recheck)
      const patch = seq === entry.seq ? afterFailedRead(entry, err) : null;
      if (patch) update(entry, patch);
    })
    .finally(() => {
      if (entry.loading === run) entry.loading = null;
    });
  entry.loading = run;
  return run;
}

async function refreshEntry(entry: Entry): Promise<void> {
  if (entry.snapshot.refreshing) return;
  const seq = ++entry.seq;
  entry.refreshSeq = seq;
  update(entry, { refreshing: true, loadFailed: undefined });
  let result: Awaited<ReturnType<typeof refreshModelCatalog>> | null = null;
  try {
    if (entry.spec.refresh && !refreshUnsupported) {
      try {
        result = await refreshModelCatalog(entry.spec.refresh.provider, entry.spec.refresh.target);
      } catch (err) {
        if (!(err instanceof ModelRefreshUnsupportedError)) throw err;
        refreshUnsupported = true;
      }
    }
    const loaded = await entry.spec.load(true);
    entry.loadedAt = Date.now();
    if (seq !== entry.seq) return;
    const failed = (result !== null && !result.ok) || loaded.refreshFailed === true;
    update(entry, {
      ...applyLoaded(loaded),
      refreshFailed: failed,
      refreshing: false,
      // An older daemon: a plain re-read, reported as neither a fetch nor a failure.
      outcome: result === null ? (failed ? "failed" : "checked") : failed ? "failed" : result.refreshed ? "refreshed" : "checked",
      outcomeAt: Date.now(),
    });
  } catch (err) {
    // Network error: keep the list, say it failed. No error text is shown — it
    // says nothing actionable here.
    if (seq === entry.seq) update(entry, { ...afterFailedRead(entry, err), refreshing: false, refreshFailed: true, outcome: "failed", outcomeAt: Date.now() });
  } finally {
    if (seq !== entry.seq && seq === entry.refreshSeq && entry.snapshot.refreshing) update(entry, { refreshing: false });
  }
}

/**
 * Something outside the pickers made the catalogs stale.
 *
 * - `settings` — an agent-settings or API-profile save: the daemon has dropped
 *   the previous configuration's lists, so must the tab. Mounted pickers re-read
 *   now (bypassing tab caches); every other entry forgets its list, so the next
 *   picker loads afresh instead of showing the old configuration's as current.
 *   A per-key list is forgotten even while mounted: the save may have changed
 *   its key, and one key's list must not stand in for another's.
 * - `recheck` — the engine card's Recheck refreshed every catalog on the
 *   daemon. Mounted pickers run their refresh (which joins the daemon's, so it
 *   costs no extra fetch); the rest re-read fresh when next shown — the Claude
 *   list bypassing the tab's system-info cache, which predates the Recheck.
 */
export function invalidateModelCatalogs(reason: "settings" | "recheck"): void {
  for (const entry of entries.values()) {
    const mounted = entry.listeners.size > 0;
    entry.fresh = true;
    if (reason === "settings") {
      if (mounted) {
        entry.seq++; // a read already in flight describes the old settings
        entry.loading = null;
        if (entry.spec.perKey) {
          entry.snapshot = EMPTY;
          for (const listener of entry.listeners) listener();
        }
        void revalidate(entry, true);
      } else {
        entry.seq++;
        entry.loading = null;
        entry.snapshot = EMPTY;
      }
    } else if (mounted) {
      void refreshEntry(entry);
    }
  }
}

/** After the engine card's Recheck. See {@link invalidateModelCatalogs}. */
export function refreshOpenModelCatalogs(): void {
  invalidateModelCatalogs("recheck");
}

/** Test-only: forget every catalog. */
export function resetModelCatalogsForTesting(): void {
  entries.clear();
  refreshUnsupported = false;
  unsubscribeFromSettings?.();
  unsubscribeFromSettings = null;
}

export interface ModelCatalog<T> extends ModelCatalogSnapshot<T> {
  /** Whose list this is; null while that isn't known, when nothing is loaded or shown. */
  key: ModelCatalogKey | null;
  refresh: () => Promise<void>;
  /** Re-read in the background (the dropdown opened); rate-limited and shared. */
  revalidate: () => void;
}

function useCatalog<T>(key: ModelCatalogKey | null, spec: CatalogSpec<T>): ModelCatalog<T> {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (key === null) return () => {};
      const entry = entryFor(key, spec);
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    // `spec` is rebuilt per render but is a pure function of `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const snapshot = useSyncExternalStore(subscribe, () => (key !== null && entries.get(key)?.snapshot) || EMPTY) as ModelCatalogSnapshot<T>;
  useEffect(() => {
    // Mount: load if cold, else revalidate in the background (shared, rate-limited).
    if (key !== null) void revalidate(entryFor(key, spec));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const refresh = useCallback(async () => (key === null ? undefined : refreshEntry(entryFor(key, spec))), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const revalidateNow = useCallback(() => void (key !== null && revalidate(entryFor(key, spec))), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...snapshot, key, refresh, revalidate: revalidateNow };
}

/** Claude's catalog, from `/api/system-info` (the SDK's supported models). Not `enabled`: nothing is loaded or listed. */
export function useClaudeModelCatalog(enabled = true): ModelCatalog<SystemInfoModel[]> {
  return useCatalog<SystemInfoModel[]>(enabled ? "claude-code" : null, {
    refresh: { provider: "claude-code" },
    load: async (fresh) => {
      const info = await (fresh ? getSystemInfo({ refresh: true }) : getSystemInfo());
      return { data: info.models ?? [], fetchedAt: info.modelsFetchedAt, refreshFailed: info.modelsRefreshFailed };
    },
  });
}

/** Codex's own catalog. Not `enabled`: nothing is loaded or listed. */
export function useCodexModelCatalog(enabled = true): ModelCatalog<CodexModelInfo[]> {
  return useCatalog<CodexModelInfo[]>(enabled ? "codex" : null, {
    refresh: { provider: "codex" },
    load: async () => {
      const { models, fetchedAt, refreshFailed } = await getCodexModelCatalog();
      return { data: models, fetchedAt, refreshFailed };
    },
  });
}

/** The OpenRouter models `scope`'s key can use. `null`: whose key isn't known yet, so nothing is listed. */
export function useOpenRouterModelCatalog(scope: OpenRouterListScope | null): ModelCatalog<OpenRouterCatalog> {
  const { surface, apiProfile } = scope ?? { surface: "openrouter", apiProfile: "" };
  return useCatalog<OpenRouterCatalog>(scope && `openrouter:${surface}:${apiProfile}`, {
    refresh: { provider: "openrouter", target: { surface, apiProfile } },
    perKey: true,
    load: async () => {
      const { models, aliases, roleDefaults, ...status } = await getOpenRouterCatalog({ surface, apiProfile });
      return { data: { models, aliases, ...(roleDefaults && { roleDefaults }) }, ...status };
    },
  });
}

/**
 * A pi provider's models. For `openrouter`, what `apiProfile`'s key can use;
 * any other provider's list comes with pi and is the same for every profile, so
 * it is keyed (and requested) without one. `null`: profile not known yet.
 */
export function usePiModelCatalog(providerId: string, apiProfile: string | null): ModelCatalog<PiModelInfo[]> {
  const perKey = providerId === "openrouter";
  const profile = perKey ? (apiProfile ?? "") : undefined;
  return useCatalog<PiModelInfo[]>(apiProfile === null ? null : perKey ? `pi:${providerId}:${profile}` : `pi:${providerId}`, {
    refresh: { provider: "pi", target: { piProviderId: providerId, ...(profile !== undefined && { apiProfile: profile }) } },
    perKey,
    load: async () => {
      const { models, fetchedAt, refreshFailed, list, listReason } = await getPiModels(providerId, profile);
      return { data: models ?? [], fetchedAt, refreshFailed, list, listReason };
    },
  });
}

/** Voice-input models an OpenRouter profile's key can use. */
export function useVoiceModelCatalog(apiProfile: string): ModelCatalog<VoiceModelsResponse> {
  return useCatalog<VoiceModelsResponse>(`voice:${apiProfile}`, {
    refresh: null,
    perKey: true,
    load: async () => {
      const data = await getVoiceModels(apiProfile);
      return { data, list: data.list, listReason: data.listReason };
    },
  });
}

/** Read-aloud models (with their voices) an OpenRouter profile's key can use. */
export function useReadAloudModelCatalog(apiProfile: string): ModelCatalog<ReadAloudModelsResponse> {
  return useCatalog<ReadAloudModelsResponse>(`speech:${apiProfile}`, {
    refresh: null,
    perKey: true,
    load: async () => {
      const data = await getReadAloudModels(apiProfile);
      return { data, list: data.list, listReason: data.listReason };
    },
  });
}
