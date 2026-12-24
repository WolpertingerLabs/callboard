/**
 * The models composer voice input can use, from two OpenRouter sources:
 *
 *  - **Dedicated speech-to-text models** (`kind: "transcription"`), served by
 *    `POST /audio/transcriptions`. These are NOT in the default `/models`
 *    response at all — only `/models?output_modalities=transcription` lists
 *    them — so they are fetched and cached here.
 *  - **Audio-input chat models** (`kind: "chat"`), taken from the main catalog
 *    ({@link ./openrouter-models.ts}) by `inputModalities` including `audio`.
 *    OpenRouter's own routers (`openrouter/*`) are left out: they carry no audio
 *    pricing and route to whichever model they like.
 *
 * The transcription listing is an {@link ./openrouter-listing-cache.ts}
 * listing: the main catalog's cache rules — the TTL, the short retry window
 * after a failure, carrying the last good list forward, one list per
 * endpoint — but lazy only: no boot warm-up and no
 * interval. Nothing synchronous reads it, and the only readers (Settings → API
 * and a transcription request) can wait.
 */
import { DEFAULT_VOICE_MODEL, type OpenRouterModelInfo, type VoiceModelInfo, type VoiceModelKind, type VoiceModelsResponse } from "shared";
import type { EffectiveSettings } from "./effective-settings.js";
import { OPENROUTER_MODELS_RETRY_MS, OPENROUTER_MODELS_TTL_MS, awaitOpenRouterCatalog, getOpenRouterModelsAsync } from "./openrouter-models.js";
import { OpenRouterAbortError } from "./openrouter-completion.js";
import { modelLookupBase } from "./openrouter-request.js";
import { KEY_MODELS, awaitKeyList, peekKeyList, type KeyListResult, type KeyListing } from "./openrouter-key-models.js";
import { openRouterModelSource, type OpenRouterModelSource } from "./openrouter-model-source.js";
import { sharedWait, type ListWaitOptions } from "./openrouter-list-wait.js";
import { createOpenRouterListingCache } from "./openrouter-listing-cache.js";

/** How long a successful transcription listing is served before re-fetching. */
export const VOICE_MODELS_TTL_MS = OPENROUTER_MODELS_TTL_MS;

/** How long a failed listing is served before a read tries again. */
export const VOICE_MODELS_RETRY_MS = OPENROUTER_MODELS_RETRY_MS;

function parseTranscriptionModels(raw: readonly unknown[]): VoiceModelInfo[] {
  return raw
    .filter((m): m is Record<string, unknown> => m !== null && typeof m === "object")
    .filter((m): m is Record<string, unknown> & { id: string } => typeof m.id === "string" && m.id.length > 0)
    .map((m): VoiceModelInfo => ({ id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id, kind: "transcription" }));
}

const transcriptionListing = createOpenRouterListingCache<VoiceModelInfo>({
  path: "/models?output_modalities=transcription",
  label: "transcription models",
  parse: parseTranscriptionModels,
});

/** The transcription models one key can use. */
const KEY_TRANSCRIPTION: KeyListing<VoiceModelInfo> = {
  query: "?output_modalities=transcription",
  label: "transcription models",
  parse: parseTranscriptionModels,
};

/**
 * Every model voice input can use: transcription models first, then
 * audio-input chat models, each group sorted by id. A model listed by both
 * sources is kept once, as `transcription` — the dedicated endpoint is the one
 * built for the job. The public lists of `baseUrl`'s host; omitted ⇒ the
 * account-wide one's. Never rejects.
 */
export async function getVoiceModelsAsync(baseUrl?: string): Promise<VoiceModelInfo[]> {
  const [transcription, catalog] = await Promise.all([transcriptionListing.get(baseUrl), getOpenRouterModelsAsync(baseUrl).catch(() => [])]);
  return mergeVoiceModels(transcription.items, catalog);
}

/** The voice models `source`'s key can use. Both halves are the key's or the whole is unknown: half-filtered would read as filtered. */
async function keyVoiceModels(source: OpenRouterModelSource & { apiKey: string }, wait: ListWaitOptions): Promise<KeyListResult<VoiceModelInfo>> {
  const [transcription, chat] = await Promise.all([awaitKeyList(source, KEY_TRANSCRIPTION, wait), awaitKeyList(source, KEY_MODELS, wait)]);
  if (!transcription?.ok) return transcription ?? { ok: false, reason: "unavailable" };
  if (!chat?.ok) return chat ?? { ok: false, reason: "unavailable" };
  return { ...chat, items: mergeVoiceModels(transcription.items, chat.items) };
}

/**
 * The model a blank setting means for a key: {@link DEFAULT_VOICE_MODEL} if the
 * key can use it, else the first the key can, in list order (transcription
 * models before chat ones, each by id). The fixed default when the key's list is
 * empty or unknown.
 */
