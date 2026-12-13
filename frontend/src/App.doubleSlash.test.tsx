// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { useLocation } from "react-router";

/**
 * `host//chat/<id>?space=<gone>`: a hand-typed or proxy-mangled double slash
 * plus a space that no longer exists. SpaceContext falls back to General and
 * rewrites the URL from `location.pathname`. react-router 7.18 refuses to
 * navigate to a `//` path (it is another host to a browser), which took the
 * whole app down where v6 collapsed it. main.tsx normalizes the address bar
 * before mounting (utils/leadingSlashes.test.ts); this renders App WITHOUT
 * that step, so SpaceContext's own collapse is what keeps it standing.
 */

const h = vi.hoisted(() => ({ checkClaudeStatus: vi.fn() }));

vi.mock("./api", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, ...h };
});

vi.mock("./components/SplitLayout", () => ({
  default: function SplitLayoutStub() {
    const location = useLocation();
    return <div data-testid="split-layout">{location.pathname + location.search}</div>;
  },
}));

import App from "./App";

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/auth/check") return new Response(JSON.stringify({ authenticated: true }));
      // A loaded space list without the URL's space: the fallback to General runs.
      if (url.startsWith("/api/spaces")) return new Response(JSON.stringify({ spaces: [] }));
      return new Response("{}");
    }),
  );
  h.checkClaudeStatus.mockResolvedValue({ loggedIn: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("App at a `//`-led path with a stale space", () => {
  it("falls back to General on the collapsed path instead of crashing", async () => {
    // A plain `//chat/abc` would be another host; the dot segment leaves the path as `//chat/abc`.
    window.history.replaceState(null, "", "/.//chat/abc?space=stale");
    expect(window.location.pathname).toBe("//chat/abc");

    render(<App />);

    await waitFor(() => expect(window.location.search).toBe("?space=default"));
    expect(window.location.pathname).toBe("/chat/abc");
    expect(screen.getByTestId("split-layout").textContent).toBe("/chat/abc?space=default");
  });
});
