/**
 * A lazily-fetched, cached OpenRouter listing — one `GET {base}{path}` whose
 * `data` array is parsed into items.
 *
 * The rules are the main catalog's ({@link ./openrouter-models.ts}):
 *  - a successful listing is served for {@link OPENROUTER_MODELS_TTL_MS};
 *  - a failed one for only {@link OPENROUTER_MODELS_RETRY_MS}, carrying the
 *    last good items forward rather than answering an empty list;
 *  - concurrent readers share one in-flight fetch;
 *  - entries are per URL, so one host's list never answers for another's, and
 *    showing a second host's leaves the first's alone. At most
 *    {@link MAX_ENDPOINTS}, least recently used dropped.
 *
 * Lazy only: no boot warm-up and no interval. Every consumer is a reader that
 * can wait (a Settings picker, a request about to call OpenRouter anyway).
 */
import { ListingError, listingErrorForLog, plainApiBase, resolveOpenRouterApiUrl } from "./openrouter-endpoint.js";
import { waitForList, type FetchState, type ListWaitOptions } from "./openrouter-list-wait.js";
import { resolveEffectiveSettings } from "./effective-settings.js";
import { OPENROUTER_MODELS_RETRY_MS, OPENROUTER_MODELS_TTL_MS } from "./openrouter-models.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("openrouter-listing-cache");

/** Ceiling on one listing fetch — the same as the main catalog's. */
const FETCH_TIMEOUT_MS = 30_000;

/** Hosts whose listing is held at once, per listing. */
const MAX_ENDPOINTS = 8;

export interface OpenRouterListing<T> {
  items: T[];
  fetchedAt: number;
  /** `false` when the last fetch failed and `items` were carried forward. */
  ok: boolean;
}

export interface OpenRouterListingCache<T> {
  /**
   * The current listing, fetching first when stale or cold. Never rejects.
   * `baseUrl` names the host (Settings showing another profile's); omitted ⇒ the
   * configured one. Always fetched without a key.
   */
  get(baseUrl?: string): Promise<OpenRouterListing<T>>;
  /** `baseUrl`'s listing after a bounded chance to load ({@link ./openrouter-list-wait.ts}). Nothing loaded yet reads as empty, not ok. Never rejects. */
  await(baseUrl: string, wait?: ListWaitOptions): Promise<OpenRouterListing<T>>;
  /** Drop the cached listings and any in-flight fetch (tests). */
  reset(): void;
}

export interface OpenRouterListingCacheOptions<T> {
  /** Path under the OpenRouter API base, query string included. */
  path: string;
  /** What this listing is, for log lines: "transcription models". */
  label: string;
  /** Raw `data` entries (already filtered to objects) → items. Malformed entries are dropped by the parser. */
  parse: (raw: Record<string, unknown>[]) => T[];
}

export function createOpenRouterListingCache<T>(opts: OpenRouterListingCacheOptions<T>): OpenRouterListingCache<T> {
  interface Entry extends FetchState {
    listing?: OpenRouterListing<T>;
    inFlight?: Promise<OpenRouterListing<T>>;
  }
  /** By URL; `""` for a configured endpoint that isn't one, whose fetches fail. */
  let entries = new Map<string, Entry>();

  function urlFor(baseUrl?: string): string {
    if (baseUrl !== undefined) {
      const base = plainApiBase(baseUrl);
      return base === null ? "" : `${base}${opts.path}`;
    }
    try {
      return resolveOpenRouterApiUrl(opts.path, resolveEffectiveSettings({ kind: "background", ifUnreadable: "defaults" }));
    } catch {
      return "";
    }
  }

  function entryFor(url: string): Entry {
    const entry = entries.get(url) ?? { startedAt: 0 };
    entries.delete(url);
    entries.set(url, entry);
    while (entries.size > MAX_ENDPOINTS) entries.delete(entries.keys().next().value!);
    return entry;
  }

  /** Never rejects: a failure resolves to the last known-good items. */
  async function fetchListing(url: string, previous: T[]): Promise<OpenRouterListing<T>> {
    try {
      if (!url) throw new ListingError("the endpoint is not a plain http(s) URL");
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new ListingError(`HTTP ${res.status} ${res.statusText}`);
      const body = (await res.json()) as { data?: unknown };
      const raw = Array.isArray(body?.data) ? (body.data as unknown[]) : [];
      const items = opts.parse(raw.filter((m): m is Record<string, unknown> => m !== null && typeof m === "object"));
      log.info(`OpenRouter ${opts.label} fetched: ${items.length}`);
      return { items, fetchedAt: Date.now(), ok: true };
    } catch (err) {
      log.error(`Failed to fetch OpenRouter ${opts.label}: ${listingErrorForLog(err)}${previous.length > 0 ? ` (keeping ${previous.length} cached)` : ""}`);
      return { items: previous, fetchedAt: Date.now(), ok: false };
    }
  }

  function isFresh(listing: OpenRouterListing<T>): boolean {
    return Date.now() - listing.fetchedAt < (listing.ok ? OPENROUTER_MODELS_TTL_MS : OPENROUTER_MODELS_RETRY_MS);
  }

  function load(entry: Entry, url: string): Promise<OpenRouterListing<T>> {
    if (entry.inFlight) return entry.inFlight;
    entry.startedAt = Date.now();
    entry.inFlight = fetchListing(url, entry.listing?.items ?? [])
      .then((listing) => {
        entry.listing = listing;
        if (listing.ok) entry.gaveUp = false;
        return listing;
      })
      .finally(() => {
        entry.inFlight = undefined;
      });
    return entry.inFlight;
  }

  return {
    async get(baseUrl) {
      const url = urlFor(baseUrl);
      const entry = entryFor(url);
      return entry.listing && isFresh(entry.listing) ? entry.listing : load(entry, url);
    },
    async await(baseUrl, wait) {
      const url = urlFor(baseUrl);
      const entry = entryFor(url);
      if (!entry.listing || !isFresh(entry.listing)) {
        void load(entry, url);
        await waitForList(entry, { known: Boolean(entry.listing?.items.length), failed: entry.listing?.ok === false }, wait);
      }
      return entry.listing ?? { items: [], fetchedAt: 0, ok: false };
    },
    reset() {
      entries = new Map();
    },
  };
}
