import { openRouterBaseSlug, type OpenRouterModelInfo } from "shared";
/**
 * pi model catalog — what models the configured provider will route to.
 *
 * ## Offline, unlike the retired ACP and Cline adapters
 *
 * The retired ACP adapter's catalog had to *harvest* models from real chats, so
 * a vendor the user had never run reported an empty list. The retired Cline adapter's
 * catalog could ask the SDK but some providers fetched a live catalog, so it
 * cached and tolerated failure.
 *
 * pi needs neither workaround. `ModelRuntime.create({ allowModelNetwork: false })`
 * answers from a catalog shipped in the package — over a thousand models across
 * all providers and several hundred of them OpenRouter's (pi 1.10.0: 1,693 and
 * 412; 1.6.1: 1,696 and 412; 1.5.2: 1,643 and 403; 0.85.1: 1,354 and 366; the spike, on an older pi,
 * counted 1,157 and 307), with the network
 * explicitly disabled. A user who has never run a pi chat still gets a fully
 * populated picker, and no model lookup can hang on a provider being down.
 * (One lookup may *wait*, boundedly: a turn on an OpenRouter model newer than
 * that catalog, which needs live prices to be billed — see
 * {@link resolvePiModelForRun}.)
 *
 * ## The catalog is not frozen, and this used to assume it was
 *
 * An earlier version of this comment argued the cache below could never go
 * stale in a way that matters, because "the only thing that would change it is
 * a pi upgrade, which is a restart". That is wrong twice over. `ModelRegistry`
 * exposes `refresh()` precisely so the catalog *can* be reloaded in-process,
 * and pi keeps a mutable `models-store.json` next to `models.json` that it
 * rewrites whenever a credential changes — `setRuntimeApiKey` calls
 * `refresh({ allowNetwork })` internally, so every pi turn that carries an API
 * key already updates the store on disk. The daemon was therefore holding a
 * boot-time list while actively refreshing a newer one beside it.
 *
 * So the catalog is now re-read on a TTL, and the refresh is pi's own: a
 * bounded `runtime.refresh({ allowNetwork: true })` in the background. Reads
 * never wait on it — a stale list is served while it runs, exactly as the
 * original "a model picker is not worth a network stall" instinct wanted.
 * No timer is needed here, unlike the OpenRouter catalog: every consumer of
 * this module is async and can await, so a read is always available to carry
 * the refresh.
 *
 * ## `getAll()`, not `getAvailable()`
 *
 * `getAvailable()` filters to providers with configured auth. That is the right
 * behaviour for pi's own interactive picker and the wrong one here: callboard
 * asks for a provider's models in order to *offer* them, often before the key for
 * that provider has been entered. Filtering by auth would show an empty list to
 * exactly the user who is trying to set the provider up.
 *
 * Auth-independence is also what makes the cache sound — see {@link getPiModels}.
 *
 * @see plans/pi-adapter.md
 * @see plans/pi-spike-findings.md (§7 — the catalog is offline-queryable)
 */
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getOpenRouterCatalogStatus, getOpenRouterModelsAsync, getOpenRouterModelsSnapshot } from "../../../services/openrouter-models.js";
import { KEY_MODELS, awaitKeyList } from "../../../services/openrouter-key-models.js";
import type { OpenRouterModelSource } from "../../../services/openrouter-model-source.js";
import { keyListOutcome, publicStatus, type SurfaceCatalogStatus } from "../../../services/openrouter-surface-models.js";
import { resolvePiAgentDir } from "./optionsAdapter.js";
import { createLogger } from "../../../utils/logger.js";
import { PiModelRefusalError } from "./errors.js";

export { PiModelRefusalError };

const log = createLogger("pi-model-catalog");

/** The neutral shape `AgentQuery.supportedModels()` promises. */
export interface PiModelOption {
  value: string;
  displayName: string;
  description: string;
  reasoningEfforts?: string[];
}

/** How long a catalog read is served before the next read revalidates it. */
export const PI_CATALOG_TTL_MS = 60 * 60 * 1000;

/** How long after a *failed* refresh before a read tries again. */
export const PI_CATALOG_RETRY_MS = 60 * 1000;

/**
 * Ceiling on pi's network catalog refresh.
 *
 * pi bounds its own create-time refresh at 15s by default; `refresh()` called
 * directly takes whatever signal we hand it and is otherwise unbounded, so we
 * hand it one.
 */
const REFRESH_TIMEOUT_MS = 15_000;

/**
 * Cached per-provider views of the catalog, keyed by provider id.
 *
 * Derived state: cleared wholesale whenever the underlying runtime is
 * refreshed, because a refresh can add or drop models for any provider at once.
 */
const _cache = new Map<string, PiModelOption[]>();

/** When the catalog behind {@link _cache} was last refreshed, and whether it worked. */
let _refreshedAt = 0;
let _lastRefreshOk = true;

/**
 * When the catalog was last loaded or refreshed *successfully* — what the
 * picker's "updated … ago" reads. A failed refresh leaves pi's previous
 * snapshot in place (pi's own carry-forward), so this keeps its value.
 *
 * Nothing about this catalog depends on settings or credentials (the runtime
 * holds none), so there is no configuration change to invalidate it across;
 * only {@link clearPiModelCacheForTesting} resets it.
 */
let _lastOkAt = 0;

/** In-flight background refresh, so concurrent readers don't stack them up. */
let _refreshInFlight: Promise<void> | null = null;

/**
 * How many revalidations have been *started*.
 *
 * A test seam, and a load-bearing one: the refresh is a background job, so
 * whether a read kicked one off is not otherwise observable without racing it.
 * Counting starts rather than completions is the point — "a cold read must not
 * begin a network refresh" is the invariant, and waiting to see whether one
 * finishes would be the flaky version of that question.
 */
let _revalidations = 0;

/**
 * Bumped whenever the module is reset. A refresh that started before the bump
 * must not write its results — or its timestamp — into the state that replaced
 * it, which is how an orphaned background job would otherwise leak across a
 * test boundary in the very seam whose job is isolation.
 */
let _generation = 0;

