import { describe, expect, it } from "vitest";
import { ListingError, listingErrorForLog, originForLog, plainApiBase } from "./openrouter-endpoint.js";

describe("plainApiBase", () => {
  it("accepts a plain http(s) root, without its trailing slashes", () => {
    expect(plainApiBase("https://openrouter.ai/api/v1/")).toBe("https://openrouter.ai/api/v1");
  });

  it.each([
    "https://user:secret@host.example/v1",
    "https://user@host.example/v1",
    "https://:secret@host.example/v1",
    "https://host.example/v1?",
    "https://host.example/v1#",
    "https://host.example/v1?a=b",
    "https://host.example/v1#frag",
    "file:///etc/passwd",
    "not a url",
  ])("refuses %s", (url) => expect(plainApiBase(url)).toBeNull());
});

describe("what a log line may say", () => {
  it("names a host by origin only", () => {
    expect(originForLog("https://user:pw@host.example/tenant-secret/v1/models?token=x")).toBe("https://host.example");
    expect(originForLog("nonsense secret")).not.toContain("secret");
  });

  it("repeats our own errors, and only the kind of anyone else's", () => {
    expect(listingErrorForLog(new ListingError("HTTP 502"))).toBe("HTTP 502");
    expect(listingErrorForLog(new TypeError("Failed to parse URL from https://host/secret"))).not.toContain("secret");
  });
});
