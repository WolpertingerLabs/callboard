/**
 * What one OpenRouter key can use: `GET {base}/models/user`, cached per
 * (URL, key). The public `/models` ignores the key, so it can't answer this.
 *
 * ## Identity
 *
 * An entry is keyed by its URL and an HMAC of the key under a random secret
 * made when the process starts. Neither the key nor the digest is logged or
 * returned. A changed key is a different entry, so nothing about the previous
 * key's list, carried forward after a failure or still in flight, can be
 * reached with the new one.
 *
 * ## Credential safety
 *
 * - Redirects are never followed: a redirect is a failure.
 * - `links.next` is followed only on the same origin and path.
 * - No error object from a keyed fetch is logged or returned, not even its
 *   message: `fetch` quotes an invalid header value (the key) and an invalid
 *   URL in its errors. Only a fixed reason and the HTTP status leave here.
 *
 * ## Failures
 *
 * Kept for {@link KEY_LIST_RETRY_MS}, a success for {@link KEY_LIST_TTL_MS}.
 * A temporary failure (`unavailable`) keeps this key's last good list; a
 * rejected key drops it. `unsupported` is only said of an endpoint that never
 * gave this key a list: one that has is just answering oddly for now.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { OpenRouterListReason, OpenRouterModelInfo } from "shared/types/index.js";
import { createLogger } from "../utils/logger.js";
import { plainApiBase } from "./openrouter-endpoint.js";
import { parseOpenRouterModels } from "./openrouter-model-parse.js";
import { setListWaitForTesting, waitForList, type FetchState, type ListWaitOptions } from "./openrouter-list-wait.js";
import type { OpenRouterModelSource } from "./openrouter-model-source.js";

const log = createLogger("openrouter-key-models");

/** How long a successful listing is served before it is fetched again. */
export const KEY_LIST_TTL_MS = 60 * 60 * 1000;
/** How long a failure is served before a read tries again. */
export const KEY_LIST_RETRY_MS = 60 * 1000;
/** Listings held at once, least recently used evicted. */
export const MAX_KEY_LISTS = 16;
/** Pages followed before a listing is given up on. */
const MAX_PAGES = 10;

/** Ceiling on one listing, every page included. */
const DEFAULT_FETCH_MS = 15_000;
let fetchMs = DEFAULT_FETCH_MS;

/** One of the listings `/models/user` offers. */
export interface KeyListing<T> {
  /** Query string, `?` included. */
  query: string;
  /** For log lines. */
  label: string;
  parse: (raw: readonly unknown[]) => T[];
}

/** The tool-calling models the key can use. */
export const KEY_MODELS: KeyListing<OpenRouterModelInfo> = { query: "", label: "models", parse: parseOpenRouterModels };

type FailureReason = Exclude<OpenRouterListReason, "no-key">;

export type KeyListResult<T> =
  /** `refreshFailed`: the latest attempt failed for now; these are the last good items. */
  { ok: true; items: T[]; fetchedAt: number; refreshFailed: boolean } | { ok: false; reason: FailureReason };

interface Entry extends FetchState {
  items?: unknown[];
  /** When `items` were fetched. */
  okAt: number;
  /** When the last attempt ended; 0 ⇒ never. */
  attemptedAt: number;
  failure?: FailureReason;
  inFlight?: Promise<void>;
}

const entries = new Map<string, Entry>();
const digestSecret = randomBytes(32);

type KeyedSource = OpenRouterModelSource & { apiKey: string };

/** The request a listing makes, or why it can't be made. `id` is the cache key: never log or return it. */
function target(source: KeyedSource, listing: KeyListing<unknown>): { id: string; url: string } | FailureReason {
  const base = plainApiBase(source.baseUrl);
  if (base === null) return "unavailable";
  // Printable ASCII only. Anything else (a pasted line break) can't be a key,
  // and `fetch` would throw an error quoting it.
  if (!/^[\x21-\x7e]+$/.test(source.apiKey)) return "key-rejected";
  const url = `${base}/models/user${listing.query}`;
  return { id: `${url}\n${createHmac("sha256", digestSecret).update(source.apiKey).digest("hex")}`, url };
}

