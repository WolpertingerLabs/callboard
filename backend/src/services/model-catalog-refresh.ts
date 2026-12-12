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
 * If a catalog ever becomes per-profile, the refresh must take the profile too.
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
import { forceRefreshSdkInfo, getSdkInfoSnapshot } from "./sdk-info.js";
import { forceRefreshCodexModels, getCodexCatalogStatus } from "./codex-models.js";
import { forceRefreshOpenRouterModels, getOpenRouterCatalogStatus } from "./openrouter-models.js";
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
  /** For `pi`: whose models the picker shows. Only `"openrouter"` adds the overlay refresh. Validated by the route. */
  piProviderId?: string;
}

const lastRefreshAt = new Map<ModelCatalogProvider, number>();
const inFlight = new Map<ModelCatalogProvider, Promise<CatalogStatus>>();

/** pi's OpenRouter overlay endpoint, resolved as the pi models route does. */
function piBaseUrl(): string {
  try {
    return resolveEffectiveSettings({ kind: "new-chat", provider: "pi" }).piBaseUrl?.trim() || DEFAULT_PI_BASE_URL;
  } catch {
    return DEFAULT_PI_BASE_URL;
  }
}

function claudeStatus(): CatalogStatus {
  const info = getSdkInfoSnapshot();
  return { ...(info?.modelsFetchedAt !== undefined && { fetchedAt: info.modelsFetchedAt }), refreshFailed: info ? info.ok === false : false };
}

function piStatus(piProviderId?: string): CatalogStatus {
  const pi = getPiCatalogStatus();
  if (piProviderId !== "openrouter") return pi;
  const overlay = getOpenRouterCatalogStatus(piBaseUrl());
  return { ...pi, refreshFailed: pi.refreshFailed || overlay.refreshFailed };
}

/** The status each provider's model-list response reports, without fetching. */
export function currentCatalogStatus(provider: ModelCatalogProvider, opts: RefreshOptions = {}): CatalogStatus {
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
  switch (provider) {
    case "claude-code":
      await forceRefreshSdkInfo();
      return claudeStatus();
    case "codex":
      return forceRefreshCodexModels();
    case "openrouter":
      return forceRefreshOpenRouterModels();
    case "pi": {
      // The overlay is refreshed whenever pi is: the throttle is per provider,
      // not per pi provider id, and the overlay is one small cache.
      const [pi] = await Promise.all([forceRevalidatePiCatalog(), forceRefreshOpenRouterModels(piBaseUrl())]);
      return opts.piProviderId === "openrouter" ? piStatus("openrouter") : pi;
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
  const shared = inFlight.get(provider);
  if (shared) {
    const status = await shared;
    // The shared run may not have reported the overlay this caller asked about.
    const view = provider === "pi" ? piStatus(opts.piProviderId) : status;
    return { provider, refreshed: false, ok: !view.refreshFailed, ...(view.fetchedAt !== undefined && { fetchedAt: view.fetchedAt }) };
  }

  const now = Date.now();
  const last = lastRefreshAt.get(provider) ?? 0;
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

  lastRefreshAt.set(provider, now);
  const run = withTimeout(
    provider,
    runRefresh(provider, opts).catch((err: unknown) => {
      // Every service is contracted never to reject; this is the backstop.
      log.error(`${provider} model catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ...currentCatalogStatus(provider, opts), refreshFailed: true };
    }),
    opts,
  ).finally(() => {
    if (inFlight.get(provider) === run) inFlight.delete(provider);
  });
  inFlight.set(provider, run);
  const status = await run;
  return { provider, refreshed: true, ok: !status.refreshFailed, ...(status.fetchedAt !== undefined && { fetchedAt: status.fetchedAt }) };
}

/**
 * Refresh every catalog — the engine card's Recheck, where a binary or login
 * change is exactly when catalogs go stale. Through {@link refreshModelCatalog},
 * so it is throttled and single-flighted with the pickers' button: a press
 * right after a Recheck joins or is served its result. Fire-and-forget at the
 * call site; never rejects.
 *
 * Claude is included for the picker's bookkeeping, but its fetch joins the one
 * `resetEngineProbeCaches` has already started rather than spawning a second.
 */
export async function refreshAllModelCatalogs(): Promise<void> {
  await Promise.all(MODEL_CATALOG_PROVIDERS.map((p) => refreshModelCatalog(p)));
}

onEngineRecheck(() => {
  refreshAllModelCatalogs().catch((err: unknown) =>
    log.warn(`model catalog refresh after Recheck failed: ${err instanceof Error ? err.message : String(err)}`),
  );
});

/** Test seam: forget the interval and any in-flight refreshes. */
export function resetModelCatalogRefreshForTesting(): void {
  lastRefreshAt.clear();
  inFlight.clear();
}
