import { describe, expect, it } from "vitest";
import type { ParsedMessage } from "../api";
import { isStreamErrorPersisted, isSyntheticApiError, linkifyErrorText } from "./providerErrors";

const user = (content: string): ParsedMessage => ({ role: "user", type: "text", content });
const assistant = (content: string, model?: string): ParsedMessage => ({ role: "assistant", type: "text", content, ...(model && { model }) });
const sessionError = (content: string): ParsedMessage => ({ role: "system", type: "system", subtype: "session_error", content });

const KEY_LIMIT = "403 Key limit exceeded (daily limit).";

describe("isStreamErrorPersisted", () => {
  it("is true when this turn's transcript already carries the same error", () => {
    expect(isStreamErrorPersisted([user("hi"), sessionError(KEY_LIMIT)], KEY_LIMIT)).toBe(true);
  });

  it("looks past rows the failed generation wrote before the error", () => {
    const rows: ParsedMessage[] = [user("hi"), assistant("Partial ans"), { role: "assistant", type: "tool_use", content: "{}" }, sessionError(KEY_LIMIT)];
    expect(isStreamErrorPersisted(rows, KEY_LIMIT)).toBe(true);
  });

  it("is false when the transcript has no error for this turn", () => {
    expect(isStreamErrorPersisted([user("hi")], KEY_LIMIT)).toBe(false);
    expect(isStreamErrorPersisted([], KEY_LIMIT)).toBe(false);
  });

  it("never lets an earlier turn's persisted error hide this run's error", () => {
    // The same failure twice: the old row sits before the new prompt.
    expect(isStreamErrorPersisted([user("first"), sessionError(KEY_LIMIT), user("again")], KEY_LIMIT)).toBe(false);
    // A different failure.
    expect(isStreamErrorPersisted([user("first"), sessionError(KEY_LIMIT), user("again"), assistant("ok")], "500 stream broke")).toBe(false);
  });

  it("ignores tool results when finding the turn's prompt", () => {
    const rows: ParsedMessage[] = [user("hi"), { role: "user", type: "tool_result", content: "out" }, sessionError(KEY_LIMIT)];
    expect(isStreamErrorPersisted(rows, KEY_LIMIT)).toBe(true);
  });

  it("matches a differently worded copy that ends on the same line (Codex model-not-found guidance)", () => {
    const said = "OpenAI said: The 'example-model' model is not supported. (model_not_found)";
    const live = `Codex model not available: \`example-model\` is not in the model catalog this Codex client (codex-cli 1.0.0, bundled with Callboard) can access.\n\n${said}`;
    const persisted = `Codex model not available: \`example-model\` is not in the model catalog this Codex client (the Codex CLI bundled with Callboard) can access.\n\n${said}`;
    expect(isStreamErrorPersisted([user("hi"), sessionError(persisted)], live)).toBe(true);
    expect(isStreamErrorPersisted([user("hi"), sessionError(persisted)], "Something else entirely")).toBe(false);
  });

  it("counts a Claude Code <synthetic> API-error line as the persisted copy", () => {
    const text = "Failed to authenticate. API Error: 403 Key limit exceeded (daily limit).";
    expect(isStreamErrorPersisted([user("hi"), assistant(text, "<synthetic>")], text)).toBe(true);
  });

  it("does not count other rows that happen to share the text", () => {
    expect(isStreamErrorPersisted([user("hi"), assistant(KEY_LIMIT, "example-model")], KEY_LIMIT)).toBe(false);
    expect(isStreamErrorPersisted([user("hi"), { role: "system", type: "system", subtype: "interrupted", content: KEY_LIMIT }], KEY_LIMIT)).toBe(false);
  });
});

