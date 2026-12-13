/**
 * The New Chat panel's API profile picker: it starts on the last choice for
 * the engine (else the active profile), falls back visibly when the
 * remembered profile was deleted, keeps one choice per engine, and sends and
 * remembers the pick when the chat is created.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "../testing/router";
import { Route, Routes, useLocation } from "react-router";
import NewChatPanel from "./NewChatPanel";
import { resetSystemInfoCache } from "../api";
import { addRecentDirectory, getDefaultApiProfiles, saveDefaultApiProfile, saveDefaultProvider } from "../utils/localStorage";

const listing = {
  profiles: {
    "claude-code": [
      { id: "default", name: "Regular" },
      { id: "prof_hipaa", name: "HIPAA", openRouterProfileId: "none" },
    ],
    codex: [{ id: "default", name: "Default" }],
    pi: [
      { id: "default", name: "Default" },
      { id: "prof_pi", name: "pi HIPAA" },
    ],
    openrouter: [{ id: "default", name: "Default" }],
  },
  active: { "claude-code": "default", codex: "default", pi: "prof_pi", openrouter: "default" },
};

function serve() {
  return vi.fn((url: string) => {
    const path = String(url);
    if (path.includes("/agent-settings/profiles")) return Promise.resolve({ ok: true, json: async () => listing });
    if (path.includes("/system-info")) return Promise.resolve({ ok: true, json: async () => ({ version: "1.0.0", codexConfigured: true }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
}

/** Where the panel navigated, and with which route state — rendered, then read back off the DOM. */
function Landed() {
  const state = useLocation().state as Record<string, unknown>;
  return (
    <div>
      navigated to new chat
      <pre data-testid="route-state">{JSON.stringify(state)}</pre>
    </div>
  );
}
const routeState = () => JSON.parse(screen.getByTestId("route-state").textContent ?? "null") as Record<string, unknown>;

const app = () => (
  <MemoryRouter>
    <Routes>
      <Route path="/" element={<NewChatPanel onClose={() => {}} />} />
      <Route path="/chat/new" element={<Landed />} />
    </Routes>
  </MemoryRouter>
);

beforeEach(() => {
  resetSystemInfoCache();
  localStorage.clear();
  saveDefaultProvider("claude-code");
  addRecentDirectory("/tmp/recent-project");
  vi.stubGlobal("fetch", serve());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const picker = () => screen.findByLabelText("API profile") as Promise<HTMLSelectElement>;

describe("New Chat: API profile", () => {
  it("starts on the active profile, sends the pick explicitly, and remembers it for the engine", async () => {
    render(app());
    const select = await picker();
    await waitFor(() => expect(select.value).toBe("default"));
    fireEvent.change(select, { target: { value: "prof_hipaa" } });
    fireEvent.click(screen.getByTitle("/tmp/recent-project"));
    await screen.findByText("navigated to new chat");
    expect(routeState()).toMatchObject({ provider: "claude-code", apiProfile: "prof_hipaa" });
    expect(getDefaultApiProfiles()).toEqual({ "claude-code": "prof_hipaa" });
  });

  it("starts on the last choice", async () => {
    saveDefaultApiProfile("claude-code", "prof_hipaa");
    render(app());
    const select = await picker();
    await waitFor(() => expect(select.value).toBe("prof_hipaa"));
  });

  it("a remembered profile that was deleted falls back to the active one, and says so", async () => {
    saveDefaultApiProfile("claude-code", "prof_deleted");
    render(app());
    const select = await picker();
    await waitFor(() => expect(select.value).toBe("default"));
    expect(screen.getByRole("status").textContent).toMatch(/you used last no longer exists.*Regular/);
    fireEvent.click(screen.getByTitle("/tmp/recent-project"));
    await screen.findByText("navigated to new chat");
    // The stale id is never sent.
    expect(routeState().apiProfile).toBe("default");
  });

  it("each engine keeps its own choice; an engine with only Default shows no picker", async () => {
    saveDefaultApiProfile("claude-code", "prof_hipaa");
    render(app());
    await waitFor(async () => expect((await picker()).value).toBe("prof_hipaa"));
    fireEvent.click(screen.getByRole("button", { name: /^pi$/i }));
    await waitFor(async () => expect((await picker()).value).toBe("prof_pi"));
    fireEvent.click(screen.getByRole("button", { name: /codex/i }));
    await waitFor(() => expect(screen.queryByLabelText("API profile")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /claude/i }));
    await waitFor(async () => expect((await picker()).value).toBe("prof_hipaa"));
  });

  it("does not create a chat before the profile list has settled", async () => {
    let answer: (value: unknown) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (String(url).includes("/agent-settings/profiles")) return new Promise((resolve) => (answer = resolve));
        if (String(url).includes("/system-info")) return Promise.resolve({ ok: true, json: async () => ({ version: "1.0.0", codexConfigured: true }) });
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }),
    );
    render(app());
    expect(await screen.findByText("Loading API profiles…")).toBeTruthy();
    const recent = screen.getByTitle("/tmp/recent-project") as HTMLButtonElement;
    expect(recent.disabled).toBe(true);
    fireEvent.click(recent);
    expect(screen.queryByText("navigated to new chat")).toBeNull();
    answer({ ok: true, json: async () => listing });
    await picker();
    fireEvent.click(screen.getByTitle("/tmp/recent-project"));
    await screen.findByText("navigated to new chat");
    expect(routeState().apiProfile).toBe("default");
  });

  it("a listing that fails (500) is not 'no profiles': Create stays refused, saying so, until Retry loads it", async () => {
    saveDefaultApiProfile("claude-code", "prof_hipaa");
    let failing = true;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (String(url).includes("/agent-settings/profiles"))
          return Promise.resolve(
            failing ? { ok: false, status: 500, json: async () => ({ error: "boom" }) } : { ok: true, status: 200, json: async () => listing },
          );
        if (String(url).includes("/system-info")) return Promise.resolve({ ok: true, json: async () => ({ version: "1.0.0", codexConfigured: true }) });
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }),
    );
    render(app());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Couldn't load API profiles/);
    const recent = screen.getByTitle("/tmp/recent-project") as HTMLButtonElement;
    expect(recent.disabled).toBe(true);
    fireEvent.click(recent);
    expect(screen.queryByText("navigated to new chat")).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect((await picker()).value).toBe("prof_hipaa"));
    fireEvent.click(screen.getByTitle("/tmp/recent-project"));
    await screen.findByText("navigated to new chat");
    expect(routeState().apiProfile).toBe("prof_hipaa");
  });
});
