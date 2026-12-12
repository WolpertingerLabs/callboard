/**
 * The user's OpenRouter request parameters (`AgentSettings.piOpenRouterRequestParams`)
 * on pi, applied to **every** provider request a turn's runtime makes.
 *
 * The obvious hook, the `before_provider_request` extension event, is not
 * enough: pi-coding-agent passes it (as `onPayload`) only in the agent loop's
 * config. Auto-compaction and branch summaries build their own request options
 * (`createSummarizationOptions` in pi's `compaction.js`) and call the session's
 * stream function without it, so the one request that carries the whole
 * conversation would go out without `zdr` / `data_collection`.
 *
 * Every one of those requests (the loop, retries, compaction, branch summaries)
 * goes through the runtime's `streamSimple`, which is where
 * `disablePiPromptCaching` already hooks in. So this wraps it the same way and
 * chains an `onPayload` after whatever the caller passed (the extension hook,
 * on loop requests). pi-ai calls `onPayload(payload, model)` with the model the
 * request is actually for, and that is what the entry is chosen by: a model
 * switch, a compaction on another model, or a routed virtual model all pick
 * their own entry. Only models on the `openrouter` provider are touched,
 * whatever their base URL.
 *
 * Both of pi's OpenRouter dialects take the same top-level merge: OpenRouter
 * documents `provider`, `models`, `plugins`, … on Chat Completions and on the
 * Anthropic-compatible Messages endpoint alike. The keys where the two
 * dialects differ (`reasoning` vs `thinking`, `max_tokens`) are protected.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { applyOpenRouterRequestParams, isPlainObject, resolveOpenRouterRequestParams, type OpenRouterRequestParams } from "shared/types/index.js";
import { createLogger } from "../../../utils/logger.js";

const log = createLogger("pi-openrouter-params");

/** pi's provider id for OpenRouter. */
const OPENROUTER_PROVIDER_ID = "openrouter";

/**
 * The new payload for one request, or `undefined` to leave it as built.
 * `model` is the model the request is for. Throws `OpenRouterRequestParamsError`
 * for an invalid value (fail closed: pi-ai rejects the request rather than send
 * it); the value is validated before the turn starts, so that is a backstop.
 */
export function applyPiOpenRouterParams(
  params: OpenRouterRequestParams | undefined,
  model: { provider?: string; id?: string } | undefined,
  payload: unknown,
): unknown {
  if (!params || model?.provider !== OPENROUTER_PROVIDER_ID || !isPlainObject(payload)) return undefined;
  const resolved = resolveOpenRouterRequestParams(params, model.id, "piOpenRouterRequestParams");
  if (!resolved) return undefined;
  log.debug(`pi OpenRouter request parameters applied (keys: ${Object.keys(resolved).join(", ")})`);
  return applyOpenRouterRequestParams(payload, resolved);
}

type StreamSimple = ModelRuntime["streamSimple"];
type StreamOptions = NonNullable<Parameters<StreamSimple>[2]>;

/**
 * Make every request through `runtime` carry `params` (see the module
 * comment). A no-op without params. The caller's own `onPayload` runs first;
 * these are merged over its result, so the user's routing has the last word.
 */
export function applyPiOpenRouterParamsToRuntime(runtime: Pick<ModelRuntime, "streamSimple">, params: OpenRouterRequestParams | undefined): void {
  if (!params || Object.keys(params).length === 0) return;
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = ((model, context, options) => {
    const prior = options?.onPayload;
    const onPayload: StreamOptions["onPayload"] = async (payload, payloadModel) => {
      const before = prior ? await prior(payload, payloadModel) : undefined;
      const current = before === undefined ? payload : before;
      const next = applyPiOpenRouterParams(params, (payloadModel ?? model) as { provider?: string; id?: string }, current);
      return next === undefined ? before : next;
    };
    return streamSimple(model, context, { ...options, onPayload });
  }) as StreamSimple;
}
