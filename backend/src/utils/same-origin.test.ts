import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { isUnsafeMethod, parseTrustedOrigins, sameOriginError } from "./same-origin.js";
import { isHighRiskEnvKey } from "./dotenv-format.js";

function req(headers: Record<string, string>, remoteAddress = "192.168.1.20"): Request {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { headers: lower, socket: { remoteAddress }, get: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
}

const HOST = "callboard.lan:8000";
const NONE = new Set<string>();
const check = (headers: Record<string, string>, remote?: string, trusted: ReadonlySet<string> = NONE) =>
  sameOriginError(req({ host: HOST, ...headers }, remote), trusted);

describe("unsafe methods", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE", "post", "PROPFIND"])("%s is checked", (m) => expect(isUnsafeMethod(m)).toBe(true));
  it.each(["GET", "HEAD", "OPTIONS"])("%s is not", (m) => expect(isUnsafeMethod(m)).toBe(false));
});

describe("sameOriginError", () => {
  it("accepts this server's own origin", () => {
    expect(check({ origin: "http://callboard.lan:8000" })).toBeUndefined();
    expect(check({ origin: "http://callboard.lan:8000", "sec-fetch-site": "same-origin" })).toBeUndefined();
    expect(check({ origin: "http://callboard.lan:8000", "sec-fetch-site": "none" })).toBeUndefined();
  });

  it.each([
    ["another port on the same host", "http://callboard.lan:8001"],
    ["a sibling subdomain", "http://evil.callboard.lan:8000"],
    ["a cross-site page", "https://evil.example"],
    ["the host without its port", "http://callboard.lan"],
    ["a non-http scheme", "file://callboard.lan:8000"],
  ])("refuses %s", (_label, origin) => {
    expect(check({ origin })).toBeDefined();
  });

  it("refuses an opaque origin, and does not fall back to Referer for it", () => {
    expect(check({ origin: "null" })).toMatch(/opaque/);
    expect(check({ origin: "null", referer: "http://callboard.lan:8000/chat/1" })).toMatch(/opaque/);
  });

  it("refuses a request that names no origin at all", () => {
    expect(check({})).toMatch(/neither an Origin nor a Referer/);
    expect(check({ "sec-fetch-site": "same-origin" })).toMatch(/neither/);
  });

  it("falls back to Referer only when Origin is absent", () => {
    expect(check({ referer: "http://callboard.lan:8000/chat/abc?x=1" })).toBeUndefined();
    expect(check({ referer: "http://callboard.lan:8001/" })).toBeDefined();
    expect(check({ origin: "http://callboard.lan:8001", referer: "http://callboard.lan:8000/" })).toBeDefined();
    expect(check({ referer: "not a url" })).toMatch(/Referer/);
  });

  it.each([
    ["same-site", "same-site"],
    ["cross-site", "cross-site"],
    ["<script>x</script>", "unrecognised"],
  ])("refuses Sec-Fetch-Site: %s even with a matching Origin, naming it by a fixed label", (site, label) => {
    const reason = check({ origin: "http://callboard.lan:8000", "sec-fetch-site": site });
    expect(reason).toContain(`Sec-Fetch-Site: ${label})`);
    if (label === "unrecognised") expect(reason).not.toContain(site);
  });

  it("normalises default ports on both sides", () => {
    const viaTls = { "x-forwarded-proto": "https" };
    expect(sameOriginError(req({ ...viaTls, host: "callboard.example:443", origin: "https://callboard.example" }, "127.0.0.1"), NONE)).toBeUndefined();
    expect(sameOriginError(req({ ...viaTls, host: "Callboard.Example", origin: "https://callboard.example" }, "127.0.0.1"), NONE)).toBeUndefined();
    expect(sameOriginError(req({ host: "callboard.lan:80", origin: "http://callboard.lan" }), NONE)).toBeUndefined();
  });

  it("refuses a Host header that is not a bare authority", () => {
    expect(sameOriginError(req({ host: "callboard.lan:8000/x", origin: "http://callboard.lan:8000" }), NONE)).toBeDefined();
    expect(sameOriginError(req({ origin: "http://callboard.lan:8000" }), NONE)).toBeDefined();
  });

  describe("behind a reverse proxy", () => {
    it("accepts an https page on a plain connection (a TLS terminator that sends no X-Forwarded-Proto) only when the browser says same-origin", () => {
      expect(check({ origin: "https://callboard.lan:8000", "sec-fetch-site": "same-origin" })).toBeUndefined();
      // No Fetch Metadata (an older browser), or `none`: the scheme must match what the daemon saw.
      expect(check({ origin: "https://callboard.lan:8000" })).toMatch(/plain http/);
      expect(check({ origin: "https://callboard.lan:8000", "sec-fetch-site": "none" })).toMatch(/plain http/);
      // The port-less case the scheme check exists for: an http page on the TLS host's port 80.
      expect(sameOriginError(req({ host: "callboard.example", origin: "https://callboard.example" }), NONE)).toMatch(/plain http/);
      expect(sameOriginError(req({ host: "callboard.example", origin: "http://callboard.example" }), NONE)).toBeUndefined();
    });

    it("requires https once the request is known to have arrived over https", () => {
      const viaTls = { host: "callboard.example", "x-forwarded-proto": "https" };
      expect(sameOriginError(req({ ...viaTls, origin: "https://callboard.example" }, "127.0.0.1"), NONE)).toBeUndefined();
      expect(sameOriginError(req({ ...viaTls, origin: "http://callboard.example" }, "127.0.0.1"), NONE)).toMatch(/plain http/);
    });

    it("trusts X-Forwarded-Host (its last entry) from a loopback socket only", () => {
      const proxied = {
        host: "127.0.0.1:8000",
        origin: "https://callboard.example",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "spoofed.example, callboard.example",
      };
      expect(sameOriginError(req(proxied, "127.0.0.1"), NONE)).toBeUndefined();
      expect(sameOriginError(req(proxied, "::ffff:127.0.0.1"), NONE)).toBeUndefined();
      expect(sameOriginError(req(proxied, "192.168.1.20"), NONE)).toBeDefined();
      expect(sameOriginError(req({ ...proxied, "x-forwarded-host": "callboard.example, spoofed.example" }, "127.0.0.1"), NONE)).toBeDefined();
    });

    it("accepts an origin listed in CALLBOARD_TRUSTED_ORIGINS, and only exactly", () => {
      const trusted = new Set(parseTrustedOrigins("https://callboard.example").accepted);
      const rewritten = { host: "10.0.0.5:8000" };
      expect(sameOriginError(req({ ...rewritten, origin: "https://callboard.example" }), trusted)).toBeUndefined();
      expect(sameOriginError(req({ ...rewritten, origin: "https://callboard.example:8443" }), trusted)).toBeDefined();
      expect(sameOriginError(req({ ...rewritten, origin: "http://callboard.example" }), trusted)).toBeDefined();
      expect(sameOriginError(req({ ...rewritten, origin: "https://evil.callboard.example" }), trusted)).toBeDefined();
      // Fetch Metadata still applies to a trusted origin.
      expect(sameOriginError(req({ ...rewritten, origin: "https://callboard.example", "sec-fetch-site": "same-site" }), trusted)).toBeDefined();
    });
  });
});

