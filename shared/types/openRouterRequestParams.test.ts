import { describe, expect, it } from "vitest";
import {
  OPENROUTER_PARAMS_MAX_BYTES,
  applyOpenRouterRequestParams,
  deepMergeJson,
  formatOpenRouterRequestParams,
  resolveOpenRouterRequestParams,
  openRouterBaseSlug,
  validateOpenRouterRequestParams,
} from "./openRouterRequestParams.js";

describe("validateOpenRouterRequestParams", () => {
  it("accepts an object of objects, from an object or JSON text, and normalizes slugs", () => {
    const value = { "*": { provider: { zdr: true } }, " anthropic/claude-sonnet-4.6 ": { provider: { order: ["anthropic"], allow_fallbacks: false } } };
    expect(validateOpenRouterRequestParams(value)).toEqual({
      value: { "*": { provider: { zdr: true } }, "anthropic/claude-sonnet-4.6": { provider: { order: ["anthropic"], allow_fallbacks: false } } },
      errors: [],
    });
    expect(validateOpenRouterRequestParams(JSON.stringify(value)).errors).toEqual([]);
  });

  it("treats null, undefined, blank text, {} and empty entries as none", () => {
    for (const input of [null, undefined, "", "  ", {}, { "*": {} }]) expect(validateOpenRouterRequestParams(input)).toEqual({ value: undefined, errors: [] });
  });

  it("keeps the documented OpenRouter keys usable", () => {
    const { errors } = validateOpenRouterRequestParams({
      "openrouter/pareto-code": { plugins: [{ id: "pareto-router", min_coding_score: 0.4 }] },
      "*": { provider: { sort: "price", max_price: { prompt: 1, completion: 4 } }, models: ["a/b"], session_id: "s", user: "u", service_tier: "auto" },
    });
    expect(errors).toEqual([]);
  });

  it("rejects non-objects, array entries, bad slugs and duplicate slugs", () => {
    expect(validateOpenRouterRequestParams("[1]").errors[0]).toMatch(/JSON object keyed by model slug/);
    expect(validateOpenRouterRequestParams("{nope").errors[0]).toMatch(/Not valid JSON/);
    expect(validateOpenRouterRequestParams({ "*": [1] }).errors[0]).toMatch(/\["\*"\] must be an object/);
    expect(validateOpenRouterRequestParams({ "*": "x" }).errors[0]).toMatch(/must be an object/);
    expect(validateOpenRouterRequestParams({ " ": {} }).errors[0]).toMatch(/slug is empty/);
    expect(validateOpenRouterRequestParams({ "a b": { x: 1 } }).errors[0]).toMatch(/not a valid slug/);
    expect(validateOpenRouterRequestParams({ "A/b": { x: 1 }, "a/B": { x: 2 } }).errors[0]).toMatch(/appears twice/);
  });

  it("rejects protected keys with the path, never the value", () => {
    const { errors, value } = validateOpenRouterRequestParams({ "x/y": { messages: "SECRET-VALUE", max_tokens: 5, provider: {} } });
    expect(value).toBeUndefined();
    expect(errors).toEqual([
      `["x/y"].messages is set by Callboard and can't be overridden.`,
      `["x/y"].max_tokens is set by Callboard and can't be overridden.`,
    ]);
    expect(errors.join(" ")).not.toContain("SECRET-VALUE");
  });

  it("rejects prototype keys at every depth, as parsed from JSON text", () => {
    expect(validateOpenRouterRequestParams('{"__proto__": {"x": 1}}').errors[0]).toMatch(/not allowed as a model slug/);
    expect(validateOpenRouterRequestParams('{"*": {"provider": {"__proto__": {"polluted": true}}}}').errors[0]).toBe(
      `["*"].provider.__proto__ is not allowed.`,
    );
    expect(validateOpenRouterRequestParams('{"*": {"a": [{"constructor": 1}]}}').errors[0]).toMatch(/constructor is not allowed/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("enforces the size, depth and entry caps", () => {
    expect(validateOpenRouterRequestParams({ "*": { big: "x".repeat(OPENROUTER_PARAMS_MAX_BYTES) } }).errors[0]).toMatch(/Too large/);
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i++) deep = { n: deep };
    expect(validateOpenRouterRequestParams({ "*": deep }).errors[0]).toMatch(/nested deeper/);
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`m/${i}`, { a: 1 }]));
    expect(validateOpenRouterRequestParams(many).errors[0]).toMatch(/At most 100/);
  });
});

