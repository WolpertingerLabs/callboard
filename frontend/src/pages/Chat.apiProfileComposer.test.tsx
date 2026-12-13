/**
 * The API profile refusals as the user meets them: in the real composer, not a
 * stub. Every refusal is visible where the user is typing, and a refused send
 * sends nothing.
 *
 * - /chat/new while the profile listing failed (an error, or no answer in
 *   time): "Couldn't load API profiles" with Retry, and nothing is created
 *   until it loads. An older daemon (404) is not a failure: no profile UI, and
 *   the chat starts as it always did.
 * - A chat on a deleted profile: the reason is shown, Enter does nothing.
 * - Alt+Enter (hold) while a profile switch is staged: the send menu opens with
 *   the reason, and nothing is held.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "../testing/router";
import { Route, Routes } from "react-router";
import Chat from "./Chat";
import { resetQuoteTraysForTests } from "../hooks/useQuoteTray";
import { saveDefaultApiProfile } from "../utils/localStorage";

const FOLDER = "/tmp/project";
const LISTING = {
  profiles: {
    "claude-code": [
      { id: "default", name: "Regular" },
      { id: "prof_hipaa", name: "HIPAA", openRouterProfileId: "none" },
    ],
    codex: [{ id: "default", name: "Default" }],
    pi: [{ id: "default", name: "Default" }],
    openrouter: [{ id: "default", name: "Default" }],
  },
  active: { "claude-code": "default", codex: "default", pi: "default", openrouter: "default" },
};

type ProfilesAnswer = "listing" | "500" | "404" | "hang";
const state = vi.hoisted(() => ({
  profiles: [] as string[],
  running: false,
  metadata: "{}",
}));

vi.mock("../api/computerUse", () => ({ computerUseClient: { status: vi.fn(), open: vi.fn(), observe: vi.fn(), control: vi.fn(), action: vi.fn() } }));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    // The real fetchApiProfiles over the fake server below, with a short timeout so a hang fails fast.
    fetchApiProfiles: (opts: { signal?: AbortSignal } = {}) => actual.fetchApiProfiles({ ...opts, timeoutMs: 100 }),
    getChat: vi.fn(async (id: string) => ({ id, title: "Work", folder: FOLDER, is_git_repo: false, metadata: state.metadata, slash_commands: [] })),
    getChatTree: vi.fn(async (id: string) => ({
      targetChatId: id,
      rootChatId: id,
      ancestors: [],
      tree: { chatId: id, title: "Work", provider: "claude-code", status: "ongoing", folder: FOLDER, createdAt: "", updatedAt: "", children: [] },
    })),
    getMessages: vi.fn(async () => [
      { role: "user", type: "text", content: "first question", timestamp: "2026-01-01T10:00:00.000Z" },
      { role: "assistant", type: "text", content: "first answer", timestamp: "2026-01-01T10:00:01.000Z" },
    ]),
    getPending: vi.fn(async () => null),
    getActivity: vi.fn(async () => ({ activities: [], conditionWatch: null, awaitingChildren: 0, heldMessages: [] })),
    markAsRead: vi.fn(async () => ({})),
    getSlashCommandsAndPlugins: vi.fn(async () => ({ slashCommands: [], plugins: [] })),
    getSystemInfo: vi.fn(async () => ({})),
    getMcpTools: vi.fn(async () => ({ tools: [], servers: [] })),
    listKeywords: vi.fn(async () => ({ keywords: [] })),
    getNewChatInfo: vi.fn(async () => ({ folder: FOLDER, slash_commands: [], plugins: [] })),
  };
});
vi.mock("../contexts/SessionContext", () => ({
  useIsSessionActive: (id?: string) => (id && state.running ? { type: "web", startedAt: 1 } : null),
  useMetadataVersion: () => 0,
}));
vi.mock("../components/GitDiffView", () => ({ default: () => <div /> }));
vi.mock("../components/ChatDebugPanel", () => ({ default: () => <div /> }));

const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

function answerProfiles(signal: AbortSignal | null | undefined) {
  const answer = (state.profiles.shift() ?? "listing") as ProfilesAnswer;
  if (answer === "500") return Promise.resolve(json(500, { error: "boom" }));
  if (answer === "404") return Promise.resolve(json(404, { error: "Not found" }));
  if (answer === "hang")
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  return Promise.resolve(json(200, LISTING));
}

const posts = (path: string) =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url, init]) => String(url) === path && (init?.method ?? "GET") === "POST")
    .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : init?.body));

beforeEach(() => {
  state.profiles = [];
  state.running = false;
  state.metadata = "{}";
  localStorage.clear();
  resetQuoteTraysForTests();
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  for (const name of ["IntersectionObserver", "ResizeObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.endsWith("/agent-settings/profiles")) return answerProfiles(init?.signal);
      if ((url === "/api/chats/new/message" || url === "/api/chats/original/message") && method === "POST") {
        return { ok: true, status: 200, body: new ReadableStream({ start() {} }), json: async () => ({}) };
      }
      return json(200, {});
    }),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const composer = () => screen.getByPlaceholderText(/Send a message/) as HTMLTextAreaElement;
const typeAndPress = (text: string, init: { altKey?: boolean } = {}) => {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: "Enter", ...init });
};

function renderNewChat() {
  return render(
    <MemoryRouter initialEntries={[{ pathname: "/chat/new", search: `?folder=${encodeURIComponent(FOLDER)}` }]}>
      <Routes>
        <Route path="/chat/new" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderChat() {
  return render(
    <MemoryRouter initialEntries={["/chat/original"]}>
      <Routes>
        <Route path="/chat/:id" element={<Chat />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("/chat/new and the profile listing", () => {
  it.each([
    ["an error status", "500"],
    ["no answer in time", "hang"],
  ] as const)("%s: Send is refused, saying so, with Retry; after Retry it sends, naming the profile", async (_label, failure) => {
    state.profiles = [failure, "listing"];
    renderNewChat();
    const reason = await screen.findByTestId("send-blocked-reason", {}, { timeout: 3000 });
    await waitFor(() => expect(reason.textContent).toMatch(/Couldn't load API profiles/));
    typeAndPress("PHI-20");
    expect(posts("/api/chats/new/message")).toEqual([]);
    expect(composer().value).toBe("PHI-20");
    fireEvent.click(within(reason).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId("send-blocked-reason")).toBeNull());
    await act(async () => {
      fireEvent.keyDown(composer(), { key: "Enter" });
    });
    await waitFor(() => expect(posts("/api/chats/new/message")).toHaveLength(1));
    expect(posts("/api/chats/new/message")[0]).toMatchObject({ prompt: "PHI-20", apiProfile: "default" });
  });

  it("reached directly, it shows the remembered profile in the header, and sends that one", async () => {
    saveDefaultApiProfile("claude-code", "prof_hipaa");
    renderNewChat();
    await waitFor(() => expect(screen.getByTestId("api-profile-chip").textContent).toContain("HIPAA"));
    await act(async () => {
      typeAndPress("PHI-21");
    });
    await waitFor(() => expect(posts("/api/chats/new/message")).toHaveLength(1));
    expect(posts("/api/chats/new/message")[0]).toMatchObject({ prompt: "PHI-21", apiProfile: "prof_hipaa" });
  });

  it("an older daemon (404) is not a failure: nothing is refused, and no profile is named", async () => {
    state.profiles = ["404"];
    renderNewChat();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/agent-settings/profiles"))).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("send-blocked-reason")).toBeNull());
    await act(async () => {
      typeAndPress("hello");
    });
    await waitFor(() => expect(posts("/api/chats/new/message")).toHaveLength(1));
    expect(posts("/api/chats/new/message")[0]).not.toHaveProperty("apiProfile");
  });
});

describe("an existing chat, in the real composer", () => {
  it("on a deleted profile: the reason is shown under the composer, and Enter sends nothing", async () => {
    state.metadata = JSON.stringify({ apiProfileId: "prof_gone" });
    renderChat();
    await screen.findByText("first answer");
    const reason = await screen.findByTestId("send-blocked-reason");
    expect(reason.textContent).toMatch(/API profile was deleted\. Pick a profile/);
    typeAndPress("PHI-5");
    expect(posts("/api/chats/original/message")).toEqual([]);
    expect(composer().value).toBe("PHI-5");
  });

  it("on a deleted profile during a run: the reason says to wait or stop (the Model item is hidden then)", async () => {
    state.metadata = JSON.stringify({ apiProfileId: "prof_gone" });
    state.running = true;
    renderChat();
    const reason = await screen.findByTestId("send-blocked-reason");
    expect(reason.textContent).toMatch(/Wait for the current run to finish \(or stop it\)/);
  });

  it("Alt+Enter while a switch is staged: the send menu opens with the reason, and nothing is held", async () => {
    const view = renderChat();
    await screen.findByText("first answer");
    // Stage HIPAA through the composer's own menu: ☰ → Model → API profile.
    fireEvent.click(screen.getByTitle("More actions"));
    fireEvent.click(await screen.findByTitle("Change the Anthropic model for this chat"));
    fireEvent.change(await screen.findByLabelText("API profile"), { target: { value: "prof_hipaa" } });
    await screen.findByTestId("api-profile-chip");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // Another tab starts a run.
    state.running = true;
    view.rerender(
      <MemoryRouter initialEntries={["/chat/original"]}>
        <Routes>
          <Route path="/chat/:id" element={<Chat />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: "More ways to send" });
    typeAndPress("PHI-3", { altKey: true });
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toMatch(/switch to the HIPAA API profile is staged/i);
    expect(posts("/api/chats/original/held")).toEqual([]);
    expect(posts("/api/chats/original/message")).toEqual([]);
    expect(composer().value).toBe("PHI-3");
  });
});