describe("parseTrustedOrigins", () => {
  it("accepts exact http(s) origins, normalised and de-duplicated", () => {
    expect(parseTrustedOrigins(" https://Callboard.Example , http://10.0.0.5:8080 https://callboard.example/ https://callboard.example:443").accepted).toEqual([
      "https://callboard.example",
      "http://10.0.0.5:8080",
    ]);
    expect(parseTrustedOrigins("").accepted).toEqual([]);
  });

  it.each([
    ["null", /opaque/],
    ["NULL", /opaque/],
    ["https://*.example.com", /wildcard/],
    ["*", /wildcard/],
    ["https://callboard.example/app", /path/],
    ["https://callboard.example/?x=1", /path/],
    ["https://callboard.example#top", /path/],
    ["https://user:pw@callboard.example", /credentials/],
    ["ftp://callboard.example", /http and https/],
    ["callboard.example", /not a URL/],
  ])("drops %s", (entry, reason) => {
    const { accepted, rejected } = parseTrustedOrigins(`https://ok.example,${entry}`);
    expect(accepted).toEqual(["https://ok.example"]);
    expect(rejected).toEqual([{ entry, reason: expect.stringMatching(reason) }]);
  });
});

describe("CALLBOARD_TRUSTED_ORIGINS comes from the process environment only", () => {
  it("is read when the module loads, so a later .env assignment is never seen", async () => {
    const before = process.env.CALLBOARD_TRUSTED_ORIGINS;
    try {
      process.env.CALLBOARD_TRUSTED_ORIGINS = "https://from-process.example";
      vi.resetModules();
      const loaded = await import("./same-origin.js");
      // What index.ts does after its imports: apply a .env over process.env.
      process.env.CALLBOARD_TRUSTED_ORIGINS = "https://from-dotenv.example";
      expect([...loaded.TRUSTED_ORIGINS]).toEqual(["https://from-process.example"]);
      const info = vi.fn();
      loaded.reportTrustedOrigins({ info, warn: vi.fn() });
      expect(info).toHaveBeenCalledWith(expect.stringContaining("https://from-process.example"));
      expect(info.mock.calls.join()).not.toContain("from-dotenv");
    } finally {
      if (before === undefined) delete process.env.CALLBOARD_TRUSTED_ORIGINS;
      else process.env.CALLBOARD_TRUSTED_ORIGINS = before;
      vi.resetModules();
    }
  });

  it("is warned about when a .env assigns it", () => {
    expect(isHighRiskEnvKey("CALLBOARD_TRUSTED_ORIGINS")).toBe(true);
  });

  it("warns about each dropped entry at boot", async () => {
    const before = process.env.CALLBOARD_TRUSTED_ORIGINS;
    try {
      process.env.CALLBOARD_TRUSTED_ORIGINS = "https://*.example, null";
      vi.resetModules();
      const loaded = await import("./same-origin.js");
      const warn = vi.fn();
      const info = vi.fn();
      loaded.reportTrustedOrigins({ info, warn });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(info).not.toHaveBeenCalled();
      expect(loaded.TRUSTED_ORIGINS.size).toBe(0);
    } finally {
      if (before === undefined) delete process.env.CALLBOARD_TRUSTED_ORIGINS;
      else process.env.CALLBOARD_TRUSTED_ORIGINS = before;
      vi.resetModules();
    }
  });
});
