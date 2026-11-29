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

describe("formatProviderError — real-world shapes", () => {
  /**
   * OpenRouter's "requires more credits" 402 carries every earlier attempt in
   * `metadata.previous_errors`, so it runs past pi's 4000-char cap and is
   * recorded cut off — no longer valid JSON.
   */
  const previous = JSON.stringify({
    code: 402,
    message: `This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 105779. To increase, visit https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} and adjust the key's daily limit`,
  });
  const FULL_402 =
    "402: " +
    JSON.stringify({
      message: `This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 74045. To increase, visit https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} and adjust the key's daily limit`,
      code: 402,
      metadata: {
        limit_source: "openrouter_key_limit",
        remedy_hint: "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
        provider_name: null,
        previous_errors: Array.from({ length: 30 }, () => JSON.parse(previous)),
      },
    });
  const TRUNCATED_402 = `${FULL_402.slice(0, 4000)}... [truncated ${FULL_402.length - 4000} chars]`;

  it("unwraps a 402 body pi truncated, from its leading message and remedy hint", () => {
    expect(FULL_402.length).toBeGreaterThan(4000);
    expect(() => JSON.parse(TRUNCATED_402.slice(5))).toThrow();
    expect(formatProviderError(TRUNCATED_402)).toBe(
      `402 This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 74045. To increase, visit https://openrouter.ai/workspaces/default/keys/${FAKE_KEY_HASH} and adjust the key's daily limit\n` +
        "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
    );
  });

  it("decodes escapes in a salvaged message", () => {
    expect(formatProviderError('500: {"message":"bad \\"quote\\" here\\nline two","code":500,"metadata":{"x":[1,2')).toBe('500 bad "quote" here\nline two');
  });

  it("leaves ordinary text with braces alone", () => {
    const body = 'Invalid request body {"model": "x", "input": []}: missing field `input`';
    expect(formatProviderError(body)).toBe(body);
    const schema = "Error parsing tool schema at .properties{type: object}";
    expect(formatProviderError(schema)).toBe(schema);
  });

  it("does not present a non-HTTP code as a status", () => {
    expect(formatProviderError(JSON.stringify({ code: -32000, message: "rpc failed" }))).toBe("rpc failed");
    expect(formatProviderError(JSON.stringify({ code: 1001, message: "app error" }))).toBe("app error");
    expect(formatProviderError(JSON.stringify({ code: 429, message: "slow down" }))).toBe("429 slow down");
  });

  it("unwraps Claude Code's `API Error: NNN {json}` and keeps the lead", () => {
    const raw = 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"},"request_id":"req_000"}';
    // The request id is kept — it is what Anthropic support asks for.
    expect(formatProviderError(raw)).toBe("API Error: 500 Internal server error (request_id: req_000)");
    const auth = "Failed to authenticate. API Error: 403 " + JSON.stringify({ error: { message: "Key limit exceeded (daily limit).", code: 403 } });
    expect(formatProviderError(auth)).toBe("Failed to authenticate. API Error: 403 Key limit exceeded (daily limit).");
    // Already-plain Claude Code text is untouched.
    expect(formatProviderError("Failed to authenticate. API Error: 403 Key limit exceeded (daily limit).")).toBe(
      "Failed to authenticate. API Error: 403 Key limit exceeded (daily limit).",
    );
  });

  it("keeps a request_id from a body pi truncated", () => {
    expect(formatProviderError('500: {"message":"boom","request_id":"req_123","metadata":{"x":[1,')).toBe("500 boom (request_id: req_123)");
  });

  it("leaves a tag mentioned in prose alone (N1)", () => {
    for (const text of ["Expected a <div> element in tool output, got text", "Parameter <title> is required for this tool", "Error: <br> is not allowed"]) {
      expect(formatProviderError(text)).toBe(text);
    }
  });

  it("keeps a short message made of a few tags (not a page)", () => {
    const text = "Invalid content: <p>hi</p><p>there</p><p>x</p>";
    expect(formatProviderError(text)).toBe(text);
    expect(formatProviderError("<p>a</p><p>b</p><p>c</p><p>d</p>")).toBe("<p>a</p><p>b</p><p>c</p><p>d</p>");
  });

  it("drops a long tag-dominated body with no document tag", () => {
    const page = `<table class="error">${"<tr><td><span>x</span></td></tr>".repeat(20)}</table>`;
    expect(page.length).toBeGreaterThan(400);
    expect(formatProviderError(`503 Service Unavailable: ${page}, url: https://x.test/v1`)).toBe(
      "503 Service Unavailable: (HTML error page omitted), url: https://x.test/v1",
    );
  });

  it("drops markup that is the whole message, after an optional status line", () => {
    expect(formatProviderError("<html><head><title>502</title></head><body>bad</body></html>")).toBe("(HTML error page omitted)");
    expect(formatProviderError("503 Service Unavailable: <!doctype html><p>down</p>, url: https://x.test/v1")).toBe(
      "503 Service Unavailable: (HTML error page omitted), url: https://x.test/v1",
    );
  });

  it("reads a status only where a status goes (N2)", () => {
    const prose = 'Unknown field at index 200 {"message":"foo"}';
    expect(formatProviderError(prose)).toBe(prose);
    expect(formatProviderError('Error: 429 {"message":"slow down"}')).toBe("Error: 429 slow down");
    expect(formatProviderError('unexpected status 400 {"error":{"message":"bad"}}')).toBe("unexpected status 400 bad");
  });

  it("stays fast on pathological input", () => {
    const started = performance.now();
    formatProviderError(".a{".repeat(40_000));
    formatProviderError("unexpected status 403 Forbidden: " + "body{a:b;".repeat(40_000));
    formatProviderError("500: " + '{"message":"'.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("maskSecrets", () => {
  it.each([
    ["key sk-or-v1-abcdef0123456789abcdef rejected", "key sk-[redacted] rejected"],
    ["bad key sk-ant-api03-ABCDEFGHIJKLMNOP", "bad key sk-[redacted]"],
    ["Authorization: Bearer abc.def.ghi-jkl_mnop", "Authorization: Bearer [redacted]"],
    ["https://example.test/v1?api_key=SECRETSECRET&x=1", "https://example.test/v1?api_key=[redacted]&x=1"],
    ['{"api_key": "SECRETSECRET123"}', '{"api_key": "[redacted]"}'],
    ["google key AIzaSyA0000000000000000000000000000000_0 refused", "google key AIza[redacted] refused"],
    ['{"key": "abc123", "token": "tok_000"}', '{"key": "[redacted]", "token": "[redacted]"}'],
    ['{"x-goog-api-key":"short"}', '{"x-goog-api-key":"[redacted]"}'],
    ['token "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLWZha2U" expired', 'token "eyJ[redacted]" expired'],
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
