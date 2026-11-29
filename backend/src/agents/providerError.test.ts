import { describe, expect, it } from "vitest";
import { formatProviderError, maskSecrets, PROVIDER_ERROR_FALLBACK } from "./providerError.js";

// Shapes taken from real failures, with every identifier replaced by a fake.
const FAKE_KEY_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

/** pi's `errorMessage` for an OpenRouter key-limit refusal: `<status>: <body>`. */
const PI_KEY_LIMIT_403 =
  "403: " +
  JSON.stringify({
    message: `Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} $50.30 of $50.00 used; resets 2026-11-29T00:00:00.000Z.`,
    code: 403,
    metadata: {
      limit_source: "openrouter_key_limit",
      remedy_hint: "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
      scope: "key_limit",
      limit_usd: 50,
      spend_usd: 50.30147,
      resets_at: "2026-11-29T00:00:00.000Z",
    },
  });

const PI_CREDITS_402 =
  "402: " +
  JSON.stringify({
    message: `This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 74045. To increase, visit https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} and upgrade to a paid account`,
    code: 402,
  });

/** Codex's message for a Cloudflare refusal: the CLI cuts the HTML page off with an ellipsis. */
const CODEX_CLOUDFLARE_403 =
  "unexpected status 403 Forbidden: body{font-family:Arial,Helvetica,sans-serif}.container{align-items:center;display:flex;flex-direction:column;height:100%;justify-content:center;width:100%}@keyframes enlarge-appear{0%{opacity:0;trans…, url: https://openrouter.ai/api/v1/responses, cf-ray: 0123456789abcdef-XXX";

describe("formatProviderError", () => {
  it("unwraps pi's `<status>: {json}` into the provider's own message, plus its remedy hint", () => {
    expect(formatProviderError(PI_KEY_LIMIT_403)).toBe(
      `403 Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} $50.30 of $50.00 used; resets 2026-11-29T00:00:00.000Z.\n` +
        "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
    );
  });

  it("unwraps a body with no remedy hint", () => {
    expect(formatProviderError(PI_CREDITS_402)).toMatch(/^402 This request requires more credits, or fewer max_tokens\. /);
    expect(formatProviderError(PI_CREDITS_402)).not.toContain("{");
  });

  it("unwraps an OpenAI-style `{type, status, error: {message}}` body", () => {
    const raw = JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: "Bad request: something", code: "bad" } });
    expect(formatProviderError(raw)).toBe("400 Bad request: something");
  });

  it("replaces a cut-off HTML error page but keeps the status line, url and ray id", () => {
    expect(formatProviderError(CODEX_CLOUDFLARE_403)).toBe(
      "unexpected status 403 Forbidden: (HTML error page omitted), url: https://openrouter.ai/api/v1/responses, cf-ray: 0123456789abcdef-XXX",
    );
  });

  it("drops a full HTML document", () => {
    expect(formatProviderError("502 Bad Gateway: <!DOCTYPE html><html><body><h1>oops</h1></body></html>")).toBe("502 Bad Gateway: (HTML error page omitted)");
  });

  it("passes plain text through unchanged", () => {
    expect(formatProviderError("Connection reset by peer")).toBe("Connection reset by peer");
    expect(formatProviderError("401: not json at all")).toBe("401: not json at all");
  });

  it("never returns an empty message", () => {
    expect(formatProviderError(undefined)).toBe(PROVIDER_ERROR_FALLBACK);
    expect(formatProviderError("   ")).toBe(PROVIDER_ERROR_FALLBACK);
    expect(formatProviderError(null)).toBe(PROVIDER_ERROR_FALLBACK);
  });

  it("is idempotent, so the live and persisted copies compare equal", () => {
    for (const raw of [PI_KEY_LIMIT_403, PI_CREDITS_402, CODEX_CLOUDFLARE_403, "plain", "Authorization: Bearer abcdefghijklmnop"]) {
      const once = formatProviderError(raw);
      expect(formatProviderError(once)).toBe(once);
    }
  });

  it("caps a huge body", () => {
    expect(formatProviderError("x".repeat(10_000)).length).toBeLessThanOrEqual(2000);
  });
});

describe("maskSecrets", () => {
  it.each([
    ["key sk-or-v1-abcdef0123456789abcdef rejected", "key sk-[redacted] rejected"],
    ["bad key sk-ant-api03-ABCDEFGHIJKLMNOP", "bad key sk-[redacted]"],
    ["Authorization: Bearer abc.def.ghi-jkl_mnop", "Authorization: Bearer [redacted]"],
    ["https://example.test/v1?api_key=SECRETSECRET&x=1", "https://example.test/v1?api_key=[redacted]&x=1"],
    ['{"api_key": "SECRETSECRET123"}', '{"api_key": "[redacted]"}'],
  ])("masks %s", (raw, masked) => {
    expect(maskSecrets(raw)).toBe(masked);
    expect(maskSecrets(masked)).toBe(masked);
  });

  it("masks inside an unwrapped provider message", () => {
    const raw = "401: " + JSON.stringify({ message: "Invalid key sk-or-v1-0123456789abcdef0123", code: 401 });
    expect(formatProviderError(raw)).toBe("401 Invalid key sk-[redacted]");
  });

  it("leaves ordinary text, URLs and ids alone", () => {
    const text = `Manage it using https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} (task-runner, desk-lamp)`;
    expect(maskSecrets(text)).toBe(text);
  });
});
