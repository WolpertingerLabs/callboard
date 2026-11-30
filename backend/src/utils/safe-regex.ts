/**
 * Regular expressions that come from users or archives (trigger `matches`
 * conditions) and run against event data that can come from external
 * webhooks.
 *
 * Two layers:
 *
 * - {@link unsafeRegexReason} refuses, at save/import time, the pattern
 *   shapes behind catastrophic backtracking: a repeated group that itself
 *   contains a quantifier (`(a+)+`), a repeated group with alternatives
 *   (`(a|a)*`), backreferences, and overlong patterns. It is a conservative
 *   syntactic check, so it can refuse a pattern that would in fact be fine.
 * - {@link boundedRegexMatch} is what matching uses. It applies the same check
 *   (a pattern stored before the check existed is never run), caps the input
 *   length, and runs the match under a hard per-match time limit and, when
 *   given one, a {@link RegexBudget} shared with the other matches for the
 *   same event.
 */
import vm from "node:vm";
import { createLogger } from "./logger.js";

const log = createLogger("safe-regex");

export const MAX_REGEX_LENGTH = 512;
/** Only this many leading characters of a value are matched against. */
export const MAX_MATCH_INPUT = 65_536;
/** Wall-clock limit for one match; past it the condition does not match. */
export const MATCH_TIME_BUDGET_MS = 50;
/** A match that runs out of time having had at least this long counts as a timeout against its pattern. */
export const SLOW_MATCH_MS = MATCH_TIME_BUDGET_MS / 2;

interface Quantifier {
  length: number;
  /** Can repeat the atom more than once. */
  repeats: boolean;
}

/** The quantifier starting at `pattern[i]`, if any (including a trailing lazy `?`). */
function readQuantifier(pattern: string, i: number): Quantifier | null {
  const c = pattern[i];
  let q: Quantifier | null = null;
  if (c === "*" || c === "+") q = { length: 1, repeats: true };
  else if (c === "?") q = { length: 1, repeats: false };
  else if (c === "{") {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
    if (m) {
      const max = m[2] === undefined ? Number(m[1]) : m[3] === "" ? Infinity : Number(m[3]);
      q = { length: m[0].length, repeats: max > 1 };
    }
  }
  if (q && pattern[i + q.length] === "?") q.length++;
  return q;
}

interface Group {
  hasQuantifier: boolean;
  hasAlternation: boolean;
}

/** Why `pattern` is refused, or null if it is acceptable. Does not check that it compiles. */
export function unsafeRegexReason(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_LENGTH) return `is longer than ${MAX_REGEX_LENGTH} characters`;
  const stack: Group[] = [{ hasQuantifier: false, hasAlternation: false }];
  const top = () => stack[stack.length - 1];
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      i++;
      if (pattern[i] === "?") {
        // (?:  (?=  (?!  (?<=  (?<!  (?<name>
        if (pattern[i + 1] === "<" && pattern[i + 2] !== "=" && pattern[i + 2] !== "!") {
          const close = pattern.indexOf(">", i);
          i = close === -1 ? pattern.length : close + 1;
        } else {
          i += pattern[i + 1] === "<" ? 3 : 2;
        }
      }
      continue;
    }
    if (c === "|") {
      top().hasAlternation = true;
      i++;
      continue;
    }
    let atomHasQuantifier = false;
    let atomHasAlternation = false;
    if (c === ")") {
      if (stack.length === 1) return null; // unbalanced: let RegExp report it
      const group = stack.pop()!;
      atomHasQuantifier = group.hasQuantifier;
      atomHasAlternation = group.hasAlternation;
      i++;
    } else if (c === "\\") {
      const next = pattern[i + 1];
      if ((next >= "1" && next <= "9") || (next === "k" && pattern[i + 2] === "<")) return "uses a backreference";
      i += 2;
    } else if (c === "[") {
      i++;
      if (pattern[i] === "^") i++;
      if (pattern[i] === "]") i++;
      while (i < pattern.length && pattern[i] !== "]") i += pattern[i] === "\\" ? 2 : 1;
      i++;
    } else {
      i++;
    }
    const q = readQuantifier(pattern, i);
    if (q) {
      if (q.repeats && atomHasQuantifier) return "repeats a group that already contains a quantifier (nested quantifiers)";
      if (q.repeats && atomHasAlternation) return "repeats a group that contains alternatives";
      top().hasQuantifier = true;
      i += q.length;
    } else if (atomHasQuantifier) {
      top().hasQuantifier = true;
    }
  }
  return null;
}

