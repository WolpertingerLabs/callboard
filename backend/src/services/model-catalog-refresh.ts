/**
 * Model catalog refresh — the model pickers' "Refresh list" and the engine
 * card's Recheck, for every provider's catalog at once.
 *
 * Each catalog already keeps itself current on its own schedule (Codex,
 * OpenRouter and pi on a TTL; Claude when settings change). This module is the
 * *explicit* path: a user who has just upgraded a CLI, logged in, or read about
 * a new model wants the list re-fetched now, not within the hour.
 *
 * ## Scope: whose settings a refresh runs with
 *
 * None of these catalogs is keyed per API profile. Each is one shared cache,
 * fetched as `background` work — `resolveEffectiveSettings({ kind:
 * "background" })`, i.e. each provider's *active* profile — inside its own
 * service (`sdk-info.ts`, `codex-models.ts`, `openrouter-models.ts`); pi's
 * catalog runtime holds no credentials at all, and its OpenRouter overlay is
 * keyed by endpoint (`piBaseUrl`, resolved here exactly as `GET /api/pi/models`
 * resolves it). A refresh therefore re-runs the very fetch that populated the
 * cache, with the same scope: it reads no settings the cache did not already
 * read, caches nothing new, and no profile's credentials reach another's fetch.
 *
 * The exception is a list for one OpenRouter key (`openrouter-key-models.ts`):
 * the route resolves the engine and profile the picker names and passes that
 * source as `list`. Its throttle is per key and URL, so two profiles sharing a
 * key share it, and one profile's press never throttles another's.
 *
 * ## Cost controls
 *
 * Refreshing spawns processes (`codex debug models`, an Agent SDK query) and
 * fetches ~690KB from OpenRouter, so:
 *
 * - **Single-flight** per provider: a press while a refresh is running joins it
 *   (and the services below join their own in-flight fetches too).
 * - **Minimum interval** of {@link MIN_MODEL_REFRESH_INTERVAL_MS}: inside it the
 *   current status comes back with `refreshed: false`, which the picker shows
 *   as "checked moments ago". Coalescing, not a 429 — the same call
 *   `refreshEngineStatuses` makes, for the same reason. A Recheck counts, so a
 *   picker press right after one is served its fresh result.
 * - **Timeouts**: each service bounds its own fetch; {@link OVERALL_TIMEOUT_MS}
 *   bounds the response on top, so a wedged fetch cannot hang the request.
 * - **Failure keeps the list**: each service carries its previous list forward
 *   on a failed forced refresh and reports `refreshFailed`. The reason stays in
 *   the server log; nothing about it is returned.
 */
import { forceRefreshSdkInfo, getSdkInfoAsync, getSdkInfoSnapshot, type SdkInfoCache } from "./sdk-info.js";
import { forceRefreshCodexModels, getCodexCatalogStatus } from "./codex-models.js";
import { forceRefreshOpenRouterModels, getOpenRouterCatalogStatus, isOpenRouterInUse, openRouterUtilityModelsUrl } from "./openrouter-models.js";
import { keyListIdentity } from "./openrouter-key-models.js";
import type { OpenRouterModelSource } from "./openrouter-model-source.js";
import { forceRefreshSurface, getSurfaceStatus } from "./openrouter-surface-models.js";
import { forceRevalidatePiCatalog, getPiCatalogStatus } from "../agents/adapters/pi/modelCatalog.js";
import { resolveEffectiveSettings } from "./effective-settings.js";
import { onEngineRecheck } from "./engine-status.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("model-catalog-refresh");

export const MODEL_CATALOG_PROVIDERS = ["claude-code", "codex", "openrouter", "pi"] as const;
export type ModelCatalogProvider = (typeof MODEL_CATALOG_PROVIDERS)[number];

/** How long after a real refresh another one is served from the current state instead. */
export const MIN_MODEL_REFRESH_INTERVAL_MS = 10_000;

