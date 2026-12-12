import { describe, expect, it } from "vitest";
import {
  OPENROUTER_PARAMS_MAX_BYTES,
  applyOpenRouterRequestParams,
  deepMergeJson,
  formatOpenRouterRequestParams,
  resolveOpenRouterRequestParams,
  OpenRouterRequestParamsError,
  assertOpenRouterRequestParamsValid,
  jsonErrorLocation,
  openRouterBaseSlug,
  validateOpenRouterRequestParams,
  validateOpenRouterRequestParamsText,
} from "./openRouterRequestParams.js";

describe("validateOpenRouterRequestParams", () => {
  it("accepts an object of objects, as a value or as the editor's JSON text, and normalizes slugs", () => {
    const value = { "*": { provider: { zdr: true } }, " anthropic/claude-sonnet-4.6 ": { provider: { order: ["anthropic"], allow_fallbacks: false } } };
    expect(validateOpenRouterRequestParams(value)).toEqual({
      value: { "*": { provider: { zdr: true } }, "anthropic/claude-sonnet-4.6": { provider: { order: ["anthropic"], allow_fallbacks: false } } },
      errors: [],
    });
    expect(validateOpenRouterRequestParamsText(JSON.stringify(value)).errors).toEqual([]);
  });

  it("treats null, undefined, {} and empty entries as none; blank editor text too", () => {
    for (const input of [null, undefined, {}, { "*": {} }]) expect(validateOpenRouterRequestParams(input)).toEqual({ value: undefined, errors: [] });
    for (const text of ["", "  ", "{}", '{"*": {}}']) expect(validateOpenRouterRequestParamsText(text)).toEqual({ value: undefined, errors: [] });
  });

  it("never parses a stored value from text: a string, an array or a number is invalid", () => {
    for (const stored of ['{"*": {"provider": {"order": ["sneaky"]}}}', "", "x", ["a"], 1, true]) {
      expect(validateOpenRouterRequestParams(stored).errors[0]).toMatch(/Must be a JSON object keyed by model slug/);
    }
    // In the editor, `null` and a JSON string are typed values, not "none".
    expect(validateOpenRouterRequestParamsText("null").errors[0]).toMatch(/Must be a JSON object/);
    expect(validateOpenRouterRequestParamsText('"abc"').errors[0]).toMatch(/Must be a JSON object/);
  });

  it("keeps the documented OpenRouter keys usable", () => {
    const { errors } = validateOpenRouterRequestParams({
      "openrouter/pareto-code": { plugins: [{ id: "pareto-router", min_coding_score: 0.4 }] },
      "*": { provider: { sort: "price", max_price: { prompt: 1, completion: 4 } }, models: ["a/b"], session_id: "s", user: "u", service_tier: "auto" },
    });
    expect(errors).toEqual([]);
  });

  it("rejects non-objects, array entries, bad slugs and duplicate slugs", () => {
    expect(validateOpenRouterRequestParamsText("[1]").errors[0]).toMatch(/JSON object keyed by model slug/);
    expect(validateOpenRouterRequestParamsText("{nope").errors[0]).toBe("Not valid JSON (line 1, column 2).");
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
    expect(validateOpenRouterRequestParamsText('{"__proto__": {"x": 1}}').errors[0]).toMatch(/not allowed as a model slug/);
    expect(validateOpenRouterRequestParamsText('{"*": {"provider": {"__proto__": {"polluted": true}}}}').errors[0]).toBe(
      `["*"].provider.__proto__ is not allowed.`,
    );
    expect(validateOpenRouterRequestParamsText('{"*": {"a": [{"constructor": 1}]}}').errors[0]).toMatch(/constructor is not allowed/);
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
  const F = "openRouterRequestParams" as const;

  it("merges the slug's entry over '*', matching the slug case-insensitively", () => {
    expect(resolveOpenRouterRequestParams(stored, "anthropic/claude-sonnet-4.6", F)).toEqual({
      provider: { zdr: true, order: ["anthropic"], allow_fallbacks: false },
      user: "all",
    });
  });

  it("uses '*' alone for any other slug or no slug, and never falls back from a variant or preset", () => {
    const wildcard = { provider: { zdr: true, order: ["a"] }, user: "all" };
    expect(resolveOpenRouterRequestParams(stored, "other/model", F)).toEqual(wildcard);
    expect(resolveOpenRouterRequestParams(stored, undefined, F)).toEqual(wildcard);
    expect(resolveOpenRouterRequestParams(stored, "anthropic/claude-sonnet-4.6:nitro", F)).toEqual(wildcard);
    expect(resolveOpenRouterRequestParams(stored, "anthropic/claude-sonnet-4.6@preset/x", F)).toEqual(wildcard);
  });

  it("applies a slug entry without '*', and nothing when neither applies", () => {
    expect(resolveOpenRouterRequestParams({ "x/y": { a: 1 } }, "x/y", F)).toEqual({ a: 1 });
    expect(resolveOpenRouterRequestParams({ "x/y": { a: 1 } }, "z/z", F)).toBeUndefined();
    expect(resolveOpenRouterRequestParams(undefined, "x/y", F)).toBeUndefined();
  });

  it("fails closed on an invalid stored value, a hand-edited protected key included, naming the field and path but never a value", () => {
    for (const bad of [
      { "*": { model: "SECRET-VALUE", provider: { zdr: true } } },
      { "*": { provider: { zdr: true } }, "bad\tslug": { a: 1 } },
      { "*": ["SECRET-VALUE"] },
      '{"*": {"x": SECRET-VALUE}}',
    ]) {
      let caught: unknown;
      try {
        resolveOpenRouterRequestParams(bad, "x", "piOpenRouterRequestParams");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OpenRouterRequestParamsError);
      const err = caught as OpenRouterRequestParamsError;
      expect(err.field).toBe("piOpenRouterRequestParams");
      expect(err.message).toMatch(/^The saved OpenRouter request parameters \(pi\) are invalid, so nothing was sent: /);
      expect(err.message).not.toContain("SECRET-VALUE");
    }
    expect(() => assertOpenRouterRequestParamsValid({ "*": { max_tokens: 1 } }, F)).toThrow(/\["\*"\]\.max_tokens is set by Callboard/);
    expect(() => assertOpenRouterRequestParamsValid(undefined, F)).not.toThrow();
  });
});

describe("JSON syntax errors", () => {
  it("report the line and column only, never any part of the input", () => {
    const text = '{\n  "*": {"provider": {"order": [hunter2-secret-value]}}\n}';
    const { errors } = validateOpenRouterRequestParamsText(text);
    expect(errors).toEqual(["Not valid JSON (line 2, column 32)."]);
    expect(errors.join(" ")).not.toMatch(/hunter|secret|order/);
  });

  it("locate the common mistakes", () => {
    expect(jsonErrorLocation("{bad")).toEqual({ line: 1, column: 2 });
    expect(jsonErrorLocation('{"a": 1,}')).toEqual({ line: 1, column: 9 });
    expect(jsonErrorLocation('{"a": "x}')).toEqual({ line: 1, column: 10 });
    expect(jsonErrorLocation('{"a": 1}\n  trailing')).toEqual({ line: 2, column: 3 });
    expect(jsonErrorLocation('{"a": tru}')).toEqual({ line: 1, column: 10 });
    // Malformed escapes and numbers: at the offending character, as the engine reports it.
    expect(jsonErrorLocation('{"a": "\\q"}')).toEqual({ line: 1, column: 9 });
    expect(jsonErrorLocation('{"a": "\\u12G4"}')).toEqual({ line: 1, column: 12 });
    expect(jsonErrorLocation('{"a": -.5}')).toEqual({ line: 1, column: 8 });
    expect(jsonErrorLocation('{"a": 0.x}')).toEqual({ line: 1, column: 9 });
    expect(jsonErrorLocation('{"a": 1e}')).toEqual({ line: 1, column: 9 });
    expect(jsonErrorLocation('{"a": 01}')).toEqual({ line: 1, column: 8 });
    expect(jsonErrorLocation("[1,]")).toEqual({ line: 1, column: 4 });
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

  it("shows a stored non-object as stored, so the editor flags it instead of looking empty", () => {
    expect(formatOpenRouterRequestParams(["a"])).toBe('[\n  "a"\n]');
    expect(formatOpenRouterRequestParams('{"*": {}}')).toBe('"{\\"*\\": {}}"');
    expect(formatOpenRouterRequestParams("")).toBe('""');
    for (const stored of [["a"], "x", '{"*": {"zdr": true}}', 0]) {
      expect(validateOpenRouterRequestParamsText(formatOpenRouterRequestParams(stored)).errors[0]).toMatch(/Must be a JSON object/);
    }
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
