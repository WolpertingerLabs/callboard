import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  getCodexModelCatalog,
  getOpenRouterCatalog,
  getPiModels,
  getSystemInfo,
  ModelRefreshUnsupportedError,
  onSystemInfoStale,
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
  /** The in-flight read, shared by every caller (one GET however many pickers mount). */
  loading: Promise<void> | null;
  /** Bumped by every read and refresh; only the newest may write. */
  seq: number;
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

let subscribedToSettings = false;

/** Subscribe to settings/profile saves the first time a catalog is used (lazily, so modules that mock the api stay importable). */
function subscribeToSettingsSaves(): void {
  if (subscribedToSettings) return;
  subscribedToSettings = true;
  try {
    onSystemInfoStale(() => invalidateModelCatalogs("settings"));
  } catch {
    // An api module without the hook (a test double): no invalidation to wire.
  }
}

function entryFor<T>(key: ModelCatalogKey, spec: CatalogSpec<T>): Entry {
  subscribeToSettingsSaves();
  let entry = entries.get(key);
  if (!entry) {
    entry = { snapshot: EMPTY, listeners: new Set(), loading: null, seq: 0, loadedAt: 0, fresh: false, spec: spec as CatalogSpec<unknown> };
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
  return { data: loaded.data, fetchedAt: loaded.fetchedAt, refreshFailed: loaded.refreshFailed === true };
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
  const run = entry.spec
    .load(fresh)
    .then((loaded) => {
      entry.loadedAt = Date.now();
      // A refresh (or a newer read) started meanwhile owns the entry now.
      if (seq === entry.seq) update(entry, applyLoaded(loaded));
    })
    .catch(() => {
      if (owed) entry.fresh = true; // still owed a fresh read (after a save or Recheck)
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
  update(entry, { refreshing: true });
  let result: Awaited<ReturnType<typeof refreshModelCatalog>> | null = null;
  try {
    if (!refreshUnsupported) {
      try {
        result = await refreshModelCatalog(entry.spec.provider, entry.spec.piProviderId);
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
  } catch {
    // Network error: keep the list, say it failed. No error text is shown — it
    // says nothing actionable here.
    if (seq === entry.seq) update(entry, { refreshing: false, refreshFailed: true, outcome: "failed", outcomeAt: Date.now() });
  } finally {
    if (seq !== entry.seq && entry.snapshot.refreshing) update(entry, { refreshing: false });
  }
}

/**
 * Something outside the pickers made the catalogs stale.
 *
 * - `settings` — an agent-settings or API-profile save: the daemon has dropped
 *   the previous configuration's lists, so must the tab. Mounted pickers re-read
 *   now (bypassing tab caches); every other entry forgets its list, so the next
 *   picker loads afresh instead of showing the old configuration's as current.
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
  subscribedToSettings = false;
}

export interface ModelCatalog<T> extends ModelCatalogSnapshot<T> {
  refresh: () => Promise<void>;
  /** Re-read in the background (the dropdown opened); rate-limited and shared. */
  revalidate: () => void;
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
    // Mount: load if cold, else revalidate in the background (shared, rate-limited).
    void revalidate(entryFor(key, spec));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const refresh = useCallback(() => refreshEntry(entryFor(key, spec)), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const revalidateNow = useCallback(() => void revalidate(entryFor(key, spec)), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...snapshot, refresh, revalidate: revalidateNow };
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
