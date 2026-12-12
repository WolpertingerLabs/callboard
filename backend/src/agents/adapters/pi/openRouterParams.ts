/**
 * The user's OpenRouter request parameters (`AgentSettings.piOpenRouterRequestParams`)
 * on pi, through pi's `before_provider_request` extension hook.
 *
 * pi-ai builds each provider request itself; the hook sees the finished body
 * and a non-`undefined` return replaces it (`ExtensionRunner.emitBeforeProviderRequest`
 * chains handlers that way). The handler keys on the **request's** model
 * (`ctx.model`), so a model switch mid-session picks that model's entry, and
 * applies only to the `openrouter` provider, whatever its base URL.
 *
 * Both of pi's OpenRouter dialects take the same top-level merge: OpenRouter
 * documents `provider`, `models`, `plugins`, … on Chat Completions and on the
 * Anthropic-compatible Messages endpoint alike. The keys where the two
 * dialects differ (`reasoning` vs `thinking`, `max_tokens`) are protected.
 *
 * pi-ai's typed `compat.openRouterRouting` covers only the `provider` object
 * and is set per model in `models.json`; this hook runs after it, so the
 * user's `provider` deep-merges over whatever it put there.
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { applyOpenRouterRequestParams, isPlainObject, resolveOpenRouterRequestParams, type OpenRouterRequestParams } from "shared/types/index.js";
import { createLogger } from "../../../utils/logger.js";

const log = createLogger("pi-openrouter-params");
const warned = new Set<string>();

/** pi's provider id for OpenRouter. */
const OPENROUTER_PROVIDER_ID = "openrouter";

/**
 * The new payload for one request, or `undefined` to leave it as pi built it.
 * Exported for tests; never throws (pi would report the message, and nothing
 * here should name a value).
 */
export function applyPiOpenRouterParams(
  params: OpenRouterRequestParams | undefined,
  model: { provider?: string; id?: string } | undefined,
  payload: unknown,
): unknown {
  if (!params || model?.provider !== OPENROUTER_PROVIDER_ID || !isPlainObject(payload)) return undefined;
  const { params: resolved, dropped } = resolveOpenRouterRequestParams(params, model.id);
  // Once per message: the hook runs on every request of every turn.
  if (dropped.length > 0) {
    const message = `pi OpenRouter request parameters: ignored keys Callboard sets itself (${dropped.join(", ")})`;
    if (!warned.has(message)) {
      warned.add(message);
      log.warn(message);
    }
  }
  if (!resolved) return undefined;
  log.debug(`pi OpenRouter request parameters applied (keys: ${Object.keys(resolved).join(", ")})`);
  return applyOpenRouterRequestParams(payload, resolved);
}

/** An inline extension that merges `params` into every OpenRouter request, or `undefined` when there are none. */
export function buildOpenRouterParamsExtension(params: OpenRouterRequestParams | undefined): ExtensionFactory | undefined {
  if (!params || Object.keys(params).length === 0) return undefined;
  return (pi: ExtensionAPI) => {
    pi.on("before_provider_request", (event, ctx) => applyPiOpenRouterParams(params, ctx.model, event.payload));
  };
}

/**
 * Several inline extension factories as one (pi takes a single hidden
 * callboard extension), run in order. Synchronous while every part is, so the
 * permission gate registers exactly as it did on its own; the only factory
 * when it is the only one.
 */
export function composePiExtensions(first: ExtensionFactory, ...rest: (ExtensionFactory | undefined)[]): ExtensionFactory {
  const present = [first, ...rest.filter((f): f is ExtensionFactory => !!f)];
  if (present.length === 1) return first;
  return (pi: ExtensionAPI) => {
    let chain: Promise<void> | undefined;
    for (const factory of present) {
      if (chain) chain = chain.then(() => factory(pi));
      else {
        const result = factory(pi);
        if (result instanceof Promise) chain = result;
      }
    }
    return chain;
  };
}