describe("isSyntheticApiError", () => {
  it.each([
    "API Error: 500 Internal server error",
    "Failed to authenticate. API Error: 403 Key limit exceeded (daily limit).",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Invalid API key · Fix external API key",
  ])("recognises %s", (text) => {
    expect(isSyntheticApiError(assistant(text, "<synthetic>"))).toBe(true);
  });

  it.each([
    "Please run /login · API Error: 401 Invalid authentication credentials",
    "Gateway refused the request · 403 Forbidden",
    "AWS authentication failed · check your profile",
    "AWS SSO credentials expired or invalid",
    "Google Cloud authentication failed",
    "Google Cloud credentials expired or invalid",
    "Microsoft Foundry authentication failed",
  ])("recognises the CLI's other API-error lead %s", (text) => {
    expect(isSyntheticApiError(assistant(text, "<synthetic>"))).toBe(true);
  });

  it("leaves every other <synthetic> line alone", () => {
    expect(isSyntheticApiError(assistant("No response requested.", "<synthetic>"))).toBe(false);
    expect(isSyntheticApiError(assistant("Something the CLI wrote", "<synthetic>"))).toBe(false);
    expect(isSyntheticApiError(assistant("Here is why: API Error: 500 happens when…", "<synthetic>"))).toBe(false);
    expect(isSyntheticApiError(assistant("Your AWS bill is due", "<synthetic>"))).toBe(false);
    expect(isSyntheticApiError(assistant("AWS is great and your credentials expired or invalid", "<synthetic>"))).toBe(false);
  });

  it("never fires for a model's own words", () => {
    expect(isSyntheticApiError(assistant("API Error: 500 means the server failed", "claude-opus-4-6"))).toBe(false);
    expect(isSyntheticApiError(assistant("API Error: 500"))).toBe(false);
    expect(isSyntheticApiError({ role: "user", type: "text", content: "API Error: 500", model: "<synthetic>" })).toBe(false);
  });
});

describe("linkifyErrorText", () => {
  it("links http(s) URLs and leaves sentence punctuation outside them", () => {
    expect(linkifyErrorText("Raise it at https://openrouter.ai/settings/keys, or use a key without a limit.")).toEqual([
      { text: "Raise it at " },
      { text: "https://openrouter.ai/settings/keys", href: "https://openrouter.ai/settings/keys" },
      { text: ", or use a key without a limit." },
    ]);
    expect(linkifyErrorText("(see http://example.test/a?b=1).")).toEqual([
      { text: "(see " },
      { text: "http://example.test/a?b=1", href: "http://example.test/a?b=1" },
      { text: ")." },
    ]);
  });

  it("keeps a closing bracket that belongs to the URL", () => {
    expect(linkifyErrorText("see https://en.wikipedia.org/wiki/Foo_(bar).")).toEqual([
      { text: "see " },
      { text: "https://en.wikipedia.org/wiki/Foo_(bar)", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
      { text: "." },
    ]);
    expect(linkifyErrorText("(docs: https://x.test/a_(b))")).toEqual([
      { text: "(docs: " },
      { text: "https://x.test/a_(b)", href: "https://x.test/a_(b)" },
      { text: ")" },
    ]);
  });

  it("stays fast on a long run of brackets after a URL", () => {
    const text = `see https://x.test/a${")".repeat(20_000)} and ${"(".repeat(10_000)}https://y.test/${")".repeat(20_000)}`;
    const started = performance.now();
    const parts = linkifyErrorText(text);
    expect(performance.now() - started).toBeLessThan(200);
    expect(parts.filter((p) => p.href).map((p) => p.href)).toEqual(["https://x.test/a", "https://y.test/"]);
  });

  it("never links anything but absolute http(s) URLs", () => {
    for (const text of ["javascript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd", "ftp://example.test/x", "www.example.test"]) {
      expect(linkifyErrorText(text)).toEqual([{ text }]);
    }
  });

  it("returns the text unchanged when there is no URL", () => {
    expect(linkifyErrorText("403 Key limit exceeded")).toEqual([{ text: "403 Key limit exceeded" }]);
    expect(linkifyErrorText("")).toEqual([]);
  });
});

describe("isStreamErrorPersisted — Claude Code JSON bodies", () => {
  it("compares a <synthetic> line as it is displayed (formatted)", () => {
    const raw = 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}';
    expect(isStreamErrorPersisted([user("hi"), assistant(raw, "<synthetic>")], "API Error: 500 Internal server error")).toBe(true);
  });
});
