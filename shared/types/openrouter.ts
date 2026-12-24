/** Normalized optional per-model reasoning metadata from OpenRouter. */
export interface OpenRouterReasoningInfo {
  /** Omitted: no selector. Null: all gateway efforts. Empty: no efforts. */
  supportedEfforts?: string[] | null;
  defaultEffort?: string;
  defaultEnabled?: boolean;
  mandatory?: boolean;
  supportsMaxTokens?: boolean;
}

/**
 * A tool-calling-capable model from OpenRouter's /models endpoint, trimmed to
 * what the model selector needs. Prices are the raw per-token USD strings as
 * returned by OpenRouter (e.g. "0.00000125"); formatting (per-1M-token display)
 * is left to the UI.
 */
export interface OpenRouterModelInfo {
  /** Model slug, e.g. "anthropic/claude-opus-4.7". */
  id: string;
  /** Human-readable name, e.g. "Anthropic: Claude Opus 4.7". */
  name: string;
  /** Prompt (input) price in USD per token, as a string. */
  promptPrice: string;
  /** Completion (output) price in USD per token, as a string. */
  completionPrice: string;
  /**
   * Cached-input read and write prices in USD per token, from OpenRouter's
   * `pricing.input_cache_read` / `pricing.input_cache_write`. Absent when the
   * model does not advertise prompt caching. Carried for the pi adapter, whose
   * synthesized models would otherwise bill every cached token at $0.
   */
  cacheReadPrice?: string;
  cacheWritePrice?: string;
  /**
   * OpenRouter's `supported_parameters` for this model (snake_case, e.g.
   * "top_k", "min_p", "tools"). Used by the per-model parameter editor to gray
   * out sampling knobs the model doesn't advertise. May be empty for models
   * whose catalog entry omitted the field.
   */
  supportedParameters: string[];
  reasoning?: OpenRouterReasoningInfo;
  /**
   * Context window in tokens, from OpenRouter's `context_length`. Optional
   * because a catalog entry may omit it (every live entry carries one today,
   * but the field is not contractual).
   *
   * Carried for the pi adapter, which has to *synthesize* a model definition
   * for a slug newer than its bundled catalog — and pi compacts a turn as soon
   * as the context exceeds `contextWindow - reserveTokens`, so a wrong or
   * absent window is not cosmetic. See `adapters/pi/modelCatalog.ts`.
   */
  contextLength?: number;
  /**
   * OpenRouter's `architecture.input_modalities` (e.g. `["text", "image",
   * "audio"]`). Absent when the catalog entry omits `architecture`. Used to
   * find the audio-capable chat models offered for voice input.
   */
  inputModalities?: string[];
}

/**
 * A user-defined model alias joined with its target model's catalog info.
 * The element type of GET /api/openrouter/models' `aliases`, which is now
 * always empty: the only aliases it ever listed were the deprecated
 * OpenRouter-only ones, whose `openrouter` target resolves nowhere since the
 * OpenRouter engine was removed. Kept so older tabs still parse the response.
 */
export interface OpenRouterModelAliasInfo {
  /** The user-chosen alias name, e.g. "low coder". */
  alias: string;
  /** The target model slug, e.g. "deepseek/deepseek-chat". */
  modelId: string;
  /** Human-readable name of the target model, if known. */
  name?: string;
  /** Prompt (input) price of the target in USD per token, if known. */
  promptPrice?: string;
  /** Completion (output) price of the target in USD per token, if known. */
  completionPrice?: string;
}

/**
 * Why a model list is OpenRouter's public one rather than the key's own:
 * - `no-key`: callboard holds no key for this engine and profile;
 * - `key-rejected`: the endpoint refused the key (401/403), or it can't be sent;
 * - `unsupported`: the endpoint has no per-key listing (a custom gateway);
 * - `unavailable`: the per-key listing couldn't be fetched just now.
 */
export type OpenRouterListReason = "no-key" | "key-rejected" | "unsupported" | "unavailable";

/**
 * Which list a model-list response carries. Optional everywhere: absent on an
 * older daemon, and on a request that named no engine or profile.
 */
export interface OpenRouterListInfo {
  /** `"key"`: only what the key can use. `"public"`: everything OpenRouter lists, whatever the key can use. */
  list?: "key" | "public";
  /** With `"public"`, why. */
  listReason?: OpenRouterListReason;
}

/** The engines, and the account-wide OpenRouter credential, that hold an OpenRouter key of their own. */
export const OPENROUTER_SURFACES = ["claude-code", "codex", "pi", "openrouter"] as const;
export type OpenRouterSurface = (typeof OPENROUTER_SURFACES)[number];