/** Ceiling on one refresh response, above each service's own fetch timeout. */
export const OVERALL_TIMEOUT_MS = 45_000;

/** pi's default OpenRouter API root — matches `GET /api/pi/models`. */
const DEFAULT_PI_BASE_URL = "https://openrouter.ai/api/v1";

export interface CatalogStatus {
  /** When the list was last fetched successfully. Absent ⇒ never, in this configuration. */
  fetchedAt?: number;
  /** The most recent attempt failed; the list is carried forward or a fallback. */
  refreshFailed: boolean;
}

/** What `POST /api/models/refresh` answers with. */
export interface ModelCatalogRefreshResult {
  provider: ModelCatalogProvider;
  /** Did this call start a fetch, or join / get throttled onto an existing one? */
  refreshed: boolean;
  /** False when the latest attempt failed; the list is the previous one. */
  ok: boolean;
  fetchedAt?: number;
  /** When `refreshed` is false because of the interval, roughly how long until a fetch would run. */
  retryAfterMs?: number;
}

export interface RefreshOptions {
  /**
   * For `pi`: whose models the picker shows. Only `"openrouter"` refreshes
   * the OpenRouter overlay — no other pi provider shows it. Validated by the route.
   */
  piProviderId?: string;
  /**
   * For `openrouter` and for `pi` on openrouter: the key and host whose list to
   * refresh (`null` ⇒ the settings can't be read). Omitted ⇒ the public list.
   */
  list?: OpenRouterModelSource | null;
}

/**
 * Throttle / single-flight key. pi with the overlay is its own key: a press on
 * an `anthropic` pi picker refreshes no overlay, and must not throttle a press
 * on an `openrouter` one that would.
 */
type RefreshKey = string; // a ModelCatalogProvider, "pi+overlay", or `${provider}|<list identity>`; never logged

const lastRefreshAt = new Map<RefreshKey, number>();
const inFlight = new Map<RefreshKey, Promise<CatalogStatus>>();

function keyFor(provider: ModelCatalogProvider, opts: RefreshOptions): RefreshKey {
  if (opts.list !== undefined) return `${provider}|${opts.list ? keyListIdentity(opts.list) : "unknown"}`;
  return provider === "pi" && opts.piProviderId === "openrouter" ? "pi+overlay" : provider;
}

/**
 * pi's OpenRouter overlay endpoint, resolved as the pi models route does — and
 * like it, refusing when the settings cannot be read (null). Falling back to
 * the default gateway there would fetch from a host the user may have routed
 * away from.
 */
function piBaseUrl(): string | null {
  try {
    return resolveEffectiveSettings({ kind: "new-chat", provider: "pi" }).piBaseUrl?.trim() || DEFAULT_PI_BASE_URL;
  } catch {
    return null;
  }
}

function sdkStatus(info: SdkInfoCache | null): CatalogStatus {
  return { ...(info?.modelsFetchedAt !== undefined && { fetchedAt: info.modelsFetchedAt }), refreshFailed: info ? info.ok === false : false };
}

/** Claude's status right now. A cold cache (a fetch still running) is neither fresh nor failed. */
function claudeStatus(): CatalogStatus {
  return sdkStatus(getSdkInfoSnapshot());
}

/**
 * pi's overlay endpoint is the utility catalog's own URL (the default
 * gateway): one list, so one fetch. Refreshing the overlay is then refreshing
 * the utility catalog — through its throttle and in-flight share, so an
 * OpenRouter press and a pi press inside one window fetch it once — and the
 * utility fetch's success fills the overlay's cache.
 */
function overlayIsUtility(base: string): boolean {
  return `${base.replace(/\/+$/, "")}/models` === openRouterUtilityModelsUrl();
}

