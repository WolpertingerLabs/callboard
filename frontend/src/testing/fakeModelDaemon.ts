import { vi } from "vitest";
import type { ApiProfileSummary, ApiProfilesListing } from "shared/types/index.js";

/**
 * A daemon for the model pickers' tests, answering `fetch` itself so the real
 * api.ts builds and parses every request. Each scope's list holds one model
 * named after the engine and profile asked for (`only/claude-code-prof_a`), so
 * a list shown under the wrong profile names the profile it came from.
 */
export interface FakeAnswer {
  status?: number;
  body?: unknown;
  /** Settle only when this resolves. */
  wait?: Promise<unknown>;
}

const row = (id: string, extra: Partial<ApiProfileSummary> = {}): ApiProfileSummary => ({ id, name: id.toUpperCase(), ...extra });

export function profileListing(): ApiProfilesListing {
  return {
    profiles: {
      "claude-code": [row("default", { usesOpenRouter: false }), row("prof_a", { usesOpenRouter: true }), row("prof_b", { usesOpenRouter: true })],
      codex: [row("default", { usesOpenRouter: false }), row("prof_a", { usesOpenRouter: true }), row("prof_b", { usesOpenRouter: true })],
      pi: [
        row("default", { usesOpenRouter: true, piProviderId: "openrouter" }),
        row("prof_a", { usesOpenRouter: true, piProviderId: "openrouter" }),
        row("prof_ant", { usesOpenRouter: false, piProviderId: "anthropic" }),
      ],
      openrouter: [row("default"), row("prof_a")],
    },
    active: { "claude-code": "default", codex: "default", pi: "default", openrouter: "default" },
  };
}

export const scopedModel = (surface: string, profile: string) => `only/${surface}-${profile || "active"}`;

export function fakeModelDaemon() {
  /** Every request: method, path and query, and the body of a POST. */
  const requests: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  /** Overrides, by a substring of the URL; the first match answers. */
  const answers = new Map<string, FakeAnswer>();
  const daemon = { requests, answers, listing: profileListing() as ApiProfilesListing | null, systemInfo: {} as Record<string, unknown> };

  const orModel = (id: string) => ({ id, name: id, promptPrice: "0", completionPrice: "0", supportedParameters: [] });
  const reply = (url: URL): unknown => {
    const profile = url.searchParams.get("apiProfile");
    const key = { list: "key", fetchedAt: Date.now() };
    switch (url.pathname) {
      case "/api/openrouter/models": {
        const surface = url.searchParams.get("provider")!;
        return { models: [orModel(scopedModel(surface, profile ?? "none"))], aliases: [], ...key };
      }
      case "/api/pi/models": {
        const provider = url.searchParams.get("providerId")!;
        const id = provider === "openrouter" ? scopedModel("pi", profile ?? "none") : `${provider}-native`;
        return { providerId: provider, models: [{ value: id, displayName: "Name", description: "" }], ...(provider === "openrouter" && key) };
      }
      case "/api/voice/models":
        return {
          models: [{ id: scopedModel("voice", profile ?? "none"), name: "V", kind: "transcription" }],
          defaultModel: scopedModel("voice", profile ?? "none"),
          list: "key",
        };
      case "/api/voice/speech/models":
        return {
          models: [{ id: scopedModel("speech", profile ?? "none"), name: "S", voices: ["v"], defaultVoice: "v", formats: ["mp3"], mp3: true }],
          defaultModel: scopedModel("speech", profile ?? "none"),
          defaultVoice: "v",
          list: "key",
        };
      case "/api/codex/models":
        return { models: [{ id: "codex-native", name: "Codex native" }] };
      case "/api/codex/reasoning":
        return { provider: url.searchParams.get("provider"), route: "native", status: "known", efforts: ["low", `on-${profile ?? "active"}`] };
      case "/api/models/refresh":
        return { refreshed: true, ok: true };
      case "/api/system-info":
        return { codexConfigured: true, models: [{ value: "claude-native", displayName: "Claude native", description: "" }], ...daemon.systemInfo };
      case "/api/agent-settings/profiles":
        return daemon.listing;
      default:
        return {};
    }
  };

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    requests.push({ method: init?.method ?? "GET", url: url.pathname + url.search, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const [, custom] = [...answers].find(([part]) => (url.pathname + url.search).includes(part)) ?? [];
    await custom?.wait;
    const status = custom?.status ?? 200;
    const body = custom?.body ?? reply(url);
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  });
  return daemon;
}