/**
 * A bare `ModelRuntime` for catalog reads, with **no credentials**.
 *
 * Deliberately separate from the per-query runtime that `PiAgentQuery` builds.
 * That one holds a chat's API key; this one must never, because it is shared
 * across every caller and a key belongs to one chat's settings. Since this
 * runtime answers only `getAll()`, it needs no auth at all.
 */
let _catalogRuntime: Promise<ModelRuntime> | null = null;

function getCatalogRuntime(): Promise<ModelRuntime> {
  if (!_catalogRuntime) {
    const agentDir = resolvePiAgentDir();
    // Both handlers below write generation-guarded state, so they take the
    // guard too. A `create()` outliving a reset would otherwise stamp its
    // timestamp into the state that replaced it, or null a newer live promise
    // and cost a duplicate full-catalog build — the exact leak `_generation`
    // exists to stop, in the one place that was still exempt from it.
    const gen = _generation;
    _catalogRuntime = ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      // Never reach out *here*. A model picker is not worth a network stall,
      // and the bundled catalog is complete enough to carry hundreds of
      // OpenRouter models offline. Freshness is the revalidation's job.
      allowModelNetwork: false,
    }).then(
      (runtime) => {
        // The freshly-built runtime *is* a catalog read, so start the TTL clock
        // on success. Without this the first read of every process would find
        // the catalog stale and immediately revalidate over the network — a
        // cold picker paying for a refresh of data it just loaded.
        if (gen === _generation) {
          _refreshedAt = Date.now();
          _lastRefreshOk = true;
          _lastOkAt = _refreshedAt;
        }
        return runtime;
      },
      (err: unknown) => {
        // Drop the rejected promise so the next read can retry. Holding it
        // would make one bad create permanent for the process, which is the
        // opposite of what a module that advertises "re-read on a TTL" should
        // do — and it would leave the clock reading "fresh success" forever.
        if (gen === _generation) _catalogRuntime = null;
        throw err;
      },
    );
  }
  return _catalogRuntime;
}

/**
 * pi's own "may I use the network" rule, read the same way pi reads it.
 *
 * `ModelRuntime` captures `process.env.PI_OFFLINE === undefined` at create time
 * and uses it as the default for every refresh. Re-deriving it per call rather
 * than caching it keeps a test — or an operator — able to flip it without
 * rebuilding the runtime.
 */
function isPiNetworkAllowed(): boolean {
  return process.env.PI_OFFLINE === undefined;
}

/** True while the catalog may be served without revalidating. */
function isCatalogFresh(): boolean {
  if (_refreshedAt === 0) return false;
  return Date.now() - _refreshedAt < (_lastRefreshOk ? PI_CATALOG_TTL_MS : PI_CATALOG_RETRY_MS);
}

/**
 * Revalidate the catalog from pi's own sources, in the background.
 *
 * Deliberately *not* awaited by readers. The first read of a cold process is
 * answered from the package's bundled catalog — over a thousand models
 * offline — and the network refresh lands behind it. A
 * picker that is instantly populated and current a moment later beats one that
 * blocks on a provider being slow.
 *
 * Never rejects: a failed or partial refresh leaves the previous catalog in
 * place and only shortens the window until the next attempt — which requires
 * *reading* what `refresh` resolved, since it reports failure in its return
 * value rather than by throwing.
 */