function piStatus(piProviderId?: string): CatalogStatus {
  const pi = getPiCatalogStatus();
  if (piProviderId !== "openrouter") return pi;
  const base = piBaseUrl();
  if (base === null) return { ...pi, refreshFailed: true };
  // Shared URL: the last attempt at the shared list is the utility catalog's.
  const overlay = overlayIsUtility(base) ? getOpenRouterCatalogStatus() : getOpenRouterCatalogStatus(base);
  return { ...pi, refreshFailed: pi.refreshFailed || overlay.refreshFailed };
}

/** A key's list status, with pi's own catalog's when pi shows it. */
function listStatus(provider: ModelCatalogProvider, { fetchedAt, refreshFailed }: CatalogStatus): CatalogStatus {
  return { ...(fetchedAt !== undefined && { fetchedAt }), refreshFailed: refreshFailed || (provider === "pi" && getPiCatalogStatus().refreshFailed) };
}

/** The status each provider's model-list response reports, without fetching. */
export function currentCatalogStatus(provider: ModelCatalogProvider, opts: RefreshOptions = {}): CatalogStatus {
  if (opts.list !== undefined) return listStatus(provider, getSurfaceStatus(opts.list));
  switch (provider) {
    case "claude-code":
      return claudeStatus();
    case "codex":
      return getCodexCatalogStatus();
    case "openrouter":
      return getOpenRouterCatalogStatus();
    case "pi":
      return piStatus(opts.piProviderId);
  }
}

async function runRefresh(provider: ModelCatalogProvider, opts: RefreshOptions): Promise<CatalogStatus> {
  if (opts.list !== undefined) {
    if (provider !== "pi") return forceRefreshSurface(opts.list);
    // pi's picker shows the same list as OpenRouter's for this key and host: one
    // fetch, through that throttle, as the public overlay does below.
    const [shared] = await Promise.all([refreshModelCatalog("openrouter", { list: opts.list }), forceRevalidatePiCatalog()]);
    return listStatus(provider, { fetchedAt: shared.fetchedAt, refreshFailed: !shared.ok });
  }
  switch (provider) {
    case "claude-code":
      await forceRefreshSdkInfo();
      // The current answer, not the fetch awaited: a settings save may have
      // replaced it. Waits for the replacement rather than reporting success
      // over an empty cache.
      return sdkStatus(await getSdkInfoAsync());
    case "codex":
      return forceRefreshCodexModels();
    case "openrouter":
      return forceRefreshOpenRouterModels();
    case "pi": {
      if (opts.piProviderId !== "openrouter") return forceRevalidatePiCatalog();
      const base = piBaseUrl();
      // Unreadable settings: refresh pi's own catalog, fetch no overlay.
      let overlay: Promise<unknown> = Promise.resolve();
      if (base !== null) overlay = overlayIsUtility(base) ? refreshModelCatalog("openrouter") : forceRefreshOpenRouterModels(base);
      await Promise.all([forceRevalidatePiCatalog(), overlay]);
      return piStatus("openrouter");
    }
  }
}