function entryFor(id: string): Entry {
  const existing = entries.get(id);
  const entry = existing ?? { okAt: 0, attemptedAt: 0, startedAt: 0 };
  // Re-inserted on every read: a Map iterates oldest-first, so the first is the least recently used.
  entries.delete(id);
  entries.set(id, entry);
  // An evicted entry's fetch finishes into the detached object and is dropped with it.
  while (entries.size > MAX_KEY_LISTS) entries.delete(entries.keys().next().value!);
  return entry;
}

function isFresh(entry: Entry): boolean {
  return entry.attemptedAt > 0 && Date.now() - entry.attemptedAt < (entry.failure ? KEY_LIST_RETRY_MS : KEY_LIST_TTL_MS);
}

class ListingFailure extends Error {
  constructor(
    readonly reason: FailureReason,
    readonly detail: string,
  ) {
    super(detail);
  }
}

/** The next page's URL, or null on the last one. Anything but the same origin and path fails the listing. */
function nextPage(links: unknown, current: string): string | null {
  const next = (links as { next?: unknown } | null | undefined)?.next;
  if (next === undefined || next === null || next === "") return null;
  const here = new URL(current);
  let url: URL | undefined;
  try {
    url = typeof next === "string" ? new URL(next, here) : undefined;
  } catch {
    // Not a URL: refused below.
  }
  if (!url || url.origin !== here.origin || url.pathname !== here.pathname || url.username || url.password) {
    throw new ListingFailure("unavailable", "its next page is on another host or path");
  }
  return url.toString();
}

/** Undefined for anything but JSON (a gateway's web page). The parse error would quote the body, so it is dropped. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function fetchAll(firstUrl: string, apiKey: string): Promise<unknown[]> {
  const signal = AbortSignal.timeout(fetchMs);
  const raw: unknown[] = [];
  let url: string | null = firstUrl;
  for (let page = 0; url !== null; page++) {
    // Never a partial list: it would look like a filtered one.
    if (page >= MAX_PAGES) throw new ListingFailure("unavailable", `more than ${MAX_PAGES} pages`);
    const res: Response = await fetch(url, { headers: { accept: "application/json", authorization: `Bearer ${apiKey}` }, redirect: "manual", signal });
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      const detail = `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) throw new ListingFailure("key-rejected", detail);
      if (res.status === 404 || res.status === 405) throw new ListingFailure("unsupported", detail);
      throw new ListingFailure("unavailable", detail);
    }
    const body = parseJson(await res.text()) as { data?: unknown; links?: unknown } | null | undefined;
    if (!body || typeof body !== "object" || !Array.isArray(body.data)) throw new ListingFailure("unsupported", "the reply is not a model list");
    raw.push(...(body.data as unknown[]));
    url = nextPage(body.links, url);
  }
  // Pages can overlap when the list changes between them.
  const seen = new Set<unknown>();
  return raw.filter((m) => {
    const id = (m as { id?: unknown } | null)?.id;
    return typeof id !== "string" || (!seen.has(id) && Boolean(seen.add(id)));
  });
}

/** Start (or join) `entry`'s fetch. Never rejects. */
function load(entry: Entry, url: string, apiKey: string, listing: KeyListing<unknown>): Promise<void> {
  if (entry.inFlight) return entry.inFlight;
  entry.startedAt = Date.now();
  const run = fetchAll(url, apiKey)
    .then((raw) => {
      entry.items = listing.parse(raw);
      entry.okAt = Date.now();
      entry.failure = undefined;
      entry.gaveUp = false;
      log.info(`OpenRouter ${listing.label} for the configured key: ${entry.items.length} (of ${raw.length} listed)`);
    })
    .catch((err: unknown) => {
      // The error itself is never used: see "Credential safety" above.
      const { reason: said, detail } = err instanceof ListingFailure ? err : { reason: "unavailable" as const, detail: "network error or timeout" };
      const reason = said === "unsupported" && entry.okAt > 0 ? "unavailable" : said;
      entry.failure = reason;
      if (reason === "key-rejected") entry.items = undefined;
      log.warn(`OpenRouter ${listing.label} for the configured key: ${reason} (${detail})${entry.items ? `; keeping ${entry.items.length} cached` : ""}`);
    })
    .finally(() => {
      entry.attemptedAt = Date.now();
      entry.inFlight = undefined;
    });
  entry.inFlight = run;
  return run;
}

