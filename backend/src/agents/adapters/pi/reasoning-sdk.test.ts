/** Installed SDK conformance, entirely offline: prove the clamp we prevent. */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-ai/models";
import { assertPiModelReasoningEffort, findPiModel, piModelReasoningEfforts } from "./modelCatalog.js";
import { resolvePiAgentDir } from "./optionsAdapter.js";
import { piAiVersions } from "./__fixtures__/piAiVersion.js";
import { pickRestrictedReasoningModel } from "./__fixtures__/restrictedReasoningModel.js";

describe("pi SDK thinking effort conformance", () => {
  it("is checking the pi-ai the pinned coding agent actually runs", () => {
    const { resolved, expected } = piAiVersions();
    expect(resolved).toBe(expected);
  });

  // Named o3 until pi 1.10 dropped it from the bundled OpenRouter catalog; any
  // bundled model with the same restricted shape proves the same clamp.
  it("prevents the installed SDK silently clamping a restricted model's xhigh to high", async () => {
    const agentDir = resolvePiAgentDir();
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), allowModelNetwork: false });
    const model = findPiModel(runtime, "openrouter", pickRestrictedReasoningModel(runtime).id, null)!;
    expect(sdk.clampThinkingLevel(model, "xhigh")).toBe("high");
    expect(piModelReasoningEfforts(model)).toEqual(sdk.getSupportedThinkingLevels(model as never).map((level: string) => (level === "off" ? "none" : level)));
    expect(() => assertPiModelReasoningEffort(model, "xhigh")).toThrow("cannot express");
    expect(() => assertPiModelReasoningEffort(model, "high")).not.toThrow();
  });
  it("names a slug in neither catalog instead of offering effort none", async () => {
    // What happened to `openai/o3` after pi 1.10 dropped it and OpenRouter
    // stopped listing it: synthesis has no data, so `reasoning: false` is a guess.
    const agentDir = resolvePiAgentDir();
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), allowModelNetwork: false });
    const unlisted = findPiModel(runtime, "openrouter", "openai/callboard-test-unlisted", null)!;
    expect(() => assertPiModelReasoningEffort(unlisted, "high")).toThrow(/neither pi's model catalog nor OpenRouter's model listing/);
    expect(() => assertPiModelReasoningEffort(unlisted, "none")).not.toThrow();
    expect(() => assertPiModelReasoningEffort(unlisted, undefined)).not.toThrow();

    // A listed slug without reasoning keeps the ordinary refusal.
    const listed = findPiModel(runtime, "openrouter", "openai/callboard-test-listed", {
      id: "openai/callboard-test-listed",
      name: "Listed",
      contextLength: 1000,
      promptPrice: "0",
      completionPrice: "0",
      supportedParameters: [],
    })!;
    expect(() => assertPiModelReasoningEffort(listed, "high")).toThrow(/choose one of: none/);
  });
  it("keeps explicit SDK null restrictions and supported xhigh mappings", () => {
    const model = { reasoning: true, thinkingLevelMap: { minimal: null, xhigh: "xhigh" } };
    expect(piModelReasoningEfforts(model)).toEqual(sdk.getSupportedThinkingLevels(model as never).map((level: string) => (level === "off" ? "none" : level)));
    expect(sdk.clampThinkingLevel(model as never, "xhigh")).toBe("xhigh");
    expect(() => assertPiModelReasoningEffort(model, "minimal")).toThrow("cannot express");
  });
});