function withTimeout(provider: ModelCatalogProvider, run: Promise<CatalogStatus>, opts: RefreshOptions): Promise<CatalogStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CatalogStatus>((resolve) => {
    timer = setTimeout(() => {
      log.warn(`${provider} model catalog refresh still running after ${OVERALL_TIMEOUT_MS / 1000}s; answering with the current list`);
      resolve({ ...currentCatalogStatus(provider, opts), refreshFailed: true });
    }, OVERALL_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Re-fetch one provider's catalog now, subject to the single-flight and the
 * minimum interval. Never rejects.
 */
export async function refreshModelCatalog(provider: ModelCatalogProvider, opts: RefreshOptions = {}): Promise<ModelCatalogRefreshResult> {
  const key = keyFor(provider, opts);
  const shared = inFlight.get(key);
  if (shared) {
    const status = await shared;
    return { provider, refreshed: false, ok: !status.refreshFailed, ...(status.fetchedAt !== undefined && { fetchedAt: status.fetchedAt }) };
  }

  const now = Date.now();
  const last = lastRefreshAt.get(key) ?? 0;
  if (last > 0 && now - last < MIN_MODEL_REFRESH_INTERVAL_MS) {
    const status = currentCatalogStatus(provider, opts);
    return {
      provider,
      refreshed: false,
      ok: !status.refreshFailed,
      ...(status.fetchedAt !== undefined && { fetchedAt: status.fetchedAt }),
      retryAfterMs: MIN_MODEL_REFRESH_INTERVAL_MS - (now - last),
    };
  }

  // Keys can name a (key, host) pair, so drop the ones past their window rather than keep one per key ever used.
  for (const [old, at] of lastRefreshAt) if (now - at >= MIN_MODEL_REFRESH_INTERVAL_MS) lastRefreshAt.delete(old);
  lastRefreshAt.set(key, now);
  const run = withTimeout(
    provider,
    runRefresh(provider, opts).catch((err: unknown) => {
      // Every service is contracted never to reject; this is the backstop.
      log.error(`${provider} model catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ...currentCatalogStatus(provider, opts), refreshFailed: true };
    }),
    opts,
  ).finally(() => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  });
  inFlight.set(key, run);
  const status = await run;
  return { provider, refreshed: true, ok: !status.refreshFailed, ...(status.fetchedAt !== undefined && { fetchedAt: status.fetchedAt }) };
}

/**
 * The pi provider a Recheck should refresh, or null when pi is not in use —
 * nothing in Settings names a pi provider, model, key or endpoint. pi's own
 * revalidation is a network fetch, and the OpenRouter overlay ~690KB, so a
 * user who never touches pi pays for neither. Unreadable settings: not in use.
 */
function piRecheckProvider(): string | null {
  try {
    const s = resolveEffectiveSettings({ kind: "background" });
    const used = [s.piProviderId, s.piModel, s.piApiKey, s.piBaseUrl].some((v) => typeof v === "string" && v.trim().length > 0);
    return used ? s.piProviderId?.trim() || "openrouter" : null;
  } catch {
    return null;
  }
}

/**
 * Refresh the catalogs a Recheck can have made stale — a binary or login
 * change is exactly when they go stale. Through {@link refreshModelCatalog}, so
 * it is throttled and single-flighted with the pickers' button: a press right
 * after a Recheck joins or is served its result. Fire-and-forget at the call
 * site; never rejects.
 *
 * - Claude and Codex always: they are the binaries a Recheck looks for.
 *   Claude's joins the fetch `resetEngineProbeCaches` has already started.
 * - OpenRouter only when it is in use (`isOpenRouterInUse`, the same gate as
 *   its hourly refresh), pi only when pi is.
 * - pi's overlay only for the `openrouter` pi provider; at the utility
 *   catalog's URL it *is* the utility refresh (joined, or served inside its
 *   window), so the list is fetched once and pi is never stamped refreshed
 *   for a fetch that did not happen.
 */
export async function refreshAllModelCatalogs(): Promise<void> {
  const openRouter = isOpenRouterInUse();
  const piProvider = piRecheckProvider();
  const runs: Array<Promise<unknown>> = [refreshModelCatalog("claude-code"), refreshModelCatalog("codex")];
  if (openRouter) runs.push(refreshModelCatalog("openrouter"));
  // After OpenRouter's, so a shared-URL overlay joins that fetch rather than starting its own.
  if (piProvider) runs.push(refreshModelCatalog("pi", { piProviderId: piProvider }));
  await Promise.all(runs);
}

onEngineRecheck(() => {
  refreshAllModelCatalogs().catch((err: unknown) =>
    log.warn(`model catalog refresh after Recheck failed: ${err instanceof Error ? err.message : String(err)}`),
  );
});

/** Test seam: how many refreshes the interval still remembers. */
export function throttleEntriesForTesting(): number {
  return lastRefreshAt.size;
}

/** Test seam: forget the interval and any in-flight refreshes. */
export function resetModelCatalogRefreshForTesting(): void {
  lastRefreshAt.clear();
  inFlight.clear();
}
