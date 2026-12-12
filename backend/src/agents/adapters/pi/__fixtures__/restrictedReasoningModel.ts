/**
 * A bundled OpenRouter reasoning model whose `thinkingLevelMap` refuses some
 * tiers, picked from pi's own catalog rather than named.
 *
 * These tests used to name `openai/o3`, and pi 1.10 dropped it from the bundled
 * OpenRouter catalog. Which models pi bundles is catalog data that moves every
 * release. What the tests need is the *shape*: a reasoning model that nulls at
 * least one tier and that pi-ai would silently clamp from `xhigh` down to
 * `high`. So they ask the catalog for one, and fail loudly if pi ever ships none.
 *
 * Aliases (`~vendor/…-latest`) are skipped because their target moves between
 * releases; the first match by id keeps the pick stable for a given catalog.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-ai/models";

type PiModel = ReturnType<ModelRuntime["getModels"]>[number];

export function pickRestrictedReasoningModel(runtime: Pick<ModelRuntime, "getModels">): PiModel {
  const candidates = runtime
    .getModels("openrouter")
    .filter((m) => !m.id.startsWith("~"))
    .filter((m) => m.reasoning && Object.values(m.thinkingLevelMap ?? {}).some((v) => v === null))
    .filter((m) => sdk.clampThinkingLevel(m as never, "xhigh") === "high")
    .sort((a, b) => a.id.localeCompare(b.id));
  const model = candidates[0];
  if (!model) throw new Error("pi's bundled OpenRouter catalog has no reasoning model that restricts its thinking tiers and clamps xhigh to high");
  return model;
}
