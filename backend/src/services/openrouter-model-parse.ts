/**
 * OpenRouter `/models` entries → {@link OpenRouterModelInfo}. Shared by the
 * public catalog (`openrouter-models.ts`) and the per-key one
 * (`openrouter-key-models.ts`), whose entries have the same shape.
 */
import type { OpenRouterModelInfo } from "shared/types/index.js";
import { parseOpenRouterReasoning } from "shared/types/reasoning.js";

// Raw shape of the relevant fields from OpenRouter's /models response.
interface RawOpenRouterModel {
  reasoning?: unknown;
  id?: string;
  name?: string;
  supported_parameters?: string[];
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string; input_cache_write?: string };
  context_length?: number;
  top_provider?: { context_length?: number };
  architecture?: { input_modalities?: unknown };
}

/** The tool-calling models among `raw`, sorted by id. Malformed entries are dropped. */
export function parseOpenRouterModels(raw: readonly unknown[]): OpenRouterModelInfo[] {
  return (
    (raw as RawOpenRouterModel[])
      // Keep only models that advertise tool calling.
      .filter((m) => m !== null && typeof m === "object")
      .filter((m) => Array.isArray(m.supported_parameters) && m.supported_parameters.includes("tools"))
      .filter((m): m is RawOpenRouterModel & { id: string } => typeof m.id === "string" && m.id.length > 0)
      .map((m) => {
        // `top_provider.context_length` is the window the routed provider will
        // actually honour; the top-level one is the model's nominal maximum.
        // Prefer the former and fall back, so a model routed to a shorter
        // backend does not advertise a window it will reject.
        const contextLength = m.top_provider?.context_length ?? m.context_length;
        const reasoning = parseOpenRouterReasoning(m.reasoning);
        return {
          ...(reasoning ? { reasoning } : {}),
          id: m.id,
          name: m.name || m.id,
          promptPrice: m.pricing?.prompt ?? "0",
          completionPrice: m.pricing?.completion ?? "0",
          ...(typeof m.pricing?.input_cache_read === "string" ? { cacheReadPrice: m.pricing.input_cache_read } : {}),
          ...(typeof m.pricing?.input_cache_write === "string" ? { cacheWritePrice: m.pricing.input_cache_write } : {}),
          supportedParameters: m.supported_parameters ?? [],
          ...(typeof contextLength === "number" && contextLength > 0 ? { contextLength } : {}),
          ...(Array.isArray(m.architecture?.input_modalities)
            ? { inputModalities: m.architecture.input_modalities.filter((x): x is string => typeof x === "string") }
            : {}),
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id))
  );
}