function defaultVoiceModel(known: KeyListResult<VoiceModelInfo>): Pick<VoiceModelInfo, "id" | "kind"> {
  const models = known.ok ? known.items : [];
  return models.find((m) => m.id === DEFAULT_VOICE_MODEL) ?? models[0] ?? { id: DEFAULT_VOICE_MODEL, kind: "transcription" };
}

/** The voice models `source`'s key can use, else its host's public ones, labelled, and the default. `null` ⇒ the settings couldn't be read. */
export async function getVoiceModelCatalog(source: OpenRouterModelSource | null): Promise<VoiceModelsResponse> {
  if (!source) return { models: [], defaultModel: DEFAULT_VOICE_MODEL };
  const wait = sharedWait({ picker: true });
  const listPublic = () => Promise.all([transcriptionListing.await(source.baseUrl, wait()), awaitOpenRouterCatalog(source.baseUrl, wait())]);
  const keyed = source.apiKey ? { ...source, apiKey: source.apiKey } : undefined;
  const cached = keyed && peekKeyList(keyed, KEY_TRANSCRIPTION)?.ok && peekKeyList(keyed, KEY_MODELS)?.ok;
  // Alongside key lists that aren't known yet, not after them, so that both fit in one wait.
  const listed = cached ? undefined : listPublic();
  const known = keyed && (await keyVoiceModels(keyed, wait()));
  if (known?.ok) return { models: known.items, defaultModel: defaultVoiceModel(known).id, list: "key" };
  const [transcription, catalog] = await (listed ?? listPublic());
  return {
    models: mergeVoiceModels(transcription.items, catalog.models),
    defaultModel: DEFAULT_VOICE_MODEL,
    list: "public",
    listReason: known?.reason ?? "no-key",
  };
}

function mergeVoiceModels(transcription: VoiceModelInfo[], catalog: OpenRouterModelInfo[]): VoiceModelInfo[] {
  const seen = new Set(transcription.map((m) => m.id));
  const chat = catalog
    .filter((m) => m.inputModalities?.includes("audio") && !m.id.startsWith("openrouter/") && !seen.has(m.id))
    .map((m): VoiceModelInfo => ({ id: m.id, name: m.name || m.id, kind: "chat" }));
  const byId = (a: VoiceModelInfo, b: VoiceModelInfo) => a.id.localeCompare(b.id);
  return [...[...transcription].sort(byId), ...chat.sort(byId)];
}

/**
 * The model a transcription runs on and how to call it: the configured slug,
 * whatever the key's list says, else {@link defaultVoiceModel}, the same one
 * Settings shows. `kind: null`: see {@link resolveVoiceModelKind}.
 */
export async function resolveVoiceModel(settings: EffectiveSettings, signal?: AbortSignal): Promise<{ model: string; kind: VoiceModelKind | null }> {
  const configured = typeof settings.openRouterVoiceModel === "string" ? settings.openRouterVoiceModel.trim() : "";
  const { baseUrl, apiKey } = openRouterModelSource(settings, "openrouter");
  if (configured) return { model: configured, kind: await resolveVoiceModelKind(configured, modelLookupBase(settings), signal) };
  const { id, kind } = defaultVoiceModel(apiKey ? await keyVoiceModels({ baseUrl, apiKey }, { signal }) : { ok: false, reason: "unavailable" });
  return { model: id, kind };
}

/**
 * The longest a transcription will wait on the voice-model list to learn a
 * model's kind. A cold listing fetch may take up to its own 30 s timeout; a
 * recording should not, so past this the kind is answered as unknown.
 */
export const VOICE_KIND_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * How to call `model`: its kind from the public voice-model list of the host it
 * will be sent to (fetched without a key), or `null` when the
 * list cannot place it — a custom slug, or a listing that has not loaded within
 * {@link VOICE_KIND_LOOKUP_TIMEOUT_MS}. The caller decides what unknown means
 * (see voice-transcription.ts).
 *
 * {@link DEFAULT_VOICE_MODEL} is answered without a lookup: it is the one slug
 * known to be a transcriber, and the common case should never wait on a fetch.
 *
 * Rejects with an `AbortError` as soon as `signal` aborts. The listing fetch
 * itself carries on and warms the cache for the next caller.
 */
export async function resolveVoiceModelKind(model: string, baseUrl: string | undefined, signal?: AbortSignal): Promise<VoiceModelKind | null> {
  if (model === DEFAULT_VOICE_MODEL) return "transcription";
  if (signal?.aborted) throw new OpenRouterAbortError("Voice model lookup cancelled by the caller", "caller");

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const capped = new Promise<null>((resolve, reject) => {
    timer = setTimeout(() => resolve(null), VOICE_KIND_LOOKUP_TIMEOUT_MS);
    onAbort = () => reject(new OpenRouterAbortError("Voice model lookup cancelled by the caller", "caller"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const models = await Promise.race([getVoiceModelsAsync(baseUrl), capped]);
    return models?.find((m) => m.id === model)?.kind ?? null;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Test-only: drop the cached listing and any in-flight fetch. */
export function resetVoiceModelsCacheForTesting(): void {
  transcriptionListing.reset();
}
