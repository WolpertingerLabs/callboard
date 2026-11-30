import { describe, expect, it } from "vitest";
import { MAX_REGEX_LENGTH, boundedRegexTest, regexConditionProblem, unsafeRegexReason } from "./safe-regex.js";

describe("unsafeRegexReason", () => {
  it.each([
    "^deploy-[a-z]+$",
    "foo|bar",
    "^(foo|bar)$",
    "(foo|bar)?baz",
    "(ab)+",
    "(?:abc)*d",
    "\\d{3}-\\d{4}",
    "[(+*)]+",
    "(?<year>\\d{4})-\\d{2}",
    "(?=a)\\w+",
    ".*error.*",
  ])("accepts %s", (pattern) => {
    expect(unsafeRegexReason(pattern)).toBeNull();
  });

  it.each([
    ["^(a+)+$", /nested/],
    ["(a*)*", /nested/],
    ["((ab)*c)+", /nested/],
    ["(\\w+\\s?)*$", /nested/],
    ["(a{2,})+", /nested/],
    ["(?:a+){2,}", /nested/],
    ["(a|a)*", /alternatives/],
    ["(x|xy)+z", /alternatives/],
    ["(a)\\1", /backreference/],
    ["(?<n>a)\\k<n>", /backreference/],
    ["a".repeat(MAX_REGEX_LENGTH + 1), /longer/],
  ])("refuses %s", (pattern, reason) => {
    expect(unsafeRegexReason(pattern)).toMatch(reason);
  });

  it("reports an invalid pattern separately", () => {
    expect(regexConditionProblem("(")).toMatch(/not a valid/);
    expect(regexConditionProblem("^(a+)+$")).toMatch(/nested/);
    expect(regexConditionProblem("^ok$")).toBeNull();
  });
});

describe("boundedRegexTest", () => {
  it("matches like RegExp.test for a safe pattern", () => {
    expect(boundedRegexTest("^deploy-[a-z]+$", "deploy-prod")).toBe(true);
    expect(boundedRegexTest("^deploy-[a-z]+$", "deploy-42")).toBe(false);
  });

  it("never runs a refused or invalid pattern", () => {
    const started = Date.now();
    expect(boundedRegexTest("^(a+)+$", "a".repeat(40) + "!")).toBe(false);
    expect(boundedRegexTest("(", "(")).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("gives up on a slow match that passes the syntactic check, within its time budget", () => {
    // Polynomial, not exponential, so the static check lets it through; on
    // this input it would run for minutes.
    const started = Date.now();
    expect(boundedRegexTest("^a*a*a*a*b", "a".repeat(3000))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