function revalidateCatalog(): Promise<void> {
  if (_refreshInFlight) return _refreshInFlight;
  _revalidations++;
  const gen = _generation;

  const job = (async () => {
    // Suspend before touching anything. An async IIFE runs synchronously up to
    // its first `await`, so a synchronous throw below would reach the `finally`
    // — nulling `_refreshInFlight` — *before* the assignment underneath this
    // block completed, stranding it non-null and freezing the catalog forever.
    // That is precisely the failure #373 existed to kill, so close it
    // structurally rather than relying on today's call order.
    await Promise.resolve();
    try {
      const runtime = await getCatalogRuntime();
      // `allowNetwork` must be computed, not hardcoded `true`. pi's own switch
      // for "never touch the network" is the PI_OFFLINE env var, and `refresh`
      // treats an explicit `allowNetwork` as an override — so passing `true`
      // unconditionally would quietly defeat a user who air-gapped pi on
      // purpose. Mirror pi's rule instead of overriding it.
      const result = await runtime.refresh({ allowNetwork: isPiNetworkAllowed(), signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) });
      if (gen !== _generation) return;

      // The result must be *read*, not merely awaited. `refresh` reports
      // failure by resolving `{ aborted, errors }` — pi-ai collects every
      // per-provider error into that map instead of throwing — so the `catch`
      // below never sees the failures that actually happen. Treating a resolved
      // promise as success would bank a 15s timeout that fetched nothing as a
      // full hour of freshness, and make the retry window dead code.
      //
      // `errors` is per-provider, so one permanently broken provider — a
      // revoked OAuth credential, say — keeps this false while the other ~29
      // refresh fine, and every picker open past the retry window tries again
      // for something only a re-login will fix. That is deliberate and bounded:
      // revalidation is read-driven, not on a timer, so an idle daemon does
      // nothing, and the alternative (`!result.aborted` alone) would score a
      // refresh where *every* provider failed as a full hour of success. If the
      // log noise ever becomes the bigger problem, that is the knob.
      _lastRefreshOk = !result.aborted && result.errors.size === 0;
      if (_lastRefreshOk) _lastOkAt = Date.now();

      // The derived views are dropped either way: `refresh` updates the
      // runtime's snapshot even on a partial pass, so keeping them risks the
      // picker disagreeing with what a turn would actually resolve.
      _cache.clear();
      if (_lastRefreshOk) log.debug("pi model catalog refreshed");
      else log.warn(`pi model catalog refresh incomplete (aborted=${result.aborted}, providers with errors=${result.errors.size})`);
    } catch (err) {
      if (gen !== _generation) return;
      _lastRefreshOk = false;
      log.warn(`could not refresh the pi model catalog: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // A generation bump means a reset replaced us; it owns this state now.
      if (gen === _generation) {
        _refreshedAt = Date.now();
        _refreshInFlight = null;
      }
    }
  })();

  _refreshInFlight = job;
  return job;
}

/** What the model-list endpoints report about the pi catalog alongside it. */
export interface PiCatalogStatus {
  fetchedAt?: number;
  refreshFailed: boolean;
}

/** Status of the catalog right now. Starts nothing. */
export function getPiCatalogStatus(): PiCatalogStatus {
  return { ...(_lastOkAt > 0 && { fetchedAt: _lastOkAt }), refreshFailed: !_lastRefreshOk };
}

/**
 * Revalidate now and wait for it — the picker's "Refresh list" and the engine
 * card's Recheck. Joins a revalidation already in flight. Never rejects; a
 * failure keeps pi's previous snapshot and is reported in the status. Builds
 * the runtime first if it is cold, since the build itself is a catalog read.
 */
export async function forceRevalidatePiCatalog(): Promise<PiCatalogStatus> {
  try {
    await getCatalogRuntime();
  } catch (err) {
    log.warn(`could not load the pi model catalog: ${err instanceof Error ? err.message : String(err)}`);
    _lastRefreshOk = false;
    return getPiCatalogStatus();
  }
  await revalidateCatalog();
  return getPiCatalogStatus();
}

/** Kick a revalidation if the catalog has aged out, without waiting for it. */
function revalidateIfStale(): void {
  if (!isCatalogFresh()) void revalidateCatalog();
}

/** Provider ids pi ships models for, from the bundled catalog. */
export async function listPiProviderIds(): Promise<string[]> {
  try {
    const runtime = await getCatalogRuntime();
    revalidateIfStale();
    return [...new Set(runtime.getModels().map((m) => m.provider))].sort();
  } catch (err) {
    log.warn(`could not list pi providers: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Merge Callboard's live OpenRouter catalog onto pi's bundled provider models
 * when the provider is `"openrouter"`.
 *
 * ## pi refreshes OpenRouter only partly, and not on the picker's schedule
 *
 * Up to 0.85.1 pi never refreshed OpenRouter at all: `openrouterProvider()`
 * supplies no `fetchModels`, so the list was exactly what shipped in the
 * package. pi 1.x changed that one layer up — `ModelRuntime.create()` wraps
 * the provider in `withPersonalizedCatalog`, so a *network* refresh merges
 * pi.dev's published OpenRouter catalog (when newer than the bundled one) and
 * then, if the runtime holds a key, narrows it to that key's models and prices
 * from OpenRouter's `GET /models/user`. The result is saved to
 * `models-store.json` and replaces the bundled list from then on, offline too.
 *
 * Which refresh runs depends on the path:
 *
 * - **A keyed turn** (`PiAgentQuery.buildRuntime`) refreshes inside
 *   `setRuntimeApiKey`, bounded by `MODEL_REFRESH_TIMEOUT_MS`, and gets the
 *   personalized list.
 * - **A keyless turn** never refreshes: that runtime is built with
 *   `allowModelNetwork: false` and nothing else asks. It sees the bundled
 *   list, or whatever was last saved to the store.
 * - **The picker** (this module's credential-free runtime) refreshes in the
 *   background on its own TTL with no key, so it can only pick up pi.dev's
 *   catalog — and `PI_OFFLINE` stops even that.
 *
 * All three share one `models-store.json` (callboard's pi agent dir), so the
 * last refresh wins: after a keyed turn, the picker and keyless turns read
 * that key's narrowed list until the picker's next keyless refresh overwrites
 * it. The overlay below re-adds whatever the narrowing dropped, so the picker
 * loses nothing.
 *
 * So pi's list still lags OpenRouter: by pi.dev's publishing cadence at best,
 * by the installed package at worst (offline, or before any keyed turn). On
 * 2026-10-31, against 0.85.1, OpenRouter listed 386 tool-calling models and
 * **81 of them** were missing from pi's list, including current flagships.
 * Callboard already warms an hourly-refreshed catalog of OpenRouter's
 * tool-calling models, so overlaying its ids onto pi's list still closes the
 * gap: fresh models appear in the picker within an hour of release, and the
 * pi-provided ones are never dropped.
 *
 * A model that only exists in the overlay is not in pi's catalog either, so
 * `ModelRegistry.find()` cannot resolve it — {@link findPiModel} synthesizes a
 * definition rather than let the turn silently fall back to pi's default.
 *
 * The overlay is applied *after* the cache lookup, not stored with the cached
 * entry. This keeps the cache coherent with pi's own data (whose TTL is
 * independent) while letting the overlay refresh at the OpenRouter cache's
 * cadence.
 *
 * ## Snapshot, not `getOpenRouterModelsAsync`
 *
 * The async accessor *awaits* a re-fetch whenever the OpenRouter catalog is
 * cold or past its TTL, bounded at 30s — and its periodic background refresh
 * is gated on callboard's *own* OpenRouter settings, which a pi user routing
 * through pi's `auth.json` has never filled in. Awaiting it would put a network
 * round trip on the picker's path once an hour for exactly that user, undoing
 * this module's whole "no model lookup can hang on a provider being down"
 * premise. The snapshot answers from memory, never throws, and kicks the
 * refresh in the background — the same stale-while-revalidate trade this file
 * already makes for pi's own catalog.
 *
 * That trade is the *picker's*, and only the picker's. A turn that is about to
 * call OpenRouter anyway takes the opposite one — see
 * {@link resolvePiModelForRun} — because there a cold snapshot is not a
 * slightly stale list but a $0 cost recorded against real spend.
 */
function overlayOpenRouterModels(options: PiModelOption[], baseUrl = "https://openrouter.ai/api/v1"): PiModelOption[] {
  const orModels = getOpenRouterModelsSnapshot(baseUrl);
  if (orModels.length === 0) return options;
  const piIds = new Set(options.map((o) => o.value));
  const extras = orModels.filter((m) => !piIds.has(m.id)).map(overlayOption);
  if (extras.length === 0) return options;
  return [...options, ...extras].sort((a, b) => a.value.localeCompare(b.value));
}

function overlayOption(m: OpenRouterModelInfo): PiModelOption {
  return { value: m.id, displayName: m.name || m.id, description: "" };
}

/**
 * Models for one provider, cached after the first successful lookup.
 *
 * Only *successful, non-empty* lookups are cached: caching an empty list would
 * pin a transient failure for the life of the process, and the next call is
 * cheap. An empty list is the honest answer to "we could not read the catalog",
 * and every model field in callboard accepts free text anyway — exactly as the
 * Codex selector already does for slugs newer than its catalog.
 *
 * When the provider is `"openrouter"`, the cached pi list is overlaid with
 * Callboard's live OpenRouter catalog — pi's own OpenRouter list lags
 * OpenRouter, and this module's keyless refresh moves it only as far as
 * pi.dev's catalog. See {@link overlayOpenRouterModels}.
 */
export async function getPiModels(providerId: string, baseUrl = "https://openrouter.ai/api/v1"): Promise<PiModelOption[]> {
  const options = await piCatalogOptions(providerId);
  if (!options) return [];
  return providerId.trim() === "openrouter" ? overlayOpenRouterModels(options, baseUrl) : options;
}

/**
 * The `openrouter` provider's models for one pi API profile's key, plus which
 * list that is.
 *
 * - **The key's list is known**: exactly its models. pi's entry describes each
 *   one it has; ids only pi lists are dropped, since pi's own catalog may have
 *   been narrowed to *another* key by that key's last turn (see
 *   {@link overlayOpenRouterModels} on the shared `models-store.json`).
 * - **It isn't**: {@link getPiModels}' answer, labelled public.
 *
 * Unlike {@link getPiModels} this may wait for the key's list, but only within
 * `awaitKeyList`'s bound; past it the answer is the labelled public list, and
 * the fetch goes on for the next read. `null` ⇒ the settings can't be read, so
 * only pi's bundled list is offered and nothing is fetched.
 */
export async function getPiModelsForKey(source: OpenRouterModelSource | null): Promise<{ models: PiModelOption[] } & SurfaceCatalogStatus> {
  if (!source) return { models: (await piCatalogOptions("openrouter")) ?? [], refreshFailed: true };
  const [piOptions, known] = await Promise.all([
    piCatalogOptions("openrouter"),
    source.apiKey ? awaitKeyList({ ...source, apiKey: source.apiKey }, KEY_MODELS) : undefined,
  ]);
  const options = piOptions ?? [];
  const outcome = known === undefined ? { listReason: "no-key" as const } : keyListOutcome(known);
  if ("items" in outcome) {
    const byId = new Map(options.map((o) => [o.value, o]));
    const models = outcome.items.map((m) => byId.get(m.id) ?? overlayOption(m));
    return { models, ...outcome.status };
  }
  const models = overlayOpenRouterModels(options, source.baseUrl);
  return { models, ...publicStatus(getOpenRouterCatalogStatus(source.baseUrl), outcome.listReason) };
}

/** pi's own list for one provider, cached, without the OpenRouter overlay. Null when pi's catalog can't be read. */
async function piCatalogOptions(providerId: string): Promise<PiModelOption[] | null> {
  const id = providerId.trim();
  if (!id) return [];

  try {
    // The runtime comes first even on a cache hit, and the order is
    // load-bearing: building it starts the TTL clock, so checking staleness
    // beforehand would find `_refreshedAt === 0` on every cold read and kick a
    // refresh of a catalog that was loaded microseconds earlier. After the
    // first call this is an already-resolved promise.
    const runtime = await getCatalogRuntime();

    // Stale-while-revalidate: answer from the cached view, and let the refresh
    // land for whoever asks next. Ahead of the cache hit so a warm entry still
    // ages out — otherwise a provider that is polled steadily would pin its own
    // list forever, which is the bug this file used to have.
    revalidateIfStale();

    const cached = _cache.get(id);
    if (cached) return cached;

    const options = runtime
      .getModels(id)
      .map((model) => ({
        value: model.id,
        displayName: model.name || model.id,
        description: describeModel(model),
        reasoningEfforts: piModelReasoningEfforts(model),
      }))
      .sort((a, b) => a.value.localeCompare(b.value));
    if (options.length > 0) _cache.set(id, options);
    return options;
  } catch (err) {
    log.warn(`could not list models for pi provider "${id}": ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * pi's own fallbacks for a model definition that omits these — see
 * `core/provider-composer.ts`, which applies exactly these numbers when a
 * user-defined model leaves them out. Reused rather than reinvented so a
 * synthesized model is underspecified in the way pi already expects.
 *
 * `contextWindow` cannot simply be left at zero: pi compacts as soon as
 * `contextTokens > contextWindow - reserveTokens`, so a zero window would
 * compact the very first turn. `maxTokens` *can* — every consumer guards on
 * `maxTokens > 0` and omits the request field otherwise, which is the honest
 * "let the provider decide" — but pi's default is used here for symmetry with
 * how it treats every other underspecified model.
 */
const PI_DEFAULT_CONTEXT_WINDOW = 128_000;
const PI_DEFAULT_MAX_TOKENS = 16_384;

type PiModel = ReturnType<ModelRuntime["getModels"]>[number];

/**
 * Whether an OpenRouter per-token price can be billed at face value.
 *
 * Not every listed price is a price. OpenRouter's variable-priced routers —
 * `openrouter/pareto-code`, `typesafe/jev-router` and a few more — list
 * `prompt` and `completion` as `"-1"`, and multiplying that through would bill
 * every token at −$1,000,000 per million. A negative or non-numeric price is
 * unknown, and unknown is billed at 0 with a warning, exactly like a missing
 * one. An absent price is not an unusable one: it is how OpenRouter says a
 * model has no cache tier, so 0 is the honest answer there.
 *
 * This guards *synthesized* models only. A model pi's registry already
 * carries never reaches synthesis, and {@link withUsableCost} is what keeps a
 * negative price there from billing — pi 0.85.1 bundled `openrouter/auto` and
 * `openrouter/auto-beta` with the same "-1" multiplied into their `cost`.
 */
function isUsablePrice(price: string | undefined): boolean {
  if (price === undefined) return true;
  const n = Number(price);
  return Number.isFinite(n) && n >= 0;
}

/** True when OpenRouter lists a price for `info` that cannot be billed as-is. */
function hasUnusablePrice(info: OpenRouterModelInfo): boolean {
  return ![info.promptPrice, info.completionPrice, info.cacheReadPrice, info.cacheWritePrice].every(isUsablePrice);
}

type PiCostRates = Pick<PiModel["cost"], "input" | "output" | "cacheRead" | "cacheWrite">;

const isUsableRate = (rate: number): boolean => Number.isFinite(rate) && rate >= 0;

function hasUnusableRate(rates: PiCostRates): boolean {
  return ![rates.input, rates.output, rates.cacheRead, rates.cacheWrite].every(isUsableRate);
}

function clampRates<T extends PiCostRates>(rates: T): T {
  const clamp = (rate: number): number => (isUsableRate(rate) ? rate : 0);
  return { ...rates, input: clamp(rates.input), output: clamp(rates.output), cacheRead: clamp(rates.cacheRead), cacheWrite: clamp(rates.cacheWrite) };
}

/**
 * `model`, or a copy of it with every negative or non-finite rate billed at 0.
 *
 * pi's bundled data is generated from OpenRouter's `/models`, and the 0.85.1
 * generator multiplied through without checking: it shipped `openrouter/auto`
 * and `openrouter/auto-beta` — variable-priced routers OpenRouter lists at
 * `"-1"` — with `cost.input` and `cost.output` of −1,000,000 per million. pi's
 * `calculateCost` applies those as-is, so a 20k-in / 1k-out turn on either
 * recorded about −$21,000. The real price is unknowable up front (the router
 * picks the model), so it is unknown, billed at 0 and warned about — the same
 * answer {@link isUsablePrice} gives a synthesized model.
 *
 * pi 1.5 through 1.10 ship both routers (and 1.10's `openrouter/auto-code`) at 0
 * and bundle no negative price at all, so this
 * is now a guard rather than a live fix. It stays: a found model's price can
 * also come from `models.json`, pi.dev's catalog or a key's `/models/user`
 * prices, none of which is checked, and a regression in pi's generator would
 * bring the refunds straight back. `modelCatalog.runPath.test.ts` tests it on
 * an injected model rather than on whatever pi happens to bundle.
 *
 * A copy, not an edit: the object is pi's registry entry, shared by every
 * lookup on that runtime. A copy is accepted everywhere the original is —
 * pi's `modelsAreEqual` compares `id` and `provider` only, the session takes
 * the `model` it is handed rather than re-resolving it, and `prepareRequest`
 * spreads it before use. Tiers are clamped too, since `calculateCost` bills a
 * whole request at a matching tier's rates.
 */
function withUsableCost<M extends PiModel>(model: M): M {
  const { cost } = model;
  if (!hasUnusableRate(cost) && !(cost.tiers ?? []).some(hasUnusableRate)) return model;
  log.warn(`pi model "${model.provider}/${model.id}" carries a negative or invalid price in pi's catalog — its unpriced rates will be recorded as $0`);
  return { ...model, cost: { ...clampRates(cost), ...(cost.tiers ? { tiers: cost.tiers.map(clampRates) } : {}) } };
}

/**
 * The bundled OpenRouter model whose transport a synthesized slug should copy.
 *
 * This used to be `getModels("openrouter")[0]`, on the claim that every bundled
 * OpenRouter model agreed on `api`/`baseUrl`. They do not. pi 0.85.1 shipped two
 * dialects: 15 models on `anthropic-messages` against `https://openrouter.ai/api`
 * — exactly the plain `anthropic/…` slugs — and 351 on `openai-completions`
 * against `…/api/v1`, which is every other vendor *and* the `anthropic/…:batch`
 * variants. Index 0 sorted to `anthropic/claude-3-haiku`, so every synthesized
 * Gemini, Llama or DeepSeek slug was being sent through OpenRouter's
 * Anthropic-compatible endpoint. pi 1.5.2 keeps the split (20 / 383, the 20
 * now including `~anthropic/…-latest` aliases), as do 1.6.1 (20 / 392) and
 * 1.10.0 (23 / 389), and index 0 is still an `anthropic-messages` model.
 *
 * pi ships no rule for this, only the generated per-model data, so the choice
 * is read off that data rather than hardcoded: the majority transport among
 * bundled models from the same vendor with the same `:variant`-ness, and the
 * whole catalog's majority when the vendor is new to pi. Against today's
 * catalog that sends `anthropic/claude-opus-9` to `anthropic-messages` and
 * `google/…`, `anthropic/…:batch` and an unknown vendor to
 * `openai-completions` — what pi itself does for every bundled sibling — and a
 * pi release that moves a vendor's dialect carries its new slugs with it.
 */
function pickOpenRouterTemplate(bundled: readonly PiModel[], modelId: string): PiModel | undefined {
  const slash = modelId.indexOf("/");
  const vendor = slash > 0 ? modelId.slice(0, slash + 1) : "";
  const isVariant = modelId.includes(":");
  const siblings = vendor ? bundled.filter((m) => m.id.startsWith(vendor) && m.id.includes(":") === isVariant) : [];
  return majorityTransport(siblings.length > 0 ? siblings : bundled);
}

/** A representative of the most common `api` + `baseUrl` pair; first seen wins a tie. */
function majorityTransport(models: readonly PiModel[]): PiModel | undefined {
  const tally = new Map<string, { model: PiModel; count: number }>();
  for (const model of models) {
    const key = `${model.api}\u0000${model.baseUrl}`;
    const entry = tally.get(key);
    if (entry) entry.count++;
    else tally.set(key, { model, count: 1 });
  }
  let best: { model: PiModel; count: number } | undefined;
  for (const entry of tally.values()) if (!best || entry.count > best.count) best = entry;
  return best?.model;
}

/**
 * Build a `Model` for an OpenRouter slug pi's bundled catalog does not carry.
 *
 * Necessary because {@link overlayOpenRouterModels} puts such slugs in the
 * picker: pi's OpenRouter list is static (see that function), so *every*
 * overlaid model is unknown to `ModelRegistry.find()`, and returning
 * `undefined` for one would make `optionsAdapter.buildPiSessionOptions` drop
 * the model entirely and run the turn on pi's default — a different model,
 * silently, every time. A picker entry that runs something else is worse than
 * no entry.
 *
 * The transport — `api`, `provider`, `baseUrl` — is read off a bundled
 * OpenRouter model rather than written as literals, so a pi release that moves
 * the base URL or switches API dialect carries synthesized models with it.
 * *Which* bundled model is not arbitrary: see {@link pickOpenRouterTemplate}.
 * The rest are set explicitly, and the fields are enumerated rather than spread
 * so that a `Model` gaining a member in a pi upgrade fails the build instead of
 * silently inheriting a value that describes a different model.
 *
 * A user-set `pi.baseUrl` needs no handling here. `registerProvider(id,
 * { baseUrl })` rewrites the `baseUrl` of every model `runtime.getModels()`
 * returns — measured, for both API dialects — and `PiAgentQuery` registers it
 * before resolving the model on the same runtime, so the template already
 * carries the override.
 *
 * Notably `compat` is left off: pi *derives* it per-slug from the provider and
 * the id — `cacheControlFormat: "anthropic"` only for `anthropic/…`,
 * `supportsDeveloperRole` only for `anthropic/…` and `openai/…`,
 * `thinkingFormat: "openrouter"` throughout — and an explicit one only
 * overrides that. Copying the template's would attach one arbitrary model's
 * quirks to every synthesized slug.
 *
 * Metadata comes from callboard's OpenRouter catalog where the catalog has it.
 * pi's `cost` is USD per million tokens and OpenRouter's `pricing` USD per
 * token, so each price is the other times 10⁶: `prompt` / `completion` →
 * `input` / `output`, `input_cache_read` / `input_cache_write` → `cacheRead` /
 * `cacheWrite`. Measured against pi 0.85.1 on the 308 OpenRouter models both
 * carry (live `/models`, 2026-10-31), within pi's six-decimal rounding:
 * input+output agreed on 242, cache-write on 299, cache-read on 250. The
 * disagreements are not a unit mismatch — the mismatches inspected were
 * repricings since pi's snapshot (e.g. `openai/gpt-5.6-sol` cache-write, pi
 * 2.5 vs OpenRouter 5) — which is the argument for live prices over pi's, not
 * against the mapping. OpenRouter omits the cache fields for a model with no
 * cache tier, and 0 is then the right price — but not always: on 2 shared
 * models it omitted cache-write and on 5 cache-read where pi carries a nonzero
 * price, so a synthesized model can under-bill cached tokens. Negative prices
 * are a separate case, see {@link isUsablePrice}. And `reasoning` is
 * `supported_parameters` containing `"reasoning"`, which agreed with pi's own
 * flag on 307 of the 308.
 *
 * `input` is text-only regardless: OpenRouter's `/models` modality data is not
 * in `OpenRouterModelInfo`, and claiming vision that isn't there fails a turn,
 * while omitting vision that is there only declines to attach an image. A pi
 * upgrade that bundles the model replaces all of this with the real definition.
 */
function synthesizeOpenRouterModel(runtime: ModelRuntime, modelId: string, metadata?: OpenRouterModelInfo | null): ReturnType<ModelRegistry["find"]> {
  const template = pickOpenRouterTemplate(runtime.getModels("openrouter"), modelId);
  if (!template) return undefined;

  // A `@preset/…` suffix is configuration, not a model: its metadata is the base slug's.
  const catalogId = openRouterBaseSlug(modelId);
  const info =
    metadata === undefined ? (catalogId ? getOpenRouterModelsSnapshot("https://openrouter.ai/api/v1").find((m) => m.id === catalogId) : undefined) : metadata;
  const perMillion = (price: string | undefined): number => (price !== undefined && isUsablePrice(price) ? Number(price) * 1_000_000 : 0);

  const synthesized: NonNullable<ReturnType<ModelRegistry["find"]>> = {
    id: modelId,
    name: info?.name || modelId,
    api: template.api,
    provider: template.provider,
    baseUrl: template.baseUrl,
    reasoning: info?.supportedParameters.includes("reasoning") ?? false,
    input: ["text"],
    cost: {
      input: perMillion(info?.promptPrice),
      output: perMillion(info?.completionPrice),
      cacheRead: perMillion(info?.cacheReadPrice),
      cacheWrite: perMillion(info?.cacheWritePrice),
    },
    contextWindow: info?.contextLength ?? PI_DEFAULT_CONTEXT_WINDOW,
    maxTokens: PI_DEFAULT_MAX_TOKENS,
  };
  if (!info) _unlistedSynthesized.add(synthesized);
  return synthesized;
}

/**
 * Synthesized models built with no OpenRouter listing entry: in neither pi's
 * catalog nor the listing we could read. Their `reasoning: false` is a guess,
 * not data, so {@link assertPiModelReasoningEffort} names that cause instead of
 * offering `none` — the case that bit `openai/o3` once pi 1.10 dropped it and
 * OpenRouter stopped serving it. A WeakSet rather than a flag on the object,
 * so nothing extra rides along into pi.
 */
const _unlistedSynthesized = new WeakSet<object>();

/**
 * Resolve one model for a turn, against a runtime that *does* hold the chat's
 * credentials.
 *
 * Separate from {@link getPiModels} because this one is used to actually run:
 * `ModelRegistry.find()` returns the `Model` object pi's session options want,
 * and it must come from the same runtime the request will authenticate through.
 *
 * For OpenRouter, an id the catalog doesn't carry is synthesized rather than
 * refused — see {@link synthesizeOpenRouterModel}. For every other provider a
 * slug pi does not know still returns `undefined`: there is no equivalent of
 * OpenRouter's one-URL-routes-everything to synthesize against, so guessing a
 * transport would trade a wrong model for a broken one. The caller refuses the
 * turn ({@link assertPiModelResolved}) rather than let pi pick its own default.
 */
export function findPiModel(
  runtime: ModelRuntime,
  providerId: string,
  modelId: string,
  openRouterInfo?: OpenRouterModelInfo | null,
): ReturnType<ModelRegistry["find"]> {
  const provider = providerId.trim();
  const model = modelId.trim();
  if (!provider || !model) return undefined;
  const found = new ModelRegistry(runtime).find(provider, model);
  if (found) return withUsableCost(found);

  if (provider === "openrouter") {
    const synthesized = synthesizeOpenRouterModel(runtime, model, openRouterInfo);
    if (synthesized) {
      log.debug(`pi model "openrouter/${model}" is newer than the bundled catalog — routing it through OpenRouter directly`);
      return synthesized;
    }
  }

  log.debug(`pi model "${provider}/${model}" is not in the catalog`);
  return undefined;
}

/**
 * How long a turn will wait for the OpenRouter catalog before synthesizing a
 * model without prices. Short on purpose: a healthy `/models` answers in about
 * a second, and the fetch outlives the wait (it is bounded at 30s on its own),
 * so giving up here still warms the entry for the next turn.
 */
export const PI_RUN_CATALOG_WAIT_MS = 5_000;

/**
 * {@link findPiModel} for a turn that is about to run, with the OpenRouter
 * metadata fetched rather than merely peeked at.
 *
 * ## Why the run path waits when the picker must not
 *
 * A synthesized model's `cost` *is* the price pi bills the turn at — pi's
 * `calculateCost` multiplies it by the usage the provider reports — so a
 * synthesis without metadata records real spend as $0. And the metadata it
 * needs lives in the catalog for this turn's *execution* endpoint, which is a
 * different cache from the boot-warmed, hourly-refreshed utility one:
 * `getOpenRouterModelsSnapshot(baseUrl)` with an explicit URL reads the
 * per-endpoint entry, and nothing warms that. So the first pi turn of every
 * daemon on any model newer than pi's bundled list read an empty snapshot,
 * kicked the fetch it needed, and synthesized at $0 while that fetch landed
 * behind it — measured, on a 25,796-in / 998-out turn worth about $0.06.
 *
 * The picker's reason for never waiting (see {@link overlayOpenRouterModels}) is
 * that a model list is not worth a network stall. That does not transfer: this
 * turn is about to make a network call to the same host regardless, and the
 * wait is bounded by {@link PI_RUN_CATALOG_WAIT_MS}.
 *
 * It is paid only when it can buy something: a bundled model never consults the
 * catalog, and a snapshot that already carries the slug — even a stale one,
 * since an hour-old price beats none and the snapshot kicks its own refresh —
 * answers without waiting. What remains is an endpoint entry that is cold, aged
 * out, or does not carry the slug. While the endpoint is healthy that is about
 * once per process per endpoint per hour, plus a slug the catalog genuinely
 * lacks, which a fresh entry answers instantly. While it is *not*, it is more:
 * a failed fetch is cached for only `OPENROUTER_MODELS_RETRY_MS` (60s), so an
 * endpoint that accepts connections and then stalls costs every turn on an
 * unbundled slug the full wait, roughly once a minute or more. That is
 * accepted: the wait is bounded, stop interrupts it (`opts.signal`), and such a
 * turn is talking to the same stalled host anyway.
 *
 * ## Why not borrow the warm utility catalog instead
 *
 * When `pi.baseUrl` is OpenRouter's default, the utility catalog fetches the
 * very same URL, and reading it would skip even the one cold wait. It is not
 * done because it fixes only that case — a pi chat pointed at a proxy or mirror
 * would still bill its first turn at $0 — and because the two caches are kept
 * apart deliberately (#408): the utility entry follows the account-wide
 * `openRouterBaseUrl`, and an execution route must never take capabilities from
 * a host it is not talking to. Waiting on this endpoint's own entry fixes every
 * endpoint without touching that boundary.
 *
 * When the price still cannot be had — the fetch failed or timed out, the
 * catalog does not list the slug, or it lists a price that is not one (see
 * {@link isUsablePrice}) — the turn runs anyway, on a model whose unknown
 * prices are zero, and says so at `warn`. A $0 cost against real tokens should
 * be explicable from the log, not discovered in a usage report.
 *
 * With `opts.apiKey` (the turn's own key, for `baseUrl`), the price is the one
 * in that key's list when it has the model: OpenRouter routes a restricted key
 * to different providers, at different prices. The public entry is the fallback,
 * so a model the key's list lacks is still described.
 *
 * A stop during the wait (`opts.signal`) ends it at once and resolves
 * `undefined` without the warning: the caller is abandoning the turn, so there
 * is no cost to explain.
 */
export async function resolvePiModelForRun(
  runtime: ModelRuntime,
  providerId: string,
  modelId: string,
  baseUrl: string,
  opts: { catalogWaitMs?: number; signal?: AbortSignal; apiKey?: string } = {},
): Promise<ReturnType<ModelRegistry["find"]>> {
  const provider = providerId.trim();
  const model = modelId.trim();
  if (provider !== "openrouter" || !model || new ModelRegistry(runtime).find(provider, model)) {
    return findPiModel(runtime, provider, model);
  }

  // Metadata (prices, context, reasoning) is looked up by the model a slug
  // names: `vendor/model@preset/x` is `vendor/model`'s. A bare `@preset/x`
  // names none, so there is nothing to wait for.
  const catalogId = openRouterBaseSlug(model);
  // Read first even with a key, so that a cold public entry loads alongside the key's list, not after it.
  const startedAt = Date.now();
  const listed = catalogId ? (getOpenRouterModelsSnapshot(baseUrl).find((m) => m.id === catalogId) ?? null) : null;
  let info = listed;
  const apiKey = opts.apiKey?.trim();
  if (catalogId && apiKey) {
    // The key's own entry first: what this key pays can differ from the public
    // price. Bounded like the wait below, and free once the list is fresh.
    const known = await awaitKeyList({ baseUrl, apiKey }, KEY_MODELS, opts.signal);
    info = (known?.ok && known.items.find((m) => m.id === catalogId)) || listed;
  }
  if (opts.signal?.aborted) return undefined;
  if (!info && catalogId) {
    // One bound for both waits: the public fetch has been running since `startedAt`.
    const waitMs = Math.max(0, (opts.catalogWaitMs ?? PI_RUN_CATALOG_WAIT_MS) - (Date.now() - startedAt));
    info = await waitForOpenRouterModel(baseUrl, catalogId, waitMs, opts.signal);
  }
  if (opts.signal?.aborted) return undefined;
  if (!info || hasUnusablePrice(info)) {
    const why = info ? "OpenRouter lists a variable or invalid price" : "catalog unavailable, slow, or missing the slug";
    log.warn(`no usable OpenRouter pricing for pi model "${model}" at ${baseUrl} (${why}) — its unpriced rates will be recorded as $0`);
  }
  return findPiModel(runtime, provider, model, info);
}

/** The endpoint catalog's entry for `modelId`, or null once `waitMs` passes or `signal` aborts. Never rejects. */
async function waitForOpenRouterModel(baseUrl: string, modelId: string, waitMs: number, signal?: AbortSignal): Promise<OpenRouterModelInfo | null> {
  if (signal?.aborted) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    onAbort = () => resolve(null);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  // The accessor is contracted never to reject. The catch is belt and braces so
  // a catalog bug degrades to the warned $0 rather than failing the turn — and
  // it hangs off `lookup` itself, not the race, because a rejection landing
  // after the timeout has won would otherwise be unhandled.
  const lookup = getOpenRouterModelsAsync(baseUrl).then(
    (models) => models.find((m) => m.id === modelId) ?? null,
    () => null,
  );
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * A one-line capability summary for the picker.
 *
 * Empty when the catalog reports nothing useful — better than inventing prose
 * about a model we know nothing about beyond its id.
 */
function describeModel(model: { reasoning?: boolean; input?: readonly string[]; contextWindow?: number }): string {
  const caps: string[] = [];
  if (model.reasoning) caps.push("reasoning");
  if (model.input?.includes("image")) caps.push("vision");
  if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
    caps.push(`${Math.round(model.contextWindow / 1000)}k context`);
  }
  return caps.length > 0 ? `Supports ${caps.join(", ")}` : "";
}

/** Test-only: drop cached catalogs, the shared runtime, and the TTL state. */
export function clearPiModelCacheForTesting(): void {
  // Ahead of the rest: any refresh still in flight belongs to the old
  // generation and must not stamp its timestamp into the fresh state.
  _generation++;
  _cache.clear();
  _catalogRuntime = null;
  _refreshedAt = 0;
  _lastRefreshOk = true;
  _lastOkAt = 0;
  _refreshInFlight = null;
  _revalidations = 0;
}

/**
 * Test-only view of the revalidation state.
 *
 * `revalidations` counts *starts*, which is the right invariant for "a cold
 * read must not begin a refresh" and "concurrent stale reads begin one".
 * `lastRefreshOk` is what makes a refresh's *outcome* observable — without it
 * nothing could distinguish a refresh that fetched the catalog from one that
 * timed out having fetched nothing, since both resolve.
 */
export function getPiCatalogStatsForTesting(): { revalidations: number; lastRefreshOk: boolean } {
  return { revalidations: _revalidations, lastRefreshOk: _lastRefreshOk };
}

/** Mirrors pi-ai getSupportedThinkingLevels, before the adapter intersection.
 * Off is Callboard's none; null mappings explicitly prohibit a level.
 */
export function piModelReasoningEfforts(model: { reasoning?: boolean; thinkingLevelMap?: Partial<Record<string, unknown>> }): string[] {
  if (!model.reasoning) return ["none"];
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
    .filter((level) => {
      const mapped = model.thinkingLevelMap?.[level];
      return mapped !== null && ((level !== "xhigh" && level !== "max") || mapped !== undefined);
    })
    .map((level) => (level === "off" ? "none" : level));
}

/** SDK-side intersection, independent of any unrelated utility catalog scope.
 * Pass the model metadata fetched for the actual route; null means unavailable.
 * Bundled models retain their SDK maps, synthesized models have no xhigh/max map.
 */
export async function getPiModelReasoningEfforts(
  providerId: string,
  modelId: string,
  openRouterInfo: OpenRouterModelInfo | null = null,
): Promise<string[] | undefined> {
  try {
    const model = findPiModel(await getCatalogRuntime(), providerId, modelId, openRouterInfo);
    return model ? piModelReasoningEfforts(model) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuse a turn whose chat names a model that did not resolve, rather than let
 * pi run it on its own default.
 *
 * {@link findPiModel} returns `undefined` for a slug pi does not know on any
 * provider but OpenRouter (where an unknown slug is synthesized, so this fires
 * only if synthesis itself finds no template). With no model, pi picks its
 * default, so the chat would quietly run, and bill, a model nobody chose. pi 1.6
 * made that reachable for saved chats by removing retired models (OpenAI's
 * `o1`/`o3-mini`/`o4-mini`/`gpt-4`, Mistral's Devstral, Groq's Llama 3.x), and
 * 1.10 removed more (Anthropic's `claude-sonnet-4-5`, Vertex's Gemini 2.5); #614
 * fixed the same silent wrong-model failure for Codex.
 *
 * `modelId` is alias-resolved already (`buildPiExtras`), and a blank one means
 * "no model named", which keeps pi's default on purpose.
 */
export function assertPiModelResolved(provider: string, modelId: string | undefined, model: unknown): void {
  const id = modelId?.trim();
  if (!id || model) return;
  throw new PiModelRefusalError(
    "model_not_in_catalog",
    `pi model "${id}" is not in pi's model catalog for provider "${provider}"; it may be misspelled, belong to a different provider, or have been retired by pi. ` +
      `Pick a model from the pi model list (the model picker, or GET /api/pi/models) or a model alias with a pi target (list_model_aliases), then try again.`,
  );
}

/** Reject before pi can clamp an explicit effort to a different SDK tier. */
export function assertPiModelReasoningEffort(model: Parameters<typeof piModelReasoningEfforts>[0] | undefined, effort: string | undefined): void {
  if (!effort) return;
  if (model && _unlistedSynthesized.has(model) && !piModelReasoningEfforts(model).includes(effort)) {
    const id = (model as { id?: unknown }).id;
    throw new PiModelRefusalError(
      "model_not_listed",
      `pi model "${String(id)}" is in neither pi's model catalog nor OpenRouter's model listing (it may have been retired, or the listing was unavailable), so reasoning effort "${effort}" cannot be checked. ` +
        `Pick a current model, or try again if OpenRouter's listing was down.`,
    );
  }
  if (!model || !piModelReasoningEfforts(model).includes(effort)) {
    throw new PiModelRefusalError(
      "effort_not_expressible",
      `Pi cannot express reasoning effort "${effort}" for the resolved model. Clear the effort or choose one of: ${model ? piModelReasoningEfforts(model).join(", ") : "no model resolved"}.`,
    );
  }
}