function resultOf<T>(entry: Entry): KeyListResult<T> | null {
  if (entry.items) return { ok: true, items: entry.items as T[], fetchedAt: entry.okAt, refreshFailed: entry.failure !== undefined };
  return entry.failure ? { ok: false, reason: entry.failure } : null;
}

/**
 * What `source`'s key can use, fetching first when stale (or `force`d) for as
 * long as the fetch takes. Concurrent readers share one fetch; a forced one also
 * joins a fetch already running, whose answer can predate it by a few seconds,
 * as the public catalog does. Never rejects.
 */
export async function getKeyList<T>(source: KeyedSource, listing: KeyListing<T>, opts: { force?: boolean } = {}): Promise<KeyListResult<T>> {
  const to = target(source, listing as KeyListing<unknown>);
  if (typeof to === "string") return { ok: false, reason: to };
  const entry = entryFor(to.id);
  if (opts.force || !isFresh(entry)) await load(entry, to.url, source.apiKey, listing as KeyListing<unknown>);
  return resultOf<T>(entry) ?? { ok: false, reason: "unavailable" };
}

/**
 * What is cached right now, or null when nothing is known yet. An aged-out
 * entry still answers. Starts nothing unless `revalidate`, which refreshes it
 * in the background.
 */
export function peekKeyList<T>(source: KeyedSource, listing: KeyListing<T>, opts: { revalidate?: boolean } = {}): KeyListResult<T> | null {
  const to = target(source, listing as KeyListing<unknown>);
  if (typeof to === "string") return { ok: false, reason: to };
  const entry = opts.revalidate ? entryFor(to.id) : entries.get(to.id);
  if (!entry) return null;
  if (opts.revalidate && !isFresh(entry)) void load(entry, to.url, source.apiKey, listing as KeyListing<unknown>);
  return resultOf<T>(entry);
}

/**
 * Give a stale or missing entry a bounded chance to load (how long is
 * {@link ./openrouter-list-wait.ts}'s rule), then return whatever is known. A
 * fresh entry returns at once. Never rejects.
 */
export async function awaitKeyList<T>(source: KeyedSource, listing: KeyListing<T>, opts?: ListWaitOptions): Promise<KeyListResult<T> | null> {
  const to = target(source, listing as KeyListing<unknown>);
  if (typeof to === "string") return { ok: false, reason: to };
  const entry = entryFor(to.id);
  if (!isFresh(entry)) {
    void load(entry, to.url, source.apiKey, listing as KeyListing<unknown>);
    await waitForList(entry, { known: entry.items !== undefined, failed: entry.failure !== undefined }, opts);
  }
  return resultOf<T>(entry);
}

/** An in-memory identity for throttling refreshes of one list. Holds a digest of the key: never log or return it. */
export function keyListIdentity(source: OpenRouterModelSource): string {
  if (!source.apiKey) return `public\n${source.baseUrl}`;
  const to = target({ ...source, apiKey: source.apiKey }, KEY_MODELS as KeyListing<unknown>);
  return typeof to === "string" ? `${to}\n${source.baseUrl}` : to.id;
}

/** Test-only: forget every listing. */
export function resetKeyListsForTesting(): void {
  entries.clear();
  fetchMs = DEFAULT_FETCH_MS;
  setListWaitForTesting();
}

/** Test-only: shorten the ceiling on one listing. */
export function setKeyListFetchMsForTesting(ms: number): void {
  fetchMs = ms;
}

/** Test-only: what the cache holds, to assert nothing readable identifies a key. */
export function keyListIdsForTesting(): string[] {
  return [...entries.keys()];
}