describe("resolveOpenRouterRequestParams", () => {
  const stored = {
    "*": { provider: { zdr: true, order: ["a"] }, user: "all" },
    "Anthropic/Claude-Sonnet-4.6": { provider: { order: ["anthropic"], allow_fallbacks: false } },
  };

  it("merges the slug's entry over '*', matching the slug case-insensitively", () => {
    expect(resolveOpenRouterRequestParams(stored, "anthropic/claude-sonnet-4.6").params).toEqual({
      provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false },
      user: "all",
    });
  });

  it("uses '*' alone for any other slug or no slug, and never falls back from a variant or preset", () => {
    const wildcard = { provider: { zdr: true, order: ["a"] }, user: "all" };
    expect(resolveOpenRouterRequestParams(stored, "other/model").params).toEqual(wildcard);
    expect(resolveOpenRouterRequestParams(stored, undefined).params).toEqual(wildcard);
    expect(resolveOpenRouterRequestParams(stored, "anthropic/claude-sonnet-4.6:nitro").params).toEqual(wildcard);
    expect(resolveOpenRouterRequestParams(stored, "anthropic/claude-sonnet-4.6@preset/x").params).toEqual(wildcard);
  });

  it("applies a slug entry without '*', and nothing when neither applies", () => {
    expect(resolveOpenRouterRequestParams({ "x/y": { a: 1 } }, "x/y").params).toEqual({ a: 1 });
    expect(resolveOpenRouterRequestParams({ "x/y": { a: 1 } }, "z/z").params).toBeUndefined();
    expect(resolveOpenRouterRequestParams(undefined, "x/y")).toEqual({ params: undefined, dropped: [], invalid: false });
  });

  it("strips protected keys from a hand-edited value and reports them by name", () => {
    expect(resolveOpenRouterRequestParams({ "*": { model: "evil", provider: { zdr: true } } }, "x")).toEqual({
      params: { provider: { zdr: true } },
      dropped: ["model"],
      invalid: false,
    });
  });

  it("applies nothing from an invalid stored value", () => {
    expect(resolveOpenRouterRequestParams("garbage", "x")).toMatchObject({ params: undefined, invalid: true });
    expect(resolveOpenRouterRequestParams({ "*": [1] }, "x")).toMatchObject({ params: undefined, invalid: true });
  });
});

describe("applyOpenRouterRequestParams / deepMergeJson", () => {
  it("the user wins on keys they set; objects merge, arrays and null replace; the body is not mutated", () => {
    const body = { model: "m", provider: { order: ["x"], sort: "price" }, plugins: [{ id: "a" }], temperature: 1 };
    const out = applyOpenRouterRequestParams(body, { provider: { order: ["y"] }, plugins: [{ id: "b" }], temperature: null });
    expect(out).toEqual({ model: "m", provider: { order: ["y"], sort: "price" }, plugins: [{ id: "b" }], temperature: null });
    expect(body).toEqual({ model: "m", provider: { order: ["x"], sort: "price" }, plugins: [{ id: "a" }], temperature: 1 });
  });

  it("never lets a protected key through, even if handed one directly", () => {
    expect(applyOpenRouterRequestParams({ model: "m" }, { model: "other", zdr: true })).toEqual({ model: "m", zdr: true });
  });

  it("returns the body itself when there is nothing to apply", () => {
    const body = { a: 1 };
    expect(applyOpenRouterRequestParams(body, undefined)).toBe(body);
  });

  it("ignores prototype keys while merging", () => {
    const over = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}') as Record<string, unknown>;
    const out = deepMergeJson({}, over);
    expect(out).toEqual({ ok: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("formatOpenRouterRequestParams", () => {
  it("pretty-prints a value, and is empty for none", () => {
    expect(formatOpenRouterRequestParams({ "*": { zdr: true } })).toBe('{\n  "*": {\n    "zdr": true\n  }\n}');
    expect(formatOpenRouterRequestParams(undefined)).toBe("");
    expect(formatOpenRouterRequestParams({})).toBe("");
  });
});

describe("openRouterBaseSlug", () => {
  it("drops an @preset suffix, keeps variants, and names no model for a bare preset", () => {
    expect(openRouterBaseSlug("openai/gpt-5.5@preset/my-routing")).toBe("openai/gpt-5.5");
    expect(openRouterBaseSlug("anthropic/claude-sonnet-4.6:nitro")).toBe("anthropic/claude-sonnet-4.6:nitro");
    expect(openRouterBaseSlug("@preset/my-routing")).toBeUndefined();
    expect(openRouterBaseSlug(" ")).toBeUndefined();
  });
});