/** Why `pattern` cannot be used as a trigger `matches` condition, or null. */
export function regexConditionProblem(pattern: string): string | null {
  const unsafe = unsafeRegexReason(pattern);
  if (unsafe) return `regular expression ${unsafe}`;
  try {
    new RegExp(pattern);
  } catch {
    return "is not a valid regular expression";
  }
  return null;
}

const matchContext = vm.createContext({ re: /(?:)/, input: "" });
const matchScript = new vm.Script("re.test(input)");
const compiled = new Map<string, RegExp | null>();
const MAX_COMPILED = 500;

/**
 * A wall-clock allowance shared by every match made for one unit of work (one
 * dispatched event, one backtest). The per-match limit alone is not enough:
 * dispatch is synchronous, so hundreds of slow-but-accepted patterns would
 * each spend their full limit on every event.
 */
export interface RegexBudget {
  remainingMs: number;
  /** Set once a match was skipped because the budget was spent. */
  exhausted: boolean;
}

/** Total regex time allowed for one dispatched event or one backtest. */
export const EVENT_REGEX_BUDGET_MS = 150;

export function createRegexBudget(ms = EVENT_REGEX_BUDGET_MS): RegexBudget {
  return { remainingMs: ms, exhausted: false };
}

/**
 * - `match` / `no-match`: the pattern ran to completion.
 * - `timeout`: it ran out of time having had at least {@link SLOW_MATCH_MS}: the pattern itself is slow.
 * - `skipped`: it did not run, or was cut short with less than that, because `budget` ran out; nothing is known about the pattern.
 * - `refused`: invalid or refused by {@link unsafeRegexReason}; never run.
 */
export type RegexOutcome = "match" | "no-match" | "timeout" | "skipped" | "refused";

/**
 * Run `pattern` against at most {@link MAX_MATCH_INPUT} characters of
 * `value`, for at most {@link MATCH_TIME_BUDGET_MS}, and no longer than what
 * is left of `budget` (whose remaining time this spends).
 */
export function boundedRegexMatch(pattern: string, value: string, budget?: RegexBudget): RegexOutcome {
  let re = compiled.get(pattern);
  if (re === undefined) {
    const problem = regexConditionProblem(pattern);
    if (problem) log.warn(`Not matching with refused pattern ${JSON.stringify(pattern.slice(0, 80))}: ${problem}`);
    re = problem ? null : new RegExp(pattern);
    if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value!);
    compiled.set(pattern, re);
  }
  if (!re) return "refused";
  const limit = budget ? Math.min(MATCH_TIME_BUDGET_MS, Math.floor(budget.remainingMs)) : MATCH_TIME_BUDGET_MS;
  if (limit < 1) {
    if (budget) budget.exhausted = true;
    return "skipped";
  }
  matchContext.re = re;
  matchContext.input = value.length > MAX_MATCH_INPUT ? value.slice(0, MAX_MATCH_INPUT) : value;
  const started = performance.now();
  try {
    return matchScript.runInContext(matchContext, { timeout: limit }) === true ? "match" : "no-match";
  } catch {
    // Ran out of time. With at least half the per-match limit to use, the
    // pattern itself is slow on this input; with less, the budget was simply
    // spent and nothing is known about the pattern.
    if (limit < SLOW_MATCH_MS) {
      if (budget) budget.exhausted = true;
      return "skipped";
    }
    return "timeout";
  } finally {
    matchContext.input = "";
    if (budget) budget.remainingMs -= performance.now() - started;
  }
}

/** {@link boundedRegexMatch}, true only for a completed match. */
export function boundedRegexTest(pattern: string, value: string, budget?: RegexBudget): boolean {
  return boundedRegexMatch(pattern, value, budget) === "match";
}
